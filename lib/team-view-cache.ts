export interface TeamViewRead {
  readonly session: number;
  readonly revision: number;
  readonly key: string;
  readonly projectId?: string;
  readonly projection: string;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
}

export type TeamModelKind = 'image' | 'script' | 'video' | 'tts';

type ProjectAssetType = 'image' | 'scene_reference';
interface ProjectAssetProjection {
  images?: Array<{ id: string }>;
  sceneReferences?: Array<{ id: string; imageAssetId?: string | null }>;
  jobs?: Array<{ inputImageId?: string; outputImageId?: string }>;
}

interface ProjectView {
  values: Map<string, unknown>;
}

function isModelProjection(projection: string) {
  return projection === 'models' || projection.startsWith('models:');
}

function isSessionConfigProjection(projection: string) {
  return isModelProjection(projection) || projection === 'video-prompt-templates';
}

function abortedRead() {
  return Object.assign(new Error('projection read superseded'), { name: 'AbortError' });
}

export class TeamViewCache {
  private scope: string | null;
  private session = 0;
  private revision = 0;
  private routeNonce?: string;
  private modelRevision = 0;
  private templateRevision = 0;
  private serverConfigVersion?: { instance: string; models: number; templates: number };
  private navigation = 0;
  private readonly projects = new Map<string, ProjectView>();
  private readonly values = new Map<string, unknown>();
  private readonly reads = new Map<string, TeamViewRead>();
  private readonly sharedReads = new Map<string, { revision: number; promise: Promise<unknown> }>();
  private readonly removed = new Set<string>();
  private readonly removedImages = new Set<string>();
  private readonly removedReferences = new Set<string>();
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
  modelVersion() { return this.modelRevision; }
  templateVersion() { return this.templateRevision; }

  routeStamp() {
    this.routeNonce ??= Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    return [this.routeNonce, this.session, this.navigation, this.revision].join('.');
  }

  acceptsRoute(stamp: string | undefined) {
    return this.isBound() && (stamp === undefined
      ? this.session === 0 && this.navigation === 0 && this.revision === 0
      : this.routeStamp() === stamp);
  }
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
    this.removedImages.clear();
    this.removedReferences.clear();
    this.modelRevision++;
    this.templateRevision++;
    this.serverConfigVersion = undefined;
    this.sharedReads.clear();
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
    for (const key of ['projects', 'dashboard']) {
      if (this.values.has(key)) this.store(key, this.values.get(key));
    }
    this.invalidate();
  }

  restoreProject(projectId: string) {
    if (this.removed.delete(projectId)) this.invalidate();
  }

  writeAuthorizedProject<T>(read: TeamViewRead, value: T) {
    if (!read.projectId || !this.accepts(read)) return false;
    this.removed.delete(read.projectId);
    return this.write(read, value);
  }

  withoutRemovedAssets<T extends ProjectAssetProjection>(value: T): T {
    if (!this.removedImages.size && !this.removedReferences.size) return value;
    return {
      ...value,
      images: value.images?.filter(({ id }) => !this.removedImages.has(id)),
      jobs: value.jobs?.filter(({ inputImageId, outputImageId }) =>
        !this.removedImages.has(inputImageId ?? '') && !this.removedImages.has(outputImageId ?? '')),
      sceneReferences: value.sceneReferences?.filter(({ id, imageAssetId }) =>
        !this.removedReferences.has(id) && !this.removedImages.has(imageAssetId ?? '')),
    };
  }

  removeProjectAsset(type: ProjectAssetType, assetId: string, projectId?: string) {
    if (type === 'image') this.removedImages.add(assetId);
    else this.removedReferences.add(assetId);
    for (const [id, project] of this.projects) {
      const value = project.values.get('project') as ProjectAssetProjection | undefined;
      if (!value) continue;
      const hasAsset = type === 'image' ? value.images?.some((image) => image.id === assetId)
        : value.sceneReferences?.some((reference) => reference.id === assetId);
      if (hasAsset) projectId = id;
      project.values.set('project', this.withoutRemovedAssets(value));
    }
    if (type === 'image' && projectId) {
      const hideThumbnail = <T extends { id: string }>(project: T) => project.id === projectId
        ? { ...project, thumbnailImageUrl: undefined } : project;
      const list = this.peek<Array<{ id: string }>>('projects');
      if (list) this.store('projects', list.map(hideThumbnail));
      const dashboard = this.peek<{ projects: Array<{ id: string }> }>('dashboard');
      if (dashboard) this.store('dashboard', { ...dashboard, projects: dashboard.projects.map(hideThumbnail) });
    }
    this.invalidateBusiness(projectId);
  }

  restoreProjectAsset(type: ProjectAssetType, assetId: string) {
    (type === 'image' ? this.removedImages : this.removedReferences).delete(assetId);
  }

  invalidateBusiness(projectId?: string) {
    // Keep authorized shells for warm navigation. Step previews can contain
    // removed child assets and must be rebuilt after a business write.
    for (const [id, project] of this.projects) {
      if (projectId && projectId !== id) continue;
      for (const key of project.values.keys()) {
        if (key.startsWith('step:')) project.values.delete(key);
      }
    }
    this.invalidate();
  }

  invalidateModels() {
    this.modelRevision++;
    this.values.delete('models');
    for (const kind of ['image', 'script', 'video', 'tts'] as const) {
      this.values.delete(`models:${kind}`);
    }
    this.values.delete('model-summary');
    this.cancelReads((read) => isModelProjection(read.projection));
    this.invalidate();
  }

  invalidateVideoPromptTemplates() {
    this.templateRevision++;
    this.values.delete('video-prompt-templates');
    this.cancelReads((read) => read.projection === 'video-prompt-templates');
    this.invalidate();
  }

  observeSessionConfigVersion(value: string): boolean {
    if (!this.isBound()) return false;
    const match = /^([a-f0-9-]{36})\/(\d+)\/(\d+)$/.exec(value);
    if (!match) return false;
    const [, instance, modelCount, templateCount] = match;
    const models = Number(modelCount);
    const templates = Number(templateCount);
    if (!Number.isSafeInteger(models) || !Number.isSafeInteger(templates)) return false;
    const previous = this.serverConfigVersion;
    const restarted = Boolean(previous && previous.instance !== instance);
    const modelChanged = restarted || models > (previous?.models ?? 0);
    const templateChanged = restarted || templates > (previous?.templates ?? 0);
    this.serverConfigVersion = {
      instance,
      models: restarted ? models : Math.max(models, previous?.models ?? 0),
      templates: restarted ? templates : Math.max(templates, previous?.templates ?? 0),
    };
    if (modelChanged) this.invalidateModels();
    if (templateChanged) this.invalidateVideoPromptTemplates();
    return true;
  }

  private invalidate() {
    this.revision++;
    this.cancelReads((read) => !isSessionConfigProjection(read.projection));
    this.changed();
  }

  beginRead(projection: string, projectId?: string): TeamViewRead {
    // Counts and model options are shared between navigation targets.
    const prefix = projection === 'counts' || isSessionConfigProjection(projection) ? 'shared:' : 'view:';
    const key = prefix + JSON.stringify([projection, projectId ?? null]);
    this.reads.get(key)?.controller.abort();
    const controller = new AbortController();
    const read = {
      session: this.session, revision: this.readRevision(projection), key, projection, projectId, controller, signal: controller.signal,
    };
    this.reads.set(key, read);
    return read;
  }

  private readRevision(projection: string) {
    if (isModelProjection(projection)) return this.modelRevision;
    if (projection === 'video-prompt-templates') return this.templateRevision;
    return this.revision;
  }

  accepts(read: TeamViewRead) {
    return this.isBound() && !read.signal.aborted
      && read.session === this.session && read.revision === this.readRevision(read.projection)
      && this.reads.get(read.key) === read;
  }

  write<T>(read: TeamViewRead, value: T): boolean {
    if (!this.accepts(read) || (read.projectId && this.isRemoved(read.projectId))) return false;
    this.store(read.projection, value, read.projectId, true);
    if (read.projection !== 'counts') this.changed();
    return true;
  }

  readShared<T>(projection: string, loader: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cached = this.peek<T>(projection);
    if (cached !== undefined) return Promise.resolve(cached);
    const revision = this.readRevision(projection);
    const active = this.sharedReads.get(projection);
    if (active?.revision === revision) return active.promise as Promise<T>;

    const read = this.beginRead(projection);
    const promise = loader(read.signal)
      .then((value) => {
        if (!this.write(read, value)) throw abortedRead();
        return value;
      })
      .finally(() => {
        if (this.sharedReads.get(projection)?.promise === promise) this.sharedReads.delete(projection);
      });
    this.sharedReads.set(projection, { revision, promise });
    return promise;
  }

  seed<T>(projection: string, value: T, projectId?: string) {
    if (!this.isBound() || (projectId && this.isRemoved(projectId))) return;
    this.store(projection, value, projectId);
  }

  publishRoute<T>(stamp: string | undefined, entries: Array<[string, T]>) {
    if (!this.acceptsRoute(stamp) || !entries.length) return;
    for (const [projection, value] of entries) this.store(projection, value, undefined, true);
    this.changed();
  }

  peek<T>(projection: string, projectId?: string): T | undefined {
    if (!this.isBound()) return undefined;
    const values = projectId ? this.projects.get(projectId)?.values : this.values;
    return values?.get(projection) as T | undefined;
  }

  private store(projection: string, value: unknown, projectId?: string, authorizedRead = false) {
    if (!projectId) {
      if (this.removed.size) {
        const visible = ({ id }: { id: string }) => {
          // A server read accepted at the current revision can confirm a restore in another window.
          if (authorizedRead) this.removed.delete(id);
          return !this.isRemoved(id);
        };
        if (projection === 'projects' && Array.isArray(value)) value = value.filter(visible);
        if (projection === 'dashboard' && value && typeof value === 'object' && 'projects' in value && Array.isArray(value.projects)) {
          value = { ...value, projects: value.projects.filter(visible) };
        }
      }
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
    project.values.set(projection, projection === 'project' ? this.withoutRemovedAssets(value as ProjectAssetProjection) : value);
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
