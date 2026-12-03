import { precheckSeedanceReferenceMedia, prepareSeedanceSourceReference } from '../../video-providers/reference-media.ts';
import { SEEDANCE_25 } from '../../video-providers/seedance-contract.ts';
import type { CanvasDeliveryRequest } from './media-delivery.ts';
import { CanvasAdapterError } from './types.ts';

/** Probe missing durations and validate the exact image that will be delivered. */
export async function prepareSeedanceMedia(media: CanvasDeliveryRequest, model: string, refId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (model === SEEDANCE_25 && media.kind === 'image') {
    media.imageCompression = false;
    try {
      const buffer = await prepareSeedanceSourceReference(media.absolutePath, media.byteSize, signal);
      signal?.throwIfAborted();
      if (!buffer) return; // 原图的边长、比例和体积均已通过模型校验。
      media.imageBuffer = buffer;
      media.mimeType = 'image/jpeg';
      media.byteSize = buffer.length;
    } catch {
      signal?.throwIfAborted();
      throw new CanvasAdapterError('prepare', `素材 @${refId}：无法读取或调整图片，请转换为 JPEG 或 PNG 后重试。`, { code: 'media_precheck_failed' });
    }
  }
  signal?.throwIfAborted();
  const problems = await precheckSeedanceReferenceMedia(media, model);
  if (problems.length) throw new CanvasAdapterError('prepare', `素材 @${refId}：${problems.join('；')}`, { code: 'media_precheck_failed' });
}
