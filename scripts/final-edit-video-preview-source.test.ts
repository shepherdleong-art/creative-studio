import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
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
