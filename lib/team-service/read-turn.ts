import type { TeamRouteCategory } from './route-policy.ts';

// Limit foreground work per event-loop turn. A burst of synchronous SQLite
// projections must leave poll/check turns for static assets and video streams.
// Only continuations are queued: authorization/results are never cached, and an
// admitted request does not hold a slot while awaiting external or filesystem I/O.
export type TeamReadPriority = 'lightweight' | 'heavy';

export interface TeamReadTurnOptions {
  signal?: AbortSignal;
  category?: TeamRouteCategory;
  priority?: TeamReadPriority;
}

export interface TeamReadTurnDiagnostic {
  category: TeamRouteCategory;
  priority: TeamReadPriority;
  count: number;
  avgWaitMs: number;
  p95WaitMs: number;
  maxWaitMs: number;
}

interface ResolvedTeamReadTurnOptions {
  signal: AbortSignal | undefined;
  category: TeamRouteCategory;
  priority: TeamReadPriority;
}

/** A heavy read can be skipped at most this many times before it must run. */
export const TEAM_READ_TURN_STARVATION_LIMIT = 8;
const DIAGNOSTIC_INTERVAL_MS = 30_000;
const FOREGROUND_BUDGET_MS = 5;
const MAX_READS_PER_TURN = 4;
const LATENCY_BUCKETS_MS = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, Infinity] as const;

interface Entry {
  finish: (admitted: boolean) => void;
  signal?: AbortSignal;
  cancel: () => void;
  category: TeamRouteCategory;
  priority: TeamReadPriority;
  startedAt: number;
  settled: boolean;
}

interface Metric {
  count: number;
  totalWaitMs: number;
  maxWaitMs: number;
  histogram: number[];
}

interface ReadTurns {
  waiting: Record<TeamReadPriority, Entry[]>;
  scheduled: boolean;
  consecutiveLightweight: number;
  metrics: Map<string, Metric>;
  diagnosticTimer?: ReturnType<typeof setInterval>;
}

const key = Symbol.for('creative-studio.team-read-turns');
function state(): ReadTurns {
  const registry = globalThis as unknown as Record<symbol, ReadTurns | undefined>;
  let turns = registry[key];
  if (!turns) {
    turns = {
      waiting: { lightweight: [], heavy: [] },
      scheduled: false,
      consecutiveLightweight: 0,
      metrics: new Map(),
    };
    registry[key] = turns;
  }
  // Next development reloads can retain the pre-priority module state.
  const legacyWaiting = (turns as unknown as { waiting: Entry[] | Record<TeamReadPriority, Entry[]> }).waiting;
  if (Array.isArray(legacyWaiting)) {
    turns.waiting = { lightweight: [], heavy: legacyWaiting };
    turns.consecutiveLightweight = 0;
    turns.metrics = new Map();
  }
  return turns;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function latencyBucket(waitMs: number): number {
  const index = LATENCY_BUCKETS_MS.findIndex((limit) => waitMs <= limit);
  return index >= 0 ? index : LATENCY_BUCKETS_MS.length - 1;
}

function percentile95(metric: Metric): number {
  if (metric.count === 0) return 0;
  const target = Math.ceil(metric.count * 0.95);
  let seen = 0;
  for (let index = 0; index < metric.histogram.length; index += 1) {
    seen += metric.histogram[index]!;
    if (seen < target) continue;
    const upper = LATENCY_BUCKETS_MS[index]!;
    return Math.min(upper, metric.maxWaitMs);
  }
  return metric.maxWaitMs;
}

function diagnosticsSnapshot(turns: ReadTurns): TeamReadTurnDiagnostic[] {
  return [...turns.metrics.entries()]
    .map(([metricKey, metric]) => {
      const separator = metricKey.indexOf(':');
      return {
        category: metricKey.slice(0, separator) as TeamRouteCategory,
        priority: metricKey.slice(separator + 1) as TeamReadPriority,
        count: metric.count,
        avgWaitMs: roundMs(metric.totalWaitMs / metric.count),
        p95WaitMs: roundMs(percentile95(metric)),
        maxWaitMs: roundMs(metric.maxWaitMs),
      };
    })
    .sort((left, right) => left.category.localeCompare(right.category)
      || left.priority.localeCompare(right.priority));
}

function ensureDiagnosticTimer(turns: ReadTurns): void {
  if (turns.diagnosticTimer) return;
  turns.diagnosticTimer = setInterval(() => { flushTeamReadTurnDiagnostics(); }, DIAGNOSTIC_INTERVAL_MS);
  turns.diagnosticTimer.unref();
}

function recordWait(turns: ReadTurns, entry: Entry, completedAt: number): void {
  const waitMs = Math.max(0, completedAt - entry.startedAt);
  const metricKey = `${entry.category}:${entry.priority}`;
  let metric = turns.metrics.get(metricKey);
  if (!metric) {
    metric = { count: 0, totalWaitMs: 0, maxWaitMs: 0, histogram: new Array(LATENCY_BUCKETS_MS.length).fill(0) };
    turns.metrics.set(metricKey, metric);
  }
  metric.count += 1;
  metric.totalWaitMs += waitMs;
  metric.maxWaitMs = Math.max(metric.maxWaitMs, waitMs);
  metric.histogram[latencyBucket(waitMs)]! += 1;
  ensureDiagnosticTimer(turns);
}

function settle(turns: ReadTurns, entry: Entry, admitted: boolean): void {
  if (entry.settled) return;
  entry.settled = true;
  entry.signal?.removeEventListener('abort', entry.cancel);
  recordWait(turns, entry, performance.now());
  entry.finish(admitted);
}

function nextEntry(turns: ReadTurns): Entry | undefined {
  const lightweight = turns.waiting.lightweight[0];
  const heavy = turns.waiting.heavy[0];
  if (!lightweight) {
    turns.consecutiveLightweight = 0;
    return turns.waiting.heavy.shift();
  }
  if (!heavy) return turns.waiting.lightweight.shift();
  if (turns.consecutiveLightweight >= TEAM_READ_TURN_STARVATION_LIMIT - 1) {
    turns.consecutiveLightweight = 0;
    return turns.waiting.heavy.shift();
  }
  turns.consecutiveLightweight += 1;
  return turns.waiting.lightweight.shift();
}

function schedule(turns: ReadTurns): void {
  if (turns.scheduled) return;
  if (turns.waiting.lightweight.length === 0 && turns.waiting.heavy.length === 0) return;
  turns.scheduled = true;
  setImmediate(() => {
    const deadline = performance.now() + FOREGROUND_BUDGET_MS;
    let admitted = 0;
    const step = () => {
      if (admitted < MAX_READS_PER_TURN && (admitted === 0 || performance.now() < deadline)) {
        const entry = nextEntry(turns);
        if (entry) {
          settle(turns, entry, true);
          admitted++;
          // 先让刚唤醒的请求做同步部分，再决定是否还有时间接下一项。
          queueMicrotask(step);
          return;
        }
      }
      turns.scheduled = false;
      schedule(turns);
    };
    step();
  });
}

function optionsFor(input?: AbortSignal | TeamReadTurnOptions): ResolvedTeamReadTurnOptions {
  if (!input) return { signal: undefined, category: 'resource', priority: 'heavy' };
  if (typeof (input as AbortSignal).addEventListener === 'function') {
    return { signal: input as AbortSignal, category: 'resource', priority: 'heavy' };
  }
  const options = input as TeamReadTurnOptions;
  return {
    signal: options.signal,
    category: options.category ?? 'resource',
    priority: options.priority ?? 'heavy',
  };
}

export function waitForTeamReadTurn(input?: AbortSignal | TeamReadTurnOptions): Promise<boolean> {
  const options = optionsFor(input);
  if (options.signal?.aborted) return Promise.resolve(false);
  const turns = state();
  return new Promise(resolve => {
    const entry: Entry = {
      finish: resolve,
      signal: options.signal,
      cancel: () => {
        const waiting = turns.waiting[entry.priority];
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        if (entry.priority === 'heavy' && turns.waiting.heavy.length === 0) {
          turns.consecutiveLightweight = 0;
        }
        settle(turns, entry, false);
      },
      category: options.category,
      priority: options.priority,
      startedAt: performance.now(),
      settled: false,
    };
    turns.waiting[entry.priority].push(entry);
    options.signal?.addEventListener('abort', entry.cancel, { once: true });
    schedule(turns);
  });
}

/**
 * Emit the accumulated wait samples as category-level diagnostics and reset the
 * counters. This intentionally contains no route ids, resource ids or actors.
 */
export function flushTeamReadTurnDiagnostics(): TeamReadTurnDiagnostic[] {
  const turns = state();
  const diagnostics = diagnosticsSnapshot(turns);
  turns.metrics.clear();
  for (const diagnostic of diagnostics) {
    console.info(`[team-read-turn] ${JSON.stringify(diagnostic)}`);
  }
  return diagnostics;
}
