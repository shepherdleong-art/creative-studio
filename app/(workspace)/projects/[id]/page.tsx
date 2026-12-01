'use client';
import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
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
import { useProjectWorkbenchSession } from '@/components/workbench/ProjectWorkbenchSession';
import { readWorkbenchImageModels } from '@/components/workbench/image-model-options';
import type { WorkbenchProgress } from '@/lib/project-progress-query';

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

interface ProjectWorkbenchBundle extends Project {
  queueStatus: QueueStatus;
  workbenchProgress: WorkbenchProgress;
  sceneReferences: SceneReferenceRecord[];
}

async function readWorkbenchBundle(projectId: string): Promise<ProjectWorkbenchBundle> {
  const response = await fetch(`/api/projects/${projectId}?include=workbench`, { cache: 'no-store' });
  if (!response.ok) throw new Error('项目工作台读取失败');
  return response.json() as Promise<ProjectWorkbenchBundle>;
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
export default function ProjectDetailPage() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const id = params.id as string;
  const activeTab = parseWorkbenchTab(searchParams.get('tab'));

  const [project, setProject] = useState<Project | null>(null);
  const [providers, setProviders] = useState<WorkbenchProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const session = useProjectWorkbenchSession();
  const role = session?.role;
  const team = Boolean(session);
  const [queueStatus, setQueueStatus] = useState<QueueStatus>('idle');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [sceneRefList, setSceneRefList] = useState<SceneReferenceRecord[] | null>(null);
  const sceneRefs = sceneRefList ?? EMPTY_SCENE_REFERENCES;
  const [sceneRefSubmitting, setSceneRefSubmitting] = useState(false);
  const sceneRefSubmission = useRef(false);
  const [applySceneModal, setApplySceneModal] = useState<string | null>(null);
  const [applySceneRefId, setApplySceneRefId] = useState('');
  const [applyScenePrompt, setApplyScenePrompt] = useState('');
  const [applySceneRequestKey, setApplySceneRequestKey] = useState('');
  const [applySceneSubmitting, setApplySceneSubmitting] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [projectInfoOpen, setProjectInfoOpen] = useState(false);
  const [selectedSceneSeedIds, setSelectedSceneSeedIds] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ projectId: string; counts: WorkbenchProgress }>();
  const progressRequest = useRef<AbortController | null>(null);
  const projectRequest = useRef<AbortController | null>(null);
  const initialWorkbench = useRef<{ projectId: string; pending: Promise<ProjectWorkbenchBundle> } | null>(null);
  const { notify, toasts, dismiss } = useToast();

  const running = queueStatus === 'running';
  const showImageQueue = activeTab === 'scene' || activeTab === 'storyboard';
  const allowBackgroundProgress = !team || queueStatus === 'idle';

  const handleProjectInfoSaved = useCallback((nextProject: ProjectInfoValue) => {
    projectRequest.current?.abort();
    setProject((current) => current ? { ...current, ...nextProject } : current);
  }, []);

  const loadProject = useCallback(async () => {
    projectRequest.current?.abort();
    const controller = new AbortController();
    projectRequest.current = controller;
    const options = { signal: controller.signal, cache: 'no-store' as const };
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
      if (!controller.signal.aborted) setProject(details);
      const status = await (queue ?? readQueue());
      if (status && !controller.signal.aborted) setQueueStatus(status);
    } catch (err) {
      if (!controller.signal.aborted) console.error(err);
    } finally {
      if (projectRequest.current === controller) projectRequest.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [id, team]);

  useEffect(() => {
    if (team) return;
    const timer = window.setTimeout(() => { void loadProject(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadProject, team]);

  useEffect(() => () => projectRequest.current?.abort(), []);

  useEffect(() => {
    if (!team) return;
    // Effect replay during hydration should subscribe to the same request.
    if (initialWorkbench.current?.projectId !== id) {
      initialWorkbench.current = { projectId: id, pending: readWorkbenchBundle(id) };
    }
    let active = true;
    void initialWorkbench.current.pending
      .then(({ queueStatus, workbenchProgress, sceneReferences, ...details }) => {
        if (!active) return;
        setProject(details);
        setQueueStatus(queueStatus);
        setProgress({ projectId: id, counts: workbenchProgress });
        setSceneRefList(sceneReferences);
      })
      .catch((error) => { if (active) console.error(error); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, team]);

  const loadWorkbenchProgress = useCallback(async () => {
    progressRequest.current?.abort();
    const controller = new AbortController();
    progressRequest.current = controller;
    try {
      const res = await fetch(`/api/projects/${id}/workbench-progress`, { signal: controller.signal });
      if (!res.ok) return;
      const counts = await res.json() as WorkbenchProgress;
      if (!controller.signal.aborted) setProgress({ projectId: id, counts });
    } catch (error) {
      if (!controller.signal.aborted) console.error(error);
    } finally {
      if (progressRequest.current === controller) progressRequest.current = null;
    }
  }, [id]);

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
    readWorkbenchImageModels(session?.scope)
      .then((models) => {
        if (active) setProviders(models);
      })
      .catch(console.error);
    return () => { active = false; };
  }, [session?.scope]);

  useEffect(() => {
    if (queueStatus === 'idle') return;
    const interval = setInterval(() => { if (!projectRequest.current) void loadProject(); }, 2000);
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
    try {
      const res = await fetch(`/api/projects/${id}/scene-references`);
      const data = await res.json();
      if (!res.ok || !Array.isArray(data)) return;
      const refs = getActiveSceneReferences(data as SceneReferenceRecord[]);
      setSceneRefList(refs);
      return refs;
    } catch { /* ignore */ }
  }, [id]);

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

  const goTab = (next: WorkbenchTabId, filmShotSet?: string) => {
    const nextParams = new URLSearchParams(searchParams.toString());
    nextParams.set('tab', next);
    if (filmShotSet) {
      nextParams.set('filmShotSet', filmShotSet);
      nextParams.delete('filmGroup');
      nextParams.delete('filmClip');
    }
    // 用 Next 的客户端路由推地址：与链接跳转一致（地址栏可分享、后退可用），
    // 但不会触发整页刷新，切步骤时第 3/4/5 步的组件状态保留在各自 tab 里。
    router.replace(`/projects/${id}?${nextParams.toString()}`, { scroll: false });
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

      <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col">
        {activeTab === 'scene' ? (
          <SceneStep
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
        ) : null}

        {(activeTab === 'storyboard' || activeTab === 'video') && searchParams.get('filmGroup') && searchParams.get('filmClip') ? (
          <ReassembledReworkPanel
            key={`${activeTab}:${searchParams.get('filmGroup')}:${searchParams.get('filmClip')}`}
            groupId={searchParams.get('filmGroup')!}
            clipId={searchParams.get('filmClip')!}
            step={activeTab}
          />
        ) : null}

        {activeTab === 'storyboard' && !(searchParams.get('filmGroup') && searchParams.get('filmClip')) ? (
          <ShotSetStep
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
        ) : null}

        {activeTab === 'script' ? (
          <ScriptStudioPanel
            projectId={project.id}
            hideTechnicalDetails={hideTechnicalDetails}
            onGoStep={goTab}
          />
        ) : null}

        {activeTab === 'video' && !(searchParams.get('filmGroup') && searchParams.get('filmClip')) ? (
          <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3">
            {/* 08 号票：第 4 步占满内容区（三栏由面板自己排），不再用整页宽的
                `.video-generation-section` 全宽壳——它按 100vw 计算会越过侧栏、横向溢出。 */}
            <div className="video-generation-section flex min-h-0 min-w-0 flex-1 flex-col">
              <VideoGenerationPanel
                projectId={project.id}
                hideTechnicalDetails={hideTechnicalDetails}
                onNotify={notify}
                onGoStep={goTab}
                onGoMixcut={(shotSetId) => goTab('final-edit', shotSetId)}
              />
            </div>
          </div>
        ) : null}

        {activeTab === 'final-edit' ? (
          <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3">
            {!hasAnyMaterial ? (
              <StepEmptyBanner
                title="还没有可用视频"
                description="先在「视频」做好视频，这里才能混剪。"
              />
            ) : null}
            <MixcutWorkspace
              projectId={project.id}
              projectName={project.name}
              projectInfo={projectInfo}
              onProjectInfoChange={handleProjectInfoSaved}
            />
          </div>
        ) : null}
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
