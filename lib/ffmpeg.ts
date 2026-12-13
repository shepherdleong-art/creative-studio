import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { spawnMediaProcess as spawn } from './media-core/media-process.ts';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const require = createRequire(import.meta.url);
function bundledFfprobePath(): string | undefined {
  // The old Windows 4.0.2 build can hang before completing H.264 metadata.
  // Keep the existing non-Windows selection until its platform acceptance.
  if (process.platform !== 'win32') return (ffprobeStatic as { path?: string })?.path;
  try {
    return (require('@ffprobe-installer/ffprobe') as { path: string }).path;
  } catch {
    // Optional platform packages may be unavailable; retain PATH/ffmpeg fallback.
    return undefined;
  }
}

// Version validation launches a synchronous child on Windows. Reuse the result
// while the executable identity is unchanged; actual media calls still execute
// normally with their existing timeout, cancellation and fallback contracts.
// Store shared caches on globalThis so separate Next.js route chunks share
// binary checks, ffprobe metadata, and filter probes within the same Node process.
interface FfmpegGlobalCaches {
  binaryChecks: Map<string, { identity: string; runnable: boolean; expiresAt: number }>;
  videoMediaProbeCache: Map<string, VideoMediaProbe>;
  inFlightVideoMediaProbes: Map<string, Promise<VideoMediaProbe>>;
  filterCache: Map<string, boolean>;
}
const FFMPEG_CACHES_KEY = Symbol.for('creative-studio.ffmpeg-caches');
function ffmpegCaches(): FfmpegGlobalCaches {
  const globals = globalThis as Record<PropertyKey, unknown>;
  if (!globals[FFMPEG_CACHES_KEY]) {
    globals[FFMPEG_CACHES_KEY] = {
      binaryChecks: new Map(),
      videoMediaProbeCache: new Map(),
      inFlightVideoMediaProbes: new Map(),
      filterCache: new Map(),
    } satisfies FfmpegGlobalCaches;
  }
  return globals[FFMPEG_CACHES_KEY] as FfmpegGlobalCaches;
}
const binaryChecks = ffmpegCaches().binaryChecks;
function canRunBinary(binPath: string): boolean {
  let file = false;
  let identity = JSON.stringify([process.cwd(), process.env.PATH, process.env.PATHEXT]);
  if (binPath.includes('/') || binPath.includes('\\')) {
    try {
      const stat = fs.statSync(binPath);
      file = stat.isFile();
      identity = JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode]);
    } catch { identity = 'missing'; }
  }
  const now = Date.now();
  const cached = binaryChecks.get(binPath);
  if (cached?.identity === identity && now < cached.expiresAt) return cached.runnable;
  let runnable = false;
  try {
    runnable = spawnSync(binPath, ['-version'], { timeout: 5000, windowsHide: true }).status === 0;
  } catch { /* Preserve the existing candidate fallback. */ }
  // Absolute executable files are rechecked on replacement. PATH commands also
  // expire because an executable can change without changing the PATH string.
  if (!binaryChecks.has(binPath) && binaryChecks.size >= 16) {
    const oldest = binaryChecks.keys().next().value;
    if (oldest !== undefined) binaryChecks.delete(oldest);
  }
  binaryChecks.set(binPath, { identity, runnable, expiresAt: runnable && file ? Infinity : now + (runnable ? 10_000 : 1000) });
  return runnable;
}

export function resolveFfmpegPath(): string {
  const env = process.env.CREATIVE_STUDIO_FFMPEG;
  if (env && fs.existsSync(env) && canRunBinary(env)) return env;
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic) && canRunBinary(ffmpegStatic)) return ffmpegStatic;
  if (canRunBinary('ffmpeg')) return 'ffmpeg';
  // Last resort: return the static path even if it can't run — better to fail
  // with a clear spawn error than "ffmpeg not found".
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) return ffmpegStatic;
  return 'ffmpeg';
}

export function resolveFfprobePath(): string {
  const env = process.env.CREATIVE_STUDIO_FFPROBE;
  if (env && fs.existsSync(env) && canRunBinary(env)) return env;
  const p = bundledFfprobePath();
  if (p && fs.existsSync(p) && canRunBinary(p)) return p;
  if (canRunBinary('ffprobe')) return 'ffprobe';
  // Return the static path even if it can't run — probeDurationSec has a
  // ffmpeg-based fallback for this case.
  if (p && fs.existsSync(p)) return p;
  return 'ffprobe';
}

// Metadata probing is used directly by HTTP handlers. Candidate selection on
// that path must not run a synchronous `-version` child process per asset;
// the real async spawn below decides whether the candidate works and falls
// back to ffmpeg when it does not.
function resolveFfprobeCandidatePath(): string {
  const env = process.env.CREATIVE_STUDIO_FFPROBE;
  if (env && fs.existsSync(env)) return env;
  const bundled = bundledFfprobePath();
  if (bundled && fs.existsSync(bundled)) return bundled;
  return 'ffprobe';
}

function resolveFfmpegCandidatePath(): string {
  const env = process.env.CREATIVE_STUDIO_FFMPEG;
  if (env && fs.existsSync(env)) return env;
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) return ffmpegStatic;
  return 'ffmpeg';
}

export interface RunFfmpegOptions {
  onFrame?: (frame: number) => void;
  /** 每次解析到 -progress 输出时回调（已换算为秒） */
  onProgressSec?: (outTimeSec: number) => void;
  timeoutMs?: number;
  /** 中止直接 FFmpeg 子进程；等子进程真正退出后才 reject 一个可区分的 AbortError */
  signal?: AbortSignal;
}

function makeAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

interface ActiveFfmpegProcess {
  abort(): void;
}

const activeFfmpegProcesses = new Set<ActiveFfmpegProcess>();

/** 广播应用关闭到所有直接由 runFfmpeg 启动的子进程。 */
export function abortRunningFfmpegProcesses(): number {
  const running = [...activeFfmpegProcesses];
  for (const entry of running) entry.abort();
  return running.length;
}

/**
 * 等待已广播中止的 FFmpeg 真正退出。
 * 返回超时后仍存活的直接 FFmpeg 数量，调用方可据此报告未收尾工作。
 */
export async function waitForFfmpegIdle(timeoutMs: number): Promise<number> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (activeFfmpegProcesses.size > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return activeFfmpegProcesses.size;
}

/** 运行 ffmpeg，非零退出码时用 stderr 尾部报错。args 必须含 -y 与输出路径。 */
export function runFfmpeg(args: string[], opts: RunFfmpegOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(makeAbortError('ffmpeg aborted before start'));
      return;
    }
    const child = spawn(resolveFfmpegPath(), args, { windowsHide: true });
    let stderrTail = '';
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const activeProcess: ActiveFfmpegProcess = {
      abort: () => {
        if (settled || aborted) return;
        aborted = true;
        child.kill('SIGKILL');
      },
    };
    activeFfmpegProcesses.add(activeProcess);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      activeFfmpegProcesses.delete(activeProcess);
    };
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    // 只标记 aborted 并终止子进程，不在这里直接 settle——真正的 reject 要等
    // 'close' 事件确认子进程已经退出，避免"以为终止了但进程其实还在跑"。
    const onAbort = () => {
      activeProcess.abort();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();

    timer = opts.timeoutMs
      ? setTimeout(() => {
          if (settled || aborted) return;
          timedOut = true;
          child.kill('SIGKILL');
        }, opts.timeoutMs)
      : null;

    const progress = createInterface({ input: child.stdout });
    progress.on('line', (line) => {
      const [field, value] = line.split('=');
      if (field === 'frame') opts.onFrame?.(Number(value));
      if (field === 'out_time_us' && Number(value) >= 0) opts.onProgressSec?.(Number(value) / 1e6);
    });
    child.stderr.on('data', (buf: Buffer) => {
      stderrTail = (stderrTail + buf.toString()).slice(-4000);
    });
    child.on('error', (err) => {
      if (aborted) done(makeAbortError(`ffmpeg aborted: ${err.message}`));
      else if (timedOut) done(new Error(`ffmpeg timeout after ${opts.timeoutMs}ms: ${stderrTail.slice(-500)}`));
      else done(err);
    });
    child.on('close', (code) => {
      if (aborted) { done(makeAbortError('ffmpeg aborted')); return; }
      if (timedOut) {
        done(new Error(`ffmpeg timeout after ${opts.timeoutMs}ms: ${stderrTail.slice(-500)}`));
        return;
      }
      if (code === 0) done();
      else done(new Error(`ffmpeg exited with code ${code}: ${stderrTail.slice(-1500)}`));
    });
  });
}

// 与 PROBE_VIDEO_MEDIA_TIMEOUT_MS 同因：ffprobe 偶发在 spawn 后永久卡死
// （Windows 上观测到子进程 0 CPU、永不退出），没有超时会拖死整个调用方。
const PROBE_DURATION_FFPROBE_TIMEOUT_MS = 10_000;
// ffmpeg 兜底要完整解码（-f null -），长文件耗时长一些，给更宽的窗口。
const PROBE_DURATION_FFMPEG_TIMEOUT_MS = 60_000;

/** ffprobe 取媒体时长（秒）。若 ffprobe 不可用，自动回退用 ffmpeg 解析。 */
export function probeDurationSec(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ffprobePath = resolveFfprobePath();
    // If ffprobe binary can actually run, use it directly
    if (canRunBinary(ffprobePath)) {
      const child = spawn(
        ffprobePath,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
        { windowsHide: true }
      );
      let out = '';
      let err = '';
      let settled = false;
      const fallback = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probeWithFfmpeg(filePath).then(resolve, reject);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        // ffprobe wedged after spawn — kill it and fall back rather than
        // blocking the caller (final-edit prepare loop) forever.
        fallback();
      }, PROBE_DURATION_FFPROBE_TIMEOUT_MS);
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.on('error', () => {
        // ffprobe spawn itself failed — fall through to ffmpeg
        fallback();
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const dur = parseFloat(out.trim());
        if (code === 0 && Number.isFinite(dur)) {
          resolve(dur);
        } else {
          // ffprobe produced an error — likely a codec issue, fall back to ffmpeg
          probeWithFfmpeg(filePath).then(resolve, reject);
        }
      });
    } else {
      // ffprobe binary can't run at all — use ffmpeg
      probeWithFfmpeg(filePath).then(resolve, reject);
    }
  });
}

/** Use ffmpeg to extract duration by parsing stderr "Duration: HH:MM:SS.ms" line. */
function probeWithFfmpeg(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveFfmpegPath(),
      ['-i', filePath, '-f', 'null', '-'],
      { windowsHide: true }
    );
    let stderr = '';
    let settled = false;
    const done = (err?: Error, dur?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(dur as number);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(new Error(`ffmpeg duration probe timeout after ${PROBE_DURATION_FFMPEG_TIMEOUT_MS}ms: ${filePath}`));
    }, PROBE_DURATION_FFMPEG_TIMEOUT_MS);
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    child.on('error', (error) => done(error));
    child.on('close', () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      if (m) {
        const dur = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
        if (Number.isFinite(dur)) {
          done(undefined, dur);
          return;
        }
      }
      done(new Error(`ffprobe failed for ${filePath} (ffmpeg fallback also failed): ${stderr.slice(-500)}`));
    });
  });
}

export interface VideoMediaProbe {
  durationUs: number;
  /** Length of the picture stream, when supplied separately by the container. */
  videoDurationUs?: number;
  /** 显示宽（已按旋转元数据归一：±90/270° 时与 height 交换） */
  width: number;
  /** 显示高（同上） */
  height: number;
  /** 像素宽高比，随显示方向归一。未声明时由调用方按方形像素解释。 */
  sampleAspectRatio?: number;
  fps: number;
  /** Whether metadata contains at least one audio stream. */
  hasAudio?: boolean;
  videoCodec?: string;
  pixelFormat?: string;
  audioCodec?: string;
  audioSampleRate?: number;
  format?: string;
  errorMessage?: string;
}

function parseSampleAspectRatio(value: string | undefined, swap: boolean): number | undefined {
  const [width, height] = (value ?? '').split(':').map(Number);
  if (width > 0 && height > 0) return swap ? height / width : width / height;
  return undefined;
}

// Metadata-only read, not a transcode — much shorter than runFfmpeg's 30s
// (used elsewhere for actual frame extraction). probeVideoMedia is now
// awaited directly inside live HTTP handlers (final-edit context route +
// module-4 thumbnail route), so a hung ffprobe (e.g. reading a truncated
// file from an interrupted download) must not be able to block a request
// indefinitely.
const PROBE_VIDEO_MEDIA_TIMEOUT_MS = 10_000;
const VIDEO_MEDIA_PROBE_CACHE_MAX = 512;

// 按文件物理身份（绝对路径 + dev/ino/size/mtimeMs/ctimeMs + 可执行候选路径）缓存成功的媒体探测结果，
// 并合并同文件的并发无信号探测；挂在 globalThis 上跨 Next.js 路由 chunk 共享。
const videoMediaProbeCache = ffmpegCaches().videoMediaProbeCache;
const inFlightVideoMediaProbes = ffmpegCaches().inFlightVideoMediaProbes;

function videoMediaProbeCacheKey(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return JSON.stringify([
      path.resolve(filePath),
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      resolveFfprobeCandidatePath(),
      resolveFfmpegCandidatePath(),
    ]);
  } catch {
    return null;
  }
}

function isCacheableVideoMediaProbe(result: VideoMediaProbe): boolean {
  return result.durationUs > 0 && result.width > 0 && result.height > 0 && !result.errorMessage;
}

function readCachedVideoMediaProbe(cacheKey: string): VideoMediaProbe | null {
  const cached = videoMediaProbeCache.get(cacheKey);
  if (!cached) return null;
  // 命中时刷新 LRU 顺序
  videoMediaProbeCache.delete(cacheKey);
  videoMediaProbeCache.set(cacheKey, cached);
  return { ...cached };
}

function writeCachedVideoMediaProbe(cacheKey: string, result: VideoMediaProbe): void {
  if (!isCacheableVideoMediaProbe(result)) return;
  videoMediaProbeCache.delete(cacheKey);
  videoMediaProbeCache.set(cacheKey, { ...result });
  if (videoMediaProbeCache.size > VIDEO_MEDIA_PROBE_CACHE_MAX) {
    const oldest = videoMediaProbeCache.keys().next().value;
    if (oldest !== undefined) videoMediaProbeCache.delete(oldest);
  }
}

/**
 * ffprobe 一次性取时长 + 视频流宽高/帧率（JSON 输出）。只做元数据读取（毫秒级），
 * 不转码，供成片模块 4 视频列表/缩略图使用。ffprobe 不可用或读取失败时，异步
 * 回退到 ffmpeg 的输入元数据输出（不解码完整视频）；两者都失败才返回全零结果。
 * 失败仍不 reject，避免一条损坏视频打断整份 context 响应；errorMessage 保留 stderr
 * 尾部，供导入接口返回可观察的诊断。
 */
export function probeVideoMedia(filePath: string, options: { signal?: AbortSignal } = {}): Promise<VideoMediaProbe> {
  const signal = options.signal;
  const aborted = (): VideoMediaProbe => ({ durationUs: 0, width: 0, height: 0, fps: 0, errorMessage: 'media probe aborted' });
  if (signal?.aborted) return Promise.resolve(aborted());
  const cacheKey = videoMediaProbeCacheKey(filePath);
  if (cacheKey) {
    const cached = readCachedVideoMediaProbe(cacheKey);
    if (cached) return Promise.resolve(cached);
    if (!signal) {
      const existing = inFlightVideoMediaProbes.get(cacheKey);
      if (existing) return existing.then((result) => ({ ...result }));
    }
  }
  const probePromise = runProbeVideoMedia(filePath, signal).then((result) => {
    if (cacheKey) writeCachedVideoMediaProbe(cacheKey, result);
    return result;
  });
  if (cacheKey && !signal) {
    inFlightVideoMediaProbes.set(cacheKey, probePromise);
    void probePromise.finally(() => {
      if (inFlightVideoMediaProbes.get(cacheKey) === probePromise) {
        inFlightVideoMediaProbes.delete(cacheKey);
      }
    });
    return probePromise.then((result) => ({ ...result }));
  }
  return probePromise;
}

function runProbeVideoMedia(filePath: string, signal?: AbortSignal): Promise<VideoMediaProbe> {
  const aborted = (): VideoMediaProbe => ({ durationUs: 0, width: 0, height: 0, fps: 0, errorMessage: 'media probe aborted' });
  if (signal?.aborted) return Promise.resolve(aborted());
  return new Promise((resolve) => {
    try {
      const child = spawn(
        resolveFfprobeCandidatePath(),
        ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,sample_rate,width,height,sample_aspect_ratio,r_frame_rate,duration:stream_tags=rotate:stream_side_data=rotation:format=duration,format_name', '-of', 'json', filePath],
        { windowsHide: true }
      );
      let out = '';
      let stderrTail = '';
      let settled = false;
      let fallbackStarted = false;
      const onAbort = () => { child.kill('SIGKILL'); };
      const finish = (result: VideoMediaProbe) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const fallbackToFfmpeg = () => {
        if (settled || fallbackStarted) return;
        fallbackStarted = true;
        clearTimeout(timer);
        if (signal?.aborted) { finish(aborted()); return; }
        probeVideoMediaWithFfmpeg(filePath, stderrTail, signal).then(finish);
      };
      // Mirrors runFfmpeg's timeout guard above (kill + settle rather than
      // hang forever), but — per this function's documented "never reject"
      // contract — a timeout resolves the same all-zero fallback as any
      // other probe failure instead of rejecting.
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        stderrTail = `${stderrTail}\nffprobe timeout after ${PROBE_VIDEO_MEDIA_TIMEOUT_MS}ms`.slice(-4000);
        fallbackToFfmpeg();
      }, PROBE_VIDEO_MEDIA_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
      child.stderr.on('data', (b: Buffer) => { stderrTail = (stderrTail + b.toString()).slice(-4000); });
      child.on('error', (error) => {
        stderrTail = `${stderrTail}\n${error.message}`.slice(-4000);
        fallbackToFfmpeg();
      });
      child.on('close', (code) => {
        if (settled || fallbackStarted) return;
        if (signal?.aborted) { finish(aborted()); return; }
        if (code !== 0) { fallbackToFfmpeg(); return; }
        try {
          const parsed = JSON.parse(out) as { streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; sample_rate?: string; width?: number; height?: number; sample_aspect_ratio?: string; r_frame_rate?: string; duration?: string; tags?: { rotate?: string }; side_data_list?: Array<{ rotation?: number | string }> }>; format?: { duration?: string; format_name?: string } };
          const stream = parsed.streams?.find(({ codec_type }) => codec_type === 'video')
            ?? parsed.streams?.find(({ width, height }) => Number(width) > 0 && Number(height) > 0);
          const audioStream = parsed.streams?.find(({ codec_type }) => codec_type === 'audio');
          const durationSec = parseFloat(parsed.format?.duration ?? '');
          if (!stream || !Number.isFinite(durationSec) || !Number(stream.width) || !Number(stream.height)) { fallbackToFfmpeg(); return; }
          // §7.3 要求读取旋转信息：displaymatrix side data（如 -90）优先，legacy rotate tag 兜底。
          // 下游（分析/预览/缩略图）统一消费显示尺寸，±90/270° 时交换宽高。
          const rotation = normalizeRotationDegrees(stream.side_data_list?.find((item) => Number.isFinite(Number(item?.rotation)))?.rotation ?? stream.tags?.rotate);
          const swap = rotation % 180 === 90;
          finish({
            durationUs: Math.round(durationSec * 1_000_000),
            videoDurationUs: Number(stream.duration) > 0 ? Math.round(Number(stream.duration) * 1e6) : undefined,
            width: Number(swap ? stream.height : stream.width) || 0,
            height: Number(swap ? stream.width : stream.height) || 0,
            sampleAspectRatio: parseSampleAspectRatio(stream.sample_aspect_ratio, swap),
            fps: parseFrameRateFraction(stream.r_frame_rate),
            hasAudio: Boolean(audioStream),
            videoCodec: stream.codec_name || '',
            pixelFormat: stream.pix_fmt || '',
            audioCodec: audioStream?.codec_name || '',
            audioSampleRate: Number(audioStream?.sample_rate) || 0,
            format: parsed.format?.format_name || '',
          });
        } catch {
          fallbackToFfmpeg();
        }
      });
    } catch (error) {
      probeVideoMediaWithFfmpeg(filePath, error instanceof Error ? error.message : String(error), signal).then(resolve);
    }
  });
}

function probeVideoMediaWithFfmpeg(filePath: string, ffprobeError: string, signal?: AbortSignal): Promise<VideoMediaProbe> {
  if (signal?.aborted) return Promise.resolve({ durationUs: 0, width: 0, height: 0, fps: 0, errorMessage: 'media probe aborted' });
  return new Promise<VideoMediaProbe>((resolve) => {
    let stderrTail = '';
    let settled = false;
    const child = spawn(resolveFfmpegCandidatePath(), ['-hide_banner', '-i', filePath], { windowsHide: true });
    const onAbort = () => { child.kill('SIGKILL'); };
    const finish = (result: VideoMediaProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const failed = (message?: string) => finish({
      durationUs: 0,
      width: 0,
      height: 0,
      fps: 0,
      errorMessage: [ffprobeError, stderrTail, message].filter(Boolean).join('\n').slice(-1500),
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      failed(`ffmpeg metadata probe timeout after ${PROBE_VIDEO_MEDIA_TIMEOUT_MS}ms`);
    }, PROBE_VIDEO_MEDIA_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', () => {});
    child.stderr.on('data', (buffer: Buffer) => { stderrTail = (stderrTail + buffer.toString()).slice(-8000); });
    child.on('error', (error) => failed(error.message));
    child.on('close', () => {
      if (settled) return;
      if (signal?.aborted) { failed('media probe aborted'); return; }
      const durationMatch = stderrTail.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      const formatMatch = stderrTail.match(/Input #0,\s*(.+?),\s+from /);
      const videoLine = stderrTail.split(/\r?\n/).find((line) => /Stream .*Video:/.test(line)) || '';
      const audioLine = stderrTail.split(/\r?\n/).find((line) => /Stream .*Audio:/.test(line)) || '';
      const dimensionsMatch = videoLine.match(/Video:[^\n]*?(?:,|\s)(\d{2,6})x(\d{2,6})(?=[,\s\[]|$)/);
      if (!durationMatch || !dimensionsMatch) { failed('ffmpeg metadata output did not contain a readable video stream'); return; }
      const durationSec = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
      const fpsMatch = videoLine.match(/(?:,|\s)(\d+(?:\.\d+)?)\s*fps(?:,|\s)/);
      if (!Number.isFinite(durationSec) || durationSec <= 0) { failed('ffmpeg returned an invalid video duration'); return; }
      // ffmpeg -i 的旋转线索：`rotate : 90`（流元数据）或 `displaymatrix: rotation of -90.00 degrees`。
      const rotateTag = stderrTail.match(/rotate\s*:\s*(-?\d+)/) || stderrTail.match(/rotation of\s+(-?[\d.]+)\s+degrees/);
      const swap = normalizeRotationDegrees(rotateTag?.[1]) % 180 === 90;
      finish({
        durationUs: Math.round(durationSec * 1_000_000),
        width: Number(dimensionsMatch[swap ? 2 : 1]) || 0,
        height: Number(dimensionsMatch[swap ? 1 : 2]) || 0,
        sampleAspectRatio: parseSampleAspectRatio(videoLine.match(/\bSAR\s+(\d+:\d+)/)?.[1], swap),
        fps: fpsMatch ? Number(fpsMatch[1]) || 0 : 0,
        hasAudio: Boolean(audioLine),
        videoCodec: videoLine.match(/Video:\s*([^,\s]+)/)?.[1] || '',
        pixelFormat: videoLine.match(/Video:[^\n]*?,\s*([A-Za-z0-9_]+)(?:\([^)]*\))?,\s*\d{2,6}x\d{2,6}/)?.[1] || '',
        audioCodec: audioLine.match(/Audio:\s*([^,\s]+)/)?.[1] || '',
        audioSampleRate: Number(audioLine.match(/,\s*(\d+)\s*Hz/)?.[1]) || 0,
        format: formatMatch?.[1]?.trim() || '',
      });
    });
  }).catch((error: unknown) => ({
    // spawn can throw synchronously (e.g. a truncated Windows executable).
    // Always settle the caller's metadata request, including the fallback.
    durationUs: 0,
    width: 0,
    height: 0,
    fps: 0,
    errorMessage: [ffprobeError, error instanceof Error ? error.message : String(error)].filter(Boolean).join('\n').slice(-1500),
  }));
}

function parseFrameRateFraction(value: string | undefined): number {
  if (!value) return 0;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator)) return 0;
  if (!denominator || !Number.isFinite(denominator)) return numerator;
  return numerator / denominator;
}

/** 把 ffprobe/ffmpeg 各种来源的旋转角归一到 [0,360)；非法输入按 0 处理 */
function normalizeRotationDegrees(value: unknown): number {
  const degrees = Number(value);
  if (!Number.isFinite(degrees)) return 0;
  return ((Math.round(degrees) % 360) + 360) % 360;
}

const filterCache = ffmpegCaches().filterCache;

/** 探测滤镜可用性（sidechaincompress / tpad 等），结果缓存 */
export function supportsFilter(name: string): Promise<boolean> {
  const cached = filterCache.get(name);
  if (cached !== undefined) return Promise.resolve(cached);
  return new Promise((resolve) => {
    const child = spawn(resolveFfmpegPath(), ['-hide_banner', '-filters'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', () => resolve(false));
    child.on('close', () => {
      const ok = new RegExp(`\\s${name}\\s`).test(out);
      filterCache.set(name, ok);
      resolve(ok);
    });
  });
}
