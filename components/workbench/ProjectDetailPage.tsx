'use client';
import { useEffect, useState, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import MixcutWorkspace from '@/components/mixcut/MixcutWorkspace';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import ImagePickerGrid, { ImagePickerItem } from '@/components/ImagePickerGrid';

import LogDrawer from '@/components/LogDrawer';
import { ProjectInfoDialog, type ProjectInfoValue } from '@/components/ProjectInfoDialog';
import { ToolbarButton } from '@/components/ui/Appearance';
import { ToastViewport, useToast } from '@/components/ui/Toast';
import PageToolbar from '@/components/team/PageToolbar';
import { useTeamStepPreview, useTeamView, useTeamViewCache, type TeamViewIdentity } from '@/components/team/TeamViewContext';
import { readWorkbenchImageModels } from '@/components/workbench/image-model-options';
import type { WorkbenchProgress } from '@/lib/project-progress-query';
import { TeamStepPrefetchController, type TeamStepPrefetchStep } from '@/lib/team-step-prefetch';

import { StepEmptyBanner } from '@/components/workbench/StepEmpty';
import type { ShotSetSceneGeneration } from '@/components/workbench/ShotSetStep';
import { parseWorkbenchTab, WorkbenchStepNav, type WorkbenchTabId } from '@/components/workbench/WorkbenchStepNav';
import type { WorkbenchImage, WorkbenchJob, WorkbenchProvider } from '@/components/workbench/types';
import { UNIFIED_IMAGE_ANCHOR_ID, UNIFIED_IMAGE_DISPLAY_NAME } from '@/lib/media-core/unified-media/catalog';
import {
  buildSceneReferenceByImageId,
  getActiveSceneReferences,
  SceneReferenceRecord,
} from '@/lib/result-gallery-jobs';

// Keep the frequently opened mixcut workspace in the initial route payload;
// other step editors load when selected.
const ScriptStudioPanel = dynamic(() => import('@/components/script-studio/ScriptStudioPanel'));
const VideoGenerationPanel = dynamic(() => import('@/components/VideoGenerationPanel'));
const SceneStep = dynamic(() => import('@/components/workbench/SceneStep'));
const ShotSetStep = dynamic(() => import('@/components/workbench/ShotSetStep'));
const ReassembledReworkPanel = dynamic(() => import('@/components/mixcut/ReassembledReworkPanel').then(module => module.ReassembledReworkPanel));

const EMPTY_SCENE_REFERENCES: SceneReferenceRecord[] = [];
type QueueStatus = 'idle' | 'running' | 'paused';

function prefetchStepForTab(tab: WorkbenchTabId): TeamStepPrefetchStep | null {
  return tab === 'scene' ? null : tab;
}

async function preloadStepModule(step: TeamStepPrefetchStep): Promise<unknown> {
  if (step === 'storyboard') return import('@/components/workbench/ShotSetStep');
  if (step === 'script') return import('@/components/script-studio/ScriptStudioPanel');
  if (step === 'video') return import('@/components/VideoGenerationPanel');
  return Promise.all([
    import('@/components/mixcut/MixcutWorkspace'),
    import('@/components/mixcut/MixcutPanel'),
  ]);
}

interface Project {
  id: string;
  name: string;
  productName?: string | null;
  productCode?: string | null;
  productCategory?: string | null;
  storeCode?: string | null;
  productSubmodel?: string | null;
  productionType?: string | null;
  editorName?: string | null;
  namingDate?: string | null;
  currentExportIdentityId?: string | null;
  providerId: string;
  model: string;
  size?: string;
  prompt: string;
  scenePrompt?: string;
  shotPrompt?: string;
  status: string;
  concurrency: number;
  maxAttempts: number;
  timeoutMs?: number;
  images: WorkbenchImage[];
  jobs: WorkbenchJob[];
  provider: { id: string; name: string; model: string } | null;
}

export interface ProjectWorkbenchBundle extends Project {
  workflowType?: string;
  queueStatus: QueueStatus;
  workbenchProgress: WorkbenchProgress;
  sceneReferences: SceneReferenceRecord[];
}

async function readWorkbenchBundle(projectId: string, signal?: AbortSignal): Promise<ProjectWorkbenchBundle> {
  const response = await fetch(`/api/projects/${projectId}?include=workbench`, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('项目工作台读取失败');
  return response.json() as Promise<ProjectWorkbenchBundle>;
}

function StepContainer({ active, children }: { active: boolean; children: React.ReactNode }) {
  return <div
    className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3"
    aria-hidden={!active}
    data-workbench-inactive={active ? undefined : ''}
    style={active ? undefined : {
      position: 'absolute',
      inset: 0,
      visibility: 'hidden',
      pointerEvents: 'none',
    }}
  >{children}</div>;
}

function ProgressiveStep({ enabled = true, shell, children }: {
  enabled?: boolean;
  shell: React.ReactNode;
  children: React.ReactNode;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return enabled && ready ? children : shell;
}

interface CachedStoryboardPreview {
  sets?: Array<{ id: string; name: string; shotCount?: number }>;
  initialSetId?: string | null;
  initialDetail?: { shots?: unknown[] } | null;
}

function CachedStoryboardShell({ projectId, marker = true }: { projectId: string; marker?: boolean }) {
  const [preview] = useTeamStepPreview<CachedStoryboardPreview>(projectId, 'storyboard-initial');
  const [cachedSets] = useTeamStepPreview<CachedStoryboardPreview['sets']>(projectId, 'storyboard-sets');
  const sets = preview?.sets ?? cachedSets ?? [];
  const activeSet = sets.find((set) => set.id === preview?.initialSetId) ?? sets[0];
  const shotCount = activeSet?.shotCount ?? preview?.initialDetail?.shots?.length ?? 0;
  return (
    <div
      className="flex min-h-[320px] flex-col gap-3 rounded-xl border border-line bg-surface p-6"
      data-testid={marker ? 'workbench-storyboard' : undefined}
      data-empty={marker ? (activeSet ? 'false' : 'true') : undefined}
      data-cached-shell={marker ? 'storyboard' : undefined}
      aria-busy="true"
    >
      <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-tertiary">STEP 02</p>
      <h1 className="text-xl font-semibold text-ink">
        <span>{activeSet?.name || '正在打开分镜'}</span>
      </h1>
      <p className="text-sm text-ink-secondary">{shotCount ? `${shotCount} 张分镜` : '正在读取已缓存的分镜数量'}</p>
    </div>
  );
}

function projectSnapshot(bundle: ProjectWorkbenchBundle): ProjectWorkbenchBundle {
  const {
    id, name, productName, productCode, productCategory, storeCode, productSubmodel,
    productionType, editorName, namingDate, currentExportIdentityId, providerId, model, size,
    prompt, scenePrompt, shotPrompt, status, concurrency, maxAttempts, timeoutMs, queueStatus,
    workbenchProgress, sceneReferences, images, jobs, provider, workflowType,
  } = bundle;
  return {
    id, name, productName, productCode, productCategory, storeCode, productSubmodel,
    productionType, editorName, namingDate, currentExportIdentityId, providerId, model, size,
    prompt, scenePrompt, shotPrompt, status, concurrency, maxAttempts, timeoutMs, queueStatus,
    workbenchProgress, workflowType,
    sceneReferences: sceneReferences.map(({ id, name, imageAssetId, imageFilename, status }) => (
      { id, name, imageAssetId, imageFilename, status }
    )),
    images: images.map(({ id, role, filename, imageUrl, usage }) => ({ id, role, filename, imageUrl, usage })),
    jobs: jobs.map(({
      id, inputFilename, outputFilename, status, inputImageId, outputImageId, errorMessage,
      reviewMark, prompt, parentJobId, revision, referenceImageIds, providerId, model,
      unifiedModel, cancelRequestedAt, providerStatus, size, quality,
    }) => ({
      id, inputFilename, outputFilename, status, inputImageId, outputImageId, errorMessage,
      reviewMark, prompt, parentJobId, revision, referenceImageIds, providerId, model,
      unifiedModel, cancelRequestedAt, providerStatus, size, quality,
    })),
    provider: provider && { id: provider.id, name: provider.name, model: provider.model },
  };
}

/**
 * 项目工作台（07 号票）：工具栏 + 五步分段按钮 + 三步容器。
 *
 * - 工具栏：**本页自己出**（外壳的紧凑标题已排除 `/projects/[id]`），
 *   内容按规格：返回、项目名、五步分段按钮、项目信息、导出项目包。
 * - 第 1/2 步是 07 的实现（`components/workbench/SceneStep.tsx`、`ShotSetStep.tsx`）；
 *   第 3/4/5 步只放进新框架，内容仍由 08/09 号票改动。
 * - 路由与 `?tab=` 标识不变：`scene | storyboard | script | video | final-edit`。
 */
export default function ProjectDetailPage({ id, session, initialBundle, navigationHref }: {
  id: string;
  session?: TeamViewIdentity;
  initialBundle?: ProjectWorkbenchBundle;
  navigationHref?: string;
}) {
  const nextParams = useSearchParams();
  const paramsFromRoute = navigationHref ? navigationHref.split('?')[1] ?? '' : nextParams.toString();
  const [location, setLocation] = useState({ route: paramsFromRoute, search: paramsFromRoute });
  const view = useTeamView();
  const teamCache = useTeamViewCache();
  const cache = session ? teamCache : undefined;
  const modelVersion = cache?.modelVersion();
  const businessVersion = cache?.mutationVersion();
  const searchParams = new URLSearchParams(location.route === paramsFromRoute ? location.search : paramsFromRoute);
  const activeTab = parseWorkbenchTab(searchParams.get('tab'));
  const filmGroup = searchParams.get('filmGroup');
  const filmClip = searchParams.get('filmClip');
  const filmShotSet = searchParams.get('filmShotSet');
  const rework = filmGroup && filmClip && (activeTab === 'storyboard' || activeTab === 'video')
    ? { key: `${activeTab}:${filmGroup}:${filmClip}`, step: activeTab, groupId: filmGroup, clipId: filmClip }
    : undefined;
  const panelKey = rework?.key ?? activeTab;
  const [visited, setVisited] = useState(() => new Set([panelKey]));
  const [reworks, setReworks] = useState(() => rework ? [rework] : []);
  if (location.route !== paramsFromRoute) setLocation({ route: paramsFromRoute, search: paramsFromRoute });
  if (!visited.has(panelKey)) {
    setVisited(new Set([...visited, panelKey]));
    if (rework) setReworks([...reworks, rework]);
  }
  const updateProjectLocation = view?.updateProjectLocation;
  const positions = useRef(new Map<string, number>());
  const scrollOwner = useRef(panelKey);
  useLayoutEffect(() => {
    if (scrollOwner.current !== panelKey) {
      window.scrollTo(0, positions.current.get(panelKey) ?? 0);
      scrollOwner.current = panelKey;
    }
    const remember = () => positions.current.set(panelKey, window.scrollY);
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [panelKey]);

  const [projectData, setProject] = useState<Project | null>(initialBundle ?? null);
  const [providers, setProviders] = useState<WorkbenchProvider[]>(() => cache?.peek('models:image') ?? []);
  const [loading, setLoading] = useState(!initialBundle);
  const role = session?.role;
  const team = Boolean(session);
  const [queueStatus, setQueueStatus] = useState<QueueStatus>(initialBundle?.queueStatus ?? 'idle');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [sceneRefList, setSceneRefList] = useState<SceneReferenceRecord[] | null>(initialBundle?.sceneReferences ?? null);
  const project = useMemo(() => {
    if (!projectData || !cache || businessVersion === undefined) return projectData;
    return cache.withoutRemovedAssets(projectData);
  }, [businessVersion, cache, projectData]);
  const sceneRefs = useMemo(() => cache && businessVersion !== undefined
    ? cache.withoutRemovedAssets({ sceneReferences: sceneRefList ?? EMPTY_SCENE_REFERENCES }).sceneReferences
    : sceneRefList ?? EMPTY_SCENE_REFERENCES, [businessVersion, cache, sceneRefList]);
  const [sceneRefSubmitting, setSceneRefSubmitting] = useState(false);
  const sceneRefSubmission = useRef(false);
  const [applySceneModal, setApplySceneModal] = useState<string | null>(null);
  const [applySceneRefId, setApplySceneRefId] = useState('');
  const [applyScenePrompt, setApplyScenePrompt] = useState('');
  const [applySceneRequestKey, setApplySceneRequestKey] = useState('');
  const [applySceneSubmitting, setApplySceneSubmitting] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [projectInfoOpen, setProjectInfoOpen] = useState(false);
  const [storyboardShellVisible, setStoryboardShellVisible] = useState(false);
  const storyboardShellTimer = useRef<number | null>(null);
  const [selectedSceneSeedIds, setSelectedSceneSeedIds] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ projectId: string; counts: WorkbenchProgress } | undefined>(
    initialBundle && { projectId: id, counts: initialBundle.workbenchProgress },
  );
  const progressRequest = useRef<AbortController | null>(null);
  const projectRequest = useRef<AbortController | null>(null);
  const stepPrefetch = useRef<TeamStepPrefetchController | null>(null);
  const initialWorkbench = useRef<{ read?: ReturnType<NonNullable<typeof cache>['beginRead']>; pending: Promise<ProjectWorkbenchBundle> } | null>(null);
  const currentBundle = useRef(initialBundle);
  const bundleVerified = useRef(false);
  const { notify, toasts, dismiss } = useToast();

  useEffect(() => () => {
    if (storyboardShellTimer.current !== null) window.clearTimeout(storyboardShellTimer.current);
  }, []);

  const running = queueStatus === 'running';
  const showImageQueue = activeTab === 'scene' || activeTab === 'storyboard';
  const allowBackgroundProgress = !team || queueStatus === 'idle';
  const projectReady = Boolean(project && project.id === id);

  useEffect(() => {
    if (!team || !cache || !projectReady || loading) return;
    let preferredVideoSetId = '';
    try {
      preferredVideoSetId = window.localStorage.getItem(`creative-studio:video-shot-set:${id}`) ?? '';
    } catch {
      // Storage is optional; the read-only warmup does not depend on it.
    }
    const controller = new TeamStepPrefetchController({
      cache,
      preferredShotSetId: filmShotSet ?? '',
      preferredVideoSetId,
      preloadStep: preloadStepModule,
      projectId: id,
    });
    stepPrefetch.current?.stop();
    stepPrefetch.current = controller;
    controller.start();
    return () => {
      if (stepPrefetch.current === controller) stepPrefetch.current = null;
      controller.stop();
    };
  }, [cache, filmShotSet, id, loading, projectReady, team]);

  useEffect(() => {
    const step = prefetchStepForTab(activeTab);
    if (step) stepPrefetch.current?.markVisited(step);
  }, [activeTab]);

  const prefetchStep = useCallback((tab: WorkbenchTabId) => {
    const step = prefetchStepForTab(tab);
    if (step) void stepPrefetch.current?.prefetch(step, 'hover');
  }, []);

  const handleProjectInfoSaved = useCallback((nextProject: ProjectInfoValue) => {
    projectRequest.current?.abort();
    setProject((current) => current ? { ...current, ...nextProject } : current);
    if (currentBundle.current) {
      currentBundle.current = { ...currentBundle.current, ...nextProject };
      cache?.seed('project', projectSnapshot(currentBundle.current), id);
    }
  }, [cache, id]);

  const loadProject = useCallback(async () => {
    projectRequest.current?.abort();
    const controller = new AbortController();
    projectRequest.current = controller;
    const read = cache?.beginRead('project-detail', id);
    const options = { signal: read ? AbortSignal.any([read.signal, controller.signal]) : controller.signal, cache: 'no-store' as const };
    const canCommit = () => !options.signal.aborted && (!read || cache?.accepts(read));
    const url = `/api/projects/${id}`;
    const readQueue = async () => {
      const response = await fetch(`${url}/run`, options);
      if (response.ok) return ((await response.json()) as { queueStatus: QueueStatus }).queueStatus;
    };
    try {
      // Polling and operation refreshes use the old detail and queue APIs.
      const queue = team ? readQueue().catch(() => undefined) : undefined;
      const response = await fetch(url, options);
      if (!response.ok) throw new Error('项目读取失败');
      const details = await response.json() as Project;
      const status = await (queue ?? readQueue());
      if (!canCommit()) return;
      if (details.id !== id) throw new Error('项目读取结果与当前项目不一致');
      setProject(details);
      if (status) setQueueStatus(status);
      if (currentBundle.current && read && cache) {
        currentBundle.current = { ...currentBundle.current, ...details, queueStatus: status ?? currentBundle.current.queueStatus };
        cache.seed('project', projectSnapshot(currentBundle.current), id);
      }
    } catch (err) {
      if (canCommit()) console.error(err);
    } finally {
      if (projectRequest.current === controller) projectRequest.current = null;
      if (canCommit()) setLoading(false);
    }
  }, [cache, id, team]);

  useEffect(() => {
    if (team) return;
    const timer = window.setTimeout(() => { void loadProject(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadProject, team]);

  useEffect(() => () => projectRequest.current?.abort(), []);

  useEffect(() => {
    if (!team || bundleVerified.current) return;
    if (!initialWorkbench.current || initialWorkbench.current.read?.signal.aborted) {
      const read = cache?.beginRead('project', id);
      initialWorkbench.current = { read, pending: readWorkbenchBundle(id, read?.signal) };
    }
    const { read, pending } = initialWorkbench.current;
    let active = true;
    const canCommit = () => active && (!read || cache?.accepts(read));
    void pending
      .then((bundle) => {
        if (!canCommit()) return;
        if (bundle.id !== id) throw new Error('项目读取结果与当前项目不一致');
        if (bundle.workflowType === 'one_click_film') {
          window.location.assign(`/one-click-film/${encodeURIComponent(id)}`);
          return;
        }
        if (read && cache) {
          if (!cache.writeAuthorizedProject(read, projectSnapshot(bundle))) return;
        }
        bundleVerified.current = true;
        currentBundle.current = bundle;
        setProject(bundle);
        setQueueStatus(bundle.queueStatus);
        setLoading(false);
        setProgress({ projectId: id, counts: bundle.workbenchProgress });
        setSceneRefList(bundle.sceneReferences);
      })
      .catch((error) => { if (canCommit()) console.error(error); })
      .finally(() => {
        if (!active || initialWorkbench.current?.pending !== pending) return;
        initialWorkbench.current = null;
        if (canCommit()) setLoading(false);
      });
    return () => { active = false; };
  }, [businessVersion, cache, id, team]);

  const loadWorkbenchProgress = useCallback(async () => {
    progressRequest.current?.abort();
    const controller = new AbortController();
    progressRequest.current = controller;
    const read = cache?.beginRead('project-progress', id);
    const signal = read ? AbortSignal.any([controller.signal, read.signal]) : controller.signal;
    try {
      const res = await fetch(`/api/projects/${id}/workbench-progress`, { signal });
      if (!res.ok) return;
      const counts = await res.json() as WorkbenchProgress;
      if (!signal.aborted && (!read || cache?.accepts(read))) {
        setProgress({ projectId: id, counts });
        if (currentBundle.current) {
          currentBundle.current = { ...currentBundle.current, workbenchProgress: counts };
          const snapshot = cache?.peek<ProjectWorkbenchBundle>('project', id);
          if (snapshot) cache?.seed('project', { ...snapshot, workbenchProgress: counts }, id);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error(error);
    } finally {
      if (progressRequest.current === controller) progressRequest.current = null;
    }
  }, [cache, id]);

  useEffect(() => {
    if (!allowBackgroundProgress) return;
    const firstRefresh = team ? undefined : window.setTimeout(() => { void loadWorkbenchProgress(); }, 0);
    const refreshVisible = () => {
      if (document.visibilityState === 'visible' && !progressRequest.current) void loadWorkbenchProgress();
    };
    document.addEventListener('visibilitychange', refreshVisible);
    const timer = showImageQueue ? undefined : window.setInterval(refreshVisible, 5000);
    return () => {
      if (firstRefresh !== undefined) window.clearTimeout(firstRefresh);
      progressRequest.current?.abort();
      document.removeEventListener('visibilitychange', refreshVisible);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [activeTab, showImageQueue, loadWorkbenchProgress, allowBackgroundProgress, team]);

  useEffect(() => {
    let active = true;
    readWorkbenchImageModels(cache)
      .then((models) => {
        if (!active || modelVersion !== cache?.modelVersion()) return;
        setProviders(models);
      })
      .catch((error) => { if (active && modelVersion === cache?.modelVersion()) console.error(error); });
    return () => { active = false; };
  }, [cache, modelVersion]);

  useEffect(() => {
    if (queueStatus === 'idle') return;
    const interval = setInterval(() => {
      if (!initialWorkbench.current && !projectRequest.current) void loadProject();
    }, 2000);
    return () => clearInterval(interval);
  }, [queueStatus, loadProject]);

  const sceneSeedImages = useMemo(
    () => (project?.images || []).filter((img) => img.role === 'input' && img.usage === 'scene_seed'),
    [project],
  );
  const shotSourceImages = useMemo(
    () => (project?.images || []).filter((img) => img.role === 'input' && img.usage === 'shot_source'),
    [project],
  );
  const validSelectedSceneSeedIds = useMemo(
    () => selectedSceneSeedIds.filter((assetId) => sceneSeedImages.some((img) => img.id === assetId)),
    [selectedSceneSeedIds, sceneSeedImages],
  );
  const activeSceneSeedId = validSelectedSceneSeedIds[0] || sceneSeedImages[0]?.id || '';

  const imageUsageMap = useMemo(() => {
    const map = new Map<string, string>();
    (project?.images || []).forEach((img) => { if (img.id) map.set(img.id, img.usage || ''); });
    return map;
  }, [project]);

  const sceneJobs = useMemo(
    () => (project?.jobs || []).filter((job) => {
      const usage = job.inputImageId ? (imageUsageMap.get(job.inputImageId) || '') : '';
      return !usage || usage === 'scene_seed';
    }),
    [project, imageUsageMap],
  );
  const shotJobs = useMemo(
    () => (project?.jobs || []).filter((job) => {
      const usage = job.inputImageId ? (imageUsageMap.get(job.inputImageId) || '') : '';
      return usage === 'shot_source';
    }),
    [project, imageUsageMap],
  );

  const sceneReferenceByImageId = useMemo(() => buildSceneReferenceByImageId(sceneRefs), [sceneRefs]);

  const handleAction = async (action: string) => {
    setActionLoading(action);
    try {
      const res = await fetch(`/api/projects/${id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, timeoutMs: project?.timeoutMs }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        notify(data.error || `队列操作失败（${res.status}）`, 'fail');
        return;
      }
      if (action === 'start' || action === 'resume') setQueueStatus('running');
      if (action === 'pause') setQueueStatus('paused');
      if (action === 'cancel') setQueueStatus('idle');
      await loadProject();
    } catch (err) {
      notify(`队列操作失败：${String(err)}`, 'fail');
    } finally {
      setActionLoading(null);
    }
  };

  const ensureQueueRunning = useCallback(async (): Promise<boolean> => {
    try {
      const statusRes = await fetch(`/api/projects/${id}/run`);
      const statusData = await statusRes.json().catch(() => ({}));
      const currentStatus = (statusData.queueStatus || queueStatus || 'idle') as QueueStatus;
      if (currentStatus === 'running') {
        setQueueStatus('running');
        return true;
      }
      const res = await fetch(`/api/projects/${id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: currentStatus === 'paused' ? 'resume' : 'start', timeoutMs: project?.timeoutMs }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        notify(data.error || `启动队列失败（${res.status}）`, 'fail');
        return false;
      }
      setQueueStatus('running');
      return true;
    } catch (error) {
      notify(`启动队列失败：${String(error)}`, 'fail');
      return false;
    } finally {
      await loadProject();
    }
  }, [id, project?.timeoutMs, queueStatus, loadProject, notify]);

  const handleRetry = async (jobId: string) => {
    const job = project?.jobs.find((item) => item.id === jobId);
    const action = job?.status === 'needs_check' ? 'resume-poll' : 'retry';
    try {
      const res = await fetch(`/api/jobs/${jobId}/${action}`, { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        notify(data.error || `重试失败（${res.status}）`, 'fail');
        return;
      }
      await loadProject();
    } catch (error) {
      notify(`重试失败：${String(error)}`, 'fail');
    }
  };

  const handleMark = async (jobId: string, mark: string) => {
    await fetch(`/api/jobs/${jobId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mark }),
    });
    await loadProject();
  };

  const handleRegenerate = async (jobId: string, prompt: string, providerId: string, requestKey: string) => {
    // 不传 referenceImageIds：沿用这个任务原来的参考图（传空数组会把参考图清掉）。
    try {
      const res = await fetch(`/api/jobs/${jobId}/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          inputSource: 'original',
          providerId: providerId || undefined,
          markOriginal: true,
          requestKey,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        notify(`重新生成失败：${data.error || '未知错误'}`, 'fail');
        return;
      }
      await ensureQueueRunning();
    } catch (error) {
      notify(`重新生成失败：${String(error)}`, 'fail');
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    try {
      const res = await fetch(`/api/images/${assetId}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) notify(data.error || '这张图已经被引用，不能删', 'warn');
        else notify(`删除失败：${data.error || '未知错误'}`, 'fail');
        return;
      }
    } catch {
      notify('删除失败，网络错误，请稍后重试', 'fail');
      return;
    }
    setSelectedSceneSeedIds((prev) => prev.filter((assetId2) => assetId2 !== assetId));
    await loadProject();
  };

  const loadSceneRefs = useCallback(async () => {
    const read = cache?.beginRead('scene-references', id);
    try {
      const res = await fetch(`/api/projects/${id}/scene-references`, { signal: read?.signal });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data) || (read && !cache?.accepts(read))) return;
      const refs = getActiveSceneReferences(data as SceneReferenceRecord[]);
      setSceneRefList(refs);
      if (currentBundle.current) {
        currentBundle.current = { ...currentBundle.current, sceneReferences: refs };
        cache?.seed('project', projectSnapshot(currentBundle.current), id);
      }
      return refs;
    } catch { /* ignore */ }
  }, [cache, id]);

  useEffect(() => {
    if (team) return;
    const timer = window.setTimeout(() => { void loadSceneRefs(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadSceneRefs, team]);

  const submitSceneRefUpdate = async (errorLabel: string, update: () => Promise<void>) => {
    if (sceneRefSubmission.current) return;
    sceneRefSubmission.current = true;
    setSceneRefSubmitting(true);
    try {
      await update();
      if (team) void loadWorkbenchProgress();
    } catch (error) {
      notify(`${errorLabel}：${error instanceof Error ? error.message : String(error)}`, 'fail');
    } finally {
      await loadSceneRefs();
      sceneRefSubmission.current = false;
      setSceneRefSubmitting(false);
    }
  };

  const handleSetSceneRef = (jobId: string, imageAssetId: string, scenePrompt: string) =>
    submitSceneRefUpdate('设为场景参考图失败', async () => {
      const res = await fetch(`/api/projects/${id}/scene-references`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenePrompt, imageAssetId, sourceJobId: jobId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || `请求失败（${res.status}）`);
      if (typeof data.id !== 'string' || typeof data.name !== 'string') {
        throw new Error('服务端未返回场景参考图');
      }
      const ref = { id: data.id, name: data.name, imageAssetId };
      setSceneRefList((current) => [ref, ...(current ?? []).filter((item) => item.id !== ref.id)]);
      notify(`已设为场景参考图（${ref.name}）`, 'ok');
    });

  const handleCancelSceneRef = (imageAssetId: string) =>
    submitSceneRefUpdate('取消场景参考图失败', async () => {
      const refs = await loadSceneRefs();
      if (!refs) throw new Error('无法读取已有场景参考图，请稍后重试');
      const results = await Promise.allSettled(refs.filter((ref) => ref.imageAssetId === imageAssetId).map(async (ref) => {
        const res = await fetch(`/api/scene-references/${ref.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'archived' }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.message || data.error || `请求失败（${res.status}）`);
        }
        return ref.id;
      }));
      const removed = new Set(results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []));
      setSceneRefList((current) => current?.filter((ref) => !removed.has(ref.id)) ?? null);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) {
        if (removed.size === 0) throw failure.reason;
        notify(`已取消 ${removed.size} 条参考记录，仍有 ${results.length - removed.size} 条未能取消，请重试`, 'warn');
        return;
      }
      notify('已取消场景参考图', 'ok');
    });

  const openApplySceneModal = async (shotSetId: string) => {
    const refs = await loadSceneRefs() ?? sceneRefs;
    setApplySceneModal(shotSetId);
    setApplySceneRefId(refs.length === 1 ? refs[0].id : '');
    setApplyScenePrompt(project?.shotPrompt || '');
    setApplySceneRequestKey(crypto.randomUUID());
  };

  const closeApplySceneModal = useCallback(() => {
    if (!applySceneSubmitting) setApplySceneModal(null);
  }, [applySceneSubmitting]);

  const applySceneToShotSet = async (shotSetId: string, generation: ShotSetSceneGeneration) => {
    const res = await fetch(`/api/shot-sets/${shotSetId}/apply-scene`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(generation),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `提交失败（${res.status}）`);
    const queueRunning = await ensureQueueRunning();
    return { jobCount: data.jobCount as number, queueRunning };
  };

  const handleApplySceneSubmit = async () => {
    if (applySceneSubmitting) return;
    if (!applySceneModal || !applySceneRefId || !applyScenePrompt.trim()) {
      notify('请选择场景参考图并填写提示词', 'warn');
      return;
    }
    setApplySceneSubmitting(true);
    try {
      const { jobCount, queueRunning } = await applySceneToShotSet(applySceneModal, {
        sceneReferenceId: applySceneRefId,
        prompt: applyScenePrompt.trim(),
        providerId: project?.providerId || undefined,
        requestKey: applySceneRequestKey,
      });
      setApplySceneModal(null);
      void loadWorkbenchProgress();
      if (queueRunning) notify(`已创建 ${jobCount} 个任务`, 'ok');
      else notify(`已创建 ${jobCount} 个任务，等待队列启动`, 'warn');
    } catch (error) {
      notify(`应用失败：${error instanceof Error ? error.message : String(error)}`, 'fail');
    } finally {
      setApplySceneSubmitting(false);
    }
  };

  const showStoryboardShell = useCallback(() => {
    if (storyboardShellTimer.current !== null) window.clearTimeout(storyboardShellTimer.current);
    setStoryboardShellVisible(true);
    storyboardShellTimer.current = window.setTimeout(() => {
      storyboardShellTimer.current = null;
      setStoryboardShellVisible(false);
    }, 200);
  }, []);

  const goTab = (next: WorkbenchTabId, filmShotSet?: string) => {
    const nextParams = new URLSearchParams(searchParams.toString());
    nextParams.set('tab', next);
    if (filmShotSet) {
      nextParams.set('filmShotSet', filmShotSet);
      nextParams.delete('filmGroup');
      nextParams.delete('filmClip');
    }
    const search = nextParams.toString();
    if (search === searchParams.toString()) return;
    if (next === 'storyboard') showStoryboardShell();
    setLocation({ route: paramsFromRoute, search });
    const href = `/projects/${encodeURIComponent(id)}?${search}`;
    if (updateProjectLocation) updateProjectLocation(href);
    else window.history.pushState(null, '', href);
  };

  const onMixcutTargetChange = (target: { shotSetId?: string; groupId?: string; clipId?: string }) => {
    if (view?.targetProject() && view.targetProject() !== id) return;
    const params = new URLSearchParams(window.location.search);
    const here = window.location.pathname === `/projects/${encodeURIComponent(id)}`;
    if (parseWorkbenchTab((here ? params : searchParams).get('tab')) !== 'final-edit') return;
    const nextParams = new URLSearchParams(here ? params : searchParams);
    for (const [key, value] of [
      ['filmShotSet', target.shotSetId], ['filmGroup', target.groupId], ['filmClip', target.clipId],
    ] as const) {
      if (value) nextParams.set(key, value);
      else nextParams.delete(key);
    }
    const search = nextParams.toString();
    if (search === searchParams.toString()) return;
    setLocation({ route: paramsFromRoute, search });
    const href = `/projects/${encodeURIComponent(id)}?${search}`;
    if (updateProjectLocation) updateProjectLocation(href, true);
    else window.history.replaceState(null, '', href);
  };

  if (loading) {
    return (
      <div className="text-center py-16">
        <div className="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" />
        <p className="text-ink-tertiary">加载项目...</p>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="text-center py-20">
        <p className="text-ink-secondary">项目不存在</p>
        <Link href="/projects" className="link-accent mt-2 inline-block">返回项目空间</Link>
      </div>
    );
  }

  const projectInfo: ProjectInfoValue = {
    id: project.id,
    name: project.name,
    productName: project.productName || '',
    productCode: project.productCode || '',
    productCategory: project.productCategory || '',
    storeCode: project.storeCode || '',
    productSubmodel: project.productSubmodel || '',
    productionType: project.productionType || '',
    editorName: project.editorName || '',
    namingDate: project.namingDate || '',
    hasExportIdentity: Boolean(project.currentExportIdentityId),
  };

  const hasJobs = project.jobs.length > 0;
  const hasAnyMaterial = project.images.length > 0 || hasJobs;
  // 项目已在客户端加载；团队会话未返回时先按员工视角显示。
  const hideTechnicalDetails = team && role !== 'admin';

  const applySceneItems: ImagePickerItem[] = applySceneModal ? sceneRefs.map((ref) => {
    const asset = project.images.find((img) => img.id === ref.imageAssetId);
    return { id: ref.id, label: ref.name, filename: ref.imageFilename, imageUrl: asset?.imageUrl };
  }) : [];

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3">
      <div data-project-chrome>
      <PageToolbar
        role={role ?? 'employee'}
        title={project.name}
        back={{ href: '/projects', label: '返回' }}
        actions={<>
          <ToolbarButton icon="logs" label="运行日志" onClick={() => setLogOpen(true)} />
          <ToolbarButton icon="settings" onClick={() => setProjectInfoOpen(true)}>项目信息</ToolbarButton>
          <a className="cap" href={`/api/projects/${id}/creative-package`}>
            <Icon name="download" size={15} />导出项目包
          </a>
        </>}
      />
      </div>

      <div data-project-chrome className="flex flex-wrap items-center gap-3">
        <WorkbenchStepNav
          active={activeTab}
          onChange={goTab}
          onPrefetchStep={prefetchStep}
          onPrepareStep={(next) => { if (next === 'storyboard') showStoryboardShell(); }}
          progress={{ ...(progress?.projectId === id ? progress.counts : undefined), sceneRefs: sceneRefs.length }}
        />
        {showImageQueue && (running ? (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <span className="inline-flex items-center gap-1.5"><i className="status-dot-run" />队列运行中</span>
            <ToolbarButton onClick={() => void handleAction('pause')} disabled={!!actionLoading}>暂停</ToolbarButton>
            <ToolbarButton onClick={() => void handleAction('cancel')} disabled={!!actionLoading}>取消</ToolbarButton>
          </div>
        ) : queueStatus === 'paused' ? (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <span className="inline-flex items-center gap-1.5"><i className="status-dot-warn" />队列已暂停</span>
            <ToolbarButton onClick={() => void handleAction('resume')} disabled={!!actionLoading}>继续</ToolbarButton>
            <ToolbarButton onClick={() => void handleAction('cancel')} disabled={!!actionLoading}>取消</ToolbarButton>
          </div>
        ) : hasJobs ? (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <span className="inline-flex items-center gap-1.5"><i className="status-dot-idle" />队列空闲</span>
            <ToolbarButton onClick={() => void handleAction('start')} disabled={!!actionLoading}>开始</ToolbarButton>
          </div>
        ) : null)}
      </div>

      <div className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col">
        <div
          className="pointer-events-none absolute inset-0 z-30 flex min-h-0 flex-col bg-surface p-4"
          style={{ visibility: storyboardShellVisible ? 'visible' : 'hidden' }}
        >
          <CachedStoryboardShell projectId={project.id} marker={storyboardShellVisible} />
        </div>
        {visited.has('scene') && <StepContainer active={panelKey === 'scene'}>
          <SceneStep
            active={panelKey === 'scene'}
            team={team}
            projectId={project.id}
            imageSize={project.size}
            seedImages={sceneSeedImages}
            selectedSeedId={activeSceneSeedId}
            onSelectSeed={(nextId) => setSelectedSceneSeedIds([nextId])}
            jobs={sceneJobs}
            images={project.images}
            providers={providers}
            sceneReferences={sceneReferenceByImageId}
            defaultPrompt={project.scenePrompt || ''}
            defaultProviderId={project.providerId || ''}
            onStart={ensureQueueRunning}
            onNotify={notify}
            onMark={handleMark}
            onRetry={handleRetry}
            onRegenerate={handleRegenerate}
            onSetSceneRef={handleSetSceneRef}
            onCancelSceneRef={handleCancelSceneRef}
            sceneRefSubmitting={sceneRefSubmitting}
            onGoStep={goTab}
            onDeleteAsset={handleDeleteAsset}
            loadProject={loadProject}
          />
        </StepContainer>}

        {reworks.map(({ key, groupId, clipId, step }) => (
          <StepContainer key={key} active={panelKey === key}>
            <ReassembledReworkPanel groupId={groupId} clipId={clipId} step={step} active={panelKey === key} />
          </StepContainer>
        ))}

        <StepContainer active={panelKey === 'storyboard'}>
          <ProgressiveStep enabled={visited.has('storyboard')} shell={<CachedStoryboardShell projectId={project.id} marker={false} />}>
            <ShotSetStep active={panelKey === 'storyboard'}
              team={team}
              projectId={project.id}
              providerOptions={providers}
              shotSourceImages={shotSourceImages}
              images={project.images}
              sceneReferences={sceneRefs}
              jobs={shotJobs}
              onUploaded={loadProject}
              defaultShotPrompt={project.shotPrompt || ''}
              defaultProviderId={project.providerId}
              onApplyScene={(shotSetId) => void openApplySceneModal(shotSetId)}
              onGenerate={applySceneToShotSet}
              onRefreshProgress={loadWorkbenchProgress}
              onNotify={notify}
              onGoStep={goTab}
              onShotChanged={async () => { await Promise.all([ensureQueueRunning(), loadWorkbenchProgress()]); }}
              onDeleteAsset={handleDeleteAsset}
            />
          </ProgressiveStep>
        </StepContainer>

        {visited.has('script') && <StepContainer active={panelKey === 'script'}>
          <ScriptStudioPanel active={panelKey === 'script'}
            projectId={project.id}
            hideTechnicalDetails={hideTechnicalDetails}
            onGoStep={goTab}
          />
        </StepContainer>}

        {visited.has('video') && <StepContainer active={panelKey === 'video'}>
            {/* 08 号票：第 4 步占满内容区（三栏由面板自己排），不再用整页宽的
                `.video-generation-section` 全宽壳——它按 100vw 计算会越过侧栏、横向溢出。 */}
            <div className="video-generation-section flex min-h-0 min-w-0 flex-1 flex-col">
              <VideoGenerationPanel
                active={panelKey === 'video'}
                projectId={project.id}
                hideTechnicalDetails={hideTechnicalDetails}
                onNotify={notify}
                onGoStep={goTab}
                onGoMixcut={(shotSetId) => goTab('final-edit', shotSetId)}
              />
            </div>
        </StepContainer>}

        <StepContainer active={panelKey === 'final-edit'}>
            {panelKey === 'final-edit' && !hasAnyMaterial ? (
              <StepEmptyBanner
                title="还没有可用视频"
                description="先在「视频」做好视频，这里才能混剪。"
              />
            ) : null}
            <MixcutWorkspace
              active={panelKey === 'final-edit'}
              enabled={visited.has('final-edit')}
              target={{ shotSetId: filmShotSet ?? undefined, groupId: filmGroup ?? undefined, clipId: filmClip ?? undefined }}
              onTargetChange={onMixcutTargetChange}
              projectId={project.id}
              projectName={project.name}
              projectInfo={projectInfo}
              onProjectInfoChange={handleProjectInfoSaved}
            />
        </StepContainer>
      </div>

      <LogDrawer open={logOpen} projectId={project.id} autoRefresh={logOpen} onClose={() => setLogOpen(false)} />
      <ToastViewport toasts={toasts} dismiss={dismiss} />

      <ProjectInfoDialog
        open={projectInfoOpen}
        project={projectInfo}
        intent="edit"
        onClose={() => setProjectInfoOpen(false)}
        onSaved={handleProjectInfoSaved}
      />

      {applySceneModal ? (
        <Dialog
          open
          width="wide"
          title="选择新场景图并生成分镜"
          onClose={closeApplySceneModal}
          footer={(
            <>
              <button type="button" onClick={closeApplySceneModal} disabled={applySceneSubmitting} className="btn-secondary btn-sm ml-auto">取消</button>
              <button type="button" onClick={() => void handleApplySceneSubmit()} disabled={applySceneSubmitting || !applySceneRefId || !applyScenePrompt.trim()} className="btn-primary btn-sm">
                {applySceneSubmitting ? '提交中…' : '创建任务并开始'}
              </button>
            </>
          )}
        >
          <div className="space-y-5">
            <div>
              <span className="label generation-label">选择场景参考图</span>
              <ImagePickerGrid
                team={team}
                items={applySceneItems}
                selectedId={applySceneRefId}
                onSelect={setApplySceneRefId}
                emptyText="当前项目没有可用的场景参考图，请先在第 1 步把候选设为场景参考图。"
              />
            </div>
            <div>
              <label className="label generation-label" htmlFor="apply-scene-prompt">提示词模板</label>
              <textarea id="apply-scene-prompt" value={applyScenePrompt} onChange={(event) => setApplyScenePrompt(event.target.value)} rows={4} className="input-field generation-control generation-textarea apply-scene-textarea" />
              <p className="generation-helper">每张分镜图会作为图1（底图），场景参考图作为图2（参考图）</p>
            </div>
            <div>
              <span className="label generation-label">生成模型</span>
              <p className="text-sm text-ink">
                {project.providerId === UNIFIED_IMAGE_ANCHOR_ID
                  ? UNIFIED_IMAGE_DISPLAY_NAME
                  : `${project.provider?.name || project.providerId}（${project.model}）`}
              </p>
              <p className="generation-helper">
                {project.providerId === UNIFIED_IMAGE_ANCHOR_ID
                  ? '系统按项目锁定的清晰度与比例自动选择兼容通道；每条分镜任务独立计算提交次数。'
                  : '沿用项目当前供应商与模型。'}
              </p>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
