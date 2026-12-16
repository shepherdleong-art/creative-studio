import { extractSellingPointsWithLLM } from '../media-core/packaging-extraction.ts';
import { splitCoverTitle } from '../media-core/cover-domain.ts';
import type Database from 'better-sqlite3';
import { buildPointCues, buildLocalPointCues, generatePointCueId, parseStoredWordTimings, extractHeuristicPoints, dedupeCandidates } from '../media-core/packaging-cues.ts';
import { buildPackagingVars, loadProjectPackagingData, parsePackagingConfig, type FinalEditPackagingConfig } from '../media-core/packaging-vars.ts';
import { resolveLayoutRuntimeBundleVersion, resolvePointCuesLayoutVersion } from '../media-core/packaging-auto-layout.ts';
import { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_DURATION_US } from '../media-core/render-contract.ts';
import { STICKER_AUTO_MIN_BODY_FRAMES, PackagingStickerError, validatePackagingStickerDefaults, validatePackagingStickers } from '../media-core/packaging-stickers.ts';
import { packagingAutoLayoutInputHash, resolveInitialPackagingStickers, resolvePackagingAutoLayout } from '../media-core/packaging-auto-layout-service.ts';
import { PackagingError } from '../media-core/packaging-runtime.ts';
import { requireAccessContext } from '../media-core/access-context.ts';
import type { BatchOutputClipEditView } from './output-arrangement.ts';
import { BatchDomainError } from './errors.ts';
import { resolveBatchOutputSize } from './output-presets.ts';
import { safeFontFilename, userFontDir } from '../media-core/packaging-font.ts';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export function batchCoverEditBasis(arrangement: Record<string, unknown>): string {
  const content = { ...arrangement };
  delete content.initialStickerAutoWrite;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

type PackagingSource = Pick<BatchOutputClipEditView, 'planId' | 'coverTitle' | 'coverTitleOverride' | 'visualDurationUs'> & {
  subtitleCues: Array<{ text: string; startUs: number; endUs: number }>;
  narration: { durationUs: number | null };
};

function batchNarrationPackaging(db: Database.Database, view: PackagingSource) {
  const row = db.prepare(`SELECT n.narrationJson FROM batch_output_plans p
    JOIN batch_script_narrations n ON n.scriptSnapshotId=p.scriptSnapshotId AND n.batchVersionId=p.batchVersionId WHERE p.id=?`).get(view.planId) as { narrationJson: string } | undefined;
  let stored: { wordTimings?: unknown; packagingPoints?: unknown } = {};
  try { stored = JSON.parse(row?.narrationJson ?? '{}') ?? {}; } catch { /* Legacy snapshots use subtitles. */ }
  return {
    words: parseStoredWordTimings(stored.wordTimings).words,
    points: Array.isArray(stored.packagingPoints) ? stored.packagingPoints.filter((value): value is string => typeof value === 'string') : extractHeuristicPoints(view.subtitleCues.map(cue => cue.text).join('，')),
  };
}

export function batchPackagingDefaults(db: Database.Database, projectId: string, view: PackagingSource) {
  const project = loadProjectPackagingData(db, projectId);
  const script = db.prepare(`SELECT s.title, s.coverTitleJson FROM batch_output_plans p
    JOIN batch_script_snapshots s ON s.id=p.scriptSnapshotId WHERE p.id=?`).get(view.planId) as { title: string; coverTitleJson: string } | undefined;
  let coverTitle = script ? splitCoverTitle(script.title) : undefined;
  try {
    const saved = JSON.parse(script?.coverTitleJson ?? '{}');
    if (typeof saved.primary === 'string' && typeof saved.secondary === 'string') coverTitle = saved;
  } catch { /* Old snapshots fall back to the script title. */ }
  if (view.coverTitleOverride && view.coverTitle) coverTitle = view.coverTitle;
  return buildPackagingVars({ project: { ...project, sellingPoints: project.sellingPoints?.length ? project.sellingPoints : dedupeCandidates(batchNarrationPackaging(db, view).points) }, coverTitle, subtitleCues: [] });
}

/** Validate raw writes before the legacy reader can discard malformed sticker fields. */
export function validateBatchPackagingStickers(value: unknown, bodyFrames: number): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BatchDomainError('invalid_input', '包装配置必须是对象');
  const incoming = value as Partial<FinalEditPackagingConfig>;
  try {
    if (incoming.stickers !== undefined) validatePackagingStickers(incoming.stickers, bodyFrames);
    if (incoming.stickerDefaults !== undefined) validatePackagingStickerDefaults(incoming.stickerDefaults);
  } catch (error) {
    if (error instanceof PackagingStickerError) throw new BatchDomainError('invalid_input', error.message);
    throw error;
  }
}

/** Explicit saves freeze defaults and timings. Preview/render never mutate a saved arrangement. */
export async function prepareBatchPackagingConfig(db: Database.Database, projectId: string, view: BatchOutputClipEditView, value: unknown, reextract = false): Promise<FinalEditPackagingConfig> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BatchDomainError('invalid_input', '包装配置无效');
  const incoming = value as Partial<FinalEditPackagingConfig>;
  const limit = Math.max(view.visualDurationUs, view.narration.durationUs ?? 0) / 1e6 + FINAL_EDIT_INTRO_DURATION_US / 1e6;
  if (incoming.pointCues !== undefined && (!Array.isArray(incoming.pointCues) || incoming.pointCues.length > 24 || incoming.pointCues.some(cue => !cue || typeof cue.text !== 'string' || !cue.text.trim() || typeof cue.id !== 'string' || !cue.id || !Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec) || cue.startSec < FINAL_EDIT_INTRO_DURATION_US / 1e6 - 0.001 || cue.endSec <= cue.startSec || cue.endSec > limit + 0.001))) throw new BatchDomainError('invalid_input', '卖点时间必须位于正片范围内，结束时间须晚于开始时间');
  if (incoming.pointCues && new Set(incoming.pointCues.map(cue => cue.id)).size !== incoming.pointCues.length) throw new BatchDomainError('invalid_input', '卖点标识重复');
  const bodyFrames = Math.floor(Math.max(view.visualDurationUs, view.narration.durationUs ?? 0) / 1e6 * FINAL_EDIT_FPS + 1e-6);
  // 原始请求先严格校验：parsePackagingConfig 会兼容清洗，不能靠清洗结果冒充保存成功。
  validateBatchPackagingStickers(value, bodyFrames);
  const current = view.packaging ?? parsePackagingConfig(null);
  const incomingConfig = parsePackagingConfig(value);
  const pointCuesLayoutVersion = resolvePointCuesLayoutVersion(
    current.pointCuesLayoutVersion,
    reextract ? 'explicit-reextract' : 'automatic-rebuild',
  );
  const config: FinalEditPackagingConfig = {
    ...incomingConfig,
    ...(pointCuesLayoutVersion !== undefined ? { pointCuesLayoutVersion } : {}),
    layoutRuntimeBundleVersion: resolveLayoutRuntimeBundleVersion({
      previous: current.layoutRuntimeBundleVersion,
      pointCuesLayoutVersion,
      stickers: incomingConfig.stickers,
    }),
    // 普通保存不能回填客户端携带的旧解析结果；只有布局命令可写 resolved。
    layoutResolution: current.layoutResolution ? { ...current.layoutResolution, status: 'stale' as const } : undefined,
  };
  for (const slot of [config.titleFont, config.subtitleFont, config.pointFont]) {
    if (slot && (!safeFontFilename(slot.file) || !fs.existsSync(path.join(userFontDir(), slot.file)))) throw new BatchDomainError('invalid_input', '所选包装字体不存在，请重新选择');
  }
  config.varsOverrides = { ...batchPackagingDefaults(db, projectId, view), ...config.varsOverrides };
  if (config.enabled && (reextract || !config.pointCues)) {
    const built = await buildPointCues({
      extractPoints: text => extractSellingPointsWithLLM(text, undefined, undefined, {
        taskId: view.planId,
        scope: { resourceType: 'project', resourceId: projectId },
      }),
      narrationText: view.subtitleCues.map(cue => cue.text).join('，'), words: batchNarrationPackaging(db, view).words, subtitleCues: view.subtitleCues,
      sellingPoints: loadProjectPackagingData(db, projectId).sellingPoints ?? [],
      totalSec: (Math.max(view.visualDurationUs, view.narration.durationUs ?? 0) + FINAL_EDIT_INTRO_DURATION_US) / 1e6,
      coverSec: FINAL_EDIT_INTRO_DURATION_US / 1e6, narrationPlaybackRate: 1,
    });
    config.pointCues = built.pointCues.map(cue => ({ ...cue, id: generatePointCueId() }));
    config.pointCuesMode = built.mode;
    config.pointCuesEdited = false;
    config.layouts = Object.fromEntries(Object.entries(config.layouts ?? {}).map(([key, layout]) => [key, { cover: layout.cover }]));
  }
  return config;
}

/** Freeze packaging in new output versions; historical arrangements remain unchanged. */
export function initialBatchPackagingConfig(
  db: Database.Database,
  projectId: string,
  view: PackagingSource,
  previous?: unknown,
): FinalEditPackagingConfig {
  const config = previous ? parsePackagingConfig(previous) : parsePackagingConfig({ enabled: true });
  const explicitlyEmpty = config.pointCuesEdited && config.pointCues?.length === 0;
  const narration = batchNarrationPackaging(db, view);
  const projectPoints = loadProjectPackagingData(db, projectId).sellingPoints ?? [];
  const bodyDurationUs = Math.max(view.visualDurationUs, view.narration.durationUs ?? 0);
  const built = buildLocalPointCues({ narrationText: view.subtitleCues.map(cue => cue.text).join('，'),
    words: narration.words, subtitleCues: view.subtitleCues, sellingPoints: projectPoints.length ? projectPoints : narration.points,
    totalSec: (bodyDurationUs + FINAL_EDIT_INTRO_DURATION_US) / 1e6,
    coverSec: FINAL_EDIT_INTRO_DURATION_US / 1e6, narrationPlaybackRate: 1 });
  const pointCuesLayoutVersion = resolvePointCuesLayoutVersion(
    config.pointCuesLayoutVersion,
    previous ? 'derived-version' : 'initial',
  );
  return { ...config, varsOverrides: { ...batchPackagingDefaults(db, projectId, view), ...config.varsOverrides },
    pointCues: explicitlyEmpty ? [] : built.pointCues.map(cue => ({ ...cue, id: generatePointCueId() })), pointCuesMode: explicitlyEmpty ? 'none' : built.mode,
    pointCuesLayoutVersion,
    layoutRuntimeBundleVersion: resolveLayoutRuntimeBundleVersion({ previous: config.layoutRuntimeBundleVersion, pointCuesLayoutVersion, stickers: config.stickers }),
    layoutResolution: config.layoutResolution ? { ...config.layoutResolution, status: 'stale' as const } : undefined,
    pointCuesEdited: explicitlyEmpty === true, layouts: Object.fromEntries(Object.entries(config.layouts ?? {}).map(([key, layout]) => [key, { cover: layout.cover }])) };
}

export function batchPackagingLayoutInput(arrangement: Record<string, unknown>, config: FinalEditPackagingConfig) {
  const narration = arrangement.narration as { productionReady?: boolean; durationUs?: number } | undefined;
  // 正式口播决定导出正文时长，和整片渲染采用同一口径。
  const durationUs = narration?.productionReady === true ? narration.durationUs
    : Math.max(0, ...(Array.isArray(arrangement.clips)
      ? arrangement.clips.map(clip => Number(clip?.timelineEndUs) || 0) : []));
  if (typeof durationUs !== 'number' || !Number.isSafeInteger(durationUs) || durationUs <= 0) {
    throw new BatchDomainError('invalid_input', '自动布局的成片时长无效');
  }
  const size = resolveBatchOutputSize(arrangement.preset);
  const coverSec = FINAL_EDIT_INTRO_DURATION_US / 1e6;
  return {
    config, vars: buildPackagingVars({ subtitleCues: [], overrides: config.varsOverrides }),
    totalSec: durationUs / 1e6 + coverSec, coverSec,
    outputWidth: size.width, outputHeight: size.height,
  };
}

export type BatchInitialStickerState =
  | { status: 'pending'; inputHash: string }
  | { status: 'completed' }
  | { status: 'skipped'; reason: 'inactive' | 'derived' | 'reviewed' | 'disabled' | 'handled' | 'legacy' | 'short' };

export type BatchInitialStickerResult = BatchInitialStickerState
  | { status: 'failed'; inputHash: string; retryable: boolean };

type InitialStickerOptions = {
  db: Database.Database;
  outputVersionId: string;
  signal?: AbortSignal;
  resolveLayout?: typeof resolvePackagingAutoLayout;
  reserveSolve?: (inputHash: string) => boolean;
};

function readInitialStickerWork(db: Database.Database, outputVersionId: string, action: 'read' | 'write', allowPaused = false) {
  const skipped = (reason: Extract<BatchInitialStickerState, { status: 'skipped' }>['reason']) =>
    ({ status: 'skipped', reason }) as const;
  const row = db.prepare(`
    SELECT o.arrangementJson, o.versionNumber, o.allocationRunId, p.id AS planId
    FROM batch_output_versions o
    JOIN batch_output_plans p ON p.id = o.planId AND p.currentVersionId = o.id
    JOIN batch_production_versions v ON v.id = p.batchVersionId AND v.inputState = 'frozen'
    JOIN batch_productions b ON b.id = v.batchId AND b.currentVersionId = v.id
    WHERE o.id = ? AND (b.controlState = 'running' OR (? AND b.controlState = 'paused')) AND b.deletedAt IS NULL
  `).get(outputVersionId, Number(allowPaused)) as {
    arrangementJson: string; versionNumber: number; allocationRunId: string | null; planId: string;
  } | undefined;
  if (!row) return skipped('inactive');
  requireAccessContext().assertAccess('batch_plan', row.planId, action);

  const arrangement = JSON.parse(row.arrangementJson) as Record<string, unknown>;
  const rawPackaging = arrangement.packaging as Record<string, unknown> | undefined;
  const config = parsePackagingConfig(rawPackaging);
  if (!config.enabled) return skipped('disabled');
  if (config.stickers?.length && config.stickers.every(sticker => sticker.origin.kind === 'auto')) {
    return { status: 'completed' } as const;
  }
  if (rawPackaging?.stickers !== undefined || arrangement.initialStickerIntent === 'handled') return skipped('handled');
  if (row.versionNumber !== 1 || !row.allocationRunId) return skipped('derived');
  if (arrangement.review != null || arrangement.initialStickerReviewBlocked === true) return skipped('reviewed');

  const editRevision = arrangement.editRevision === undefined ? 0 : arrangement.editRevision;
  if (typeof editRevision !== 'number' || !Number.isSafeInteger(editRevision) || editRevision < 0) return skipped('legacy');
  // 未标记的历史成片只有在分配后从未改动时，才有证据排除贴纸选择。
  if (arrangement.initialStickerIntent !== 'pending' && editRevision !== 0) return skipped('legacy');
  let input: ReturnType<typeof batchPackagingLayoutInput>;
  try { input = batchPackagingLayoutInput(arrangement, config); }
  catch (error) {
    if (error instanceof BatchDomainError) return skipped('legacy');
    throw error;
  }
  const bodyFrames = Math.floor((input.totalSec - input.coverSec) * FINAL_EDIT_FPS + 1e-6);
  if (bodyFrames < STICKER_AUTO_MIN_BODY_FRAMES) return skipped('short');
  return {
    status: 'pending', inputHash: packagingAutoLayoutInputHash(input),
    input, bodyFrames, editRevision, arrangement, rawPackaging, arrangementJson: row.arrangementJson,
  } as const;
}

/** 07 可按持久候选读取当前有效输入。读取不求解、不排队。 */
export function readBatchInitialStickerState(
  db: Database.Database, outputVersionId: string, options?: { allowPaused?: boolean },
): BatchInitialStickerState {
  const work = readInitialStickerWork(db, outputVersionId, 'read', options?.allowPaused);
  return work.status === 'pending' ? { status: 'pending', inputHash: work.inputHash } : work;
}

/** 求解置于事务外。任务执行器须在现有租约、契约和产物提交事务中调用 commit。 */
export async function prepareBatchOutputStickers(options: InitialStickerOptions): Promise<{
  solveOutcome?: 'resolved' | 'retryable_failure' | 'infeasible';
  commit: () => BatchInitialStickerResult;
}> {
  const { db, outputVersionId, signal } = options;
  signal?.throwIfAborted();
  const work = readInitialStickerWork(db, outputVersionId, 'write');
  if (work.status !== 'pending') {
    return { commit() {
      signal?.throwIfAborted();
      return readBatchInitialStickerState(db, outputVersionId);
    } };
  }
  const pending = { status: 'pending', inputHash: work.inputHash } as const;
  if (options.reserveSolve && !options.reserveSolve(work.inputHash)) {
    return { commit: () => readBatchInitialStickerState(db, outputVersionId) };
  }

  let retryable = true;
  let resolved: FinalEditPackagingConfig | undefined;
  try {
    resolved = await resolveInitialPackagingStickers({ ...work.input, bodyFrames: work.bodyFrames, signal }, async input => {
      const result = await (options.resolveLayout ?? resolvePackagingAutoLayout)(input);
      retryable = result.status !== 'infeasible';
      return result;
    });
  } catch (error) {
    signal?.throwIfAborted();
    if ((error instanceof PackagingError || error instanceof PackagingStickerError)
      && ['sticker_auto_pool_invalid', 'sticker_template_unsupported', 'sticker_layout_version_unsupported', 'layout_output_invalid']
        .includes(error.code)) retryable = false;
  }

  return {
    solveOutcome: resolved?.stickers && resolved.layoutResolution ? 'resolved' : retryable ? 'retryable_failure' : 'infeasible',
    commit: () => db.transaction((): BatchInitialStickerResult => {
      signal?.throwIfAborted();
      const latest = readInitialStickerWork(db, outputVersionId, 'write');
      if (latest.status !== 'pending') return latest;
      if (latest.inputHash !== work.inputHash) return { status: 'pending', inputHash: latest.inputHash };
      if (!resolved?.stickers || !resolved.layoutResolution) return { ...pending, status: 'failed', retryable };

      const patch = {
        stickers: resolved.stickers,
        layoutRuntimeBundleVersion: resolved.layoutRuntimeBundleVersion,
        layoutResolution: resolved.layoutResolution,
      };
      const verifiedInputHash = packagingAutoLayoutInputHash({ ...latest.input, config: { ...latest.input.config, ...patch } });
      if (verifiedInputHash !== resolved.layoutResolution.inputHash) return { ...pending, status: 'failed', retryable: true };

      // 等价的无关编辑可复用求解结果。在最新安排上只更新贴纸及其派生缓存。
      const next = {
        ...latest.arrangement,
        packaging: { ...latest.rawPackaging, ...patch },
        editRevision: latest.editRevision + 1,
        initialStickerIntent: 'handled',
      };
      const initialStickerAutoWrite = { before: batchCoverEditBasis(latest.arrangement), after: batchCoverEditBasis(next) };
      const updated = db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ? AND arrangementJson = ?')
        .run(JSON.stringify({ ...next, initialStickerAutoWrite }), outputVersionId, latest.arrangementJson);
      return updated.changes === 1 ? { status: 'completed' } : pending;
    }).immediate(),
  };
}

/** 独立布局工作可用同一合并契约，队列工作应使用 prepare + commit。 */
export async function initializeBatchOutputStickers(options: InitialStickerOptions): Promise<BatchInitialStickerResult> {
  return (await prepareBatchOutputStickers(options)).commit();
}
