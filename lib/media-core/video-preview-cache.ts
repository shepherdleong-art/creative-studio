import crypto from 'node:crypto';
import fs from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runFfmpeg } from '../ffmpeg.ts';
import { resolveStoragePath, toStorageRelativePath } from './storage-path.ts';
import { authorizeManagedFileRead, registerManagedFile } from './access-context.ts';
import { verifyFileHandleFingerprint } from './file-identity.ts';
import {
  previewThumbnailCachePath,
  readPreviewThumbnailCache,
  trackPreviewThumbnailStaging,
  writePreviewThumbnailCache,
} from './image-thumbnail.ts';
import { FINAL_EDIT_FPS } from './render-contract.ts';

// 单帧缩略图提取（-frames:v 1 + -threads 1）属于短耗时轻量操作，使用进程级共享的有界并发槽，
// 既避免跨 Next.js 路由 chunk 失控拉起过多 ffmpeg 进程，也不被后台重型成片渲染（默认并发 1）阻塞。
const MAX_CONCURRENT_FRAME_EXTRACTIONS = 3;
interface VideoFrameGlobalState {
  inFlightFrames: Map<string, Promise<void>>;
  inFlightPreviewFrames?: Map<string, Promise<void>>;
  frameWaiters: Array<() => void>;
  activeFrameExtractions: number;
}
const VIDEO_FRAME_STATE_KEY = Symbol.for('creative-studio.video-frame-state');
function videoFrameState(): VideoFrameGlobalState {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[VIDEO_FRAME_STATE_KEY]) {
    globals[VIDEO_FRAME_STATE_KEY] = {
      inFlightFrames: new Map(),
      frameWaiters: [],
      activeFrameExtractions: 0,
    } satisfies VideoFrameGlobalState;
  }
  return globals[VIDEO_FRAME_STATE_KEY] as VideoFrameGlobalState;
}
const inFlightFrames = videoFrameState().inFlightFrames;
const inFlightPreviewFrames = videoFrameState().inFlightPreviewFrames ??= new Map<string, Promise<void>>();

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw Object.assign(new Error('aborted'), { name: 'AbortError' });
}

async function waitForSharedJob<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    job.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function withFrameExtractSlot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const state = videoFrameState();
  throwIfAborted(signal);
  if (state.activeFrameExtractions >= MAX_CONCURRENT_FRAME_EXTRACTIONS) {
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        signal?.removeEventListener('abort', abort);
        state.activeFrameExtractions += 1;
        resolve();
      };
      const abort = () => {
        const index = state.frameWaiters.indexOf(ready);
        if (index >= 0) state.frameWaiters.splice(index, 1);
        reject(signal?.reason ?? new DOMException('抽帧等待已取消', 'AbortError'));
      };
      state.frameWaiters.push(ready);
      signal?.addEventListener('abort', abort, { once: true });
    });
  } else {
    state.activeFrameExtractions += 1;
  }
  try {
    throwIfAborted(signal);
    return await work();
  } finally {
    state.activeFrameExtractions = Math.max(0, state.activeFrameExtractions - 1);
    state.frameWaiters.shift()?.();
  }
}

export async function materializeVideoFrame(input: {
  storageRoot: string;
  sourcePath: string;
  cacheNamespace: string;
  cacheKey: string;
  frameUs: number;
  outputSize?: { width: number; height: number };
  preserveSource?: boolean;
  signal?: AbortSignal;
}): Promise<{ absolutePath: string; relativePath: string }> {
  throwIfAborted(input.signal);
  const sourceRelativePath = toStorageRelativePath(input.storageRoot, input.sourcePath);
  const sourceAbsolutePath = resolveStoragePath(input.storageRoot, sourceRelativePath);
  const originalFileId = authorizeManagedFileRead(sourceAbsolutePath)?.fileId ?? null;
  if (!fs.existsSync(sourceAbsolutePath)) throw new Error('视频素材文件不存在');
  const safeKey = crypto.createHash('sha256').update(input.cacheKey).digest('hex');
  const relativePath = path.join('final-edits', 'previews', input.cacheNamespace, `${safeKey}.jpg`);
  const absolutePath = resolveStoragePath(input.storageRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    let frameJob = inFlightFrames.get(absolutePath);
    const createdJob = !frameJob;
    if (!frameJob) {
      frameJob = (async () => {
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        const temporaryPath = `${absolutePath}.${crypto.randomUUID()}.tmp.jpg`;
        try {
          const videoFilter = input.preserveSource
            ? null
            : input.outputSize
            ? `scale=${Math.round(input.outputSize.width)}:${Math.round(input.outputSize.height)}:force_original_aspect_ratio=increase,crop=${Math.round(input.outputSize.width)}:${Math.round(input.outputSize.height)}`
            : 'scale=960:720:force_original_aspect_ratio=increase,crop=960:720';
          await withFrameExtractSlot(async () => {
            if (fs.existsSync(absolutePath)) return;
            await runFfmpeg([
              '-ss', (Math.max(0, input.frameUs) / 1_000_000).toFixed(6),
              '-i', sourceAbsolutePath,
              '-frames:v', '1',
              ...(videoFilter ? ['-vf', videoFilter] : []),
              '-q:v', '2',
              '-threads', '1',
              '-y', temporaryPath,
            ], { timeoutMs: 30_000, signal: input.signal });
          }, input.signal);
          throwIfAborted(input.signal);
          if (!fs.existsSync(absolutePath)) {
            try { fs.renameSync(temporaryPath, absolutePath); }
            catch (error) {
              if (!fs.existsSync(absolutePath)) throw error;
            }
          }
        } finally {
          if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
        }
      })();
      inFlightFrames.set(absolutePath, frameJob);
      void frameJob.finally(() => {
        if (inFlightFrames.get(absolutePath) === frameJob) inFlightFrames.delete(absolutePath);
      }).catch(() => undefined);
    }
    await (createdJob ? frameJob : waitForSharedJob(frameJob, input.signal));
  }
  throwIfAborted(input.signal);
  if (originalFileId) {
    registerManagedFile({ absolutePath, mimeType: 'image/jpeg', derivedFromFileId: originalFileId });
  }
  return { absolutePath, relativePath };
}

export class VideoSourceChangedError extends Error {
  readonly code = 'source_fingerprint_changed';

  constructor() {
    super('视频来源文件已经变化');
    this.name = 'VideoSourceChangedError';
  }
}

export interface VerifiedVideoSource {
  absolutePath: string;
  identityJson: string;
  refreshed: boolean;
}

function statIdentity(stat: fs.Stats): string {
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

function storedIdentityForFingerprint(value: string | null | undefined, fingerprint: string): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { fingerprint?: unknown; identity?: unknown };
    if (parsed.fingerprint !== fingerprint || !parsed.identity || typeof parsed.identity !== 'object') return null;
    return JSON.stringify(parsed.identity);
  } catch {
    return null;
  }
}

/** Verify the fingerprint against the same opened fd used for later reads. */
export async function verifyVideoSourceFingerprint(input: {
  absolutePath: string;
  expectedFingerprint: string;
  persistedIdentityJson?: string | null;
}): Promise<VerifiedVideoSource> {
  if (!/^[a-f0-9]{64}$/i.test(input.expectedFingerprint)) throw new VideoSourceChangedError();
  const handle = await open(input.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new VideoSourceChangedError();
    const persistedIdentity = storedIdentityForFingerprint(input.persistedIdentityJson, input.expectedFingerprint);
    const verification = await verifyFileHandleFingerprint({
      handle,
      stat,
      expectedSha256: input.expectedFingerprint,
      identityJson: persistedIdentity,
    });
    if (!verification.verified || !verification.identityJson) throw new VideoSourceChangedError();
    return {
      absolutePath: input.absolutePath,
      identityJson: JSON.stringify({
        fingerprint: input.expectedFingerprint,
        identity: JSON.parse(verification.identityJson),
      }),
      refreshed: verification.digest !== null,
    };
  } finally {
    await handle.close();
  }
}

function frameBucketTimeUs(bucket: number): number {
  return Math.round(bucket * 1_000_000 / FINAL_EDIT_FPS);
}

export function videoFrameBucket(timeUs: number, durationUs: number): { bucket: number; frameTimeUs: number } {
  const lastSafeBucket = Math.max(0, Math.ceil(durationUs * FINAL_EDIT_FPS / 1_000_000) - 1);
  const requested = timeUs === Infinity ? durationUs : Number.isFinite(timeUs) ? Math.max(0, timeUs) : 0;
  // A stored integer timestamp can be up to half a microsecond below its frame boundary.
  const bucket = Math.min(lastSafeBucket, Math.floor((requested + 0.5) * FINAL_EDIT_FPS / 1_000_000));
  return { bucket, frameTimeUs: frameBucketTimeUs(bucket) };
}

export function videoPreviewFrameBucket(durationUs: number): { bucket: number; frameTimeUs: number } {
  const duration = Math.max(0, Number.isFinite(durationUs) ? durationUs : 0);
  return videoFrameBucket(Math.min(1_000_000, Math.floor(duration * 0.1)), duration);
}

function assertPreviewSource(sourcePath: string, expected: string): void {
  const current = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
  if (!current?.isFile() || statIdentity(current) !== expected) throw new Error('视频素材文件已经变化');
}

export interface MaterializedPreviewVideoFrame {
  absolutePath: string;
  relativePath: string;
  sourceAbsolutePath: string;
  mimeType: 'image/webp';
}

export async function materializePreviewVideoFrame(input: {
  storageRoot: string;
  sourcePath: string;
  sourceFingerprint: string;
  frameBucket: number;
  maxEdge: 480 | 960;
  cacheTag?: string;
  signal?: AbortSignal;
}): Promise<MaterializedPreviewVideoFrame> {
  throwIfAborted(input.signal);
  if (!/^[a-f0-9]{64}$/i.test(input.sourceFingerprint)) throw new Error('视频内容指纹无效');
  if (!Number.isSafeInteger(input.frameBucket) || input.frameBucket < 0) throw new Error('视频帧编号无效');
  const sourceAbsolutePath = path.isAbsolute(input.sourcePath)
    ? path.resolve(input.sourcePath)
    : resolveStoragePath(input.storageRoot, input.sourcePath);
  const sourceGrant = authorizeManagedFileRead(sourceAbsolutePath);
  const sourceStat = fs.lstatSync(sourceAbsolutePath);
  if (!sourceStat.isFile()) throw new Error('视频素材不是普通文件');
  const sourceIdentity = statIdentity(sourceStat);
  const sourceScope = sourceGrant
    ? crypto.createHash('sha256').update(sourceGrant.fileId).digest('hex').slice(0, 12)
    : 'unmanaged';
  const tag = input.cacheTag && /^[a-z0-9-]{1,64}$/i.test(input.cacheTag) ? `-${input.cacheTag}` : '';
  const cacheFileName = `${input.sourceFingerprint.slice(0, 40)}-${sourceScope}-v2-${input.frameBucket}-${input.maxEdge}${tag}.webp`;
  const relativePath = path.join('.preview-thumbnails', 'video-frames', cacheFileName);
  const absolutePath = previewThumbnailCachePath(input.storageRoot, path.join('video-frames', cacheFileName));
  const result = { absolutePath, relativePath, sourceAbsolutePath, mimeType: 'image/webp' as const };
  const cached = await readPreviewThumbnailCache(absolutePath, { preserveMtime: true });
  if (cached) {
    assertPreviewSource(sourceAbsolutePath, sourceIdentity);
    throwIfAborted(input.signal);
    return result;
  }

  let frameJob = inFlightPreviewFrames.get(absolutePath);
  const createdJob = !frameJob;
  if (!frameJob) {
    frameJob = (async () => {
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.rmSync(absolutePath, { force: true });
      fs.rmSync(absolutePath + '.sha256', { force: true });
      const temporaryPath = `${absolutePath}.${crypto.randomUUID()}.tmp.jpg`;
      const untrack = trackPreviewThumbnailStaging(temporaryPath);
      try {
        await withFrameExtractSlot(async () => {
          if (fs.existsSync(absolutePath)) return;
          await runFfmpeg([
            '-ss', (frameBucketTimeUs(input.frameBucket) / 1_000_000).toFixed(6),
            '-i', sourceAbsolutePath,
            '-frames:v', '1',
            '-q:v', '2',
            '-threads', '1',
            '-y', temporaryPath,
          ], { timeoutMs: 30_000, signal: input.signal });
        }, input.signal);
        throwIfAborted(input.signal);
        if (!fs.existsSync(absolutePath)) {
          if (!fs.existsSync(temporaryPath)) throw new Error('无法生成视频缩略图');
          const { default: sharp } = await import('sharp');
          // Node can read long Windows paths that libvips cannot open by filename.
          const bytes = await waitForSharedJob(sharp(await readFile(temporaryPath))
            .rotate()
            .resize(input.maxEdge, input.maxEdge, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer(), input.signal);
          await writePreviewThumbnailCache({
            file: absolutePath,
            bytes,
            storageRoot: input.storageRoot,
            beforePublish: () => {
              throwIfAborted(input.signal);
              assertPreviewSource(sourceAbsolutePath, sourceIdentity);
            },
            afterPublish: () => {
              try {
                assertPreviewSource(sourceAbsolutePath, sourceIdentity);
              } catch (error) {
                fs.rmSync(absolutePath, { force: true });
                fs.rmSync(absolutePath + '.sha256', { force: true });
                fs.rmSync(absolutePath + '.access', { force: true });
                throw error;
              }
            },
          });
        }
      } finally {
        try {
          fs.rmSync(temporaryPath, { force: true });
        } finally {
          untrack();
        }
      }
    })();
    inFlightPreviewFrames.set(absolutePath, frameJob);
    void frameJob.finally(() => {
      if (inFlightPreviewFrames.get(absolutePath) === frameJob) inFlightPreviewFrames.delete(absolutePath);
    }).catch(() => undefined);
  }
  await (createdJob ? frameJob : waitForSharedJob(frameJob, input.signal));
  throwIfAborted(input.signal);
  assertPreviewSource(sourceAbsolutePath, sourceIdentity);
  return result;
}
