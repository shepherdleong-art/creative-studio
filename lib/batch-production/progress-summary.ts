import type { BatchTaskTargetKind, BatchTaskWorkType, BatchTaskView } from './tasks.ts';
import { canAutoRetrySemanticScore } from './semantic-score-policy.ts';

/** 分开展示可降级的语义匹配与真正的任务错误，不改任务的重试/审计状态。 */
export function batchSemanticProgress(
  allTasks: readonly Pick<BatchTaskView, 'targetId' | 'status' | 'attemptCount' | 'attempts'>[],
  allocated: boolean,
  snapshots: readonly { id: string }[] = [],
  allocationReport?: unknown,
): { status: 'waiting' | 'running' | 'done' | 'warning' | 'failed'; detail?: string; percent?: number } {
  const numbers = new Map(snapshots.map(({ id }, index) => [id, index + 1]));
  const tasks = numbers.size ? allTasks.filter(task => numbers.has(task.targetId)) : allTasks;
  if (!tasks.length) return { status: 'waiting' };
  const succeeded = tasks.filter(task => task.status === 'succeeded').length;
  const failed = tasks.filter(task => task.status === 'failed');
  const unknown = failed.filter(task => task.attempts.at(-1)?.errorCode === 'llm_execution_unknown');
  const fallback = failed.filter(task => task.attempts.at(-1)?.errorCode === 'semantic_fallback');
  if (tasks.some(task => task.status === 'running' || task.status === 'queued')) {
    return { status: 'running', detail: `${succeeded}/${tasks.length}，匹配或重试中`, percent: succeeded / tasks.length };
  }
  if (failed.length > fallback.length + unknown.length) return { status: 'failed', detail: '匹配任务异常，请查看日志' };
  if (!allocated && fallback.some(task => canAutoRetrySemanticScore(task.attempts))) {
    return { status: 'waiting', detail: 'AI 匹配暂不可用，等待自动重试' };
  }
  // 分配报告记录的是当时实际使用的评分，优先于后来重试的结果。旧报告按任务兼容。
  const ids = new Set(failed.map(task => task.targetId));
  if (allocated && allocationReport && typeof allocationReport === 'object'
    && 'outputs' in allocationReport && Array.isArray(allocationReport.outputs)) {
    const matrix = new Map<string, boolean>();
    for (const output of allocationReport.outputs) {
      if (typeof output?.scriptSnapshotId !== 'string' || typeof output.semanticMatrixUsed !== 'boolean') continue;
      const id = output.scriptSnapshotId;
      matrix.set(id, matrix.get(id) !== false && output.semanticMatrixUsed);
    }
    for (const [id, used] of matrix) {
      if (used) ids.delete(id);
      else if (numbers.has(id)) ids.add(id);
    }
  }
  if (ids.size || unknown.length) {
    const affected = [...ids].map(id => numbers.get(id)).filter(n => n !== undefined).sort((a, b) => a - b);
    const label = affected.length === ids.size ? `脚本 ${affected.join('、')} ` : `${ids.size} 份脚本`;
    const detail = ids.size ? `${label}${allocated ? '已' : '将'}使用关键词匹配` : '已复用语义评分';
    return { status: 'warning', detail: detail + (unknown.length ? '，AI 结果待核对' : '，生产可继续'), percent: 1 };
  }
  if (tasks.some(task => task.status === 'cancelled')) {
    return { status: 'waiting', detail: '匹配尚未完成' };
  }
  return { status: 'done', detail: failed.length ? '已复用语义评分' : `${succeeded}/${tasks.length}`, percent: 1 };
}

/** 计划卡在确认输入时就存在；只有分配结果或实际成片版本才能证明已配画面。 */
export function batchAllocationProgress(
  tasks: readonly Pick<BatchTaskView, 'workType' | 'status'>[],
  workspace: { allocationReport: unknown; cards: readonly { versionId: string | null }[] } | null,
): { status: 'waiting' | 'running' | 'done' | 'failed'; detail?: string } {
  const active = (workType: BatchTaskWorkType) => tasks.some(task => (
    task.workType === workType && (task.status === 'queued' || task.status === 'running')
  ));
  if (active('semantic_score')) return { status: 'waiting', detail: '等待画面语义匹配完成' };
  if (active('narration')) return { status: 'waiting', detail: '等待口播完成' };
  const report = workspace?.allocationReport;
  if (report && typeof report === 'object' && 'status' in report && report.status === 'blocked') {
    return { status: 'failed', detail: '素材不足或分配受阻，请查看成片提示' };
  }
  if (report != null || (workspace && workspace.cards.length > 0 && workspace.cards.every(card => card.versionId))) {
    return { status: 'done' };
  }
  if (!tasks.some(task => task.workType === 'narration')) {
    return { status: 'waiting', detail: '等待口播完成' };
  }
  // 口播失败仍允许后端继续分配静音预览；失败归口播阶段展示。
  return { status: 'running' };
}

export interface BatchRenderTaskLike {
  workType: BatchTaskWorkType;
  targetKind: BatchTaskTargetKind;
}

export interface BatchRenderTaskGroups<T extends BatchRenderTaskLike> {
  /** 第 2 步用于检查页封面墙的独立封面任务。 */
  cover: T[];
  /** 第 4 步正式导出才创建的整片渲染任务。 */
  full: T[];
}

/**
 * 任务表把封面和整片都记作 workType=render，展示层不能只按 workType 统计。
 * 只接受当前两个正式渲染目标，历史隔离任务不应混进用户进度。
 */
export function splitBatchRenderTasks<T extends BatchRenderTaskLike>(
  tasks: readonly T[],
): BatchRenderTaskGroups<T> {
  const cover: T[] = [];
  const full: T[] = [];
  for (const task of tasks) {
    if (task.workType !== 'render') continue;
    if (task.targetKind === 'output_version_cover') cover.push(task);
    else if (task.targetKind === 'output_version') full.push(task);
  }
  return { cover, full };
}

/** 实际整片渲染区间的并集：排除准备、审片、排队和重试之间的空闲。 */
export function batchExportElapsedSec(tasks: readonly BatchTaskView[], nowMs: number): number {
  const intervals = splitBatchRenderTasks(tasks).full.flatMap(task => task.attempts.flatMap(attempt => {
    const start = Date.parse(attempt.startedAt);
    const end = attempt.finishedAt
      ? Date.parse(attempt.finishedAt)
      : attempt.status === 'running' && task.status === 'running' ? nowMs : NaN;
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? [{ start, end }] : [];
  })).sort((a, b) => a.start - b.start);
  let elapsedMs = 0;
  let previousEnd = -Infinity;
  for (const { start, end } of intervals) {
    elapsedMs += Math.max(0, end - Math.max(start, previousEnd));
    previousEnd = Math.max(previousEnd, end);
  }
  return Math.floor(elapsedMs / 1000);
}
