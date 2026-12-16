import type Database from 'better-sqlite3';
import { applyBatchOutputClipEdit, type BatchOutputClipEdit, type BatchOutputClipEditResult } from './output-arrangement.ts';
import { resolveCoverContract, resolveCoverContractHash } from './cover-contract.ts';
import { scheduleRenderAfterCoverChange } from './phase-e.ts';
import { buildCoverRenderTaskRequestKey } from './render-task-key.ts';
import { scheduleInitialStickerWork } from './initial-sticker-work.ts';
import { BatchDomainError } from './errors.ts';
import { writeLog } from '../logger.ts';

interface EditingOptions {
  wakeScheduler?: () => void | Promise<void>;
  log?: typeof writeLog;
}

async function defaultWakeScheduler() {
  const { ensureBatchSchedulerStarted } = await import('./bootstrap.ts');
  ensureBatchSchedulerStarted();
}

function coverHash(db: Database.Database, outputVersionId: string | null): string | null {
  if (!outputVersionId) return null;
  try { return resolveCoverContractHash(db, outputVersionId); }
  catch { return null; } // 旧数据无法解析契约时，沿用有画面变化就排封面的策略。
}

async function finishEdit(
  projectId: string, result: BatchOutputClipEditResult & { coverTaskId: string | null },
  queuedTaskId: string | null, options: EditingOptions,
) {
  if (queuedTaskId) {
    try { await (options.wakeScheduler ?? defaultWakeScheduler)(); }
    catch (error) {
      (options.log ?? writeLog)({
        projectId,
        jobId: queuedTaskId,
        level: 'error',
        message: '[批量生产] 修改已保存，生产任务已排队，但调度器唤醒失败：' + (error instanceof Error ? error.message : String(error)),
      });
      throw new BatchDomainError('conflict', '修改已保存，生产任务已排队，但调度器启动失败');
    }
  }
  return result;
}

/** 编辑和后续工作原子保存。封面只随冻结契约变化，整片仍由导出安排。 */
export async function editBatchOutput(
  db: Database.Database, projectId: string, batchId: string, planId: string,
  edit: BatchOutputClipEdit, options: EditingOptions = {},
) {
  let logPackagingSwitch: (() => void) | undefined;
  const { result, coverTaskId, stickerTaskId } = db.transaction(() => {
    const plan = db.prepare('SELECT currentVersionId FROM batch_output_plans WHERE id=?')
      .get(planId) as { currentVersionId: string | null } | undefined;
    const before = coverHash(db, plan?.currentVersionId ?? null);
    const result = applyBatchOutputClipEdit(db, projectId, batchId, planId, edit, log => { logPackagingSwitch = log; });
    let coverTaskId: string | null = null;
    let stickerTaskId: string | null = null;
    if (result.changed && result.visualChanged) {
      const after = coverHash(db, result.outputVersionId);
      if (before === null || after === null || before !== after) {
        coverTaskId = scheduleRenderAfterCoverChange(db, projectId, batchId, planId);
      } else {
        // 当前封面任务若仍在途，将在成功事务内接续布局。
        const activeCover = db.prepare(
          "SELECT 1 FROM batch_tasks WHERE projectId = ? AND requestKey = ? AND status IN ('queued','running') AND expectedState = 'running'",
        ).get(projectId, buildCoverRenderTaskRequestKey(result.outputVersionId, after));
        if (!activeCover) stickerTaskId = scheduleInitialStickerWork(db, { projectId, batchId, outputVersionId: result.outputVersionId });
      }
    }
    return { result, coverTaskId, stickerTaskId };
  }).immediate();
  logPackagingSwitch?.();
  return finishEdit(projectId, { ...result, coverTaskId }, coverTaskId ?? stickerTaskId, options);
}

/** 旧换封面入口：只换抽帧时间；无变化请求仍确保同契约封面任务存在并唤醒。 */
export async function changeBatchOutputCoverFrame(
  db: Database.Database, projectId: string, batchId: string, planId: string,
  timeUs: number, options: EditingOptions = {},
) {
  const committed = db.transaction(() => {
    const plan = db.prepare(
      'SELECT p.currentVersionId FROM batch_output_plans p '
      + 'JOIN batch_production_versions v ON v.id = p.batchVersionId '
      + 'JOIN batch_productions b ON b.id = v.batchId '
      + 'WHERE p.id = ? AND b.id = ? AND b.projectId = ? AND b.deletedAt IS NULL',
    ).get(planId, batchId, projectId) as { currentVersionId: string | null } | undefined;
    if (!plan?.currentVersionId) return null;
    const cover = resolveCoverContract(db, plan.currentVersionId);
    const result = applyBatchOutputClipEdit(db, projectId, batchId, planId, { type: 'set_cover', assetId: cover.assetId, timeUs });
    return { ...result, coverTaskId: scheduleRenderAfterCoverChange(db, projectId, batchId, planId) };
  }).immediate();
  return committed && finishEdit(projectId, committed, committed.coverTaskId, options);
}
