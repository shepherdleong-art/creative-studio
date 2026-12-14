'use client';

import { uploadImages } from '@/lib/image-upload-client';

import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, type DragEvent as ReactDragEvent } from 'react';
import { createPortal } from 'react-dom';
import HoverZoomImage from '@/components/HoverZoomImage';
import VideoGenerationPreview from '@/components/VideoGenerationPreview';
import { useTeamStepPreview, useTeamViewConfigCache } from '@/components/team/TeamViewContext';
import { afterStepPaint } from '@/components/workbench/after-step-paint';
import VideoGenerationResults from '@/components/VideoGenerationResults';
import { EmptyState } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import type { ToastNotify } from '@/components/ui/Toast';
import type { WorkbenchTabId } from '@/lib/project-progress';
import { FREE_SHOT_SET_NAME } from '@/lib/shot-set-domain';
import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';
import { resolveVideoGenerationSelection, type VideoGenerationProvider } from '@/lib/video-generation-options';
import { normalizeVideoDraftDuration } from '@/lib/video-duration';
import { describeDurationIntersection, intersectDurations } from '@/lib/video-duration-intersection';
import {
  collectVideoMotionTailImageIds,
  createVideoMotionRow,
  getVideoMotionRowIssue as validateVideoMotionRow,
  removeVideoMotionRowByKey,
  type VideoReferenceAsset,
  updateVideoMotionRowByKey,
  type VideoMotionRow,
  type VideoTailFrameCapability,
} from '@/components/video-tail-frame-state';
import {
  MAX_ROWS_PER_SHOT,
  isPromptReplaceable,
  materializeShotDrafts,
  planBulkPromptFill,
  planBulkVideoGeneration,
  serializeVideoGenerationFields as serializeDraftGenerationFields,
} from '@/components/video-bulk-prompt';
import type { VideoReferenceCapability } from '@/lib/video-reference-contract';
import { savedSettingsFromJob } from '@/components/video-job-settings';
import { readTeamModels, readVideoPromptTemplates } from '@/lib/team-session-config';

const defaultDuration = 5;

function newMotionRow(): VideoMotionRow {
  return { ...createVideoMotionRow(crypto.randomUUID(), defaultDuration), generationMode: undefined };
}

function releaseDraftTailFrameAssets(
  rowGroups: Iterable<VideoMotionRow[]>,
  protectedIds: ReadonlySet<string> = new Set(),
): void {
  for (const assetId of collectVideoMotionTailImageIds(rowGroups)) {
    if (protectedIds.has(assetId)) continue;
    fetch(`/api/images/${encodeURIComponent(assetId)}`, {
      method: 'DELETE',
      keepalive: true,
    }).catch(() => undefined);
  }
}

interface MotionTemplate {
  openingCode?: string | null;
  id: string;
  name: string;
  description: string;
  prompt: string;
  isBuiltin?: number;
  /** 0 表示只在下拉里供手动选，不参与一键随机填充。 */
  inRandomPool?: number;
}

interface VideoJob {
  id: string;
  shotId: string;
  providerId: string;
  model: string;
  templateId: string | null;
  prompt: string;
  durationSec: number;
  status: string;
  providerTaskId?: string;
  providerStatus?: string;
  filename?: string;
  videoUrl?: string;
  /** 用户可见的友好名称（D5）；filename 只服务播放 URL/物理路径。 */
  displayName?: string | null;
  hasLocalVideo?: boolean;
  cancelRequestedAt?: string | null;
  errorMessage?: string;
  providerName?: string;
  templateName?: string;
  posterImageUrl?: string;
  tailImageId?: string | null;
  /** 08 号票：都来自 `video_jobs` 已保存字段（只读展示「这条视频用的设置」）。 */
  generationMode?: string | null;
  resolution?: string | null;
  referenceAssets?: VideoReferenceAsset[];
  multiShot?: number | null;
  rejectedAt?: string | null;
  rejectReason?: string | null;
}

interface Props {
  projectId: string;
  active?: boolean;
  shotSetId?: string;
  hideTechnicalDetails?: boolean;
  onNotify: ToastNotify;
  onGoStep?: (tab: WorkbenchTabId) => void;
  onGoMixcut?: (shotSetId: string) => void;
  shots?: Array<{
    id: string;
    indexNum: number;
    sourceImageId: string;
    latestGeneratedImageId?: string;
    imageUrl?: string;
  }>;
}

const FREE_HEAD_FRAME_DRAG_KEY = '__free-head-frame__';

/** 首尾帧（带尾帧）运镜的默认提示词：空提示词时自动补这句，批量生成不再算它「未填写」。 */
const TAIL_TRANSITION_DEFAULT_PROMPT = '从首帧丝滑转场到尾帧';

type FreeAssetDeletion =
  | { kind: 'set'; setId: string; name: string }
  | { kind: 'shot'; setId: string; shotId: string };

type VideoSet = { id: string; name: string; shotCount: number; kind?: string };

interface VideoInitialBootstrap {
  sets: VideoSet[];
  initialSetId: string | null;
  initialShots: NonNullable<Props['shots']>;
  initialVideoJobs: VideoJob[];
}

function preferredVideoSet(sets: VideoSet[], storageKey: string) {
  let storedSetId: string | null = null;
  try { storedSetId = window.localStorage.getItem(storageKey); } catch { /* Storage may be disabled. */ }
  return sets.find((set) => set.id === storedSetId)
    ?? sets.find((set) => set.kind !== 'free')
    ?? sets[0];
}

const isActiveVideoJob = (job: VideoJob) =>
  ['pending', 'retrying', 'deferred', 'running', 'needs_check'].includes(job.status);

export default function VideoGenerationPanel({
  projectId, active = true, shotSetId, shots, hideTechnicalDetails = false, onNotify, onGoStep, onGoMixcut,
}: Props) {
  const storageKey = `creative-studio:video-shot-set:${projectId}`;
  const cache = useTeamViewConfigCache();
  const sessionConfigVersion = `${cache?.modelVersion()}:${cache?.templateVersion()}`;
  const [initialBootstrap, publishInitial] = useTeamStepPreview<VideoInitialBootstrap>(projectId, 'video-initial');
  const [initialSets, publishSets] = useTeamStepPreview<VideoSet[]>(projectId, 'video-sets');
  const hasCachedInitialSet = useRef(Boolean(initialBootstrap?.initialSetId
    && (!shotSetId || initialBootstrap.initialSetId === shotSetId)));
  const publishSetsRef = useRef(publishSets);
  const [providers, setProviders] = useState<VideoGenerationProvider[]>([]);
  const [templates, setTemplates] = useState<MotionTemplate[]>([]);
  const [videoJobs, setVideoJobs] = useState<VideoJob[]>(() => initialBootstrap?.initialVideoJobs ?? []);
  const bootstrapSets = initialBootstrap?.sets ?? initialSets;
  const [loading, setLoading] = useState(!shotSetId && bootstrapSets === undefined);

  // Shot set selection (for top-level Panel 4)
  const [availableSets, setAvailableSets] = useState<VideoSet[]>(() => bootstrapSets ?? []);
  const [deletingSet, setDeletingSet] = useState(false);
  const [openingFreeSet, setOpeningFreeSet] = useState(false);
  const [pendingDeletion, setPendingDeletion] = useState<FreeAssetDeletion | null>(null);
  const [selectedSetId, setSelectedSetId] = useState(() => (
    shotSetId || initialBootstrap?.initialSetId || (initialSets && preferredVideoSet(initialSets, storageKey)?.id) || ''
  ));
  const selectedSetIdRef = useRef(selectedSetId);
  const initialShotList = shots ?? initialBootstrap?.initialShots;
  const [selectedSetShots, setSelectedSetShots] = useState<typeof shots>(() => initialShotList);

  // Per-shot form state (one active shot at a time)
  const [selectedShot, setSelectedShot] = useState<string | null>(() => initialShotList?.[0]?.id ?? null);
  const selectedShotRef = useRef<string | null>(selectedShot);
  const [motionRows, setMotionRows] = useState<VideoMotionRow[]>(() => (
    selectedShot ? [newMotionRow()] : []
  ));
  const motionRowsRef = useRef(motionRows);
  const perShotMotionCache = useRef<Map<string, typeof motionRows>>(new Map());
  const [draftRevision, setDraftRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [headFrameBusy, setHeadFrameBusy] = useState(false);
  const [freeHeadFrameSlotOpen, setFreeHeadFrameSlotOpen] = useState(false);
  const [deletingShot, setDeletingShot] = useState(false);
  const mountedRef = useRef(true);
  const activationRef = useRef<AbortController | null>(null);
  const shotRead = useRef<AbortController | null>(null);
  const loadedSetId = useRef<string | null>(null);
  const jobsRead = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);
  const loadedModelsVersion = useRef('');
  const loadedAvailableSets = useRef(false);
  const initialReadPending = useRef(true);
  const userSelectedSet = useRef(false);
  const initialRequest = useRef<AbortController | null>(null);
  const skipInitialSetEffect = useRef<string | null>(null);
  const initialHelpers = useRef<{
    makeEmptyRow: () => VideoMotionRow;
    syncPreviewSelection: (jobs: VideoJob[]) => void;
  } | null>(null);
  const pendingCreationTailIdsRef = useRef<Set<string>>(new Set());
  const tailFrameDragDepthRef = useRef<Map<string, number>>(new Map());
  const [tailFrameDragRowKey, setTailFrameDragRowKey] = useState<string | null>(null);
  const [videoPreviewJobId, setVideoPreviewJobId] = useState<string | null>(null);
  const [videoPreviewPlaySignal, setVideoPreviewPlaySignal] = useState(0);
  const previewSuppressedRef = useRef(false);
  const [bulkStatus, setBulkStatus] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{ submitted: number; total: number } | null>(null);
  const [bulkDrawerOpen, setBulkDrawerOpen] = useState(false);
  const [bulkProviderId, setBulkProviderId] = useState('');
  const [bulkDuration, setBulkDuration] = useState('5');
  /**
   * 08 号票（V12）：点选一条已生成素材时，右栏切到「这条视频用的设置」。
   * `baseline` 是那条任务的保存字段（冻结，用于比较与还原），`loadedJobId` 标记是哪一条。
   */
  const selectVideoPreview = (jobId: string) => {
    previewSuppressedRef.current = false;
    setVideoPreviewJobId(jobId);
    setVideoPreviewPlaySignal((v) => v + 1);
  };

  const configuredProviders = providers.filter((provider) => provider.configured !== false);
  const visibleProviders = hideTechnicalDetails ? configuredProviders : providers;
  const noProviderLabel = providers.length > 0
    ? '暂无可用供应商'
    : '暂无供应商';
  const providerRequiredMessage = hideTechnicalDetails
    ? '当前没有可用的视频供应商，请联系管理员配置'
    : '请先配置视频供应商';

  const getRowSelection = (row: Pick<VideoMotionRow, 'providerId'> & Partial<VideoMotionRow>) =>
    resolveVideoGenerationSelection(providers, bulkProviderId, row);
  const getRowProviderId = (row: { providerId: string }) => getRowSelection(row).providerId;
  const getRowTailCapability = (row: { providerId: string }): VideoTailFrameCapability =>
    getRowSelection(row).capabilities.tailFrame;
  const getRowReferenceCapability = (row: { providerId: string }): VideoReferenceCapability =>
    getRowSelection(row).capabilities.reference;
  const getRowDurationOptions = (row: { providerId: string }) => getRowSelection(row).capabilities.durations;
  const getRowDuration = (row: VideoMotionRow, value = row.durationSec) =>
    getRowSelection({ ...row, durationSec: value }).durationSec;
  const getRowMultiShotCapability = (row: { providerId: string }) => getRowSelection(row).capabilities.multiShot;

  const getRowGenerationMode = (row: Pick<VideoMotionRow, 'providerId' | 'generationMode' | 'tailImageId'>) => getRowSelection(row).generationMode;
  const getVideoMotionRowIssue = (row: VideoMotionRow, tail: VideoTailFrameCapability, reference?: VideoReferenceCapability) => {
    // The tail slot also stays visible for models that use the current shot as a reference.
    if (row.tailUploadState === 'uploading' || row.tailUploadState === 'deleting') return '请等待尾帧上传或移除完成';
    if (row.tailUploadState === 'failed') return row.tailUploadError || '尾帧上传失败，请重试';
    return validateVideoMotionRow({
      ...row,
      generationMode: getRowGenerationMode(row),
      referenceAssets: [],
    }, tail, reference);
  };
  const serializeVideoGenerationFields = (row: VideoMotionRow) => {
    return serializeDraftGenerationFields({
      ...row,
      generationMode: getRowGenerationMode(row),
      referenceAssets: [],
    });
  };

  const makeEmptyRow = (): VideoMotionRow => {
    const row = newMotionRow();
    row.providerId = getRowProviderId(row);
    row.durationSec = getRowDuration(row);
    return row;
  };

  const replaceSelectedShot = (shotId: string | null) => {
    selectedShotRef.current = shotId;
    setSelectedShot(shotId);
  };

  const replaceActiveMotionRows = (rows: VideoMotionRow[]) => {
    motionRowsRef.current = rows;
    setMotionRows(rows);
  };

  const getShotRows = (shotId: string): VideoMotionRow[] => {
    if (selectedShotRef.current === shotId) return motionRowsRef.current;
    return perShotMotionCache.current.get(shotId) || [];
  };

  const setShotRows = (shotId: string, rows: VideoMotionRow[]) => {
    if (selectedShotRef.current === shotId) replaceActiveMotionRows(rows);
    else perShotMotionCache.current.set(shotId, rows);
    setDraftRevision((value) => value + 1);
  };

  useEffect(() => {
    mountedRef.current = true;
    const motionCache = perShotMotionCache.current;
    const tailFrameDragDepth = tailFrameDragDepthRef.current;
    return () => {
      mountedRef.current = false;
      tailFrameDragDepth.clear();
      releaseDraftTailFrameAssets([
        motionRowsRef.current,
        ...motionCache.values(),
      ], pendingCreationTailIdsRef.current);
      selectedShotRef.current = null;
      motionRowsRef.current = [];
      motionCache.clear();
    };
  }, []);

  useLayoutEffect(() => {
    if (!active) return;
    const activation = new AbortController();
    activationRef.current = activation;
    return () => {
      activationRef.current = null;
      activation.abort();
      shotRead.current?.abort();
      shotRead.current = null;
      jobsRead.current?.controller.abort();
      jobsRead.current = null;
    };
  }, [active, projectId]);

  useLayoutEffect(() => { publishSetsRef.current = publishSets; }, [publishSets]);

  const updateRowsForShot = (
    shotId: string,
    rowKey: string,
    update: (row: VideoMotionRow) => VideoMotionRow,
  ): boolean => {
    const isActive = selectedShotRef.current === shotId;
    const currentRows = isActive ? motionRowsRef.current : perShotMotionCache.current.get(shotId);
    if (!currentRows) return false;
    const result = updateVideoMotionRowByKey(currentRows, rowKey, update);
    if (!result.updated) return false;
    if (isActive) replaceActiveMotionRows(result.rows);
    else setShotRows(shotId, result.rows);
    return true;
  };

  // Load providers and templates once
  useEffect(() => {
    const signal = activationRef.current?.signal;
    if (!active || !signal || loadedModelsVersion.current === sessionConfigVersion) return;
    const loadConfig = async () => {
      try {
        const [providersData, templatesData] = await Promise.all([
          readTeamModels<VideoGenerationProvider>(cache, 'video', signal),
          readVideoPromptTemplates<MotionTemplate>(cache, signal),
        ]);
        if (signal.aborted) return;
        loadedModelsVersion.current = sessionConfigVersion;
        setProviders(providersData);
        setTemplates(templatesData);
      } catch { /* ignore */ }
    };
    const refresh = () => { void loadConfig(); };
    if (hasCachedInitialSet.current) return afterStepPaint(refresh);
    refresh();
  }, [active, cache, sessionConfigVersion]);

  // 08 号票（V06）：视频并发由服务器统一管理（`lib/team-service/production-defaults.ts`），
  // 团队版 `project.videoConcurrency` 恒等于服务器默认值，界面不再读取也不再提交。

  // Load shot sets for selector
  const loadAvailableSets = useCallback(async () => {
    const signal = activationRef.current?.signal;
    loadedAvailableSets.current = false;
    if (!signal) return;
    const publish = publishSetsRef.current;
    try {
      const res = await fetch(`/api/projects/${projectId}/shot-sets`, { signal });
      const data = await res.json();
      if (signal.aborted || !res.ok || !Array.isArray(data)) return;
      loadedAvailableSets.current = true;
      const sets = data as VideoSet[];
      setAvailableSets(sets);
      publish(sets.map(({ id, name, shotCount, kind }) => ({ id, name, shotCount, kind })));
    } catch { /* keep the current sets */ }
    finally { if (!signal.aborted) setLoading(false); }
  }, [projectId]);

  const loadInitial = useCallback(async () => {
    const activation = activationRef.current;
    if (!activation || !active) return;
    initialRequest.current?.abort();
    const controller = new AbortController();
    initialRequest.current = controller;
    const signal = AbortSignal.any([activation.signal, controller.signal]);
    const publish = publishSetsRef.current;
    const publishBootstrap = publishInitial;
    let preferredSetId = shotSetId || '';
    if (!preferredSetId) {
      try { preferredSetId = window.localStorage.getItem(storageKey) ?? ''; } catch { /* Storage may be disabled. */ }
    }
    initialReadPending.current = !userSelectedSet.current;
    try {
      const query = preferredSetId ? `&preferredSetId=${encodeURIComponent(preferredSetId)}` : '';
      const res = await fetch(`/api/projects/${projectId}/shot-sets?include=video-initial${query}`, { signal });
      const data = await res.json().catch(() => null) as {
        sets?: VideoSet[];
        initialSetId?: string | null;
        initialShots?: NonNullable<Props['shots']>;
        initialVideoJobs?: VideoJob[];
      } | null;
      if (signal.aborted || !res.ok || !data || !Array.isArray(data.sets)) return;
      const sets = data.sets;
      const selectedId = sets.some((set) => set.id === data.initialSetId)
        ? data.initialSetId!
        : (preferredVideoSet(sets, storageKey)?.id ?? '');
      const loadedShots = Array.isArray(data.initialShots) ? data.initialShots : [];
      const loadedJobs = Array.isArray(data.initialVideoJobs) ? data.initialVideoJobs : [];
      loadedAvailableSets.current = true;
      // The selector is already live on a warm visit. A late bootstrap may
      // refresh its options, but the user's selection owns the shots and jobs.
      if (userSelectedSet.current && !sets.some((set) => set.id === selectedSetIdRef.current)) return;
      setAvailableSets(sets);
      publish(sets.map(({ id, name, shotCount, kind }) => ({ id, name, shotCount, kind })));
      if (userSelectedSet.current) return;
      skipInitialSetEffect.current = selectedId || null;
      if (!shotSetId) {
        setSelectedSetId(selectedId);
        selectedSetIdRef.current = selectedId;
      }
      loadedSetId.current = selectedId || null;
      setSelectedSetShots(loadedShots);
      setVideoJobs(loadedJobs);
      if (!loadedShots.some((shot) => shot.id === selectedShotRef.current)) {
        replaceSelectedShot(loadedShots[0]?.id ?? null);
        replaceActiveMotionRows(loadedShots.length > 0 && initialHelpers.current ? [initialHelpers.current.makeEmptyRow()] : []);
      }
      initialHelpers.current?.syncPreviewSelection(loadedJobs);
      publishBootstrap({
        sets,
        initialSetId: selectedId || null,
        initialShots: loadedShots,
        initialVideoJobs: loadedJobs,
      });
    } catch { /* keep any seeded projection */ }
    finally {
      if (initialRequest.current === controller) initialRequest.current = null;
      if (!signal.aborted) {
        initialReadPending.current = false;
        setLoading(false);
      }
    }
  }, [active, projectId, publishInitial, shotSetId, storageKey]);

  useEffect(() => {
    if (!active || loadedAvailableSets.current) return;
    const refresh = () => { void loadInitial(); };
    if (hasCachedInitialSet.current) return afterStepPaint(refresh);
    refresh();
  }, [active, loadInitial]);

  // Load shots when set is selected (with race guard)
  const getDefaultPreviewJobId = (jobs: VideoJob[]) =>
    jobs.find((j) => (
      (j.status === 'succeeded'
        || (j.status === 'canceled' && Boolean(j.hasLocalVideo || j.filename)))
      && j.filename
      && !j.rejectedAt
    ))?.id || null;

  const syncPreviewSelection = (jobs: VideoJob[]) => {
    const shotJobs = jobs.filter((job) => job.shotId === selectedShotRef.current);
    setVideoPreviewJobId((current) => {
      if (current && shotJobs.some((j) => j.id === current && j.filename && !j.rejectedAt
        && (j.status === 'succeeded' || (j.status === 'canceled' && Boolean(j.hasLocalVideo))))) return current;
      if (previewSuppressedRef.current) return null;
      return getDefaultPreviewJobId(shotJobs);
    });
  };

  useLayoutEffect(() => {
    initialHelpers.current = { makeEmptyRow, syncPreviewSelection };
  });

  const loadShotsForSet = async (setId: string) => {
    loadedSetId.current = null;
    if (!activationRef.current) {
      return;
    }
    shotRead.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    shotRead.current = controller;
    try {
      const res = await fetch(`/api/shot-sets/${setId}?view=video`, { signal });
      const data = await res.json();
      if (signal.aborted || selectedSetIdRef.current !== setId) return;
      if (res.ok && Array.isArray(data.shots)) {
        loadedSetId.current = setId;
        const loadedShots: NonNullable<Props['shots']> = data.shots;
        setSelectedSetShots(loadedShots);
        if (!loadedShots.some((shot) => shot.id === selectedShotRef.current)) {
          replaceSelectedShot(loadedShots[0]?.id ?? null);
          replaceActiveMotionRows(loadedShots.length > 0 ? [makeEmptyRow()] : []);
        }
      }
    } catch { /* ignore */ }
    finally { if (shotRead.current === controller) shotRead.current = null; }
    if (!signal.aborted && selectedSetIdRef.current === setId) await refreshJobs(false, false);
  };

  const handleSelectSet = (setId: string) => {
    if (creatingRef.current) return;
    userSelectedSet.current = true;
    initialReadPending.current = false;
    skipInitialSetEffect.current = null;
    shotRead.current?.abort();
    jobsRead.current = null;
    loadedSetId.current = null;
    releaseDraftTailFrameAssets([
      motionRowsRef.current,
      ...perShotMotionCache.current.values(),
    ]);
    setSelectedSetId(setId);
    selectedSetIdRef.current = setId;
    replaceSelectedShot(null);
    replaceActiveMotionRows([]);
    setFreeHeadFrameSlotOpen(false);
    previewSuppressedRef.current = false;
    setVideoPreviewJobId(null);
    // Clear per-shot motion cache — switching sets resets all motion form state
    perShotMotionCache.current.clear();
    setSelectedSetShots(undefined);
    setVideoJobs([]);
    if (!shotSetId) {
      try {
        if (setId) window.localStorage.setItem(storageKey, setId);
        else window.localStorage.removeItem(storageKey);
      } catch { /* Storage may be disabled; selection still works for this visit. */ }
    }
  };

  // 下拉里的「自由素材工位」用一个固定的哨兵值。真正的 shotSetId 要等
  // 后端 get-or-create 之后才知道(D15:一个项目一个)。
  const FREE_SET_OPTION = '__free__';

  const handleSelectFreeSet = async () => {
    if (openingFreeSet || creatingRef.current) return;
    setOpeningFreeSet(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/free-shot-set`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (typeof data.id !== 'string' || !data.id) throw new Error('没有返回工位编号');
      if (!mountedRef.current) return;
      setAvailableSets((current) => current.some((set) => set.id === data.id)
        ? current
        : [...current, { id: data.id, name: FREE_SHOT_SET_NAME, shotCount: 0, kind: 'free' }]);
      handleSelectSet(data.id);
      await loadAvailableSets();
    } catch (err) {
      onNotify('打开自由素材工位失败：' + (err instanceof Error ? err.message : String(err)), 'fail');
    } finally {
      setOpeningFreeSet(false);
    }
  };

  const selectedSetMeta = availableSets.find((set) => set.id === selectedSetId);
  const isFreeSet = selectedSetMeta?.kind === 'free';
  const canDeleteSelectedSet = !shotSetId && isFreeSet;
  const selectorLocked = creating || deletingSet || headFrameBusy || deletingShot || openingFreeSet;

  const handleDeleteFreeSet = async (targetId: string) => {
    if (!canDeleteSelectedSet || selectedSetIdRef.current !== targetId || selectorLocked) return;
    setDeletingSet(true);
    try {
      const res = await fetch(`/api/shot-sets/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        // 还有任务没跑完时服务端返回 409(D14),把原因原样告诉用户。
        onNotify('删除失败：' + (data.error || `HTTP ${res.status}`), 'fail');
        return;
      }
      // 先移除已删除的组，后续刷新失败时仍能回到剩余组或空态。
      setAvailableSets((current) => current.filter((set) => set.id !== targetId));
      if (selectedSetIdRef.current === targetId) handleSelectSet('');
      await loadAvailableSets();
    } catch (err) {
      onNotify('删除失败：' + String(err), 'fail');
    } finally {
      setDeletingSet(false);
    }
  };

  // Restore the last selected set, or land on the first storyboard set.
  useEffect(() => {
    if (!active || shotSetId) return;
    const current = selectedSetIdRef.current;
    if (current && (!loadedAvailableSets.current || availableSets.some((set) => set.id === current))) return;
    const nextSet = preferredVideoSet(availableSets, storageKey);
    if (!current && !nextSet) return;
    const timer = window.setTimeout(() => {
      if (selectedSetIdRef.current === current) handleSelectSet(nextSet?.id ?? '');
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, availableSets, shotSetId, storageKey]);

  const effectiveSetId = shotSetId || selectedSetId;
  const effectiveShots = shots || selectedSetShots;
  const safeShots = effectiveShots || [];

  const materializeAllDrafts = () => {
    const drafts = materializeShotDrafts(
      safeShots.map((shot) => shot.id),
      (shotId) => getShotRows(shotId),
      makeEmptyRow,
    );
    for (const draft of drafts) setShotRows(draft.shotId, draft.rows);
    return drafts;
  };

  // 顶部展示实际草稿使用的供应商，而不是上一次批量操作留下的选择。
  const getBulkProviderId = () => {
    const ids = new Set(safeShots.flatMap((shot) => getShotRows(shot.id).map(getRowProviderId)));
    if (ids.size > 1) return '__mixed__';
    return ids.values().next().value || getRowProviderId({ providerId: '' });
  };

  /** 带尾帧但提示词为空的行，自动补上首尾帧转场提示词（用户再手改的内容不动）。 */
  const autoFillTailTransitionPrompts = () => {
    for (const shot of safeShots) {
      const rows = getShotRows(shot.id);
      if (!rows.some((row) => (
        getRowGenerationMode(row) === 'image-to-video' && row.tailImageId && !row.prompt.trim()
      ))) continue;
      setShotRows(shot.id, rows.map((row) => (
        getRowGenerationMode(row) === 'image-to-video' && row.tailImageId && !row.prompt.trim()
          ? { ...row, prompt: TAIL_TRANSITION_DEFAULT_PROMPT }
          : row
      )));
    }
  };

  /**
   * 自由素材工位专用：上传一张图并作为新的一「张」加进工位。
   * 上传走和尾帧同一条 /api/upload，只是 usage 用 video_source(D6)，
   * 这样它不会跑到第 2 步的原始分镜图宫格里。
   */
  const handleAppendFreeShot = async (file: File) => {
    if (!effectiveSetId || headFrameBusy || creatingRef.current) return;
    const targetSetId = effectiveSetId;
    setHeadFrameBusy(true);
    let uploadedId: string | null = null;
    try {
      const formData = new FormData();
      formData.append('files', file);
      formData.append('role', 'input');
      formData.append('projectId', projectId);
      formData.append('usage', 'video_source');
      const uploadRes = await uploadImages(formData);
      const uploadData = await uploadRes.json().catch(() => ({})) as {
        error?: string;
        files?: Array<{ id: string }>;
      };
      if (!uploadRes.ok) throw new Error(uploadData.error || `HTTP ${uploadRes.status}`);
      const uploaded = uploadData.files?.[0];
      if (!uploaded) throw new Error('上传接口没有返回图片');
      uploadedId = uploaded.id;

      const appendRes = await fetch(`/api/shot-sets/${encodeURIComponent(targetSetId)}/shots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageId: uploaded.id }),
      });
      const appendData = await appendRes.json().catch(() => ({}));
      if (!appendRes.ok) throw new Error(appendData.error || `HTTP ${appendRes.status}`);

      // 重新拉一次分镜列表，新的一张会作为最后一个 tab 出现并自动选中。
      await loadShotsForSet(targetSetId);
      const newShotId = String(appendData.shotId);
      if (selectedSetIdRef.current === targetSetId) {
        replaceSelectedShot(newShotId);
        replaceActiveMotionRows([makeEmptyRow()]);
        setFreeHeadFrameSlotOpen(false);
      }
      await loadAvailableSets();
    } catch (error) {
      // 挂载失败就把刚上传的图删掉，不留孤儿资源（和尾帧同一套处理）。
      if (uploadedId) {
        await fetch(`/api/images/${encodeURIComponent(uploadedId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
      onNotify('添加图片失败：' + (error instanceof Error ? error.message : String(error)), 'fail');
    } finally {
      setHeadFrameBusy(false);
    }
  };

  // D21：只有 failed / canceled 不算数。和服务端 DISCARDABLE_VIDEO_JOB_STATUSES
  // 必须保持一致；服务端仍会再判一次，这里只是把按钮先禁掉。
  const DISCARDABLE_JOB_STATUSES = new Set(['failed', 'canceled']);
  const canDeleteShot = (shotId: string) =>
    Boolean(isFreeSet) && !videoJobs.some((job) => job.shotId === shotId && (
      !DISCARDABLE_JOB_STATUSES.has(job.status)
      || (job.status === 'canceled' && Boolean(job.hasLocalVideo || job.filename))
    ));

  const handleDeleteFreeShot = async (setId: string, shotId: string) => {
    if (effectiveSetId !== setId || !canDeleteShot(shotId) || selectorLocked || creatingRef.current) return;
    setDeletingShot(true);
    try {
      const res = await fetch(
        `/api/shot-sets/${encodeURIComponent(setId)}/shots/${encodeURIComponent(shotId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // 前端算完到点下去这段时间里任务可能已经跑起来了，服务端会返回 409。
        onNotify('删除失败：' + (data.error || `HTTP ${res.status}`), 'fail');
        return;
      }
      // best-effort 清掉上传的图片资源。还被别处引用时接口会返回 409，忽略即可。
      // —— 和尾帧的 deleteTailFrameAsset 同一套处理。
      if (data.sourceImageId) {
        await fetch(`/api/images/${encodeURIComponent(String(data.sourceImageId))}`, { method: 'DELETE' })
          .catch(() => undefined);
      }
      perShotMotionCache.current.delete(shotId);
      await loadShotsForSet(setId);
      await loadAvailableSets();
    } catch (err) {
      onNotify('删除失败：' + String(err), 'fail');
    } finally {
      setDeletingShot(false);
    }
  };

  const confirmFreeAssetDeletion = () => {
    if (!pendingDeletion) return;
    setPendingDeletion(null);
    if (pendingDeletion.kind === 'set') void handleDeleteFreeSet(pendingDeletion.setId);
    else void handleDeleteFreeShot(pendingDeletion.setId, pendingDeletion.shotId);
  };

  const ensureVideoQueueRunning = async (projectIdToUse: string) => {
    try {
      await fetch(`/api/projects/${projectIdToUse}/video-run`, { method: 'POST' });
    } catch { /* best-effort */ }
  };

  const refreshJobs = (afterWrite = true, resumeQueue = true) => {
    const activation = activationRef.current;
    if (!activation || !effectiveSetId || selectedSetIdRef.current !== effectiveSetId) return Promise.resolve();
    if (jobsRead.current && !afterWrite) return jobsRead.current.promise;
    jobsRead.current?.controller.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([activation.signal, controller.signal]);
    const promise = (async () => {
      try {
        const res = await fetch(`/api/shot-sets/${effectiveSetId}/video-jobs`, { signal });
        const data = await res.json().catch(() => ({ jobs: [] }));
        if (signal.aborted || jobsRead.current?.controller !== controller || !Array.isArray(data.jobs)
          || selectedSetIdRef.current !== effectiveSetId) return;
        setVideoJobs(data.jobs);
        syncPreviewSelection(data.jobs);
        // Auto-start video queue when pending jobs are detected; needs_check
        // jobs are also resumed automatically (they hold a remote task_id and
        // must not be left behind just because a poll window elapsed).
        if (resumeQueue && data.jobs.some((j: { status: string }) => j.status === 'pending' || j.status === 'needs_check')) {
          ensureVideoQueueRunning(projectId);
        }
      } catch { /* ignore */ }
      finally {
        if (jobsRead.current?.controller === controller) jobsRead.current = null;
      }
    })();
    jobsRead.current = { controller, promise };
    return promise;
  };

  useEffect(() => {
    if (!active || !effectiveSetId) return;
    if (initialReadPending.current) return;
    if (skipInitialSetEffect.current === effectiveSetId) {
      skipInitialSetEffect.current = null;
      return;
    }
    if (!shotSetId && loadedSetId.current !== effectiveSetId) void loadShotsForSet(effectiveSetId);
    else void refreshJobs(false, false);
    // Reads are keyed by the selected set and activation, not current draft settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, effectiveSetId, shotSetId]);

  // Poll video job status every 3s while any job is still active. needs_check
  // is included: those jobs hold a remote task_id and the queue resumes them.
  const hasActiveVideoJobs = useMemo(
    () => videoJobs.some(isActiveVideoJob),
    [videoJobs]
  );
  const hasVideoForMixcut = videoJobs.some(
    (job) => job.status === 'succeeded' && !job.rejectedAt && Boolean(job.hasLocalVideo || job.videoUrl),
  );
  useEffect(() => {
    if (!active || !effectiveSetId || !hasActiveVideoJobs) return;
    const t = setInterval(() => { void refreshJobs(false); }, 3000);
    return () => clearInterval(t);
    // refreshJobs intentionally stable, effectiveSetId already handled
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, effectiveSetId, hasActiveVideoJobs]);

  // Switch the active shot, preserving per-shot 运镜 rows
  const activate = (shotId: string) => {
    if (creatingRef.current) return;
    tailFrameDragDepthRef.current.clear();
    setTailFrameDragRowKey(null);
    if (selectedShot !== shotId) {
      // Save current rows before switching away
      if (selectedShot) {
        perShotMotionCache.current.set(selectedShot, motionRowsRef.current);
      }
      replaceSelectedShot(shotId);
      // Restore cached rows or start fresh
      const cached = perShotMotionCache.current.get(shotId);
      replaceActiveMotionRows(cached ? [...cached] : [makeEmptyRow()]);
      previewSuppressedRef.current = false;
      const previewId = getDefaultPreviewJobId(videoJobs.filter((job) => job.shotId === shotId));
      if (previewId) selectVideoPreview(previewId);
      else setVideoPreviewJobId(null);
    }
  };

  // “添加图片”只创建一个客户端空槽位，不直接打开系统文件选择器。
  // 空槽位没有 sourceImageId，不能提前写入 shots；图片拖入或在首帧格点击
  // 选择成功后，handleAppendFreeShot 才把它转成正式 shot。
  const activateFreeHeadFrameSlot = () => {
    if (creatingRef.current || headFrameBusy) return;
    tailFrameDragDepthRef.current.clear();
    setTailFrameDragRowKey(null);
    if (selectedShot) {
      perShotMotionCache.current.set(selectedShot, motionRowsRef.current);
    }
    setFreeHeadFrameSlotOpen(true);
    replaceSelectedShot(null);
    replaceActiveMotionRows([]);
    previewSuppressedRef.current = true;
    setVideoPreviewJobId(null);
  };

  const addMotionRow = () => replaceActiveMotionRows([...motionRowsRef.current, makeEmptyRow()]);
  const removeMotionRow = (rowKey: string) => {
    if (motionRowsRef.current.length <= 1) return;
    const removed = motionRowsRef.current.find((row) => row.key === rowKey);
    replaceActiveMotionRows(removeVideoMotionRowByKey(motionRowsRef.current, rowKey));
    if (removed?.tailImageId) {
      fetch(`/api/images/${encodeURIComponent(removed.tailImageId)}`, { method: 'DELETE' }).catch(() => undefined);
    }
  };
  const updateRowPrompt = (rowKey: string, value: string) => {
    const result = updateVideoMotionRowByKey(motionRowsRef.current, rowKey, (row) => ({ ...row, prompt: value, templateId: '' }));
    replaceActiveMotionRows(result.rows);
  };
  const updateRowTemplate = (rowKey: string, templateId: string) => {
    const result = updateVideoMotionRowByKey(motionRowsRef.current, rowKey, (r) => {
      const newTmpl = templates.find((t) => t.id === templateId);
      // 显式选择预设时应用原文；切回自定义保留文本。一键填充仍保护手写内容。
      const nextPrompt = newTmpl ? newTmpl.prompt : r.prompt;
      return { ...r, templateId, prompt: nextPrompt };
    });
    replaceActiveMotionRows(result.rows);
  };
  const updateRowProvider = (rowKey: string, providerId: string) => {
    const result = updateVideoMotionRowByKey(motionRowsRef.current, rowKey, (row) => ({
      ...row, providerId, durationSec: getRowDuration({ ...row, providerId }),
    }));
    replaceActiveMotionRows(result.rows);
  };
  const updateRowMultiShot = (rowKey: string, multiShot: boolean) => {
    const result = updateVideoMotionRowByKey(motionRowsRef.current, rowKey, (row) => ({ ...row, multiShot }));
    replaceActiveMotionRows(result.rows);
  };
  const updateRowDuration = (rowKey: string, raw: number) => {
    const result = updateVideoMotionRowByKey(motionRowsRef.current, rowKey, (r) => {
      const v = Number.isFinite(raw) && raw > 0 ? raw : 5;
      return { ...r, durationSec: getRowDuration(r, v) };
    });
    replaceActiveMotionRows(result.rows);
  };

  const deleteTailFrameAsset = async (assetId: string): Promise<void> => {
    const response = await fetch(`/api/images/${encodeURIComponent(assetId)}`, { method: 'DELETE' });
    // 404 视为已删除；409 表示素材仍被已提交的视频任务引用——文件必须保留，
    // 但调用方照常把它从编辑行里摘掉即可，这两种都不算失败。
    if (!response.ok && response.status !== 404 && response.status !== 409) {
      const data = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(data.error || `HTTP ${response.status}`);
    }
  };

  const handleTailFrameUpload = async (shotId: string, rowKey: string, file: File) => {
    if (creatingRef.current) return;
    const currentRows = selectedShotRef.current === shotId
      ? motionRowsRef.current
      : perShotMotionCache.current.get(shotId);
    const previousTailId = currentRows?.find((row) => row.key === rowKey)?.tailImageId ?? null;
    if (!updateRowsForShot(shotId, rowKey, (row) => ({
      ...row,
      tailUploadState: 'uploading',
      tailUploadError: null,
    }))) return;

    let uploadedId: string | null = null;
    try {
      const formData = new FormData();
      formData.append('files', file);
      formData.append('role', 'input');
      formData.append('projectId', projectId);
      formData.append('usage', 'video_tail_frame');
      const response = await uploadImages(formData);
      const data = await response.json().catch(() => ({})) as {
        error?: string;
        files?: Array<{ id: string; filename: string; imageUrl: string }>;
      };
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      const uploaded = data.files?.[0];
      if (!uploaded) throw new Error('上传接口没有返回尾帧图片');
      uploadedId = uploaded.id;

      const attached = updateRowsForShot(shotId, rowKey, (row) => ({
        ...row,
        tailImageId: uploaded.id,
        tailImageUrl: uploaded.imageUrl,
        tailImageName: uploaded.filename,
        tailUploadState: 'idle',
        tailUploadError: null,
        // 首尾帧视频：提示词为空时自动补转场提示词
        ...(row.prompt.trim() ? {} : { prompt: TAIL_TRANSITION_DEFAULT_PROMPT }),
      }));
      if (!attached) {
        await deleteTailFrameAsset(uploaded.id).catch(() => undefined);
        return;
      }
      if (previousTailId && previousTailId !== uploaded.id) {
        await deleteTailFrameAsset(previousTailId).catch(() => undefined);
      }
    } catch (error) {
      if (uploadedId) await deleteTailFrameAsset(uploadedId).catch(() => undefined);
      updateRowsForShot(shotId, rowKey, (row) => ({
        ...row,
        tailUploadState: 'failed',
        tailUploadError: error instanceof Error ? error.message : String(error),
      }));
    }
  };

  const clearTailFrameDragState = (rowKey: string) => {
    tailFrameDragDepthRef.current.delete(rowKey);
    setTailFrameDragRowKey((current) => current === rowKey ? null : current);
  };

  const handleTailFrameDragEnter = (
    event: ReactDragEvent<HTMLElement>,
    rowKey: string,
    enabled: boolean,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (!enabled) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.dataTransfer.dropEffect = 'copy';
    const nextDepth = (tailFrameDragDepthRef.current.get(rowKey) ?? 0) + 1;
    tailFrameDragDepthRef.current.set(rowKey, nextDepth);
    setTailFrameDragRowKey(rowKey);
  };

  const handleTailFrameDragOver = (
    event: ReactDragEvent<HTMLElement>,
    enabled: boolean,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
  };

  const handleTailFrameDragLeave = (
    event: ReactDragEvent<HTMLElement>,
    rowKey: string,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const nextDepth = Math.max(0, (tailFrameDragDepthRef.current.get(rowKey) ?? 1) - 1);
    if (nextDepth === 0) clearTailFrameDragState(rowKey);
    else tailFrameDragDepthRef.current.set(rowKey, nextDepth);
  };

  const handleTailFrameDrop = (
    event: ReactDragEvent<HTMLElement>,
    shotId: string | null,
    rowKey: string,
    enabled: boolean,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    clearTailFrameDragState(rowKey);
    if (!enabled || !shotId) return;
    const file = Array.from(event.dataTransfer.files).find((candidate) =>
      ['image/png', 'image/jpeg', 'image/webp'].includes(candidate.type),
    );
    if (!file) {
      updateRowsForShot(shotId, rowKey, (row) => ({
        ...row,
        tailUploadState: 'failed',
        tailUploadError: '请拖入 PNG、JPEG 或 WebP 图片',
      }));
      return;
    }
    void handleTailFrameUpload(shotId, rowKey, file);
  };

  const handleFreeHeadFrameDrop = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    clearTailFrameDragState(FREE_HEAD_FRAME_DRAG_KEY);
    if (headFrameBusy || creating) return;
    const file = Array.from(event.dataTransfer.files).find((candidate) =>
      ['image/png', 'image/jpeg', 'image/webp'].includes(candidate.type),
    );
    if (!file) {
      onNotify('请拖入 PNG、JPEG 或 WebP 图片', 'warn');
      return;
    }
    void handleAppendFreeShot(file);
  };

  const handleTailFrameRemove = async (shotId: string, rowKey: string) => {
    if (creatingRef.current) return;
    const currentRows = selectedShotRef.current === shotId
      ? motionRowsRef.current
      : perShotMotionCache.current.get(shotId);
    const tailImageId = currentRows?.find((row) => row.key === rowKey)?.tailImageId;
    if (!tailImageId) return;
    updateRowsForShot(shotId, rowKey, (row) => ({
      ...row,
      tailUploadState: 'deleting',
      tailUploadError: null,
    }));
    try {
      await deleteTailFrameAsset(tailImageId);
      updateRowsForShot(shotId, rowKey, (row) => ({
        ...row,
        tailImageId: null,
        tailImageUrl: null,
        tailImageName: null,
        tailUploadState: 'idle',
        tailUploadError: null,
      }));
    } catch (error) {
      updateRowsForShot(shotId, rowKey, (row) => ({
        ...row,
        tailUploadState: 'failed',
        tailUploadError: `移除尾帧失败：${error instanceof Error ? error.message : String(error)}`,
      }));
    }
  };

  const handleCreateVideos = async (shotId: string) => {
    const issue = motionRows.map((row) => getVideoMotionRowIssue(
      row,
      getRowTailCapability(row),
      getRowReferenceCapability(row),
    )).find(Boolean);
    if (issue) {
      onNotify(issue, 'warn');
      return;
    }
    const items = motionRows
      .map((r) => ({
        prompt: r.prompt.trim(),
        templateId: r.templateId || null,
        providerId: getRowProviderId(r),
        ...getRowSelection(r).requestOptions,
        ...serializeVideoGenerationFields(r),
      }))
      .filter((r) => r.prompt.length > 0);
    if (items.length === 0) { onNotify('请至少填写一条描述提示词', 'warn'); return; }
    if (configuredProviders.length === 0) { onNotify(providerRequiredMessage, 'warn'); return; }
    if (items.some((item) => !configuredProviders.some((provider) => provider.id === item.providerId))) {
      onNotify('所选视频供应商已不可用，请重新选择后生成。', 'warn');
      return;
    }
    const submittedTailIds = new Set(items.flatMap((item) => item.tailImageId ? [item.tailImageId] : []));
    pendingCreationTailIdsRef.current = submittedTailIds;
    creatingRef.current = true;
    setCreating(true);
    try {
      const res = await fetch(`/api/shot-sets/${effectiveSetId}/video-jobs/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shotId, items }),
      });
      const data = await res.json();
      if (res.ok) {
        if (mountedRef.current) {
          await refreshJobs();
          // 运镜行（含尾帧、供应商、时长、提示词）在提交后保留：用户通常
          // 要基于同一组首尾帧改提示词连出多条，清空只会逼人重新传图。
          // 已提交的尾帧已被 video_jobs 引用，删除接口会 409 保护，
          // 卸载/切组时的草稿清理不会误删它们。
        }
      } else {
        if (mountedRef.current) onNotify('创建视频任务失败: ' + (data.error || '未知错误'), 'fail');
        else {
          for (const assetId of submittedTailIds) await deleteTailFrameAsset(assetId).catch(() => undefined);
        }
      }
    } catch (err) {
      if (mountedRef.current) onNotify('创建失败: ' + String(err), 'fail');
      else {
        for (const assetId of submittedTailIds) await deleteTailFrameAsset(assetId).catch(() => undefined);
      }
    } finally {
      pendingCreationTailIdsRef.current = new Set();
      creatingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  };

  // 只有「参与随机」的模板会被洗牌抽到；关掉开关的仍留在下拉里供手动选。
  const randomPoolTemplates = templates.filter((template) => template.inRandomPool !== 0);

  const handleBulkFillPrompts = () => {
    if (creatingRef.current) return;
    if (templates.length === 0) {
      setBulkProgress(null);
      setBulkStatus('模板池为空，未填充任何提示词。');
      return;
    }
    if (randomPoolTemplates.length === 0) {
      setBulkProgress(null);
      setBulkStatus('所有模板都关掉了「参与随机」，没有可用来填充的模板。可在设置 › 运镜模板里打开。');
      return;
    }
    autoFillTailTransitionPrompts();
    const drafts = materializeAllDrafts();
    // 08 号票（规格 60）：一键填充**只填空着的**提示词——已经写了内容的一律不动，
    // 包括之前自动填过的（用户要重洗就自己先清空）。
    const plan = planBulkPromptFill(drafts, { pool: randomPoolTemplates, all: templates }, { onlyFillEmpty: true });
    for (const shot of plan.shots) setShotRows(shot.shotId, shot.rows);
    setBulkProgress(null);
    setBulkStatus(
      plan.filledRows > 0
        ? `已填 ${plan.filledRows} 条空提示词，保留 ${plan.keptRows} 条已有内容没动。`
        : '每个分镜都写好了，没有空着的提示词需要填。',
    );
  };

  const handleGenerateAll = async () => {
    if (creatingRef.current) return;
    if (!effectiveSetId) {
      setBulkStatus('还没有选中的分镜组，无法批量生成。');
      return;
    }
    if (configuredProviders.length === 0) {
      setBulkStatus(providerRequiredMessage);
      return;
    }

    const shotsWithExistingJobs = new Set(
      videoJobs
        .filter((job) => !DISCARDABLE_JOB_STATUSES.has(job.status))
        .map((job) => job.shotId),
    );
    // 带尾帧的空提示词行先补转场提示词，别让它们被当成「未填写」跳过
    autoFillTailTransitionPrompts();
    const plan = planBulkVideoGeneration(
      safeShots.map((shot) => ({ shotId: shot.id, rows: getShotRows(shot.id) })),
      {
        shotsWithExistingJobs,
        rowIssue: (row) => getVideoMotionRowIssue(row, getRowTailCapability(row), getRowReferenceCapability(row)),
      },
    );

    if (plan.ready.length === 0) {
      if (plan.skippedExisting.length === safeShots.length && safeShots.length > 0) {
        setBulkStatus('全部分镜都已有任务，未提交新任务。');
      } else {
        setBulkStatus(
          `没有可提交的分镜：${plan.skippedExisting.length} 个已有任务、` +
          `${plan.skippedEmpty.length} 个未填写、${plan.blocked.length} 个有问题、` +
          `${plan.overflow.length} 个超过 ${MAX_ROWS_PER_SHOT} 条上限。`,
        );
      }
      return;
    }

    if (plan.ready.some((shot) => shot.rows.some((row) =>
      !configuredProviders.some((provider) => provider.id === getRowProviderId(row)),
    ))) {
      setBulkStatus('所选视频供应商已不可用，请重新选择后生成；不会自动切换模型。');
      return;
    }

    const submittedTailIds = new Set(
      plan.ready.flatMap((shot) => shot.rows.flatMap((row) => (
        getRowGenerationMode(row) !== 'reference-to-video' && row.tailImageId ? [row.tailImageId] : []
      ))),
    );
    pendingCreationTailIdsRef.current = submittedTailIds;
    creatingRef.current = true;
    setCreating(true);
    setBulkProgress({ submitted: 0, total: plan.totalClips });
    setBulkStatus(`批量提交中：已提交 0/${plan.totalClips}`);

    let processedClips = 0;
    let successClips = 0;
    const failures: string[] = [];
    try {
      for (const shot of plan.ready) {
        const items = shot.rows.map((row) => ({
          prompt: row.prompt.trim(),
          templateId: row.templateId || null,
          providerId: getRowProviderId(row),
          ...getRowSelection(row).requestOptions,
          ...serializeVideoGenerationFields(row),
        }));
        try {
          const res = await fetch(`/api/shot-sets/${effectiveSetId}/video-jobs/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shotId: shot.shotId, items }),
          });
          const data = await res.json().catch(() => ({})) as {
            error?: string;
            videoJobIds?: string[];
          };
          if (!res.ok) {
            const shotNumber = safeShots.find((item) => item.id === shot.shotId)?.indexNum ?? shot.shotId;
            failures.push(`分镜 ${shotNumber}：${data.error || `HTTP ${res.status}`}`);
          } else {
            // 以服务端真正建出来的任务数为准：它会再过滤一次空提示词，
            // 按提交条数乐观计数会把汇报数字说大。
            successClips += data.videoJobIds?.length ?? shot.rows.length;
          }
        } catch (error) {
          const shotNumber = safeShots.find((item) => item.id === shot.shotId)?.indexNum ?? shot.shotId;
          failures.push(`分镜 ${shotNumber}：${error instanceof Error ? error.message : String(error)}`);
        }
        processedClips += shot.rows.length;
        setBulkProgress({ submitted: processedClips, total: plan.totalClips });
        setBulkStatus(`批量提交中：已提交 ${processedClips}/${plan.totalClips}`);
      }
      if (failures.length === 0) setBulkDrawerOpen(false);
      await refreshJobs();
      setBulkProgress(null);
      setBulkStatus(
        `批量生成完成：成功 ${successClips} 条，失败 ${failures.length} 个分镜。` +
        (failures.length > 0 ? ` ${failures.join('；')}` : ''),
      );
    } catch (error) {
      setBulkProgress(null);
      setBulkStatus(`批量生成未完成：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!mountedRef.current) {
        for (const assetId of submittedTailIds) await deleteTailFrameAsset(assetId).catch(() => undefined);
      }
      pendingCreationTailIdsRef.current = new Set();
      creatingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  };

  const handleOpenBulkDrawer = () => {
    if (creatingRef.current || safeShots.length === 0) return;
    materializeAllDrafts();
    autoFillTailTransitionPrompts();
    setBulkDrawerOpen(true);
  };

  const updateBulkRowPrompt = (shotId: string, rowKey: string, prompt: string) => {
    if (creatingRef.current) return;
    const rows = getShotRows(shotId);
    setShotRows(shotId, rows.map((row) => row.key === rowKey ? { ...row, prompt, templateId: '' } : row));
  };

  const updateBulkRowTemplate = (shotId: string, rowKey: string, templateId: string) => {
    if (creatingRef.current) return;
    const rows = getShotRows(shotId);
    setShotRows(shotId, rows.map((row) => {
      if (row.key !== rowKey) return row;
      const newTemplate = templates.find((template) => template.id === templateId);
      return {
        ...row,
        templateId,
        prompt: newTemplate ? newTemplate.prompt : row.prompt,
      };
    }));
  };

  const updateBulkRowDuration = (shotId: string, rowKey: string, raw: number) => {
    if (creatingRef.current) return;
    const value = Number.isFinite(raw) && raw > 0 ? raw : 5;
    const rows = getShotRows(shotId);
    setShotRows(shotId, rows.map((row) => row.key === rowKey ? { ...row, durationSec: getRowDuration(row, value) } : row));
  };

  const applyBulkProvider = (providerId: string) => {
    if (creatingRef.current) return;
    if (!configuredProviders.some((provider) => provider.id === providerId)) {
      setBulkStatus('所选视频供应商不可用，请重新选择。');
      return;
    }
    setBulkProviderId(providerId);
    for (const shot of materializeAllDrafts()) {
      setShotRows(shot.shotId, shot.rows.map((row) => ({
        ...row, providerId, durationSec: getRowDuration({ ...row, providerId }),
      })));
    }
    setBulkStatus(`已将供应商应用到 ${safeShots.length} 个分镜。`);
  };

  /**
   * 08 号票（V12）：统一秒数 = **所选分镜的模型都支持**的秒数交集。
   *
   * 改前这里只取第一行模型的 `durations`（`getRowDurationOptions(rows[0])`），换个统一供应商、
   * 或某行换了更严格的模型之后，下拉里会给到别的模型根本不接受的秒数。
   * 交集本身是纯函数（`lib/video-duration-intersection.ts`），有单元测试钉住边界。
   */
  const getBulkDurationOptions = () => {
    const rows = safeShots.flatMap((shot) => getShotRows(shot.id));
    if (rows.length === 0) return getRowDurationOptions({ providerId: bulkProviderId });
    return intersectDurations(rows.map((row) => getRowDurationOptions(row)));
  };

  /** 交集为空时界面必须给出说明（不能静默给一个空下拉）。 */
  const getBulkDurationModels = () =>
    [...new Set(safeShots.flatMap((shot) => getShotRows(shot.id)).map((row) => (
      providers.find((provider) => provider.id === getRowProviderId(row))?.name || row.providerId
    )))];

  const applyBulkDuration = (raw: string) => {
    if (creatingRef.current) return;
    setBulkDuration(raw);
    const durationSec = Number(raw);
    if (!getBulkDurationOptions().includes(durationSec)) return;
    for (const shot of safeShots) {
      setShotRows(shot.id, getShotRows(shot.id).map((row) => ({ ...row, durationSec: getRowDuration(row, durationSec) })));
    }
    setBulkStatus(`已将时长 ${durationSec} 秒应用到 ${safeShots.length} 个分镜。`);
  };

  const handleRetry = async (jobId: string) => {
    try {
      const res = await fetch(`/api/video-jobs/${jobId}/retry`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { onNotify('重试失败: ' + (data.error || `HTTP ${res.status}`), 'fail'); return; }
      await refreshJobs();
    } catch (err) {
      onNotify('重试失败: ' + String(err), 'fail');
    }
  };

  const handleResumePoll = async (jobId: string) => {
    try {
      const res = await fetch(`/api/video-jobs/${jobId}/resume-poll`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { onNotify('补抓失败: ' + (data.error || `HTTP ${res.status}`), 'fail'); return; }
      await refreshJobs();
    } catch (err) {
      onNotify('补抓失败: ' + String(err), 'fail');
    }
  };

  const handleCancelVideoJob = async (jobId: string) => {
    try {
      const res = await fetch(`/api/video-jobs/${jobId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { onNotify('取消失败: ' + (data.error || `HTTP ${res.status}`), 'fail'); return; }
      await refreshJobs();
    } catch (err) {
      onNotify('取消失败: ' + String(err), 'fail');
    }
  };

  const handleRejectVideoJob = async (jobId: string, reason?: string): Promise<boolean> => {
    try {
      const res = await fetch(`/api/video-jobs/${encodeURIComponent(jobId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reject', reason: reason?.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { onNotify('剔除失败: ' + (data.error || `HTTP ${res.status}`), 'fail'); return false; }
      if (videoPreviewJobId === jobId) {
        previewSuppressedRef.current = false;
        setVideoPreviewJobId(null);
      }
      await refreshJobs();
      return true;
    } catch (err) {
      onNotify('剔除失败: ' + String(err), 'fail');
      return false;
    }
  };

  const handleUnrejectVideoJob = async (jobId: string) => {
    try {
      const res = await fetch(`/api/video-jobs/${encodeURIComponent(jobId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unreject' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { onNotify('恢复失败: ' + (data.error || `HTTP ${res.status}`), 'fail'); return; }
      await refreshJobs();
    } catch (err) {
      onNotify('恢复失败: ' + String(err), 'fail');
    }
  };

  /**
   * 08 号票（V12）：点一条已生成素材 → 右栏切到「这条视频用的设置」。
   *
   * 数据全部来自 `video_jobs` 已保存字段（`savedSettingsFromJob`），不改数据结构；
   * 同时把这份设置写进该分镜当前编辑行，让右栏的控件直接显示当时的提示词/模型/秒数/尾帧/智能分镜。
   */
  const adoptSavedSettings = (job: VideoJob) => {
    if (creatingRef.current) return;
    const saved = savedSettingsFromJob({ ...job, referenceAssetIds: job.referenceAssets?.map(asset => asset.id) });
    // 只作用于这条视频所属的分镜；遥控到该分镜，右栏显示的才是它。
    const shotId = job.shotId;
    const shotExists = safeShots.some((shot) => shot.id === shotId);
    if (shotExists && selectedShotRef.current !== shotId) activate(shotId);
    if (!shotExists) return;
    const rows = getShotRows(shotId);
    const baseRow = rows[0] ?? makeEmptyRow();
    const nextRow: VideoMotionRow = {
      ...baseRow,
      prompt: saved.prompt,
      providerId: saved.providerId,
      durationSec: saved.durationSec,
      templateId: saved.templateId,
      multiShot: saved.multiShot,
      generationMode: saved.generationMode,
      // 素材只读展示：已提交的尾帧/参考素材由任务行引用，不能在这里改动或释放。
      tailImageId: saved.tailImageId,
      tailImageUrl: null,
      tailImageName: null,
      tailUploadState: 'idle',
      tailUploadError: null,
    };
    setShotRows(shotId, [nextRow, ...rows.slice(1)]);
  };

  if (loading || (availableSets.length > 0 && !effectiveSetId)) {
    return <p className="text-xs text-ink-tertiary">加载视频功能...</p>;
  }
  if (availableSets.length === 0 && !effectiveSetId) {
    return (
      <EmptyState
        icon="video"
        title="还没有可用于生成视频的分镜组"
        description="先去第 2 步整理分镜组，或直接用自由素材工位传图做视频"
        action={(
          <div className="flex flex-wrap justify-center gap-2">
            <button type="button" className="btn-primary btn-sm" onClick={() => onGoStep?.('storyboard')}>
              去第 2 步建分镜组
            </button>
            <button type="button" className="btn-secondary btn-sm" onClick={handleSelectFreeSet} disabled={openingFreeSet}>
              使用自由素材工位直接传图
            </button>
          </div>
        )}
      />
    );
  }
  const storyboardSets = availableSets.filter((s) => s.kind !== 'free');
  const freeSet = availableSets.find((s) => s.kind === 'free');

  const shotSetSelector = !shotSetId ? (
    <div className="mb-4">
      <label className="label">选择分镜组</label>
      <div className="flex items-center gap-2">
        <select
          aria-label="选择分镜组"
          value={selectedSetId}
          onChange={(e) => {
            const value = e.target.value;
            if (value === FREE_SET_OPTION) { void handleSelectFreeSet(); return; }
            handleSelectSet(value);
          }}
          className="input-field text-sm"
          disabled={selectorLocked}
        >
          {storyboardSets.map((s) => (<option key={s.id} value={s.id}>{s.name} ({s.shotCount} 张)</option>))}
          {/* D15:一个项目一个自由工位。已经建过就直接列出来,没建过用哨兵值,
              选中时才 get-or-create。 */}
          {freeSet
            ? <option value={freeSet.id}>＋ 自由素材工位（{freeSet.shotCount} 张）</option>
            : <option value={FREE_SET_OPTION}>＋ 自由素材工位（直接传图做视频）</option>}
        </select>
        {canDeleteSelectedSet && selectedSetMeta && (
          <button
            type="button"
            onClick={() => setPendingDeletion({ kind: 'set', setId: selectedSetId, name: selectedSetMeta.name })}
            disabled={selectorLocked}
            className="icon-btn text-ink-tertiary hover:text-fail"
            title="删除这个自由素材工位"
            aria-label="删除这个自由素材工位"
          >
            <Icon name="trash" size={14} />
          </button>
        )}
      </div>
    </div>
  ) : null;

  const selectedShotData = safeShots.find((s) => s.id === selectedShot);
  const selectedBulkProviderId = bulkDrawerOpen ? getBulkProviderId() : '';
  const bulkProviderUnavailable = Boolean(selectedBulkProviderId) && selectedBulkProviderId !== '__mixed__'
    && !visibleProviders.some((provider) => provider.id === selectedBulkProviderId);
  const pendingFreeShotIndex = safeShots.reduce(
    (maxIndex, shot) => Math.max(maxIndex, shot.indexNum),
    0,
  ) + 1;
  const freeHeadFrameSlotSelected = Boolean(
    isFreeSet
    && selectedShot === null
    && (safeShots.length === 0 || freeHeadFrameSlotOpen),
  );
  const previewVideoUrl = (() => {
    if (!videoPreviewJobId) return null;
    const job = videoJobs.find((j) => j.id === videoPreviewJobId);
    if (!job?.videoUrl) return null;
    // ?preview=1：HEVC/10bit 原件浏览器放不动时改由 H.264 预览衍生物播放
    return `${job.videoUrl}?preview=1`;
  })();
  const previewPosterUrl = videoPreviewJobId
    ? videoJobs.find((j) => j.id === videoPreviewJobId)?.posterImageUrl || null
    : null;

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col">
      <div className="video-workspace video-workspace-prototype flex-1">
        <aside className="panel-col source-col" aria-label="选择分镜">
          {shotSetSelector}
          <div className="panel-col-header">
            {safeShots.length > 0 && (
              <div className="video-bulk-toolbar">
                <button type="button" className="btn-primary btn-sm w-full px-1 tnum" onClick={handleOpenBulkDrawer} disabled={selectorLocked}>
                  批量配置并生成（{safeShots.length}）
                </button>
              </div>
            )}
            {hasVideoForMixcut && effectiveSetId && onGoMixcut && (
              <button type="button" className="btn-secondary btn-sm mb-2 w-full" onClick={() => onGoMixcut(effectiveSetId)}>
                下一步：去混剪 →
              </button>
            )}
            {/* Shot tabs */}
            {(safeShots.length > 0 || isFreeSet) && (
              <div className="shot-tab-row" aria-label="分镜列表">
                {safeShots.map((shot) => {
                  const shotJobs = videoJobs.filter((job) => job.shotId === shot.id);
                  const completedCount = shotJobs.filter((job) => (
                    job.status === 'succeeded'
                    || (job.status === 'canceled' && Boolean(job.hasLocalVideo || job.filename))
                  )).length;
                  const activeCount = shotJobs.filter(isActiveVideoJob).length;
                  const failedCount = shotJobs.filter((job) => job.status === 'failed').length;
                  const label = isFreeSet ? `图 ${shot.indexNum}` : `分镜 ${shot.indexNum}`;
                  const statusId = `video-shot-status-${shot.id}`;
                  return (
                    <button
                      key={shot.id}
                      type="button"
                      onClick={() => activate(shot.id)}
                      aria-label={label}
                      aria-describedby={statusId}
                      disabled={creating}
                      className={`shot-tab-item ${selectedShot === shot.id ? 'active' : ''}`}
                    >
                      {shot.imageUrl && (
                        <HoverZoomImage
                          active={active}
                          useThumbnail
                          src={shot.imageUrl}
                          zoomSrc={toPreviewThumbnailUrl(shot.imageUrl, 480)}
                          alt={`${label} 图片`}
                          className="video-shot-thumb"
                          zoomMaxWidth={520}
                          zoomMaxHeight={520}
                        />
                      )}
                      <span className="min-w-0">
                        {label}
                        <small id={statusId} className="tnum whitespace-normal">
                          <span className="inline-block">{completedCount} 条已完成</span>
                          {activeCount > 0 && <> <span className="inline-block text-run">· {activeCount} 条生成中</span></>}
                          {failedCount > 0 && <> <span className="inline-block text-fail">· {failedCount} 条失败</span></>}
                        </small>
                      </span>
                    </button>
                  );
                })}
                {isFreeSet && freeHeadFrameSlotOpen && (
                  <button
                    type="button"
                    onClick={activateFreeHeadFrameSlot}
                    disabled={headFrameBusy || creating}
                    className={`shot-tab-item ${freeHeadFrameSlotSelected ? 'active' : ''}`}
                    title="等待拖入首帧图片"
                  >
                    图 {pendingFreeShotIndex}
                  </button>
                )}
                {isFreeSet && (
                  <button
                    type="button"
                    onClick={activateFreeHeadFrameSlot}
                    disabled={headFrameBusy || creating}
                    className={`shot-tab-item shot-tab-add ${headFrameBusy ? 'is-busy' : ''}`}
                    title={freeHeadFrameSlotOpen ? '回到待添加图片槽位' : '增加一个空图片槽位'}
                  >
                    <Icon name="plus" size={13} />
                    {headFrameBusy ? '上传中…' : '添加图片'}
                  </button>
                )}
              </div>
            )}
            {isFreeSet && selectedShot && (
              <div className="free-shot-actions">
                <span>当前：图 {selectedShotData?.indexNum}</span>
                <button
                  type="button"
                  onClick={() => setPendingDeletion({ kind: 'shot', setId: effectiveSetId, shotId: selectedShot })}
                  disabled={!canDeleteShot(selectedShot) || selectorLocked}
                  title={canDeleteShot(selectedShot)
                    ? '删掉这张图'
                    : '这张图已经生成过视频了，不能删除'}
                  className="free-shot-delete"
                >
                  <Icon name="trash" size={12} /> {deletingShot ? '删除中…' : '删掉这张图'}
                </button>
              </div>
            )}
          </div>

        </aside>
        {/* ═══ CENTER: Video preview ═══ */}
        <div className="panel-col center-col video-preview-col">
          <VideoGenerationPreview
            active={active}
            videoUrl={previewVideoUrl}
            posterUrl={previewPosterUrl}
            placeholderText={freeHeadFrameSlotSelected
              ? '添加首帧图后开始生成'
              : safeShots.length > 0 ? '选择左侧分镜并生成视频' : '暂无分镜'}
            videoJobs={videoJobs}
            currentJobId={videoPreviewJobId}
            playSignal={videoPreviewPlaySignal}
            onNavigate={(jobId) => { const job = videoJobs.find((item) => item.id === jobId); if (job) adoptSavedSettings(job); selectVideoPreview(jobId); }}
            onClose={() => {
              previewSuppressedRef.current = true;
              setVideoPreviewJobId(null);
            }}
          />
          <div className="video-result-strip" aria-label="当前分镜的视频">
            <VideoGenerationResults
              active={active}
              videoJobs={videoJobs.filter((job) => job.shotId === selectedShot)}
              onPreview={(jobId) => { const job = videoJobs.find((item) => item.id === jobId); if (job) adoptSavedSettings(job); selectVideoPreview(jobId); }}
              onSelect={(job) => { adoptSavedSettings(job); selectVideoPreview(job.id); }}
              onRetry={handleRetry}
              onResumePoll={handleResumePoll}
              onCancel={handleCancelVideoJob}
              onReject={handleRejectVideoJob}
              onUnreject={handleUnrejectVideoJob}
              activePreviewJobId={videoPreviewJobId}
            />
          </div>
        </div>
        <aside className="panel-col settings-col" aria-label="视频生成参数">
          {/* Motion form — scrollable independently */}
          {freeHeadFrameSlotSelected && (
            <div className="panel-scroll-area">
              <div className="video-motion-list">
                <div className="video-motion-card">
                  <span className="video-motion-label">描述 1</span>

                  <div className="video-frame-pair" data-testid="video-frame-pair">
                    <label
                      className={`video-frame-tile video-frame-empty ${headFrameBusy ? 'is-busy' : ''} ${tailFrameDragRowKey === FREE_HEAD_FRAME_DRAG_KEY ? 'is-dragging' : ''}`}
                      aria-live="polite"
                      onDragEnter={(event) => handleTailFrameDragEnter(event, FREE_HEAD_FRAME_DRAG_KEY, !headFrameBusy && !creating)}
                      onDragOver={(event) => handleTailFrameDragOver(event, !headFrameBusy && !creating)}
                      onDragLeave={(event) => handleTailFrameDragLeave(event, FREE_HEAD_FRAME_DRAG_KEY)}
                      onDrop={handleFreeHeadFrameDrop}
                    >
                      <span className="video-frame-empty-icon">
                        <Icon name="image" size={25} />
                        <span><Icon name="plus" size={10} /></span>
                      </span>
                      <strong>{headFrameBusy ? '上传中…' : '添加首帧图'}</strong>
                      <small>点击或拖入</small>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className="sr-only"
                        disabled={headFrameBusy || creating}
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0];
                          event.currentTarget.value = '';
                          if (file) void handleAppendFreeShot(file);
                        }}
                      />
                      {tailFrameDragRowKey === FREE_HEAD_FRAME_DRAG_KEY && (
                        <span className="video-frame-drop-overlay" role="status">
                          <Icon name="upload" size={19} />
                          <strong>松开添加首帧</strong>
                        </span>
                      )}
                    </label>

                    <div className="video-frame-bridge" aria-hidden="true">
                      <Icon name="chevron-right" size={18} />
                    </div>

                    <div className="video-frame-tile video-frame-empty is-disabled">
                      <span className="video-frame-empty-icon"><Icon name="image" size={25} /></span>
                      <strong>先添加首帧</strong>
                      <small>添加后可选</small>
                    </div>
                  </div>

                  {/* 这三块继续占据原位置；没有真实 shot 前禁用，不提交草稿。 */}
                  <select className="input-field video-control" disabled>
                    <option>选择视频供应商</option>
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <select className="input-field video-control" disabled>
                      <option>模板（可选）</option>
                    </select>
                    <input className="input-field video-control text-center" value={5} disabled readOnly />
                  </div>
                  <textarea
                    className="input-field video-prompt-field"
                    placeholder="运镜描述（提示词）"
                    disabled
                  />
                </div>
              </div>

              <div className="video-generation-actions">
                <button className="btn-secondary btn-sm w-full video-add-action" disabled>
                  <Icon name="plus" size={12} /> 添加描述
                </button>
                <button className="btn-primary btn-sm w-full video-create-action" disabled>
                  生成 0 条视频
                </button>
              </div>
            </div>
          )}
          {selectedShot && (
            <div className="panel-scroll-area">
              <div className="video-motion-list">
                {motionRows.map((row, idx) => {
                  const tailCapability = getRowTailCapability(row);
                  const referenceCapability = getRowReferenceCapability(row);
                  const generationMode = getRowGenerationMode(row);
                  const multiShotCapability = getRowMultiShotCapability(row);
                  const tailIssue = getVideoMotionRowIssue(row, tailCapability, referenceCapability);
                  const rowProviderId = getRowProviderId(row);
                  const providerUnavailable = Boolean(rowProviderId) && !visibleProviders.some((provider) => provider.id === rowProviderId);
                  const tailBusy = row.tailUploadState === 'uploading' || row.tailUploadState === 'deleting';
                  const tailDropEnabled = tailCapability?.supported === true && !tailBusy && !creating;
                  const tailDragging = tailFrameDragRowKey === row.key;
                  const tailDropHandlers = {
                    onDragEnter: (event: ReactDragEvent<HTMLElement>) => handleTailFrameDragEnter(event, row.key, tailDropEnabled),
                    onDragOver: (event: ReactDragEvent<HTMLElement>) => handleTailFrameDragOver(event, tailDropEnabled),
                    onDragLeave: (event: ReactDragEvent<HTMLElement>) => handleTailFrameDragLeave(event, row.key),
                    onDrop: (event: ReactDragEvent<HTMLElement>) => handleTailFrameDrop(event, selectedShot, row.key, tailDropEnabled),
                  };
                  return (
                  <div key={row.key} className="video-motion-card">
                    <span className="video-motion-label">描述 {idx + 1}</span>
                    <p className="generation-helper" data-testid="video-generation-mode" aria-live="polite">
                      {generationMode === 'reference-to-video' ? '全能参考 · 添加尾帧后自动切换为首尾帧生成' : row.tailImageId ? '首尾帧生成' : '首帧生成 · 可添加尾帧'}
                    </p>
                    <div className="video-frame-pair" data-testid="video-frame-pair">
                      <div className="video-frame-tile video-frame-source">
                        {selectedShotData?.imageUrl ? (
                          <HoverZoomImage
                            active={active}
                            useThumbnail
                            src={selectedShotData.imageUrl}
                            zoomSrc={toPreviewThumbnailUrl(selectedShotData.imageUrl, 480)}
                            alt={`分镜 ${selectedShotData.indexNum} ${generationMode === 'reference-to-video' ? '参考图' : '首帧'}`}
                            className="video-frame-image"
                            zoomMaxWidth={520}
                            zoomMaxHeight={390}
                          />
                        ) : (
                          <div className="video-frame-placeholder">
                            <Icon name="image" size={22} />
                            <span>首帧不可用</span>
                          </div>
                        )}
                        <span className="video-frame-chip">{generationMode === 'reference-to-video' ? '参考图' : '首帧'}</span>
                      </div>

                      <div className="video-frame-bridge" aria-hidden="true">
                        <Icon name="chevron-right" size={18} />
                      </div>

                      {row.tailImageId ? (
                        <div
                          className={`video-frame-tile video-frame-tail ${tailDragging ? 'is-dragging' : ''}`}
                          aria-live="polite"
                          {...tailDropHandlers}
                        >
                          {row.tailImageUrl ? (
                            <HoverZoomImage
                              active={active}
                              src={toPreviewThumbnailUrl(row.tailImageUrl, 480)}
                              alt="尾帧预览"
                              className="video-frame-image"
                              zoomMaxWidth={520}
                              zoomMaxHeight={390}
                            />
                          ) : (
                            <div className="video-frame-placeholder">
                              <Icon name="image" size={22} />
                              <span className="max-w-full truncate px-2">{row.tailImageName || '已添加尾帧'}</span>
                            </div>
                          )}
                          <span className="video-frame-chip">尾帧</span>
                          <div className="video-frame-actions">
                            {tailCapability?.supported && (
                              <label className="video-frame-action">
                                <Icon name="upload" size={12} />
                                更换
                                <input
                                  type="file"
                                  accept="image/png,image/jpeg,image/webp"
                                  className="sr-only"
                                  disabled={tailBusy || creating}
                                  onChange={(event) => {
                                    const file = event.currentTarget.files?.[0];
                                    event.currentTarget.value = '';
                                    if (file && selectedShot) void handleTailFrameUpload(selectedShot, row.key, file);
                                  }}
                                />
                              </label>
                            )}
                            <button
                              type="button"
                              onClick={() => selectedShot && void handleTailFrameRemove(selectedShot, row.key)}
                              disabled={tailBusy || creating}
                              className="video-frame-action video-frame-remove"
                              title="移除尾帧"
                              aria-label="移除尾帧"
                            >
                              <Icon name="close" size={12} />
                            </button>
                          </div>
                          {tailBusy && (
                            <div className="video-frame-busy">
                              {row.tailUploadState === 'deleting' ? '移除中…' : '更换中…'}
                            </div>
                          )}
                          {tailDragging && (
                            <div className="video-frame-drop-overlay" role="status">
                              <Icon name="upload" size={19} />
                              <strong>松开替换尾帧</strong>
                            </div>
                          )}
                        </div>
                      ) : tailCapability?.supported ? (
                        <label
                          className={`video-frame-tile video-frame-empty ${tailBusy ? 'is-busy' : ''} ${tailDragging ? 'is-dragging' : ''}`}
                          aria-live="polite"
                          {...tailDropHandlers}
                        >
                          <span className="video-frame-empty-icon">
                            <Icon name="image" size={25} />
                            <span><Icon name="plus" size={10} /></span>
                          </span>
                          <strong>{row.tailUploadState === 'uploading' ? '上传中…' : '添加尾帧图'}</strong>
                          <small>可选 · 点击或拖入</small>
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            className="sr-only"
                            disabled={tailBusy || creating}
                            onChange={(event) => {
                              const file = event.currentTarget.files?.[0];
                              event.currentTarget.value = '';
                              if (file && selectedShot) void handleTailFrameUpload(selectedShot, row.key, file);
                            }}
                          />
                          {tailDragging && (
                            <span className="video-frame-drop-overlay" role="status">
                              <Icon name="upload" size={19} />
                              <strong>松开添加尾帧</strong>
                            </span>
                          )}
                        </label>
                      ) : (
                        <div className="video-frame-tile video-frame-empty is-disabled" {...tailDropHandlers}>
                          <span className="video-frame-empty-icon"><Icon name="image" size={25} /></span>
                          <strong>暂不支持尾帧</strong>
                          <small>切换支持的模型后可添加</small>
                        </div>
                      )}
                    </div>

                    {tailIssue && (generationMode !== 'image-to-video' || row.tailImageId || row.tailUploadState === 'failed') && (
                      <p className="video-tail-frame-warning" role="status">
                        <Icon name="alert" size={12} className="mt-0.5 shrink-0" />
                        {tailIssue}
                      </p>
                    )}

                    <select
                      value={providerUnavailable ? '' : rowProviderId}
                      onChange={(e) => updateRowProvider(row.key, e.target.value)}
                      className="input-field video-control"
                      disabled={creating || configuredProviders.length === 0}
                    >
                      {providerUnavailable
                        ? <option value="" disabled>所选供应商已不可用，请重新选择</option>
                        : configuredProviders.length === 0 && <option value="">{noProviderLabel}</option>}
                      {visibleProviders.map((p) => (
                        <option key={p.id} value={p.id} disabled={p.configured === false}>
                          {p.name}{p.configured === false ? '（未配置）' : ''}
                        </option>
                      ))}
                    </select>
                    {!hideTechnicalDetails && visibleProviders.some((p) => p.configured === false) && (
                      <p className="text-[11px] leading-4 text-ink-tertiary">
                        未配置的视频供应商需要先补齐环境变量。
                      </p>
                    )}

                    <div className={`grid gap-2 ${multiShotCapability?.supported === true ? 'grid-cols-[1fr_72px_auto]' : 'grid-cols-2'}`}>
                      <select
                        value={row.templateId}
                        onChange={(e) => updateRowTemplate(row.key, e.target.value)}
                        className="input-field video-control"
                        disabled={creating}
                      >
                        <option value="">自定义</option>
                        {templates.map((t) => (<option key={t.id} value={t.id}>{t.openingCode ? `${t.openingCode} · ` : ''}{t.name}</option>))}
                      </select>
                      <select
                        value={getRowDuration(row)}
                        onChange={(e) => updateRowDuration(row.key, Number(e.target.value))}
                        className="input-field video-control text-center"
                        title="秒数"
                        disabled={creating}
                      >
                        {getRowDurationOptions(row).map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
                      </select>
                      {multiShotCapability?.supported === true && (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={row.multiShot}
                          aria-label="智能分镜"
                          title="智能分镜：可灵自动拆分多镜头"
                          onClick={() => updateRowMultiShot(row.key, !row.multiShot)}
                          disabled={creating}
                          className={`video-multishot-toggle${row.multiShot ? ' is-on' : ''}`}
                        >
                          <span className="video-multishot-toggle-label">智能分镜</span>
                          <span className="video-multishot-toggle-track" aria-hidden="true">
                            <span className="video-multishot-toggle-thumb" />
                          </span>
                        </button>
                      )}
                    </div>

                    <textarea
                      value={row.prompt}
                      onChange={(e) => updateRowPrompt(row.key, e.target.value)}
                      rows={3}
                      className="input-field video-prompt-field"
                      placeholder="运镜描述（提示词）"
                      disabled={creating}
                    />

                    <button
                      onClick={() => removeMotionRow(row.key)}
                      disabled={creating || motionRows.length <= 1}
                      className="video-motion-delete"
                      title="删除该描述"
                    ><Icon name="trash" size={12} /></button>
                  </div>
                  );
                })}
              </div>

              <div className="video-generation-actions">
                <button onClick={addMotionRow} disabled={creating} className="btn-secondary btn-sm w-full video-add-action">
                  <Icon name="plus" size={12} /> 添加描述
                </button>
                <button
                  onClick={() => handleCreateVideos(selectedShot)}
                  disabled={creating
                    || configuredProviders.length === 0
                    || motionRows.every((r) => !r.prompt.trim())
                    || motionRows.some((r) => Boolean(getVideoMotionRowIssue(
                      r,
                      getRowTailCapability(r),
                      getRowReferenceCapability(r),
                    )))}
                  className="btn-primary btn-sm w-full video-create-action"
                >
                  {creating
                    ? '创建中...'
                    : `生成 ${motionRows.filter((r) => r.prompt.trim()).length} 条视频`}
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>

      {pendingDeletion && (
        <Dialog
          open={active}
          title={pendingDeletion.kind === 'set' ? `删除自由素材工位「${pendingDeletion.name}」？` : '删掉这张图？'}
          description={pendingDeletion.kind === 'shot' ? '它下面还没生成过视频，删了不影响其他图。' : undefined}
          onClose={() => setPendingDeletion(null)}
          footer={(
            <>
              <button type="button" className="btn-secondary" onClick={() => setPendingDeletion(null)}>取消</button>
              <button type="button" className="btn-danger" onClick={confirmFreeAssetDeletion}>删除</button>
            </>
          )}
        >
          {pendingDeletion.kind === 'set' && (
            <ul className="list-disc space-y-1 pl-5 text-body">
              <li>视频文件保留在本地磁盘上，不会被删除</li>
              <li>已经登记到批量生产素材库的视频会继续保留</li>
              <li>尚未登记的视频将无法再登记，也不再出现在第 5 步智能混剪里</li>
              <li>这个操作不可撤销</li>
            </ul>
          )}
        </Dialog>
      )}

      {/* Portal 避免祖先布局影响固定定位，保证窄窗口也能点到「全部生成」。 */}
      {active && bulkDrawerOpen && typeof document !== 'undefined' && createPortal((
        <div className="video-bulk-drawer" role="dialog" aria-modal="true" aria-label={`批量配置并生成 ${safeShots.length} 个分镜`}>
          <div className="video-bulk-drawer-panel" data-draft-revision={draftRevision}>
            <div className="video-bulk-drawer-header">
              <div>
                <p className="video-bulk-eyebrow">第四步 · 视频生成</p>
                <h2>批量配置并生成 {safeShots.length} 个分镜</h2>
                <p>逐条扫一遍提示词、模板和时长；首尾帧请回到单个分镜编辑，全能参考直接使用对应分镜图。</p>
              </div>
              <button
                type="button"
                className="video-bulk-close"
                onClick={() => setBulkDrawerOpen(false)}
                disabled={creating}
                aria-label="关闭批量配置"
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="video-bulk-global-controls">
              <div className="video-bulk-global-control">
                <label htmlFor="bulk-provider">统一供应商</label>
                <div className="video-bulk-global-control-row">
                  <select
                    id="bulk-provider"
                    data-testid="bulk-provider"
                    className="input-field video-control"
                    value={bulkProviderUnavailable ? '' : selectedBulkProviderId}
                    onChange={(event) => applyBulkProvider(event.target.value)}
                    disabled={creating || configuredProviders.length === 0}
                  >
                    {selectedBulkProviderId === '__mixed__' && <option value="__mixed__" disabled>多个供应商（选择后统一应用）</option>}
                    {bulkProviderUnavailable
                      ? <option value="" disabled>所选供应商已不可用，请重新选择</option>
                      : visibleProviders.length === 0 && <option value="">{noProviderLabel}</option>}
                    {visibleProviders.map((provider) => (
                      <option key={provider.id} value={provider.id} disabled={provider.configured === false}>
                        {provider.name}{provider.configured === false ? '（未配置）' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="mt-1.5 text-[11px] leading-4 text-ink-tertiary">
                  换供应商后，统一秒数自动收成新模型也支持的值；逐条秒数仍可单独改。
                </p>
              </div>
              <div className="video-bulk-global-control">
                <label htmlFor="bulk-duration">统一秒数</label>
                <div className="video-bulk-global-control-row">
                  <select
                    id="bulk-duration"
                    data-testid="bulk-duration"
                    className="input-field video-control text-center"
                    value={getBulkDurationOptions().includes(normalizeVideoDraftDuration(Number(bulkDuration), getBulkDurationOptions()))
                      ? normalizeVideoDraftDuration(Number(bulkDuration), getBulkDurationOptions())
                      : ''}
                    onChange={(event) => applyBulkDuration(event.target.value)}
                    disabled={creating || getBulkDurationOptions().length === 0}
                  >
                    {/* 交集为空时不能静默给一个空下拉：先给一条说明项。 */}
                    {getBulkDurationOptions().length === 0 && (
                      <option value="">没有共同支持的秒数</option>
                    )}
                    {getBulkDurationOptions().map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
                  </select>
                  <span className="video-bulk-unit">秒</span>
                </div>
                <p className="mt-1.5 text-[11px] leading-4 text-ink-tertiary" data-testid="bulk-duration-hint">
                  {getBulkDurationOptions().length > 0
                    ? `只列出这些模型都支持的秒数：${describeDurationIntersection(getBulkDurationOptions())}`
                    : `所选模型没有共同支持的秒数（${getBulkDurationModels().join('、') || '未选模型'}）；请统一供应商，或逐条改秒数。`}
                </p>
              </div>
            </div>

            <div className="video-bulk-list">
              {safeShots.map((shot) => {
                const rows = getShotRows(shot.id);
                // 尾帧是行级数据；标题行只取第一条带尾帧的运镜做预览，与首帧并排
                const tailPreviewRow = rows.find((row) => (
                  getRowGenerationMode(row) === 'image-to-video' && row.tailImageId
                ));
                const shotHasExistingJobs = videoJobs.some((job) => (
                  job.shotId === shot.id && !DISCARDABLE_JOB_STATUSES.has(job.status)
                ));
                return (
                  <section key={shot.id} className="video-bulk-shot">
                    <div className="video-bulk-shot-heading">
                      <div className="video-bulk-frames">
                        <div className="video-bulk-shot-image">
                          {shot.imageUrl ? (
                            <HoverZoomImage
                              useThumbnail
                              src={shot.imageUrl}
                              zoomSrc={toPreviewThumbnailUrl(shot.imageUrl, 480)}
                              alt={`分镜 ${shot.indexNum} 缩略图`}
                              className="video-bulk-shot-thumb"
                              zoomMaxWidth={520}
                              zoomMaxHeight={390}
                            />
                          ) : <Icon name="image" size={16} />}
                          <span className="video-bulk-frame-chip">首帧</span>
                        </div>
                        {tailPreviewRow && (
                          <div className="video-bulk-shot-image">
                            {tailPreviewRow.tailImageUrl ? (
                              <HoverZoomImage
                                src={toPreviewThumbnailUrl(tailPreviewRow.tailImageUrl, 480)}
                                alt={`分镜 ${shot.indexNum} 尾帧`}
                                className="video-bulk-shot-thumb"
                                zoomMaxWidth={520}
                                zoomMaxHeight={390}
                              />
                            ) : <Icon name="image" size={16} />}
                            <span className="video-bulk-frame-chip">尾帧</span>
                          </div>
                        )}
                      </div>
                      <strong>{isFreeSet ? `图 ${shot.indexNum}` : `分镜 ${shot.indexNum}`}</strong>
                      {shotHasExistingJobs && <span className="video-bulk-badge is-existing">已有视频</span>}
                      <span className="video-bulk-shot-meta">{rows.length} 条运镜</span>
                    </div>

                    <div className="video-bulk-shot-rows">
                      {rows.map((row, rowIndex) => {
                        const rowIssue = getVideoMotionRowIssue(
                          row,
                          getRowTailCapability(row),
                          getRowReferenceCapability(row),
                        );
                        const draftFields = serializeVideoGenerationFields(row);
                        const isAutoTransition = draftFields.generationMode === 'image-to-video'
                          && Boolean(draftFields.tailImageId)
                          && row.prompt.trim() === TAIL_TRANSITION_DEFAULT_PROMPT;
                        const manualLocked = !isAutoTransition
                          && Boolean(row.prompt.trim()) && !isPromptReplaceable(row, templates);
                        return (
                          <div key={row.key} className="video-bulk-row">
                            <span className="video-bulk-row-number">运镜 {rowIndex + 1}</span>
                            <select
                              className="input-field video-control video-bulk-template"
                              value={row.templateId}
                              onChange={(event) => updateBulkRowTemplate(shot.id, row.key, event.target.value)}
                              disabled={creating}
                            >
                              <option value="">自定义</option>
                              {templates.map((template) => (
                                <option key={template.id} value={template.id}>{template.openingCode ? `${template.openingCode} · ` : ''}{template.name}</option>
                              ))}
                            </select>
                            <textarea
                              className="input-field video-bulk-prompt-input"
                              value={row.prompt}
                              onChange={(event) => updateBulkRowPrompt(shot.id, row.key, event.target.value)}
                              placeholder="运镜描述（提示词）"
                              rows={2}
                              disabled={creating}
                            />
                            <select
                              className="input-field video-control video-bulk-duration"
                              value={getRowDuration(row)}
                              onChange={(event) => updateBulkRowDuration(shot.id, row.key, Number(event.target.value))}
                              title="秒数"
                              disabled={creating}
                            >
                              {getRowDurationOptions(row).map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
                            </select>
                            <div className="video-bulk-row-status" aria-label="运镜状态">
                              {draftFields.generationMode === 'reference-to-video' ? (
                                <span className="video-bulk-badge is-reference">
                                  全能参考 · 当前分镜图
                                </span>
                              ) : (
                                <span className="video-bulk-badge is-tail">首尾帧</span>
                              )}
                              {draftFields.tailImageId && (
                                <span className="video-bulk-badge is-tail">带尾帧</span>
                              )}
                              {isAutoTransition && <span className="video-bulk-badge is-tail">转场提示词</span>}
                              {!row.prompt.trim() && <span className="video-bulk-badge is-empty">未填写</span>}
                              {manualLocked && <span className="video-bulk-badge is-locked">手写已锁定</span>}
                              {rowIssue && (
                                <span className="video-bulk-badge is-problem video-bulk-row-issue" title={rowIssue}>{rowIssue}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>

            <div className="video-bulk-drawer-footer">
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={handleBulkFillPrompts}
                disabled={creating}
              >
                一键填充提示词
              </button>
              <button
                type="button"
                className="btn-primary btn-sm video-create-action"
                onClick={() => void handleGenerateAll()}
                disabled={creating || configuredProviders.length === 0 || safeShots.length === 0}
              >
                {creating ? '批量生成中…' : '全部生成'}
              </button>
            </div>
          </div>
        </div>
      ), document.body)}

      {bulkStatus && (
        <div className="video-bulk-status-bar" role="status" aria-live="polite">
          <span>{bulkProgress ? `批量提交中：已提交 ${bulkProgress.submitted}/${bulkProgress.total}` : bulkStatus}</span>
        </div>
      )}

      {effectiveShots && safeShots.length === 0 && !isFreeSet && (
        <p className="text-xs text-ink-tertiary mt-3">分镜组中没有分镜。</p>
      )}
    </div>
  );
}
