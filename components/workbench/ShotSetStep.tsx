'use client';

import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';

import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Segmented, Tag } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import type { ToastNotify } from '@/components/ui/Toast';
import ImagePickerGrid, { type ImagePickerItem } from '@/components/ImagePickerGrid';
import HoverZoomImage from '@/components/HoverZoomImage';
import ImagePreview from '@/components/media/ImagePreview';
import { useTeamStepPreview } from '@/components/team/TeamViewContext';
import { afterStepPaint } from './after-step-paint';
import { MAX_SHOTS_PER_SET } from '@/lib/shot-set-domain';
import { IMAGE_SAFETY_MESSAGE } from '@/lib/image-safety-rejection';
import { parseRedoReferenceIds } from '@/lib/shot-redo-state';
import { UNIFIED_IMAGE_ANCHOR_ID, UNIFIED_IMAGE_MODEL_KEY } from '@/lib/media-core/unified-media/catalog';
import type { SceneReferenceRecord } from '@/lib/result-gallery-jobs';
import {
  canMarkShotAvailable,
  canRegenerateShot,
  canRetryShot,
  canStepShotVersion,
  clampIndex,
  formatLatestShotVersionHint,
  formatShotVersionAriaLabel,
  formatShotVersionSummary,
  formatShotVersionTag,
  getOpeningShotId,
  isOpeningShot,
  movePickedToFront,
  removePickedId,
  resolveShotResultState,
  resolveShotVersion,
  stepIndex,
  stepShotVersion,
  togglePickedId,
  toggleSelectAll,
  type ShotResultState,
  type SceneViewMode,
} from '@/lib/workbench-shots';
import { MainHead, PaneHead, PaneList, SettingsHeading, StepFrame } from './Frame';
import { StepEmpty } from './StepEmpty';
import UploadDrop from './UploadDrop';
import s from './workbench.module.css';
import type { WorkbenchImage, WorkbenchProvider } from './types';
import type { WorkbenchTabId } from './WorkbenchStepNav';

export interface ShotSetSceneGeneration {
  sceneReferenceId: string;
  prompt: string;
  providerId?: string;
  requestKey: string;
}

interface ShotCandidate {
  shotId: string;
  jobId: string;
  imageAssetId: string;
  createdAt: string;
  filename?: string;
  imageUrl?: string;
  jobStatus?: string;
  jobPrompt?: string;
  referenceImageIds?: string;
  providerId?: string;
  model?: string;
  unifiedModel?: string | null;
  size?: string;
  quality?: string;
}

interface Shot {
  id: string;
  indexNum: number;
  sourceImageId: string;
  sourceFilename: string;
  sourceImageUrl?: string;
  latestGeneratedImageId?: string;
  generatedFilename?: string;
  generatedImageUrl?: string;
  latestJobId?: string;
  jobStatus?: string;
  jobErrorMessage?: string | null;
  jobPrompt?: string;
  referenceImageIds?: string;
  providerId?: string;
  model?: string;
  unifiedModel?: string | null;
  size?: string;
  quality?: string;
  reviewMark?: string;
  resultCandidates?: ShotCandidate[];
}

interface ShotSet {
  id: string;
  name: string;
  productCode?: string;
  category?: string;
  shotCount: number;
  generatedCount: number;
  approvedCount: number;
  status: string;
  kind?: string;
  sceneReferenceId?: string;
  createdAt: string;
}

interface ShotSetDetail {
  status?: string;
  shots: Shot[];
  sceneRefName?: string | null;
  sceneRefImageUrl?: string | null;
}

interface ShotSetRead {
  detail?: ShotSetDetail;
  error?: string;
  preview?: boolean;
}

interface ShotSetFirstDetail {
  sets: ShotSet[];
  initialSetId: string | null;
  initialDetail: ShotSetDetail | null;
}

function shotSetPreview(detail: ShotSetDetail): ShotSetDetail {
  return {
    status: detail.status,
    sceneRefName: detail.sceneRefName,
    sceneRefImageUrl: detail.sceneRefImageUrl,
    shots: detail.shots.map((shot) => ({
      id: shot.id,
      indexNum: shot.indexNum,
      sourceImageId: shot.sourceImageId,
      sourceFilename: shot.sourceFilename,
      sourceImageUrl: shot.sourceImageUrl,
      latestGeneratedImageId: shot.latestGeneratedImageId,
      generatedFilename: shot.generatedFilename,
      generatedImageUrl: shot.generatedImageUrl,
      latestJobId: shot.latestJobId,
      jobStatus: shot.jobStatus,
      reviewMark: shot.reviewMark,
      resultCandidates: shot.resultCandidates?.map((candidate) => ({
        shotId: candidate.shotId,
        jobId: candidate.jobId,
        imageAssetId: candidate.imageAssetId,
        createdAt: candidate.createdAt,
        filename: candidate.filename,
        imageUrl: candidate.imageUrl,
        jobStatus: candidate.jobStatus,
      })),
    })),
  };
}

const STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  generating: '生成中',
  completed: '已完成',
  reviewing: '审核中',
  approved: '已通过',
  video_ready: '待生成视频',
};

const MARK_LABELS: Record<string, string> = { available: '可用', rework: '待返工', discard: '废弃' };

const SHOT_STATE_LABELS: Record<ShotResultState, string> = {
  empty: '未生成',
  queued: '排队中',
  generating: '生成中',
  checking: '结果确认中',
  failed: '失败',
  succeeded: '未标记',
};

function markTone(state: ShotResultState): 'ok' | 'warn' | 'fail' | 'run' | 'idle' {
  if (state === 'succeeded') return 'ok';
  if (state === 'failed') return 'fail';
  if (state === 'queued' || state === 'generating' || state === 'checking') return 'run';
  return 'idle';
}

/**
 * 第 2 步 分镜（07 号票）。
 *
 * 左栏 = 分镜组列表 + 「上传原始分镜图」；中间默认**原图与结果并排**，
 * 显示「第 N 版（共 M 版）」并可切历史版本；右栏 = 这一组的设置与重做。
 *
 * 验收点都在这里：拖入/多选上传、全选再点取消、悬停「设为开场」、
 * 左右键切分镜、失败分镜写明原因且不能标可用、删除分镜组前确认。
 */
export default function ShotSetStep({
  projectId,
  team = false,
  active = true,
  providerOptions,
  shotSourceImages,
  images,
  sceneReferences,
  jobs,
  defaultShotPrompt,
  defaultProviderId,
  onUploaded,
  onApplyScene,
  onGenerate,
  onRefreshProgress,
  onNotify,
  onGoStep,
  onShotChanged,
  onDeleteAsset,
}: {
  projectId: string;
  team?: boolean;
  active?: boolean;
  providerOptions: WorkbenchProvider[];
  shotSourceImages: WorkbenchImage[];
  images: WorkbenchImage[];
  sceneReferences: SceneReferenceRecord[];
  jobs: Array<{ id: string; status: string; outputImageId?: string }>;
  defaultShotPrompt: string;
  defaultProviderId: string;
  onUploaded: () => void | Promise<void>;
  onApplyScene: (shotSetId: string) => void;
  onGenerate: (setId: string, generation: ShotSetSceneGeneration) => Promise<{ jobCount: number; queueRunning: boolean }>;
  onRefreshProgress: () => Promise<void>;
  onNotify: ToastNotify;
  onGoStep: (step: WorkbenchTabId) => void;
  onShotChanged: () => void | Promise<void>;
  onDeleteAsset: (assetId: string) => void | Promise<void>;
}) {
  const [initialBootstrap, publishBootstrap] = useTeamStepPreview<ShotSetFirstDetail>(
    team ? projectId : undefined, 'storyboard-initial',
  );
  const [initialSets, publishSets] = useTeamStepPreview<ShotSet[]>(team ? projectId : undefined, 'storyboard-sets');
  const [initialShots, publishShots] = useTeamStepPreview<{ setId: string; detail: ShotSetDetail }>(
    team ? projectId : undefined, 'storyboard-shots',
  );
  const previewPublishers = useRef({ publishBootstrap, publishSets, publishShots });
  const bootstrapSets = initialBootstrap?.sets ?? initialSets;
  const initialDetail = initialShots?.detail ?? initialBootstrap?.initialDetail ?? null;
  const initialSetId = initialShots?.setId ?? initialBootstrap?.initialSetId ?? null;
  const [sets, setSets] = useState<ShotSet[]>(() => bootstrapSets ?? []);
  const [loading, setLoading] = useState(bootstrapSets === undefined);
  const [selectedSetId, setSelectedSetId] = useState<string | null>(() => initialSetId);
  const [shotReads, setShotReads] = useState(() => new Map<string, ShotSetRead>(
    initialDetail && initialSetId ? [[initialSetId, { detail: initialDetail, preview: true }]] : [],
  ));
  const shotRequests = useRef(new Map<string, { controller: AbortController; promise: Promise<void> }>());
  const setsRequest = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);
  const firstDetailSetId = useRef(initialDetail && initialSetId ? initialSetId : null);
  const hasCachedFirstDetail = useRef(Boolean(initialDetail && initialSetId));
  const activeRef = useRef(active);
  const [shotIndex, setShotIndex] = useState(0);
  const [view, setView] = useState<SceneViewMode>('compare');
  const [versionBusy, setVersionBusy] = useState(false);
  // 错误按分镜记：切到别的分镜时旧错误自动失效，不用 effect 回写 state。
  const [versionError, setVersionError] = useState<{ shotId: string; message: string } | null>(null);
  const [redoPrompt, setRedoPrompt] = useState('');
  const [redoProviderId, setRedoProviderId] = useState('');
  // null 表示未改动，提交时沿用原任务；[] 表示用户明确取消所有参考图。
  const [redoReferenceIds, setRedoReferenceIds] = useState<string[] | null>(null);
  const [referencePickerOpen, setReferencePickerOpen] = useState(false);
  const [redoing, setRedoing] = useState(false);
  const [markingShots, setMarkingShots] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ShotSet | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const redoInitKeyRef = useRef('');

  const selectableProviders = useMemo(
    () => providerOptions.filter((provider) => provider.enabled && provider.hasApiKey),
    [providerOptions],
  );
  const effectiveProviderId = selectableProviders.some((provider) => provider.id === redoProviderId)
    ? redoProviderId
    : selectableProviders[0]?.id ?? '';
  const selectedProvider = selectableProviders.find((provider) => provider.id === effectiveProviderId);
  const unifiedSelection = selectedProvider?.type === 'unified-image'
    && selectedProvider.model === UNIFIED_IMAGE_MODEL_KEY;

  useLayoutEffect(() => {
    activeRef.current = active;
    const requests = shotRequests.current;
    return () => {
      activeRef.current = false;
      setsRequest.current?.controller.abort();
      setsRequest.current = null;
      for (const request of requests.values()) request.controller.abort();
      requests.clear();
    };
  }, [active, projectId]);

  useLayoutEffect(() => {
    previewPublishers.current = { publishBootstrap, publishSets, publishShots };
  }, [publishBootstrap, publishSets, publishShots]);

  const loadInitial = useCallback(() => {
    if (!activeRef.current) return Promise.resolve();
    setsRequest.current?.controller.abort();
    const controller = new AbortController();
    const { publishBootstrap, publishSets, publishShots } = previewPublishers.current;
    const promise = (async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const response = await fetch(`/api/projects/${projectId}/shot-sets?include=first-detail`, {
          signal,
        });
        const data = await response.json().catch(() => null) as {
          sets?: ShotSet[];
          initialSetId?: string | null;
          initialDetail?: ShotSetDetail | null;
        } | null;
        if (controller.signal.aborted || !response.ok || !data || !Array.isArray(data.sets)) return;
        const nextSets = data.sets.filter((set) => set.kind !== 'free');
        const nextInitialId = nextSets.some((set) => set.id === data.initialSetId)
          ? data.initialSetId!
          : (nextSets[0]?.id ?? null);
        const detail = data.initialDetail
          ? {
              status: data.initialDetail.status,
              shots: data.initialDetail.shots || [],
              sceneRefName: data.initialDetail.sceneRefName,
              sceneRefImageUrl: data.initialDetail.sceneRefImageUrl,
            }
          : null;
        setSets(nextSets);
        setSelectedSetId((current) => current && nextSets.some((set) => set.id === current) ? current : nextInitialId);
        if (nextInitialId && detail) {
          firstDetailSetId.current = nextInitialId;
          setShotReads((reads) => new Map(reads).set(nextInitialId, { detail }));
          publishShots({ setId: nextInitialId, detail: shotSetPreview(detail) });
        }
        publishSets(nextSets.map((set) => ({
          id: set.id, name: set.name, shotCount: set.shotCount, generatedCount: set.generatedCount,
          approvedCount: set.approvedCount, status: set.status, kind: set.kind,
          sceneReferenceId: set.sceneReferenceId, createdAt: set.createdAt,
        })));
        publishBootstrap({ sets: nextSets, initialSetId: nextInitialId, initialDetail: detail });
      } catch { /* cached content remains visible and the next refresh can reconcile */ }
      finally {
        if (setsRequest.current?.controller === controller) setsRequest.current = null;
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    setsRequest.current = { controller, promise };
    return promise;
  }, [projectId]);

  const loadSets = useCallback((afterWrite = false) => {
    if (!activeRef.current) return Promise.resolve();
    if (setsRequest.current && !afterWrite) return setsRequest.current.promise;
    setsRequest.current?.controller.abort();
    const controller = new AbortController();
    const { publishSets } = previewPublishers.current;
    const promise = (async () => {
      try {
        const response = await fetch(`/api/projects/${projectId}/shot-sets`, { signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted || !Array.isArray(data)) return;
        const nextSets = (data as ShotSet[]).filter((set) => set.kind !== 'free');
        setSets(nextSets);
        publishSets(nextSets.map((set) => ({
          id: set.id, name: set.name, shotCount: set.shotCount, generatedCount: set.generatedCount,
          approvedCount: set.approvedCount, status: set.status, kind: set.kind,
          sceneReferenceId: set.sceneReferenceId, createdAt: set.createdAt,
        })));
      } catch { /* 列表读不到就保持现状，等下一次刷新 */ }
      finally { if (setsRequest.current?.controller === controller) setsRequest.current = null; }
    })();
    setsRequest.current = { controller, promise };
    return promise;
  }, [projectId]);

  useEffect(() => {
    if (!active) return;
    const refresh = () => { void loadInitial(); };
    if (hasCachedFirstDetail.current) return afterStepPaint(refresh);
    refresh();
  }, [active, loadInitial]);

  // 当前分镜组是**派生**的：用户点过哪个就记哪个，它被删掉时自动回到第一组。
  const selectSet = (id: string | null) => { setSelectedSetId(id); setShotIndex(0); };
  const activeSetId = sets.some((set) => set.id === selectedSetId)
    ? selectedSetId
    : (sets[0]?.id ?? null);
  const activeSetIdRef = useRef(activeSetId);
  useLayoutEffect(() => { activeSetIdRef.current = activeSetId; }, [activeSetId]);

  const loadShots = useCallback((setId: string, afterWrite = false) => {
    if (!activeRef.current) return Promise.resolve();
    const requests = shotRequests.current;
    const pending = requests.get(setId);
    if (pending && !afterWrite) return pending.promise;
    pending?.controller.abort();
    const controller = new AbortController();
    const { publishShots } = previewPublishers.current;
    const promise = (async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const response = await fetch(`/api/shot-sets/${encodeURIComponent(setId)}`, { signal });
        const data = (await response.json()) as ShotSetDetail & { error?: string };
        if (!response.ok) throw new Error(data.error || '分镜组读取失败');
        if (controller.signal.aborted) return;
        const detail = { status: data.status, shots: data.shots || [], sceneRefName: data.sceneRefName, sceneRefImageUrl: data.sceneRefImageUrl };
        setShotReads((reads) => new Map(reads).set(setId, { detail }));
        if (setId === activeSetIdRef.current) publishShots({ setId, detail: shotSetPreview(detail) });
      } catch (cause) {
        if (!controller.signal.aborted) setShotReads((reads) => new Map(reads).set(setId, {
          ...reads.get(setId), error: cause instanceof Error && cause.name === 'TimeoutError' ? '读取超时，请重试。'
            : cause instanceof Error ? cause.message : '分镜组读取失败',
        }));
      } finally {
        if (requests.get(setId)?.controller === controller) requests.delete(setId);
      }
    })();
    requests.set(setId, { controller, promise });
    return promise;
  }, []);

  // 每组独立保留上次读取结果。切换和轮询共用读取，旧组回包只能更新自己的分镜。
  useEffect(() => {
    if (!active || !activeSetId) return;
    if (firstDetailSetId.current === activeSetId) {
      firstDetailSetId.current = null;
      return;
    }
    void loadShots(activeSetId);
  }, [active, activeSetId, loadShots]);

  const currentRead = activeSetId ? shotReads.get(activeSetId) : undefined;
  const currentDetail = currentRead?.detail;
  const sourcePreviewKey = currentDetail?.shots
    .map((shot) => shot.sourceImageUrl ?? '')
    .filter((url) => url.startsWith('/api/images/'))
    .map((url) => toPreviewThumbnailUrl(url))
    .join('\n');

  // 缩略条已经在加载结果图。对照画面出现后，给同组原图补上 480px 预取。
  useEffect(() => {
    if (!active || view !== 'compare' || !sourcePreviewKey) return;
    const remainingUrls = [...new Set(sourcePreviewKey.split('\n'))];
    const loading = new Set<HTMLImageElement>();
    const loadNext = () => {
      const url = remainingUrls.shift();
      if (!url) return;
      const image = new Image();
      loading.add(image);
      image.fetchPriority = 'low';
      image.onload = image.onerror = () => {
        loading.delete(image);
        loadNext();
      };
      image.src = url;
    };
    const cancel = afterStepPaint(() => { loadNext(); loadNext(); });
    return () => {
      cancel();
      for (const image of loading) {
        image.onload = image.onerror = null;
        image.removeAttribute('src');
      }
    };
  }, [active, activeSetId, sourcePreviewKey, view]);

  // 任务完成/失败时刷新组列表与当前组，生成图会自己出现。
  const jobsFingerprint = useMemo(
    () => jobs.map((job) => `${job.id}:${job.status}:${job.outputImageId || ''}`).join(','),
    [jobs],
  );
  const lastJobsFingerprint = useRef(jobsFingerprint);
  useEffect(() => {
    if (!active || lastJobsFingerprint.current === jobsFingerprint) return;
    lastJobsFingerprint.current = jobsFingerprint;
    void loadSets();
    if (activeSetId) void loadShots(activeSetId);
  }, [active, jobsFingerprint, activeSetId, loadSets, loadShots]);

  // 生成中的分镜自动轮询，直到全部出结果。
  const hasActiveShot = (currentDetail?.shots || []).some((shot) => ['pending', 'running', 'retrying', 'deferred', 'needs_check'].includes(shot.jobStatus || ''));
  useEffect(() => {
    if (!active || !activeSetId || !hasActiveShot) return;
    const timer = window.setInterval(() => { void loadShots(activeSetId); void loadSets(); }, 2500);
    return () => window.clearInterval(timer);
  }, [active, activeSetId, hasActiveShot, loadShots, loadSets]);

  const shots = currentDetail?.shots || [];
  const activeSet = sets.find((set) => set.id === activeSetId) ?? null;
  const currentShot = shots[clampIndex(shotIndex, shots.length)] as Shot | undefined;
  const showSettings = useDeferredValue(Boolean(activeSet), false);
  const currentIndex = shots.length > 0 ? clampIndex(shotIndex, shots.length) : 0;
  const markableShots = shots.filter((shot) => {
    const url = resolveShotVersion(shot).imageUrl || shot.generatedImageUrl;
    return canMarkShotAvailable(resolveShotResultState(shot.jobStatus, Boolean(url)));
  });
  const unmarkedAvailableShots = markableShots.filter((shot) => shot.reviewMark !== 'available');
  const hasGeneratedShots = (activeSet?.generatedCount ?? 0) > 0 || markableShots.length > 0;
  const reapplyingScene = Boolean(activeSet?.sceneReferenceId) && hasGeneratedShots;
  const selectedReferenceIds = [...new Set(redoReferenceIds ?? parseRedoReferenceIds(currentShot?.referenceImageIds))]
    .filter((id) => id !== currentShot?.sourceImageId);
  const referenceCandidates = (() => {
    if (!referencePickerOpen && (!showSettings || selectedReferenceIds.length === 0)) return [];
    const candidates = new Map<string, { id: string; label: string; imageUrl?: string }>();
    const add = (id: string, label: string, imageUrl?: string) => {
      if (id === currentShot?.sourceImageId || candidates.has(id)) return;
      candidates.set(id, { id, label, imageUrl: imageUrl || images.find((image) => image.id === id)?.imageUrl });
    };
    sceneReferences.forEach((ref) => add(ref.imageAssetId, ref.name));
    images.filter((image) => image.role === 'reference' || image.role === 'output')
      .forEach((image) => add(image.id, image.filename, image.imageUrl));
    currentShot?.resultCandidates?.forEach((candidate, index) => add(candidate.imageAssetId, `结果 ${index + 1}`, candidate.imageUrl));
    selectedReferenceIds.forEach((id, index) => add(id, `参考图 ${index + 1}`));
    return [...candidates.values()];
  })();

  // 版本 = 可展示候选 + 服务端选用 asset ID 的纯计算，缩略图 / 网格 / 大图共用同一份。
  // 没有结果时 current=0（不显示 V0）；旧数据没有 candidates 时回退成 V1。
  const version = useMemo(() => resolveShotVersion(currentShot), [currentShot]);
  const resultUrl = version.imageUrl || currentShot?.generatedImageUrl || '';
  const visibleVersionError = versionError && currentShot && versionError.shotId === currentShot.id
    ? versionError.message
    : '';
  const shotState = resolveShotResultState(currentShot?.jobStatus, Boolean(resultUrl));
  const showSafetyInPreview = view === 'compare' && !resultUrl && shotState === 'failed'
    && currentShot?.jobErrorMessage === IMAGE_SAFETY_MESSAGE;
  const canMark = canMarkShotAvailable(shotState);
  const canRetry = canRetryShot(shotState);
  const canRegenerate = canRegenerateShot(shotState);
  const generating = shotState === 'queued' || shotState === 'generating' || shotState === 'checking';
  // 右栏「供应商」是重做用的选择。原任务的供应商冻结在 job 行里，换了供应商后
  // 原地重试不会生效，必须走「重新生成」新建一个任务（多出一版）。
  const jobProviderId = currentShot?.providerId || '';
  const currentJobUnified = currentShot?.unifiedModel === UNIFIED_IMAGE_MODEL_KEY
    || jobProviderId === UNIFIED_IMAGE_ANCHOR_ID;
  const providerSelectionChanged = Boolean(jobProviderId)
    && Boolean(effectiveProviderId)
    && effectiveProviderId !== jobProviderId;

  // 切分镜时按「这一张的提示词/供应商」重置重做表单，同一个分镜不覆盖用户输入。
  const redoKey = currentShot ? `${currentShot.id}:${currentShot.latestJobId || ''}` : '';
  useEffect(() => {
    if (!redoKey || currentRead?.preview || redoInitKeyRef.current === redoKey) return;
    redoInitKeyRef.current = redoKey;
    setRedoPrompt(currentShot?.jobPrompt || '');
    setRedoProviderId(currentShot?.providerId || '');
    setRedoReferenceIds(null);
    setReferencePickerOpen(false);
  }, [redoKey, currentShot, currentRead?.preview]);

  // 左右键切分镜、不翻页。
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (document.querySelector('.dialog-scrim')) return;
      if (shots.length < 2) return;
      event.preventDefault();
      setShotIndex((index) => stepIndex(index, event.key === 'ArrowRight' ? 1 : -1, shots.length));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, shots.length]);

  /** 切历史版本：服务端记住选中，刷新后仍以服务端选用为准；失败不假装切换。 */
  const selectVersion = async (imageAssetId: string) => {
    if (!activeSetId || !currentShot || versionBusy) return;
    if (imageAssetId === currentShot.latestGeneratedImageId) return;
    setVersionBusy(true);
    setVersionError(null);
    try {
      const response = await fetch(`/api/shot-sets/${activeSetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shotId: currentShot.id, selectedImageAssetId: imageAssetId }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setVersionError({ shotId: currentShot.id, message: body.error || '切换版本失败，仍显示服务端原先选用的版本' });
        return;
      }
      // 只有服务端确认成功后才重新读取，不用本地临时选中冒充切换成功。
      await loadShots(activeSetId, true);
      await loadSets(true);
    } catch (cause) {
      setVersionError({
        shotId: currentShot.id,
        message: cause instanceof Error ? cause.message : '切换版本失败，仍显示服务端原先选用的版本',
      });
    } finally {
      setVersionBusy(false);
    }
  };

  const stepVersion = (delta: number) => {
    const target = stepShotVersion(version, delta);
    if (!target?.imageAssetId) return;
    void selectVersion(target.imageAssetId);
  };

  const markShots = async (shotIds: string[], reviewMark: string, bulk = false) => {
    if (!activeSetId || markingShots || shotIds.length === 0) return;
    setMarkingShots(true);
    const results = await Promise.allSettled(shotIds.map(async (shotId) => {
      const response = await fetch(`/api/shot-sets/${activeSetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shotId, reviewMark }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || body.error || `标记失败（${response.status}）`);
      }
    }));
    await Promise.all([loadShots(activeSetId, true), loadSets(true)]);
    setMarkingShots(false);

    const failed = results.filter((result) => result.status === 'rejected');
    if (bulk) {
      const message = `已将 ${results.length - failed.length} 张分镜标为可用`;
      onNotify(failed.length > 0 ? `${message}，${failed.length} 张标记失败` : message, failed.length > 0 ? 'warn' : 'ok');
    } else if (failed.length > 0) {
      const reason = failed[0].reason;
      onNotify(reason instanceof Error ? reason.message : '标记失败', 'fail');
    }
  };

  const markShot = (mark: string) => {
    if (currentShot && canMark) void markShots([currentShot.id], mark);
  };

  const handleSetsCreated = async (created: CreatedShotSetItem[], createError?: string) => {
    if (created.length === 0) return;
    const firstSetId = created[0].setId;
    try {
      const toGenerate = created.filter((item): item is { setId: string; generation: ShotSetSceneGeneration } => Boolean(item.generation));
      if (toGenerate.length === 0) return;

      if (created.length === 1) {
        const { jobCount, queueRunning } = await onGenerate(toGenerate[0].setId, toGenerate[0].generation);
        if (queueRunning) onNotify(`已创建分镜组并开始生成 ${jobCount} 张分镜`, 'ok');
        else onNotify(`分镜组已创建，${jobCount} 张分镜等待队列启动`, 'warn');
        return;
      }

      let totalJobs = 0;
      let anyQueueRunning = false;
      let failedCount = 0;
      let firstError = '';
      for (const item of toGenerate) {
        try {
          const { jobCount, queueRunning } = await onGenerate(item.setId, item.generation);
          totalJobs += jobCount;
          if (queueRunning) anyQueueRunning = true;
        } catch (cause) {
          failedCount += 1;
          if (!firstError) firstError = cause instanceof Error ? cause.message : String(cause);
        }
      }
      if (failedCount > 0) {
        onNotify(`已创建 ${created.length} 组分镜，其中 ${failedCount} 组生成提交失败：${firstError}`, 'fail');
      } else if (anyQueueRunning) {
        onNotify(`已创建 ${created.length} 组分镜并开始生成共 ${totalJobs} 张分镜`, 'ok');
      } else {
        onNotify(`已创建 ${created.length} 组分镜，共 ${totalJobs} 张分镜等待队列启动`, 'warn');
      }
    } catch (cause) {
      onNotify(`分镜组已创建，生成提交失败：${cause instanceof Error ? cause.message : String(cause)}`, 'fail');
    } finally {
      await Promise.all([loadSets(true), loadShots(firstSetId, true), onRefreshProgress()]);
      selectSet(firstSetId);
      setCreateOpen(false);
      if (createError) onNotify(`已创建 ${created.length} 组，后续分镜组创建失败：${createError}`, 'fail');
    }
  };

  /** 重做的唯一提交口：新建一个任务（会多出一版，旧版保留）。 */
  const submitRedo = async (promptOverride?: string) => {
    if (redoing) return;
    if (!activeSetId || !currentShot?.latestJobId) return;
    const prompt = (promptOverride ?? redoPrompt).trim();
    if (!prompt) {
      setError('请填写提示词');
      return;
    }
    setRedoing(true);
    setError('');
    try {
      const response = await fetch(`/api/jobs/${currentShot.latestJobId}/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          markOriginal: true,
          inputSource: 'original',
          referenceImageIds: redoReferenceIds === null ? undefined : selectedReferenceIds,
          providerId: effectiveProviderId || undefined,
          requestKey: crypto.randomUUID(),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { newJobId?: string; error?: string };
      if (!response.ok || !body.newJobId) {
        setError(body.error || '重做失败');
        return;
      }
      const patch = await fetch(`/api/shot-sets/${activeSetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shotId: currentShot.id, latestJobId: body.newJobId }),
      });
      if (!patch.ok) {
        setError('更新分镜任务关联失败');
        return;
      }
      await onShotChanged();
      await loadShots(activeSetId, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重做失败');
    } finally {
      setRedoing(false);
    }
  };

  const retryShot = async () => {
    if (!currentShot?.latestJobId) return;
    // 右栏换了供应商：原任务的供应商/模型是冻结的，原地重试不会采用新选择，
    // 直接按新供应商重新生成一版，避免「重试看上去成功、实际还是老供应商」。
    if (currentShot.jobStatus === 'needs_check') {
      const response = await fetch(`/api/jobs/${currentShot.latestJobId}/resume-poll`, { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setError(body.error || '续查失败');
        return;
      }
      await onShotChanged();
      if (activeSetId) await loadShots(activeSetId, true);
      return;
    }
    if (currentJobUnified || providerSelectionChanged) {
      await submitRedo(redoPrompt.trim() || currentShot.jobPrompt || '');
      return;
    }
    const response = await fetch(`/api/jobs/${currentShot.latestJobId}/retry`, { method: 'POST' });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      setError(body.error || '重试失败');
      return;
    }
    await onShotChanged();
    if (activeSetId) await loadShots(activeSetId, true);
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const response = await fetch(`/api/shot-sets/${deleteTarget.id}`, { method: 'DELETE' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setError(body.error || '删除失败');
        return;
      }
      setDeleteTarget(null);
      selectSet(null);
      shotRequests.current.get(deleteTarget.id)?.controller.abort();
      shotRequests.current.delete(deleteTarget.id);
      setShotReads((reads) => {
        const next = new Map(reads);
        next.delete(deleteTarget.id);
        return next;
      });
      await Promise.all([loadSets(true), onRefreshProgress()]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  const groupCounts = (set: ShotSet) => `${set.shotCount} 张 · ${set.generatedCount} 已生成 · ${set.approvedCount} 可用`;
  const sceneReferenceItems = useMemo(
    () => sceneReferences.map((ref) => ({
      id: ref.id,
      label: ref.name,
      filename: ref.imageFilename,
      imageUrl: images.find((image) => image.id === ref.imageAssetId)?.imageUrl,
    })),
    [sceneReferences, images],
  );
  const handleShotSourceUploaded = async () => {
    await onUploaded();
    await loadSets(true);
  };
  const showOnboarding = !loading && !activeSet;

  return (
    <div className={`${s.page} ${s.storyboardPage}`} data-testid="workbench-storyboard" data-view={view} data-empty={activeSet ? 'false' : 'true'}>
      {showOnboarding ? (
        <StepFrame
          left={<>
            <div className={s.onboardingLeftSection}>
              <PaneHead action={
                <Tag tone={shotSourceImages.length > 0 ? 'ok' : 'idle'}>
                  <span className="tnum">{shotSourceImages.length} 张</span>
                </Tag>
              }>1. 原始分镜图</PaneHead>
              {shotSourceImages.length > 0 ? (
                <>
                  <div className={s.onboardingAssetGrid}>
                    {shotSourceImages.map((asset) => (
                      <div key={asset.id} className={s.onboardingAssetTile}>
                        {asset.imageUrl
                          ? <HoverZoomImage active={active} src={team ? toPreviewThumbnailUrl(asset.imageUrl) : asset.imageUrl} alt={asset.filename} className={s.onboardingAssetImg} />
                          : <span className={s.pickEmpty}><Icon name="image" size={14} /></span>}
                        <button
                          type="button"
                          className={s.pickDelete}
                          aria-label={`删除 ${asset.filename}`}
                          title="从素材里删掉这张"
                          onClick={() => void onDeleteAsset(asset.id)}
                        ><Icon name="close" size={11} /></button>
                      </div>
                    ))}
                  </div>
                  <UploadDrop
                    projectId={projectId}
                    usage="shot_source"
                    label="上传原始分镜图"
                    hint="继续补传，可多选"
                    maxFiles={MAX_SHOTS_PER_SET}
                    onUploaded={handleShotSourceUploaded}
                  />
                </>
              ) : (
                <UploadDrop
                  projectId={projectId}
                  usage="shot_source"
                  label="上传原始分镜图"
                  hint="拖入或点击，可多选"
                  maxFiles={MAX_SHOTS_PER_SET}
                  variant="accent"
                  onUploaded={handleShotSourceUploaded}
                />
              )}
            </div>

            <hr className={s.onboardingDivider} />

            <div className={`${s.onboardingLeftSection} ${shotSourceImages.length === 0 ? s.onboardingSectionMuted : ''}`}>
              <PaneHead action={<Tag tone="idle"><span className="tnum">0</span></Tag>}>2. 分镜组</PaneHead>
              <p className={s.note}>
                {shotSourceImages.length > 0
                  ? '在右侧按镜头顺序勾选图片并保存，即可创建第一个分镜组。'
                  : '上传原始分镜图后解锁。'}
              </p>
            </div>
          </>}
          main={shotSourceImages.length === 0 ? (
            <div className={s.onboardingHero} data-testid="step-empty">
              <div className={s.onboardingHeroCard}>
                <span className={s.onboardingStepPill}>第 1 步（共 2 步）</span>
                <h2 className={s.onboardingHeroTitle}>先上传原始分镜图</h2>
                <p className={s.onboardingHeroDesc}>
                  分镜组需要从原始分镜图里挑选。把待换景的产品原图一次性拖进来（最多 {MAX_SHOTS_PER_SET} 张），上传后直接在这里排好镜头顺序建组。
                </p>
                <UploadDrop
                  projectId={projectId}
                  usage="shot_source"
                  label="拖入图片到此处，或点击多选上传"
                  hint={`支持 PNG / JPEG / WebP，一次最多 ${MAX_SHOTS_PER_SET} 张`}
                  maxFiles={MAX_SHOTS_PER_SET}
                  variant="hero"
                  onUploaded={handleShotSourceUploaded}
                />
              </div>
            </div>
          ) : (
            <InlineCreateShotSet
              active={active}
              team={team}
              projectId={projectId}
              assets={shotSourceImages}
              sceneReferences={sceneReferenceItems}
              defaultShotPrompt={defaultShotPrompt}
              defaultProviderId={defaultProviderId}
              onDeleteAsset={onDeleteAsset}
              onCreated={handleSetsCreated}
            />
          )}
        />
      ) : (
      <StepFrame
        left={<>
          <PaneHead action={
            <button type="button" className={s.paneIcon} aria-label="新建分镜组" title="新建分镜组" onClick={() => setCreateOpen(true)}>
              <Icon name="plus" size={14} />
            </button>
          }>分镜组</PaneHead>
          <PaneList>
            {sets.map((set) => (
              <div key={set.id} className={s.itemWrap}>
                <button
                  type="button"
                  className={s.item}
                  aria-current={set.id === activeSetId}
                  onClick={() => selectSet(set.id)}
                >
                  <span className={s.itemThumb}><Icon name="film" size={15} /></span>
                  <span className={s.itemBody}>
                    <b title={set.name}>{set.name}</b>
                    <small>{groupCounts(set)}</small>
                  </span>
                </button>
                <button
                  type="button"
                  className={s.itemDelete}
                  aria-label={`删除分镜组 ${set.name}`}
                  title="删除分镜组"
                  onClick={() => setDeleteTarget(set)}
                ><Icon name="trash" size={12} /></button>
              </div>
            ))}
          </PaneList>

          {activeSet?.sceneReferenceId ? (
            <div className={s.referenceCard}>
              {currentDetail?.sceneRefImageUrl
                ? <HoverZoomImage active={active} src={team ? toPreviewThumbnailUrl(currentDetail.sceneRefImageUrl) : currentDetail.sceneRefImageUrl} alt={currentDetail.sceneRefName || '参考场景'} className={s.referenceThumb} />
                : <span className={s.itemThumb}><Icon name="image" size={15} /></span>}
              <div>
                <b>{currentDetail?.sceneRefName || '场景参考图'}</b>
                <small>来自第 1 步选定的参考图</small>
              </div>
            </div>
          ) : null}

          <UploadDrop
            projectId={projectId}
            usage="shot_source"
            label="上传原始分镜图"
            hint="拖入或点击，可多选"
            maxFiles={MAX_SHOTS_PER_SET}
            onUploaded={handleShotSourceUploaded}
          />
          <button type="button" className={`${s.drop} ${s.dropSolid}`} onClick={() => setCreateOpen(true)}>
            新建分镜组
            <small className="tnum">{`已传 ${shotSourceImages.length} 张原始分镜图`}</small>
          </button>
        </>}
        main={<>
          <MainHead
            title={activeSet?.name || '分镜'}
            note={activeSet
              ? (view === 'grid'
                ? `${activeSet.shotCount} 张 · ${activeSet.generatedCount} 已生成 · ${activeSet.approvedCount} 可用`
                : `分镜 ${currentShot?.indexNum ?? 0}，${activeSet.shotCount} 张里 ${activeSet.approvedCount} 张可用`)
              : undefined}
          >
            <Segmented<SceneViewMode>
              value={view}
              onChange={(next) => setView(next === 'grid' ? 'grid' : 'compare')}
              options={[{ value: 'compare', label: '对照原图' }, { value: 'grid', label: '全部' }]}
              label="分镜视图"
              size="small"
              semantics="toggle"
            />
          </MainHead>

          {!activeSet ? (
            <div className={s.emptyWrap}>
              <p className={s.note}>正在读取分镜…</p>
            </div>
          ) : !currentDetail && currentRead?.error ? (
            <div className={s.emptyWrap}><StepEmpty title="分镜组读取失败" description={currentRead.error} icon="logs"
              action={<button type="button" className="cap" onClick={() => void loadShots(activeSet.id)}>重新读取</button>} /></div>
          ) : !currentDetail ? (
            <div className={s.emptyWrap}><StepEmpty title="正在读取分镜" description="稍等一下，正在取这一组的分镜列表。" icon="logs" /></div>
          ) : shots.length === 0 ? (
            <div className={s.emptyWrap}>
              <StepEmpty title="这一组还没有分镜" description="回到左栏重新建组，或检查原始分镜图是否已经上传。" icon="film" />
            </div>
          ) : view === 'grid' ? (
            <div className={s.pairs}>
              {shots.map((shot, index) => {
                const shotVersion = resolveShotVersion(shot);
                const url = shotVersion.imageUrl || shot.generatedImageUrl || '';
                const state = resolveShotResultState(shot.jobStatus, Boolean(url));
                return (
                  <button
                    key={shot.id}
                    type="button"
                    className={s.pair}
                    aria-current={index === currentIndex}
                    aria-label={formatShotVersionAriaLabel(shot.indexNum, shotVersion)}
                    onClick={() => { setShotIndex(index); setView('compare'); }}
                  >
                    <span className={s.pairImgs}>
                      <span className={s.pairBox}>
                        {shot.sourceImageUrl ? <img src={team ? toPreviewThumbnailUrl(shot.sourceImageUrl) : shot.sourceImageUrl} alt={`分镜 ${shot.indexNum} 原图`} loading="lazy" /> : null}
                      </span>
                      <span className={s.pairBox}>
                        {url
                          ? <img src={team ? toPreviewThumbnailUrl(url) : url} alt={`分镜 ${shot.indexNum} 结果`} loading="lazy" />
                          : <span className={`${s.placeholder} ${state === 'failed' ? s.placeholderFail : ''}`}>
                              {state === 'empty'
                                ? <><Icon name="image" size={22} /><span>未生成</span></>
                                : state === 'failed' ? '失败' : <span className={s.spin} />}
                            </span>}
                      </span>
                    </span>
                    <span className={s.pairMeta}>
                      <b>分镜 {shot.indexNum}</b>
                      {shotVersion.current > 0 ? (
                        <span
                          className={`${s.versionTag} ${shotVersion.hasMultiple ? s.versionTagMulti : s.versionTagSingle}`}
                          data-testid="shot-grid-version"
                          data-total={shotVersion.total}
                        >{formatShotVersionTag(shotVersion)}</span>
                      ) : null}
                      {isOpeningShot(shots.map((item) => item.id), shot.id) ? <em>开场</em> : null}
                      <small>
                        <i className={`status-dot-${markTone(state)}`} />
                        {state === 'succeeded' && shot.reviewMark ? MARK_LABELS[shot.reviewMark] : SHOT_STATE_LABELS[state]}
                      </small>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : currentShot ? (
            <>
              <div className={s.compare}>
                <figure className={s.figure}>
                  <div className={s.frameBox}>
                    {currentShot.sourceImageUrl
                      ? <ImagePreview
                          active={active}
                          src={toPreviewThumbnailUrl(currentShot.sourceImageUrl, team ? 480 : 1280)}
                          previewSrc={team ? undefined : toPreviewThumbnailUrl(currentShot.sourceImageUrl, 480)}
                          zoomSrc={currentShot.sourceImageUrl}
                          alt="原图"
                          previewMode={team ? 'fixed' : 'progressive'}
                        />
                      : <span className={s.placeholder}><Icon name="image" size={22} /><span>原图不可用</span></span>}
                  </div>
                  <figcaption className={s.caption}>
                    <b>原图</b>
                    <span title={currentShot.sourceFilename}>{currentShot.sourceFilename}</span>
                  </figcaption>
                </figure>
                <figure className={s.figure}>
                  <div className={s.frameBox}>
                    {resultUrl ? (
                      <>
                        <ImagePreview
                          active={active}
                          src={toPreviewThumbnailUrl(resultUrl, team ? 480 : 1280)}
                          previewSrc={team ? undefined : toPreviewThumbnailUrl(resultUrl, 480)}
                          zoomSrc={resultUrl}
                          alt="结果"
                          previewMode={team ? 'fixed' : 'progressive'}
                        />
                        {currentShot.indexNum === 1 ? <span className={s.refBadge} title="这张产品全景图将用于视频开头">开场：产品全景图</span> : null}
                      </>
                    ) : (
                      <span className={`${s.placeholder} ${shotState === 'failed' ? s.placeholderFail : ''}`}>
                        {shotState === 'failed' ? (
                          <>
                            <b>这张没生成出来</b>
                            {showSafetyInPreview
                              ? <span role="alert">{IMAGE_SAFETY_MESSAGE}</span>
                              : <span>{currentShot.jobStatus === 'failed' ? '生成失败，可以重新生成' : '结果文件缺失，可以重试'}</span>}
                            {canRetry ? (
                              <button
                                type="button"
                                className="cap"
                                title={currentJobUnified
                                  ? '按统一 Image 2 新建一版重新生成（旧版保留）'
                                  : providerSelectionChanged
                                    ? '按右栏选中的供应商重新生成一版（旧版保留）'
                                    : '用原供应商重新执行这个任务'}
                                onClick={() => void retryShot()}
                              >重试</button>
                            ) : null}
                          </>
                        ) : shotState === 'empty' ? (
                          <>
                            <Icon name="image" size={22} />
                            <b>还没有生成</b>
                            <span>在右栏选择场景参考图并生成这一组。</span>
                          </>
                        ) : (
                          <><span className={s.spin} /><span>{SHOT_STATE_LABELS[shotState]}</span></>
                        )}
                      </span>
                    )}
                  </div>
                  <figcaption className={s.caption}>
                    <b>结果</b>
                  </figcaption>
                </figure>
              </div>

              {/* 版本条独占一行：窄主栏里也不挤掉底部操作栏；大图区域的版本信息与切版按钮都在这。 */}
              <div className={s.versionRow} data-testid="shot-version">
                {version.total > 0 ? (
                  <>
                    {canStepShotVersion(version) ? (
                      <button
                        type="button"
                        className={s.versionBtn}
                        aria-label="使用上一版"
                        title="使用上一版"
                        disabled={versionBusy}
                        onClick={() => stepVersion(-1)}
                      ><Icon name="chevron-left" size={12} /></button>
                    ) : null}
                    <span className={s.versionSummary} data-testid="shot-version-summary">
                      {formatShotVersionSummary(version)}
                    </span>
                    {canStepShotVersion(version) ? (
                      <>
                        <button
                          type="button"
                          className={s.versionBtn}
                          aria-label="使用下一版"
                          title="使用下一版"
                          disabled={versionBusy}
                          onClick={() => stepVersion(1)}
                        ><Icon name="chevron-right" size={12} /></button>
                        <span className={s.versionHint}>切换即用于后续制作</span>
                      </>
                    ) : null}
                    {formatLatestShotVersionHint(version) ? (
                      <span className={s.versionLatest} data-testid="shot-version-latest">
                        {formatLatestShotVersionHint(version)}
                      </span>
                    ) : null}
                  </>
                ) : <span className={s.versionSummary}>还没有结果</span>}
                {visibleVersionError ? <span className={s.versionError} role="alert">{visibleVersionError}</span> : null}
              </div>

              <div className={s.strip} aria-label="分镜缩略图">
                {shots.map((shot, index) => {
                  const shotVersion = resolveShotVersion(shot);
                  const url = shotVersion.imageUrl || shot.generatedImageUrl || '';
                  const state = resolveShotResultState(shot.jobStatus, Boolean(url));
                  return (
                    <button
                      key={shot.id}
                      type="button"
                      className={s.thumb}
                      aria-current={index === currentIndex}
                      aria-label={formatShotVersionAriaLabel(shot.indexNum, shotVersion)}
                      onClick={() => setShotIndex(index)}
                    >
                      {url
                        ? <img src={toPreviewThumbnailUrl(url, 480)} alt={`分镜 ${shot.indexNum}`} className={s.thumbImage} />
                        : <span className={s.thumbBox} />}
                      <figcaption>
                        <b>{shot.indexNum}</b>
                        {shotVersion.current > 0 ? (
                          <>
                            <span className={s.thumbVersionSep} aria-hidden="true">·</span>
                            <span
                              className={`${s.versionTag} ${shotVersion.hasMultiple ? s.versionTagMulti : s.versionTagSingle}`}
                              data-testid="shot-thumb-version"
                              data-total={shotVersion.total}
                            >{formatShotVersionTag(shotVersion)}</span>
                          </>
                        ) : null}
                        <i className={`status-dot-${markTone(state)}`} />
                      </figcaption>
                      {shot.indexNum === 1 ? <span className={s.thumbBadge}>开场</span> : null}
                    </button>
                  );
                })}
              </div>

              <div className={s.actions}>
                <button
                  type="button"
                  className="cap"
                  aria-pressed={currentShot.reviewMark === 'available'}
                  disabled={!canMark || markingShots}
                  title={canMark ? undefined : '没生成出来的分镜不能标可用'}
                  onClick={() => markShot('available')}
                ><Icon name="check" size={14} />可用</button>
                <button
                  type="button"
                  className="cap"
                  aria-pressed={currentShot.reviewMark === 'rework'}
                  disabled={!canMark || markingShots}
                  onClick={() => markShot('rework')}
                ><Icon name="retry" size={14} />待返工</button>
                <button
                  type="button"
                  className="cap"
                  aria-pressed={currentShot.reviewMark === 'discard'}
                  disabled={!canMark || markingShots}
                  onClick={() => markShot('discard')}
                ><Icon name="trash" size={14} />废弃</button>
                <hr />
                {resultUrl ? <a className="cap" href={resultUrl} download><Icon name="download" size={14} />下载</a> : null}
                <span className={s.stretch} />
                <span className={s.note}>{shots.length > 1 ? `左右键切分镜（${currentIndex + 1}/${shots.length}）` : null}</span>
              </div>
            </>
          ) : null}
        </>}
        right={<>
          <SettingsHeading>这一组</SettingsHeading>
          {activeSet && showSettings && (
            <div className={s.settingsBody}>
              <div className={s.groupList}>
                <div className={s.groupRow}>
                  <span>状态</span>
                  <Tag tone={(currentDetail?.status ?? activeSet.status) === 'approved' ? 'ok' : 'idle'}>{STATUS_LABELS[currentDetail?.status ?? activeSet.status] || currentDetail?.status || activeSet.status}</Tag>
                </div>
                <div className={s.groupRow}>
                  <span>分镜</span>
                  <span>{`${activeSet.shotCount} 张`}</span>
                </div>
                <div className={s.groupRow}>
                  <span>可用</span>
                  <span>{`${activeSet.approvedCount} 张`}</span>
                </div>
              </div>
              <button type="button" className={reapplyingScene ? 'cap' : 'cap cap-primary'} onClick={() => onApplyScene(activeSet.id)}>
                <Icon name="image" size={14} />{reapplyingScene ? '更换场景参考图并重跑' : '选场景参考图并生成'}
              </button>
              <p className={s.note}>{currentDetail?.sceneRefName ? `整组场景参考：${currentDetail.sceneRefName}` : '先选择场景参考图，再生成这一组分镜。'}</p>
              <div className={s.rowButtons}>
                <button
                  type="button"
                  className="cap"
                  disabled={markingShots || unmarkedAvailableShots.length === 0}
                  onClick={() => void markShots(unmarkedAvailableShots.map((shot) => shot.id), 'available', true)}
                ><Icon name="check" size={14} />全部标为可用</button>
                <a className="cap" href={`/api/shot-sets/${activeSet.id}/download`}><Icon name="download" size={14} />下载 ZIP</a>
                <button type="button" className="cap" onClick={() => setDeleteTarget(activeSet)}>删除</button>
              </div>
              {hasGeneratedShots ? (
                <button type="button" className="cap cap-primary" onClick={() => onGoStep('script')}>下一步：去写脚本 →</button>
              ) : null}
            </div>
          )}
          {!activeSet && <p className={s.note}>先建一个分镜组。</p>}

          {currentShot && showSettings ? (
            <>
              <SettingsHeading>{`分镜 ${currentShot.indexNum}`}</SettingsHeading>
              <div className={s.settingsBody}>
                <div className={s.contextRow}>
                  <figure>
                    {currentShot.sourceImageUrl ? <HoverZoomImage active={active} src={toPreviewThumbnailUrl(currentShot.sourceImageUrl, 480)} alt="图1 底图" className={s.contextImage} /> : null}
                    <figcaption>图1 底图</figcaption>
                  </figure>
                  {selectedReferenceIds.map((id, index) => {
                    const reference = referenceCandidates.find((candidate) => candidate.id === id);
                    const label = `图${index + 2} ${reference?.label || '参考图'}`;
                    return <figure key={id}>
                      {reference?.imageUrl
                        ? <HoverZoomImage active={active} src={toPreviewThumbnailUrl(reference.imageUrl, 480)} alt={label} className={s.contextImage} />
                        : <span className={s.contextImageEmpty}>暂无预览</span>}
                      <figcaption title={label}>{label}</figcaption>
                    </figure>;
                  })}
                </div>
                {currentShot.latestJobId ? <>
                  <button type="button" className="cap" disabled={redoing || generating} onClick={() => setReferencePickerOpen(true)}>
                    <Icon name="image" size={14} />{`选择本张参考图（${selectedReferenceIds.length}）`}
                  </button>
                  <p className={s.note}>仅用于本张重做；图1是底图，参考图按选择顺序作为图2起发送。</p>
                </> : null}
                {selectableProviders.length > 0 ? (
                  <label className={s.field}>
                    <span>{unifiedSelection ? '模型' : '供应商'}</span>
                    <select className={s.select} aria-label={unifiedSelection ? '模型' : '供应商'} value={effectiveProviderId} onChange={(event) => setRedoProviderId(event.target.value)}>
                      {selectableProviders.map((provider) => (
                        <option key={provider.id} value={provider.id}>
                          {provider.type === 'unified-image' ? provider.name : `${provider.name}（${provider.model}）`}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {unifiedSelection ? (
                  <p className={s.note}>统一 Image 2 的失败重试和重新生成都会新建一版；确认中任务只续查，不重复提交。</p>
                ) : null}
                {providerSelectionChanged ? (
                  <p className={s.note} data-testid="shot-provider-note">已换供应商：重试和重新生成都会按新供应商多出一版，旧版保留。</p>
                ) : null}
                <label className={s.field}>
                  <span>重做提示词</span>
                  <textarea
                    className={s.textarea}
                    rows={5}
                    value={redoPrompt}
                    onChange={(event) => setRedoPrompt(event.target.value)}
                    placeholder="编辑提示词后点重新生成"
                  />
                </label>
                <p className={s.note}>重新生成会多出一版，旧版保留，可以切回去。</p>
                {shotState === 'failed' && !showSafetyInPreview && currentShot.jobErrorMessage ? <p className={s.errorText} role="alert">{currentShot.jobErrorMessage}</p> : null}
                {error ? <p className={s.errorText} role="alert">{error}</p> : null}
              </div>
              <button
                type="button"
                className={s.go}
                disabled={redoing || !redoPrompt.trim() || !canRegenerate}
                onClick={() => void submitRedo()}
              >{redoing ? '提交中…' : generating ? '生成中…' : '重新生成这一张'}</button>
            </>
          ) : null}
        </>}
      />
      )}

      {referencePickerOpen && currentShot ? (
        <Dialog open={active} title="选择本张参考图" description="可多选，再点一次取消；关闭后保留选择，重新生成时生效。" onClose={() => setReferencePickerOpen(false)}
          footer={<>
            <button type="button" className="cap" onClick={() => setRedoReferenceIds([])}>清空参考图</button>
            <button type="button" className="cap" onClick={() => setRedoReferenceIds(null)}>恢复原任务参考图</button>
            <button type="button" className="cap primary" onClick={() => setReferencePickerOpen(false)}>完成选择</button>
          </>}>
          <div className={s.picks}>
            {referenceCandidates.map((candidate) => {
              const index = selectedReferenceIds.indexOf(candidate.id);
              return <div key={candidate.id} className={s.pickWrap}>
                <button type="button" className={s.pick} aria-label={candidate.label} aria-pressed={index >= 0}
                  onClick={() => setRedoReferenceIds(togglePickedId(selectedReferenceIds, candidate.id, referenceCandidates.length))}>
                  {candidate.imageUrl ? <img src={team ? toPreviewThumbnailUrl(candidate.imageUrl) : candidate.imageUrl} alt={candidate.label} /> : <span className={s.pickEmpty}>暂无预览</span>}
                  {index >= 0 ? <span className={s.pickNumber}>{`图${index + 2}`}</span> : null}
                </button>
                <p className={s.note}>{candidate.label}</p>
              </div>;
            })}
          </div>
          {referenceCandidates.length === 0 ? <p className={s.note}>当前项目暂无参考图，请先在场景图步骤生成并设为场景参考图。</p> : null}
        </Dialog>
      ) : null}

      {createOpen ? (
        <CreateShotSetDialog
          active={active}
          team={team}
          projectId={projectId}
          assets={shotSourceImages}
          sceneReferences={sceneReferenceItems}
          defaultShotPrompt={defaultShotPrompt}
          defaultProviderId={defaultProviderId}
          onClose={() => setCreateOpen(false)}
          onUploaded={handleShotSourceUploaded}
          onDeleteAsset={onDeleteAsset}
          onCreated={handleSetsCreated}
        />
      ) : null}

      {deleteTarget && <Dialog
        open={active}
        title="删除这个分镜组？"
        description="分镜、结果版本和它们对应的任务关联会一起删掉，删除后不能恢复。"
        onClose={() => { if (!deleting) setDeleteTarget(null); }}
        footer={<>
          <span className={s.dialogFootNote}>{deleteTarget.name}</span>
          <button type="button" className="cap" disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</button>
          <button type="button" className="cap cap-primary" disabled={deleting} onClick={() => void confirmDelete()}>
            {deleting ? '删除中…' : '删除分镜组'}
          </button>
        </>}
      >
        <p className={s.note}>这一组有 {deleteTarget.shotCount} 张分镜，其中 {deleteTarget.approvedCount} 张已标可用。</p>
      </Dialog>}
    </div>
  );
}

interface CreatedShotSetItem {
  setId: string;
  generation?: ShotSetSceneGeneration;
}

function toggleSceneReferenceId(current: string[], id: string): string[] {
  return current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
}

function planShotSetBatch(baseName: string, selectedSceneRefs: ImagePickerItem[]): Array<{ name: string; sceneReferenceId?: string }> {
  const cleanName = baseName.trim();
  return selectedSceneRefs.map((ref) => ({
    name: !cleanName ? ref.label : selectedSceneRefs.length === 1 ? cleanName : `${cleanName} · ${ref.label}`,
    sceneReferenceId: ref.id,
  }));
}

async function createShotSetBatch({
  projectId,
  baseName,
  shotImageIds,
  selectedSceneRefs,
  generate,
  prompt,
  providerId,
}: {
  projectId: string;
  baseName: string;
  shotImageIds: string[];
  selectedSceneRefs: ImagePickerItem[];
  generate: boolean;
  prompt: string;
  providerId: string;
}): Promise<{ created: CreatedShotSetItem[]; error?: string }> {
  const targets = generate
    ? planShotSetBatch(baseName, selectedSceneRefs)
    : [{ name: baseName.trim(), sceneReferenceId: undefined }];
  const created: CreatedShotSetItem[] = [];
  for (const target of targets) {
    try {
      const response = await fetch(`/api/projects/${projectId}/shot-sets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: target.name, shotImageIds }),
      });
      const body = (await response.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!response.ok || !body.id) return { created, error: body.error || '创建失败' };
      created.push({
        setId: body.id,
        generation: generate && target.sceneReferenceId ? {
          sceneReferenceId: target.sceneReferenceId,
          prompt: prompt.trim(),
          providerId: providerId || undefined,
          requestKey: crypto.randomUUID(),
        } : undefined,
      });
    } catch (cause) {
      return { created, error: cause instanceof Error ? cause.message : '创建失败' };
    }
  }
  return { created };
}

/**
 * 新建分镜组窗口：能继续上传/删图、全选再点取消、点选顺序=镜头顺序、
 * 悬停「设为开场」把任意一张移到第一位；场景参考图支持多选一键建多组。
 */
function CreateShotSetDialog({
  active,
  team,
  projectId,
  assets,
  sceneReferences,
  defaultShotPrompt,
  defaultProviderId,
  onClose,
  onUploaded,
  onDeleteAsset,
  onCreated,
}: {
  active: boolean;
  team: boolean;
  projectId: string;
  assets: WorkbenchImage[];
  sceneReferences: ImagePickerItem[];
  defaultShotPrompt: string;
  defaultProviderId: string;
  onClose: () => void;
  onUploaded: () => void | Promise<void>;
  onDeleteAsset: (assetId: string) => void | Promise<void>;
  onCreated: (created: CreatedShotSetItem[], createError?: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState(defaultShotPrompt);
  const [sceneRefSelections, setSceneRefSelections] = useState<string[] | null>(null);
  const availableSceneIds = new Set(sceneReferences.map((item) => item.id));
  const selectedSceneRefIds = (sceneRefSelections ?? (sceneReferences.length === 1 ? [sceneReferences[0].id] : []))
    .filter((id) => availableSceneIds.has(id));
  const selectedSceneRefs = selectedSceneRefIds
    .map((id) => sceneReferences.find((item) => item.id === id))
    .filter((item): item is ImagePickerItem => Boolean(item));
  const allScenesSelected = sceneReferences.length > 0 && selectedSceneRefIds.length === sceneReferences.length;
  const [picks, setPicks] = useState<string[]>([]);
  const [submission, setSubmission] = useState<'create' | 'generate' | null>(null);
  const saving = submission !== null;
  const [error, setError] = useState('');

  // 图片被删掉后不能还留在已选里 —— 直接在渲染期派生，避免 effect 回写 state。
  const availableIds = new Set(assets.map((asset) => asset.id));
  const effectivePicks = picks.filter((id) => availableIds.has(id));

  const libraryIds = assets.map((asset) => asset.id);
  const openingId = getOpeningShotId(effectivePicks);

  const updatePicks = (next: (current: string[]) => string[]) => {
    setPicks((current) => next(current.filter((id) => availableIds.has(id))));
  };

  const canCreate = Boolean(name.trim()) && effectivePicks.length > 0;
  const canGenerate = effectivePicks.length > 0 && selectedSceneRefs.length > 0 && Boolean(prompt.trim());
  const batchPlan = selectedSceneRefs.length > 1 ? planShotSetBatch(name, selectedSceneRefs) : [];

  const submit = async (generate: boolean) => {
    if (saving || !(generate ? canGenerate : canCreate)) return;
    setSubmission(generate ? 'generate' : 'create');
    setError('');
    try {
      const result = await createShotSetBatch({
        projectId,
        baseName: name,
        shotImageIds: effectivePicks,
        selectedSceneRefs,
        generate,
        prompt,
        providerId: defaultProviderId,
      });
      if (result.created.length > 0) await onCreated(result.created, result.error);
      else if (result.error) setError(result.error);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败');
    } finally {
      setSubmission(null);
    }
  };

  return (
    <Dialog
      open={active}
      title="新建分镜组"
      description={`按点选顺序排镜头；第 1 张是开场图，对应视频优先用于单条混剪和批量生产的开头（最多 ${MAX_SHOTS_PER_SET} 张）。`}
      width="wide"
      onClose={() => { if (!saving) onClose(); }}
      footer={<>
        <span className={`${s.dialogFootNote} tnum`}>
          已选 {effectivePicks.length}/{MAX_SHOTS_PER_SET} 张{openingId ? '，第 1 张用作开场' : ''}
          {selectedSceneRefs.length > 1 ? ` · 将建 ${selectedSceneRefs.length} 组` : ''}
        </span>
        <button type="button" className="cap" disabled={saving} onClick={onClose}>取消</button>
        <button type="button" className="cap" disabled={saving || !canCreate} onClick={() => void submit(false)}>
          {submission === 'create' ? '创建中…' : '仅创建分镜组'}
        </button>
        <button type="button" className="cap cap-primary" disabled={saving || !canGenerate} onClick={() => void submit(true)}>
          {submission === 'generate'
            ? '提交中…'
            : selectedSceneRefs.length > 1 ? `创建 ${selectedSceneRefs.length} 组并开始生成` : '创建并开始生成'}
        </button>
      </>}
    >
      <div className={s.dialogGrid}>
        <label className={s.field}>
          <span>分镜组名称</span>
          <input
            className={s.input}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={selectedSceneRefs.length ? '留空则按场景名生成' : '例如：产品展示分镜'}
            autoFocus
          />
        </label>

        <div className={s.dialogRow}>
          <span className={s.note}>点一下选中，再点取消；顺序就是镜头顺序。</span>
          <button
            type="button"
            className="cap"
            aria-pressed={effectivePicks.length > 0 && effectivePicks.length === Math.min(libraryIds.length, MAX_SHOTS_PER_SET)}
            onClick={() => updatePicks((current) => toggleSelectAll(current, libraryIds, MAX_SHOTS_PER_SET))}
            disabled={assets.length === 0}
          >{effectivePicks.length > 0 && effectivePicks.length === Math.min(libraryIds.length, MAX_SHOTS_PER_SET) ? '取消全选' : '全选'}</button>
          <UploadDrop
            projectId={projectId}
            usage="shot_source"
            label="继续上传"
            hint="拖入或点击，可多选"
            maxFiles={MAX_SHOTS_PER_SET}
            onUploaded={onUploaded}
            solid
          />
        </div>

        {assets.length === 0 ? (
          <p className={s.note}>还没有原始分镜图。先在上面的投放区传几张，这里会出现可选的图。</p>
        ) : (
          <div className={s.picks}>
            {assets.map((asset) => {
              const index = effectivePicks.indexOf(asset.id);
              const selected = index >= 0;
              return (
                <div key={asset.id} className={s.pickWrap}>
                  <button
                    type="button"
                    className={s.pick}
                    aria-pressed={selected}
                    data-testid="shot-pick"
                    data-picked={selected ? 'true' : 'false'}
                    aria-label={
                      isOpeningShot(effectivePicks, asset.id)
                        ? `${asset.filename}，开场图，第 1 张`
                        : selected ? `${asset.filename}，第 ${index + 1} 张` : asset.filename
                    }
                    onClick={() => updatePicks((current) => togglePickedId(current, asset.id, MAX_SHOTS_PER_SET))}
                  >
                    {asset.imageUrl
                      ? <HoverZoomImage src={team ? toPreviewThumbnailUrl(asset.imageUrl) : asset.imageUrl} alt={asset.filename} className={s.pickImage} />
                      : <span className={s.pickEmpty}><Icon name="image" size={16} /></span>}
                    {selected ? <span className={s.pickNumber}>{index + 1}</span> : null}
                    {isOpeningShot(effectivePicks, asset.id) ? <span className={s.openingBadge}>开场图</span> : null}
                  </button>
                  {selected && !isOpeningShot(effectivePicks, asset.id) ? (
                    <button
                      type="button"
                      className={s.setOpening}
                      data-testid="set-opening"
                      onClick={() => updatePicks((current) => movePickedToFront(current, asset.id))}
                    >设为开场</button>
                  ) : null}
                  <button
                    type="button"
                    className={s.pickDelete}
                    aria-label={`删除 ${asset.filename}`}
                    title="从素材里删掉这张"
                    onClick={async () => {
                      updatePicks((current) => removePickedId(current, asset.id));
                      await onDeleteAsset(asset.id);
                    }}
                  ><Icon name="close" size={11} /></button>
                </div>
              );
            })}
          </div>
        )}

        {effectivePicks.length > 0 ? (
          <p className={s.note}>
            镜头顺序：{effectivePicks.map((id) => assets.find((asset) => asset.id === id)?.filename || id).join(' → ')}
          </p>
        ) : null}
        <div className={s.dialogGeneration}>
          <div role="group" aria-label="场景参考图" className={s.field}>
            <div className={s.sceneRefHead}>
              <span>场景参考图（可多选，选几张就建几组分镜）</span>
              {sceneReferences.length > 1 ? (
                <button
                  type="button"
                  className="cap"
                  aria-pressed={allScenesSelected}
                  onClick={() => setSceneRefSelections(allScenesSelected ? [] : sceneReferences.map((item) => item.id))}
                >{allScenesSelected ? '取消全选场景' : `全选 ${sceneReferences.length} 张场景`}</button>
              ) : null}
            </div>
            <ImagePickerGrid
              team={team}
              items={sceneReferences}
              selectedIds={selectedSceneRefIds}
              onSelect={(id) => setSceneRefSelections(toggleSceneReferenceId(selectedSceneRefIds, id))}
              emptyText="暂无场景参考图，可先创建分镜组，或回第 1 步设一张参考图"
            />
            {batchPlan.length > 1 ? (
              <p className={s.note}>
                将按所选场景创建 {batchPlan.length} 个分镜组：{batchPlan.map((item) => item.name).join('、')}
              </p>
            ) : null}
          </div>
          <label className={s.field}>
            <span>分镜提示词</span>
            <textarea className={s.textarea} rows={4} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
          </label>
        </div>
        {error ? <p className={s.errorText} role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}

/**
 * 方案 B 主区内联建组工作区：项目尚无分镜组、但已上传原始分镜图时，
 * 直接在中间栏按顺序点选图片、设开场图，并支持多选场景参考图一键建多组。
 */
function InlineCreateShotSet({
  active,
  team,
  projectId,
  assets,
  sceneReferences,
  defaultShotPrompt,
  defaultProviderId,
  onDeleteAsset,
  onCreated,
}: {
  active: boolean;
  team: boolean;
  projectId: string;
  assets: WorkbenchImage[];
  sceneReferences: ImagePickerItem[];
  defaultShotPrompt: string;
  defaultProviderId: string;
  onDeleteAsset: (assetId: string) => void | Promise<void>;
  onCreated: (created: CreatedShotSetItem[], createError?: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState(defaultShotPrompt);
  const [sceneRefSelections, setSceneRefSelections] = useState<string[] | null>(null);
  const availableSceneIds = new Set(sceneReferences.map((item) => item.id));
  const selectedSceneRefIds = (sceneRefSelections ?? (sceneReferences.length === 1 ? [sceneReferences[0].id] : []))
    .filter((id) => availableSceneIds.has(id));
  const selectedSceneRefs = selectedSceneRefIds
    .map((id) => sceneReferences.find((item) => item.id === id))
    .filter((item): item is ImagePickerItem => Boolean(item));
  const allScenesSelected = sceneReferences.length > 0 && selectedSceneRefIds.length === sceneReferences.length;
  const [picks, setPicks] = useState<string[]>(() => assets.slice(0, MAX_SHOTS_PER_SET).map((asset) => asset.id));
  const [submission, setSubmission] = useState<'create' | 'generate' | null>(null);
  const saving = submission !== null;
  const [error, setError] = useState('');

  const availableIds = new Set(assets.map((asset) => asset.id));
  const effectivePicks = picks.filter((id) => availableIds.has(id));
  const libraryIds = assets.map((asset) => asset.id);
  const openingId = getOpeningShotId(effectivePicks);
  const allSelected = effectivePicks.length > 0 && effectivePicks.length === Math.min(libraryIds.length, MAX_SHOTS_PER_SET);

  const updatePicks = (next: (current: string[]) => string[]) => {
    setPicks((current) => next(current.filter((id) => availableIds.has(id))));
  };

  const canCreate = effectivePicks.length > 0;
  const canGenerate = canCreate && selectedSceneRefs.length > 0 && Boolean(prompt.trim());
  const batchPlan = selectedSceneRefs.length > 1 ? planShotSetBatch(name, selectedSceneRefs) : [];

  const submit = async (generate: boolean) => {
    if (saving || !canCreate || (generate && !canGenerate)) return;
    setSubmission(generate ? 'generate' : 'create');
    setError('');
    try {
      const result = await createShotSetBatch({
        projectId,
        baseName: generate ? name : name.trim() || '分镜组 1',
        shotImageIds: effectivePicks,
        selectedSceneRefs,
        generate,
        prompt,
        providerId: defaultProviderId,
      });
      if (result.created.length > 0) await onCreated(result.created, result.error);
      else if (result.error) setError(result.error);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败');
    } finally {
      setSubmission(null);
    }
  };

  return (
    <div className={s.onboardingBuilder} data-testid="storyboard-inline-builder">
      <div className={s.onboardingMainHead}>
        <div className={s.onboardingHeadCopy}>
          <div className={s.onboardingHeadTitleRow}>
            <span className={s.onboardingStepPill}>第 2 步（共 2 步）</span>
            <b>挑选镜头顺序，创建分镜组</b>
          </div>
          <small>点选顺序即镜头顺序；第 1 张是开场图，悬停其他已选图可设为开场（最多 {MAX_SHOTS_PER_SET} 张）。</small>
        </div>
        <button
          type="button"
          className="cap"
          aria-pressed={allSelected}
          onClick={() => updatePicks((current) => toggleSelectAll(current, libraryIds, MAX_SHOTS_PER_SET))}
        >{allSelected ? '取消全选' : '全选'}</button>
      </div>

      <div className={s.onboardingBuilderBody}>
        <div className={s.onboardingPicks}>
          {assets.map((asset) => {
            const index = effectivePicks.indexOf(asset.id);
            const selected = index >= 0;
            return (
              <div key={asset.id} className={s.onboardingPickItem}>
                <div className={s.pickWrap}>
                  <button
                    type="button"
                    className={s.pick}
                    aria-pressed={selected}
                    data-testid="shot-pick"
                    data-picked={selected ? 'true' : 'false'}
                    aria-label={
                      isOpeningShot(effectivePicks, asset.id)
                        ? `${asset.filename}，开场图，第 1 张`
                        : selected ? `${asset.filename}，第 ${index + 1} 张` : asset.filename
                    }
                    onClick={() => updatePicks((current) => togglePickedId(current, asset.id, MAX_SHOTS_PER_SET))}
                  >
                    {asset.imageUrl
                      ? <HoverZoomImage active={active} src={team ? toPreviewThumbnailUrl(asset.imageUrl) : asset.imageUrl} alt={asset.filename} className={s.pickImage} />
                      : <span className={s.pickEmpty}><Icon name="image" size={16} /></span>}
                    {selected ? <span className={`${s.pickNumber} tnum`}>{index + 1}</span> : null}
                    {isOpeningShot(effectivePicks, asset.id) ? <span className={s.openingBadge}>开场图</span> : null}
                  </button>
                  {selected && !isOpeningShot(effectivePicks, asset.id) ? (
                    <button
                      type="button"
                      className={s.setOpening}
                      data-testid="set-opening"
                      onClick={() => updatePicks((current) => movePickedToFront(current, asset.id))}
                    >设为开场</button>
                  ) : null}
                  <button
                    type="button"
                    className={s.pickDelete}
                    aria-label={`删除 ${asset.filename}`}
                    title="从素材里删掉这张"
                    onClick={async () => {
                      updatePicks((current) => removePickedId(current, asset.id));
                      await onDeleteAsset(asset.id);
                    }}
                  ><Icon name="close" size={11} /></button>
                </div>
                <span className={s.onboardingPickCaption} title={asset.filename}>{asset.filename}</span>
              </div>
            );
          })}
        </div>

        {effectivePicks.length > 0 ? (
          <p className={s.note}>
            镜头顺序：{effectivePicks.map((id) => assets.find((asset) => asset.id === id)?.filename || id).join(' → ')}
          </p>
        ) : null}

        <div className={s.onboardingConfig}>
          <label className={s.field}>
            <span>{selectedSceneRefs.length > 1 ? '分镜组名称前缀' : '分镜组名称'}</span>
            <input
              className={s.input}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={selectedSceneRefs.length ? '留空则按场景名生成' : '分镜组 1'}
            />
          </label>
          <div className={s.onboardingGenGrid}>
            <div role="group" aria-label="场景参考图" className={s.field}>
              <div className={s.sceneRefHead}>
                <span>场景参考图（可多选，选几张就建几组分镜）</span>
                {sceneReferences.length > 1 ? (
                  <button
                    type="button"
                    className="cap"
                    aria-pressed={allScenesSelected}
                    onClick={() => setSceneRefSelections(allScenesSelected ? [] : sceneReferences.map((item) => item.id))}
                  >{allScenesSelected ? '取消全选场景' : `全选 ${sceneReferences.length} 张场景`}</button>
                ) : null}
              </div>
              <ImagePickerGrid
                team={team}
                items={sceneReferences}
                selectedIds={selectedSceneRefIds}
                onSelect={(id) => setSceneRefSelections(toggleSceneReferenceId(selectedSceneRefIds, id))}
                emptyText="暂无场景参考图，可先创建分镜组，或回第 1 步设一张参考图"
              />
              {batchPlan.length > 1 ? (
                <p className={s.note}>
                  将按所选场景创建 {batchPlan.length} 个分镜组：{batchPlan.map((item) => item.name).join('、')}
                </p>
              ) : null}
            </div>
            <label className={s.field}>
              <span>分镜提示词</span>
              <textarea
                className={s.textarea}
                rows={4}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>
          </div>
        </div>

        {error ? <p className={s.errorText} role="alert">{error}</p> : null}
      </div>

      <div className={s.onboardingFooter}>
        <span className={`${s.dialogFootNote} tnum`}>
          已选 {effectivePicks.length}/{MAX_SHOTS_PER_SET} 张{openingId ? '，第 1 张用作开场' : ''}
          {selectedSceneRefs.length > 1 ? ` · 将建 ${selectedSceneRefs.length} 组` : ''}
        </span>
        <div className={s.onboardingFooterActions}>
          <button
            type="button"
            className="cap"
            disabled={saving || !canCreate}
            onClick={() => void submit(false)}
          >
            {submission === 'create' ? '创建中…' : '仅创建分镜组'}
          </button>
          <button
            type="button"
            className="cap cap-primary"
            disabled={saving || !canGenerate}
            title={selectedSceneRefs.length === 0 ? '先选至少一张场景参考图即可直接生成，或先点左侧「仅创建分镜组」' : undefined}
            onClick={() => void submit(true)}
          >
            {submission === 'generate'
              ? '提交中…'
              : selectedSceneRefs.length > 1 ? `创建 ${selectedSceneRefs.length} 组并开始生成` : '创建并开始生成'}
          </button>
        </div>
      </div>
    </div>
  );
}
