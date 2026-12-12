import sharp, { type Metadata } from 'sharp';

export interface ImageTargetSize {
  width: number;
  height: number;
}

export interface NormalizedGeneratedImage {
  imageBuffer: Buffer;
  width: number;
  height: number;
  /** 输出字节的真实图片格式（原样交付为源格式；JPG 策略为 'jpeg'，其余重编码为 'png'）。 */
  format: string;
  changed: boolean;
  reason?: string;
}

export interface GeneratedImageNormalizationOptions {
  /**
   * 调用方显式选择的交付格式。默认 preserve 保持历史行为：
   * 几何一致时原样返回，需要规整时统一重编码为 PNG。
   */
  deliveryFormat?: 'preserve' | 'jpeg';
  /**
   * 仅当供应商与精确模型都已验证会返回交付质量 JPEG 时，队列才传 true。
   * 无几何变化也只会复用“确为 JPEG”的原始字节；未知模型或低质量样本仍重编码。
   */
  preserveProviderJpeg?: boolean;
}

interface ImageGeometry {
  resize?: ImageTargetSize;
  extract?: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

const DELIVERY_JPEG_OPTIONS = {
  quality: 95,
  chromaSubsampling: '4:4:4',
} as const;

const STANDARD_LUMA_QUANTIZATION = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
] as const;
const STANDARD_CHROMA_QUANTIZATION = [
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
] as const;
const JPEG_ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
] as const;

function scaleJpegQuantizationTable(standardTable: readonly number[], quality: number): number[] {
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - quality * 2;
  return standardTable.map((value) => Math.min(255, Math.max(1, Math.floor((value * scale + 50) / 100))));
}

const LIBJPEG_LUMA_Q95 = scaleJpegQuantizationTable(STANDARD_LUMA_QUANTIZATION, 95);
const LIBJPEG_CHROMA_Q95 = scaleJpegQuantizationTable(STANDARD_CHROMA_QUANTIZATION, 95);

type DeliveryEncoding = 'source' | 'jpeg' | 'png';

async function deliveryEncoding(
  imageBuffer: Buffer,
  metadata: Metadata,
  options: GeneratedImageNormalizationOptions | undefined,
): Promise<DeliveryEncoding> {
  if (options?.deliveryFormat !== 'jpeg') return 'source';
  if (!metadata.hasAlpha) return 'jpeg';
  const { isOpaque } = await sharp(imageBuffer).stats();
  return isOpaque ? 'jpeg' : 'png';
}

async function encodeImage(
  imageBuffer: Buffer,
  geometry: ImageGeometry | undefined,
  encoding: 'jpeg' | 'png',
): Promise<{ imageBuffer: Buffer; format: 'jpeg' | 'png' }> {
  let pipeline = sharp(imageBuffer);
  if (geometry?.resize) {
    pipeline = pipeline.resize(geometry.resize.width, geometry.resize.height, {
      fit: 'cover',
      position: 'center',
    });
  }
  if (geometry?.extract) {
    pipeline = pipeline.extract(geometry.extract);
  }
  const encoded = encoding === 'jpeg'
    ? await pipeline.jpeg(DELIVERY_JPEG_OPTIONS).toBuffer()
    : await pipeline.png().toBuffer();
  return { imageBuffer: encoded, format: encoding };
}

function canReuseWithoutGeometry(
  imageBuffer: Buffer,
  metadata: Metadata,
  sourceFormat: string,
  outputFormat: DeliveryEncoding,
  options: GeneratedImageNormalizationOptions | undefined,
): boolean {
  if (outputFormat === 'source') return true;
  if (outputFormat === 'png') return sourceFormat === 'png';
  return sourceFormat === 'jpeg'
    && options?.preserveProviderJpeg === true
    && metadata.chromaSubsampling === '4:4:4'
    && hasLibjpegQ95QuantizationTables(imageBuffer);
}

function hasLibjpegQ95QuantizationTables(bytes: Buffer): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8
    || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    return false;
  }
  const tables = new Map<number, number[]>();
  let offset = 2;
  let sawStartOfScan = false;
  let baselineFrame = false;
  while (offset + 1 < bytes.length - 2) {
    if (bytes[offset] !== 0xff) {
      return false;
    }
    while (offset < bytes.length - 2 && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) break;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xda) {
      sawStartOfScan = true;
      break;
    }
    if (offset + 2 > bytes.length) return false;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return false;
    // 只复用可确认的基线 YCbCr。分量必须实际选择已核对的亮度/色度表。
    // 渐进式、多帧或不常见的分量布局一律由 sharp 重新编码。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      if (marker !== 0xc0 || baselineFrame || segmentLength !== 17
        || bytes[offset + 2] !== 8 || bytes[offset + 7] !== 3) return false;
      for (let channel = 0; channel < 3; channel += 1) {
        const component = offset + 8 + channel * 3;
        if (bytes[component] !== channel + 1 || bytes[component + 2] !== (channel === 0 ? 0 : 1)) return false;
      }
      baselineFrame = true;
    }
    if (marker === 0xdb) {
      const segmentEnd = offset + segmentLength;
      let tableOffset = offset + 2;
      while (tableOffset < segmentEnd) {
        const precision = bytes[tableOffset] >> 4;
        const tableId = bytes[tableOffset] & 0x0f;
        if (precision !== 0 || tableOffset + 65 > segmentEnd) return false;
        const naturalOrder = new Array<number>(64);
        for (let index = 0; index < 64; index += 1) {
          naturalOrder[JPEG_ZIGZAG[index]] = bytes[tableOffset + 1 + index];
        }
        tables.set(tableId, naturalOrder);
        tableOffset += 65;
      }
    }
    offset += segmentLength;
  }
  if (!baselineFrame || !sawStartOfScan) return false;
  const luma = tables.get(0);
  const chroma = tables.get(1);
  return luma !== undefined
    && chroma !== undefined
    && luma.every((value, index) => value === LIBJPEG_LUMA_Q95[index])
    && chroma.every((value, index) => value === LIBJPEG_CHROMA_Q95[index]);
}

function transitionReason(sourceFormat: string, format: 'jpeg' | 'png'): string {
  return `${sourceFormat} -> ${format}（${format === 'jpeg' ? '质量 95, 4:4:4' : '保留透明通道'}）`;
}

async function finishNormalization(input: {
  imageBuffer: Buffer;
  metadata: Metadata;
  width: number;
  height: number;
  encoding: DeliveryEncoding;
  geometry?: ImageGeometry;
  geometryReason?: string;
  options?: GeneratedImageNormalizationOptions;
}): Promise<NormalizedGeneratedImage> {
  const sourceFormat = input.metadata.format || 'png';
  const transformed = Boolean(input.geometry);
  const outputFormat: DeliveryEncoding = transformed
    ? (input.encoding === 'jpeg' ? 'jpeg' : 'png')
    : input.encoding;

  if (!transformed && canReuseWithoutGeometry(
    input.imageBuffer,
    input.metadata,
    sourceFormat,
    outputFormat,
    input.options,
  )) {
    return {
      imageBuffer: input.imageBuffer,
      width: input.width,
      height: input.height,
      format: sourceFormat,
      changed: false,
    };
  }

  const actualFormat = outputFormat === 'source' ? 'png' : outputFormat;
  const encoded = await encodeImage(input.imageBuffer, input.geometry, actualFormat);
  return {
    imageBuffer: encoded.imageBuffer,
    width: input.width,
    height: input.height,
    format: encoded.format,
    changed: true,
    reason: input.geometryReason ?? transitionReason(sourceFormat, encoded.format),
  };
}

export function parseImageTargetSize(size: string | null | undefined): ImageTargetSize | null {
  if (!size || size === 'auto') return null;

  const match = size.match(/^(\d+)x(\d+)$/);
  if (!match) return null;

  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }

  return { width, height };
}

export async function normalizeGeneratedImageToSize(
  imageBuffer: Buffer,
  size: string | null | undefined,
  options?: GeneratedImageNormalizationOptions,
): Promise<NormalizedGeneratedImage> {
  const metadata = await sharp(imageBuffer).metadata();
  const sourceWidth = metadata.width || 0;
  const sourceHeight = metadata.height || 0;
  const target = parseImageTargetSize(size);
  const encoding = await deliveryEncoding(imageBuffer, metadata, options);

  if (!target || (sourceWidth === target.width && sourceHeight === target.height)) {
    return finishNormalization({
      imageBuffer,
      metadata,
      width: sourceWidth,
      height: sourceHeight,
      encoding,
      options,
    });
  }

  return finishNormalization({
    imageBuffer,
    metadata,
    width: target.width,
    height: target.height,
    encoding,
    geometry: { resize: target },
    geometryReason: `${sourceWidth}x${sourceHeight} -> ${target.width}x${target.height}`,
    options,
  });
}

/**
 * 原生像素交付（nativeDelivery 公司模型）：只按目标比例（由名义格子尺寸推出）
 * 居中裁切，绝不缩放。源图比例与目标一致时原样返回；不一致时裁到该比例下的
 * 最大内接矩形（如 image2-medium 的 1K 3:4 实返 1024x1376，裁齐到 1024x1366；
 * 2K 3:4 实返 1920x2560 已是精确 3:4，原样交付白赚像素）。
 */
export async function normalizeGeneratedImageToNativeRatio(
  imageBuffer: Buffer,
  ratioOf: string | null | undefined,
  options?: GeneratedImageNormalizationOptions,
): Promise<NormalizedGeneratedImage> {
  const metadata = await sharp(imageBuffer).metadata();
  const sourceWidth = metadata.width || 0;
  const sourceHeight = metadata.height || 0;
  const target = parseImageTargetSize(ratioOf);
  const encoding = await deliveryEncoding(imageBuffer, metadata, options);

  if (!target || sourceWidth <= 0 || sourceHeight <= 0) {
    return finishNormalization({
      imageBuffer,
      metadata,
      width: sourceWidth,
      height: sourceHeight,
      encoding,
      options,
    });
  }

  const targetRatio = target.width / target.height;
  const sourceRatio = sourceWidth / sourceHeight;
  let cropWidth = sourceWidth;
  let cropHeight = sourceHeight;
  if (sourceRatio > targetRatio) {
    cropWidth = Math.round(sourceHeight * targetRatio);
  } else if (sourceRatio < targetRatio) {
    cropHeight = Math.round(sourceWidth / targetRatio);
  }

  if (cropWidth === sourceWidth && cropHeight === sourceHeight) {
    return finishNormalization({
      imageBuffer,
      metadata,
      width: sourceWidth,
      height: sourceHeight,
      encoding,
      options,
    });
  }

  return finishNormalization({
    imageBuffer,
    metadata,
    width: cropWidth,
    height: cropHeight,
    encoding,
    geometry: {
      extract: {
        left: Math.floor((sourceWidth - cropWidth) / 2),
        top: Math.floor((sourceHeight - cropHeight) / 2),
        width: cropWidth,
        height: cropHeight,
      },
    },
    geometryReason: `${sourceWidth}x${sourceHeight} -> ${cropWidth}x${cropHeight}（仅裁齐比例，未缩放）`,
    options,
  });
}
