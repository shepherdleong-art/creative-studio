/**
 * Reproducible six-image cold/warm performance entry for ticket 01.
 *
 *   node scripts/workbench-light-preview-performance.mjs --dir <six-image-dir>
 *   node scripts/workbench-light-preview-performance.mjs --self-test
 *
 * The self-test validates the harness with generated pixels only. Only a real
 * six-image furniture run may be recorded as production performance evidence.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import sharp from 'sharp';

const args = process.argv.slice(2);
const selfTest = args.includes('--self-test');
const dirIndex = args.indexOf('--dir');
const fixtureDir = dirIndex >= 0 ? path.resolve(args[dirIndex + 1]) : null;
if (!selfTest && !fixtureDir) {
  console.error('需要 --dir <六张真实样本目录>；没有真实样本时可用 --self-test 仅校验测量器。');
  process.exit(2);
}

register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-light-preview-performance-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const storageRoot = path.join(root, 'storage');
const inputRoot = path.join(storageRoot, 'inputs');
fs.mkdirSync(inputRoot, { recursive: true });

try {
  let samples;
  if (selfTest) {
    samples = [];
    for (let index = 0; index < 6; index += 1) {
      const filename = `synthetic-${index + 1}.jpg`;
      const bytes = await sharp({
        create: { width: 1440, height: 1920, channels: 3, background: { r: 80 + index * 18, g: 110, b: 90 } },
      }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
      const file = path.join(inputRoot, filename);
      fs.writeFileSync(file, bytes);
      samples.push({ file, filename });
    }
  } else {
    assert.ok(fixtureDir && fs.existsSync(fixtureDir), `样本目录不存在：${fixtureDir}`);
    const names = fs.readdirSync(fixtureDir)
      .filter((name) => /\.(?:jpe?g|png|webp)$/i.test(name))
      .sort();
    assert.equal(names.length, 6, `必须恰好提供六张样本，实际 ${names.length} 张`);
    samples = names.map((filename) => {
      const target = path.join(inputRoot, filename);
      fs.copyFileSync(path.join(fixtureDir, filename), target);
      return { file: target, filename };
    });
  }

  const { runWithAccessContext, createLocalAccessContext } = await import('../lib/media-core/access-context.ts');
  const { imageThumbnailResponse, stopPreviewThumbnailWarmup } = await import('../lib/media-core/image-thumbnail.ts');
  const sharpPrototype = Object.getPrototypeOf(sharp());
  const originalToBuffer = sharpPrototype.toBuffer;
  let renders = 0;
  sharpPrototype.toBuffer = function countRender() {
    renders += 1;
    return originalToBuffer.call(this);
  };

  const read = async (sample) => {
    const fingerprint = createHash('sha256').update(fs.readFileSync(sample.file)).digest('hex');
    const context = {
      ...createLocalAccessContext(),
      kind: 'team',
      authorizeFileRead: () => ({ fileId: `perf-${fingerprint}`, seriesId: `perf-${fingerprint}`, version: 1, sha256: fingerprint }),
    };
    const response = await runWithAccessContext(context, () => imageThumbnailResponse(
      new Request(`https://studio.example.test/api/images/inputs/${encodeURIComponent(sample.filename)}?thumbnail=480`),
      sample.file,
      480,
      storageRoot,
    ));
    return {
      status: response.status,
      bytes: (await response.arrayBuffer()).byteLength,
    };
  };

  try {
    const coldStart = renders;
    const cold = [];
    for (const sample of samples) cold.push(await read(sample));
    const coldRenders = renders - coldStart;
    const warmStart = renders;
    const warm = [];
    for (const sample of samples) warm.push(await read(sample));
    const warmRenders = renders - warmStart;

    assert.ok(cold.every((item) => item.status === 200));
    assert.ok(warm.every((item) => item.status === 200));
    assert.equal(coldRenders, 6, '冷缓存必须每张编码一次 480px WebP');
    assert.equal(warmRenders, 0, '暖缓存不得再次服务端编码');
    const total = (items) => items.reduce((sum, item) => sum + item.bytes, 0);
    console.log(JSON.stringify({
      fixtureKind: selfTest ? 'synthetic-selftest' : 'real-six-image-run',
      samples: samples.length,
      cold: { requests: cold.length, bytes: total(cold), serverEncodes: coldRenders },
      warm: { requests: warm.length, bytes: total(warm), serverEncodes: warmRenders },
      browserNetworkAssertion: 'covered by scripts/workbench-light-preview.playwright.test.mjs (0 requests at thumbnail=1280)',
    }, null, 2));
  } finally {
    sharpPrototype.toBuffer = originalToBuffer;
    await stopPreviewThumbnailWarmup();
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
