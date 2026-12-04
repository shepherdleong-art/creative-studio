import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Database from 'better-sqlite3';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-image-abort-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const storageRoot = path.join(root, 'storage');
const sourceDirectory = path.join(root, 'linked-images');
fs.mkdirSync(sourceDirectory);
const source = path.join(sourceDirectory, 'image.png');
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#49687f' } }).png().toFile(source);
const fingerprint = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const { materializeImageThumbnail } = await import('../lib/media-core/image-thumbnail.ts');
const readStarted = Promise.withResolvers<void>();
const resumeRead = Promise.withResolvers<void>();
const readerClosed = Promise.withResolvers<void>();
const originalOpen = fs.promises.open;
let opened = 0;
let closed = 0;
fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
  const handle: FileHandle = await Reflect.apply(originalOpen, fs.promises, args);
  if (String(args[0]) !== source) return handle;
  opened++;
  const readFile = handle.readFile;
  const close = handle.close;
  let wasReader = false;
  handle.readFile = async function (this: FileHandle, ...readArgs: Parameters<typeof readFile>) {
    wasReader = true;
    readStarted.resolve();
    await resumeRead.promise;
    return Reflect.apply(readFile, this, readArgs);
  } as typeof readFile;
  handle.close = async function () {
    await close.call(this);
    closed++;
    if (wasReader) readerClosed.resolve();
  };
  return handle;
}) as typeof originalOpen;
module.syncBuiltinESMExports();
const trackedOpen = fs.promises.open;

try {
  const controller = new AbortController();
  let settled = false;
  const pending = materializeImageThumbnail({ storageRoot, absolutePath: source, fingerprint }, controller.signal);
  const completion = pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await readStarted.promise;
    controller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'cancellation must await the real read job and its fd close');
  } finally {
    resumeRead.resolve();
    await completion;
    await readerClosed.promise;
  }
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(closed, opened, 'the cancellation boundary drains every opened source fd');
  fs.rmSync(sourceDirectory, { recursive: true, force: true }); // no delay/retry
  console.log('PASS image cancellation drains actual reads/fd before immediate directory cleanup');
} finally {
  fs.promises.open = originalOpen;
  module.syncBuiltinESMExports();
}

// A stalled native encoder must drain before its real job releases the source fd.
fs.mkdirSync(sourceDirectory);
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#49687f' } }).png().toFile(source);

// Cancellation during a real staging write must await the write and unlink its staging pair.
const originalWriteFile = fs.promises.writeFile;
const writing = Promise.withResolvers<void>();
const resumeWrite = Promise.withResolvers<void>();
fs.promises.writeFile = (async (...args: Parameters<typeof originalWriteFile>) => {
  if (String(args[0]).startsWith(storageRoot) && String(args[0]).endsWith('.tmp')) {
    writing.resolve();
    await resumeWrite.promise;
  }
  return Reflect.apply(originalWriteFile, fs.promises, args);
}) as typeof originalWriteFile;
module.syncBuiltinESMExports();
try {
  const controller = new AbortController();
  let settled = false;
  const pending = materializeImageThumbnail({ storageRoot, absolutePath: source, fingerprint }, controller.signal);
  const completion = pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await writing.promise;
    controller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'cancellation must await actual staging writes and cleanup');
  } finally {
    resumeWrite.resolve();
    await completion;
  }
  await assert.rejects(pending, { name: 'AbortError' });
  fs.rmSync(storageRoot, { recursive: true, force: true }); // immediately; no retry
  console.log('PASS image cancellation drains staging writes and removes temporary files');
} finally {
  fs.promises.writeFile = originalWriteFile;
  module.syncBuiltinESMExports();
}

const db = new Database(':memory:');
db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
const { BATCH_SCHEMA_MIGRATIONS } = await import('../lib/batch-production/schema.ts');
for (const migration of BATCH_SCHEMA_MIGRATIONS) db.exec(migration.sql);
const { createAsset } = await import('../lib/batch-production/assets.ts');
const assetId = createAsset(db, { projectId: 'project', sourceKind: 'linked', mediaKind: 'image',
  locationJson: { kind: 'linked', absolutePath: source }, contentFingerprint: `sha256:${fingerprint}` });
db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
  VALUES ('image-source', ?, 'linked', ?, 'healthy', '2026-12-04')`)
  .run(assetId, JSON.stringify({ kind: 'linked', absolutePath: source }));
const prototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> };
const toBuffer = prototype.toBuffer;
const encoding = Promise.withResolvers<void>();
const resumeEncoding = Promise.withResolvers<void>();
const encoded = Promise.withResolvers<void>();
prototype.toBuffer = async function (this: sharp.Sharp) {
  encoding.resolve();
  await resumeEncoding.promise;
  try { return await toBuffer.call(this); } finally { encoded.resolve(); }
};
const { scheduleAssetThumbnailWarmup, stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
fs.promises.open = trackedOpen;
module.syncBuiltinESMExports();
try {
  scheduleAssetThumbnailWarmup(db, 'project', assetId);
  const watchdog = setTimeout(() => assert.fail('image warmup stalled before encoding'), 3000);
  try { await encoding.promise; } finally { clearTimeout(watchdog); }
  let stopped = false;
  const stopping = stopAssetThumbnailWarmup().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, 'shutdown drains real Sharp encoding before closing source handles');
  resumeEncoding.resolve();
  await stopping;
  assert.equal(closed, opened, 'shutdown must drain actual image source handles, including preview verification');
  db.close();
  fs.rmSync(root, { recursive: true, force: true }); // immediately after shutdown, no sleep/retry
  await encoded.promise;
  assert.equal(fs.existsSync(root), false, 'late Buffer encoding must not recreate cache or staging files');
  console.log('PASS image warmup shutdown drains I/O, closes DB and permits immediate root deletion');
} finally {
  fs.promises.open = originalOpen;
  module.syncBuiltinESMExports();
  resumeEncoding.resolve();
  prototype.toBuffer = toBuffer;
  if (db.open) db.close();
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
}
