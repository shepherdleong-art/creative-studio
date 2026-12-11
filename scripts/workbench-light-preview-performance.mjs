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
  const { fileResponse } = await import('../lib/media-core/file-response.ts');
  const mimeTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
  // 模拟已登记的受管文件。内容指纹在计时前计算，原图和缩略图各自按 URL 条件请求。
  const fixtures = samples.map(({ file, filename }, index) => {
    const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const grant = { fileId: `file-${index}`, seriesId: `series-${index}`, version: 1, sha256 };
    return {
      file, grant,
      url: `https://studio.example.test/api/images/inputs/${encodeURIComponent(filename)}`,
      mimeType: mimeTypes[path.extname(filename).toLowerCase()],
    };
  });
  const etags = new Map();
  const sharpPrototype = Object.getPrototypeOf(sharp());
  const originalToBuffer = sharpPrototype.toBuffer;
  let renders = 0;
  sharpPrototype.toBuffer = function countRender() {
    renders += 1;
    return originalToBuffer.call(this);
  };

  async function measure(items, original, warm) {
    const initialRenders = renders;
    let bytes = 0;
    let notModified = 0;
    let elapsedMs = 0;
    let authorizations = 0;
    for (const sample of items) {
      const url = original ? sample.url : `${sample.url}?thumbnail=480`;
      const previous = etags.get(url);
      assert.equal(Boolean(previous), warm);
      const request = new Request(url, { headers: previous ? { 'If-None-Match': previous } : {} });
      const context = {
        ...createLocalAccessContext(),
        kind: 'team',
        authorizeFileRead(file) {
          assert.equal(file, sample.file);
          authorizations += 1;
          return sample.grant;
        },
      };
      const start = performance.now();
      const response = await runWithAccessContext(context, () => original
        ? fileResponse(request, sample.file, sample.mimeType)
        : imageThumbnailResponse(request, sample.file, 480, storageRoot));
      const body = Buffer.from(await response.arrayBuffer());
      elapsedMs += performance.now() - start;
      assert.equal(response.status, warm ? 304 : 200);
      const etag = response.headers.get('etag');
      assert.ok(etag);
      if (warm) {
        assert.equal(etag, previous);
        assert.equal(body.length, 0);
        notModified += 1;
      } else {
        etags.set(url, etag);
        assert.ok(body.length > 0);
        if (original) assert.equal(createHash('sha256').update(body).digest('hex'), sample.grant.sha256);
      }
      bytes += body.length;
    }
    assert.equal(authorizations, items.length, '每次访问（包括 304）都要先鉴权');
    return {
      requests: items.length, bytes, serverEncodes: renders - initialRenders,
      notModified, elapsedMs: Number(elapsedMs.toFixed(2)),
    };
  }

  try {
    const cold = await measure(fixtures, false, false);
    const coldZoom = await measure([fixtures[0]], true, false);
    const warm = await measure(fixtures, false, true);
    const warmZoom = await measure([fixtures[0]], true, true);
    const uniqueImages = new Set(fixtures.map((item) => item.grant.sha256)).size;
    assert.equal(cold.serverEncodes, uniqueImages, '冷缓存每种内容只编码一次 480px WebP');
    assert.equal(warm.serverEncodes, 0, '暖缓存不得再次服务端编码');
    assert.equal(coldZoom.serverEncodes + warmZoom.serverEncodes, 0, '放大直接读取已保存的原图');
    console.log(JSON.stringify({
      fixtureKind: selfTest ? 'synthetic-selftest' : 'real-six-image-run',
      samples: samples.length,
      cold, warm,
      zoom: { cold: coldZoom, warm: warmZoom },
      browserNetworkAssertion: 'covered by scripts/workbench-light-preview.playwright.test.mjs (0 requests at thumbnail=1280)',
    }, null, 2));
  } finally {
    sharpPrototype.toBuffer = originalToBuffer;
    await stopPreviewThumbnailWarmup();
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
