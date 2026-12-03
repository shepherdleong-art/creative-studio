import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createLocalAccessContext, runWithAccessContext } from '../lib/media-core/access-context.ts';
import { readFileHandleSha256 } from '../lib/media-core/file-identity.ts';
import { initFinalEditSchema } from '../lib/final-edit/schema.ts';
import { resolveVerifiedPreviewVideoSource } from '../lib/final-edit/video-preview-source.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'final-edit-preview-source-'));
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT,
    status TEXT NOT NULL, localVideoPath TEXT, rejectedAt TEXT, rejectReason TEXT
  );
`);
initFinalEditSchema(db);
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, status, localVideoPath)
  VALUES ('video-a', 'project-a', 'set-a', 'succeeded', ?)
`).run(path.join(storageRoot, 'videos', 'source.mp4'));

try {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0x53);
  bytes[bytes.length - 1] = 0x31;
  const hashFile = path.join(root, 'hash-fixture');
  fs.writeFileSync(hashFile, bytes);
  const handle = await fs.promises.open(hashFile, 'r');
  try {
    await handle.read(Buffer.alloc(1));
    assert.equal(await readFileHandleSha256(handle), createHash('sha256').update(bytes).digest('hex'),
      'hash the whole file, including the partial final chunk, from offset zero');
  } finally {
    await handle.close();
  }

  const accessDenied = new Error('denied by fixture');
  await assert.rejects(runWithAccessContext({
    ...createLocalAccessContext(),
    kind: 'team',
    authorizeFileRead(file) {
      assert.equal(file, path.join(storageRoot, 'videos', 'source.mp4'));
      throw accessDenied;
    },
  }, () => resolveVerifiedPreviewVideoSource({
    db, storageRoot, projectId: 'project-a', shotSetId: 'set-a', videoJobId: 'video-a',
  })), (error: unknown) => error === accessDenied, 'file grant must precede even the existence check');

  await assert.rejects(
    resolveVerifiedPreviewVideoSource({
      db,
      storageRoot,
      projectId: 'project-a',
      shotSetId: 'set-a',
      videoJobId: 'video-a',
    }),
    (error: unknown) => (error as { code?: string }).code === 'asset_missing',
    'a missing managed source must stay a not-found response',
  );

  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'source.mp4'), 'outside-video');
  const linkPath = path.join(storageRoot, 'videos', 'linked');
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch {
    console.warn('跳过 video preview symlink/junction 安全子测试：当前环境无符号链接权限');
  }
  if (linkCreated) {
    db.prepare(`UPDATE video_jobs SET localVideoPath=? WHERE id='video-a'`)
      .run(path.join(linkPath, 'source.mp4'));
    await assert.rejects(
      resolveVerifiedPreviewVideoSource({
        db,
        storageRoot,
        projectId: 'project-a',
        shotSetId: 'set-a',
        videoJobId: 'video-a',
      }),
      (error: unknown) => (error as { code?: string }).code === 'unsafe_path',
      'managed preview sources must reject symlinked/junctioned path components',
    );
  }

  db.prepare(`UPDATE video_jobs SET localVideoPath='../outside/source.mp4' WHERE id='video-a'`).run();
  await assert.rejects(
    resolveVerifiedPreviewVideoSource({
      db,
      storageRoot,
      projectId: 'project-a',
      shotSetId: 'set-a',
      videoJobId: 'video-a',
    }),
    (error: unknown) => (error as { code?: string }).code === 'unsafe_path',
    'managed preview sources must reject path traversal before probing media',
  );
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

console.log('final-edit video preview source safety tests passed');
