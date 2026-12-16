import { setImmediate as yieldToIO } from 'node:timers/promises';
import { filmAccountRef, verifiedFilmAccount } from './one-click-film/film-account.ts';
import { videoJobUsageMeasurement } from './usage-video-measurement.ts';
import { getDb } from './db.ts';
import { runMediaQueueWorkers } from './media-queue-workers.ts';
import { runWithAcceptedTaskAccess } from './team-service/accepted-access.ts';
import { videoPollFailureCode, videoPollFailureMessage } from './video-poll-failure.ts';
import { isReassembledReworkJob, protectReassembledQueue, REASSEMBLED_SUBMIT_UNCERTAIN } from './reassembled-shot-guard.ts';
import { getVideoAdapter } from './video-providers/index.ts';
import { redactMediaUrlForLog } from './gateway-media-url.ts';
import { describeGatewayDownloadFailure, downloadVideoMediaForProvider } from './media-download-policy.ts';
import { resolveVideoProviderRuntimeConfig } from './video-auth.ts';
import { writeLog } from './logger.ts';
import path from 'path';
import fs from 'fs';
import { dataRoot } from './data-root.ts';
import { ensureBrowserPreview } from './video-browser-preview.ts';
import { resolveVideoJobDisplayNames } from './video-output-filenames.ts';
import { writeVideoOutputFile } from './video-output-storage.ts';
import { resolveVideoPollingTimeoutMs } from './video-polling-policy.ts';
import { validateVideoTailFrameAsset } from './video-tail-frame.ts';
import { videoMultiShotFromStorage } from './video-multi-shot.ts';
import type { SubmitReferenceVideoRequest, SubmitVideoRequest, SubmitVideoResult } from './video-providers/types.ts';
import {
  buildVideoJobUsageSnapshot,
  persistVideoJobUsageSnapshot,
  recordVideoJobUsage,
} from './usage-async-jobs.ts';
import { validateVideoReferenceRequest, videoReferenceCapability, type VideoReferenceKind } from './video-reference-contract.ts';
import { assertCompanyTailFrameTransport } from './company-gateway-tail-frame.ts';
import {
  deliverVideoReferenceMedia,
  precheckSeedanceReferenceMedia,
  precheckVideoReferenceDeliveryMedia,
  prepareMiniMaxH3ReferenceImage,
  prepareSeedanceSourceReference,
  VideoReferenceMediaError,
} from './video-providers/reference-media.ts';
import { SEEDANCE_25 } from './video-providers/seedance-contract.ts';
import { readVideoSourceReference } from './video-source-reference.ts';
import { encodeImageWithinByteBudget, prepareReferenceImageCopy } from './media-core/image-byte-budget.ts';
import { prepareThreeFourVideo } from './media-core/video-three-four.ts';
import { QINIU_KLING_4_PORTRAIT, supportsQiniuKling4Modes, validateQiniuKling4MiddleFrames } from './company-qiniu-kling-4.ts';
import { registerManagedFile } from './media-core/access-context.ts';
import {
  assertLegacyMediaProviderRecovery,
  cancelLegacyMediaNewStage,
  failLegacyMediaOperation,
  isLegacyMediaExecutionDeferred,
  isLegacyMediaPoolConfigurationError,
  isLegacyMediaProviderRecoveryBlocked,
  isLegacyMediaSubmissionUnknown,
  LegacyMediaNotCreatedError,
  LegacyMediaRemoteFailedError,
  isServerMediaExecution,
  legacyMediaExecutionRevision,
  recordLegacyMediaAdmission,
  captureLegacyMediaSubmitFailure,
  recoverLegacyMediaSubmission,
  settleLegacyMediaRemote,
  captureLegacyMediaFailure,
  recoverLegacyMediaDownload,
  submitLegacyMediaOperation,
} from './legacy-media-execution.ts';
import type { ExecutionReceipt } from './media-core/execution/context.ts';
import { parseUsageSnapshot } from './usage-snapshot.ts';
import { calculateUsageCostMicros } from './usage-pricing.ts';
import {
  classifySubmissionOutcome,
  classifyVideoSubmissionFailure,
  ProviderRequestError,
  submissionEmployeeCopy,
  videoInputRejectionCode,
  type SubmissionEvidence,
} from './media-core/submission-evidence.ts';
import {
  assertUnifiedKlingSubmissionStillCurrent,
  handleUnifiedKlingCapacityDeferral,
  handleUnifiedKlingExplicitFailure,
  prepareUnifiedKlingExecution,
  synchronizeUnifiedKlingExecution,
  UnifiedKlingCanceledError,
  UnifiedKlingRecoveryPendingError,
  UnifiedKlingStaleSubmissionError,
  UnifiedKlingWaitingError,
  type PreparedUnifiedKlingExecution,
} from './media-core/unified-media/video-execution.ts';
import {
  recordUnifiedChannelFailure,
  releaseUnifiedChannelRecoveryProbe,
  recordUnifiedChannelSuccess,
  unifiedChannelFailureReasonFromEvidence,
} from './media-core/unified-media/health.ts';
import { applyUnifiedKlingJobCancel } from './media-core/unified-media/cancel-intent.ts';
import { applyLegacyVideoQueueCancelIntents } from './legacy-media-cancel.ts';

export interface VideoQueueOptions {
  /** Limit a local rework run to its immutable job. */
  jobId?: string;
  projectId: string;
  concurrency: number;
  timeoutMs: number;
}

export interface VideoSubmissionFailureDisposition {
  retry: false;
  message: string;
  evidence?: SubmissionEvidence;
  attemptId?: string;
  operationId?: string;
  channelKey?: string | null;
}

export function videoSubmissionFailureDisposition(
  error: unknown,
): VideoSubmissionFailureDisposition | null {
  if (error instanceof LegacyMediaNotCreatedError) {
    const failure = error.evidence.error;
    if (failure && (failure.httpStatus === 400 || failure.category === 'client_rejected')) {
      return {
        retry: false,
        message: error.message,
        evidence: error.evidence,
        attemptId: error.attemptId,
        operationId: error.operationId,
        channelKey: error.channelKey,
      };
    }
    return null;
  }
  if (error instanceof ProviderRequestError
    && (error.httpStatus === 400 || error.category === 'client_rejected')) {
    const evidence = classifyVideoSubmissionFailure({
      taskId: 'video-submission',
      businessAttemptNo: 1,
      adapterId: 'video-adapter',
      stage: 'submit',
      source: 'adapter',
      error,
    });
    return { retry: false, message: evidence.employee.detail, evidence };
  }
  return null;
}

// Number of video jobs to run concurrently per project. Override with the
// VIDEO_CONCURRENCY env var; clamped to 1–10.
const raw = process.env.VIDEO_CONCURRENCY;
const envConcurrency = (raw !== undefined && raw !== '') ? Number(raw) : NaN;
export const DEFAULT_VIDEO_CONCURRENCY = Math.max(1, Math.min(10, Number.isFinite(envConcurrency) ? envConcurrency : 10));

// 轮询窗口:供应商任务积压时单次轮询可等待多久,超时后任务转 needs_check。
// 默认 15 分钟(旧值 5 分钟在任务积压时频繁掉出自动化管线);用
// VIDEO_TIMEOUT_MS 覆盖,钳制在 1 分钟到 24 小时之间。
const rawTimeout = process.env.VIDEO_TIMEOUT_MS;
const envTimeout = (rawTimeout !== undefined && rawTimeout !== '') ? Number(rawTimeout) : NaN;
export const DEFAULT_VIDEO_TIMEOUT_MS = Number.isFinite(envTimeout) && envTimeout > 0
  ? Math.max(60_000, Math.min(24 * 3_600_000, Math.floor(envTimeout)))
  : 15 * 60_000;

// 视频任务的运行时重试上限。video_jobs.maxAttempts 默认 1(存量库旧行也是 1),
// 这里在失败分支做兜底,与图片队列 `job.maxAttempts || maxAttempts || 2` 同款写法;
// 新建库的建表默认值同步改为 2(见 lib/db.ts),让两处口径一致。
export const DEFAULT_VIDEO_MAX_ATTEMPTS = 2;

type VideoFrameMime = 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * 按实际发给供应商的文件路径推 mime——image_assets.mimeType 记录的是预处理
 * 副本的格式，与原图可能不同（如 PNG 原图 → JPEG 副本），给错 mime 会让
 * 按文件组 data URL 的适配器（jimeng）产出坏请求。
 */
function videoFrameMimeFromPath(imagePath: string, fallback: string | null | undefined): VideoFrameMime {
  const ext = path.extname(imagePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return fallback === 'image/png' || fallback === 'image/jpeg' || fallback === 'image/webp'
    ? fallback
    : 'image/png';
}

// 每供应商并发闸门:同时处于 running 的本地任务数上限,按供应商类型配置、
// 按 providerId(具体供应商行)跨项目统计——队列按项目隔离,但远端并发是
// 供应商维度的,多项目并行时闸门依然生效。未列出的供应商类型不限速。
// 当前无内置限速:原 kling=2 是针对可灵官方直连账号的保守默认值,未经实测;
// 经公司网关(openai-video)的调用本就不命中此闸门。需要限速时在此按类型加回。
const VIDEO_PROVIDER_CONCURRENCY_LIMITS: Readonly<Record<string, number>> = {};

export function providerConcurrencyLimit(providerType: string): number | null {
  return VIDEO_PROVIDER_CONCURRENCY_LIMITS[providerType] ?? null;
}

// ── 提交限流退避 ──
// 网关限流(429)或过载(5xx)时,提交失败的任务打回 pending 会被 worker 立刻
// 重新领走、反复撞墙。这里按 providerId 记一段冷却期,冷却内 claim 视同被
// 闸门挡住(gated),让重试自然错开。内存状态即可:进程重启只是提前结束冷却,
// 任务不丢(pending 持久化在库里)。
const RATE_LIMIT_SUBMIT_PATTERN = /submit error (429|5\d\d)\b/i;
/** 逐级退避的冷却时长;测试可直接 splice 缩短。 */
export const RATE_LIMIT_COOLDOWN_MS = [30_000, 60_000, 120_000];
/** 同一任务的限流重排上限(不消耗 maxAttempts),超过则标失败。 */
export const RATE_LIMIT_MAX_REQUEUES = 5;

const providerCooldownUntil = new Map<string, number>();
const providerCooldownStreak = new Map<string, number>();
const jobRateLimitRequeues = new Map<string, number>();

export function isRateLimitedSubmitError(message: string): boolean {
  return RATE_LIMIT_SUBMIT_PATTERN.test(message);
}

function noteRateLimitCooldown(providerId: string): void {
  const streak = (providerCooldownStreak.get(providerId) ?? 0) + 1;
  providerCooldownStreak.set(providerId, streak);
  const delay = RATE_LIMIT_COOLDOWN_MS[Math.min(streak - 1, RATE_LIMIT_COOLDOWN_MS.length - 1)] ?? 120_000;
  providerCooldownUntil.set(providerId, Date.now() + delay);
}

/** 测试钩子:清空限流冷却/重排状态。 */
export function _resetRateLimitStateForTest(): void {
  providerCooldownUntil.clear();
  providerCooldownStreak.clear();
  jobRateLimitRequeues.clear();
}

interface VideoJobRecord {
  filmGenerationStage?: 'direct' | 'draft' | 'final-from-draft' | null;
  filmDraftSourceJobId?: string | null;
  filmCredentialRef?: string | null;
  filmAccountProviderId?: string | null;
  id: string;
  projectId: string;
  shotSetId: string | null;
  shotId: string | null;
  sourceImageId: string;
  tailImageId: string | null;
  providerId: string;
  model: string;
  prompt: string;
  durationSec: number;
  generationMode: string;
  aspectRatio: string | null;
  resolution: string | null;
  status: string;
  attempt: number;
  maxAttempts: number;
  multiShot: number | null;
  usageSnapshotJson?: string | null;
  executionRevision?: number;
  providerTaskId?: string | null;
  providerStatus?: string | null;
  remoteVideoUrl?: string | null;
  unifiedModel?: string | null;
  unifiedRuleVersion?: string | null;
  unifiedTaskId?: string | null;
  unifiedRequestJson?: string | null;
  cancelRequestedAt?: string | null;
}

type QueueStatus = 'idle' | 'running' | 'paused';

interface RunningVideoQueueEntry {
  abort: AbortController;
  status: QueueStatus;
  done: Promise<void>;
  finish: () => void;
}

const runningQueues = new Map<string, RunningVideoQueueEntry>();

export function getVideoQueueStatus(projectId: string): QueueStatus {
  return runningQueues.get(projectId)?.status ?? 'idle';
}

export function pauseVideoQueue(projectId: string) {
  const entry = runningQueues.get(projectId);
  if (entry) entry.status = 'paused';
}

export function resumeVideoQueue(projectId: string, options: VideoQueueOptions) {
  const entry = runningQueues.get(projectId);
  if (entry) {
    entry.status = 'running';
  } else {
    runVideoQueue(options).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[VideoQueue] Fatal error for project ${projectId}: ${msg}`);
      writeLog({ jobId: '', projectId, level: 'error', message: `Video queue fatal error: ${msg}` });
    });
  }
}

export function cancelVideoQueue(projectId: string) {
  const entry = runningQueues.get(projectId);
  const db = getDb();
  const activeJobs = db.prepare(`SELECT id, unifiedModel, status, providerTaskId FROM video_jobs
    WHERE projectId = ? AND status IN ('pending', 'running', 'deferred', 'needs_check')`)
    .all(projectId) as Array<{
      id: string; unifiedModel: string | null; status: string; providerTaskId: string | null;
    }>;
  for (const job of activeJobs.filter((candidate) => candidate.unifiedModel)) {
    applyUnifiedKlingJobCancel(db, job.id);
  }
  if (isServerMediaExecution()) {
    applyLegacyVideoQueueCancelIntents(db, projectId);
    if (entry) entry.status = 'running';
    db.prepare(`UPDATE video_jobs SET status = 'needs_check'
      WHERE projectId = ? AND cancelRequestedAt IS NOT NULL
        AND status IN ('pending', 'deferred')
        AND (providerTaskId IS NOT NULL OR (providerStatus = 'download_failed' AND remoteVideoUrl IS NOT NULL))`)
      .run(projectId);
    db.prepare(`UPDATE execution_operations SET status = 'failed', waitReason = 'stage_canceled',
      waitDetail = NULL, updatedAt = ? WHERE module = 'video' AND status IN ('pending', 'deferred')
      AND taskId IN (SELECT id FROM video_jobs WHERE projectId = ? AND status = 'canceled')`)
      .run(new Date().toISOString(), projectId);
    if (!entry && activeJobs.length > 0) {
      void runVideoQueue({ projectId, concurrency: DEFAULT_VIDEO_CONCURRENCY, timeoutMs: DEFAULT_VIDEO_TIMEOUT_MS })
        .catch((error) => writeLog({
          jobId: '', projectId, level: 'error',
          message: `视频取消收尾失败: ${error instanceof Error ? error.message : String(error)}`,
        }));
    }
  } else {
    if (entry) entry.abort.abort();
    runningQueues.delete(projectId);
    db.prepare(
      `UPDATE video_jobs SET status = 'canceled', errorMessage = 'Canceled by user'
       WHERE projectId = ? AND status IN ('pending', 'running')`
    ).run(projectId);
  }
}

export async function runVideoQueue(options: VideoQueueOptions): Promise<void> {
  const { projectId, concurrency, timeoutMs } = options;

  const existingStatus = getVideoQueueStatus(projectId);
  if (existingStatus !== 'idle') {
    throw new Error(`Video queue is already ${existingStatus} for project ${projectId}`);
  }

  const abort = new AbortController();
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  runningQueues.set(projectId, { abort, status: 'running', done, finish });

  const db = getDb();

  // Recover stuck running jobs from a previous crash.
  protectReassembledQueue(db, projectId, 'generate_video', options.jobId);
  if (isServerMediaExecution()) {
    const interrupted = db.prepare(`
      SELECT id, providerTaskId, executionRevision FROM video_jobs
      WHERE projectId = ? AND status = 'running' AND (? IS NULL OR id = ?)
    `).all(projectId, options.jobId || null, options.jobId || null) as Array<{
      id: string; providerTaskId: string | null; executionRevision: number;
    }>;
    for (const row of interrupted) {
      const recovered = recoverLegacyMediaSubmission({
        module: 'video', taskId: row.id,
        inputRevision: legacyMediaExecutionRevision(row.executionRevision),
        providerTaskId: row.providerTaskId,
      });
      if (recovered.status === 'pending') {
        db.prepare("UPDATE video_jobs SET status = 'pending', errorMessage = NULL WHERE id = ? AND status = 'running'").run(row.id);
      } else {
        db.prepare(`UPDATE video_jobs SET status = 'needs_check', providerStatus = ?,
          providerTaskId = COALESCE(?, providerTaskId), remoteVideoUrl = COALESCE(?, remoteVideoUrl),
          errorMessage = '中断前的提交结果需要核查，未自动重发'
          WHERE id = ? AND status = 'running'`).run(
          recovered.resultRef ? 'download_failed' : 'unknown',
          recovered.remoteId ?? null,
          recovered.resultRef ?? null,
          row.id,
        );
      }
    }
  } else {
    db.prepare(
      `UPDATE video_jobs SET status = 'pending', errorMessage = 'Recovered from interrupted run'
       WHERE projectId = ? AND status = 'running' AND (? IS NULL OR id = ?)`
    ).run(projectId, options.jobId || null, options.jobId || null);
  }

  try {
    async function worker() {
      while (!abort.signal.aborted) {
        const entry = runningQueues.get(projectId);
        if (entry?.status === 'paused') {
          await sleep(500);
          continue;
        }

        const claimed = claimNextVideoJob(projectId, options.jobId);
        if (claimed.job) {
          await runVideoJob(claimed.job, { timeoutMs, abort: abort.signal });
          // 同步失败只会排入微任务，下一次领取前让 HTTP、停机和定时器有机会运行。
          if (isServerMediaExecution()) await yieldToIO();
          continue;
        }
        // 没有新任务时,自动续跑已掉出轮询窗口的 needs_check 任务(它们持有
        // 远端 task_id,只是轮询超时,不能丢出自动化管线)。
        const needsCheck = claimNeedsCheckVideoJob(projectId, options.jobId);
        if (needsCheck) {
          await runVideoJob(needsCheck, { timeoutMs, abort: abort.signal });
          if (isServerMediaExecution()) await sleep(1000);
          continue;
        }
        const deferred = claimDeferredVideoJob(projectId, options.jobId);
        if (deferred) {
          await runVideoJob(deferred, { timeoutMs, abort: abort.signal });
          await sleep(100);
          continue;
        }
        if (claimed.gated) {
          // 被每供应商闸门挡住:等待其他 running 任务释放名额,不能据此认为没活了,
          // 否则 pending 任务会留在库里没人跑。
          await sleep(1000);
          continue;
        }

        const runningCount = db
          .prepare(`SELECT COUNT(*) as count FROM video_jobs WHERE projectId = ? AND status IN ('running', 'deferred') AND (? IS NULL OR id = ?)`)
          .get(projectId, options.jobId || null, options.jobId || null) as { count: number };
        if (runningCount.count === 0) break;
        await sleep(500);
        continue;
      }
    }

    await runMediaQueueWorkers({
      db, module: 'video', projectId, jobId: options.jobId, concurrency,
      signal: abort.signal, worker,
    });
  } finally {
    finish();
    if (runningQueues.get(projectId)?.abort === abort) runningQueues.delete(projectId);
  }
}

export async function drainVideoQueues(): Promise<number> {
  const entries = [...runningQueues.values()];
  for (const entry of entries) entry.abort.abort();
  await Promise.all(entries.map((entry) => entry.done));
  return entries.length;
}

interface VideoJobReferenceAsset {
  id: string;
  filename?: string;
  kind: VideoReferenceKind;
  path: string;
  mimeType: string;
  byteSize: number;
  durationSec: number | null;
  imageBuffer?: Buffer<ArrayBuffer>;
}

function readVideoJobReferenceAssets(db: ReturnType<typeof getDb>, job: Pick<VideoJobRecord, 'id' | 'projectId'>): VideoJobReferenceAsset[] {
  return db.prepare(`
    SELECT asset.id, asset.filename, asset.kind, asset.path, asset.mimeType, asset.byteSize, asset.durationSec
    FROM video_job_references link
    JOIN video_reference_assets asset ON asset.id = link.assetId
    WHERE link.jobId = ? AND asset.projectId = ?
    ORDER BY link.orderIndex ASC
  `).all(job.id, job.projectId) as VideoJobReferenceAsset[];
}

async function prepareReferenceSubmitRequest(
  db: ReturnType<typeof getDb>,
  job: VideoJobRecord,
  providerType: string,
  baseUrl: string,
  signal: AbortSignal,
): Promise<SubmitReferenceVideoRequest> {
  if (!job.aspectRatio || !job.resolution) throw new Error('全能参考任务缺少冻结的输出比例或清晰度');
  const capability = videoReferenceCapability(providerType, job.model);
  if (!capability.supported) throw new Error(`模型 ${job.model} 不支持全能参考`);
  const assets = readVideoJobReferenceAssets(db, job);
  const usesSourceReference = assets.length === 0;
  const isMiniMaxH3 = job.model === 'minimax-h3';
  const prepareThreeFour = supportsQiniuKling4Modes(providerType, job.model) && job.aspectRatio === '3:4';
  const source = usesSourceReference ? await readVideoSourceReference(db, job.sourceImageId, job.projectId) : null;
  if (source) assets.push(source);
  if (new Set(assets.map((asset) => asset.id)).size !== assets.length) throw new Error('全能参考素材不能重复');

  for (const asset of assets) {
    if (job.model === SEEDANCE_25 && asset.kind === 'image' && capability.image.mimeTypes.includes(asset.mimeType)) {
      const buffer = await prepareSeedanceSourceReference(asset.path, asset.byteSize, signal);
      if (buffer) {
        asset.imageBuffer = buffer;
        asset.mimeType = 'image/jpeg';
        asset.byteSize = buffer.length;
      }
    }
    if (source && !isMiniMaxH3 && !prepareThreeFour && asset.byteSize > capability.image.maxBytes) {
      asset.imageBuffer = await encodeImageWithinByteBudget(
        asset.imageBuffer ?? await fs.promises.readFile(asset.path, { signal }), asset.mimeType, source.longestEdge, capability.image.maxBytes, signal,
      );
      asset.byteSize = asset.imageBuffer.length;
    }
    if (prepareThreeFour && asset.kind === 'image' && capability.image.mimeTypes.includes(asset.mimeType)) {
      const copy = await prepareReferenceImageCopy(await fs.promises.readFile(asset.path, { signal }), asset.mimeType,
        capability.image.mimeTypes, capability.image.maxBytes, '3:4', signal);
      if (copy) {
        asset.imageBuffer = copy.bytes;
        asset.mimeType = copy.mimeType;
        asset.byteSize = copy.bytes.length;
      }
    }
    if (isMiniMaxH3 && asset.kind === 'image' && capability.image.mimeTypes.includes(asset.mimeType)) {
      const buffer = await prepareMiniMaxH3ReferenceImage(asset.path, asset.mimeType, asset.byteSize, capability.image.maxBytes, signal);
      if (buffer) {
        asset.imageBuffer = buffer;
        asset.byteSize = buffer.length;
      }
    }
    const media = {
      kind: asset.kind,
      absolutePath: asset.path,
      mimeType: asset.mimeType,
      byteSize: asset.byteSize,
      durationSec: asset.durationSec,
      imageBuffer: asset.imageBuffer,
    };
    const rule = capability[asset.kind];
    const problems = precheckVideoReferenceDeliveryMedia(media, {
      mimeTypes: rule.mimeTypes,
      maxBytes: rule.maxBytes,
      maxDurationSec: rule.maxDurationSec ?? null,
    });
    problems.push(...await precheckSeedanceReferenceMedia(media, job.model));
    if (problems.length > 0) throw new Error(`参考素材 ${asset.filename || asset.id}：${problems.join('；')}`);
    asset.durationSec = media.durationSec;
  }
  const problems = validateVideoReferenceRequest({
    providerType,
    model: job.model,
    references: assets,
    durationSec: job.durationSec,
    aspectRatio: job.aspectRatio,
    resolution: job.resolution,
  });
  if (problems.length > 0) throw new Error(problems.join('；'));

  // 公司参考统一走现有回环 LiteLLM + COS 门禁；门禁先于任何上传与生成 POST。
  if (providerType === 'openai-video') await assertCompanyTailFrameTransport(baseUrl);
  const references = [];
  for (const asset of assets) {
    const url = await deliverVideoReferenceMedia({
      kind: asset.kind,
      absolutePath: asset.path,
      mimeType: asset.mimeType,
      byteSize: asset.byteSize,
      durationSec: asset.durationSec,
      requireCos: providerType === 'openai-video',
      isFrameImage: false,
      imageBuffer: asset.imageBuffer,
      imageCompression: usesSourceReference || isMiniMaxH3 || prepareThreeFour ? false : undefined,
      imageFallback: 'data-url',
    }, signal);
    references.push({
      kind: asset.kind,
      url,
      mimeType: asset.mimeType,
      durationSec: asset.durationSec,
    });
  }
  return {
    model: job.model,
    prompt: job.prompt,
    references,
    durationSec: job.durationSec,
    aspectRatio: job.aspectRatio,
    resolution: job.resolution,
    ...(job.model === SEEDANCE_25 ? { omniReferenceTaskType: 'reference' as const } : {}),
  };
}

async function runVideoJob(
  job: VideoJobRecord,
  options: { timeoutMs: number; abort: AbortSignal }
): Promise<void> {
  try {
    await runWithAcceptedTaskAccess(getDb(), 'video', job.id, () => runAuthorizedVideoJob(job, options));
  } finally {
    if (job.unifiedModel) {
      try {
        synchronizeUnifiedKlingExecution(getDb(), job.id);
      } catch (error) {
        console.error(`[VideoQueue] 统一可灵任务状态同步失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

export async function resumeVideoJobPolling(jobId: string, timeoutMs = DEFAULT_VIDEO_TIMEOUT_MS): Promise<void> {
  const db = getDb();
  const job = db.prepare('SELECT * FROM video_jobs WHERE id = ?').get(jobId) as VideoJobRecord | undefined;
  const downloadOnly = job?.providerStatus === 'download_failed' && Boolean(job.remoteVideoUrl);
  if (!job?.providerTaskId && !downloadOnly) throw new Error('No provider task ID or accepted result URL to resume');
  const claimed = db.prepare(`
    UPDATE video_jobs SET status = 'running', errorMessage = NULL, finishedAt = NULL
    WHERE id = ? AND (
      status IN ('needs_check', 'pending')
      OR (providerStatus = 'download_failed' AND remoteVideoUrl IS NOT NULL)
      OR (status = 'canceled' AND COALESCE(providerStatus, '') NOT IN ('succeeded', 'failed', 'not_created'))
    )
  `).run(jobId);
  if (claimed.changes !== 1) throw new Error('Only accepted jobs waiting for polling or download can be resumed');
  await runVideoJob({ ...job, status: 'running' }, { timeoutMs, abort: new AbortController().signal });
}

async function runAuthorizedVideoJob(
  job: VideoJobRecord,
  options: { timeoutMs: number; abort: AbortSignal }
): Promise<void> {
  const db = getDb();
  const { timeoutMs, abort } = options;

  if (abort.aborted) return;

  let unifiedExecution: PreparedUnifiedKlingExecution | null = null;
  if (job.unifiedModel) {
    try {
      unifiedExecution = prepareUnifiedKlingExecution(db, job.id);
      job.providerId = unifiedExecution.channel.provider.id;
      job.model = unifiedExecution.channel.definition.model;
      job.executionRevision = unifiedExecution.channel.executionRevision;
      job.unifiedTaskId = unifiedExecution.taskId;
    } catch (error) {
      if (error instanceof UnifiedKlingWaitingError) {
        db.prepare(`UPDATE video_jobs SET status = 'deferred', errorMessage = ?
          WHERE id = ? AND status IN ('pending', 'running', 'retrying', 'deferred')`)
          .run('等待可用资源（通道名额已满，释放后自动继续）', job.id);
        return;
      }
      if (error instanceof UnifiedKlingRecoveryPendingError) return;
      if (error instanceof UnifiedKlingCanceledError) {
        db.prepare(`UPDATE video_jobs SET status = 'canceled', errorMessage = 'Canceled by user',
          finishedAt = COALESCE(finishedAt, datetime('now'))
          WHERE id = ? AND status IN ('pending', 'running', 'deferred')`).run(job.id);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
        WHERE id = ? AND status IN ('pending', 'running', 'deferred')`).run(message, job.id);
      writeLog({ jobId: job.id, projectId: job.projectId, level: 'error', message, attempt: job.attempt });
      return;
    }
  }

  const initialAttempt = job.attempt;
  let attempt = initialAttempt;
  // 存量库旧行 maxAttempts 默认是 1(建表默认值也长期是 1),实际等于“无自动
  // 重试”;这里把 <= 1 的值统一视为未配置,兜底到运行时上限 2,让旧库也能
  // 自动重试一次。显式配置 > 1 的值(如 3)保持原样。
  const rework = isReassembledReworkJob(db, job.id, 'generate_video');
  const effectiveMaxAttempts = rework || job.unifiedModel
    ? 1
    : job.maxAttempts > 1 ? job.maxAttempts : DEFAULT_VIDEO_MAX_ATTEMPTS;
  const logInfo = (msg: string) =>
    writeLog({ jobId: job.id, projectId: job.projectId, level: 'info', message: msg, attempt });
  const logError = (msg: string) =>
    writeLog({ jobId: job.id, projectId: job.projectId, level: 'error', message: msg, attempt });
  const logWarn = (msg: string) =>
    writeLog({ jobId: job.id, projectId: job.projectId, level: 'warn', message: msg, attempt });

  let cleanupRequestAbort: (() => void) | undefined;
  try {
    // Load provider
    const provider = db
      .prepare(`SELECT * FROM video_providers WHERE id = ?`)
      .get(job.providerId) as {
      id: string;
      name: string;
      type: string;
      baseUrlEnv: string;
      apiKeyEnv: string;
      modelEnv: string;
      defaultModel: string;
      baseUrl: string;
      apiKey: string;
      accessKey: string;
      secretKey: string;
      defaultDurationSec: number;
    } | undefined;

    if (!provider) throw new Error('Video provider not found');

    const runtime = resolveVideoProviderRuntimeConfig(provider);
    const credentialIdentity = provider.type === 'kling'
      ? `${runtime.accessKey}\0${runtime.secretKey}`
      : runtime.apiKey;
    const providerSnapshot = {
      providerId: provider.id,
      providerName: provider.name,
      type: provider.type,
      model: job.model,
      baseUrl: runtime.baseUrl,
      ...(unifiedExecution ? { unifiedModel: job.unifiedModel } : {}),
    };
    assertLegacyMediaProviderRecovery({
      module: 'video', taskId: job.id,
      inputRevision: legacyMediaExecutionRevision(job.executionRevision),
      providerSnapshot, credentialIdentity,
    });
    let apiKey = runtime.apiKey;
    if (!runtime.enabled) {
      throw new Error('Video provider is disabled. Enable it in Settings before running jobs.');
    }
    if (!runtime.configured) {
      throw new Error(`Video provider not configured. Set ${runtime.missing.join(', ')}`);
    }

    // Kling uses access_key + secret_key to generate a short-lived JWT.
    if (provider.type === 'kling') {
      const { getKlingToken } = await import('./video-providers/kling.ts');
      apiKey = getKlingToken(runtime.accessKey, runtime.secretKey);
    }

    const adapter = getVideoAdapter(provider.type);
    if (!adapter) throw new Error(`Unknown video provider type: ${provider.type}`);

    const reqAbort = new AbortController();
    const onAbort = () => reqAbort.abort();
    abort.addEventListener('abort', onAbort, { once: true });
    cleanupRequestAbort = () => abort.removeEventListener('abort', onAbort);

    // Step 1: Submit — 只在还没有远端 task_id 时执行。已持有 task_id 的
    // 任务(needs_check 自动续跑、崩溃后恢复为 pending 的旧任务)直接进入
    // 轮询;重新 submit 会在供应商侧产生第二条付费任务,违反防重复扣费纪律。
    const existingTaskId = (db.prepare(`
      SELECT providerTaskId FROM video_jobs WHERE id = ?
    `).get(job.id) as { providerTaskId: string | null } | undefined)?.providerTaskId ?? null;
    let usageSnapshot: string | null = job.usageSnapshotJson ?? null;


    async function executeVideoSubmission(
      send: () => Promise<SubmitVideoResult>,
      prepare?: () => Promise<void>,
    ): Promise<SubmitVideoResult> {
      function submit() {
        logInfo(`开始提交视频（第 ${attempt}/${effectiveMaxAttempts} 次，模型 ${job.model}，时长 ${job.durationSec} 秒）`);
        return send();
      }
      if (!isServerMediaExecution()) {
        await prepare?.();
        return submit();
      }
      usageSnapshot = unifiedExecution
        ? buildVideoJobUsageSnapshot(db, {
          jobId: job.id,
          projectId: job.projectId,
          requestModel: job.model,
          provider: {
            id: provider!.id, name: provider!.name, type: provider!.type,
            model: provider!.defaultModel, baseUrl: runtime.baseUrl,
          },
          refType: 'channel_attempt',
          refId: `${job.id}:${unifiedExecution.channel.channelKey}:r${job.executionRevision}`,
        })
        : persistVideoJobUsageSnapshot(db, {
          jobId: job.id,
          projectId: job.projectId,
          requestModel: job.model,
          provider: {
            id: provider!.id, name: provider!.name, type: provider!.type,
            model: provider!.defaultModel, baseUrl: runtime.baseUrl,
          },
          refType: 'video-job',
          refId: job.id,
        });
      if (db.prepare('SELECT cancelRequestedAt FROM video_jobs WHERE id = ?').pluck().get(job.id)) {
        await cancelLegacyMediaNewStage({
          module: 'video', taskId: job.id,
          inputRevision: legacyMediaExecutionRevision(job.executionRevision),
        });
        throw new UnifiedKlingCanceledError();
      }
      const parsed = parseUsageSnapshot(usageSnapshot);
      const measurement = parsed.ok ? videoJobUsageMeasurement(parsed.parsed.snapshot, job.durationSec) : null;
      const reserveMinor = parsed.ok && measurement
        ? Math.ceil(calculateUsageCostMicros(parsed.parsed.snapshot.priceComponents, measurement.quantity) / 10_000)
        : null;
      const submitted = await submitLegacyMediaOperation<SubmitVideoResult>({
        module: 'video',
        taskId: job.id,
        projectId: job.projectId,
        inputRevision: legacyMediaExecutionRevision(job.executionRevision),
        inputSnapshot: {
          sourceImageId: job.sourceImageId,
          tailImageId: job.tailImageId,
          generationMode: job.generationMode,
          model: job.model,
          prompt: job.prompt,
          durationSec: job.durationSec,
          multiShot: job.multiShot,
          aspectRatio: job.aspectRatio,
          resolution: job.resolution,
          ...(job.filmGenerationStage ? {
            filmGenerationStage: job.filmGenerationStage,
            filmDraftSourceJobId: job.filmDraftSourceJobId,
          } : {}),
        },
        requestSnapshot: {
          providerType: provider!.type, generationMode: job.generationMode,
          model: job.model, durationSec: job.durationSec,
        },
        providerSnapshot,
        baseUrl: runtime.baseUrl,
        apiKey,
        credentialIdentity,
        mediaTaskId: unifiedExecution?.taskId ?? null,
        channelKey: unifiedExecution?.channel.channelKey ?? null,
        quote: reserveMinor === null
          ? { kind: 'unpriced' }
          : { kind: 'priced', reserve: { currency: 'CNY', minor: reserveMinor }, pricingSnapshot: usageSnapshot },
        signal: reqAbort.signal,
        beforeSend: async () => {
          await prepare?.();
          if (unifiedExecution) {
            assertUnifiedKlingSubmissionStillCurrent(db, {
              jobId: job.id,
              mediaTaskId: unifiedExecution.taskId,
              channelKey: unifiedExecution.channel.channelKey,
              executionRevision: unifiedExecution.channel.executionRevision,
            });
          } else if (db.prepare('SELECT cancelRequestedAt FROM video_jobs WHERE id = ?').pluck().get(job.id)) {
            throw new UnifiedKlingCanceledError();
          }
        },
        onAdmitted() {
          attempt = recordLegacyMediaAdmission('video', job);
        },
        send: async () => {
          const value = await submit();
          const receipt: ExecutionReceipt = value.immediateVideoUrl
            ? { terminalState: 'succeeded', resultRef: value.immediateVideoUrl }
            : { remoteId: value.providerTaskId };
          return { value, receipt };
        },
      });
      if (submitted.resumed || submitted.value === undefined) {
        throw new Error(`已受理视频任务 ${submitted.remoteId ?? ''} 需要续查，不能重新提交。`);
      }
      if (unifiedExecution && usageSnapshot) {
        db.prepare(`UPDATE video_jobs SET usageSnapshotJson = ?
          WHERE id = ? AND (usageSnapshotJson IS NULL OR TRIM(usageSnapshotJson) = '')`)
          .run(usageSnapshot, job.id);
      }
      return submitted.value;
    }

    async function settleVideoExecution(
      outcome: 'succeeded' | 'failed',
      resultRef?: string,
      errorCode?: string,
    ): Promise<void> {
      const parsed = parseUsageSnapshot(usageSnapshot);
      const measurement = parsed.ok ? videoJobUsageMeasurement(parsed.parsed.snapshot, job.durationSec) : null;
      const actualCost = outcome === 'succeeded' && parsed.ok && measurement
        ? {
            currency: 'CNY' as const,
            minor: Math.ceil(calculateUsageCostMicros(parsed.parsed.snapshot.priceComponents, measurement.quantity) / 10_000),
          }
        : null;
      await settleLegacyMediaRemote({
        module: 'video',
        taskId: job.id,
        inputRevision: legacyMediaExecutionRevision(job.executionRevision),
        outcome,
        actualCost,
        resultRef,
        errorCode,
        errorStage: outcome === 'failed' ? 'remote_poll' : undefined,
      });
    }

    async function downloadVideoResult(videoUrl: string): Promise<boolean> {
      async function markDownloadFailed(detail: string, code: string): Promise<false> {
        await captureLegacyMediaFailure({ module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision), stage: 'download', errorCode: code });
        db.prepare(
          `UPDATE video_jobs SET status = 'failed', errorMessage = ?, providerStatus = 'download_failed', remoteVideoUrl = ?, finishedAt = datetime('now')
           WHERE id = ? AND status = 'running'`
        ).run(detail, videoUrl, job.id);
        return false;
      }
      logInfo(`Video generation succeeded, downloading: ${redactMediaUrlForLog(videoUrl, apiKey)}`);
      const downloadResult = await downloadVideoMediaForProvider({
        providerType: provider!.type,
        url: videoUrl,
        baseUrl: runtime.baseUrl,
        apiKey,
      });
      if (!downloadResult.ok) {
        const failure = describeGatewayDownloadFailure('video', videoUrl, downloadResult, apiKey);
        logError(`${failure.errorMessage} URL: ${failure.logUrl}`);
        return markDownloadFailed(submissionEmployeeCopy('terminal_succeeded', 'download_failed').detail, 'result_download_failed');
      }

      let outputBytes: Buffer = downloadResult.buffer;
      let aspectRejection: string | null = null;
      if (supportsQiniuKling4Modes(provider!.type, job.model) && job.aspectRatio === '3:4') {
        const refs = job.generationMode === 'reference-to-video' ? readVideoJobReferenceAssets(db, job) : [];
        const hasImage = refs.length === 0 || refs.some(ref => ref.kind === 'image');
        try {
          const target = job.resolution === QINIU_KLING_4_PORTRAIT.resolution ? QINIU_KLING_4_PORTRAIT : undefined;
          const output = await prepareThreeFourVideo(outputBytes, job.id, reqAbort.signal, hasImage ? 'rounding-only' : 'center-crop', target);
          outputBytes = output.bytes;
          if (output.mismatch) {
            aspectRejection = `画幅不符：可灵返回 ${output.mismatch.width}×${output.mismatch.height}，项目要求 3:4。原片已保留。`;
          }
        } catch {
          reqAbort.signal.throwIfAborted();
          return markDownloadFailed('成片画幅处理失败，可重试下载。', 'output_aspect_ratio_failed');
        }
      }

      try {
      const videosDir = path.join(dataRoot(), 'storage', 'videos');
      if (!fs.existsSync(videosDir)) fs.mkdirSync(videosDir, { recursive: true });
      const displayName = resolveVideoJobDisplayNames(db, [job.id]).get(job.id) || '未命名视频.mp4';
      const { filename: videoFilename, videoPath } = writeVideoOutputFile(videosDir, displayName, outputBytes);
      const originalFileId = registerManagedFile({
        absolutePath: videoPath,
        mimeType: 'video/mp4',
        references: [{ resourceType: 'video_job', resourceId: job.id, role: 'output' }],
      });
      const previewPath = await ensureBrowserPreview(videoPath, { waitForCompletion: true });
      if (originalFileId && previewPath !== videoPath) {
        registerManagedFile({
          absolutePath: previewPath,
          mimeType: 'video/mp4',
          derivedFromFileId: originalFileId,
        });
      }

      const finishedAt = new Date().toISOString();
      // 晚到结果的状态口径沿用各自既有契约：统一模型保留 canceled（结果存任务记录），
      // 老通道沿用 succeeded（结果可用即算成功）。两者都会让执行记录收敛到终态，
      // 不再停在 accepted；差别只在业务行如何描述这次取消。
      const lateCanceled = Boolean(
        job.unifiedModel
        && db.prepare('SELECT cancelRequestedAt FROM video_jobs WHERE id = ?').pluck().get(job.id),
      );
      const completeResult = db.prepare(
        `UPDATE video_jobs SET
          status = ?, providerStatus = 'succeeded', remoteVideoUrl = ?,
          localVideoPath = ?, filename = ?, finishedAt = ?,
          rejectReason = CASE WHEN rejectedAt IS NULL THEN COALESCE(?, rejectReason) ELSE rejectReason END,
          rejectedAt = COALESCE(rejectedAt, ?),
          usageSnapshotJson = COALESCE(?, usageSnapshotJson), errorMessage = ?
         WHERE id = ? AND (status = 'running' OR (status = 'canceled' AND cancelRequestedAt IS NOT NULL))`
      ).run(
        lateCanceled ? 'canceled' : 'succeeded',
        videoUrl, videoPath, videoFilename, finishedAt,
        aspectRejection, aspectRejection ? finishedAt : null,
        unifiedExecution ? usageSnapshot : null,
        lateCanceled
          ? '已停止后续生成；晚到的视频已保存到任务记录，可预览或手动使用。'
          : null,
        job.id,
      );
      if (completeResult.changes === 1) {
        const usageResult = recordVideoJobUsage(db, {
          jobId: job.id,
          projectId: job.projectId,
          durationSec: job.durationSec,
          snapshot: usageSnapshot,
          finishedAt,
        });
        if (!usageResult.ok) {
          logWarn(`实时 usage 记账失败，将由 reconciler 补记 (${usageResult.reason ?? 'unknown'})`);
        }
        if (unifiedExecution) {
          recordUnifiedChannelSuccess(db, {
            unifiedModel: job.unifiedModel!,
            channelKey: unifiedExecution.channel.channelKey,
            providerId: unifiedExecution.channel.provider.id,
          });
        }
      }
      logInfo(`Video job completed, saved as ${videoFilename}`);
      if (completeResult.changes === 1) {
        await recoverLegacyMediaDownload({ module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision) });
      }
      return completeResult.changes === 1;
      } catch (error) {
        await captureLegacyMediaFailure({
          module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision),
          stage: 'storage', errorCode: 'output_storage_failed',
        });
        throw error;
      }
    }

    let taskId: string;
    if (!existingTaskId && job.providerStatus === 'download_failed' && job.remoteVideoUrl) {
      // Admin reconciliation can return a result URL without a reusable remote
      // task id. This is a download-only close, never a new generation.
      await downloadVideoResult(job.remoteVideoUrl);
      return;
    }
    if (existingTaskId) {
      taskId = existingTaskId;
      if (job.remoteVideoUrl && job.providerStatus === 'download_failed') {
        await downloadVideoResult(job.remoteVideoUrl);
        return;
      }
      logInfo(`Resuming polling for existing task_id=${taskId}`);
    } else {
      const sourceImage = db
        .prepare(`SELECT * FROM image_assets WHERE id = ?`)
        .get(job.sourceImageId) as {
        path: string;
        originalPath: string | null;
        processedPath: string | null;
        mimeType: string;
      } | undefined;
      if (!sourceImage) throw new Error('Source image not found');
      // 首帧优先用未压缩原图；已受理续查和补下载不读取该资产。
      const imagePath = sourceImage.originalPath || sourceImage.processedPath || sourceImage.path;
      const mimeType = videoFrameMimeFromPath(imagePath, sourceImage.mimeType);

      const persistUsage = () => {
        if (unifiedExecution) return;
        usageSnapshot = persistVideoJobUsageSnapshot(db, {
          jobId: job.id,
          projectId: job.projectId,
          requestModel: job.model,
          provider: {
            id: provider.id,
            name: provider.name,
            type: provider.type,
            model: provider.defaultModel,
            baseUrl: runtime.baseUrl,
          },
          refType: 'video-job',
          refId: job.id,
        });
      };
      let submitResult: SubmitVideoResult;
      const account = job.filmGenerationStage ? filmAccountRef(provider, job.model) : null;
      if (job.filmCredentialRef && (job.filmCredentialRef !== account || job.filmAccountProviderId !== provider.id)) {
        throw new Error('原片绑定的生成通道或账号已变更');
      }
      if (job.filmGenerationStage === 'draft' && !account) throw new Error('无法核验当前样片通道的上游账号');
      if (job.filmGenerationStage === 'final-from-draft') {
        const source = db.prepare(`
          SELECT id, providerTaskId, startedAt FROM video_jobs WHERE id = ? AND projectId = ?
          AND providerId = ? AND model = ? AND filmGenerationStage = 'draft' AND status = 'succeeded'
        `).get(job.filmDraftSourceJobId, job.projectId, job.providerId, job.model) as {
          id: string;
          providerTaskId: string | null; startedAt: string | null;
        } | undefined;
        if (!source?.providerTaskId || !adapter.submitFinal) throw new Error('原样片或绑定的生成通道不可用');
        const bound = verifiedFilmAccount(db, source.id);
        if (!bound || bound.ref !== account || bound.providerId !== provider.id) {
          throw new Error('原样片账号无法核验或已变更，请重新生成样片');
        }
        if (!source.startedAt || Date.now() - new Date(source.startedAt).getTime() >= 7 * 86_400_000) {
          throw new Error('原样片已过期，请重新生成');
        }
        persistUsage();
        submitResult = await executeVideoSubmission(() => adapter.submitFinal!(
          { model: job.model, draftTaskId: source.providerTaskId! }, apiKey, runtime.baseUrl, reqAbort.signal,
        ));
      } else if (job.generationMode === 'reference-to-video') {
        const submitReference = adapter.submitReference?.bind(adapter);
        if (!submitReference) throw new Error(`供应商 ${provider.type} 不支持全能参考`);
        persistUsage();
        let referenceRequest: SubmitReferenceVideoRequest;
        submitResult = await executeVideoSubmission(
          () => submitReference({
            ...referenceRequest,
            ...(job.filmGenerationStage === 'draft' ? { draft: true, resolution: '480p' } : {}),
          }, apiKey, runtime.baseUrl, reqAbort.signal),
          async () => {
            // 入池后、生成 POST 之前校验与交付素材。准备失败可明确结算为未提交。
            try {
              referenceRequest = await prepareReferenceSubmitRequest(db, job, provider.type, runtime.baseUrl, reqAbort.signal);
            } catch (error) {
              throw new VideoReferenceMediaError(error instanceof Error ? error.message : String(error), 'reference_preparation_failed');
            }
          },
        );
      } else {
        const tailValidation = validateVideoTailFrameAsset({
          db,
          tailImageId: job.tailImageId,
          projectId: job.projectId,
          providerType: provider.type,
          model: job.model,
        });
        if (!tailValidation.ok) throw new Error(tailValidation.error);
        const tailImage = tailValidation.asset;
        // 尾帧同首帧：优先未压缩原图，保住末帧收束的画质。
        const tailPath = tailImage
          ? (tailImage.originalPath || tailImage.processedPath || tailImage.path)
          : undefined;
        const tailMimeType = tailPath ? videoFrameMimeFromPath(tailPath, tailImage?.mimeType) : undefined;
        let middleFrames: SubmitVideoRequest['middleFrames'];
        if (job.generationMode === 'frames-to-video') {
          if (!supportsQiniuKling4Modes(provider.type, job.model)) throw new Error('所选模型不支持多关键帧');
          const assets = readVideoJobReferenceAssets(db, job);
          const issue = validateQiniuKling4MiddleFrames(assets);
          if (issue) throw new Error(issue);
          middleFrames = assets.filter((asset): asset is VideoJobReferenceAsset & { kind: 'image' } => asset.kind === 'image');
        }
        const submitRequest: SubmitVideoRequest = {
          model: job.model,
          prompt: job.prompt,
          sourceImagePath: imagePath,
          sourceMimeType: mimeType,
          tailImagePath: tailPath,
          tailMimeType,
          ...(middleFrames ? { middleFrames } : {}),
          durationSec: job.durationSec,
          ...(job.aspectRatio ? { aspectRatio: job.aspectRatio } : {}),
          ...(job.resolution ? { resolution: job.resolution } : {}),
          ...(job.filmGenerationStage === 'draft' ? { draft: true, resolution: '480p' } : {}),
        };
        const multiShot = videoMultiShotFromStorage(job.multiShot);
        if (multiShot !== undefined) submitRequest.multiShot = multiShot;
        persistUsage();
        submitResult = await executeVideoSubmission(
          () => adapter.submit(submitRequest, apiKey, runtime.baseUrl, reqAbort.signal),
        );
      }

      if (!submitResult.providerTaskId) {
        throw new Error('Video provider did not return a task_id');
      }

      taskId = submitResult.providerTaskId;
      db.transaction(() => {
        db.prepare(`UPDATE video_jobs SET providerTaskId=?, providerStatus='submitted', providerRawResponse=?,
          startedAt=datetime('now') WHERE id=?`).run(taskId, safeJson(submitResult.rawResponse), job.id);
        if (account) db.prepare('UPDATE video_jobs SET filmCredentialRef=?, filmAccountProviderId=? WHERE id=?')
          .run(account, provider.id, job.id);
      }).immediate();
      // 提交成功:解除该供应商的限流退避计数与任务的重排计数
      providerCooldownStreak.delete(job.providerId);
      jobRateLimitRequeues.delete(job.id);
      logInfo(`Video task submitted, task_id=${taskId}`);
    }

    // Step 2: Poll with graduated intervals
    let polled = false;
    let lastPollStatus: string | undefined;
    const pollStartedAt = Date.now();
    const maxPollMs = resolveVideoPollingTimeoutMs({
      requestedTimeoutMs: timeoutMs || DEFAULT_VIDEO_TIMEOUT_MS,
      adapter,
      request: { model: job.model, durationSec: job.durationSec },
    });
    logInfo(`Video polling window=${Math.round(maxPollMs / 1000)}s`);

    while (Date.now() - pollStartedAt < maxPollMs) {
      if (reqAbort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!isVideoJobStillRunning(db, job.id)) {
        logWarn('Video job stopped because it is no longer running');
        return;
      }

      await sleep(5000); // poll every 5 seconds
      if (!isVideoJobStillRunning(db, job.id)) {
        logWarn('Video job stopped because it is no longer running');
        return;
      }

      let pollResult;
      try {
        pollResult = await adapter.poll(taskId, apiKey, runtime.baseUrl, reqAbort.signal);
      } catch (error) {
        if (reqAbort.signal.aborted) throw error;
        await captureLegacyMediaFailure({
          module: 'video', taskId: job.id,
          inputRevision: legacyMediaExecutionRevision(job.executionRevision),
          stage: 'remote_poll', errorCode: 'provider_poll_failed',
        });
        const message = submissionEmployeeCopy('unknown', 'remote_query_failed').detail;
        logWarn(message);
        db.prepare(`UPDATE video_jobs SET status = 'needs_check', errorMessage = ?,
          providerStatus = 'needs_check', finishedAt = datetime('now')
          WHERE id = ? AND status = 'running'`).run(message, job.id);
        return;
      }

      lastPollStatus = pollResult.status;
      const elapsedSec = Math.round((Date.now() - pollStartedAt) / 1000);
      db.prepare(
        `UPDATE video_jobs SET providerStatus = ?, providerRawResponse = ?, lastPolledAt = datetime('now'), pollCount = pollCount + 1
         WHERE id = ?`
      ).run(pollResult.status, safeJson(pollResult.rawResponse), job.id);
      logInfo(`Video poll status=${pollResult.status} (${elapsedSec}s elapsed)`);

      if (pollResult.status === 'succeeded' && pollResult.videoUrl) {
        await settleVideoExecution('succeeded', pollResult.videoUrl);
        if (!await downloadVideoResult(pollResult.videoUrl)) return;







        polled = true;
        break;
      }

      if (pollResult.status === 'failed') {
        // 供应商明确失败:终态,不补抓、不自动重试(避免无意义的重复提交)。
        const failureMessage = pollResult.errorMessage || '';
        const rejectionCode = unifiedExecution ? videoInputRejectionCode(failureMessage) : null;
        const failureCode = rejectionCode ?? videoPollFailureCode(failureMessage);
        const safeFailureMessage = videoPollFailureMessage(failureCode);
        await settleVideoExecution('failed', undefined, failureCode);
        logError(safeFailureMessage);
        if (unifiedExecution) {
          const operation = db.prepare(`SELECT id, currentAttemptId
            FROM execution_operations WHERE mediaTaskId = ? AND channelKey = ?`)
            .get(unifiedExecution.taskId, unifiedExecution.channel.channelKey) as
            | { id: string; currentAttemptId: string | null }
            | undefined;
          const failedAttempt = operation?.currentAttemptId
            ? db.prepare('SELECT id, businessAttemptNo, remoteId FROM execution_attempts WHERE id = ?')
              .get(operation.currentAttemptId) as {
                id: string;
                businessAttemptNo: number;
                remoteId: string | null;
              } | undefined
            : undefined;
          const evidence = classifySubmissionOutcome({
            entry: 'video',
            taskId: job.id,
            businessAttemptNo: failedAttempt?.businessAttemptNo ?? Math.max(1, attempt),
            adapterId: provider.type,
            stage: 'poll',
            source: 'provider',
            outcome: 'terminal_failed',
            remoteId: failedAttempt?.remoteId ?? job.providerTaskId ?? taskId,
            errorCode: failureCode,
          });
          try {
            const decision = handleUnifiedKlingExplicitFailure(db, job.id, {
              evidence,
              attemptId: failedAttempt?.id,
              operationId: operation?.id,
              channelKey: unifiedExecution.channel.channelKey,
            });
            if (decision.outcome === 'next_channel') {
              logWarn(`可灵 3.0 ${decision.previousChannelKey} 通道明确失败，转入 ${decision.nextChannelKey}。`);
            }
          } catch (handlerError) {
            db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
              WHERE id = ? AND status IN ('running', 'failed', 'needs_check')`).run(
              handlerError instanceof Error ? handlerError.message : String(handlerError),
              job.id,
            );
          }
          return;
        }
        // 已记录取消意图的任务：远端失败只做收尾，不把「已取消」改写成「失败」，
        // 否则用户点过的取消会在结果里消失，执行记录与业务行再次对不上。
        db.prepare(
          `UPDATE video_jobs SET
             status = CASE WHEN cancelRequestedAt IS NULL THEN 'failed' ELSE 'canceled' END,
             errorMessage = CASE WHEN cancelRequestedAt IS NULL THEN ?
               ELSE '已停止后续生成；供应商最终返回失败，本次生成未产出成片。' END,
             providerStatus = 'failed', finishedAt = datetime('now')
           WHERE id = ? AND status = 'running'`
        ).run(safeFailureMessage, job.id);
        return;
      }
    }

    if (!polled) {
      if (lastPollStatus === 'unknown') {
        await captureLegacyMediaFailure({
          module: 'video', taskId: job.id,
          inputRevision: legacyMediaExecutionRevision(job.executionRevision),
          stage: 'remote_poll', errorCode: 'provider_poll_failed',
        });
      }
      // Polling timeout with task_id → needs_check
      logWarn(`Video polling timeout (task_id=${taskId}) → needs_check`);
      db.prepare(
        `UPDATE video_jobs SET status = 'needs_check', errorMessage = ?, providerStatus = 'needs_check', finishedAt = datetime('now')
         WHERE id = ? AND status = 'running'`
      ).run(`Polling timeout (${Math.round((Date.now() - pollStartedAt) / 1000)}s). task_id=${taskId} may still be running.`, job.id);
    }
  } catch (err: unknown) {
    // 只有队列级 abort(用户取消)才是取消;适配器内部超时(如 kling 的 120s
    // 提交/30s 轮询)产生的是 AbortError,但远端任务可能仍在跑,绝不能误判为
    // canceled——按下面的失败分支处理。
    if (abort.aborted) {
      if (isServerMediaExecution()) {
        const current = db.prepare('SELECT providerTaskId, executionRevision, cancelRequestedAt FROM video_jobs WHERE id = ?')
          .get(job.id) as {
            providerTaskId: string | null; executionRevision: number; cancelRequestedAt: string | null;
          } | undefined;
        const recovered = recoverLegacyMediaSubmission({
          module: 'video', taskId: job.id,
          inputRevision: legacyMediaExecutionRevision(current?.executionRevision),
          providerTaskId: current?.providerTaskId,
        });
        if (recovered.status === 'needs_check') {
          db.prepare(`UPDATE video_jobs SET status = 'needs_check', providerStatus = ?,
            providerTaskId = COALESCE(?, providerTaskId), remoteVideoUrl = COALESCE(?, remoteVideoUrl),
            errorMessage = ?
            WHERE id = ? AND status = 'running'`).run(
            recovered.resultRef ? 'download_failed' : 'unknown',
            recovered.remoteId ?? null,
            recovered.resultRef ?? null,
            current?.cancelRequestedAt
              ? '已停止后续生成；已提交任务仍在收尾，晚到结果会保留在任务记录。'
              : '已受理任务保留，等待续查或补下载',
            job.id,
          );
        } else {
          await cancelLegacyMediaNewStage({
            module: 'video', taskId: job.id,
            inputRevision: legacyMediaExecutionRevision(current?.executionRevision),
          });
          db.prepare(`UPDATE video_jobs SET status = 'canceled', errorMessage = 'Canceled by user',
            cancelRequestedAt = COALESCE(cancelRequestedAt, ?), finishedAt = COALESCE(finishedAt, datetime('now'))
            WHERE id = ? AND status = 'running'`).run(new Date().toISOString(), job.id);
        }
      } else {
        db.prepare(`UPDATE video_jobs SET status = 'canceled', errorMessage = 'Canceled by user',
          cancelRequestedAt = COALESCE(cancelRequestedAt, ?), finishedAt = COALESCE(finishedAt, datetime('now'))
          WHERE id = ? AND status = 'running'`).run(new Date().toISOString(), job.id);
      }
      return;
    }

    const errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    if (!isLegacyMediaExecutionDeferred(err)) logError(`Video job failed: ${errorMessage}`);

    if (unifiedExecution
      && (err instanceof LegacyMediaNotCreatedError || err instanceof LegacyMediaRemoteFailedError)) {
      try {
        const decision = handleUnifiedKlingExplicitFailure(db, job.id, {
          evidence: err.evidence,
          attemptId: err.attemptId,
          operationId: err.operationId,
          channelKey: err.channelKey,
        });
        if (decision.outcome === 'next_channel') {
          logWarn(`可灵 3.0 ${decision.previousChannelKey} 通道明确失败，转入 ${decision.nextChannelKey}。`);
        } else if (decision.outcome === 'input_rejected') {
          logError(err.evidence.employee.detail);
        } else if (decision.outcome === 'exhausted') {
          logError('可灵 3.0 没有剩余备用通道，任务已最终失败。');
        }
      } catch (handlerError) {
        db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
          WHERE id = ? AND status IN ('running', 'failed', 'needs_check')`).run(
          handlerError instanceof Error ? handlerError.message : String(handlerError),
          job.id,
        );
      }
      return;
    }

    if (err instanceof UnifiedKlingCanceledError) {
      if (unifiedExecution) {
        releaseUnifiedChannelRecoveryProbe(db, {
          unifiedModel: job.unifiedModel!,
          channelKey: unifiedExecution.channel.channelKey,
          providerId: unifiedExecution.channel.provider.id,
        });
      }
      // 同时写取消意图：只把 status 改成 canceled 而留空意图，会让执行记录停在
      // accepted、续跑与补抓条件都不再命中，任务中心永远显示「供应商已受理」。
      db.prepare(`UPDATE video_jobs SET status = 'canceled', errorMessage = 'Canceled by user',
        cancelRequestedAt = COALESCE(cancelRequestedAt, ?),
        finishedAt = COALESCE(finishedAt, datetime('now'))
        WHERE id = ? AND status IN ('pending', 'running', 'retrying', 'deferred')`)
        .run(new Date().toISOString(), job.id);
      return;
    }

    if (err instanceof UnifiedKlingStaleSubmissionError) {
      if (unifiedExecution) {
        releaseUnifiedChannelRecoveryProbe(db, {
          unifiedModel: job.unifiedModel!,
          channelKey: unifiedExecution.channel.channelKey,
          providerId: unifiedExecution.channel.provider.id,
        });
      }
      db.prepare(`UPDATE video_jobs SET status = 'needs_check', providerStatus = 'unknown',
        errorMessage = '统一可灵任务已切换通道或被取消，本轮未发送请求，请核查。',
        finishedAt = datetime('now') WHERE id = ? AND status = 'running'`).run(job.id);
      return;
    }

    if (isServerMediaExecution() && isLegacyMediaExecutionDeferred(err)) {
      if (unifiedExecution) {
        releaseUnifiedChannelRecoveryProbe(db, {
          unifiedModel: job.unifiedModel!,
          channelKey: unifiedExecution.channel.channelKey,
          providerId: unifiedExecution.channel.provider.id,
        });
        const decision = handleUnifiedKlingCapacityDeferral(db, job.id, err.reasons);
        if (decision.outcome === 'overflowed') {
          logWarn(`七牛可灵名额已满，立即转入 ${decision.nextChannelKey}。`);
        } else if (decision.outcome === 'not_capacity' || decision.outcome === 'ignored') {
          const waitMessage = decision.reason === 'monthly_budget'
            ? '本月费用额度不足，尚未提交。'
            : decision.reason === 'cost_unknown'
              ? '上一笔费用仍待核查，暂不能开始新的付费生成。'
              : decision.reason === 'personal_concurrency' || decision.reason === 'fair_share'
                ? '等待个人云端生成名额，尚未提交。'
                : decision.reason === 'pricing_required'
                  ? '缺少可信价格，等待管理员补齐后再提交。'
                  : errorMessage;
          db.prepare(`UPDATE video_jobs SET status = 'deferred', errorMessage = ?
            WHERE id = ? AND status IN ('running', 'pending', 'retrying', 'deferred')`)
            .run(waitMessage, job.id);
        }
        return;
      }
      db.prepare(`UPDATE video_jobs SET status = 'deferred', errorMessage = ? WHERE id = ? AND status = 'running'`)
        .run(errorMessage, job.id);
      return;
    }

    if (err instanceof VideoReferenceMediaError && err.code === 'reference_preparation_failed') {
      db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
        WHERE id = ? AND status = 'running'`).run(errorMessage, job.id);
      logWarn(`参考素材准备未完成，任务未提交：${errorMessage}`);
      return;
    }

    if (isServerMediaExecution() && isLegacyMediaPoolConfigurationError(err)) {
      db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
        WHERE id = ? AND status = 'running'`).run(errorMessage, job.id);
      logError('视频供应商池缺失或映射未核验，已在提交前拒绝');
      return;
    }

    const deterministicFailure = videoSubmissionFailureDisposition(err);
    if (deterministicFailure) {
      if (deterministicFailure.attemptId) {
        await captureLegacyMediaSubmitFailure({
          attemptId: deterministicFailure.attemptId,
          errorCode: deterministicFailure.evidence?.error?.code ?? 'provider_rejected',
        });
      }
      failLegacyMediaOperation({
        module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision),
      });
      db.prepare(`UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
        WHERE id = ? AND status = 'running'`).run(deterministicFailure.message, job.id);
      logError(`视频提交被供应商明确拒绝，已停止自动重试：${deterministicFailure.message}`);
      return;
    }

    if (isServerMediaExecution() && (isLegacyMediaSubmissionUnknown(err) || isLegacyMediaProviderRecoveryBlocked(err))) {
      if (unifiedExecution && isLegacyMediaSubmissionUnknown(err) && err.evidence) {
        const reasonCode = unifiedChannelFailureReasonFromEvidence(err.evidence);
        if (reasonCode) {
          recordUnifiedChannelFailure(db, {
            unifiedModel: job.unifiedModel!,
            channelKey: unifiedExecution.channel.channelKey,
            providerId: unifiedExecution.channel.provider.id,
            reasonCode,
          });
        } else {
          releaseUnifiedChannelRecoveryProbe(db, {
            unifiedModel: job.unifiedModel!,
            channelKey: unifiedExecution.channel.channelKey,
            providerId: unifiedExecution.channel.provider.id,
          });
        }
      }
      db.prepare(`UPDATE video_jobs SET status = 'needs_check', providerStatus = 'unknown', errorMessage = ?, finishedAt = datetime('now')
        WHERE id = ? AND status = 'running'`).run(`${errorMessage}。提交结果未知，已禁止自动重发。`, job.id);
      return;
    }

    // 网关限流/过载(提交阶段 429/5xx):不消耗 maxAttempts,按供应商记冷却
    // 退避(30s/60s/120s 逐级),冷却内 claim 视同 gated;同一任务重排超过
    // RATE_LIMIT_MAX_REQUEUES 次才标失败。
    if (!rework && !job.unifiedModel && isRateLimitedSubmitError(errorMessage)) {
      noteRateLimitCooldown(job.providerId);
      const requeues = (jobRateLimitRequeues.get(job.id) ?? 0) + 1;
      jobRateLimitRequeues.set(job.id, requeues);
      if (requeues > RATE_LIMIT_MAX_REQUEUES) {
        db.prepare(
          `UPDATE video_jobs SET status = 'failed', finishedAt = datetime('now'), errorMessage = ?
           WHERE id = ? AND status = 'running'`
        ).run(`网关持续限流，退避重试 ${RATE_LIMIT_MAX_REQUEUES} 次后仍失败：${errorMessage}`, job.id);
      } else {
        db.prepare(
          `UPDATE video_jobs SET status = 'pending', errorMessage = ?
           WHERE id = ? AND status = 'running'`
        ).run(`网关限流，退避后自动重试（第 ${requeues}/${RATE_LIMIT_MAX_REQUEUES} 次）：${errorMessage}`, job.id);
      }
      return;
    }

    // 防重复扣费纪律:已经拿到供应商 task_id 的失败不允许重新 submit(重交
    // 会在远端产生第二条付费任务),一律转 needs_check,由队列自动续跑或用户
    // 手动补抓;只有提交前/未拿到 task_id 的失败才走自动重试。
    const submitted = db.prepare(`
      SELECT providerTaskId FROM video_jobs WHERE id = ?
    `).get(job.id) as { providerTaskId: string | null } | undefined;
    if (submitted?.providerTaskId) {
      db.prepare(
        `UPDATE video_jobs SET status = 'needs_check', errorMessage = ?, providerStatus = 'needs_check', finishedAt = datetime('now')
         WHERE id = ? AND status = 'running'`
      ).run(submissionEmployeeCopy('unknown', 'remote_query_failed').detail, job.id);
      return;
    }

    // 团队版仅在准入后计次。未准入的异常不能靠 maxAttempts 退出，专用等待分支已在上方处理。
    const failedBeforeAdmission = isServerMediaExecution() && attempt === initialAttempt;
    if (failedBeforeAdmission || job.unifiedModel || attempt >= effectiveMaxAttempts) {
      failLegacyMediaOperation({
        module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision),
      });
      // 已记录取消意图的任务按取消收尾，不把用户点过的「停止」改写成「失败」。
      db.prepare(
        `UPDATE video_jobs SET
           status = CASE WHEN cancelRequestedAt IS NULL THEN 'failed' ELSE 'canceled' END,
           errorMessage = CASE WHEN cancelRequestedAt IS NULL THEN ? ELSE ? END,
           finishedAt = datetime('now')
         WHERE id = ? AND status = 'running'`
      ).run(
        rework && !job.unifiedModel ? `${errorMessage}。${REASSEMBLED_SUBMIT_UNCERTAIN}` : errorMessage,
        '已停止后续生成；未发起新的付费提交。',
        job.id,
      );
    } else {
      db.prepare(
        `UPDATE video_jobs SET status = 'pending', errorMessage = ?
         WHERE id = ? AND status = 'running'`
      ).run(errorMessage, job.id);
    }
  } finally {
    cleanupRequestAbort?.();
  }
}

interface ClaimedVideoJob extends VideoJobRecord {
  attempt: number;
}

function claimDeferredVideoJob(projectId: string, jobId?: string): ClaimedVideoJob | null {
  const db = getDb();
  const hasUnifiedTaskTable = Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_media_tasks'
  `).get());
  const job = db.prepare(`
    SELECT video_jobs.* FROM video_jobs
    LEFT JOIN execution_operations AS deferred_operation
      ON deferred_operation.module = 'video' AND deferred_operation.taskId = video_jobs.id
      AND deferred_operation.operationKey = 'video/' || video_jobs.id || '/submit/r' || COALESCE(video_jobs.executionRevision, 0)
    ${hasUnifiedTaskTable
      ? `LEFT JOIN execution_media_tasks AS unified_task
          ON unified_task.module = 'video' AND unified_task.taskId = video_jobs.id`
      : ''}
    WHERE video_jobs.projectId = ? AND video_jobs.status = 'deferred' AND (? IS NULL OR video_jobs.id = ?)
      AND (deferred_operation.updatedAt IS NULL OR julianday(deferred_operation.updatedAt) <= julianday('now', '-1 second'))
      ${hasUnifiedTaskTable
        ? `AND (
            unified_task.nextEligibleAt IS NULL
            OR unified_task.status <> 'waiting'
            OR julianday(unified_task.nextEligibleAt) <= julianday('now')
          )`
        : ''}
    ORDER BY COALESCE(deferred_operation.updatedAt, video_jobs.createdAt), video_jobs.createdAt, video_jobs.rowid LIMIT 1
  `).get(projectId, jobId || null, jobId || null) as VideoJobRecord | undefined;
  if (!job) return null;
  const claimed = db.prepare(`UPDATE video_jobs SET status = 'running', errorMessage = NULL
    WHERE id = ? AND status = 'deferred'`).run(job.id);
  return claimed.changes === 1 ? { ...job, status: 'running' } : null;
}

export interface ClaimVideoJobResult {
  job: ClaimedVideoJob | null;
  /** 队列里还有 pending 任务,但被每供应商闸门挡住(不能据此认为没活了) */
  gated: boolean;
}

/**
 * 原子领取下一条 pending 视频任务。领取顺序与 UI 的 createdAt 一致,
 * 避免“后面的任务先跑”的混乱观感;批内任务共享同一 createdAt,按 rowid
 * 决胜(与列表 API 的排序口径一致,批内保持提交顺序)。若该任务所属供应
 * 商已达并发上限,不领取并标记 gated(跨项目统计 running,闸门在多项目
 * 并行时依然生效)。
 */
export function claimNextVideoJob(projectId: string, jobId?: string): ClaimVideoJobResult {
  const db = getDb();
  protectReassembledQueue(db, projectId, 'generate_video', jobId, false);
  const job = db.prepare(`
    SELECT * FROM video_jobs
    WHERE projectId = ? AND status = 'pending' AND (? IS NULL OR id = ?)
      ${isServerMediaExecution() ? "AND (video_jobs.unifiedModel IS NOT NULL OR NOT EXISTS (SELECT 1 FROM final_edit_film_reworks r WHERE r.jobId = video_jobs.id AND r.kind = 'generate_video'))" : ''}
    ORDER BY createdAt, rowid LIMIT 1
  `).get(projectId, jobId || null, jobId || null) as VideoJobRecord | undefined;

  if (!job) return { job: null, gated: false };

  const providerRow = db.prepare(`
    SELECT type FROM video_providers WHERE id = ?
  `).get(job.providerId) as { type: string } | undefined;
  const limit = providerRow ? providerConcurrencyLimit(providerRow.type) : null;
  if (limit !== null) {
    const running = db.prepare(`
      SELECT COUNT(*) AS count FROM video_jobs WHERE providerId = ? AND status = 'running'
    `).get(job.providerId) as { count: number };
    if (running.count >= limit) return { job: null, gated: true };
  }

  // 限流冷却期内视同被闸门挡住:pending 还在,但不能领(避免立刻重新撞墙)。
  const cooldownUntil = providerCooldownUntil.get(job.providerId);
  if (cooldownUntil !== undefined) {
    if (cooldownUntil > Date.now()) return { job: null, gated: true };
    providerCooldownUntil.delete(job.providerId);
  }

  const nextAttempt = isServerMediaExecution() ? job.attempt : job.attempt + 1;
  const result = db.prepare(`
    UPDATE video_jobs SET status = 'running', attempt = ?, startedAt = datetime('now'), errorMessage = NULL
    WHERE id = ? AND status = 'pending'
  `).run(nextAttempt, job.id);

  if (result.changes !== 1) return { job: null, gated: false };
  return { job: { ...job, status: 'running', attempt: nextAttempt }, gated: false };
}

/**
 * 原子领取一条 needs_check 任务继续轮询(自动续跑)。只有持有远端 task_id
 * 的任务才会进入 needs_check,续跑不会重新提交、不会重复扣费。批内任务
 * 共享同一 createdAt 时按 rowid 决胜,续跑领取保持提交顺序,与
 * claimNextVideoJob 及列表 API 的排序口径一致。
 */
export function claimNeedsCheckVideoJob(projectId: string, jobId?: string): ClaimedVideoJob | null {
  const db = getDb();
  const job = db.prepare(`
    SELECT * FROM video_jobs
    WHERE projectId = ?
      AND (
        status = 'needs_check'
        ${isServerMediaExecution() ? "OR providerStatus = 'download_failed' OR (status = 'canceled' AND COALESCE(providerStatus, '') NOT IN ('succeeded', 'failed', 'not_created'))" : ''}
      )
      AND (
        providerTaskId IS NOT NULL
        OR (providerStatus = 'download_failed' AND remoteVideoUrl IS NOT NULL)
      )
      AND (? IS NULL OR id = ?)
      ${isServerMediaExecution() ? "AND (video_jobs.unifiedModel IS NOT NULL OR NOT EXISTS (SELECT 1 FROM final_edit_film_reworks r WHERE r.jobId = video_jobs.id AND r.kind = 'generate_video'))" : ''}
    ORDER BY createdAt, rowid LIMIT 1
  `).get(projectId, jobId || null, jobId || null) as VideoJobRecord | undefined;

  if (!job) return null;

  const nextAttempt = isServerMediaExecution() ? job.attempt : job.attempt + 1;
  const result = db.prepare(`
    UPDATE video_jobs SET status = 'running', attempt = ?, startedAt = datetime('now'), errorMessage = NULL
    WHERE id = ? AND (
      status = 'needs_check'
      ${isServerMediaExecution() ? "OR (providerStatus = 'download_failed' AND remoteVideoUrl IS NOT NULL) OR (status = 'canceled' AND COALESCE(providerStatus, '') NOT IN ('succeeded', 'failed', 'not_created'))" : ''}
    )
  `).run(nextAttempt, job.id);

  if (result.changes !== 1) return null;
  return { ...job, status: 'running', attempt: nextAttempt };
}

function isVideoJobStillRunning(db: ReturnType<typeof getDb>, jobId: string): boolean {
  const row = db.prepare(`SELECT status FROM video_jobs WHERE id = ?`).get(jobId) as { status: string } | undefined;
  return row?.status === 'running';
}

function safeJson(obj: unknown, maxLen = 4000): string {
  if (obj === null || obj === undefined) return '';
  try {
    const s = JSON.stringify(obj);
    return s.length > maxLen ? s.slice(0, maxLen) + '...[truncated]' : s;
  } catch {
    return '[unserializable]';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { runningQueues as runningVideoQueues };
