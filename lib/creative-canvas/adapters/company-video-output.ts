import { prepareThreeFourVideo } from '../../media-core/video-three-four.ts';
import { CanvasAdapterError } from './types.ts';

export async function cropCanvasVideoToThreeFour(
  bytes: Buffer, taskId: string, signal: AbortSignal | undefined, mode: 'rounding-only' | 'center-crop',
  target?: { width: number; height: number },
): Promise<Buffer> {
  let output;
  try {
    output = await prepareThreeFourVideo(bytes, taskId, signal, mode, target);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new CanvasAdapterError('download', '成片画幅处理失败，可重试下载。', { code: 'output_aspect_ratio_failed' });
  }
  if (target && output.mismatch) {
    throw new CanvasAdapterError('download', `画幅不符：可灵返回 ${output.mismatch.width}×${output.mismatch.height}，要求 ${target.width}×${target.height}（3:4）。`, { code: 'output_aspect_ratio_mismatch' });
  }
  return output.bytes;
}
