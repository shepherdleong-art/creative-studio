import sharp from 'sharp';

/** Keep the original dimensions when encoding alone meets the upload budget. */
export async function encodeImageWithinByteBudget(
  bytes: Buffer,
  mimeType: string,
  longestEdge: number,
  maxBytes: number,
  signal?: AbortSignal,
  longestEdgeMultiple = 1,
): Promise<Buffer<ArrayBuffer>> {
  if (!longestEdge) throw new Error('missing image dimensions');
  const targetBytes = Math.floor(maxBytes * 0.95);
  for (let scale = 0; scale <= 10; scale++) {
    const qualities = mimeType === 'image/png' ? [95] : scale === 0 ? [95, 90, 82] : [90];
    for (const quality of qualities) {
      signal?.throwIfAborted();
      let pipeline = sharp(bytes).autoOrient();
      if (scale > 0) {
        // Fixed-ratio uploads need whole ratio units on both axes after resizing.
        const units = Math.max(1, Math.floor(longestEdge * 0.75 ** scale / longestEdgeMultiple));
        const maxDim = units * longestEdgeMultiple;
        pipeline = pipeline.resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true });
      }
      const candidate = await (mimeType === 'image/png'
        ? pipeline.png({ compressionLevel: 9 })
        : mimeType === 'image/webp' ? pipeline.webp({ quality }) : pipeline.jpeg({ quality, mozjpeg: true })
      ).toBuffer();
      signal?.throwIfAborted();
      if (candidate.length <= targetBytes) return candidate as Buffer<ArrayBuffer>;
    }
  }
  throw new Error('image still exceeds budget');
}

/** Prepare the oriented upload copy; null means the original already satisfies the contract. */
export async function prepareReferenceImageCopy(
  bytes: Buffer, originalMime: string, allowedMime: readonly string[], maxBytes: number,
  aspectRatio?: string, signal?: AbortSignal,
): Promise<{ bytes: Buffer<ArrayBuffer>; mimeType: string } | null> {
  signal?.throwIfAborted();
  const metadata = await sharp(bytes).metadata();
  const { width, height } = metadata.autoOrient;
  const ratioUnits = aspectRatio?.split(':').map(Number);
  const crop = ratioUnits ? centerCrop(width, height, ratioUnits) : null;
  const needsOrientation = Boolean(ratioUnits) && (metadata.orientation ?? 1) !== 1;
  if (!crop && !needsOrientation && bytes.length <= maxBytes && allowedMime.includes(originalMime)) return null;

  const mimeType = metadata.hasAlpha && allowedMime.includes('image/png')
    ? 'image/png' : allowedMime.includes('image/jpeg') ? 'image/jpeg' : originalMime;
  const image = crop ? await sharp(bytes).autoOrient().extract(crop).png().toBuffer() : bytes;
  const compressed = await encodeImageWithinByteBudget(image, mimeType,
    Math.max(crop?.width ?? width, crop?.height ?? height), maxBytes, signal, ratioUnits ? Math.max(...ratioUnits) : 1);
  return { bytes: compressed, mimeType };
}

function centerCrop(width: number, height: number, [ratioWidth, ratioHeight]: number[]) {
  const units = Math.floor(Math.min(width / ratioWidth, height / ratioHeight));
  const cropWidth = units * ratioWidth;
  const cropHeight = units * ratioHeight;
  if (!Number.isFinite(units) || cropWidth <= 0 || cropHeight <= 0) throw new Error('invalid crop aspect ratio');
  if (cropWidth === width && cropHeight === height) return null;
  return { left: Math.floor((width - cropWidth) / 2), top: Math.floor((height - cropHeight) / 2),
    width: cropWidth, height: cropHeight };
}
