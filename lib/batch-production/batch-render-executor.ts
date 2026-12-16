import type Database from 'better-sqlite3';
import type { BatchTaskExecutor } from './executors.ts';
import { registerManagedFile, requireAccessContext } from '../media-core/access-context.ts';
import { withMediaResource } from '../media-core/media-resource-gate.ts';
import { prepareBatchOutputStickers, readBatchInitialStickerState } from './packaging.ts';
import { coverCanInitializeStickers, reserveInitialStickerSolve, scheduleInitialStickerWork } from './initial-sticker-work.ts';
import { parseInitialStickerTaskKey } from './render-task-key.ts';
import type { resolvePackagingAutoLayout } from '../media-core/packaging-auto-layout-service.ts';
import { publishSelectedBatchOutputs } from './phase-e.ts';
import {
  discardBatchCoverRenderResult,
  discardBatchRenderResult,
  renderBatchOutputCover,
  renderBatchOutputVersion,
  resolveBatchArrangementNarration,
  type BatchCoverRenderInput,
  type BatchRenderInput,
  type BatchRenderNarrationInput,
} from './batch-renderer.ts';

export interface BatchRenderExecutorOptions {
  storageRoot?: string;
  dataRootPath?: string;
  renderRoot?: string;
  /** 整片渲染完成后是否自动发布为正式产物（默认开启；测试可显式关闭）。 */
  autoPublish?: boolean;
  resolveStickerLayout?: typeof resolvePackagingAutoLayout;
  /** Optional local narration seam. It must return an already prepared path + full fingerprint. */
  resolveNarration?: (input: {
    db: Database.Database;
    projectId: string;
    batchId: string;
    batchVersionId: string;
    planId: string;
    outputVersionId: string;
  }) => Promise<BatchRenderNarrationInput | undefined> | BatchRenderNarrationInput | undefined;
}

/**
 * Adapter for the existing scheduler. The task target is always an
 * output_version or output_version_cover; all lineage and source/LUT revalidation remains inside the
 * renderer module rather than being duplicated in the scheduler.
 */
export function createBatchRenderExecutor(options: BatchRenderExecutorOptions = {}): BatchTaskExecutor {
  return {
    workTypes: ['render'],
    async execute(context) {
      const { db, claim, signal } = context;
      if (claim.task.targetKind !== 'output_version' && claim.task.targetKind !== 'output_version_cover' && claim.task.targetKind !== 'output_version_stickers') {
        throw new Error('成片生产任务目标类型无效');
      }
      const task = db.prepare(`SELECT projectId, batchId, requestKey FROM batch_tasks WHERE id = ?`).get(claim.task.id) as { projectId: string; batchId: string; requestKey: string | null } | undefined;
      if (!task) throw new Error('正式渲染任务不存在');
      const lineage = db.prepare(`
        SELECT p.batchVersionId, p.id AS planId, o.id AS outputVersionId
        FROM batch_output_versions o
        JOIN batch_output_plans p ON p.id = o.planId
        JOIN batch_production_versions v ON v.id = p.batchVersionId
        WHERE o.id = ? AND v.batchId = ?
      `).get(claim.task.targetId, task.batchId) as { batchVersionId: string; planId: string; outputVersionId: string } | undefined;
      if (!lineage) throw new Error('正式渲染目标不属于任务批次谱系');

      // 旧自动分配版本可能缺少归属登记；重试时只沿真实计划谱系补齐。
      const access = requireAccessContext();
      if (access.kind === 'team') {
        access.assertAccess('batch_plan', lineage.planId, 'write');
        access.registerInheritedScope({
          resourceType: 'batch_output_version', resourceId: lineage.outputVersionId,
          parent: { resourceType: 'batch_plan', resourceId: lineage.planId },
        });
      }

      // 候选可能因取消、过期或契约变化被丢弃。文件与引用必须和任务成功一起提交，
      // 避免清理候选后留下指向缺失文件的 ready 记录，导致后续备份失败。
      const registerOutput = (absolutePath: string, mimeType: string) => registerManagedFile({
        absolutePath, mimeType,
        references: [
          { resourceType: 'batch_task', resourceId: claim.task.id, role: 'output' },
          { resourceType: 'batch_output_version', resourceId: lineage.outputVersionId, role: 'output' },
        ],
      });

      const stickerScope = { projectId: task.projectId, batchId: task.batchId, outputVersionId: lineage.outputVersionId };
      const prepareStickers = async () => {
        const stickers = await prepareBatchOutputStickers({
          db, outputVersionId: lineage.outputVersionId, signal, resolveLayout: options.resolveStickerLayout,
          reserveSolve: inputHash => reserveInitialStickerSolve(db, lineage.outputVersionId, inputHash, () => {
            context.reportProgress({ phase: 'initial_stickers', initialStickerInputHash: inputHash }, { persistImmediately: true });
            signal.throwIfAborted();
          }),
        });
        if (stickers.solveOutcome) context.reportProgress({
          phase: 'initial_stickers', initialStickerSolveOutcome: stickers.solveOutcome,
        }, { persistImmediately: true });
        return stickers;
      };
      if (claim.task.targetKind === 'output_version_stickers') {
        const key = parseInitialStickerTaskKey(task.requestKey);
        if (!key || key.outputVersionId !== lineage.outputVersionId) throw new Error('贴纸任务身份与成片不匹配');
        const state = readBatchInitialStickerState(db, lineage.outputVersionId);
        const stickers = state.status === 'pending' && state.inputHash === key.inputHash
          ? await withMediaResource(
            { taskId: claim.task.id, step: 'initial-stickers', wait: false, signal },
            prepareStickers,
          )
          : undefined;
        return { commit() {
          const initialStickers = stickers?.commit() ?? readBatchInitialStickerState(db, lineage.outputVersionId);
          if (initialStickers.status === 'skipped'
            || (initialStickers.status === 'pending' && initialStickers.inputHash !== key.inputHash)) {
            // 未能提交旧输入的结果。该输入再次有效时可以重新排队。
            db.prepare('UPDATE batch_tasks SET requestKey = NULL WHERE id = ?').run(claim.task.id);
          }
          scheduleInitialStickerWork(db, stickerScope, { result: initialStickers, slot: key.slot });
          return { resultJson: { initialStickers } };
        } };
      }

      if (claim.task.targetKind === 'output_version_cover') {
        const coverInput: BatchCoverRenderInput = {
          db,
          projectId: task.projectId,
          batchId: task.batchId,
          batchVersionId: lineage.batchVersionId,
          planId: lineage.planId,
          outputVersionId: lineage.outputVersionId,
          storageRoot: options.storageRoot,
          dataRootPath: options.dataRootPath,
          renderRoot: options.renderRoot,
          signal,
          onProgress: (progress) => context.reportProgress({
            phase: progress.phase,
            description: progress.description,
            completed: progress.completed ?? undefined,
            total: progress.total ?? undefined,
            percent: progress.percent,
          }),
        };
        const { stickers, result } = await withMediaResource(
          { taskId: claim.task.id, step: 'render-cover', wait: false, signal },
          async () => {
            const stickers = coverCanInitializeStickers(db, lineage.outputVersionId)
              ? await prepareStickers()
              : undefined;
            const result = await renderBatchOutputCover(coverInput);
            return { stickers, result };
          },
        );
        const resultJson = { ...result, coverAbsolutePath: undefined };
        return {
          resultJson,
          commit() {
            registerOutput(result.coverAbsolutePath, 'image/png');
            const initialStickers = stickers?.commit() ?? readBatchInitialStickerState(db, lineage.outputVersionId);
            scheduleInitialStickerWork(db, stickerScope, { result: initialStickers, slot: 0 });
            return { resultJson: { ...resultJson, initialStickers } };
          },
          discard: () => discardBatchCoverRenderResult(result),
        };
      }

      const narration = options.resolveNarration
        ? await options.resolveNarration({
            db, projectId: task.projectId, batchId: task.batchId,
            batchVersionId: lineage.batchVersionId, planId: lineage.planId, outputVersionId: lineage.outputVersionId,
          })
        : resolveNarrationFromArrangement(db, lineage.outputVersionId, lineage.planId, lineage.batchVersionId);
      const renderInput: BatchRenderInput = {
        db,
        projectId: task.projectId,
        batchId: task.batchId,
        batchVersionId: lineage.batchVersionId,
        planId: lineage.planId,
        outputVersionId: lineage.outputVersionId,
        storageRoot: options.storageRoot,
        dataRootPath: options.dataRootPath,
        renderRoot: options.renderRoot,
        narration,
        signal,
        onProgress: (progress) => context.reportProgress({
          phase: progress.phase,
          description: progress.description,
          completed: progress.completed ?? undefined,
          total: progress.total ?? undefined,
          percent: progress.percent,
        }),
      };
      const result = await withMediaResource(
        { taskId: claim.task.id, step: 'render-output', wait: false, signal },
        () => renderBatchOutputVersion(renderInput),
      );
      const resultJson = { ...result, videoAbsolutePath: undefined, coverAbsolutePath: undefined };
      return {
        resultJson,
        commit() {
          registerOutput(result.videoAbsolutePath, 'video/mp4');
          registerOutput(result.coverAbsolutePath, 'image/png');
          return { resultJson };
        },
        discard: () => discardBatchRenderResult(result),
        ...(options.autoPublish !== false && result.productionReady && task.batchId ? {
          afterSucceeded: async () => {
            const published = await publishSelectedBatchOutputs(
              db,
              task.projectId,
              task.batchId,
              [lineage.planId],
              {
                storageRoot: options.storageRoot,
                requireRenderContract: true,
                renderAttemptId: claim.attempt.id,
              },
            );
            const item = published.items[0];
            if (item.status === 'skipped') throw new Error(item.reason);
          },
        } : {}),
      };
    },
  };
}

/**
 * Default persisted narration seam. Only a storage-relative path is accepted;
 * browser-provided absolute paths are rejected before renderer invocation.
 * Priority: current arrangement seam first (already frozen into the version),
 * then the authoritative per-script-snapshot narration — so candidates created
 * by a later reallocation still render with the same verified voice.
 */
export function resolveNarrationFromArrangement(db: Database.Database, outputVersionId: string, planId?: string, batchVersionId?: string): BatchRenderNarrationInput | undefined {
  const row = db.prepare(`SELECT arrangementJson FROM batch_output_versions WHERE id = ?`).get(outputVersionId) as { arrangementJson: string } | undefined;
  if (!row) throw new Error('outputVersion 不存在');
  let arrangement: unknown;
  try { arrangement = JSON.parse(row.arrangementJson) as unknown; } catch { throw new Error('outputVersion arrangementJson 损坏'); }
  const value = arrangement && typeof arrangement === 'object' && !Array.isArray(arrangement)
    ? (arrangement as Record<string, unknown>).narration
    : undefined;
  const fromArrangement = resolveBatchArrangementNarration(value);
  if (fromArrangement || !planId || !batchVersionId) return fromArrangement;
  const stored = db.prepare(`
    SELECT narrationJson FROM batch_script_narrations
    WHERE scriptSnapshotId = (SELECT scriptSnapshotId FROM batch_output_plans WHERE id = ? AND batchVersionId = ?)
  `).get(planId, batchVersionId) as { narrationJson: string } | undefined;
  if (!stored) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(stored.narrationJson) as unknown; } catch { return undefined; }
  return resolveBatchArrangementNarration(parsed);
}

export const batchRenderExecutor = createBatchRenderExecutor();
export const batchRendererExecutor = batchRenderExecutor;
