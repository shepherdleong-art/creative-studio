import type Database from 'better-sqlite3';
import { batchPackagingLayoutInput, readBatchInitialStickerState, type BatchInitialStickerResult } from './packaging.ts';
import { packagingAutoLayoutInputHash } from '../media-core/packaging-auto-layout-service.ts';
import { parsePackagingConfig } from '../media-core/packaging-vars.ts';
import { FINAL_EDIT_FPS } from '../media-core/render-contract.ts';
import { STICKER_AUTO_MIN_BODY_FRAMES } from '../media-core/packaging-stickers.ts';
import { resolveCoverContractHash } from './cover-contract.ts';
import { buildCoverRenderTaskRequestKey } from './render-task-key.ts';
import { BatchDomainError } from './errors.ts';
import { createBatchTask, type BatchTaskStatus } from './tasks.ts';

interface StickerTaskScope {
  projectId: string;
  batchId: string;
  outputVersionId: string;
}

function requestKey(outputVersionId: string, inputHash: string, slot: 1 | 2): string {
  return ['initial_stickers', outputVersionId, inputHash, slot].join(':');
}

function readStickerTasks(db: Database.Database, outputVersionId: string, inputHash: string) {
  return db.prepare(
    "SELECT t.status, t.expectedState, json_extract(a.resultJson, '$.initialStickers.retryable') AS retryable "
    + 'FROM batch_tasks t LEFT JOIN batch_task_attempts a ON a.taskId = t.id AND a.attemptNumber = t.attemptCount '
    + 'WHERE t.targetId = ? AND t.requestKey IN (?, ?)',
  ).all(outputVersionId, requestKey(outputVersionId, inputHash, 1), requestKey(outputVersionId, inputHash, 2)) as Array<{ status: BatchTaskStatus; expectedState: string; retryable: number | null }>;
}

function stickerSolveBudget(db: Database.Database, outputVersionId: string, inputHash: string) {
  return db.prepare(
    "SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE a.status = 'running') AS active "
    + 'FROM batch_task_attempts a JOIN batch_tasks t ON t.id = a.taskId '
    + "WHERE t.targetId = ? AND t.targetKind IN ('output_version_cover', 'output_version_stickers') "
    + "AND ((json_extract(a.progressJson, '$.initialStickerInputHash') = ? "
    + "AND NOT (COALESCE(json_extract(a.progressJson, '$.initialStickerCoverSuperseded'), 0) = 1 "
    + "AND COALESCE(json_extract(a.progressJson, '$.initialStickerSolveOutcome'), '') = 'resolved')) "
    + "OR (a.status = 'succeeded' AND json_extract(a.resultJson, '$.initialStickers.status') = 'failed' "
    + "AND json_extract(a.resultJson, '$.initialStickers.inputHash') = ?))",
  ).get(outputVersionId, inputHash, inputHash) as { count: number; active: number };
}

export function reserveInitialStickerSolve(
  db: Database.Database, outputVersionId: string, inputHash: string, checkpoint: () => void,
): boolean {
  return db.transaction(() => {
    // 检查和落盘在同一写锁内，换帧的新封面不能抢占同一输入的补试名额。
    const budget = stickerSolveBudget(db, outputVersionId, inputHash);
    if (budget.active || budget.count >= 2 || readPriorSolveFailure(db, outputVersionId, inputHash) === false) return false;
    checkpoint();
    return true;
  }).immediate();
}

function readPriorSolveFailure(db: Database.Database, outputVersionId: string, inputHash: string): boolean | undefined {
  const row = db.prepare(
    `SELECT MIN(CASE
      WHEN a.status = 'succeeded' AND json_extract(a.resultJson, '$.initialStickers.status') = 'failed'
        AND json_extract(a.resultJson, '$.initialStickers.inputHash') = @inputHash
        THEN json_extract(a.resultJson, '$.initialStickers.retryable')
      WHEN a.status = 'interrupted'
        AND json_extract(a.progressJson, '$.initialStickerInputHash') = @inputHash
        THEN CASE json_extract(a.progressJson, '$.initialStickerSolveOutcome')
          WHEN 'retryable_failure' THEN 1 WHEN 'infeasible' THEN 0 END
      END) AS retryable
    FROM batch_tasks t JOIN batch_task_attempts a ON a.taskId = t.id
    WHERE t.targetId = @outputVersionId AND (t.targetKind = 'output_version_cover'
      OR (t.targetKind = 'output_version_stickers' AND a.status = 'interrupted'))`,
  ).get({ outputVersionId, inputHash }) as { retryable: number | null };
  return row.retryable === null ? undefined : row.retryable === 1;
}

export function coverCanInitializeStickers(db: Database.Database, outputVersionId: string): boolean {
  const state = readBatchInitialStickerState(db, outputVersionId);
  return state.status === 'pending'
    && readStickerTasks(db, outputVersionId, state.inputHash).length === 0
    && readPriorSolveFailure(db, outputVersionId, state.inputHash) === undefined;
}

export type BatchStickerRecovery = {
  status: 'waiting' | 'completed' | 'unneeded' | 'manual';
  reason?: 'disabled' | 'short' | 'handled' | 'paused' | 'stopped' | 'reviewed' | 'missing' | 'failed' | 'infeasible' | 'stale';
  action?: 'recover_initial_stickers' | 'revalidate_packaging_layout';
};

export function assertStickerContentCanChange(arrangement: Record<string, unknown>, initialOnly: boolean): void {
  const decision = (arrangement.review as { decision?: unknown } | undefined)?.decision;
  if (decision === 'approved' || decision === 'cancelled') throw new BatchDomainError('conflict', '请先将成片标为返工，再布置贴纸');
  if (initialOnly && (arrangement.initialStickerIntent === 'handled'
    || (arrangement.packaging as { stickers?: unknown } | undefined)?.stickers !== undefined)) {
    throw new BatchDomainError('conflict', '当前成片已明确设置贴纸，请保留现有内容或更新布局');
  }
}

export function readBatchStickerRecovery(
  db: Database.Database, outputVersionId: string, arrangement: Record<string, unknown>,
  controlState: 'running' | 'paused' | 'stopped',
): BatchStickerRecovery {
  const config = parsePackagingConfig(arrangement.packaging);
  if (!config.enabled) return { status: 'unneeded', reason: 'disabled' };
  if (controlState === 'stopped') return { status: 'unneeded', reason: 'stopped' };
  let input: ReturnType<typeof batchPackagingLayoutInput>;
  try { input = batchPackagingLayoutInput(arrangement, config); }
  catch (error) {
    if (error instanceof BatchDomainError) return { status: 'unneeded', reason: 'short' };
    throw error;
  }
  const rawPackaging = arrangement.packaging as { stickers?: unknown } | undefined;
  const handled = rawPackaging?.stickers !== undefined || arrangement.initialStickerIntent === 'handled';
  const short = Math.floor((input.totalSec - input.coverSec) * FINAL_EDIT_FPS + 1e-6) < STICKER_AUTO_MIN_BODY_FRAMES;
  const decision = (arrangement.review as { decision?: unknown } | undefined)?.decision;
  const reviewed = decision === 'approved' || decision === 'cancelled';
  // v2 标题也依赖冻结资源。无需首次贴纸的成片可单独补布局，不改变内容或审核。
  if ((config.stickers?.length || handled || short || reviewed) && config.layoutRuntimeBundleVersion === 2
    && (config.layoutResolution?.status !== 'resolved'
      || config.layoutResolution.inputHash !== packagingAutoLayoutInputHash(input))) {
    return { status: 'manual', reason: reviewed && !config.stickers?.length ? 'reviewed' : 'stale',
      ...(controlState === 'running' ? { action: 'revalidate_packaging_layout' } : {}) };
  }
  if (config.stickers?.length) return { status: 'completed' };
  if (handled) return { status: 'unneeded', reason: 'handled' };
  if (short) return { status: 'unneeded', reason: 'short' };
  if (controlState === 'paused') return { status: 'waiting', reason: 'paused' };
  if (reviewed) return { status: 'manual', reason: 'reviewed' };
  const state = readBatchInitialStickerState(db, outputVersionId);
  const manual = { status: 'manual', action: 'recover_initial_stickers', reason: 'missing' } as const;
  if (state.status !== 'pending') return manual;

  const tasks = readStickerTasks(db, outputVersionId, state.inputHash);
  if (tasks.some(task => (task.status === 'queued' || task.status === 'running') && task.expectedState !== 'stopped')) {
    return { status: 'waiting', ...(tasks.every(task => task.expectedState !== 'running') ? { reason: 'paused' } : {}) };
  }
  const budget = stickerSolveBudget(db, outputVersionId, state.inputHash);
  if (budget.active) return { status: 'waiting' };
  const priorFailure = readPriorSolveFailure(db, outputVersionId, state.inputHash);
  if (tasks.some(task => task.retryable === 0) || priorFailure === false) return { ...manual, reason: 'infeasible' };
  if (tasks.length || priorFailure === true || budget.count >= 2) {
    return { ...manual, reason: 'failed' };
  }
  return hasActiveCurrentCover(db, outputVersionId) ? { status: 'waiting' } : manual;
}

export function hasActiveCurrentCover(db: Database.Database, outputVersionId: string): boolean {
  let currentCoverKey: string;
  try { currentCoverKey = buildCoverRenderTaskRequestKey(outputVersionId, resolveCoverContractHash(db, outputVersionId)); }
  catch { return false; /* 老成片没有可复用的封面契约，仍可显式恢复。 */ }
  return !!db.prepare(
    "SELECT 1 FROM batch_tasks WHERE targetId = ? AND requestKey = ? AND status IN ('queued','running') AND expectedState <> 'stopped'",
  ).get(outputVersionId, currentCoverKey);
}

/** 仅由生产写入或任务成功事务调用。封面和布局记录各自保留，预算与工作进程无关。 */
export function scheduleInitialStickerWork(
  db: Database.Database,
  scope: StickerTaskScope,
  finished?: { result: BatchInitialStickerResult; slot: 0 | 1 | 2 },
): string | null {
  return db.transaction(() => {
    const state = readBatchInitialStickerState(db, scope.outputVersionId, { allowPaused: true });
    if (state.status !== 'pending') return null;
    const budget = stickerSolveBudget(db, scope.outputVersionId, state.inputHash);
    if (budget.count >= 2) return null;
    const result = finished?.result;
    const currentFailure = result?.status === 'failed' && result.inputHash === state.inputHash ? result : undefined;
    const tasks = readStickerTasks(db, scope.outputVersionId, state.inputHash);
    const priorFailure = readPriorSolveFailure(db, scope.outputVersionId, state.inputHash);

    // 失败回执在任务提交事务中接续补试，此时当前尝试仍是 running。
    if (budget.active && !currentFailure) return null;
    if (currentFailure && (!currentFailure.retryable || finished?.slot === 2)) return null;
    if (priorFailure === false || tasks.some(task => task.status === 'cancelled')) return null;
    if (tasks.length && !(currentFailure && finished?.slot === 1)) return null;
    const slot = currentFailure || priorFailure === true ? 2 : 1;
    return createBatchTask(db, scope.projectId, {
      batchId: scope.batchId,
      workType: 'render',
      targetKind: 'output_version_stickers',
      targetId: scope.outputVersionId,
      requestKey: requestKey(scope.outputVersionId, state.inputHash, slot),
    });
  }).immediate();
}
