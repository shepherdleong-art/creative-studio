import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';

import { toPreviewThumbnailUrl } from '../lib/media-core/preview-thumbnail-url.ts';

module.register('./typescript-extension-loader.mjs', import.meta.url);

assert.equal(toPreviewThumbnailUrl('/api/images/inputs/a.png', 480), '/api/images/inputs/a.png?thumbnail=480');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-thumbnail-spec-v2-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';

const storageRoot = path.join(root, 'storage');
const inputDirectory = path.join(storageRoot, 'inputs');
const cacheRoot = path.join(storageRoot, '.preview-thumbnails');
const cacheVersion = 'v2';
fs.mkdirSync(inputDirectory, { recursive: true });

Reflect.set(globalThis, Symbol.for('creative-studio.preview-thumbnails'), {
  inflight: new Map(), verifiedSources: new Map(), usage: new Map(),
  queued: new Map(), warming: new Map(), legacyCleanup: new Map(), stopping: false,
});

const { createLocalAccessContext, runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { managedMediaEtag } = await import('../lib/media-core/conditional-cache.ts');
const {
  imageThumbnailResponse,
  removePreviewThumbnails,
  stopPreviewThumbnailWarmup,
} = await import('../lib/media-core/image-thumbnail.ts');

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const grants = new Map<string, { fileId: string; seriesId: string; version: number; sha256: string }>();
const teamContext = {
  ...createLocalAccessContext(),
  kind: 'team' as const,
  actor: { userId: 'spec-v2-user', role: 'employee' as const },
  authorizeFileRead(absolutePath: string) {
    const grant = grants.get(path.resolve(absolutePath));
    if (!grant) throw Object.assign(new Error('图片文件不可用'), { code: 'ENOENT' });
    return grant;
  },
};

function cacheFile(size: 240 | 480 | 1280, fingerprint: string): string {
  return path.join(cacheRoot, cacheVersion, String(size), fingerprint + '.webp');
}

function legacyCacheFile(size: 240 | 480 | 1280, fingerprint: string): string {
  return path.join(cacheRoot, String(size), fingerprint + '.webp');
}

async function createSource(
  name: string,
  width: number,
  height: number,
  bands: Array<{ height: number; color: string }> = [{ height, color: '#3f6fa8' }],
): Promise<{ file: string; fingerprint: string }> {
  const file = path.join(inputDirectory, name);
  const rects = [];
  let y = 0;
  for (const band of bands) {
    rects.push(`<rect x="0" y="${y}" width="${width}" height="${band.height}" fill="${band.color}"/>`);
    y += band.height;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rects.join('')}</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(file);
  const fingerprint = digest(fs.readFileSync(file));
  grants.set(path.resolve(file), {
    fileId: `file-${name}`, seriesId: `series-${name}`, version: 1, sha256: fingerprint,
  });
  return { file, fingerprint };
}

async function readThumbnail(
  file: string,
  size: 240 | 480 | 1280,
  ifNoneMatch?: string,
): Promise<Response> {
  return runWithAccessContext(teamContext, () => imageThumbnailResponse(
    new Request(`https://studio.example.test/api/images/${size}?thumbnail=${size}`, {
      headers: ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {},
    }),
    file,
    size,
    storageRoot,
  ));
}

async function dimensions(response: Response): Promise<{ width?: number; height?: number; bytes: Buffer }> {
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const metadata = await sharp(bytes).metadata();
  return { width: metadata.width, height: metadata.height, bytes };
}

async function pixel(file: Buffer, left: number, top: number): Promise<number[]> {
  return sharp(file).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer()
    .then((buffer) => [...buffer]);
}

function assertPixelNear(actual: number[], expected: number[], message: string): void {
  assert.equal(actual.length, expected.length, message);
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) <= 4,
    `${message}: channel ${index} expected ${expected[index]} but received ${value}`));
}

try {
  for (const size of [240, 480, 1280] as const) {
    fs.mkdirSync(path.dirname(legacyCacheFile(size, 'a'.repeat(64))), { recursive: true });
    for (const suffix of ['', '.sha256', '.access']) {
      fs.writeFileSync(legacyCacheFile(size, 'a'.repeat(64)) + suffix, 'legacy');
    }
  }

  const normal = await createSource('normal.png', 1000, 1600);
  const normalPreview = await dimensions(await readThumbnail(normal.file, 480));
  assert.deepEqual([normalPreview.width, normalPreview.height], [480, 768],
    '480 keeps proportional sizing when the source is at most 2:1 tall');

  const exactTwoToOne = await createSource('exact-2x1.png', 1000, 2000);
  const exactPreview = await dimensions(await readThumbnail(exactTwoToOne.file, 480));
  assert.deepEqual([exactPreview.width, exactPreview.height], [480, 960],
    'exactly 2:1 remains on the existing proportional path');

  const tall = await createSource('tall.png', 1000, 12000, [
    { height: 500, color: '#ff0000' },
    { height: 10000, color: '#0000ff' },
    { height: 1500, color: '#00ff00' },
  ]);
  const tallPreview = await dimensions(await readThumbnail(tall.file, 480));
  assert.deepEqual([tallPreview.width, tallPreview.height], [480, 960],
    '480 cover-crops images taller than 2:1');
  assertPixelNear(await pixel(tallPreview.bytes, 0, 0), [255, 0, 0],
    'the 480 crop starts at the top of the source');
  assertPixelNear(await pixel(tallPreview.bytes, 0, 959), [0, 0, 255],
    'the 480 crop excludes the lower source bands');

  const small = await createSource('small.png', 300, 1800, [
    { height: 300, color: '#ff0000' },
    { height: 1500, color: '#0000ff' },
  ]);
  const smallPreview = await dimensions(await readThumbnail(small.file, 480));
  assert.deepEqual([smallPreview.width, smallPreview.height], [300, 600],
    'narrow tall sources are not enlarged; the 1:2 crop uses the source width');
  assertPixelNear(await pixel(smallPreview.bytes, 0, 0), [255, 0, 0],
    'narrow-source crop also starts at the top');

  const tall240 = await dimensions(await readThumbnail(tall.file, 240));
  assert.deepEqual([tall240.width, tall240.height], [20, 240], '240 behavior is unchanged');
  const wide = await createSource('wide.png', 2000, 1200);
  const wide1280 = await dimensions(await readThumbnail(wide.file, 1280));
  assert.deepEqual([wide1280.width, wide1280.height], [1280, 768],
    '1280 remains width-limited and proportional');

  const expectedTallCache = cacheFile(480, tall.fingerprint);
  assert.equal(fs.existsSync(expectedTallCache), true, '480 cache lives under the v2 layout');
  const expectedLegacy = [240, 480, 1280].map((size) =>
    path.dirname(legacyCacheFile(size as 240 | 480 | 1280, 'a'.repeat(64))));
  const cleanupDeadline = performance.now() + 3000;
  while (expectedLegacy.some((directory) => fs.existsSync(directory)) && performance.now() < cleanupDeadline) {
    await delay(10);
  }
  assert.deepEqual(expectedLegacy.filter((directory) => fs.existsSync(directory)), [],
    'the first cache use removes the unversioned legacy directories');

  await dimensions(await readThumbnail(tall.file, 480));
  const access = expectedTallCache + '.access';
  assert.equal(fs.existsSync(access), true);
  const webpMtime = fs.statSync(expectedTallCache).mtimeMs;
  const recent = new Date(Date.now() - 2 * 60 * 1000);
  fs.utimesSync(access, recent, recent);
  const recentAccessMtime = fs.statSync(access).mtimeMs;
  await dimensions(await readThumbnail(tall.file, 480));
  assert.equal(fs.statSync(access).mtimeMs, recentAccessMtime,
    'fresh access sidecars are not rewritten on every cache hit');
  assert.equal(fs.statSync(expectedTallCache).mtimeMs, webpMtime,
    'access updates never touch the WebP mtime');

  const stale = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(access, stale, stale);
  await dimensions(await readThumbnail(tall.file, 480));
  const refreshedAccessMtime = fs.statSync(access).mtimeMs;
  assert.ok(refreshedAccessMtime > stale.getTime() + 1000,
    'access sidecars older than the throttle window are refreshed');

  const first = await readThumbnail(tall.file, 480);
  assert.equal(first.status, 200);
  const currentEtag = first.headers.get('ETag')!;
  const grant = grants.get(path.resolve(tall.file))!;
  const oldEtag = runWithAccessContext(teamContext, () =>
    managedMediaEtag(grant, ['preview-thumbnail', 480]));
  assert.notEqual(currentEtag, oldEtag, 'the 480 ETag includes the v2 specification');
  const oldConditional = await readThumbnail(tall.file, 480, oldEtag);
  assert.equal(oldConditional.status, 200, 'an old ETag cannot reuse the v2 representation');
  assert.notEqual(oldConditional.headers.get('ETag'), oldEtag);

  const unrelatedFingerprint = 'b'.repeat(64);
  for (const size of [240, 480, 1280] as const) {
    for (const file of [cacheFile(size, tall.fingerprint), legacyCacheFile(size, tall.fingerprint)]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      for (const suffix of ['', '.sha256', '.access']) fs.writeFileSync(file + suffix, 'preview');
    }
  }
  const unrelated = cacheFile(480, unrelatedFingerprint);
  fs.mkdirSync(path.dirname(unrelated), { recursive: true });
  fs.writeFileSync(unrelated, 'unrelated');
  removePreviewThumbnails(storageRoot, tall.fingerprint);
  for (const size of [240, 480, 1280] as const) {
    for (const file of [cacheFile(size, tall.fingerprint), legacyCacheFile(size, tall.fingerprint)]) {
      for (const suffix of ['', '.sha256', '.access']) {
        assert.equal(fs.existsSync(file + suffix), false, `removePreviewThumbnails removes ${file}${suffix}`);
      }
    }
  }
  assert.equal(fs.existsSync(unrelated), true, 'removal is scoped to one fingerprint');

  const heldSource = tall.file + '.hold';
  fs.renameSync(tall.file, heldSource);
  const conditionalWithoutCache = await readThumbnail(tall.file, 480, currentEtag);
  assert.equal(conditionalWithoutCache.status, 304,
    'a matching authorized ETag returns 304 without reading or regenerating the missing cache');
  assert.equal((await conditionalWithoutCache.arrayBuffer()).byteLength, 0);
  fs.renameSync(heldSource, tall.file);

  console.log('PASS: 480 v2 crop/cache/ETag/access/cleanup behavior');
} finally {
  await stopPreviewThumbnailWarmup();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
