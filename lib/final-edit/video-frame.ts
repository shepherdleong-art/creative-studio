import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runFfmpeg } from '../ffmpeg.ts';
import { resolveStoragePath, toStorageRelativePath } from './storage-path.ts';
import { authorizeManagedFileRead, registerManagedFile } from '../media-core/access-context.ts';

// 单帧缩略图提取（-frames:v 1 + -threads 1）属于短耗时轻量操作，使用进程级共享的有界并发槽，
// 既避免跨 Next.js 路由 chunk 失控拉起过多 ffmpeg 进程，也不被后台重型成片渲染（默认并发 1）阻塞。
const MAX_CONCURRENT_FRAME_EXTRACTIONS = 3;
interface VideoFrameGlobalState {
  inFlightFrames: Map<string, Promise<void>>;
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

async function withFrameExtractSlot<T>(work: () => Promise<T>): Promise<T> {
  const state = videoFrameState();
  if (state.activeFrameExtractions >= MAX_CONCURRENT_FRAME_EXTRACTIONS) {
    await new Promise<void>((resolve) => state.frameWaiters.push(resolve));
  }
  state.activeFrameExtractions += 1;
  try {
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
}): Promise<{ absolutePath: string; relativePath: string }> {
  const sourceRelativePath = toStorageRelativePath(input.storageRoot, input.sourcePath);
  const sourceAbsolutePath = resolveStoragePath(input.storageRoot, sourceRelativePath);
  const originalFileId = authorizeManagedFileRead(sourceAbsolutePath)?.fileId ?? null;
  if (!fs.existsSync(sourceAbsolutePath)) throw new Error('视频素材文件不存在');
  const safeKey = crypto.createHash('sha256').update(input.cacheKey).digest('hex');
  const relativePath = path.join('final-edits', 'previews', input.cacheNamespace, `${safeKey}.jpg`);
  const absolutePath = resolveStoragePath(input.storageRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    let frameJob = inFlightFrames.get(absolutePath);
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
            ], { timeoutMs: 30_000 });
          });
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
    await frameJob;
  }
  if (originalFileId) {
    registerManagedFile({ absolutePath, mimeType: 'image/jpeg', derivedFromFileId: originalFileId });
  }
  return { absolutePath, relativePath };
}
