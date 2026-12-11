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

async function deliveryEncoding(
  imageBuffer: Buffer,
  metadata: Metadata,
  options: GeneratedImageNormalizationOptions | undefined,
): Promise<'preserve' | 'jpeg' | 'png'> {
  if (options?.deliveryFormat !== 'jpeg') return 'preserve';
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
  const sourceFormat = metadata.format || 'png';
  const encoding = await deliveryEncoding(imageBuffer, metadata, options);

  if (!target || (sourceWidth === target.width && sourceHeight === target.height)) {
    if (encoding === 'preserve' || sourceFormat === encoding) {
      return {
        imageBuffer,
        width: sourceWidth,
        height: sourceHeight,
        format: sourceFormat,
        changed: false,
      };
    }
    const encoded = await encodeImage(imageBuffer, undefined, encoding);
    return {
      imageBuffer: encoded.imageBuffer,
      width: sourceWidth,
      height: sourceHeight,
      format: encoded.format,
      changed: true,
      reason: `${sourceFormat} -> ${encoded.format}（${encoded.format === 'jpeg' ? '质量 95, 4:4:4' : '保留透明通道'}）`,
    };
  }

  const normalized = await encodeImage(
    imageBuffer,
    { resize: target },
    encoding === 'jpeg' ? 'jpeg' : 'png',
  );

  return {
    imageBuffer: normalized.imageBuffer,
    width: target.width,
    height: target.height,
    format: normalized.format,
    changed: true,
    reason: `${sourceWidth}x${sourceHeight} -> ${target.width}x${target.height}`,
  };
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
  const sourceFormat = metadata.format || 'png';
  const encoding = await deliveryEncoding(imageBuffer, metadata, options);

  if (!target || sourceWidth <= 0 || sourceHeight <= 0) {
    if (encoding === 'preserve' || sourceFormat === encoding) {
      return { imageBuffer, width: sourceWidth, height: sourceHeight, format: sourceFormat, changed: false };
    }
    const encoded = await encodeImage(imageBuffer, undefined, encoding);
    return {
      imageBuffer: encoded.imageBuffer,
      width: sourceWidth,
      height: sourceHeight,
      format: encoded.format,
      changed: true,
      reason: `${sourceFormat} -> ${encoded.format}（${encoded.format === 'jpeg' ? '质量 95, 4:4:4' : '保留透明通道'}）`,
    };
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
    if (encoding === 'preserve' || sourceFormat === encoding) {
      return { imageBuffer, width: sourceWidth, height: sourceHeight, format: sourceFormat, changed: false };
    }
    const encoded = await encodeImage(imageBuffer, undefined, encoding);
    return {
      imageBuffer: encoded.imageBuffer,
      width: sourceWidth,
      height: sourceHeight,
      format: encoded.format,
      changed: true,
      reason: `${sourceFormat} -> ${encoded.format}（${encoded.format === 'jpeg' ? '质量 95, 4:4:4' : '保留透明通道'}）`,
    };
  }

  const cropped = await encodeImage(
    imageBuffer,
    {
      extract: {
        left: Math.floor((sourceWidth - cropWidth) / 2),
        top: Math.floor((sourceHeight - cropHeight) / 2),
        width: cropWidth,
        height: cropHeight,
      },
    },
    encoding === 'jpeg' ? 'jpeg' : 'png',
  );

  return {
    imageBuffer: cropped.imageBuffer,
    width: cropWidth,
    height: cropHeight,
    format: cropped.format,
    changed: true,
    reason: `${sourceWidth}x${sourceHeight} -> ${cropWidth}x${cropHeight}（仅裁齐比例，未缩放）`,
  };
}
