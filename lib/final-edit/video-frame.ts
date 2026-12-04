// Compatibility entry point; preview caching is shared with batch production.
import { materializePreviewVideoFrame as sharedPreviewFrame } from '../media-core/video-preview-cache.ts';
import { toStorageRelativePath } from '../media-core/storage-path.ts';
export {
  materializeVideoFrame,
  verifyVideoSourceFingerprint,
  VideoSourceChangedError,
  videoFrameBucket,
  videoPreviewFrameBucket,
  type VerifiedVideoSource,
  type MaterializedPreviewVideoFrame,
} from '../media-core/video-preview-cache.ts';

export function materializePreviewVideoFrame(input: Parameters<typeof sharedPreviewFrame>[0]) {
  // Preserve the single-edit entry point's existing storage-only contract.
  toStorageRelativePath(input.storageRoot, input.sourcePath);
  return sharedPreviewFrame(input);
}
