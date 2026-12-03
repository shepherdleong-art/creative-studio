import path from 'node:path';
import { dataRoot } from '../data-root';
import { authorizeManagedFileRead } from '../media-core/access-context.ts';
import { fileResponse } from '../media-core/file-response.ts';
import { assertNoStorageSymlink } from './storage-path';

export function resolveFinalEditMedia(relativePath: string): string {
  const storageRoot = path.resolve(dataRoot(), 'storage');
  return assertNoStorageSymlink(storageRoot, relativePath);
}

export function mediaResponse(
  request: Request,
  relativePath: string,
  contentType: string,
  downloadName?: string,
): Response {
  return fileResponse(request, resolveFinalEditMedia(relativePath), contentType, {
    cacheControl: 'private, max-age=3600',
    downloadName,
  });
}

export function previewVideoFrameResponse(
  request: Request,
  frame: { relativePath: string; sourceAbsolutePath: string },
): Response {
  // A preview can be evicted at any time. Read permission and version come from
  // the original video, while the preview path and stat identify its representation.
  const grant = authorizeManagedFileRead(frame.sourceAbsolutePath);
  return fileResponse(request, resolveFinalEditMedia(frame.relativePath), 'image/webp', {
    grant: grant ?? undefined,
    etagParts: [frame.relativePath],
  });
}
