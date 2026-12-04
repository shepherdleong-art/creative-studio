import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { open } from 'node:fs/promises';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-thumbnail-speed-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(storageRoot);
const originalSpawn = childProcess.spawn;
let ffmpeg = 0;
let ffprobe = 0;
childProcess.spawn = function (command: string, ...args: unknown[]) {
  if (String(command).toLowerCase().includes('ffmpeg')) ffmpeg++;
  if (String(command).toLowerCase().includes('ffprobe')) ffprobe++;
  return originalSpawn.call(childProcess, command, ...args as [string[], object]);
} as typeof childProcess.spawn;
module.syncBuiltinESMExports();

try {
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  // A linked local source is intentionally outside storage.
  const source = path.join(root, 'linked.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source]);
  fs.appendFileSync(source, Buffer.alloc(512 * 1024));
  const fingerprint = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const shared = await import('../lib/media-core/video-preview-cache.ts');
  const input = { storageRoot, sourcePath: source, sourceFingerprint: fingerprint,
    frameBucket: 4, maxEdge: 480 as const };
  const [first, concurrent] = await Promise.all([
    shared.materializePreviewVideoFrame(input), shared.materializePreviewVideoFrame(input),
  ]);
  assert.equal(first.absolutePath, concurrent.absolutePath);
  assert.equal(first.mimeType, 'image/webp');
  const metadata = await sharp(fs.readFileSync(first.absolutePath)).metadata();
  assert.equal(metadata.width, 480);
  assert.equal(metadata.height, 270);
  const mtime = fs.statSync(first.absolutePath).mtimeMs;
  ffmpeg = ffprobe = 0;
  await shared.materializePreviewVideoFrame(input);
  assert.deepEqual({ ffmpeg, ffprobe }, { ffmpeg: 0, ffprobe: 0 });
  assert.equal(fs.statSync(first.absolutePath).mtimeMs, mtime);
  assert.ok(fs.existsSync(first.absolutePath + '.access'));
  console.log('PASS shared WebP cache accepts linked sources, deduplicates and preserves mtime');

  const db = new Database(':memory:');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
  const { BATCH_SCHEMA_MIGRATIONS } = await import('../lib/batch-production/schema.ts');
  for (const migration of BATCH_SCHEMA_MIGRATIONS) db.exec(migration.sql);
  const { createAsset } = await import('../lib/batch-production/assets.ts');
  const assetId = createAsset(db, { projectId: 'project', sourceKind: 'linked',
    locationJson: { kind: 'linked', absolutePath: source },
    contentFingerprint: `sha256:${fingerprint}`, mediaKind: 'video' });
  db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES ('source', ?, 'linked', ?, 'healthy', '2026-12-04')`)
    .run(assetId, JSON.stringify({ kind: 'linked', absolutePath: source }));
  const batch = await import('../lib/batch-production/project-asset-media.ts');
  const firstBatch = await batch.materializeProjectAssetThumbnail(db, 'project', assetId);
  assert.equal((await sharp(fs.readFileSync(firstBatch.absolutePath)).metadata()).format, 'webp');
  assert.ok(firstBatch.absolutePath.includes('.preview-thumbnails'));
  // Measure the filesystem/process boundary, including fd reads and stream hashes.
  const handle = await open(source);
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const read = prototype.read;
  const createReadStream = fs.createReadStream;
  let fullReads = 0;
  prototype.read = function (this: typeof handle, ...args: Parameters<typeof read>) {
    if (Buffer.isBuffer(args[0]) && args[0].length > 64 * 1024) fullReads++;
    return read.apply(this, args);
  } as typeof read;
  fs.createReadStream = function (file, ...args) {
    if (String(file) === source) fullReads++;
    return createReadStream.call(fs, file, ...args);
  } as typeof createReadStream;
  module.syncBuiltinESMExports();
  try {
    ffmpeg = ffprobe = 0;
    const hot = await Promise.all(Array.from({ length: 4 }, () =>
      batch.materializeProjectAssetThumbnail(db, 'project', assetId)));
    assert.ok(hot.every(item => item.absolutePath === firstBatch.absolutePath));
    assert.deepEqual({ fullReads, ffmpeg, ffprobe }, { fullReads: 0, ffmpeg: 0, ffprobe: 0 });
    console.log('METRIC batch_thumbnail_hot', JSON.stringify({ requests: 4, fullFileReads: fullReads, ffmpeg, ffprobe }));

    // Public materialize seam, real fd reads. Hold one bounded witness read so
    // a later valid reader can finish before the old request is cancelled.
    const measuredRead = prototype.read;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdNext = true;
    prototype.read = async function (this: typeof handle, ...args: Parameters<typeof read>) {
      const shouldHold = holdNext && Buffer.isBuffer(args[0]) && args[0].length <= 64 * 1024;
      if (shouldHold) holdNext = false;
      const result = await measuredRead.apply(this, args);
      if (shouldHold) { held.resolve(); await release.promise; }
      return result;
    } as typeof read;
    const late = new AbortController();
    const cancelled = assert.rejects(batch.materializeProjectAssetThumbnail(db, 'project', assetId, late.signal),
      { name: 'AbortError' });
    try {
      const { setTimeout: delay } = await import('node:timers/promises');
      await Promise.race([held.promise, delay(3000).then(() => assert.fail('late reader did not reach real witness I/O'))]);
      await batch.materializeProjectAssetThumbnail(db, 'project', assetId);
      late.abort();
      release.resolve();
      await cancelled;
    } finally {
      release.resolve();
      prototype.read = measuredRead;
    }
    fullReads = ffmpeg = ffprobe = 0;
    await batch.materializeProjectAssetThumbnail(db, 'project', assetId);
    console.log('METRIC batch_thumbnail_after_late_cancel', JSON.stringify({ fullFileReads: fullReads, ffmpeg, ffprobe }));
    assert.deepEqual({ fullReads, ffmpeg, ffprobe }, { fullReads: 0, ffmpeg: 0, ffprobe: 0 },
      'a late cancelled reader must not evict a valid concurrent source witness');

    fs.utimesSync(source, new Date(), new Date('2026-01-01'));
    await batch.materializeProjectAssetThumbnail(db, 'project', assetId);
    assert.ok(fullReads > 0, 'changed identity must fall back to a full fd hash');
    assert.ok(ffprobe > 0, 'changed identity must recheck the container');
    assert.equal(ffmpeg, 0, 'unchanged bytes reuse their existing WebP after full verification');
    console.log('METRIC batch_thumbnail_revalidated', JSON.stringify({ fullFileReadChunks: fullReads, ffmpeg, ffprobe }));
  } finally {
    prototype.read = read;
    fs.createReadStream = createReadStream;
    module.syncBuiltinESMExports();
  }

  const access = await import('../lib/media-core/access-context.ts');
  const { projectAssetMediaResponse } = await import('../lib/media-core/project-asset-media-response.ts');
  let allowed = true;
  let authorizations = 0;
  const teamContext = { ...access.createLocalAccessContext(), kind: 'team' as const,
    actor: { userId: 'employee-a', role: 'employee' as const },
    authorizeFileRead(file: string) {
      authorizations++;
      assert.equal(file, source, 'only the original may be authorized');
      if (!allowed) throw Object.assign(new Error('revoked'), { code: 'not_found' });
      return { fileId: 'original-file', seriesId: 'series', version: 1, sha256: fingerprint };
    },
    registerFile() { assert.fail('preview copies must never be registered in team_files'); },
  };
  const response = (etag?: string) => access.runWithAccessContext(teamContext, async () => {
    const item = await batch.materializeProjectAssetThumbnail(db, 'project', assetId);
    return projectAssetMediaResponse(new Request('http://localhost/thumbnail', {
      headers: etag ? { 'If-None-Match': etag } : {},
    }), item.absolutePath, item.mimeType, {}, undefined, {
      grant: item.grant, etagParts: item.etagParts, cacheControl: 'private, no-cache',
    });
  });
  const teamFirst = await response();
  assert.equal(teamFirst.headers.get('Content-Type'), 'image/webp');
  assert.equal(teamFirst.headers.get('Cache-Control'), 'private, no-cache');
  const etag = teamFirst.headers.get('ETag')!;
  await teamFirst.arrayBuffer();
  assert.equal((await response(etag)).status, 304);
  allowed = false;
  await assert.rejects(response(etag), { code: 'not_found' });
  assert.ok(authorizations >= 3);
  console.log('PASS source grant survives shared caching, conditional reads reauthorize, revoked source denied');

  // Simulate the same-stat Windows replacement: only the bounded content witness reveals it.
  const unchanged = fs.readFileSync(source);
  const fixed = fs.lstatSync(source);
  const lstat = fs.lstatSync;
  const stat = prototype.stat;
  const damaged = Buffer.from(unchanged);
  damaged[damaged.length - 17] = 255;
  fs.writeFileSync(source, damaged);
  prototype.stat = async function (this: typeof handle, ...args: Parameters<typeof stat>) {
    const actual = await stat.apply(this, args);
    return actual.ino === fixed.ino && actual.dev === fixed.dev ? fixed : actual;
  } as typeof stat;
  Object.defineProperty(fs, 'lstatSync', { value: (file: fs.PathLike, ...args: []) => String(file) === source ? fixed : lstat(file, ...args) });
  module.syncBuiltinESMExports();
  try {
    await assert.rejects(batch.materializeProjectAssetThumbnail(db, 'project', assetId), { code: 'conflict' });
    const { listAssetSources } = await import('../lib/batch-production/media-catalog.ts');
    assert.equal(listAssetSources(db, assetId)[0].health, 'changed');
  } finally {
    prototype.stat = stat;
    Object.defineProperty(fs, 'lstatSync', { value: lstat });
    module.syncBuiltinESMExports();
  }
  console.log('PASS same-path/same-stat tail tampering is refused with conflict (HTTP 409)');

  const { registerManagedCopy } = await import('../lib/batch-production/media-catalog.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  // Registration must finish while the downstream image encoder is stalled.
  const sharpPrototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> };
  const toBuffer = sharpPrototype.toBuffer;
  const renderStarted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  sharpPrototype.toBuffer = async function (this: sharp.Sharp) {
    renderStarted.resolve();
    await resume.promise;
    return toBuffer.call(this);
  } as typeof toBuffer;
  try {
    const imported = await registerManagedCopy(db, 'project', { sourcePath: source });
    await Promise.race([renderStarted.promise, delay(3000).then(() =>
      assert.fail('a successful import must start a background thumbnail'))]);
    resume.resolve();
    const warmed = await batch.materializeProjectAssetThumbnail(db, 'project', imported);
    assert.equal((await sharp(fs.readFileSync(warmed.absolutePath)).metadata()).format, 'webp');
  } finally {
    resume.resolve();
    sharpPrototype.toBuffer = toBuffer;
  }
  console.log('PASS import completes while background thumbnail encoding is stalled');

  // Four imports may finish while at most two background encoders are active.
  let encoders = 0;
  let peak = 0;
  const twoStarted = Promise.withResolvers<void>();
  const releaseTwo = Promise.withResolvers<void>();
  sharpPrototype.toBuffer = async function (this: sharp.Sharp) {
    peak = Math.max(peak, ++encoders);
    if (encoders === 2) twoStarted.resolve();
    await releaseTwo.promise;
    try { return await toBuffer.call(this); } finally { encoders--; }
  };
  try {
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const file = path.join(root, `warm-${i}.mp4`);
      fs.writeFileSync(file, Buffer.concat([damaged, Buffer.from([i])]));
      ids.push(await registerManagedCopy(db, 'project', { sourcePath: file }));
    }
    await Promise.race([twoStarted.promise, delay(3000).then(() => assert.fail('two warmups must progress'))]);
    await delay(80);
    assert.equal(peak, 2);
    releaseTwo.resolve();
    // Wait for publication through the public preview boundary before changing the encoder.
    for (const id of ids) await batch.materializeProjectAssetThumbnail(db, 'project', id);
  } finally {
    releaseTwo.resolve();
    sharpPrototype.toBuffer = toBuffer;
  }
  console.log('PASS import warmups use at most two encoders');

  const originalWarn = console.warn;
  const warned = Promise.withResolvers<void>();
  console.warn = (...args) => {
    if (String(args[0]).includes('[batch-thumbnail]')) warned.resolve();
    else originalWarn(...args);
  };
  sharpPrototype.toBuffer = async () => { throw new Error('fixture encoder unavailable'); };
  try {
    const file = path.join(root, 'warm-fail.mp4');
    fs.writeFileSync(file, Buffer.concat([damaged, Buffer.from('failure')]));
    assert.ok(await registerManagedCopy(db, 'project', { sourcePath: file }));
    await Promise.race([warned.promise, delay(3000).then(() => assert.fail('failed warmup must warn'))]);
  } finally {
    console.warn = originalWarn;
    sharpPrototype.toBuffer = toBuffer;
  }
  console.log('PASS encoder failure warns and preserves import success');

  const cache = await import('../lib/media-core/image-thumbnail.ts');
  const budgetRoot = path.join(root, 'budget-storage');
  fs.mkdirSync(budgetRoot);
  const strip = cache.previewThumbnailCachePath(budgetRoot, `video-strips/${fingerprint.slice(0, 40)}-strip.webp`);
  const frame = cache.previewThumbnailCachePath(budgetRoot, `video-frames/${'a'.repeat(40)}-frame.webp`);
  const previewBytes = fs.readFileSync(first.absolutePath);
  await cache.writePreviewThumbnailCache({ file: strip, bytes: previewBytes, storageRoot: budgetRoot });
  fs.writeFileSync(strip + '.access', 'old');
  fs.utimesSync(strip + '.access', new Date('2025-01-01'), new Date('2025-01-01'));
  process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES = String(Math.ceil((previewBytes.length + 64) / 0.9) + 1);
  await cache.writePreviewThumbnailCache({ file: frame, bytes: previewBytes, storageRoot: budgetRoot });
  const until = performance.now() + 2500;
  while (fs.existsSync(strip) && performance.now() < until) await delay(10);
  assert.equal(fs.existsSync(strip), false, 'video strips share the frame/image LRU budget');
  assert.ok(fs.existsSync(frame));
  delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;
  await cache.writePreviewThumbnailCache({ file: strip, bytes: previewBytes, storageRoot: budgetRoot });
  cache.removePreviewThumbnails(budgetRoot, fingerprint);
  assert.equal(fs.existsSync(strip), false, 'physical cleanup includes strips and sidecars');
  assert.equal(fs.existsSync(strip + '.sha256'), false);
  console.log('PASS strips have a natural shared-budget/physical-cleanup extension point');

  const { scheduleAssetThumbnailWarmup, stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
  const stalled = Promise.withResolvers<void>();
  const releaseStall = Promise.withResolvers<void>();
  sharpPrototype.toBuffer = async function (this: sharp.Sharp) {
    stalled.resolve();
    await releaseStall.promise;
    return toBuffer.call(this);
  } as typeof toBuffer;
  try {
    // Evict copies only, then stop during an encoder that does not honor AbortSignal.
    cache.removePreviewThumbnails(storageRoot, createHash('sha256').update(damaged).digest('hex'));
    const imported = await registerManagedCopy(db, 'project', { sourcePath: source });
    scheduleAssetThumbnailWarmup(db, 'project', imported);
    await Promise.race([stalled.promise, delay(3000).then(() => assert.fail('warmup never reached encoder'))]);
    let stopped = false;
    const stopping = stopAssetThumbnailWarmup().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false, 'stopping must drain the real native encoder');
    releaseStall.resolve();
    await stopping;
  } finally {
    releaseStall.resolve();
    sharpPrototype.toBuffer = toBuffer;
  }
  console.log('PASS shutdown aborts warmup and drains its real native encoder');
  for (const file of fs.readdirSync(path.join(import.meta.dirname, '../lib/batch-production'), { recursive: true })) {
    if (!String(file).endsWith('.ts')) continue;
    const code = fs.readFileSync(path.join(import.meta.dirname, '../lib/batch-production', String(file)), 'utf8');
    for (const match of code.matchAll(/(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/g)) {
      assert.doesNotMatch(match[1], /(?:^|\/)final-edit(?:\/|$)/, `batch dependency boundary: ${file}`);
    }
  }
  db.close();
  console.log('PASS batch concurrent hot previews perform zero full hashes/probes/transcodes');
} finally {
  childProcess.spawn = originalSpawn;
  module.syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
