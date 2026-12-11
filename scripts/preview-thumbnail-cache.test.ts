import assert from 'node:assert/strict';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { setTimeout as delay } from 'node:timers/promises';
import module from 'node:module';
import { mock } from 'node:test';
import { toPreviewThumbnailUrl } from '../lib/media-core/preview-thumbnail-url.ts';

module.register('./typescript-extension-loader.mjs', import.meta.url);
type Resolve = (specifier: string, context: object) => unknown;
const { registerHooks } = module as unknown as {
  registerHooks(hooks: { resolve: (specifier: string, context: object, nextResolve: Resolve) => unknown }): void;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'next/server' ? 'next/server.js' : specifier, context);
  },
});

assert.equal(toPreviewThumbnailUrl('/api/images/inputs/a.png'), '/api/images/inputs/a.png?thumbnail=480');
assert.equal(toPreviewThumbnailUrl('/api/images/inputs/a.png?mode=workbench&thumbnail=1#image'),
  '/api/images/inputs/a.png?mode=workbench&thumbnail=480#image');
assert.equal(toPreviewThumbnailUrl('/api/images/inputs/a.png', 240), '/api/images/inputs/a.png?thumbnail=1');
assert.equal(toPreviewThumbnailUrl('/api/images/inputs/a.png', 1280), '/api/images/inputs/a.png?thumbnail=1280');
assert.equal(toPreviewThumbnailUrl('/api/images/../videos/a.jpg'), '/api/images/../videos/a.jpg');
assert.equal(toPreviewThumbnailUrl('https://example.test/api/images/a.png'), 'https://example.test/api/images/a.png');
assert.equal(
  toPreviewThumbnailUrl('/api/script-studio/template-assets/asset-a', 480),
  '/api/script-studio/template-assets/asset-a?thumbnail=480',
  '脚本模板参考图必须真正请求 480 档预览',
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-thumbnail-cache-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const storageRoot = path.join(root, 'storage');
const cacheDirectory = path.join(storageRoot, '.preview-thumbnails');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const thumbnail = (hash: string) => path.join(cacheDirectory, 'v2', '480', hash + '.webp');
const sharpPrototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> };
const originalToBuffer = sharpPrototype.toBuffer;
const source = path.join(storageRoot, 'inputs', 'preview.png');
fs.mkdirSync(path.dirname(source), { recursive: true });
await sharp({ create: { width: 800, height: 1200, channels: 3, background: '#df8a48' } }).png().toFile(source);

const uploadStage = fs.readFileSync(new URL('../components/one-click-film/UploadStage.tsx', import.meta.url), 'utf8');
const scriptStudioPanel = fs.readFileSync(new URL('../components/script-studio/ScriptStudioPanel.tsx', import.meta.url), 'utf8');
const sellingPointEvidence = fs.readFileSync(new URL('../components/script-studio/SellingPointEvidence.tsx', import.meta.url), 'utf8');
assert.match(uploadStage, /toPreviewThumbnailUrl\(image\.url,\s*480\)/,
  'one-click-film list previews use the 480 cache');
assert.match(scriptStudioPanel, /toPreviewThumbnailUrl\(asset\.imageUrl,\s*480\)/,
  'script-studio asset list previews use the 480 cache');
assert.doesNotMatch(sellingPointEvidence, /toPreviewThumbnailUrl/,
  'selling-point evidence keeps the original pixels');

try {
  // A Next development process can retain this state across a module reload.
  Reflect.set(globalThis, Symbol.for('creative-studio.preview-thumbnails'), {
    inflight: new Map(), verifiedSources: new Map(), usage: new Map(),
    queued: new Map(), warming: new Map(), stopping: false,
  });
  const { GET } = await import('../app/api/images/[...path]/route.ts');
  const response = await GET(new Request('http://localhost:3000/api/images/inputs/preview.png?thumbnail=480'), {
    params: Promise.resolve({ path: ['inputs', 'preview.png'] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/webp');
  const metadata = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
  assert.equal(metadata.width, 480);
  assert.equal(metadata.height, 720);
  const { runWithAccessContext, createLocalAccessContext } = await import('../lib/media-core/access-context.ts');
  const { imageThumbnailResponse, stopPreviewThumbnailWarmup, trackPreviewThumbnailStaging } = await import('../lib/media-core/image-thumbnail.ts');
  const readTeam = (original: string, fingerprint: string) => {
    const context = {
      ...createLocalAccessContext(),
      kind: 'team' as const,
      authorizeFileRead: () => ({ fileId: 'test-file', seriesId: 'test-file', version: 1, sha256: fingerprint }),
    };
    return runWithAccessContext(context, () => imageThumbnailResponse(
      new Request('https://studio.example.test/api/images/preview.png?thumbnail=480'),
      original,
      480,
      storageRoot,
    ));
  };
  const fingerprint = digest(fs.readFileSync(source));
  const cached = thumbnail(fingerprint);
  let renders = 0;
  sharpPrototype.toBuffer = function () {
    renders++;
    return originalToBuffer.call(this);
  };
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  const interrupted = thumbnail('a'.repeat(64)) + '.00000000-0000-4000-8000-000000000000.tmp';
  const frameDir = path.join(cacheDirectory, 'video-frames');
  fs.mkdirSync(frameDir, { recursive: true });
  const extracting = path.join(frameDir, `${'c'.repeat(40)}-unmanaged-v2-2-480.webp.00000000-0000-4000-8000-000000000000.tmp.jpg`);
  const orphanFrame = extracting.replace('-v2-2-', '-v2-3-');
  const untrackFrame = trackPreviewThumbnailStaging(extracting);
  fs.writeFileSync(extracting, 'active frame extraction');
  const leftovers = [interrupted, interrupted + '.sha256', thumbnail('b'.repeat(64)) + '.sha256', orphanFrame];
  for (const file of leftovers) fs.writeFileSync(file, 'orphan');
  const scanStarted = Promise.withResolvers<void>();
  const resumeScan = Promise.withResolvers<void>();
  const originalReaddir = fs.promises.readdir;
  const firstPair = () => Promise.all([readTeam(source, fingerprint), readTeam(source, fingerprint)]);
  let pair: Awaited<ReturnType<typeof firstPair>>;
  try {
    fs.promises.readdir = (async (...args: Parameters<typeof originalReaddir>) => {
      if (String(args[0]).startsWith(cacheDirectory)) {
        scanStarted.resolve();
        await resumeScan.promise;
      }
      return originalReaddir(...args);
    }) as typeof originalReaddir;
    module.syncBuiltinESMExports();
    const reads = firstPair();
    const deadline = delay(4000, undefined, { ref: false }).then(() => assert.fail('cache scan blocked the first preview'));
    await Promise.race([scanStarted.promise, deadline]);
    pair = await Promise.race([reads, deadline]);
  } finally {
    resumeScan.resolve();
    fs.promises.readdir = originalReaddir;
    module.syncBuiltinESMExports();
  }
  const [first, concurrent] = pair;
  const cleanupDeadline = performance.now() + 3000;
  while (leftovers.some(file => fs.existsSync(file)) && performance.now() < cleanupDeadline) await delay(10);
  assert.deepEqual(leftovers.filter(file => fs.existsSync(file)), []);
  assert.equal(fs.existsSync(extracting), true, 'a cache scan must not unlink a frame being extracted');
  untrackFrame();
  fs.unlinkSync(extracting);
  assert.equal(first.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(first.headers.get('ETag') ?? '', /^"[a-f0-9]{64}"$/);
  assert.match(first.headers.get('Vary') ?? '', /Cookie/i);
  const firstBytes = Buffer.from(await first.arrayBuffer());
  assert.deepEqual(Buffer.from(await concurrent.arrayBuffer()), firstBytes);
  assert.equal(renders, 1, 'concurrent GETs share one render');
  assert.deepEqual(fs.readFileSync(cached), firstBytes, 'first team request must publish a disk copy');
  const { projectAssetMediaResponse } = await import('../lib/media-core/project-asset-media-response.ts');
  const batchRead = (etag?: string) => projectAssetMediaResponse(new Request('http://localhost/thumbnail', {
    headers: etag ? { 'If-None-Match': etag } : {},
  }), cached, 'image/webp', {}, undefined, { cacheControl: 'private, no-cache', etagParts: ['batch-thumbnail', fingerprint, cached] });
  const batch = batchRead();
  const batchEtag = batch.headers.get('ETag')!;
  assert.ok(batchEtag);
  await batch.arrayBuffer();
  const cachedIdentity = fs.statSync(cached, { bigint: true });
  const second = await readTeam(source, fingerprint);
  const afterRead = fs.statSync(cached, { bigint: true });
  assert.deepEqual([afterRead.mtimeNs, afterRead.ctimeNs], [cachedIdentity.mtimeNs, cachedIdentity.ctimeNs],
    'normal 480px reads preserve the file identity used by batch conditional downloads');
  assert.equal(fs.statSync(cached + '.access').size, 0);
  assert.equal(batchRead(batchEtag).status, 304);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), firstBytes);
  assert.equal(renders, 1, 'disk hits must skip sharp');
  // Windows can report the original stat tuple after an in-place replacement.
  const unchangedSource = fs.readFileSync(source);
  const candidate = path.join(path.dirname(source), 'same-stat.png');
  const original = Buffer.concat([unchangedSource, Buffer.alloc(160 * 1024)]);
  fs.writeFileSync(candidate, original);
  const sameStatFingerprint = digest(original);
  await readTeam(candidate, sameStatFingerprint);
  const originalLstat = fs.lstatSync;
  const fixedStat = originalLstat(candidate);
  const handle = await open(candidate);
  const prototype = Object.getPrototypeOf(handle) as Pick<typeof handle, 'stat'>;
  await handle.close();
  const originalStat = prototype.stat;
  const sameSizeDamaged = Buffer.from(original);
  sameSizeDamaged[sameSizeDamaged.length - 17] = 255;
  fs.writeFileSync(candidate, sameSizeDamaged);
  try {
    // This branch makes the equipment-independent race reproducible even on hosts
    // where the actual ctime would usually reveal the replacement.
    prototype.stat = async function (this: typeof handle, ...args) {
      const stat = await originalStat.apply(this, args);
      return stat.ino === fixedStat.ino && stat.dev === fixedStat.dev ? fixedStat : stat;
    } as typeof originalStat;
    Object.defineProperty(fs, 'lstatSync', { value: (name: fs.PathLike, ...args: []) => name === candidate ? fixedStat
      : originalLstat(name, ...args) });
    await assert.rejects(readTeam(candidate, sameStatFingerprint), { code: 'ENOENT' });
  } finally {
    prototype.stat = originalStat;
    Object.defineProperty(fs, 'lstatSync', { value: originalLstat });
    fs.rmSync(thumbnail(sameStatFingerprint));
    fs.rmSync(thumbnail(sameStatFingerprint) + '.sha256');
  }
  renders--;
  fs.writeFileSync(cached, 'corrupt');
  const repaired = await readTeam(source, fingerprint);
  assert.deepEqual(Buffer.from(await repaired.arrayBuffer()), firstBytes, 'a corrupt copy must be regenerated');
  assert.deepEqual(fs.readFileSync(cached), firstBytes);
  fs.rmSync(cacheDirectory, { recursive: true });
  assert.deepEqual(Buffer.from(await (await readTeam(source, fingerprint)).arrayBuffer()), firstBytes, 'deleted cache directory rebuilds');
  assert.deepEqual(fs.readFileSync(cached), firstBytes);
  assert.equal(renders, 3);
  const a = path.join(path.dirname(source), 'a.png');
  const b = path.join(path.dirname(source), 'b.png');
  await sharp({ create: { width: 800, height: 1200, channels: 3, background: '#78a193' } }).png().toFile(a);
  await sharp({ create: { width: 800, height: 1200, channels: 3, background: '#afc2fa' } }).png().toFile(b);
  const hashA = digest(fs.readFileSync(a));
  const hashB = digest(fs.readFileSync(b));
  const bytesA = (await (await readTeam(a, hashA)).arrayBuffer()).byteLength;
  const bytesB = (await (await readTeam(b, hashB)).arrayBuffer()).byteLength;
  fs.rmSync(thumbnail(hashB));
  fs.rmSync(thumbnail(hashB) + '.sha256');
  const old = new Date('2025-01-01');
  fs.utimesSync(cached, old, old); // Initially this is the oldest.
  fs.utimesSync(thumbnail(hashA), new Date('2025-01-02'), new Date('2025-01-02'));
  await readTeam(source, fingerprint); // Refresh the oldest and make A the least recently used.
  process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES = String(Math.ceil((Math.max(firstBytes.length, bytesA) + bytesB + 128) / 0.9));
  await readTeam(b, hashB);
  const evictionDeadline = performance.now() + 3000;
  while ((fs.existsSync(thumbnail(hashA)) || fs.existsSync(thumbnail(hashA) + '.sha256')) && performance.now() < evictionDeadline) await delay(10);
  assert.equal(fs.existsSync(thumbnail(hashA)), false);
  assert.equal(fs.existsSync(thumbnail(hashA) + '.sha256'), false);
  assert.equal(fs.existsSync(cached), true);
  assert.equal(fs.existsSync(thumbnail(hashB)), true);
  delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;
  sharpPrototype.toBuffer = originalToBuffer;
  console.log('PASS: 480px WebP, in-flight deduplication, disk hits, cache recovery and access-ordered eviction');

  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
  const db = new Database(':memory:');
  const { TEAM_SERVICE_MIGRATIONS } = await import('../lib/team-service/schema.ts');
  for (const migration of TEAM_SERVICE_MIGRATIONS) db.exec(migration.sql);
  db.exec("INSERT INTO team_users (id, employeeId, displayName, role, status, passwordHash, mustChangePassword, sessionVersion, createdAt, updatedAt) VALUES ('employee', '0001', 'Employee', 'employee', 'active', 'fixture', 0, 1, '2026-12-01', '2026-12-01')");
  const { registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
  const { registerReadyTeamFile } = await import('../lib/team-service/files/registry.ts');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); CREATE TABLE image_assets (id TEXT PRIMARY KEY, projectId TEXT, path TEXT, originalPath TEXT, processedPath TEXT); INSERT INTO projects VALUES ('preview')");
  const ref = { resourceType: 'project', resourceId: 'preview' };
  registerRootScope(db, { ...ref, ownerUserId: 'employee' });

  const outputs = path.join(storageRoot, 'outputs');
  fs.mkdirSync(outputs);
  const generated = path.join(outputs, 'generated.png');
  const rolledBack = path.join(outputs, 'rollback.png');
  await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#4a6721' } }).png().toFile(generated);
  await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#eed2fa' } }).png().toFile(rolledBack);
  const managed = (absolutePath: string) => registerReadyTeamFile(db, {
    storageRoot, absolutePath, mimeType: 'image/png', ownerUserId: 'employee', references: [ref],
  });

  const renderStarted = Promise.withResolvers<void>();
  const resumeRender = Promise.withResolvers<void>();
  renders = 0;
  sharpPrototype.toBuffer = async function () {
    renders++;
    renderStarted.resolve();
    await resumeRender.promise;
    return originalToBuffer.call(this);
  };
  try {
    assert.throws(db.transaction(() => {
      managed(rolledBack);
      throw new Error('rollback');
    }).immediate, /rollback/);
    const result = db.transaction(() => managed(generated)).immediate();
    const warmed = thumbnail(result.sha256);
    await Promise.race([renderStarted.promise, delay(2000).then(() => {
      assert.fail('committed generated image should start background rendering');
    })]);
    assert.equal(renders, 1, 'rolled-back generation must never reach sharp');
    assert.equal(fs.existsSync(warmed), false, 'registration must return while background compression is stalled');
    resumeRender.resolve();
    const until = performance.now() + 2500;
    while (!fs.existsSync(warmed) && performance.now() < until) await delay(10);
    const preview = await sharp(fs.readFileSync(warmed)).metadata();
    assert.equal(preview.width, 480);
    assert.equal(preview.height, 320);
    assert.equal(renders, 1);
    console.log('PASS: nested generated-file publication returns during warmup; rollback never renders');
    const { softDeleteResource, requestPermanentCleanup, runPermanentCleanup } = await import('../lib/team-service/lifecycle/index.ts');
    const actor = { userId: 'employee', role: 'admin' as const };
    const video = path.join(outputs, 'fixture.mp4');
    fs.writeFileSync(video, 'managed video fixture');
    const videoFile = registerReadyTeamFile(db, {
      storageRoot, absolutePath: video, mimeType: 'video/mp4', ownerUserId: 'employee', references: [ref],
    });
    const framePrefix = videoFile.sha256.slice(0, 40) + '-fixture-v2-0-';
    const videoFrames = ['480.webp', '960-cover-3x4.webp'].flatMap(name =>
      ['', '.sha256', '.access'].map(suffix => path.join(frameDir, framePrefix + name + suffix)));
    const unrelatedFrame = path.join(frameDir, 'd'.repeat(40) + '-fixture-v2-0-480.webp');
    fs.mkdirSync(frameDir, { recursive: true });
    for (const file of [...videoFrames, unrelatedFrame]) fs.writeFileSync(file, 'fixture');
    softDeleteResource(db, actor, ref);
    const job = requestPermanentCleanup(db, actor, ref);
    const readdirSync = fs.readdirSync;
    const lockedDirectory = mock.method(fs, 'readdirSync', (...args: Parameters<typeof readdirSync>) => {
      if (args[0] === frameDir && !fs.existsSync(video)) {
        throw Object.assign(new Error('fixture cache directory busy'), { code: 'EBUSY' });
      }
      return readdirSync(...args);
    });
    try {
      assert.equal(runPermanentCleanup(db, { jobId: job.id, storageRoot }).status, 'failed');
      assert.equal(fs.existsSync(video), false, 'the source was already unlinked before the cache cleanup failed');
    } finally {
      lockedDirectory.mock.restore();
    }
    assert.equal(runPermanentCleanup(db, { jobId: job.id, storageRoot }).status, 'completed');
    assert.equal(fs.existsSync(generated), false);
    assert.equal(fs.existsSync(warmed), false, 'physical deletion must unlink associated previews');
    assert.equal(fs.existsSync(video), false);
    assert.deepEqual(videoFrames.filter(file => fs.existsSync(file)), [], 'cleanup removes both frame sizes and their sidecars');
    assert.ok(fs.existsSync(unrelatedFrame), 'cleanup must preserve other fingerprints');
    assert.equal(runPermanentCleanup(db, { jobId: job.id, storageRoot }).status, 'completed');

    const inflightRef = { resourceType: 'project', resourceId: 'inflight' };
    db.prepare('INSERT INTO projects VALUES (?)').run(inflightRef.resourceId);
    registerRootScope(db, { ...inflightRef, ownerUserId: 'employee' });
    const inflightStarted = Promise.withResolvers<void>();
    const completeInflight = Promise.withResolvers<void>();
    sharpPrototype.toBuffer = async function () {
      inflightStarted.resolve();
      await completeInflight.promise;
      return originalToBuffer.call(this);
    };
    const inflight = registerReadyTeamFile(db, {
      storageRoot, absolutePath: rolledBack, mimeType: 'image/png', ownerUserId: 'employee', references: [inflightRef],
    });
    try {
      await Promise.race([inflightStarted.promise, delay(2000).then(() => assert.fail('warmup did not start'))]);
      softDeleteResource(db, actor, inflightRef);
      const deleting = requestPermanentCleanup(db, actor, inflightRef);
      assert.equal(runPermanentCleanup(db, { jobId: deleting.id, storageRoot }).status, 'completed');
      assert.equal(fs.existsSync(rolledBack), false);
    } finally {
      completeInflight.resolve();
      await stopPreviewThumbnailWarmup();
    }
    assert.equal(fs.existsSync(thumbnail(inflight.sha256)), false, 'an in-flight result cannot resurrect a deleted preview');
    console.log('PASS: physical cleanup is repeatable and prevents late warmup publication');
  } finally {
    resumeRender.resolve();
    await stopPreviewThumbnailWarmup();
    sharpPrototype.toBuffer = originalToBuffer;
    db.close();
  }
} finally {
  sharpPrototype.toBuffer = originalToBuffer;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
