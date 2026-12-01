export interface TeamViewRead {
  readonly session: number;
  readonly revision: number;
  readonly key: string;
  readonly projectId?: string;
  readonly projection: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
}

interface ProjectView {
  values: Map<string, unknown>;
}

export class TeamViewCache {
  private scope: string | null;
  private session = 0;
  private revision = 0;
  private navigation = 0;
  private readonly projects = new Map<string, ProjectView>();
  private readonly values = new Map<string, unknown>();
  private readonly reads = new Map<string, TeamViewRead>();
  private readonly removed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(scope: string | null) {
    this.scope = scope;
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.version;
  generation() { return this.session; }
  navigationVersion() { return this.navigation; }
  mutationVersion() { return this.revision; }
  isBound() { return this.scope !== null; }
  matches(scope: string) { return this.scope === scope; }

  bind(scope: string | null) {
    if (this.scope === scope) return;
    this.scope = scope;
    this.session++;
    this.revision++;
    this.cancelReads(() => true);
    this.values.clear();
    this.projects.clear();
    this.removed.clear();
    this.changed();
  }

  navigate() {
    this.navigation++;
    this.cancelReads((read) => read.key.startsWith('view:'));
  }

  visit(projectId: string) {
    const existing = this.projects.get(projectId);
    if (!existing) return;
    this.projects.delete(projectId);
    this.projects.set(projectId, existing);
  }

  isRemoved(projectId: string) {
    return this.removed.has(projectId);
  }

  removeProject(projectId: string) {
    this.removed.add(projectId);
    this.projects.delete(projectId);
    const list = this.values.get('projects') as Array<{ id: string }> | undefined;
    if (list) this.values.set('projects', list.filter(({ id }) => id !== projectId));
    const dashboard = this.values.get('dashboard') as { projects: Array<{ id: string }> } | undefined;
    if (dashboard) this.values.set('dashboard', { ...dashboard, projects: dashboard.projects.filter(({ id }) => id !== projectId) });
    this.values.delete('overview');
    this.invalidate();
  }

  restoreProject(projectId: string) {
    if (!this.removed.delete(projectId)) return;
    this.invalidate();
  }

  invalidateBusiness(projectId?: string) {
    // These views aggregate results across all project modules.
    this.values.delete('dashboard');
    this.values.delete('overview');
    this.values.delete('projects');
    if (projectId) this.projects.delete(projectId);
    else this.projects.clear();
    this.invalidate();
  }

  private invalidate() {
    this.revision++;
    this.cancelReads(() => true);
    this.changed();
  }

  beginRead(projection: string, projectId?: string): TeamViewRead {
    // Counts and model options are shared between navigation targets.
    const prefix = projection === 'counts' || projection === 'models' ? 'shared:' : 'view:';
    const key = prefix + JSON.stringify([projection, projectId ?? null]);
    this.reads.get(key)?.controller.abort();
    const controller = new AbortController();
    const read = { session: this.session, revision: this.revision, key, projection, projectId, controller, signal: controller.signal };
    this.reads.set(key, read);
    return read;
  }

  accepts(read: TeamViewRead) {
    return this.isBound() && !read.signal.aborted
      && read.session === this.session && read.revision === this.revision
      && this.reads.get(read.key) === read;
  }

  write<T>(read: TeamViewRead, value: T): boolean {
    if (!this.accepts(read) || (read.projectId && this.isRemoved(read.projectId))) return false;
    this.store(read.projection, value, read.projectId);
    return true;
  }

  seed<T>(projection: string, value: T, projectId?: string) {
    if (!this.isBound() || (projectId && this.isRemoved(projectId))) return;
    this.store(projection, value, projectId);
  }

  peek<T>(projection: string, projectId?: string): T | undefined {
    if (!this.isBound()) return undefined;
    const values = projectId ? this.projects.get(projectId)?.values : this.values;
    return values?.get(projection) as T | undefined;
  }

  private store(projection: string, value: unknown, projectId?: string) {
    if (!projectId) {
      this.values.set(projection, value);
      return;
    }
    let project = this.projects.get(projectId);
    if (!project) {
      project = { values: new Map() };
      this.projects.set(projectId, project);
      if (this.projects.size > 8) {
        const oldest = this.projects.keys().next().value!;
        this.projects.delete(oldest);
        this.cancelReads((read) => read.projectId === oldest);
      }
    }
    project.values.set(projection, value);
  }

  private cancelReads(matches: (read: TeamViewRead) => boolean) {
    for (const [key, read] of this.reads) {
      if (!matches(read)) continue;
      read.controller.abort();
      this.reads.delete(key);
    }
  }

  private changed() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

export function teamProjectPath(path: string) {
  const match = /^\/projects\/(?!new\/?$)([^/]+)\/?$/.exec(path);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}
