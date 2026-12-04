import { scheduleFilmAutoCover } from './cover-auto.ts';
import { readFilmBody } from './composition.ts';
import { preparePackaging } from './packaging.ts';
import type Database from 'better-sqlite3';
import path from 'node:path';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { getDb } from '../db.ts';
import { dataRoot } from '../data-root.ts';
import { countFilmFrames } from './frames.ts';
import { detectVideoScenes } from '../media-core/scene-detect.ts';
import { FINAL_EDIT_FPS } from '../media-core/render-contract.ts';
import { createVideoJobsForShot } from '../video-job-create.ts';
import { runVideoQueue, getVideoQueueStatus, DEFAULT_VIDEO_TIMEOUT_MS } from '../video-queue.ts';
import { requireAccessContext } from '../media-core/access-context.ts';
import { scanBgmTracks } from '../media-core/bgm-catalog.ts';
import { readRuntimeConfig } from '../team-service/config.ts';
import { productionParamsFor } from '../team-service/production-defaults.ts';
import { OneClickFilmError } from './errors.ts';
import { listEntries, type OneClickFilmEntry, type OneClickFilmRun } from './store.ts';
import { upsertReviewFromDetection } from './review.ts';
import { narrationGate, narrationSignature } from './tts.ts';
import { videoReferenceCapability } from '../video-reference-contract.ts';
import { QINIU_KLING_4_PROJECT_RESOLUTION, supportsQiniuKling4Modes } from '../company-qiniu-kling-4.ts';
import { listActiveReferenceImages } from './reference-images.ts';
import { decideVideoJobRetry, type VideoRetrySource } from '../legacy-media-submission.ts';
export { listActiveReferenceImages, type OneClickFilmReferenceImage } from './reference-images.ts';

/**
 * 确认稿直出原片（05）。
 *
 * 每条成片提交一个整片生成任务：供应商收到该条最后确认的全文、参考与参数。
 * 冻结脚本快照、模型、通道与账号身份；之后改稿仍可查到原任务的真实输入。
 * 正文从第 0 秒开始，封面、字幕、花字与 BGM 到包装阶段才加入。
 */

export interface OneClickFilmVideoJob {
  id: string;
  entryId: string;
  entryCode: string;
  sourceImageId: string | null;
  sourceImageDeleted: boolean;
  recoverExistingTask: boolean;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'needs_check' | 'canceled';
  videoJobId: string | null;
  errorMessage: string | null;
  rejected: boolean;
  model: string;
  providerId: string;
  aspectRatio: string;
  durationSec: number;
  localVideoPath: string | null;
  displayName: string | null;
  createdAt: string;
  cuts: { status: string; durationUs: number; fps: number; cuts: number[]; errorMessage: string | null } | null;
}

function videoPathOf(db: Database.Database, videoJobId: string | null): string | null {
  if (!videoJobId) return null;
  const row = db.prepare(`SELECT localVideoPath FROM video_jobs WHERE id = ?`)
    .get(videoJobId) as { localVideoPath: string | null } | undefined;
  return row?.localVideoPath ?? null;
}

export function listVideoJobs(db: Database.Database, run: OneClickFilmRun): OneClickFilmVideoJob[] {
  const activeReferenceIds = new Set(listActiveReferenceImages(db, run.projectId).map((image) => image.id));
  const rows = db.prepare(`
    SELECT v.*, vj.status AS queueStatus, vj.executionRevision, vj.unifiedTaskId, vj.providerStatus, vj.providerTaskId,
      vj.remoteVideoUrl, vj.localVideoPath, vj.displayName, vj.rejectedAt, vj.rejectReason
    FROM one_click_film_video_jobs v
    LEFT JOIN video_jobs vj ON vj.id = v.videoJobId
    WHERE v.runId = ?
    ORDER BY v.entryCode ASC, v.createdAt DESC
  `).all(run.id) as Array<Record<string, unknown> & {
    id: string; entryId: string; entryCode: string; status: OneClickFilmVideoJob['status'];
    videoJobId: string | null; errorMessage: string | null; model: string; providerId: string;
    aspectRatio: string; durationSec: number; localVideoPath: string | null;
    displayName: string | null; createdAt: string; rejectedAt: string | null; rejectReason: string | null;
    queueStatus: string; executionRevision: number; unifiedTaskId: string | null;
    providerStatus: string | null; providerTaskId: string | null; remoteVideoUrl: string | null;
    scriptSnapshotJson: string;
  }>;
  return rows.map((row) => {
    const cuts = db.prepare(`SELECT status, durationUs, fps, cutsJson, errorMessage FROM one_click_film_scene_cuts WHERE videoJobId = ?`)
      .get(row.id) as { status: string; durationUs: number; fps: number; cutsJson: string; errorMessage: string | null } | undefined;
    let cutsValue: number[] = [];
    try {
      const parsed: unknown = JSON.parse(cuts?.cutsJson ?? '[]');
      if (Array.isArray(parsed)) cutsValue = parsed.filter((value): value is number => typeof value === 'number');
    } catch { cutsValue = []; }
    let sourceImageId: string | null = null;
    try {
      const snapshot = JSON.parse(row.scriptSnapshotJson || '{}') as { sourceImageId?: unknown };
      if (typeof snapshot.sourceImageId === 'string' && snapshot.sourceImageId) sourceImageId = snapshot.sourceImageId;
    } catch {
      sourceImageId = null;
    }
    const recoverExistingTask = row.videoJobId && ['failed', 'canceled'].includes(row.queueStatus)
      ? decideVideoJobRetry(db, { ...row, id: row.videoJobId, status: row.queueStatus }).kind !== 'resubmit'
      : !row.rejectedAt && Boolean(row.queueStatus === 'needs_check' || row.providerTaskId || row.remoteVideoUrl || row.localVideoPath);
    return {
      id: row.id,
      entryId: row.entryId,
      entryCode: row.entryCode,
      sourceImageId,
      recoverExistingTask,
      sourceImageDeleted: Boolean(sourceImageId && !activeReferenceIds.has(sourceImageId)),
      status: row.rejectedAt ? 'failed' : row.queueStatus === 'needs_check' || row.queueStatus === 'canceled' ? row.queueStatus : row.status,
      videoJobId: row.videoJobId,
      errorMessage: row.rejectedAt ? row.rejectReason || '原片已剔除' : row.errorMessage,
      rejected: Boolean(row.rejectedAt),
      model: row.model,
      providerId: row.providerId,
      aspectRatio: row.aspectRatio,
      durationSec: row.durationSec,
      localVideoPath: row.rejectedAt ? null : row.localVideoPath,
      displayName: row.displayName,
      createdAt: row.createdAt,
      cuts: cuts ? {
        status: cuts.status,
        durationUs: cuts.durationUs,
        fps: cuts.fps,
        cuts: cutsValue,
        errorMessage: cuts.errorMessage,
      } : null,
    };
  });
}

/** 每条成片的确认稿都必须与当前脚本一致，缺一条就拒绝整批提交并指出条目。 */
export function assertEntriesReadyForGeneration(entries: OneClickFilmEntry[]): void {
  if (entries.length === 0) throw new OneClickFilmError('invalid_input', '还没有可生成的成片条目');
  const pending = entries.filter((entry) => entry.status !== 'confirmed' || !entry.scriptConfirmedAt);
  if (pending.length > 0) {
    throw new OneClickFilmError(
      'invalid_input',
      `这些条目还没有确认稿：${pending.map((entry) => entry.code).join('、')}`,
    );
  }
}

/** 整批提交前的完整闸门：确认稿 + TTS 配音。 */
export function assertEntriesReadyWithNarration(
  db: Database.Database,
  entries: OneClickFilmEntry[],
  durationSec?: number,
): void {
  assertEntriesReadyForGeneration(entries);
  const problems = narrationGate(db, entries, durationSec);
  if (problems.length > 0) {
    throw new OneClickFilmError('invalid_input', problems.join('；'));
  }
}

function ensureShotContainer(db: Database.Database, input: {
  run: OneClickFilmRun;
  entry: OneClickFilmEntry;
  sourceImageId: string;
}): { shotSetId: string; shotId: string } {
  const scope = JSON.stringify([input.run.id, input.entry.id, input.sourceImageId]);
  const shotSetId = uuidv5('film/set/' + scope, uuidv5.URL);
  const shotId = uuidv5('film/shot/' + scope, uuidv5.URL);
  const access = requireAccessContext();
  return db.transaction(() => {
    const existing = db.prepare(`
      SELECT s.shotSetId, s.id AS shotId FROM shots s JOIN shot_sets ss ON ss.id=s.shotSetId
      WHERE ss.projectId=? AND (s.id=? OR (s.sourceImageId=?
        AND s.id IN (SELECT shotId FROM one_click_film_video_jobs WHERE runId=? AND entryId=?)))
      LIMIT 1
    `).get(input.run.projectId, shotId, input.sourceImageId, input.run.id, input.entry.id) as
      { shotSetId: string; shotId: string } | undefined;
    if (existing) return existing;
    db.prepare(`INSERT INTO shot_sets (id, projectId, name, productCode, category, status) VALUES (?, ?, ?, ?, '', 'draft')`)
      .run(shotSetId, input.run.projectId, `一键成片 · ${input.entry.code}`, input.entry.productNameSnapshot);
    db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId) VALUES (?, ?, 1, ?)`)
      .run(shotId, shotSetId, input.sourceImageId);
    access.registerInheritedScope({
      resourceType: 'shot_set', resourceId: shotSetId,
      parent: { resourceType: 'project', resourceId: input.run.projectId },
    });
    access.registerInheritedScope({
      resourceType: 'shot', resourceId: shotId,
      parent: { resourceType: 'shot_set', resourceId: shotSetId },
    });
    return { shotSetId, shotId };
  }).immediate();
}

// Older draft receipts stored the caller's arbitrary resolution even though the provider always ran at 480p.
function matchesLegacyDraftKey(storedKey: string, baseKey: string, retryJobId?: string): boolean {
  try {
    let fields = JSON.parse(storedKey);
    if (retryJobId) {
      if (!Array.isArray(fields) || fields.length !== 3 || fields[2] !== retryJobId
        || !['retry-failed', 'retry-rejected'].includes(fields[1]) || typeof fields[0] !== 'string') return false;
      fields = JSON.parse(fields[0]);
    }
    if (!Array.isArray(fields) || fields.length !== 10 || fields[7] !== 'draft') return false;
    fields[8] = '480p';
    return JSON.stringify(fields) === baseKey;
  } catch { return false; }
}

export interface SubmitGenerationInput {
  run: OneClickFilmRun;
  providerId: string;
  durationSec: number;
  aspectRatio: string;
  resolution?: string;
  /** 本批默认参考图；缺省时使用当前第一张有效场景图。 */
  sourceImageId?: string;
  /** 按成片条目代码覆盖参考图。 */
  sourceImageOverrides?: Record<string, string>;
  /** 样片生成只给支持样片的通道；其余通道只能直出。 */
  mode?: 'draft' | 'direct';
  codes?: string[];
  /** 已失败的原视频任务；换参考图或重新生成时用于派生新请求键。 */
  retryJobId?: string;
  /** @deprecated 使用 retryJobId。 */
  retryRejectedJobId?: string;
  db?: Database.Database;
}

class FilmReferenceUnavailable extends OneClickFilmError {
  constructor(entryCode: string) {
    super('invalid_input', `${entryCode}：所选参考图不存在、已删除或不可读，请重新选择`, 409);
  }
}

/**
 * 提交整批直出。requestKey 由「条目 + 确认稿哈希 + 参数」派生：
 * 双击或断线重发只会命中同一个任务，不会重复提交。
 */
export async function submitOneClickFilmGeneration(input: SubmitGenerationInput): Promise<{
  jobs: OneClickFilmVideoJob[];
  submitted: string[];
  reused: string[];
}> {
  const db = input.db ?? getDb();
  const allEntries = listEntries(db, input.run.id);
  const entries = input.codes?.length
    ? allEntries.filter((entry) => input.codes!.includes(entry.code))
    : allEntries;
  const retryJobId = input.retryJobId ?? input.retryRejectedJobId;
  if (retryJobId && entries.length !== 1) {
    throw new OneClickFilmError('invalid_input', '待重新生成的原片与当前条目不匹配');
  }
  function assertRetrySource(entryId: string, expectedRevision?: number) {
    const job = db.prepare(`
      SELECT v.entryId, j.id, j.status, j.executionRevision, j.unifiedTaskId, j.rejectedAt,
        j.providerStatus, j.providerTaskId, j.remoteVideoUrl, j.localVideoPath
      FROM one_click_film_video_jobs v JOIN video_jobs j ON j.id = v.videoJobId
      WHERE v.runId = ? AND j.id = ?
    `).get(input.run.id, retryJobId) as (VideoRetrySource & { entryId: string; rejectedAt: string | null }) | undefined;
    if (!job || job.entryId !== entryId) {
      throw new OneClickFilmError('invalid_input', '待重新生成的原片与当前条目不匹配');
    }
    if (expectedRevision !== undefined && job.executionRevision !== expectedRevision) {
      throw new OneClickFilmError('invalid_input', '原视频任务已重试，请刷新后核对最新状态', 409);
    }
    if (job.rejectedAt && job.status === 'succeeded') return job.executionRevision;
    if (!['failed', 'canceled'].includes(job.status)) {
      throw new OneClickFilmError('invalid_input', '只有已失败或已取消的原任务可以换图重新提交');
    }
    const decision = decideVideoJobRetry(db, job);
    if (decision.kind === 'check') throw new OneClickFilmError('invalid_input', decision.message, 409);
    if (decision.kind === 'recover') throw new OneClickFilmError('invalid_input', '请继续恢复原视频任务', 409);
    return job.executionRevision;
  }
  assertEntriesReadyWithNarration(db, entries, input.durationSec);
  const analysisId = db.prepare('SELECT currentAnalysisId FROM one_click_film_runs WHERE id=?').pluck().get(input.run.id);
  const requiresReview = entries.filter((entry) => entry.promptDurationSec !== input.durationSec || entry.promptAspectRatio !== input.aspectRatio
    || entry.analysisId !== analysisId);
  if (requiresReview.length) throw new OneClickFilmError('invalid_input',
    `这些条目的参数或素材分析已变更，请重新复核确认：${requiresReview.map((entry) => entry.code).join('、')}`);

  const provider = db.prepare(`SELECT id, name, type, enabled, defaultModel FROM video_providers WHERE id = ?`)
    .get(input.providerId) as { id: string; name: string; type: string; enabled: number; defaultModel: string } | undefined;
  if (!provider || !provider.enabled) {
    throw new OneClickFilmError('invalid_input', '视频供应商未找到或已禁用');
  }

  const submitted: string[] = [];
  const reused: string[] = [];
  const now = new Date().toISOString();
  const kling4 = supportsQiniuKling4Modes(provider.type, provider.defaultModel);
  const draft = input.mode === 'draft';
  const resolution = draft ? '480p' : input.resolution || (kling4 ? QINIU_KLING_4_PROJECT_RESOLUTION : '');
  const tiers = kling4 && resolution === QINIU_KLING_4_PROJECT_RESOLUTION ? [resolution, ''] : [resolution];
  const activeReferenceImages = listActiveReferenceImages(db, input.run.projectId);
  if (activeReferenceImages.length === 0) {
    throw new OneClickFilmError('invalid_input', '项目还没有可用作首帧的素材图');
  }

  // A retry has exactly one source job. Keep its original revision across reference changes.
  let sourceRevision: number | undefined;
  const submitWithReference = async (entry: OneClickFilmEntry, sourceImageId: string) => {
    const snapshot = {
      entryCode: entry.code,
      promptText: entry.promptText,
      narration: entry.narration,
      outline: entry.outline,
      soundMode: entry.soundMode,
      structure: entry.structure,
      modelPreset: entry.modelPreset,
      modelCustom: entry.modelCustom,
      productName: entry.productNameSnapshot,
      sellingPoints: entry.sellingPointsSnapshot,
      scriptRevision: entry.scriptRevision,
      confirmedAt: entry.scriptConfirmedAt,
      durationSec: input.durationSec,
      aspectRatio: input.aspectRatio,
      mode: input.mode ?? 'direct',
      analysisId: entry.analysisId,
      sourceImageId,
      narrationPath: entry.soundMode === 'tts' ? db.prepare(`
        SELECT relativePath FROM one_click_film_narrations WHERE entryId=? AND signature=? AND confirmedAt IS NOT NULL
      `).pluck().get(entry.id, narrationSignature({
        text: entry.narration, providerId: entry.ttsProviderId, voice: entry.ttsVoice, speed: entry.ttsSpeed,
      })) as string | undefined : undefined,
    };
    const keyWithResolution = (tier: string) => JSON.stringify([entry.id, entry.scriptConfirmedAt, entry.scriptRevision, input.providerId,
      provider.defaultModel, input.durationSec, input.aspectRatio, input.mode ?? 'direct', tier, sourceImageId]);
    const keys = tiers.flatMap(tier => {
      const base = keyWithResolution(tier);
      return retryJobId
        ? ['retry-failed', 'retry-rejected'].map(tag => JSON.stringify([base, tag, retryJobId]))
        : [base];
    });
    const requestKey = keys[0];
    const findExisting = () => {
      const exact = db.prepare(`SELECT videoJobId FROM one_click_film_video_jobs
        WHERE runId=? AND requestKey IN (${keys.map(() => '?').join(',')})`)
        .pluck().get(input.run.id, ...keys) as string | undefined;
      if (exact || !draft) return exact;
      const previous = db.prepare(`SELECT videoJobId, requestKey FROM one_click_film_video_jobs
        WHERE runId=? AND entryId=? AND generationMode='draft' AND providerId=? AND durationSec=? AND aspectRatio=?`)
        .all(input.run.id, entry.id, input.providerId, input.durationSec, input.aspectRatio) as Array<{ videoJobId: string; requestKey: string }>;
      return previous.find(row => matchesLegacyDraftKey(row.requestKey, keyWithResolution(resolution), retryJobId))?.videoJobId;
    };
    if (findExisting()) return 'reused';
    if (retryJobId) sourceRevision = assertRetrySource(entry.id, sourceRevision);
    const assertReferenceAvailable = () => {
      if (!listActiveReferenceImages(db, input.run.projectId, sourceImageId).length) {
        throw new FilmReferenceUnavailable(entry.code);
      }
    };

    const container = ensureShotContainer(db, { run: input.run, entry, sourceImageId });
    const reference = videoReferenceCapability(provider.type, provider.defaultModel);
    const generationMode = reference.supported && provider.type !== 'jimeng' ? 'reference-to-video' : 'image-to-video';
    let wasCreated = false;
    const created = await createVideoJobsForShot({
      shotSetId: container.shotSetId,
      shotId: container.shotId,
      frozenSourceImageId: sourceImageId,
      db,
      replayJobIds() {
        const id = findExisting();
        if (id) return [id];
        assertReferenceAvailable();
        // 读参考图期间，另一入口可能已经恢复或重提原任务，或者执行账本刚收到回执。
        if (retryJobId) assertRetrySource(entry.id, sourceRevision);
        return undefined;
      },
      onJobsCreated([videoJobId]) {
        db.prepare(`
          INSERT INTO one_click_film_video_jobs
            (id, runId, projectId, entryId, entryCode, requestKey, shotSetId, shotId, videoJobId, status,
             scriptSnapshotJson, model, providerId, providerType, generationMode, aspectRatio, durationSec,
             resolution, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          uuidv4(), input.run.id, input.run.projectId, entry.id, entry.code, requestKey,
          container.shotSetId, container.shotId, videoJobId,
          JSON.stringify(snapshot), provider.defaultModel, provider.id, provider.type,
          input.mode === 'draft' ? 'draft' : generationMode,
          input.aspectRatio, input.durationSec, resolution, now, now,
        );
        wasCreated = true;
      },
      items: [{
        prompt: entry.promptText,
        templateId: null,
        providerId: input.providerId,
        durationSec: input.durationSec,
        tailImageId: null,
        multiShot: null,
        generationMode,
        filmGenerationStage: input.mode ?? 'direct',
        referenceAssetIds: [],
        aspectRatio: input.aspectRatio,
        resolution: resolution || null,
      }],
    });
    if (!created.ok) {
      // A disappearing file can also fail the asynchronous read before the write transaction.
      if (findExisting()) return 'reused';
      assertReferenceAvailable();
      throw new OneClickFilmError('invalid_input', `${entry.code}：${created.error}`);
    }
    return wasCreated ? 'submitted' : 'reused';
  };

  for (const entry of entries) {
    const requestedId = input.sourceImageOverrides?.[entry.code]?.trim() || input.sourceImageId?.trim();
    let references = activeReferenceImages;
    for (let changes = 0; ; changes++) {
      const selected = references.find(image => image.id === requestedId)
        ?? (retryJobId ? references.find(image => image.id === input.sourceImageId) : undefined)
        ?? (retryJobId || !requestedId ? references[0] : undefined);
      if (!selected) throw new FilmReferenceUnavailable(entry.code);
      try {
        const outcome = await submitWithReference(entry, selected.id);
        (outcome === 'submitted' ? submitted : reused).push(entry.code);
        break;
      } catch (error) {
        if (!(error instanceof FilmReferenceUnavailable) || !retryJobId) throw error;
        references = listActiveReferenceImages(db, input.run.projectId);
        if (!references.length) throw new OneClickFilmError('invalid_input', `${entry.code}：没有可用的参考图，请先添加素材图`, 409);
        if (changes >= 2) throw new OneClickFilmError('invalid_input', `${entry.code}：参考图连续变更，请刷新后重试`, 409);
      }
    }
  }

  startOneClickFilmVideoQueue(db, input.run.projectId);
  return { jobs: listVideoJobs(db, input.run), submitted, reused };
}

export function startOneClickFilmVideoQueue(db: Database.Database, projectId: string): void {
  if (getVideoQueueStatus(projectId) === 'idle') {
    const projectRow = db.prepare(`SELECT videoConcurrency FROM projects WHERE id = ?`)
      .get(projectId) as { videoConcurrency?: number } | undefined;
    const concurrency = productionParamsFor(readRuntimeConfig(), {
      videoConcurrency: projectRow?.videoConcurrency,
    }).videoConcurrency;
    runVideoQueue({
      projectId,
      concurrency,
      timeoutMs: DEFAULT_VIDEO_TIMEOUT_MS,
    }).catch((error) => {
      console.error('[OneClickFilm] video queue failed:', error);
    });
  }

}

/** 把队列里的视频任务状态同步到一键成片侧，并对成功媒体做实际切点识别。 */
export async function syncGenerationStatus(db: Database.Database, run: OneClickFilmRun): Promise<void> {
  const rows = db.prepare(`
    SELECT v.id, v.videoJobId, v.entryId, v.entryCode, vj.status, vj.localVideoPath, vj.errorMessage, vj.rejectedAt, vj.rejectReason
    FROM one_click_film_video_jobs v
    LEFT JOIN video_jobs vj ON vj.id = v.videoJobId
    WHERE v.runId = ?
  `).all(run.id) as Array<{
    id: string; videoJobId: string | null; entryId: string; entryCode: string; status: string | null;
    localVideoPath: string | null; errorMessage: string | null; rejectedAt: string | null; rejectReason: string | null;
  }>;
  const needsPackaging = rows.some((row) => !row.rejectedAt && row.status === 'succeeded' && row.localVideoPath
    && !db.prepare('SELECT 1 FROM one_click_film_packaging WHERE runId=? AND entryCode=?').get(run.id, row.entryCode));
  if (needsPackaging) {
    try {
      await scanBgmTracks(db, path.join(dataRoot(), 'storage'));
    } catch (error) {
      console.error('[OneClickFilm] BGM catalog scan failed:', error);
    }
  }

  for (const row of rows) {
    const status = row.rejectedAt ? 'failed' : row.status === 'succeeded' ? 'succeeded'
      : row.status === 'failed' ? 'failed'
        : row.status === 'running' ? 'running' : 'queued';
    db.prepare(`UPDATE one_click_film_video_jobs SET status = ?, errorMessage = ?, updatedAt = ? WHERE id = ?`)
      .run(status, row.rejectedAt ? row.rejectReason || '原片已剔除' : row.errorMessage, new Date().toISOString(), row.id);

    if (status !== 'succeeded' || !row.localVideoPath) continue;
    const existing = db.prepare(`SELECT status FROM one_click_film_scene_cuts WHERE videoJobId = ?`)
      .get(row.id) as { status: string } | undefined;
    if (existing?.status === 'succeeded' || existing?.status === 'failed') continue;

    db.prepare(`
      INSERT INTO one_click_film_scene_cuts (id, videoJobId, entryId, status, createdAt, updatedAt)
      VALUES (?, ?, ?, 'running', ?, ?)
      ON CONFLICT(videoJobId) DO UPDATE SET status = 'running', updatedAt = excluded.updatedAt
    `).run(uuidv4(), row.id, row.entryId, new Date().toISOString(), new Date().toISOString());

    try {
      const frames = await countFilmFrames(row.localVideoPath);
      if (!frames) throw new Error('无法读取原片视频帧');
      const durationUs = Math.round(frames * 1e6 / FINAL_EDIT_FPS);
      db.prepare('UPDATE one_click_film_scene_cuts SET durationUs=? WHERE videoJobId=?').run(durationUs, row.id);
      const ranges = await detectVideoScenes({ filePath: row.localVideoPath, durationUs });
      const cuts = ranges.slice(1).map((range) => range.startUs);
      db.prepare(`
        UPDATE one_click_film_scene_cuts
        SET status = 'succeeded', durationUs = ?, fps = ?, cutsJson = ?, errorMessage = NULL, updatedAt = ?
        WHERE videoJobId = ?
      `).run(
        durationUs,
        FINAL_EDIT_FPS,
        JSON.stringify(cuts),
        new Date().toISOString(),
        row.id,
      );
      // 切点直接生成 A 布局审片记录：一镜到底保留一个完整区间。
      upsertReviewFromDetection(db, {
        run,
        jobId: row.id,
        entryId: row.entryId,
        entryCode: db.prepare(`SELECT entryCode FROM one_click_film_video_jobs WHERE id = ?`)
          .pluck().get(row.id) as string,
        durationUs,
        fps: FINAL_EDIT_FPS,
        cutsUs: cuts,
        detection: cuts.length > 0 ? 'cuts' : 'single',
      });
    } catch (error) {
      // 识别失败仍保留可播的整条原片，由剪辑师手动加切点。
      db.prepare(`
        UPDATE one_click_film_scene_cuts
        SET status = 'failed', errorMessage = ?, updatedAt = ?
        WHERE videoJobId = ?
      `).run(
        (error instanceof Error ? error.message : String(error)).slice(0, 500),
        new Date().toISOString(),
        row.id,
      );
        const failedJob = db.prepare(`SELECT v.entryId, v.entryCode, COALESCE(NULLIF(c.durationUs, 0), v.durationSec * 1000000) as durationUs FROM one_click_film_scene_cuts c
        JOIN one_click_film_video_jobs v ON v.id = c.videoJobId WHERE c.videoJobId = ?`)
        .get(row.id) as { entryId: string; entryCode: string; durationUs: number } | undefined;
      if (failedJob) {
        // 识别失败：仍保留可播的整条原片，允许手动加切点。
        upsertReviewFromDetection(db, {
          run,
          jobId: row.id,
          entryId: failedJob.entryId,
          entryCode: failedJob.entryCode,
          durationUs: failedJob.durationUs,
          fps: FINAL_EDIT_FPS,
          cutsUs: [],
          detection: 'failed',
          detectionError: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
      }
    }
    // 原片就绪即准备包装。轮询和重试保留已有草稿。
    if (!db.prepare('SELECT 1 FROM one_click_film_packaging WHERE runId=? AND entryCode=?').get(run.id, row.entryCode)) {
      preparePackaging(db, { run, codes: [row.entryCode], options: {}, allowPreview: true });
    }
  }
  for (const entry of listEntries(db, run.id)) {
    const body = readFilmBody(db, run, entry.code);
    if (body) scheduleFilmAutoCover(db, run, body);
  }
}

export function videoJobFileUrl(localVideoPath: string | null): string | null {
  if (!localVideoPath) return null;
  const normalized = localVideoPath.replace(/\\/g, '/');
  const marker = '/storage/';
  const index = normalized.lastIndexOf(marker);
  const relative = index >= 0 ? normalized.slice(index + marker.length) : normalized;
  const query = relative.startsWith('videos/') ? '?preview=1' : '';
  return `/api/videos/${relative.split('/').map(encodeURIComponent).join('/')}${query}`;
}

export { videoPathOf };
