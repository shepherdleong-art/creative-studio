/**
 * 浏览器预览衍生物（HEVC/10bit → H.264 副本）。原件与下载始终不变。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { probeVideoMedia, runFfmpeg, type VideoMediaProbe } from './ffmpeg.ts';
import { authorizeManagedFileRead } from './media-core/access-context.ts';
import { getExecutionModuleRuntime } from './media-core/execution/module-runtime.ts';
import { MediaResourceDeferredError, withMediaResource } from './media-core/media-resource-gate.ts';

const PREVIEW_TRANSCODE_TIMEOUT_MS = 120_000;
const PREVIEW_LEASE_MS = PREVIEW_TRANSCODE_TIMEOUT_MS + 10_000;
const PREVIEW_FAILURE_RETRY_MS = 5_000;
const PREVIEW_TEMP_STALE_MS = 24 * 60 * 60 * 1000;

export function browserPreviewPath(videoPath: string): string {
  const ext = path.extname(videoPath);
  return `${videoPath.slice(0, videoPath.length - ext.length)}.preview.mp4`;
}

export class BrowserPreviewPendingError extends Error {
  readonly code = 'browser_preview_pending';
  readonly retryAfterMs = 1000;
  readonly jobKey: string;

  constructor(jobKey: string) {
    super('浏览器预览尚未就绪，请稍后重试');
    this.name = 'BrowserPreviewPendingError';
    this.jobKey = jobKey;
  }
}

function isBrowserPlayable(codec: string, pixelFormat: string): boolean {
  return codec === 'h264' && pixelFormat === 'yuv420p';
}

function previewJobKey(videoPath: string): string {
  return createHash('sha256').update(path.resolve(videoPath)).digest('hex');
}

/**
 * best-effort 清理同目录下遗留的转码临时文件：只删除 mtime 超过 24 小时的
 * `${previewPath}.*.tmp.mp4`，不碰当前任务的临时文件；任何错误都忽略。
 */
function cleanupStalePreviewTemps(previewPath: string, keepPath: string): void {
  const directory = path.dirname(previewPath);
  const prefix = `${path.basename(previewPath)}.`;
  const suffix = '.tmp.mp4';
  const keepName = path.basename(keepPath);
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (name === keepName || !name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const candidate = path.join(directory, name);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || now - stat.mtimeMs <= PREVIEW_TEMP_STALE_MS) continue;
      fs.rmSync(candidate, { force: true });
    } catch {
      // 清理失败不影响转码；残留文件不可复用，下次转码前再试。
    }
  }
}

interface PreviewJobRow {
  jobKey: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  leaseUntil: number | null;
  retryAfter: number | null;
}

async function database(): Promise<Database.Database> {
  const { getDb } = await import('./db.ts');
  return getDb();
}

async function readJob(jobKey: string): Promise<PreviewJobRow | undefined> {
  const db = await database();
  return db.prepare('SELECT jobKey, status, leaseUntil, retryAfter FROM media_derivative_jobs WHERE jobKey = ?')
    .get(jobKey) as PreviewJobRow | undefined;
}

function jobPending(job: PreviewJobRow | undefined, now: number): boolean {
  return Boolean(
    (job?.status === 'running' && (job.leaseUntil ?? 0) > now)
    || (job?.status === 'failed' && (job.retryAfter ?? 0) > now),
  );
}

async function claimJob(videoPath: string, previewPath: string, jobKey: string): Promise<{ owner: string } | null> {
  const db = await database();
  const now = Date.now();
  const owner = randomUUID();
  return db.transaction(() => {
    const existing = readJobSync(db, jobKey);
    if (jobPending(existing, now)) return null;
    const at = Date.now();
    if (!existing) {
      db.prepare(`INSERT INTO media_derivative_jobs
        (jobKey, sourcePath, derivativePath, status, createdAt, updatedAt)
        VALUES (?, ?, ?, 'pending', ?, ?)`)
        .run(jobKey, path.resolve(videoPath), path.resolve(previewPath), at, at);
    }
    const claimed = db.prepare(`
      UPDATE media_derivative_jobs
      SET status = 'running', leaseOwner = ?, leaseUntil = ?, retryAfter = NULL,
          error = NULL, updatedAt = ?
      WHERE jobKey = ?
    `).run(owner, at + PREVIEW_LEASE_MS, at, jobKey);
    return claimed.changes === 1 ? { owner } : null;
  }).immediate();
}

function readJobSync(db: Database.Database, jobKey: string): PreviewJobRow | undefined {
  return db.prepare('SELECT jobKey, status, leaseUntil, retryAfter FROM media_derivative_jobs WHERE jobKey = ?')
    .get(jobKey) as PreviewJobRow | undefined;
}

async function finishJob(
  jobKey: string,
  owner: string,
  outcome: { status: 'ready' } | { status: 'failed'; error: string },
): Promise<void> {
  const db = await database();
  const now = Date.now();
  db.prepare(`
    UPDATE media_derivative_jobs
    SET status = ?, leaseOwner = NULL, leaseUntil = NULL, retryAfter = ?, error = ?, updatedAt = ?
    WHERE jobKey = ? AND leaseOwner = ?
  `).run(
    outcome.status,
    outcome.status === 'failed' ? now + PREVIEW_FAILURE_RETRY_MS : null,
    outcome.status === 'failed' ? outcome.error.slice(0, 500) : null,
    now,
    jobKey,
    owner,
  );
}

interface BrowserPreviewGlobalState {
  inflight: Map<string, Promise<string>>;
  probeCache: Map<string, { identity: string; probe: VideoMediaProbe }>;
  activeProbes: number;
  probeWaiters: Array<() => void>;
}
const BROWSER_PREVIEW_STATE_KEY = Symbol.for('creative-studio.video-browser-preview-state');
function browserPreviewState(): BrowserPreviewGlobalState {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[BROWSER_PREVIEW_STATE_KEY]) {
    globals[BROWSER_PREVIEW_STATE_KEY] = {
      inflight: new Map(),
      probeCache: new Map(),
      activeProbes: 0,
      probeWaiters: [],
    } satisfies BrowserPreviewGlobalState;
  }
  return globals[BROWSER_PREVIEW_STATE_KEY] as BrowserPreviewGlobalState;
}
const inflight = browserPreviewState().inflight;
// Format inspection is light I/O, independent of production/transcoding capacity.
// Bound cold probes separately; repeated Range requests reuse metadata until the file changes.
const PROBE_CONCURRENCY = 2;
const PROBE_CACHE_LIMIT = 256;
const probeCache = browserPreviewState().probeCache;

function sourceIdentity(videoPath: string): string {
  const stat = fs.statSync(videoPath);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function probePreviewSource(videoPath: string): Promise<VideoMediaProbe> {
  const identity = sourceIdentity(videoPath);
  const cached = probeCache.get(videoPath);
  if (cached?.identity === identity) {
    probeCache.delete(videoPath);
    probeCache.set(videoPath, cached);
    return cached.probe;
  }
  probeCache.delete(videoPath);
  const state = browserPreviewState();
  await new Promise<void>((resolve) => {
    const acquire = () => { state.activeProbes += 1; resolve(); };
    if (state.activeProbes < PROBE_CONCURRENCY) acquire();
    else state.probeWaiters.push(acquire);
  });
  try {
    const probe = await probeVideoMedia(videoPath);
    if (!probe.errorMessage && probe.width > 0 && probe.height > 0 && sourceIdentity(videoPath) === identity) {
      probeCache.set(videoPath, { identity, probe });
      if (probeCache.size > PROBE_CACHE_LIMIT) probeCache.delete(probeCache.keys().next().value!);
    }
    return probe;
  } finally {
    state.activeProbes -= 1;
    state.probeWaiters.shift()?.();
  }
}

export async function ensureBrowserPreview(
  videoPath: string,
  options: { waitForCompletion?: boolean } = {},
): Promise<string> {
  videoPath = path.resolve(videoPath);
  // Every caller must be authorized, including cache hits and shared in-flight work.
  authorizeManagedFileRead(videoPath);
  const existing = inflight.get(videoPath);
  if (existing) return existing;
  const task = doEnsureBrowserPreview(videoPath, options).finally(() => {
    inflight.delete(videoPath);
  });
  inflight.set(videoPath, task);
  return task;
}

async function doEnsureBrowserPreview(
  videoPath: string,
  options: { waitForCompletion?: boolean },
): Promise<string> {
  const jobKey = previewJobKey(videoPath);
  const previewPath = browserPreviewPath(videoPath);
  try {
    if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) return previewPath;
    if (jobPending(await readJob(jobKey), Date.now())) throw new BrowserPreviewPendingError(jobKey);
    const probe = await probePreviewSource(videoPath);
    const codec = (probe.videoCodec || '').toLowerCase();
    const pixelFormat = (probe.pixelFormat || '').toLowerCase();
    const safeAudio = !probe.hasAudio || ['aac', 'mp3'].includes(probe.audioCodec ?? '');
    if (isBrowserPlayable(codec, pixelFormat) && safeAudio && path.extname(videoPath).toLowerCase() !== '.mov') return videoPath;
    if (!probe.width || !probe.height) return videoPath;
    // Only actual transcoding competes with rendering for the heavy media slot.
    return await withMediaResource({
      taskId: `browser-preview:${jobKey}`,
      step: 'preview-transcode',
      wait: options.waitForCompletion === true || !getExecutionModuleRuntime(),
    }, async () => {
      if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) return previewPath;

      const claim = await claimJob(videoPath, previewPath, jobKey);
      if (!claim) throw new BrowserPreviewPendingError(jobKey);
      // 先写同目录临时文件，成功后原子 rename 到正式路径：任何失败/取消/崩溃
      // 都只会留下临时文件，不会被 fs.existsSync(previewPath) 当作 ready 复用。
      const temporaryPath = `${previewPath}.${claim.owner}.tmp.mp4`;
      // 转码前清理同目录超过 24 小时的遗留临时文件（当前任务的文件不在其中）。
      cleanupStalePreviewTemps(previewPath, temporaryPath);
      try {
        await runFfmpeg([
          '-y', '-i', videoPath,
          '-map', '0:v:0', '-map', '0:a?',
          '-c:v', 'libx264', '-crf', '19', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', temporaryPath,
        ], { timeoutMs: PREVIEW_TRANSCODE_TIMEOUT_MS });
        fs.renameSync(temporaryPath, previewPath);
        await finishJob(jobKey, claim.owner, { status: 'ready' });
        return previewPath;
      } catch (error) {
        try {
          fs.rmSync(temporaryPath, { force: true });
        } catch {
          // 清理失败只留下不可复用的临时文件，不影响失败结果。
        }
        await finishJob(jobKey, claim.owner, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof BrowserPreviewPendingError) throw error;
    if (error instanceof MediaResourceDeferredError) throw new BrowserPreviewPendingError(jobKey);
    console.warn(
      `[video-browser-preview] 预览衍生物生成失败，回退原件：${path.basename(videoPath)}：`,
      error instanceof Error ? error.message : error,
    );
    return videoPath;
  }
}
