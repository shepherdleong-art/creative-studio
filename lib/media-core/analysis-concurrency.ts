import { setTimeout } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { isExecutionDeferredError } from './execution/waiting.ts';

/** 素材分析专用；不改变渲染、TTS、转码或供应商名额池。 */
export const MATERIAL_ANALYSIS_CONCURRENCY = 4;

/** 保持输入顺序；失败/取消后停止取新项，排空已启动任务再返回。 */
export async function mapAnalysisMaterials<T, R>(
  items: readonly T[],
  analyze: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let cursor = 0;
  let failure: unknown;
  let failed = false;
  const results: R[] = new Array(items.length);
  try {
    await Promise.all(Array.from({ length: Math.min(MATERIAL_ANALYSIS_CONCURRENCY, items.length) }, async () => {
      while (!failed && !controller.signal.aborted && cursor < items.length) {
        const index = cursor++;
        try {
          results[index] = await analyze(items[index], index, controller.signal);
        } catch (error) {
          if (!failed) { failed = true; failure = error; }
          // 单项失败只停止领取新素材。已提交的模型调用继续收结果，避免把成功调用
          // 一并取消成 maybe_sent/unknown；用户取消或停机仍由外部 signal 中断。
        }
      }
    }));
    signal?.throwIfAborted();
    if (failed) throw failure;
    return results;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

const NON_TRANSIENT_WAIT_REASONS = new Set([
  'maintenance',
  'actor_disabled',
  'actor_paused',
  'scope_forbidden',
  'model_forbidden',
  'pool_missing',
  'pool_disabled',
  'pricing_required',
  'currency_mismatch',
  'cost_unknown',
  'monthly_budget',
]);

const DEFAULT_ADMISSION_WAIT_TIMEOUT_MS = 300_000;

/** 与 facade.admit 的写事务互斥。已获准的调用继续收结果，只有尚无 attempt 的前台操作可撤回。 */
export function withdrawWaitingAnalysisRefresh(db: Database.Database, actorId: string, videoJobId: string, refreshAttemptId: string): boolean {
  const key = `llm/video-analysis:${videoJobId}/analyze:1/${refreshAttemptId}`;
  return db.transaction(() => {
    const row = db.prepare('SELECT id, currentAttemptId FROM execution_operations WHERE actorId=? AND operationKey=? AND businessAttemptId=?')
      .get(actorId, key, refreshAttemptId) as { id: string; currentAttemptId: string | null } | undefined;
    if (!row) return true;
    if (row.currentAttemptId) return false;
    db.prepare(`UPDATE execution_operations SET status='failed', waitReason='stage_canceled', waitDetail=NULL, updatedAt=?
      WHERE id=? AND status IN ('pending','deferred') AND currentAttemptId IS NULL`).run(new Date().toISOString(), row.id);
    return true;
  }).immediate();
}

/** 后台 prepare 原位等待；只有显式 refresh 传入前台等待上限。 */
export async function waitForAnalysisAdmission<T>(
  operation: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  options?: { maxWaitMs?: number; withdrawIfWaiting?: () => boolean },
): Promise<T> {
  const maxWaitMs = options?.maxWaitMs ?? DEFAULT_ADMISSION_WAIT_TIMEOUT_MS;
  const budget = Number.isFinite(maxWaitMs) ? Math.max(0, maxWaitMs) : DEFAULT_ADMISSION_WAIT_TIMEOUT_MS;
  let deadline = options ? Date.now() + budget : Infinity;
  const expiry = new AbortController();
  const requestSignal = options ? AbortSignal.any(signal ? [signal, expiry.signal] : [expiry.signal]) : signal;
  const abandoned = options?.withdrawIfWaiting ? new Promise<never>((_, reject) => {
    expiry.signal.addEventListener('abort', () => reject(expiry.signal.reason), { once: true });
  }) : undefined;
  let deferred: unknown;
  function stopWaiting(reason: unknown) {
    if (expiry.signal.aborted) return;
    try {
      if (options?.withdrawIfWaiting?.() === false) { deadline = Infinity; return; }
    } catch (error) { reason = error; }
    expiry.abort(reason);
  }
  const onDeadline = () => stopWaiting(deferred ?? new Error('重新分析等待执行名额超时'));
  const onAbort = () => stopWaiting(signal?.reason);
  // completeJson 也可能正在执行其他请求的 grant，撤回不能只依赖它先返回 deferred。
  const timer = options?.withdrawIfWaiting ? globalThis.setTimeout(onDeadline, budget) : undefined;
  if (options?.withdrawIfWaiting) signal?.addEventListener('abort', onAbort, { once: true });
  async function poll() {
    for (;;) {
      requestSignal?.throwIfAborted();
      try { return await operation(requestSignal); }
      catch (error) {
        if (!isExecutionDeferredError(error)) throw error;
        deferred = error;
        const waitReason = (error as { waitReason?: unknown }).waitReason;
        if (deadline !== Infinity && typeof waitReason === 'string' && NON_TRANSIENT_WAIT_REASONS.has(waitReason)) stopWaiting(error);
        if (Date.now() >= deadline) onDeadline();
        requestSignal?.throwIfAborted();
        await setTimeout(Math.min(1_000, deadline - Date.now()), undefined, { signal: requestSignal });
        if (Date.now() >= deadline) onDeadline();
      }
    }
  }
  try {
    return await (abandoned ? Promise.race([abandoned, poll()]) : poll());
  } catch (error) {
    if (!expiry.signal.aborted) options?.withdrawIfWaiting?.();
    requestSignal?.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
