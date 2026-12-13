import crypto from 'node:crypto';
import fs from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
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
import {
  consumePreviewJob, createPreviewJobLifecycle, runPreviewOperation, stopPreviewJobs, stopPreviewSourceOperations,
  waitForPreviewJob, type PreviewJobLifecycle, type SharedPreviewJob,
} from './shared-preview-job.ts';

// 单帧缩略图提取（-frames:v 1 + -threads 1）属于短耗时轻量操作，使用进程级共享的有界并发槽，
// 既避免跨 Next.js 路由 chunk 失控拉起过多 ffmpeg 进程，也不被后台重型成片渲染（默认并发 1）阻塞。
const MAX_CONCURRENT_FRAME_EXTRACTIONS = 3;
interface VideoFrameGlobalState {
  inFlightFrames: Map<string, Promise<void>>;
  inFlightPreviewFrames?: Map<string, SharedPreviewJob<void>>;
  inFlightScrubStrips?: Map<string, SharedPreviewJob<void>>;
  previewLifecycle?: PreviewJobLifecycle;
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
const inFlightPreviewFrames = videoFrameState().inFlightPreviewFrames ??= new Map<string, SharedPreviewJob<void>>();
const inFlightScrubStrips = videoFrameState().inFlightScrubStrips ??= new Map<string, SharedPreviewJob<void>>();
const previewLifecycle = videoFrameState().previewLifecycle ??= createPreviewJobLifecycle();

/** Process shutdown owns real jobs, even when their original warmup reader left. */
export function stopVideoPreviewJobs(): Promise<void> {
  return Promise.all([
    stopPreviewSourceOperations(),
    stopPreviewJobs(previewLifecycle, [...inFlightPreviewFrames.values(), ...inFlightScrubStrips.values()]),
  ]).then(() => undefined);
}

/** Compatibility entry; shared frames and strips now drain together. */
export function stopVideoScrubStripJobs(): Promise<void> {
  return stopVideoPreviewJobs();
}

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
  /** 仅用于已通过写鉴权的外部素材首次导入：源文件刚落盘、尚未在事务内登记 team_files。 */
  skipSourceAuthorization?: boolean;
  signal?: AbortSignal;
}): Promise<{ absolutePath: string; relativePath: string }> {
  throwIfAborted(input.signal);
  const sourceRelativePath = toStorageRelativePath(input.storageRoot, input.sourcePath);
  const sourceAbsolutePath = resolveStoragePath(input.storageRoot, sourceRelativePath);
  const originalFileId = input.skipSourceAuthorization
    ? null
    : (authorizeManagedFileRead(sourceAbsolutePath)?.fileId ?? null);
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
  return runPreviewOperation(previewLifecycle, async (assertActive) => {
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
    const cached = await readPreviewThumbnailCache(absolutePath);
    if (cached) {
      assertPreviewSource(sourceAbsolutePath, sourceIdentity);
      throwIfAborted(input.signal);
      return result;
    }

    let frameJob = inFlightPreviewFrames.get(absolutePath);
    while (frameJob?.controller.signal.aborted) {
      await waitForPreviewJob(frameJob.promise.catch(() => undefined), input.signal);
      frameJob = inFlightPreviewFrames.get(absolutePath);
    }
    assertActive();
    throwIfAborted(input.signal);
    assertPreviewSource(sourceAbsolutePath, sourceIdentity);
    if (!frameJob) {
      const controller = new AbortController();
      const signal = controller.signal;
      const promise = (async () => {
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
            ], { timeoutMs: 30_000, signal });
          }, signal);
          throwIfAborted(signal);
          if (!fs.existsSync(absolutePath)) {
            if (!fs.existsSync(temporaryPath)) throw new Error('无法生成视频缩略图');
            const { default: sharp } = await import('sharp');
            // Node can read long Windows paths that libvips cannot open by filename.
            const sourceBytes = await readFile(temporaryPath);
            throwIfAborted(signal);
            const bytes = await sharp(sourceBytes)
              .rotate()
              .resize(input.maxEdge, input.maxEdge, { fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 82 })
              .toBuffer();
            throwIfAborted(signal);
            await writePreviewThumbnailCache({
              file: absolutePath,
              bytes,
              storageRoot: input.storageRoot,
              beforePublish: () => {
                throwIfAborted(signal);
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
            await rm(temporaryPath, { force: true });
          } finally {
            untrack();
          }
        }
      })();
      frameJob = { controller, promise, consumers: 0 };
      inFlightPreviewFrames.set(absolutePath, frameJob);
      const currentJob = frameJob;
      void promise.finally(() => {
        if (inFlightPreviewFrames.get(absolutePath) === currentJob) inFlightPreviewFrames.delete(absolutePath);
      }).catch(() => undefined);
    }
    await consumePreviewJob(frameJob, input.signal);
    throwIfAborted(input.signal);
    assertPreviewSource(sourceAbsolutePath, sourceIdentity);
    return result;
  });
}

/** Preview-only, fixed 4:3 cells. Callers verify the registered source fingerprint. */
export async function materializeVideoScrubStrip(input: {
  storageRoot: string;
  sourcePath: string;
  sourceFingerprint: string;
  durationUs: number;
  signal?: AbortSignal;
}): Promise<MaterializedPreviewVideoFrame> {
  return runPreviewOperation(previewLifecycle, async (assertActive) => {
    throwIfAborted(input.signal);
    if (!/^[a-f0-9]{64}$/i.test(input.sourceFingerprint)) throw new Error('视频内容指纹无效');
    if (!Number.isFinite(input.durationUs) || input.durationUs <= 0) throw new Error('视频时长无效');
    const sourceAbsolutePath = path.isAbsolute(input.sourcePath)
      ? path.resolve(input.sourcePath) : resolveStoragePath(input.storageRoot, input.sourcePath);
    const grant = authorizeManagedFileRead(sourceAbsolutePath);
    const stat = fs.lstatSync(sourceAbsolutePath);
    if (!stat.isFile()) throw new Error('视频素材不是普通文件');
    const identity = statIdentity(stat);
    const scope = grant ? crypto.createHash('sha256').update(grant.fileId).digest('hex').slice(0, 12) : 'unmanaged';
    const name = `${input.sourceFingerprint.slice(0, 40)}-${scope}-strip-v1-10-240x180.webp`;
    const relativePath = path.join('.preview-thumbnails', 'video-strips', name);
    const absolutePath = previewThumbnailCachePath(input.storageRoot, path.join('video-strips', name));
    const result = { absolutePath, relativePath, sourceAbsolutePath, mimeType: 'image/webp' as const };
    if (await readPreviewThumbnailCache(absolutePath)) {
      assertActive();
      assertPreviewSource(sourceAbsolutePath, identity);
      throwIfAborted(input.signal);
      return result;
    }
    let job = inFlightScrubStrips.get(absolutePath);
    // A new hover may arrive while the last cancelled reader is draining FFmpeg.
    // Wait for its cleanup, then start fresh instead of sharing its AbortError.
    while (job?.controller.signal.aborted) {
      await waitForPreviewJob(job.promise.catch(() => undefined), input.signal);
      job = inFlightScrubStrips.get(absolutePath);
    }
    assertActive();
    throwIfAborted(input.signal);
    assertPreviewSource(sourceAbsolutePath, identity);
    if (!job) {
      const controller = new AbortController();
      const signal = controller.signal;
      const promise = (async () => {
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        const temporary = `${absolutePath}.${crypto.randomUUID()}.tmp.jpg`;
        const untrack = trackPreviewThumbnailStaging(temporary);
        try {
          await withFrameExtractSlot(async () => {
            // tpad before fps also covers a single decoded frame and sub-frame durations.
            const duration = input.durationUs / 1_000_000;
            await runFfmpeg(['-i', sourceAbsolutePath, '-an', '-vf',
              `scale=240:180:force_original_aspect_ratio=increase,crop=240:180,setsar=1,tpad=stop_mode=clone:stop_duration=${duration},fps=${10 / duration}:start_time=0:round=up,trim=end_frame=10,tile=10x1`,
              '-frames:v', '1', '-q:v', '2', '-threads', '1', '-y', temporary,
            ], { timeoutMs: 30_000, signal });
          }, signal);
          throwIfAborted(signal);
          const sourceBytes = await readFile(temporary);
          throwIfAborted(signal);
          const { default: sharp } = await import('sharp');
          let bytes: Buffer = Buffer.alloc(0);
          for (const quality of [72, 50, 30, 10, 1]) {
            bytes = await sharp(sourceBytes).webp({ quality }).toBuffer();
            throwIfAborted(signal);
            if (bytes.length <= 100_000) break;
          }
          if (bytes.length > 100_000) throw new Error('划屏预览图超出大小限制');
          await writePreviewThumbnailCache({ file: absolutePath, bytes, storageRoot: input.storageRoot,
            beforePublish: () => {
              throwIfAborted(signal);
              assertPreviewSource(sourceAbsolutePath, identity);
            },
            afterPublish: () => {
              try { assertPreviewSource(sourceAbsolutePath, identity); }
              catch (error) {
                for (const suffix of ['', '.sha256', '.access']) fs.rmSync(absolutePath + suffix, { force: true });
                throw error;
              }
            },
          });
        } finally {
          try { await rm(temporary, { force: true }); } finally { untrack(); }
        }
      })();
      job = { controller, promise, consumers: 0 };
      inFlightScrubStrips.set(absolutePath, job);
      const currentJob = job;
      void promise.finally(() => {
        if (inFlightScrubStrips.get(absolutePath) === currentJob) inFlightScrubStrips.delete(absolutePath);
      }).catch(() => undefined);
    }
    await consumePreviewJob(job, input.signal);
    throwIfAborted(input.signal);
    assertPreviewSource(sourceAbsolutePath, identity);
    return result;
  });
}
