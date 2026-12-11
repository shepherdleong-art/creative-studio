/**
 * 有界、逐条交付的审片详情加载；工作区轮询内容不变时复用结果。
 *
 * 修订按 planId 比较：只有安排内容（或当前可见曲库）变化的成片才重新读取，
 * 其他成片继续复用已加载详情。这样编辑 A 不会让 B/C 一起闪屏。
 */
export function createArrangementLoader<T>(options: {
  load(planId: string, signal: AbortSignal): Promise<T>;
  apply(planId: string, value: T, revision: string): void;
  concurrency?: number;
  /** 失败后的自动重试间隔；显式 refresh 不受此限制。 */
  retryDelayMs?: number;
  initial?: { revisions: Readonly<Record<string, string>>; planIds: readonly string[] };
}) {
  type Entry = { planId: string; revision: string; controller: AbortController };
  const limit = options.concurrency ?? 3;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid arrangement concurrency');
  const retryDelayMs = options.retryDelayMs ?? 2000;
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new Error('Invalid arrangement retry delay');
  const revisions: Record<string, string> = { ...options.initial?.revisions };
  let disposed = false, paused = false, active = 0;
  let plans: readonly string[] = [], queue: Entry[] = [];
  const pending = new Map<string, Entry>();
  const loaded = new Set<string>(options.initial?.planIds);
  const failedAt = new Map<string, number>();
  // Explicit edits await a fresh view for undo/redo. Keep those waiters across
  // background revision changes; only a current response may complete them.
  const refreshWaiters = new Map<string, Set<(value: T | null) => void>>();
  function resolveRefresh(planId: string, value: T | null) {
    const waiters = refreshWaiters.get(planId);
    refreshWaiters.delete(planId);
    for (const resolve of waiters ?? []) resolve(value);
  }

  function pump() {
    while (!disposed && !paused && active < limit && queue.length) {
      const entry = queue.shift()!;
      if (pending.get(entry.planId) !== entry) continue;
      active++;
      void options.load(entry.planId, entry.controller.signal).then(value => {
        if (disposed || revisions[entry.planId] !== entry.revision || pending.get(entry.planId) !== entry) return;
        loaded.add(entry.planId);
        failedAt.delete(entry.planId);
        options.apply(entry.planId, value, entry.revision);
        resolveRefresh(entry.planId, value);
      }).catch(() => {
        if (!disposed && revisions[entry.planId] === entry.revision && pending.get(entry.planId) === entry) {
          failedAt.set(entry.planId, Date.now());
          resolveRefresh(entry.planId, null);
        }
      }).finally(() => {
        if (pending.get(entry.planId) === entry) pending.delete(entry.planId);
        active--;
        pump();
      });
    }
  }

  function enqueue(planId: string): Entry {
    const old = pending.get(planId);
    if (old) return old;
    const entry = { planId, revision: revisions[planId] ?? '', controller: new AbortController() };
    pending.set(planId, entry);
    queue.push(entry);
    return entry;
  }

  function abortPending() {
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
    queue = [];
  }

  function invalidatePlan(planId: string) {
    const entry = pending.get(planId);
    if (entry) {
      entry.controller.abort();
      pending.delete(planId);
    }
    queue = queue.filter(item => item.planId !== planId);
    loaded.delete(planId);
    failedAt.delete(planId);
  }

  function removePlan(planId: string) {
    invalidatePlan(planId);
    delete revisions[planId];
    resolveRefresh(planId, null);
  }

  return {
    update(
      nextRevisions: Readonly<Record<string, string>>,
      nextPlans: readonly string[],
      priority: readonly string[] = [],
      force = false,
    ) {
      if (disposed) return;
      paused = false;
      const nextPlanSet = new Set(nextPlans);
      for (const planId of new Set([...Object.keys(revisions), ...nextPlanSet])) {
        if (!nextPlanSet.has(planId)) {
          removePlan(planId);
          continue;
        }
        const nextRevision = nextRevisions[planId] ?? '';
        if (force || revisions[planId] !== nextRevision) {
          revisions[planId] = nextRevision;
          invalidatePlan(planId);
        }
      }
      plans = nextPlans;
      for (const id of refreshWaiters.keys()) if (!plans.includes(id)) resolveRefresh(id, null);
      const order = [...new Set([...priority, ...plans])].filter(id => plans.includes(id));
      for (const id of order) {
        if (!loaded.has(id) && Date.now() - (failedAt.get(id) ?? 0) >= retryDelayMs) enqueue(id);
      }
      const rank = new Map(order.map((id, index) => [id, index]));
      queue.sort((a, b) => (rank.get(a.planId) ?? Infinity) - (rank.get(b.planId) ?? Infinity));
      pump();
    },
    async refresh(planId: string): Promise<T | null> {
      if (disposed || !plans.includes(planId)) return null;
      const old = pending.get(planId);
      if (old) { old.controller.abort(); pending.delete(planId); }
      loaded.delete(planId); failedAt.delete(planId);
      const promise = new Promise<T | null>(resolve => {
        const waiters = refreshWaiters.get(planId) ?? new Set<(value: T | null) => void>();
        waiters.add(resolve); refreshWaiters.set(planId, waiters);
      });
      const entry = enqueue(planId);
      queue = [entry, ...queue.filter(item => item !== entry)];
      pump();
      return promise;
    },
    pause() {
      paused = true;
      abortPending();
    },
    dispose() {
      disposed = true;
      abortPending();
      loaded.clear();
      failedAt.clear();
      for (const id of refreshWaiters.keys()) resolveRefresh(id, null);
    },
  };
}
