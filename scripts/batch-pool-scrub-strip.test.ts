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

  // Two public consumers of one cold strip. Throttle the real process at its
  // boundary so cancellation overlaps decoding rather than only slot queuing.
  const cancellationRoot = path.join(root, 'cancellation-storage');
  fs.mkdirSync(cancellationRoot);
  const a = new AbortController(), b = new AbortController();
  let processStarted!: () => void, consumerJoined!: () => void;
  const started = new Promise<void>(resolve => { processStarted = resolve; });
  const joined = new Promise<void>(resolve => { consumerJoined = resolve; });
  const bAddListener = b.signal.addEventListener.bind(b.signal);
  b.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    bAddListener(...args);
    if (args[0] === 'abort') consumerJoined();
  }) as AbortSignal['addEventListener'];
  const concurrentSpawn = childProcess.spawn;
  let sharedChildClosed = false, sharedDecodes = 0;
  childProcess.spawn = function (command: string, args: string[], options: object) {
    const isStrip = String(command).toLowerCase().includes('ffmpeg') && args.some(arg => arg.includes('tile=10x1'));
    const child = concurrentSpawn.call(childProcess, command, isStrip ? ['-readrate', '0.5', ...args] : args, options);
    if (isStrip) {
      sharedDecodes++;
      child.stderr?.on('data', chunk => { if (String(chunk).includes('Stream mapping:')) processStarted(); });
      child.once('close', () => { sharedChildClosed = true; });
    }
    return child;
  } as typeof childProcess.spawn;
  module.syncBuiltinESMExports();
  const coldInput = { ...input, storageRoot: cancellationRoot };
  const aResult = shared.materializeVideoScrubStrip({ ...coldInput, signal: a.signal }).then(
    value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
  let bResult: typeof aResult | undefined;
  try {
    await Promise.race([started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('real strip FFmpeg did not start')), 5000).unref())]);
    bResult = shared.materializeVideoScrubStrip({ ...coldInput, signal: b.signal }).then(
      value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
    await Promise.race([joined, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('second strip consumer did not join')), 5000).unref())]);
    assert.equal(sharedChildClosed, false, 'cancellation must overlap a real running FFmpeg');
    const abortAt = performance.now();
    a.abort();
    const aOutcome = await aResult, aElapsedMs = performance.now() - abortAt, closedAtAReturn = sharedChildClosed;
    const bOutcome = await bResult;
    console.log('Shared strip cancellation:', JSON.stringify({ a: aOutcome.status, aError: aOutcome.status === 'rejected' ? aOutcome.reason?.name : null,
      b: bOutcome.status, bError: bOutcome.status === 'rejected' ? bOutcome.reason?.name : null, bAborted: b.signal.aborted, aElapsedMs, closedAtAReturn, sharedDecodes }));
    assert.equal(aOutcome.status, 'rejected');
    if (aOutcome.status === 'rejected') assert.equal(aOutcome.reason.name, 'AbortError');
    assert.equal(b.signal.aborted, false);
    assert.equal(bOutcome.status, 'fulfilled', 'live consumer B must not inherit creator A cancellation');
    assert.ok(aElapsedMs < 500 && !closedAtAReturn, 'cancelled A must exit promptly while live B continues decoding');
    assert.equal(sharedDecodes, 1, 'live consumers share one real decode');
    if (bOutcome.status === 'fulfilled') {
      const meta = await sharp(bOutcome.value.absolutePath).metadata();
      assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 2400, 180]);
    }
  } finally {
    a.abort(); b.abort();
    await Promise.allSettled([aResult, ...(bResult ? [bResult] : [])]);
    childProcess.spawn = concurrentSpawn; module.syncBuiltinESMExports();
  }
  console.log('PASS cancelling creator A leaves live B decoding and publishing one shared strip');

  for (const [stage, changeSource] of [['read', false], ['read', true], ['encode', false]] as const) {
    const retryRoot = path.join(root, `retry-${stage}-${changeSource}`), retrySource = path.join(root, `retry-${stage}-${changeSource}.mp4`);
    fs.mkdirSync(retryRoot); fs.copyFileSync(source, retrySource);
    const retryInput = { ...input, storageRoot: retryRoot, sourcePath: retrySource };
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), rejoined = Promise.withResolvers<void>();
    const last = new AbortController(), next = new AbortController();
    let held = false, lastSettled = false;
    const hold = async () => { held = true; entered.resolve(); await resume.promise; };
    const readFile = fs.promises.readFile;
    fs.promises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (stage === 'read' && !held && String(args[0]).startsWith(retryRoot) && String(args[0]).endsWith('.tmp.jpg')) await hold();
      return Reflect.apply(readFile, fs.promises, args);
    }) as typeof readFile;
    const prototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> }, toBuffer = prototype.toBuffer;
    prototype.toBuffer = async function (this: sharp.Sharp) {
      if (stage === 'encode' && !held) await hold();
      return toBuffer.call(this);
    };
    const addListener = next.signal.addEventListener.bind(next.signal);
    next.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      addListener(...args); if (args[0] === 'abort') rejoined.resolve();
    }) as AbortSignal['addEventListener'];
    module.syncBuiltinESMExports();
    const lastResult = shared.materializeVideoScrubStrip({ ...retryInput, signal: last.signal });
    const lastCompletion = lastResult.then(() => { lastSettled = true; }, () => { lastSettled = true; });
    let nextResult: ReturnType<typeof shared.materializeVideoScrubStrip> | undefined, nextCompletion: Promise<unknown> | undefined;
    try {
      await entered.promise;
      last.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(lastSettled, false, `last cancellation must drain actual ${stage} before returning`);
      nextResult = shared.materializeVideoScrubStrip({ ...retryInput, signal: next.signal });
      nextCompletion = Promise.allSettled([nextResult]);
      await rejoined.promise;
      if (changeSource) fs.appendFileSync(retrySource, 'changed-during-drain');
      resume.resolve();
      await assert.rejects(lastResult, { name: 'AbortError' });
      if (changeSource) {
        await assert.rejects(nextResult, /视频素材文件已经变化/);
        assert.deepEqual(fs.readdirSync(path.join(retryRoot, '.preview-thumbnails', 'video-strips')), [], 'changed source must never publish under its old fingerprint');
      } else {
        const retried = await nextResult;
        assert.equal((await sharp(retried.absolutePath).metadata()).format, 'webp', 'new live entry must not inherit a draining job rejection');
      }
      assert.ok(!fs.readdirSync(path.join(retryRoot, '.preview-thumbnails', 'video-strips')).some(name => name.includes('.tmp')));
      console.log(`PASS last cancellation drains ${stage}; reentry ${changeSource ? 'rejects changed source without cache pollution' : 'starts fresh after cleanup'}`);
    } finally {
      resume.resolve(); last.abort(); next.abort();
      await Promise.allSettled([lastCompletion, ...(nextCompletion ? [nextCompletion] : [])]);
      fs.promises.readFile = readFile; prototype.toBuffer = toBuffer; module.syncBuiltinESMExports();
    }
  }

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
  const { scheduleAssetThumbnailWarmup, stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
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
  console.log('PASS import schedules strip generation');
  const { verifyScrubStripRoute } = await import('./batch-pool-scrub-strip-auth.fixture.ts');
  await verifyScrubStripRoute(root, source);
  // After the owner leaves, shutdown must still drain the real shared job,
  // including filesystem work after FFmpeg has already closed.
  const shutdownSource = path.join(root, 'shutdown-source.mp4');
  fs.writeFileSync(shutdownSource, Buffer.concat([fs.readFileSync(source), Buffer.from('shared-shutdown')]));
  const shutdownFingerprint = createHash('sha256').update(fs.readFileSync(shutdownSource)).digest('hex');
  const shutdownAsset = createAsset(warmDb, { projectId: 'project', sourceKind: 'linked', mediaKind: 'video',
    locationJson: { kind: 'linked', absolutePath: shutdownSource }, contentFingerprint: `sha256:${shutdownFingerprint}` });
  warmDb.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES ('shutdown-source', ?, 'linked', ?, 'healthy', '2026-12-04')`).run(shutdownAsset, JSON.stringify({ kind: 'linked', absolutePath: shutdownSource }));
  await batch.materializeProjectAssetThumbnail(warmDb, 'project', shutdownAsset);
  const owner = new AbortController();
  const live = new AbortController();
  const writing = Promise.withResolvers<void>(), resumeWrite = Promise.withResolvers<void>();
  const liveJoined = Promise.withResolvers<void>();
  const liveAddListener = live.signal.addEventListener.bind(live.signal);
  live.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    liveAddListener(...args);
    if (args[0] === 'abort') liveJoined.resolve();
  }) as AbortSignal['addEventListener'];
  const originalWriteFile = fs.promises.writeFile;
  fs.promises.writeFile = (async (...args: Parameters<typeof originalWriteFile>) => {
    if (String(args[0]).includes(shutdownFingerprint.slice(0, 40)) && String(args[0]).includes('video-strips') && String(args[0]).endsWith('.tmp')) {
      writing.resolve();
      await resumeWrite.promise;
    }
    return Reflect.apply(originalWriteFile, fs.promises, args);
  }) as typeof originalWriteFile;
  module.syncBuiltinESMExports();
  scheduleAssetThumbnailWarmup(warmDb, 'project', shutdownAsset, owner.signal);
  const warmupWatchdog = setTimeout(() => writing.reject(new Error('real warmup did not reach strip staging')), 5000);
  try { await writing.promise; } finally { clearTimeout(warmupWatchdog); }
  const liveResult = shared.materializeVideoScrubStrip({ ...input, sourcePath: shutdownSource, sourceFingerprint: shutdownFingerprint, signal: live.signal });
  const completions = Promise.allSettled([liveResult]);
  let shutdown: Promise<unknown> | undefined;
  try {
    await liveJoined.promise;
    owner.abort();
    await stopAssetThumbnailWarmup();
    const { gracefulShutdown } = await import('../lib/shutdown.ts');
    let settled = false;
    shutdown = gracefulShutdown({ timeoutMs: 2000 }, { scheduler: null, scriptStudioScheduler: null, canvasScheduler: null,
      closeDatabase: () => undefined, stopSidecar: () => undefined, drainTeam: async () => 0, releaseTeamOwner: () => undefined });
    void shutdown.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    console.log('Shared strip shutdown:', JSON.stringify({ ownerAborted: owner.signal.aborted, liveAborted: live.signal.aborted, shutdownSettledWithWriteHeld: settled }));
    assert.equal(settled, false, 'global shutdown must await actual shared staging I/O after owner A exits');
    resumeWrite.resolve();
    assert.deepEqual(await shutdown, { stopped: true, pendingTasks: 0 });
    await assert.rejects(liveResult, { name: 'AbortError' });
    assert.equal(live.signal.aborted, false, 'global shutdown cancels the job independently of HTTP consumer signals');
    assert.deepEqual(fs.readdirSync(strips).filter(name => name.startsWith(shutdownFingerprint.slice(0, 40))), [], 'shutdown removes all unpublished staging bytes');
    const laterRoot = path.join(root, 'after-drain');
    fs.mkdirSync(laterRoot);
    await shared.materializeVideoScrubStrip({ ...input, storageRoot: laterRoot });
    fs.rmSync(laterRoot, { recursive: true, force: true });
    console.log('PASS global shutdown drains shared staging I/O after real warmup owner exits; later foreground generation remains available');
  } finally {
    resumeWrite.resolve(); owner.abort(); live.abort();
    await completions;
    await shutdown;
    fs.promises.writeFile = originalWriteFile; module.syncBuiltinESMExports();
  }
  } finally {
    await stopAssetThumbnailWarmup();
    warmDb.close();
  }
  await cache.stopPreviewThumbnailWarmup();
} finally {
  childProcess.spawn = spawn;
  module.syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}
