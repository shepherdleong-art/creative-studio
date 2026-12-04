import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Database from 'better-sqlite3';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-strip-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(storageRoot);
const spawn = childProcess.spawn;
let extractions = 0;
childProcess.spawn = function (command: string, ...args: unknown[]) {
  if (String(command).toLowerCase().includes('ffmpeg')) extractions++;
  return spawn.call(childProcess, command, ...args as [string[], object]);
} as typeof childProcess.spawn;
module.syncBuiltinESMExports();
try {
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  const shared = await import('../lib/media-core/video-preview-cache.ts');
  const source = path.join(root, 'ten-colors.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', "nullsrc=s=320x240:r=10:d=1,geq=r='N*24':g=80:b=40",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source]);
  const sourceFingerprint = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  extractions = 0;
  const input = { storageRoot, sourcePath: source, sourceFingerprint, durationUs: 1_000_000 };
  const [strip, concurrent] = await Promise.all([
    shared.materializeVideoScrubStrip(input), shared.materializeVideoScrubStrip(input),
  ]);
  assert.equal(strip.absolutePath, concurrent.absolutePath);
  assert.equal(extractions, 1, 'concurrent cold readers decode video exactly once');
  const bytes = fs.readFileSync(strip.absolutePath);
  const metadata = await sharp(bytes).metadata();
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 2400, 180]);
  assert.ok(bytes.length <= 100_000, 'strip stays below 100 KB');
  assert.ok(strip.relativePath.includes('video-strips'));
  for (let index = 0; index < 10; index++) {
    const cell = await sharp(bytes).extract({ left: index * 240 + 100, top: 80, width: 20, height: 20 }).toBuffer();
    const { channels } = await sharp(cell).stats();
    assert.ok(Math.abs(channels[0].mean - index * 24) < 12, `cell ${index} samples the correct tenth: ${channels[0].mean}`);
  }
  console.log('PASS one FFmpeg, ten uniform 240x180 cells, <=100000 bytes, concurrent deduplication');

  const mtime = fs.statSync(strip.absolutePath).mtimeMs;
  extractions = 0;
  await shared.materializeVideoScrubStrip(input);
  assert.equal(extractions, 0);
  assert.equal(fs.statSync(strip.absolutePath).mtimeMs, mtime);
  assert.ok(fs.existsSync(strip.absolutePath + '.access'));
  fs.writeFileSync(strip.absolutePath, 'damaged');
  await shared.materializeVideoScrubStrip(input);
  assert.equal(extractions, 1, 'checksum failure self-heals');
  for (const [name, frames, durationUs] of [['short', 3, 125_000], ['single', 1, 41_667]] as const) {
    const shortSource = path.join(root, `${name}.mp4`);
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=480x270:r=24',
      '-frames:v', String(frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', shortSource]);
    extractions = 0;
    const short = await shared.materializeVideoScrubStrip({ storageRoot, sourcePath: shortSource,
      sourceFingerprint: createHash('sha256').update(fs.readFileSync(shortSource)).digest('hex'), durationUs });
    assert.equal(extractions, 1);
    const shortBytes = fs.readFileSync(short.absolutePath);
    const meta = await sharp(shortBytes).metadata();
    assert.deepEqual([meta.width, meta.height], [2400, 180]);
    for (const left of [0, 2160]) {
      const cell = await sharp(shortBytes).extract({ left, top: 0, width: 240, height: 180 }).toBuffer();
      const stats = await sharp(cell).stats();
      assert.ok(stats.channels[0].mean > 240 && stats.channels[1].mean < 15, `${name} fills all cells`);
    }
  }
  console.log('PASS warm hit preserves mtime, corruption heals, short/single-frame videos fill ten cells');

  const cache = await import('../lib/media-core/image-thumbnail.ts');
  const budgetRoot = path.join(root, 'budget-storage');
  fs.mkdirSync(budgetRoot);
  const budgetStrip = await shared.materializeVideoScrubStrip({ ...input, storageRoot: budgetRoot });
  const budgetBytes = fs.readFileSync(budgetStrip.absolutePath);
  fs.writeFileSync(budgetStrip.absolutePath + '.access', 'old');
  fs.utimesSync(budgetStrip.absolutePath + '.access', new Date('2025-01-01'), new Date('2025-01-01'));
  const newerFrame = cache.previewThumbnailCachePath(budgetRoot, `video-frames/${'a'.repeat(40)}-frame.webp`);
  process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES = String(Math.ceil((budgetBytes.length + 64) / .9) + 1);
  await cache.writePreviewThumbnailCache({ file: newerFrame, bytes: budgetBytes, storageRoot: budgetRoot });
  const budgetDeadline = performance.now() + 2500;
  while (fs.existsSync(budgetStrip.absolutePath) && performance.now() < budgetDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(budgetStrip.absolutePath), false, 'real strips share the image/frame LRU budget');
  assert.ok(fs.existsSync(newerFrame));
  delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;
  const restored = await shared.materializeVideoScrubStrip({ ...input, storageRoot: budgetRoot });
  await shared.materializeVideoScrubStrip({ ...input, storageRoot: budgetRoot });
  cache.removePreviewThumbnails(budgetRoot, sourceFingerprint);
  for (const suffix of ['', '.sha256', '.access']) assert.equal(fs.existsSync(restored.absolutePath + suffix), false);
  console.log('PASS actual strip LRU shares budget with frames; physical deletion removes bytes/checksum/access');

  const abortSource = path.join(root, 'abort.mp4');
  fs.writeFileSync(abortSource, Buffer.concat([fs.readFileSync(source), Buffer.from('abort-strip')]));
  const controller = new AbortController();
  let childClosed = false;
  const observedSpawn = childProcess.spawn;
  childProcess.spawn = function (command: string, ...args: unknown[]) {
    const child = observedSpawn.call(childProcess, command, ...args as [string[], object]);
    if (String(command).toLowerCase().includes('ffmpeg')) {
      child.once('close', () => { childClosed = true; });
      queueMicrotask(() => controller.abort());
    }
    return child;
  } as typeof childProcess.spawn;
  module.syncBuiltinESMExports();
  try {
    await assert.rejects(shared.materializeVideoScrubStrip({ storageRoot, sourcePath: abortSource,
      sourceFingerprint: createHash('sha256').update(fs.readFileSync(abortSource)).digest('hex'), durationUs: 1_000_000, signal: controller.signal }));
    assert.ok(childClosed, 'abort waits for the actual FFmpeg close');
    assert.ok(!fs.readdirSync(path.dirname(strip.absolutePath)).some(name => name.includes('.tmp')), 'abort removes staging before returning');
  } finally { childProcess.spawn = observedSpawn; module.syncBuiltinESMExports(); }
  console.log('PASS strip cancellation drains FFmpeg and staging files before returning');

  const db = new Database(':memory:');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
  const { BATCH_SCHEMA_MIGRATIONS } = await import('../lib/batch-production/schema.ts');
  for (const migration of BATCH_SCHEMA_MIGRATIONS) db.exec(migration.sql);
  const { createAsset } = await import('../lib/batch-production/assets.ts');
  const assetId = createAsset(db, { projectId: 'project', sourceKind: 'linked',
    locationJson: { kind: 'linked', absolutePath: source },
    contentFingerprint: `sha256:${sourceFingerprint}`, mediaKind: 'video' });
  db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES ('source', ?, 'linked', ?, 'healthy', '2026-12-04')`)
    .run(assetId, JSON.stringify({ kind: 'linked', absolutePath: source }));
  const batch = await import('../lib/batch-production/project-asset-media.ts');
  const projectStrip = await batch.materializeProjectAssetScrubStrip(db, 'project', assetId);
  assert.equal(projectStrip.absolutePath, strip.absolutePath);
  assert.equal(projectStrip.sourceAbsolutePath, source);
  assert.ok(projectStrip.etagParts.includes('batch-scrub-strip-v1'));
  db.close();
  console.log('PASS project strip uses the verified original source and shared disk cache');
  const { registerManagedCopy } = await import('../lib/batch-production/media-catalog.ts');
  const { stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
  const warmDb = new Database(':memory:');
  warmDb.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')");
  for (const migration of BATCH_SCHEMA_MIGRATIONS) warmDb.exec(migration.sql);
  try {
    const warmSource = path.join(root, 'import.mp4');
    fs.writeFileSync(warmSource, Buffer.concat([fs.readFileSync(source), Buffer.from('import-warmup')]));
    const warmFingerprint = createHash('sha256').update(fs.readFileSync(warmSource)).digest('hex');
    const imported = await registerManagedCopy(warmDb, 'project', { sourcePath: warmSource });
    assert.ok(imported);
    const strips = path.join(storageRoot, '.preview-thumbnails', 'video-strips');
    const deadline = performance.now() + 5000;
    while (!fs.readdirSync(strips).some(name => name.startsWith(warmFingerprint.slice(0, 40)) && name.endsWith('.webp'))
      && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(fs.readdirSync(strips).some(name => name.startsWith(warmFingerprint.slice(0, 40)) && name.endsWith('.webp')),
      'import must pre-generate its strip without a preview request');
  } finally {
    await stopAssetThumbnailWarmup();
    warmDb.close();
  }
  console.log('PASS import schedules strip generation and warmup shutdown drains real work');
  const { verifyScrubStripRoute } = await import('./batch-pool-scrub-strip-auth.fixture.ts');
  await verifyScrubStripRoute(root, source);
  await cache.stopPreviewThumbnailWarmup();
} finally {
  childProcess.spawn = spawn;
  module.syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}
