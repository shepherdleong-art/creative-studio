import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import type { SignedUpdateManifest } from './update-package';

export function preparedArchive(root: string, sha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('更新包标识无效');
  return path.join(root, 'updates', 'prepared', sha256 + '.zip');
}

export async function matchesArchive(file: string, manifest: SignedUpdateManifest): Promise<boolean> {
  const stat = await fs.promises.lstat(file).catch(() => undefined);
  if (!stat?.isFile() || stat.size !== manifest.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === manifest.sha256;
}

export async function saveUpdateArchive(manifest: SignedUpdateManifest, destination: string,
  source: Response | Readable, progress?: (received: number) => void, signal?: AbortSignal): Promise<void> {
  let stream: Readable;
  if (source instanceof Readable) {
    stream = source;
  } else {
    if (!source.ok || !source.body) throw new Error('更新包下载失败');
    const length = Number(source.headers.get('content-length') ?? 0);
    if (length && length !== manifest.size) throw new Error('更新包大小与签名清单不一致');
    stream = Readable.fromWeb(source.body as ReadableStream<Uint8Array>);
  }
  const hash = createHash('sha256');
  let received = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > manifest.size) return callback(new Error('更新包超过签名大小'));
      hash.update(chunk);
      progress?.(received);
      callback(null, chunk);
    },
  });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  await pipeline(stream, meter, fs.createWriteStream(destination, { flags: 'wx' }), { signal });
  if (received !== manifest.size || hash.digest('hex') !== manifest.sha256) throw new Error('更新包 SHA-256 校验失败');
}
