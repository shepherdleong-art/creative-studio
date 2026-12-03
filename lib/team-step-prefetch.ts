import type { TeamViewCache, TeamViewRead } from './team-view-cache.ts';

export const TEAM_STEP_PREFETCH_ORDER = ['storyboard', 'script', 'video', 'final-edit'] as const;
export const TEAM_STEP_PREFETCH_START_DELAY_MS = 120;
export const TEAM_STEP_PREFETCH_CONCURRENCY = 2;

export type TeamStepPrefetchStep = (typeof TEAM_STEP_PREFETCH_ORDER)[number];
export type TeamStepPrefetchPriority = 'idle' | 'hover';

interface PrefetchTask {
  controller: AbortController;
  priority: TeamStepPrefetchPriority;
  promise: Promise<boolean>;
  resolve: (value: boolean) => void;
  step: TeamStepPrefetchStep;
}

interface PrefetchOptions {
  cache: TeamViewCache;
  fetch?: typeof fetch;
  preferredShotSetId?: string;
  preferredVideoSetId?: string;
  projectId: string;
  scheduleIdle?: (run: () => void) => (() => void) | void;
  visited?: Iterable<TeamStepPrefetchStep>;
  preloadStep?: (step: TeamStepPrefetchStep) => Promise<unknown>;
}

interface ReadResult<T> {
  read: TeamViewRead;
  value: T;
}

interface ShotSetFirstDetail {
  initialDetail?: unknown;
  initialSetId?: string | null;
  sets?: Array<Record<string, unknown> & { id?: string; kind?: string }>;
}

interface VideoInitial {
  sets?: Array<Record<string, unknown> & { id?: string; kind?: string; name?: string; shotCount?: number }>;
}

interface WorkspaceProjection {
  tasks?: unknown[];
}

interface MixcutContext {
  currentShotSetId?: string | null;
}

export function scheduleTeamStepIdle(run: () => void): () => void {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    const handle = window.requestIdleCallback(run, { timeout: TEAM_STEP_PREFETCH_START_DELAY_MS * 2 + 10 });
    return () => window.cancelIdleCallback(handle);
  }
  const timer = globalThis.setTimeout(run, TEAM_STEP_PREFETCH_START_DELAY_MS);
  return () => globalThis.clearTimeout(timer);
}

/**
 * Project-scoped, read-only warmup for workbench steps.
 *
 * Every request owns a TeamViewCache read so a project removal, account change,
 * route invalidation, or newer read aborts the response before it can be cached.
 * The scheduler never mounts editors and never sends a non-GET request.
 */
export class TeamStepPrefetchController {
  private readonly cache: TeamViewCache;
  private readonly fetchImpl: typeof fetch;
  private readonly preferredShotSetId: string;
  private readonly preferredVideoSetId: string;
  private readonly projectId: string;
  private readonly scheduleIdle: (run: () => void) => (() => void) | void;
  private readonly preloadStep?: (step: TeamStepPrefetchStep) => Promise<unknown>;
  private readonly session: number;
  private readonly visited = new Set<TeamStepPrefetchStep>();
  private readonly idleQueue: TeamStepPrefetchStep[] = [];
  private readonly hoverQueue: TeamStepPrefetchStep[] = [];
  private readonly queued = new Map<TeamStepPrefetchStep, PrefetchTask>();
  private readonly inFlight = new Map<TeamStepPrefetchStep, PrefetchTask>();
  private readonly preloadedSteps = new Map<TeamStepPrefetchStep, Promise<boolean>>();
  private readonly reads = new Set<TeamViewRead>();
  private idleCancel: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private running = 0;
  private runningIdle = 0;

  constructor({
    cache,
    fetch: fetchImpl,
    preferredShotSetId = '',
    preferredVideoSetId = '',
    projectId,
    scheduleIdle = scheduleTeamStepIdle,
    visited = [],
    preloadStep,
  }: PrefetchOptions) {
    this.cache = cache;
    this.fetchImpl = fetchImpl ?? fetch;
    this.preferredShotSetId = preferredShotSetId;
    this.preferredVideoSetId = preferredVideoSetId;
    this.projectId = projectId;
    this.scheduleIdle = scheduleIdle;
    this.preloadStep = preloadStep;
    this.session = cache.generation();
    for (const step of visited) this.visited.add(step);
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    const cancel = this.scheduleIdle(() => {
      this.idleCancel = null;
      if (this.stopped) return;
      for (const step of TEAM_STEP_PREFETCH_ORDER) {
        void this.preloadStepModule(step);
        void this.prefetch(step, 'idle');
      }
    });
    this.idleCancel = typeof cancel === 'function' ? cancel : null;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (typeof this.idleCancel === 'function') this.idleCancel();
    this.idleCancel = null;
    for (const read of this.reads) read.controller.abort();
    this.reads.clear();
    for (const task of this.inFlight.values()) task.controller.abort();
    this.preloadedSteps.clear();
    for (const task of this.queued.values()) task.resolve(false);
    this.queued.clear();
    this.idleQueue.length = 0;
    this.hoverQueue.length = 0;
  }

  markVisited(step: TeamStepPrefetchStep) {
    if (this.visited.has(step)) return;
    this.visited.add(step);
    const queued = this.queued.get(step);
    if (queued) {
      this.removeQueued(step);
      this.queued.delete(step);
      queued.resolve(false);
    }
    this.inFlight.get(step)?.controller.abort();
  }

  setVisited(steps: Iterable<TeamStepPrefetchStep>) {
    for (const step of steps) this.markVisited(step);
  }

  prefetch(step: TeamStepPrefetchStep, priority: TeamStepPrefetchPriority = 'idle'): Promise<boolean> {
    if (this.stopped || this.cache.isRemoved(this.projectId) || this.cache.generation() !== this.session
      || this.visited.has(step) || this.hasCachedStep(step)) {
      return Promise.resolve(false);
    }
    const inFlight = this.inFlight.get(step);
    if (inFlight) return inFlight.promise;
    const queued = this.queued.get(step);
    if (queued) {
      this.promoteQueued(step, priority);
      return queued.promise;
    }

    const pending = Promise.withResolvers<boolean>();
    const task: PrefetchTask = {
      controller: new AbortController(),
      priority,
      promise: pending.promise,
      resolve: pending.resolve,
      step,
    };
    this.queued.set(step, task);
    (priority === 'hover' ? this.hoverQueue : this.idleQueue).push(step);
    void this.preloadStepModule(step);
    this.pump();
    return task.promise;
  }

  private pump() {
    if (this.stopped) return;
    while (this.running < TEAM_STEP_PREFETCH_CONCURRENCY) {
      const step = this.hoverQueue.shift()
        ?? (this.runningIdle < 1 ? this.idleQueue.shift() : undefined);
      if (!step) return;
      const task = this.queued.get(step);
      if (!task) continue;
      this.queued.delete(step);
      this.inFlight.set(step, task);
      this.running += 1;
      if (task.priority === 'idle') this.runningIdle += 1;
      const stepModule = this.preloadStepModule(step);
      void this.loadStep(step, task.controller.signal).catch(() => false)
        .then((loaded) => {
          void stepModule.then((preloaded) => task.resolve(loaded && preloaded
            && !this.stopped && !task.controller.signal.aborted));
        })
        .finally(() => {
          if (this.inFlight.get(step) === task) this.inFlight.delete(step);
          this.running = Math.max(0, this.running - 1);
          if (task.priority === 'idle') this.runningIdle = Math.max(0, this.runningIdle - 1);
          if (!this.stopped) this.pump();
        });
    }
  }

  private preloadStepModule(step: TeamStepPrefetchStep): Promise<boolean> {
    if (!this.preloadStep || this.stopped) return Promise.resolve(true);
    const existing = this.preloadedSteps.get(step);
    if (existing) return existing;
    const promise = this.preloadStep(step)
      .then(() => !this.stopped)
      .catch(() => false);
    this.preloadedSteps.set(step, promise);
    return promise;
  }

  private promoteQueued(step: TeamStepPrefetchStep, priority: TeamStepPrefetchPriority) {
    const task = this.queued.get(step);
    if (!task || task.priority === 'hover' || priority !== 'hover') return;
    this.removeQueued(step);
    task.priority = 'hover';
    this.queued.set(step, task);
    this.hoverQueue.push(step);
    this.pump();
  }

  private removeQueued(step: TeamStepPrefetchStep) {
    const idle = this.idleQueue.indexOf(step);
    if (idle >= 0) this.idleQueue.splice(idle, 1);
    const hover = this.hoverQueue.indexOf(step);
    if (hover >= 0) this.hoverQueue.splice(hover, 1);
  }

  private hasCachedStep(step: TeamStepPrefetchStep) {
    const projection = step === 'storyboard'
      ? 'step:storyboard-initial'
      : step === 'script'
        ? 'step:script-workspace'
        : step === 'video'
          ? 'step:video-initial'
          : this.preferredShotSetId
            ? `step:mixcut-shot-set:${this.preferredShotSetId}`
            : 'step:mixcut-default';
    return this.cache.peek(projection, this.projectId) !== undefined;
  }

  private async loadStep(step: TeamStepPrefetchStep, signal: AbortSignal): Promise<boolean> {
    if (step === 'storyboard') return this.loadStoryboard(signal);
    if (step === 'script') return this.loadScript(signal);
    if (step === 'video') return this.loadVideo(signal);
    return this.loadFinalEdit(signal);
  }

  private async loadStoryboard(signal: AbortSignal): Promise<boolean> {
    const result = await this.readJson<ShotSetFirstDetail>(
      'step:storyboard-initial',
      `/api/projects/${encodeURIComponent(this.projectId)}/shot-sets?include=first-detail`,
      signal,
    );
    if (!result) return false;
    const sets = Array.isArray(result.value.sets)
      ? result.value.sets.filter((set) => set.kind !== 'free')
      : [];
    if (!this.cache.write(result.read, { ...result.value, sets })) return false;
    this.cache.seed('step:storyboard-sets', sets, this.projectId);
    if (result.value.initialSetId && result.value.initialDetail) {
      this.cache.seed('step:storyboard-shots', {
        setId: result.value.initialSetId,
        detail: result.value.initialDetail,
      }, this.projectId);
    }
    return true;
  }

  private async loadScript(signal: AbortSignal): Promise<boolean> {
    const result = await this.readJson<WorkspaceProjection>(
      'step:script-workspace',
      `/api/projects/${encodeURIComponent(this.projectId)}/script-studio/workspace`,
      signal,
    );
    if (!result || !this.cache.write(result.read, result.value)) return false;
    const latest = Array.isArray(result.value.tasks) ? result.value.tasks[0] : undefined;
    if (latest !== undefined) this.cache.seed('step:script-task', latest, this.projectId);
    return true;
  }

  private async loadVideo(signal: AbortSignal): Promise<boolean> {
    const preferred = this.preferredVideoSetId
      ? `&preferredSetId=${encodeURIComponent(this.preferredVideoSetId)}`
      : '';
    const result = await this.readJson<VideoInitial>(
      'step:video-initial',
      `/api/projects/${encodeURIComponent(this.projectId)}/shot-sets?include=video-initial${preferred}`,
      signal,
    );
    if (!result || !this.cache.write(result.read, result.value)) return false;
    const sets = Array.isArray(result.value.sets)
      ? result.value.sets.map(({ id, kind, name, shotCount }) => ({ id, kind, name, shotCount }))
      : [];
    this.cache.seed('step:video-sets', sets, this.projectId);
    return true;
  }

  private async loadFinalEdit(signal: AbortSignal): Promise<boolean> {
    const base = `/api/projects/${encodeURIComponent(this.projectId)}/final-edit`;
    const targetShotSetId = this.preferredShotSetId;
    const projection = targetShotSetId ? `step:mixcut-shot-set:${targetShotSetId}` : 'step:mixcut-default';
    const query = targetShotSetId
      ? `?shotSetId=${encodeURIComponent(targetShotSetId)}&prefetch=1`
      : '?prefetch=1';
    const context = await this.readJson<MixcutContext>(
      projection,
      `${base}/context${query}`,
      signal,
    );
    if (!context || (targetShotSetId && context.value.currentShotSetId !== targetShotSetId)) return false;
    if (!this.cache.write(context.read, context.value)) return false;
    const shotSetId = context.value.currentShotSetId;
    if (shotSetId && !targetShotSetId) {
      this.cache.seed(`step:mixcut-shot-set:${shotSetId}`, context.value, this.projectId);
    }
    if (shotSetId) {
      const summary = await this.readJson<unknown>(
        `step:mixcut-summary:${shotSetId}`,
        `${base}/groups?shotSetId=${encodeURIComponent(shotSetId)}&summary=1&prefetch=1`,
        signal,
      );
      if (!summary || !this.cache.write(summary.read, summary.value)) return false;
    }
    return true;
  }

  private async readJson<T>(projection: string, path: string, outerSignal: AbortSignal): Promise<ReadResult<T> | null> {
    if (this.stopped || outerSignal.aborted || this.cache.isRemoved(this.projectId)
      || this.cache.generation() !== this.session) return null;
    const read = this.cache.beginRead(projection, this.projectId);
    this.reads.add(read);
    const signal = AbortSignal.any([outerSignal, read.signal]);
    try {
      const response = await this.fetchImpl(path, {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        method: 'GET',
        signal,
      });
      if ([401, 403, 404].includes(response.status)) {
        if (response.status === 404) this.cache.removeProject(this.projectId);
        this.stop();
        return null;
      }
      if (!response.ok || signal.aborted) return null;
      const value = await response.json() as T;
      if (signal.aborted || this.stopped || this.cache.generation() !== this.session
        || this.cache.isRemoved(this.projectId) || !this.cache.accepts(read)) {
        if (this.cache.generation() !== this.session) this.stop();
        return null;
      }
      return { read, value };
    } catch {
      return null;
    } finally {
      this.reads.delete(read);
    }
  }
}
