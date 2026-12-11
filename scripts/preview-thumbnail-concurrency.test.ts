// node scripts/preview-thumbnail-concurrency.test.ts
// Request-path and warmup thumbnail generation share one cancellation-aware,
// process-wide concurrency limit while same-key readers still share one job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-thumbnail-concurrency-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(storageRoot, { recursive: true });

const {
  materializeImageThumbnail,
  schedulePreviewThumbnailWarmup,
  stopPreviewThumbnailWarmup,
} = await import('../lib/media-core/image-thumbnail.ts');

const fingerprint = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const colors = ['#49687f', '#7f6849', '#687f49', '#7f4968', '#49687f', '#8d5c3f', '#3f8d5c', '#5c3f8d'];
const sources: string[] = [];
for (const [index, color] of colors.entries()) {
  const file = path.join(root, `source-${index}.png`);
  await sharp({ create: { width: 800 + index, height: 600 + index, channels: 3, background: color } }).png().toFile(file);
  sources.push(file);
}

const prototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> };
const originalToBuffer = prototype.toBuffer;
const sharpConcurrency = sharp.concurrency();
let active = 0;
let maxActive = 0;
let renders = 0;
let holdCount = 0;
let heldGate: Promise<void> | undefined;
let releaseHeld: (() => void) | undefined;
let heldStarted: PromiseWithResolvers<void> | undefined;

function releaseHeldSlots(): void {
  releaseHeld?.();
}

prototype.toBuffer = async function () {
  renders += 1;
  active += 1;
  maxActive = Math.max(maxActive, active);
  try {
    if (holdCount > 0) {
      holdCount -= 1;
      if (holdCount === 0) heldStarted?.resolve();
      heldGate ??= new Promise<void>(resolve => { releaseHeld = resolve; });
      await heldGate;
    } else {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return await originalToBuffer.call(this);
  } finally {
    active -= 1;
  }
};

function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 8000);
  })]).finally(() => clearTimeout(timer));
}

async function waitForFile(file: string): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!fs.existsSync(file) && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(file), true, `timed out waiting for ${path.basename(file)}`);
}

try {
  const requestRoot = path.join(storageRoot, 'requests');
  const concurrencyJobs = sources.slice(0, 6).map(source => bounded(materializeImageThumbnail({
    storageRoot: requestRoot,
    absolutePath: source,
    fingerprint: fingerprint(source),
  }), 'request thumbnail'));
  await Promise.all(concurrencyJobs);
  assert.equal(maxActive, 2, 'request-path image generation must stay within the shared limit');
  assert.equal(sharp.concurrency(), sharpConcurrency, 'the fix must not change sharp.concurrency()');

  renders = 0;
  maxActive = 0;
  const sharedSource = sources[6];
  const dedupeRoot = path.join(storageRoot, 'dedupe');
  const sharedInput = {
    storageRoot: dedupeRoot,
    absolutePath: sharedSource,
    fingerprint: fingerprint(sharedSource),
  };
  await Promise.all(Array.from({ length: 4 }, () => bounded(
    materializeImageThumbnail(sharedInput),
    'same-key thumbnail',
  )));
  assert.equal(renders, 1, 'same-key concurrent reads must still share one generation job');

  renders = 0;
  maxActive = 0;
  holdCount = 2;
  heldGate = undefined;
  releaseHeld = undefined;
  heldStarted = Promise.withResolvers<void>();
  const held = heldStarted;
  const cancellationRoot = path.join(storageRoot, 'cancellation');
  const owners = sources.slice(0, 2).map(source => bounded(materializeImageThumbnail({
    storageRoot: cancellationRoot,
    absolutePath: source,
    fingerprint: fingerprint(source),
  }), 'held request thumbnail'));
  await bounded(held.promise, 'held generation slots');
  const canceled = Array.from({ length: 2 }, () => new AbortController());
  const canceledJobs = canceled.map((controller, index) => materializeImageThumbnail({
    storageRoot: cancellationRoot,
    absolutePath: sources[index + 2],
    fingerprint: fingerprint(sources[index + 2]),
  }, controller.signal));
  const liveJobs = sources.slice(4, 6).map(source => bounded(materializeImageThumbnail({
    storageRoot: cancellationRoot,
    absolutePath: source,
    fingerprint: fingerprint(source),
  }), 'queued request thumbnail'));
  await new Promise(resolve => setImmediate(resolve));
  for (const controller of canceled) controller.abort();
  await Promise.all(canceledJobs.map(job => assert.rejects(job, { name: 'AbortError' })));
  assert.equal(renders, 2, 'cancelled queued requests must not consume a generation slot');
  releaseHeldSlots();
  await Promise.all([...owners, ...liveJobs]);
  assert.equal(maxActive, 2, 'cancelled requests must not raise request-path concurrency');

  renders = 0;
  maxActive = 0;
  holdCount = 2;
  heldGate = undefined;
  releaseHeld = undefined;
  heldStarted = Promise.withResolvers<void>();
  const warmupRoot = path.join(storageRoot, 'warmup');
  fs.mkdirSync(warmupRoot, { recursive: true });
  const warmupSources = sources.slice(0, 2).map((source, index) => {
    const copied = path.join(warmupRoot, `source-${index}.png`);
    fs.copyFileSync(source, copied);
    return copied;
  });
  for (const source of warmupSources) {
    schedulePreviewThumbnailWarmup({
      storageRoot: warmupRoot,
      absolutePath: source,
      fingerprint: fingerprint(source),
    });
  }
  await bounded(heldStarted.promise, 'warmup generation slots');
  const foreground = sources.slice(2, 4).map(source => bounded(materializeImageThumbnail({
    storageRoot: warmupRoot,
    absolutePath: source,
    fingerprint: fingerprint(source),
  }), 'foreground during warmup'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renders, 2, 'foreground generation must wait for occupied warmup slots');
  releaseHeldSlots();
  await Promise.all(foreground);
  for (const source of warmupSources) {
    const hash = fingerprint(source);
    await waitForFile(path.join(warmupRoot, '.preview-thumbnails', 'v2', '480', `${hash}.webp`));
  }
  await bounded(stopPreviewThumbnailWarmup(), 'warmup stop');
  assert.equal(maxActive, 2, 'request-path and warmup generation must share the same limit');

  console.log('PASS: thumbnail generation limit, cancellation and same-key deduplication');
} finally {
  prototype.toBuffer = originalToBuffer;
  releaseHeldSlots();
  await stopPreviewThumbnailWarmup().catch(() => undefined);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
