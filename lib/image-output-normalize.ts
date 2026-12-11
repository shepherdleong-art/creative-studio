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

type DeliveryEncoding = 'source' | 'jpeg' | 'png';

async function deliveryEncoding(
  imageBuffer: Buffer,
  metadata: Metadata,
  options: GeneratedImageNormalizationOptions | undefined,
): Promise<DeliveryEncoding> {
  if (options?.deliveryFormat !== 'jpeg') return 'source';
  if (!metadata.hasAlpha) return 'jpeg';
  const stats = await sharp(imageBuffer).stats();
  const alpha = stats.channels.at(-1);
  return alpha && alpha.min < 255 ? 'png' : 'jpeg';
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
    && firstJpegQuantizationValue(imageBuffer) <= 2;
}

function firstJpegQuantizationValue(bytes: Buffer): number {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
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
      const precision = bytes[offset + 4] >> 4;
      return precision ? bytes.readUInt16BE(offset + 5) : bytes[offset + 5];
    }
    offset += 2 + segmentLength;
  }
  return Number.POSITIVE_INFINITY;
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
