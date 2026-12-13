import fs from 'node:fs';
import { authorizeManagedFileRead, type ManagedFileGrant } from './access-context.ts';
import {
  currentTeamActorUserId,
  ifNoneMatchMatches,
  managedMediaEtag,
  managedMediaFileIdentity,
  mergeVaryCookie,
  requestAllowsConditionalRead,
  TEAM_PRIVATE_NO_STORE,
  TEAM_PRIVATE_REVALIDATE,
} from './conditional-cache.ts';
import { createHash } from 'node:crypto';

export const PROJECT_ASSET_MEDIA_HEADERS = {
  'Cache-Control': 'no-store, private',
  'Accept-Ranges': 'bytes',
};

export interface ProjectAssetFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface ProjectAssetMediaResponseOptions {
  cacheControl?: string;
  /** 强 ETag(带双引号)。传入后启用 If-None-Match / If-Range。 */
  etag?: string;
  etagParts?: string[];
  onClose?: () => void;
  grant?: ManagedFileGrant;
}

export function buildMediaEtag(parts: string[]): string {
  return `"${createHash('sha1').update(parts.join('\0')).digest('hex')}"`;
}

export const PROJECT_ASSET_THUMBNAIL_HEADERS = {
  'Cache-Control': 'public, max-age=31536000, immutable',
};

function matchesIdentity(stat: fs.Stats, expected: ProjectAssetFileIdentity): boolean {
  return stat.dev === expected.dev && stat.ino === expected.ino
    && stat.size === expected.size && stat.mtimeMs === expected.mtimeMs;
}

/** 流式完整/Range/条件响应；fd 最终打开后核验身份，避免检查与读取之间被替换。 */
export function projectAssetMediaResponse(
  request: Request,
  absolutePath: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
  expectedIdentity?: ProjectAssetFileIdentity,
  options: ProjectAssetMediaResponseOptions = {},
): Response {
  const grant = options.grant ?? authorizeManagedFileRead(absolutePath);
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollow);
  let fdOwned = true;
  let sourceStream: fs.ReadStream | undefined;
  const closeFd = () => {
    if (!fdOwned) return;
    fdOwned = false;
    fs.closeSync(fd);
  };
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (expectedIdentity && !matchesIdentity(stat, expectedIdentity))) {
      closeFd();
      throw new Error('素材文件在最终打开时发生变化');
    }
    const size = stat.size;
    const extra = new Headers(extraHeaders);
    const requestedCacheControl = options.cacheControl ?? extra.get('Cache-Control')
      ?? (grant ? TEAM_PRIVATE_REVALIDATE : PROJECT_ASSET_MEDIA_HEADERS['Cache-Control']);
    const attachment = /\battachment\b/i.test(extra.get('Content-Disposition') ?? '');
    const noStore = requestedCacheControl.toLowerCase().includes('no-store') || attachment;
    const cacheControl = grant ? (noStore ? TEAM_PRIVATE_NO_STORE : TEAM_PRIVATE_REVALIDATE)
      : attachment ? TEAM_PRIVATE_NO_STORE : requestedCacheControl;
    const teamActorUserId = grant ? currentTeamActorUserId() : null;
    const etag = noStore ? undefined : teamActorUserId
      ? managedMediaEtag(grant!, options.etagParts, managedMediaFileIdentity(stat))
      : options.etag ?? (options.etagParts
        ? buildMediaEtag([absolutePath, ...options.etagParts, ...managedMediaFileIdentity(stat)])
        : undefined);
    const varyCookie = Boolean(grant && cacheControl === TEAM_PRIVATE_REVALIDATE);
    extra.set('Cache-Control', cacheControl);
    extra.set('Accept-Ranges', 'bytes');
    extra.set('Content-Type', contentType);
    extra.delete('ETag');
    if (etag) extra.set('ETag', etag);
    if (varyCookie) extra.set('Vary', mergeVaryCookie(extra.get('Vary')));
    const baseHeaders = Object.fromEntries(extra);
    const attachOnClose = (stream: fs.ReadStream): ReadableStream<Uint8Array> => {
      if (options.onClose) {
        let closed = false;
        const closeOnce = () => {
          if (closed) return;
          closed = true;
          options.onClose?.();
        };
        stream.once('close', closeOnce);
        stream.once('error', closeOnce);
      }
      // Node 22 的 Readable.toWeb 在恢复预读的同一轮被取消时，仍可能向
      // 已关闭的控制器写入。逐块拉取并检查取消状态，租约仍由源流释放。
      const chunks = stream[Symbol.asyncIterator]();
      let cancelled = false;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await chunks.next();
          if (cancelled) return;
          if (chunk.done) controller.close();
          else controller.enqueue(new Uint8Array(chunk.value));
        },
        cancel() {
          cancelled = true;
          stream.destroy();
        },
      });
    };

    if (etag && requestAllowsConditionalRead(request)) {
      const ifNoneMatch = request.headers.get('if-none-match');
      if (ifNoneMatch !== null && ifNoneMatchMatches(ifNoneMatch, etag)) {
        closeFd();
        return new Response(null, { status: 304, headers: baseHeaders });
      }
    }

    const range = request.headers.get('range');
    const ifRange = request.headers.get('if-range');
    const rangeEffective = range !== null && (ifRange === null || ifRange.trim() === etag);
    // HEAD 复用 GET 的实现（Next 未导出 HEAD 时会自动转发），但响应体不会被消费也不会被
    // cancel：若照常创建源流，流上的 close/error 永不触发，代理读租约与 fd 都会泄漏。
    // HEAD 只需要按同一套 ETag/Range 规则算出状态与头，随即同步关闭 fd。
    const isHead = request.method === 'HEAD';
    if (!rangeEffective) {
      const headers = { ...baseHeaders, 'Content-Length': String(size) };
      if (isHead) {
        closeFd();
        return new Response(null, { status: 200, headers });
      }
      const stream = sourceStream = fs.createReadStream(absolutePath, { fd, autoClose: true });
      return new Response(attachOnClose(stream), { headers });
    }

    const rangeError = (): Response => {
      closeFd();
      const headers = new Headers(baseHeaders);
      headers.set('Cache-Control', TEAM_PRIVATE_NO_STORE);
      headers.delete('ETag');
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(isHead ? null : 'Range Not Satisfiable', {
        status: 416,
        headers,
      });
    };
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return rangeError();
    let start = match[1] ? Number.parseInt(match[1], 10) : 0;
    let end = match[1] && match[2] ? Number.parseInt(match[2], 10) : size - 1;
    if (!match[1]) {
      const suffixLength = Number.parseInt(match[2], 10);
      if (!Number.isFinite(suffixLength) || suffixLength <= 0) return rangeError();
      start = Math.max(0, size - suffixLength);
      end = size - 1;
    } else if (Number.isFinite(end)) {
      end = Math.min(end, size - 1);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end < start || start >= size || end >= size) return rangeError();
    const length = end - start + 1;
    const headers = {
      ...baseHeaders,
      'Content-Length': String(length),
      'Content-Range': `bytes ${start}-${end}/${size}`,
    };
    if (isHead) {
      closeFd();
      return new Response(null, { status: 206, headers });
    }
    const stream = sourceStream = fs.createReadStream(absolutePath, { fd, autoClose: true, start, end });
    return new Response(attachOnClose(stream), { status: 206, headers });
  } catch (error) {
    if (sourceStream) sourceStream.destroy();
    else closeFd();
    throw error;
  }
}
