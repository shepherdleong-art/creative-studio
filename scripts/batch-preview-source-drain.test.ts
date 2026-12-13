// Public batch entry points, real in-memory SQLite and small fd/cache I/O.
// The external ffprobe process boundary returns metadata; no encoding or paid I/O.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

module.register('./typescript-extension-loader.mjs', import.meta.url);
if (!process.argv[2]) {
  for (const kind of ['video', 'image', 'strip']) for (const stage of ['first-stat', 'first-witness', 'last-stat', 'last-witness']) {
    const result = childProcess.spawnSync(process.execPath, [fileURLToPath(import.meta.url), kind, stage], { stdio: 'inherit', windowsHide: true });
    assert.equal(result.status, 0, `${kind} ${stage}`);
  }
  process.exit(0);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsd-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const spawn = childProcess.spawn;
childProcess.spawn = ((command: string) => {
  assert.match(String(command), /ffprobe/i, 'no encoding process may run');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ streams: [{ codec_type: 'video', width: 32, height: 24 }],
      format: { duration: '1', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' } })));
    child.emit('close', 0);
  });
  return child;
}) as unknown as typeof spawn;
module.syncBuiltinESMExports();
const batch = await import('../lib/batch-production/project-asset-media.ts');
const video = await import('../lib/media-core/video-preview-cache.ts');
const image = await import('../lib/media-core/image-thumbnail.ts');
const { BATCH_SCHEMA_MIGRATIONS } = await import('../lib/batch-production/schema.ts');
const { createAsset } = await import('../lib/batch-production/assets.ts');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.alloc(128, 5), fingerprint = hash(bytes);
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const storageRoot = path.join(root, 'storage');
function database(source: string, kind: 'video' | 'image') {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
  for (const migration of BATCH_SCHEMA_MIGRATIONS) db.exec(migration.sql);
  const id = createAsset(db, { projectId: 'project', sourceKind: 'linked', mediaKind: kind,
    locationJson: { kind: 'linked', absolutePath: source }, contentFingerprint: `sha256:${fingerprint}` });
  db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES ('source', ?, 'linked', ?, 'healthy', '2026-12-04')`).run(id, JSON.stringify({ kind: 'linked', absolutePath: source }));
  return { db, id };
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('source drain stalled')), 3000);
  })]).finally(() => clearTimeout(timer));
}

try {
  const kind = (process.argv[2] ?? 'video') as 'video' | 'image' | 'strip';
  const stage = process.argv[3] ?? 'first-stat';
  const source = path.join(root, kind === 'image' ? 'source.png' : 'source.mp4');
  fs.writeFileSync(source, bytes);
  const relative = kind === 'image' ? `${image.PREVIEW_THUMBNAIL_CACHE_VERSION}/480/${fingerprint}.webp` : kind === 'video'
    ? `video-frames/${fingerprint.slice(0, 40)}-unmanaged-v2-2-480.webp`
    : `video-strips/${fingerprint.slice(0, 40)}-unmanaged-strip-v1-10-240x180.webp`;
  const cache = path.join(storageRoot, '.preview-thumbnails', relative);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, webp); fs.writeFileSync(cache + '.sha256', hash(webp));
  const { db, id } = database(source, kind === 'image' ? 'image' : 'video');
  const call = () => kind === 'strip' ? batch.materializeProjectAssetScrubStrip(db, 'project', id)
    : batch.materializeProjectAssetThumbnail(db, 'project', id);
  await call(); // warm verified source via the public entry point; disk WebP needs no encoder.
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const open = fs.promises.open;
  let handles = 0, sourceOpens = 0, held = false, closed = false, stopSettled = false;
  const targetOpen = stage.startsWith('first') ? 1 : kind === 'image' ? 3 : 2;
  fs.promises.open = (async (...args: Parameters<typeof open>) => {
    const handle = await Reflect.apply(open, fs.promises, args);
    if (String(args[0]) !== source) return handle;
    handles++;
    const target = ++sourceOpens === targetOpen;
    const stat = handle.stat, read = handle.read, close = handle.close;
    let stats = 0, reads = 0;
    const hold = async () => { held = true; entered.resolve(); await release.promise; };
    handle.stat = (async function (this: FileHandle, ...args: Parameters<typeof stat>) {
      const result = await Reflect.apply(stat, this, args);
      if (target && stage.endsWith('stat') && ++stats === (stage.startsWith('first') ? 1 : 2)) await hold();
      return result;
    }) as typeof stat;
    handle.read = (async function (this: FileHandle, ...args: Parameters<typeof read>) {
      const result = await Reflect.apply(read, this, args);
      if (target && stage.endsWith('witness') && ++reads === (stage.startsWith('first') ? 1 : 2)) await hold();
      return result;
    }) as typeof read;
    handle.close = async function () { await close.call(this); handles--; };
    return handle;
  }) as typeof open;
  module.syncBuiltinESMExports();
  const pending = call(); void pending.catch(() => undefined);
  let stopping: Promise<unknown> | undefined;
  try {
    await bounded(entered.promise);
    const stop = process.argv[4] === 'image-stop' ? image.stopPreviewThumbnailWarmup() : video.stopVideoPreviewJobs();
    stopping = stop.then(() => {
      stopSettled = true; closed = true; db.close();
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    console.log({ kind, stage, held, handles, stopSettled, closed });
    assert.equal(stopSettled, false, 'central preview stop must drain the held public batch source fd before SQLite closes');
    await assert.rejects(call(), { name: 'AbortError' }, 'calls during drain cannot query or start jobs');
    release.resolve();
    await bounded(stopping);
    await assert.rejects(pending, { name: 'AbortError' }, 'pre-stop source callers cannot restart or reach closed SQLite');
    assert.equal(handles, 0);
    // Reopening a test connection after stop models a later foreground request.
    const next = database(source, kind === 'image' ? 'image' : 'video');
    try {
      const result = kind === 'strip' ? await batch.materializeProjectAssetScrubStrip(next.db, 'project', next.id)
        : await batch.materializeProjectAssetThumbnail(next.db, 'project', next.id);
      assert.equal(result.absolutePath, cache);
    } finally { next.db.close(); }
    console.log(`PASS public ${kind} ${stage}: true source drain, SQLite ordering, generation fence and fresh restart`);
  } finally {
    release.resolve(); await Promise.allSettled([pending, ...(stopping ? [stopping] : [])]);
    fs.promises.open = open; module.syncBuiltinESMExports();
    if (db.open) db.close();
  }
} finally {
  childProcess.spawn = spawn; module.syncBuiltinESMExports();
  await Promise.all([video.stopVideoPreviewJobs(), image.stopPreviewThumbnailWarmup()]);
  fs.rmSync(root, { recursive: true, force: true });
}
