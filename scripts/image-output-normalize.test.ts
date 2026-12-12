import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  normalizeGeneratedImageToNativeRatio,
  normalizeGeneratedImageToSize,
  parseImageTargetSize,
} from '../lib/image-output-normalize.ts';

const LIBJPEG_LUMA_Q95 = [
  2, 1, 1, 2, 2, 4, 5, 6,
  1, 1, 1, 2, 3, 6, 6, 6,
  1, 1, 2, 2, 4, 6, 7, 6,
  1, 2, 2, 3, 5, 9, 8, 6,
  2, 2, 4, 6, 7, 11, 10, 8,
  2, 4, 6, 6, 8, 10, 11, 9,
  5, 6, 8, 9, 10, 12, 12, 10,
  7, 9, 10, 10, 11, 10, 10, 10,
] as const;
const LIBJPEG_CHROMA_Q95 = [
  2, 2, 2, 5, 10, 10, 10, 10,
  2, 2, 3, 7, 10, 10, 10, 10,
  2, 3, 6, 10, 10, 10, 10, 10,
  5, 7, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10,
] as const;
const JPEG_ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
] as const;

function jpegQuantizationTables(bytes: Buffer): Map<number, number[]> {
  assert.equal(bytes[0], 0xff, 'JPEG must start with SOI');
  assert.equal(bytes[1], 0xd8, 'JPEG must start with SOI');
  const tables = new Map<number, number[]>();
  let offset = 2;
  while (offset + 4 <= bytes.length - 2) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda) break;
    const segmentLength = bytes.readUInt16BE(offset + 2);
    if (marker === 0xdb) {
      let tableOffset = offset + 4;
      const segmentEnd = offset + 2 + segmentLength;
      while (tableOffset < segmentEnd) {
        const precision = bytes[tableOffset] >> 4;
        const tableId = bytes[tableOffset] & 0x0f;
        assert.equal(precision, 0, 'test fixtures must use 8-bit quantization tables');
        const values: number[] = [];
        for (let index = 0; index < 64; index += 1) {
          values.push(bytes[tableOffset + 1 + index]);
        }
        const naturalOrder = new Array<number>(64);
        for (let index = 0; index < 64; index += 1) {
          naturalOrder[JPEG_ZIGZAG[index]] = values[index];
        }
        tables.set(tableId, naturalOrder);
        tableOffset += 65;
      }
    }
    offset += 2 + segmentLength;
  }
  return tables;
}

async function assertDeliveryJpeg(bytes: Buffer): Promise<void> {
  const jpegMetadata = await sharp(bytes).metadata();
  assert.equal(jpegMetadata.format, 'jpeg');
  assert.equal(jpegMetadata.chromaSubsampling, '4:4:4');
  assert.equal(bytes.subarray(-2).toString('hex'), 'ffd9', 'JPEG must be complete');
  const tables = jpegQuantizationTables(bytes);
  assert.deepEqual(tables.get(0), [...LIBJPEG_LUMA_Q95], 'full libjpeg quality 95 luminance table');
  assert.deepEqual(tables.get(1), [...LIBJPEG_CHROMA_Q95], 'full libjpeg quality 95 chrominance table');
}

assert.deepEqual(parseImageTargetSize('864x1152'), { width: 864, height: 1152 });
assert.deepEqual(parseImageTargetSize('1728x2304'), { width: 1728, height: 2304 });
assert.equal(parseImageTargetSize('auto'), null);
assert.equal(parseImageTargetSize('bad-size'), null);

const source = await sharp({
  create: {
    width: 832,
    height: 1248,
    channels: 3,
    background: '#ffffff',
  },
}).png().toBuffer();

const normalized = await normalizeGeneratedImageToSize(source, '864x1152');
assert.equal(normalized.changed, true);
assert.equal(normalized.width, 864);
assert.equal(normalized.height, 1152);
assert.match(normalized.reason || '', /832x1248 -> 864x1152/);

const metadata = await sharp(normalized.imageBuffer).metadata();
assert.equal(metadata.width, 864);
assert.equal(metadata.height, 1152);

const unchanged = await normalizeGeneratedImageToSize(normalized.imageBuffer, '864x1152');
assert.equal(unchanged.changed, false);
assert.equal(unchanged.width, 864);
assert.equal(unchanged.height, 1152);

// ── normalizeGeneratedImageToNativeRatio：原生像素交付，只裁齐比例不缩放 ──
async function makeJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#d8c8b8' } }).jpeg().toBuffer();
}

// 比例已精确一致（image2 的 2K 3:4 实返 1920x2560）→ 原样交付，白赚像素
const exact = await normalizeGeneratedImageToNativeRatio(await makeJpeg(1920, 2560), '1440x1920');
assert.equal(exact.changed, false);
assert.equal(exact.width, 1920);
assert.equal(exact.height, 2560);

// 比例略偏（image2 的 1K 3:4 实返 1024x1376）→ 居中裁齐到 1024x1366，不缩放
const cropped = await normalizeGeneratedImageToNativeRatio(await makeJpeg(1024, 1376), '1024x1366');
assert.equal(cropped.changed, true);
assert.equal(cropped.width, 1024);
assert.equal(cropped.height, 1366);
assert.match(cropped.reason || '', /未缩放/);
const croppedMeta = await sharp(cropped.imageBuffer).metadata();
assert.equal(croppedMeta.width, 1024);
assert.equal(croppedMeta.height, 1366);

// 兼容历史七牛 4K 3:4 的 9:16 donor 产物：裁回 2160x2880，不缩放
const donor = await normalizeGeneratedImageToNativeRatio(await makeJpeg(2160, 3840), '2160x2880');
assert.equal(donor.changed, true);
assert.equal(donor.width, 2160);
assert.equal(donor.height, 2880);

// 横向过宽时裁宽（16:9 源裁到 4:3 比例）：1536x1024 → 1365x1024
const wide = await normalizeGeneratedImageToNativeRatio(await makeJpeg(1536, 1024), '1920x1440');
assert.equal(wide.changed, true);
assert.equal(wide.width, 1365);
assert.equal(wide.height, 1024);

// auto / 无法解析 → 原样返回
const auto = await normalizeGeneratedImageToNativeRatio(await makeJpeg(800, 600), 'auto');
assert.equal(auto.changed, false);

// ── 交付格式透传：原样交付时回报源格式，经 sharp 重编码后恒为 png ──
assert.equal(normalized.format, 'png');
assert.equal(unchanged.format, 'png');
assert.equal(exact.format, 'jpeg');
assert.equal(cropped.format, 'png');
assert.equal(donor.format, 'png');
assert.equal(auto.format, 'jpeg');

// ── 显式 JPG 交付：质量 95、4:4:4；只有调用方声明的已验证 JPEG 才复用原字节 ──
const detailPng = await sharp(Buffer.from(`
  <svg width="720" height="960" xmlns="http://www.w3.org/2000/svg">
    <rect width="720" height="960" fill="#d8c8b8"/>
    <g opacity="0.55" stroke="#7e5e43" stroke-width="2">
      <path d="M0 40C180 90 360 0 720 55M0 180C240 120 430 235 720 165M0 310C150 360 500 275 720 340"/>
      <path d="M40 0C95 220 15 520 70 960M210 0C160 260 260 610 205 960M520 0C590 330 460 690 540 960"/>
    </g>
    <text x="36" y="860" font-family="sans-serif" font-size="13" fill="#28211d">SOFA-02 / 原木纹理 / 仅限室内使用</text>
  </svg>
`)).png().toBuffer();
const deliveryFormatOnly = await normalizeGeneratedImageToSize(detailPng, '720x960', { deliveryFormat: 'jpeg' });
await assertDeliveryJpeg(deliveryFormatOnly.imageBuffer);
assert.equal(deliveryFormatOnly.format, 'jpeg');
assert.equal(deliveryFormatOnly.changed, true);
assert.equal(deliveryFormatOnly.width, 720);
assert.equal(deliveryFormatOnly.height, 960);

const deliveryResized = await normalizeGeneratedImageToSize(detailPng, '360x480', { deliveryFormat: 'jpeg' });
await assertDeliveryJpeg(deliveryResized.imageBuffer);
assert.equal(deliveryResized.width, 360);
assert.equal(deliveryResized.height, 480);

const verifiedJpeg = await sharp(detailPng).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
const reencodedWithoutAllowlist = await normalizeGeneratedImageToSize(
  verifiedJpeg,
  '720x960',
  { deliveryFormat: 'jpeg' },
);
await assertDeliveryJpeg(reencodedWithoutAllowlist.imageBuffer);
assert.equal(reencodedWithoutAllowlist.changed, true, '未声明可复用的 JPEG 必须重新编码');
assert.equal(reencodedWithoutAllowlist.imageBuffer.equals(verifiedJpeg), false);

const lowQualityJpeg = await sharp(detailPng).jpeg({ quality: 30, chromaSubsampling: '4:2:0' }).toBuffer();
const lowQualityResult = await normalizeGeneratedImageToSize(
  lowQualityJpeg,
  '720x960',
  { deliveryFormat: 'jpeg' },
);
await assertDeliveryJpeg(lowQualityResult.imageBuffer);
assert.equal(lowQualityResult.changed, true, 'q30/4:2:0 不得因后缀是 JPEG 而绕过 q95 编码');
assert.equal(lowQualityResult.imageBuffer.equals(lowQualityJpeg), false);

const lowQualityWithAllowlist = await normalizeGeneratedImageToSize(
  lowQualityJpeg,
  '720x960',
  { deliveryFormat: 'jpeg', preserveProviderJpeg: true },
);
await assertDeliveryJpeg(lowQualityWithAllowlist.imageBuffer);
assert.equal(lowQualityWithAllowlist.imageBuffer.equals(lowQualityJpeg), false,
  '即使模型在 allowlist，q30/4:2:0 回包仍必须重新编码');

const reusedJpeg = await normalizeGeneratedImageToSize(
  verifiedJpeg,
  '720x960',
  { deliveryFormat: 'jpeg', preserveProviderJpeg: true },
);
assert.equal(reusedJpeg.changed, false);
assert.equal(reusedJpeg.imageBuffer.equals(verifiedJpeg), true, 'verified JPEG bytes must not be re-encoded');

// 保留正确的 0/1 表，但亮度分量实际引用另一个 q65 表。
const q65 = await sharp(detailPng).jpeg({ quality: 65, chromaSubsampling: '4:4:4' }).toBuffer();
const dqt = q65.indexOf(Buffer.from([0xff, 0xdb]));
const sof = verifiedJpeg.indexOf(Buffer.from([0xff, 0xc0]));
assert.ok(dqt > 0 && sof > 0);
const extraTable = Buffer.from(q65.subarray(dqt, dqt + 2 + q65.readUInt16BE(dqt + 2)));
extraTable[4] = 2;
const alternate = Buffer.concat([verifiedJpeg.subarray(0, sof), extraTable, verifiedJpeg.subarray(sof)]);
alternate[sof + extraTable.length + 12] = 2;
await sharp(alternate).raw().toBuffer();
const alternateResult = await normalizeGeneratedImageToSize(alternate, '720x960', {
  deliveryFormat: 'jpeg', preserveProviderJpeg: true,
});
assert.equal(alternateResult.changed, true, '非 q95 的实际分量表不得复用');
await assertDeliveryJpeg(alternateResult.imageBuffer);
const swapped = Buffer.from(verifiedJpeg);
swapped[sof + 12] = 1;
assert.equal((await normalizeGeneratedImageToSize(swapped, '720x960', {
  deliveryFormat: 'jpeg', preserveProviderJpeg: true,
})).changed, true, '亮度分量误用色度表也必须重编码');

const q93Jpeg = await sharp(detailPng).jpeg({ quality: 93, chromaSubsampling: '4:4:4' }).toBuffer();
assert.equal((await sharp(q93Jpeg).metadata()).chromaSubsampling, '4:4:4');
assert.equal(jpegQuantizationTables(q93Jpeg).get(0)?.[0], 2,
  'q93 must not be mistaken for q95 from the first quantization value alone');
const q93WithAllowlist = await normalizeGeneratedImageToSize(
  q93Jpeg,
  '720x960',
  { deliveryFormat: 'jpeg', preserveProviderJpeg: true },
);
await assertDeliveryJpeg(q93WithAllowlist.imageBuffer);
assert.equal(q93WithAllowlist.changed, true, 'q93/4:4:4 must be re-encoded to q95');
assert.equal(q93WithAllowlist.imageBuffer.equals(q93Jpeg), false,
  'q93/4:4:4 bytes must not be reused');

const notReusedAfterResize = await normalizeGeneratedImageToSize(
  verifiedJpeg,
  '360x480',
  { deliveryFormat: 'jpeg', preserveProviderJpeg: true },
);
await assertDeliveryJpeg(notReusedAfterResize.imageBuffer);

const resizedJpeg = await normalizeGeneratedImageToSize(verifiedJpeg, '360x480', { deliveryFormat: 'jpeg' });
await assertDeliveryJpeg(resizedJpeg.imageBuffer);
assert.equal(resizedJpeg.width, 360);
assert.equal(resizedJpeg.height, 480);

const nativeDeliveryJpeg = await normalizeGeneratedImageToNativeRatio(
  await makeJpeg(1024, 1376),
  '1024x1366',
  { deliveryFormat: 'jpeg' },
);
await assertDeliveryJpeg(nativeDeliveryJpeg.imageBuffer);
assert.equal(nativeDeliveryJpeg.width, 1024);
assert.equal(nativeDeliveryJpeg.height, 1366);

const nativePngCrop = await normalizeGeneratedImageToNativeRatio(detailPng, '600x960', { deliveryFormat: 'jpeg' });
await assertDeliveryJpeg(nativePngCrop.imageBuffer);
assert.equal(nativePngCrop.width, 600);
assert.equal(nativePngCrop.height, 960);

const transparentPng = await sharp({
  create: { width: 320, height: 240, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
}).composite([{
  input: Buffer.from('<svg width="320" height="240" xmlns="http://www.w3.org/2000/svg"><rect x="72" y="48" width="176" height="144" fill="#4b78a8"/></svg>'),
  left: 0,
  top: 0,
}]).png().toBuffer();
const transparentDelivery = await normalizeGeneratedImageToSize(transparentPng, '320x240', { deliveryFormat: 'jpeg' });
assert.equal(transparentDelivery.format, 'png');
assert.equal(transparentDelivery.changed, false);
assert.equal(transparentDelivery.imageBuffer.equals(transparentPng), true);
const transparentMetadata = await sharp(transparentDelivery.imageBuffer).metadata();
assert.equal(transparentMetadata.hasAlpha, true);
const transparentStats = await sharp(transparentDelivery.imageBuffer).stats();
assert.equal(transparentStats.channels[3].min, 0);
assert.equal(transparentStats.channels[3].max, 255);

const transparentResized = await normalizeGeneratedImageToSize(transparentPng, '160x120', { deliveryFormat: 'jpeg' });
assert.equal(transparentResized.format, 'png');
const transparentResizedStats = await sharp(transparentResized.imageBuffer).stats();
assert.equal(transparentResizedStats.channels[3].min, 0);
assert.equal(transparentResizedStats.channels[3].max, 255);

for (const alpha of [0.5, 1]) {
  const rgba16 = await sharp({
    create: { width: 32, height: 24, channels: 4, background: { r: 28, g: 32, b: 60, alpha } },
  }).toColourspace('rgb16').png().toBuffer();
  const stats = await sharp(rgba16).stats();
  assert.ok(stats.channels[3].min > 255, '16 位半透明像素的 alpha 也可能大于 255');
  const delivered = await normalizeGeneratedImageToSize(rgba16, '32x24', { deliveryFormat: 'jpeg' });
  assert.equal(delivered.format, alpha === 1 ? 'jpeg' : 'png');
  if (alpha < 1) assert.deepEqual(delivered.imageBuffer, rgba16);
}

console.log('image-output-normalize tests passed');
