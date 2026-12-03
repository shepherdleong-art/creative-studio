import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import type { CanvasTaskContext } from '../lib/creative-canvas/adapters/types.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-seedance-image-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
register('./typescript-extension-loader.mjs', import.meta.url);
const { createCanvasExecutorAdapter } = await import('../lib/creative-canvas/adapters/index.ts');
const { configuredCanvasVideos } = await import('../lib/creative-canvas/adapters/configured-videos.ts');
const { directSeedanceCapability } = await import('../lib/creative-canvas/adapters/seedance-capabilities.ts');
const { registerCanvasCapability } = await import('../lib/creative-canvas/capabilities.ts');
const { SEEDANCE_20, SEEDANCE_25 } = await import('../lib/video-providers/seedance-contract.ts');
const { runFfmpeg } = await import('../lib/ffmpeg.ts');
const { _resetCosMediaCacheForTest } = await import('../lib/cos-media.ts');

const db = new Database(':memory:');
const originalFetch = globalThis.fetch;
try {
  db.exec('CREATE TABLE video_providers (id TEXT, name TEXT, type TEXT, baseUrl TEXT, apiKey TEXT, enabled INTEGER, defaultModel TEXT)');
  for (const [id, type] of [['company-seedance', 'openai-video'], ['jimeng-2-0', 'jimeng']]) {
    db.prepare('INSERT INTO video_providers VALUES (?, ?, ?, ?, ?, 1, ?)').run(id, id, type, 'https://provider.test', 'test', SEEDANCE_25);
  }
  const company = configuredCanvasVideos(db)[0];
  const direct = directSeedanceCapability(SEEDANCE_25);
  const cosDomain = 'canvas-delivery.test';
  Object.assign(process.env, { CREATIVE_STUDIO_COS_SECRET_ID: 'test', CREATIVE_STUDIO_COS_SECRET_KEY: 'test',
    CREATIVE_STUDIO_COS_DOMAIN: cosDomain, CREATIVE_STUDIO_COS_COMPRESS: '1',
    CREATIVE_STUDIO_PUBLIC_BASE_URL: 'https://original.test' });
  let failUpload = false;
  let failedPuts = 0;
  const uploaded = new Map<string, Buffer>();
  const posts: Array<Array<{ type: string; role: string; image_url?: { url: string } }>> = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === cosDomain) {
      if (init?.method !== 'PUT') return new Response('', { status: 404 });
      if (failUpload) {
        failedPuts++;
        return new Response('', { status: 503 });
      }
      uploaded.set(url.pathname, Buffer.from(init.body as Uint8Array));
      return new Response('', { status: 200 });
    }
    assert.equal(url.hostname, 'provider.test');
    assert.equal(init?.method, 'POST');
    posts.push(JSON.parse(String(init.body)).content);
    return Response.json({ id: 'fixture-task' });
  };
  const storage = path.join(root, 'storage');
  const imported = path.join(storage, 'canvas', '测试画布__abcd', '导入素材');
  fs.mkdirSync(imported, { recursive: true });
  const fixtures = await Promise.all([
    [6500, 2600, 6000, 2400], [120, 600, 600, 1500], [750, 300, 750, 300], [3264, 3240, 3264, 3240],
  ].map(async ([width, height, targetWidth, targetHeight]) => {
    const bytes = await sharp({ create: { width, height, channels: 3, background: '#392716' } })
      .png({ compressionLevel: width === 3264 ? 0 : 6 }).toBuffer();
    const file = path.join(imported, width + '.png');
    fs.writeFileSync(file, bytes);
    return { file, bytes, mimeType: 'image/png', targetWidth, targetHeight };
  }));
  assert.ok(fixtures[0].bytes.length < 1024 * 1024);
  assert.ok(fixtures[3].bytes.length >= 30 * 1024 * 1024 && fixtures[3].bytes.length < 32 * 1024 * 1024);
  const bmp = path.join(imported, 'portrait.bmp');
  await runFfmpeg(['-y', '-i', fixtures[1].file, '-frames:v', '1', bmp]);
  fixtures.push({ file: bmp, bytes: fs.readFileSync(bmp), mimeType: 'image/bmp', targetWidth: 600, targetHeight: 1500 });
  const rotated = path.join(imported, 'rotated.jpg');
  await sharp(fixtures[1].bytes).withMetadata({ orientation: 6 }).jpeg().toFile(rotated);
  fixtures.push({ file: rotated, bytes: fs.readFileSync(rotated), mimeType: 'image/jpeg', targetWidth: 1500, targetHeight: 600 });

  const adapter = createCanvasExecutorAdapter({ db, storageRoot: storage });
  registerCanvasCapability(company);
  registerCanvasCapability(direct);
  type Mode = 'reference-to-video' | 'image-to-video';
  function contextFor(capability: typeof direct, mode: Mode, selected: typeof fixtures): CanvasTaskContext {
    return {
      task: { id: 'task', canvasId: 'canvas' } as CanvasTaskContext['task'],
      capabilityKey: capability.key, providerIdentity: capability.providerIdentity, modelAlias: capability.modelAlias,
      mediaKind: 'video', generationMode: mode, prompt: '展示沙发', parameters: {},
      inputs: selected.map(({ file, bytes, mimeType }, i) => ({
        refId: 'r' + i, orderIndex: i, role: mode === 'reference-to-video' ? 'reference' : i === 0 ? 'first-frame' : 'last-frame',
        kind: 'image', note: '', assetId: 'a' + i, absolutePath: file, mimeType, byteSize: bytes.length,
        durationSec: null, textContent: null, upstreamTaskId: null, record: {} as never,
      })),
    };
  }
  async function submitImages(context: CanvasTaskContext) {
    const before = posts.length;
    await adapter.prepare(context);
    assert.equal(posts.length, before);
    await adapter.submit(context);
    assert.equal(posts.length, before + 1);
    const images = posts[before].filter(item => item.type === 'image_url');
    assert.deepEqual(images.map(item => item.role), context.generationMode === 'image-to-video'
      ? ['first_frame', 'last_frame'] : context.inputs.map(() => 'reference_image'));
    return images.map(item => item.image_url!.url);
  }
  function cosBytes(ref: string) {
    const url = new URL(ref);
    assert.equal(url.origin, 'https://' + cosDomain);
    assert.ok(url.searchParams.has('q-signature'));
    const bytes = uploaded.get(url.pathname);
    assert.ok(bytes, 'Signed URL refers to the uploaded bytes');
    return bytes;
  }

  // Either frame fits the per-image budget, but their combined base64 exceeds the Ark request limit.
  const largeFrames = await Promise.all(['red', 'blue'].map(async color => {
    const bytes = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: color } })
      .png({ compressionLevel: 0 }).toBuffer();
    assert.ok(bytes.length > 24 * 1024 * 1024 && bytes.length < 30 * 1024 * 1024);
    const file = path.join(imported, color + '.png');
    fs.writeFileSync(file, bytes);
    return { file, bytes, mimeType: 'image/png', targetWidth: 3000, targetHeight: 3000 };
  }));
  const frameUrls = await submitImages(contextFor(direct, 'image-to-video', largeFrames));
  for (const [i, url] of frameUrls.entries()) assert.ok(cosBytes(url).equals(largeFrames[i].bytes));

  // 2.0 keeps its existing inline frame contract even with COS available.
  const direct20 = directSeedanceCapability(SEEDANCE_20);
  registerCanvasCapability(direct20);
  const legacyFrames = fixtures.slice(0, 2);
  const legacyUrls = await submitImages(contextFor(direct20, 'image-to-video', legacyFrames));
  for (const [i, url] of legacyUrls.entries()) {
    assert.ok(url === 'data:image/png;base64,' + legacyFrames[i].bytes.toString('base64'));
  }

  const validatedBytes = new Map<string, Buffer>();
  async function checkImage(fixture: typeof fixtures[number], bytes: Buffer) {
    const metadata = await sharp(bytes).metadata();
    assert.deepEqual([metadata.width, metadata.height], [fixture.targetWidth, fixture.targetHeight]);
    assert.ok(bytes.length < 30 * 1024 * 1024);
    if (fixture === fixtures[1]) {
      const sampled = await sharp(bytes).extract({ left: 0, top: 750, width: 600, height: 1 }).raw().toBuffer();
      assert.ok(sampled[0] >= 250 && sampled[300 * 3] < 65 && sampled[599 * 3] >= 250, 'White padding around the uncropped subject');
    }
    if (fixture === fixtures[2]) assert.ok(bytes.equals(fixture.bytes), 'Compliant boundary image keeps its bytes');
    assert.ok(fs.readFileSync(fixture.file).equals(fixture.bytes), 'Frozen source stays intact');
  }
  for (const cosState of ['available', 'missing', 'upload-failed'] as const) {
    _resetCosMediaCacheForTest();
    uploaded.clear();
    failUpload = cosState === 'upload-failed';
    if (cosState === 'missing') delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
    else process.env.CREATIVE_STUDIO_COS_DOMAIN = cosDomain;
    const frames = cosState === 'available' ? fixtures.slice(0, 2) : [fixtures[2], fixtures[1]];
    for (const capability of [company, direct]) {
      for (const mode of ['reference-to-video', 'image-to-video'] as const) {
        const selected = mode === 'image-to-video' ? frames : fixtures;
        const context = contextFor(capability, mode, selected);
        const putsBefore = failedPuts;
        if (capability === company && cosState !== 'available') {
          const before = posts.length;
          await assert.rejects(adapter.prepare(context), { code: failUpload ? 'cos_upload_failed' : 'cos_not_configured' });
          assert.equal(posts.length, before);
          assert.equal(failedPuts - putsBefore, failUpload ? 1 : 0);
          continue;
        }
        const urls = await submitImages(context);
        assert.equal(failedPuts - putsBefore, failUpload ? selected.length : 0);
        for (const [i, fixture] of selected.entries()) {
          const url = urls[i];
          let bytes: Buffer;
          if (cosState === 'available') {
            bytes = cosBytes(url);
          } else {
            const prefix = fixture === fixtures[2] ? 'data:image/png;base64,' : 'data:image/jpeg;base64,';
            assert.ok(url.startsWith(prefix), 'Ark receives image bytes even with a public base URL configured');
            bytes = Buffer.from(url.slice(prefix.length), 'base64');
          }
          if (capability === company) validatedBytes.set(fixture.file, bytes);
          else assert.ok(bytes.equals(validatedBytes.get(fixture.file)!), 'Direct and company delivery use identical bytes');
          await checkImage(fixture, bytes);
          assert.equal(context.inputs[i].byteSize, fixture.bytes.length);
        }
      }
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('creative-canvas-seedance-image-delivery.test.ts passed');
