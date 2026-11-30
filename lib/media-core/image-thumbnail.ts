import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import sharp from 'sharp';
import { authorizeManagedFileRead } from './access-context.ts';

const previews = new Map<string, Promise<Buffer>>();

/** Authorize the original on every read, including cache hits. */
export async function imageThumbnailResponse(file: string): Promise<Response> {
  const grant = authorizeManagedFileRead(file);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('图片文件不可用');
    const key = JSON.stringify([file, grant?.sha256, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    let preview = previews.get(key);
    if (!preview) {
      preview = handle.readFile().then(bytes => sharp(bytes).rotate()
        .resize(240, 240, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 76 }).toBuffer());
      if (previews.size >= 256) previews.delete(previews.keys().next().value!);
      previews.set(key, preview);
    }
    try {
      return new Response(new Uint8Array(await preview), { headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': grant ? 'private, no-store' : 'private, max-age=3600',
      } });
    } catch (error) {
      if (previews.get(key) === preview) previews.delete(key);
      throw error;
    }
  } finally {
    await handle.close();
  }
}
