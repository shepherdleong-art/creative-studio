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
const { SEEDANCE_25 } = await import('../lib/video-providers/seedance-contract.ts');
const { runFfmpeg } = await import('../lib/ffmpeg.ts');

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
    CREATIVE_STUDIO_COS_DOMAIN: cosDomain, CREATIVE_STUDIO_COS_COMPRESS: '1' });
  const uploaded = new Map<string, Buffer>();
  const posts: Array<Array<{ type: string; role: string; image_url?: { url: string } }>> = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === cosDomain) {
      if (init?.method !== 'PUT') return new Response('', { status: 404 });
      uploaded.set(url.pathname, Buffer.from(init.body as Uint8Array));
      return new Response('', { status: 200 });
    }
    assert.equal(url.hostname, 'provider.test');
    assert.equal(init?.method, 'POST');
    posts.push(JSON.parse(String(init.body)).content);
    return Response.json({ id: 'fixture-task' });
  };
  const storage = path.join(root, 'storage');
  fs.mkdirSync(storage);
  const fixtures = await Promise.all([
    [6500, 2600, 6000, 2400], [120, 600, 600, 1500], [750, 300, 750, 300], [3264, 3240, 3264, 3240],
  ].map(async ([width, height, targetWidth, targetHeight]) => {
    const bytes = await sharp({ create: { width, height, channels: 3, background: '#392716' } })
      .png({ compressionLevel: width === 3264 ? 0 : 6 }).toBuffer();
    const file = path.join(storage, width + '.png');
    fs.writeFileSync(file, bytes);
    return { file, bytes, mimeType: 'image/png', targetWidth, targetHeight };
  }));
  assert.ok(fixtures[0].bytes.length < 1024 * 1024);
  assert.ok(fixtures[3].bytes.length >= 30 * 1024 * 1024 && fixtures[3].bytes.length < 32 * 1024 * 1024);
  const bmp = path.join(storage, 'portrait.bmp');
  await runFfmpeg(['-y', '-i', fixtures[1].file, '-frames:v', '1', bmp]);
  fixtures.push({ file: bmp, bytes: fs.readFileSync(bmp), mimeType: 'image/bmp', targetWidth: 600, targetHeight: 1500 });
  const rotated = path.join(storage, 'rotated.jpg');
  await sharp(fixtures[1].bytes).withMetadata({ orientation: 6 }).jpeg().toFile(rotated);
  fixtures.push({ file: rotated, bytes: fs.readFileSync(rotated), mimeType: 'image/jpeg', targetWidth: 1500, targetHeight: 600 });

  const adapter = createCanvasExecutorAdapter({ db, storageRoot: storage });
  for (const capability of [company, direct]) {
    registerCanvasCapability(capability);
    if (capability === direct) {
      delete process.env.CREATIVE_STUDIO_COS_DOMAIN;
      process.env.CREATIVE_STUDIO_PUBLIC_BASE_URL = 'https://original.test';
    }
    for (const mode of ['reference-to-video', 'image-to-video'] as const) {
      const selected = mode === 'image-to-video' ? fixtures.slice(0, 2) : fixtures;
      const context: CanvasTaskContext = {
        task: { id: 'task', canvasId: 'canvas' } as CanvasTaskContext['task'],
        capabilityKey: capability.key, providerIdentity: capability.providerIdentity, modelAlias: SEEDANCE_25,
        mediaKind: 'video', generationMode: mode, prompt: '展示沙发', parameters: {},
        inputs: selected.map(({ file, bytes, mimeType }, i) => ({
          refId: 'r' + i, orderIndex: i, role: mode === 'reference-to-video' ? 'reference' : i === 0 ? 'first-frame' : 'last-frame',
          kind: 'image', note: '', assetId: 'a' + i, absolutePath: file, mimeType, byteSize: bytes.length,
          durationSec: null, textContent: null, upstreamTaskId: null, record: {} as never,
        })),
      };
      const before = posts.length;
      await adapter.prepare(context);
      assert.equal(posts.length, before);
      await adapter.submit(context);
      assert.equal(posts.length, before + 1);
      const images = posts[before].filter(item => item.type === 'image_url');
      assert.deepEqual(images.map(item => item.role), mode === 'image-to-video' ? ['first_frame', 'last_frame'] : selected.map(() => 'reference_image'));
      for (const [i, fixture] of selected.entries()) {
        const url = images[i].image_url!.url;
        let bytes: Buffer;
        if (capability === company) {
          assert.equal(new URL(url).hostname, cosDomain);
          bytes = uploaded.get(new URL(url).pathname)!;
        } else if (i === 2) {
          assert.equal(url, 'https://original.test/api/images/750.png');
          bytes = fs.readFileSync(fixture.file);
        } else {
          assert.match(url, /^data:image\/jpeg;base64,/);
          bytes = Buffer.from(url.split(',')[1], 'base64');
        }
        const metadata = await sharp(bytes).metadata();
        assert.deepEqual([metadata.width, metadata.height], [fixture.targetWidth, fixture.targetHeight]);
        assert.ok(bytes.length < 30 * 1024 * 1024);
        if (i === 1) {
          const sampled = await sharp(bytes).extract({ left: 0, top: 750, width: 600, height: 1 }).raw().toBuffer();
          assert.ok(sampled[0] >= 250 && sampled[300 * 3] < 65 && sampled[599 * 3] >= 250, 'White padding around the uncropped subject');
        }
        if (i === 2) assert.deepEqual(bytes, fixture.bytes, 'Compliant boundary image keeps its bytes');
        assert.deepEqual(fs.readFileSync(fixture.file), fixture.bytes);
        assert.equal(context.inputs[i].byteSize, fixture.bytes.length);
      }
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('creative-canvas-seedance-image-delivery.test.ts passed');
