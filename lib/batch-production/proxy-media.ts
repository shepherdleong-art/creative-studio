import fs from 'node:fs';
import type { VideoMediaProbe } from '../ffmpeg.ts';

export interface AutoProxyMedia extends Partial<VideoMediaProbe> {
  bitRate?: number;
  fastStart?: boolean;
}

/** 缺少已核验技术信息时不猜测兼容性；手动代理不使用此过滤。 */
export function shouldSkipAutoProxyForMedia(media: AutoProxyMedia): boolean {
  const { width = 0, height = 0, bitRate = 0 } = media;
  return Number.isFinite(width) && Number.isFinite(height)
    && Math.min(width, height) > 0 && Math.min(width, height) <= 720
    && Math.max(width, height) <= 1280
    && media.videoCodec === 'h264' && media.pixelFormat === 'yuv420p'
    && Number.isFinite(bitRate) && bitRate > 0 && bitRate <= 2_500_000
    && (media.format ?? '').split(',').includes('mp4') && media.fastStart === true
    && (media.hasAudio === false || media.audioCodec === 'aac');
}

/** 只读 MP4 顶层 atom 头，不扫视频正文；moov 必须先于 mdat。 */
function hasFastStart(filePath: string): boolean {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const header = Buffer.alloc(16);
    let offset = 0;
    for (let count = 0; count < 128 && offset + 8 <= size; count++) {
      if (fs.readSync(fd, header, 0, Math.min(16, size - offset), offset) < 8) return false;
      const type = header.toString('ascii', 4, 8);
      let length = header.readUInt32BE(0);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (length === 1) length = Number(header.readBigUInt64BE(8));
      if (!Number.isSafeInteger(length) || length < 8 || offset + length > size) return false;
      offset += length;
    }
    return false;
  } finally { fs.closeSync(fd); }
}

/** 调用方已完成原片完整指纹核验。总文件码率比仅视频码率更保守。 */
export function describeAutoProxyMedia(filePath: string, media: VideoMediaProbe): AutoProxyMedia {
  return {
    ...media,
    bitRate: media.durationUs > 0 ? fs.statSync(filePath).size * 8_000_000 / media.durationUs : 0,
    fastStart: (media.format ?? '').split(',').includes('mp4') && hasFastStart(filePath),
  };
}
