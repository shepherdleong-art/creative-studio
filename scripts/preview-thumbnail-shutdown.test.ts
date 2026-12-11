import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';

module.register('./typescript-extension-loader.mjs', import.meta.url);
type NextResolve = (specifier: string, context: object) => unknown;
const { registerHooks } = module as unknown as {
  registerHooks(hooks: { resolve: (specifier: string, context: object, next: NextResolve) => unknown }): void;
};
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === 'next/server' ? 'next/server.js' : specifier, context);
} });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const source = path.join(root, 'video.mp4'), image = path.join(root, 'image.png');
assert.equal(spawnSync(ffmpeg!, ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source], { windowsHide: true }).status, 0);
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#49687f' } }).png().toFile(image);
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const videoFingerprint = digest(source), imageFingerprint = digest(image);
const storageRoot = path.join(root, 'storage');
const db = new Database(':memory:');
db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
const { BATCH_SCHEMA_MIGRATIONS } = await import('../lib/batch-production/schema.ts');
for (const migration of BATCH_SCHEMA_MIGRATIONS) db.exec(migration.sql);
const { createAsset } = await import('../lib/batch-production/assets.ts');
const ids = [source, image].map((file, index) => {
  const assetId = createAsset(db, { projectId: 'project', sourceKind: 'linked', mediaKind: index ? 'image' : 'video',
    locationJson: { kind: 'linked', absolutePath: file }, contentFingerprint: `sha256:${digest(file)}` });
  db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES (?, ?, 'linked', ?, 'healthy', '2026-12-04')`).run(`source-${index}`, assetId, JSON.stringify({ kind: 'linked', absolutePath: file }));
  return assetId;
});
const { scheduleAssetThumbnailWarmup, stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
const { materializePreviewVideoFrame, videoPreviewFrameBucket } = await import('../lib/media-core/video-preview-cache.ts');
const { materializeImageThumbnail } = await import('../lib/media-core/image-thumbnail.ts');
const { gracefulShutdown } = await import('../lib/shutdown.ts');
const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const write = fs.promises.writeFile;
const held = new Set<string>();
fs.promises.writeFile = (async (...args: Parameters<typeof write>) => {
  const result = await Reflect.apply(write, fs.promises, args);
  const file = String(args[0]);
  const kind = file.includes('video-frames') ? 'video' : file.includes(imageFingerprint) ? 'image' : null;
  if (kind && file.endsWith('.tmp') && !held.has(kind)) {
    held.add(kind);
    if (held.size === 2) started.resolve();
    await release.promise;
  }
  return result;
}) as typeof write;
module.syncBuiltinESMExports();
const owner = new AbortController();
const live = [new AbortController(), new AbortController()];
const joined = live.map(controller => {
  const ready = Promise.withResolvers<void>(), add = controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args: Parameters<typeof add>) => {
    if (args[0] === 'abort') ready.resolve();
    return add(...args);
  };
  return ready.promise;
});
function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('shared preview shutdown stalled')), 5000);
  })]).finally(() => clearTimeout(timer));
}
let readers: Promise<unknown>[] = [], shutdown: ReturnType<typeof gracefulShutdown> | undefined;
let databaseClosed = false;
try {
  for (const id of ids) scheduleAssetThumbnailWarmup(db, 'project', id, owner.signal);
  await bounded(started.promise);
  const videoInput = { storageRoot, sourcePath: source, sourceFingerprint: videoFingerprint,
    frameBucket: videoPreviewFrameBucket(2_000_000).bucket, maxEdge: 480 as const };
  const imageInput = { storageRoot, absolutePath: image, fingerprint: imageFingerprint };
  readers = [materializePreviewVideoFrame({ ...videoInput, signal: live[0].signal }), materializeImageThumbnail(imageInput, live[1].signal)];
  for (const reader of readers) void reader.catch(() => undefined);
  await bounded(Promise.all(joined));
  owner.abort();
  await bounded(stopAssetThumbnailWarmup());
  shutdown = gracefulShutdown({ timeoutMs: 3000 }, { scheduler: null, scriptStudioScheduler: null, canvasScheduler: null,
    closeDatabase: () => { databaseClosed = true; db.close(); }, stopSidecar: () => undefined,
    drainTeam: async () => 0, releaseTeamOwner: () => undefined });
  let settled = false;
  void shutdown.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  console.log('shutdown with actual writes held', { held: [...held], settled, databaseClosed });
  assert.equal(databaseClosed, false, 'SQLite must remain open while real shared preview staging I/O is held after warmup A exited');
  assert.equal(settled, false, 'shutdown must drain shared video and image jobs still owned by B');
  release.resolve();
  assert.deepEqual(await bounded(shutdown), { stopped: true, pendingTasks: 0 });
  for (const reader of readers) await assert.rejects(reader, { name: 'AbortError' });
  assert.ok(live.every(controller => !controller.signal.aborted));
  for (const directory of [path.join('v2', '480'), 'video-frames']) {
    assert.deepEqual(fs.readdirSync(path.join(storageRoot, '.preview-thumbnails', directory)), [], 'shutdown cleans unpublished staging and sidecars');
  }
  // Only the drain window is closed to readers. A later foreground operation can regenerate.
  await materializePreviewVideoFrame(videoInput);
  await materializeImageThumbnail(imageInput);
  fs.rmSync(root, { recursive: true, force: true }); // real work drained: no retry/sleep
  console.log('PASS real image+video warmup owner A exit, live B shutdown drain, SQLite ordering and foreground restart');
} finally {
  release.resolve(); owner.abort();
  for (const controller of live) controller.abort();
  await Promise.allSettled([...readers, ...(shutdown ? [shutdown] : [])]);
  fs.promises.writeFile = write; module.syncBuiltinESMExports();
  if (db.open) db.close();
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
}
