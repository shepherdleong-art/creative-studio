'use client';

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '@/components/ui/Icon';
import { useTeamViewCache } from '@/components/team/TeamViewContext';
import { createRefreshCoordinator, type WorkspaceRefreshRequest } from './workspace-refresh';
import { Tag, Segmented } from '@/components/ui/Appearance';
import { requestPackagingExport } from '@/components/packaging/request-packaging-export';
import MixcutShell, { type MixcutStepDef } from '@/components/mixcut/MixcutShell';
import sidebarStyles from './batch-sidebar.module.css';
import stepStyles from './batch-steps.module.css';
import type { BatchPreparationResult } from '@/lib/batch-production/prepare';
import type { FilenameAnalysisProgress, FilenameAnalysisResult } from '@/lib/batch-production/filename-analysis';
import { readFilenameAnalysisStream } from '@/lib/batch-production/filename-analysis-stream';
import type { BatchSnapshotDetail, BatchSnapshotResult } from '@/lib/batch-production/batch-flow';
import type { BatchProductionStatus } from '@/lib/batch-production/versions';
import type { BatchLutRow } from '@/lib/batch-production/lut-catalog';
import type { BatchTaskStatus, BatchTasksView } from '@/lib/batch-production/tasks';
import type { BatchWorkspaceView } from '@/lib/batch-production/batch-workspace';
import { batchAllocationProgress, batchExportElapsedSec, batchSemanticProgress, splitBatchRenderTasks } from '@/lib/batch-production/progress-summary';
import type { DesktopBridge } from '@/desktop/bridge-types';
import { useControlledUploads } from '@/components/team/ControlledUploads';
import type { RemoteUploadTarget } from '@/desktop/bridge-types';
import {
  type AssetPrepareTaskView,
  type PrepareAssetCardView,
} from './BatchInputSelectionCards';
import BatchProductionSidebar, { type BatchSidebarItem } from './BatchProductionSidebar';
import BatchProductionProgressCard, { type BatchProgressView } from './BatchProductionProgressCard';
import BatchStepMaterials, { type AssetSelectionState, type VisionProviderView } from './BatchStepMaterials';
import BatchStepScripts, {
  BATCH_PROGRESS_ANCHOR_ID,
  type BatchBgmParamsDraft,
  type BatchBgmTrackView,
  type BatchCoverTitleDraft,
  type BatchMusicSelectionDraft,
  type BatchSubtitleStyleDraft,
  type BatchTtsProviderView,
  type OutputPresetLabel,
} from './BatchStepScripts';
import { defaultTextStyle, normalizeTextStyle } from '@/lib/media-core/cover-domain';
import BatchStepReview, { type CardFilter } from './BatchStepReview';
import { BatchReviewMemory } from './review/review-memory';
import BatchStepExport from './BatchStepExport';
import { LutVideoPlayer } from './LutVideoPlayer';
import { ProxyPlaybackToggle } from './ProxyPlaybackToggle';
import { useProxyPlaybackPreference } from './proxy-playback-preference';
import { loadPreparationProgressively } from './preparation-load';

interface ReadinessResponse {
  available: boolean;
  message: string;
  code?: string;
}

interface BatchListResponse {
  projectId: string;
  batches: BatchSidebarItem[];
}

interface BatchCreateResponse {
  id: string;
  projectId: string;
  name: string;
}

interface BatchSnapshotResponse extends BatchSnapshotResult {
  batchId: string;
}

interface PreviewInfo {
  kind: 'proxy' | 'original' | 'unavailable';
  originalOnline: boolean;
  warning?: string;
}

interface AnalyzeAssetsResponse {
  items?: Array<{ assetId: string; taskId: string | null; status: string; ready: boolean }>;
}

interface PreviewAsset {
  id: string;
  title: string;
  url: string;
  /** 代理解析路由地址(代理开关打开时用;切换/生成完成后重建) */
  watchUrl: string;
  /** 原片直连地址(代理开关关闭/解析失败回退时用) */
  originalUrl: string;
  /** 预览来源信息(低清预览片/原片/不可用),打开时异步读取 */
  info?: PreviewInfo | null;
}

interface TtsProviderView {
  id: string;
  name: string;
  model: string;
  configured: boolean;
  voices: Array<{ id: string; label: string }>;
}

interface BatchPreparationPanelProps {
  projectId: string;
  active?: boolean;
}

interface Feedback {
  kind: 'success' | 'error';
  message: string;
}

type OutputPreset = '3:4' | '9:16' | '16:9';

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body.message === 'string' ? body.message : `HTTP ${response.status}`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return body as T;
}

function accessDenied(error: unknown): boolean {
  return error instanceof Error && 'status' in error && [401, 403, 404].includes(Number(error.status));
}

const BATCH_STATUS_LABELS: Record<BatchProductionStatus, string> = {
  draft: '待确认',
  running: '生产中',
  partially_completed: '部分完成',
  completed: '已完成',
  failed: '失败',
};

/** 后端原始错误 → 用户可读文案。匹配用 includes，避免依赖完整字符串。 */
const EXPORT_SKIP_REASONS: Array<{ match: string; text: string }> = [
  { match: '重新渲染', text: '等待重新渲染完成' },
  { match: 'productionReady', text: '还没有配音' },
  { match: 'narration', text: '还没有配音' },
  { match: '口播尚未就绪', text: '口播尚未就绪，请先到检查页确认配音' },
  { match: '尚未审核通过', text: '尚未审核通过，请先到检查页点「通过」' },
  { match: '原片来源', text: '找不到原始素材文件' },
  { match: '内容指纹', text: '原始素材已被修改' },
  { match: 'LUT', text: '调色滤镜已丢失或被修改' },
  { match: '已存在', text: '成品文件已存在，不覆盖' },
  { match: '整片渲染失败', text: '整片渲染失败，请点「重试导出」或回检查页修改' },
  { match: '渲染期间成片内容已变化', text: '渲染期间内容被修改，请重新导出' },
  { match: '成片已被调整过', text: '成片已被调整，请重新导出' },
  { match: '封面已更换', text: '封面已更换，请重新导出' },
];

function humanizeSkipReason(reason: string | undefined): string {
  if (!reason) return '未知原因';
  const hit = EXPORT_SKIP_REASONS.find(({ match }) => reason.includes(match));
  return hit ? hit.text : '导出前检查未通过';
}

const OUTPUT_PRESET_LABELS: Record<OutputPreset, string> = {
  '3:4': '3:4 · 1080×1440',
  '9:16': '9:16 · 1080×1920',
  '16:9': '16:9 · 1920×1080',
};

function visionProviderStorageKey(projectId: string): string {
  return `batch-vision-provider:${projectId}`;
}

// 页面可见性走外部存储订阅:挂载时就读真实值并随即订阅,后台标签页首次进入
// 也不会遗漏;避免在 effect 里同步 setState 触发级联渲染。
function subscribePageVisibility(onStoreChange: () => void): () => void {
  document.addEventListener('visibilitychange', onStoreChange);
  return () => document.removeEventListener('visibilitychange', onStoreChange);
}

function pageVisibilitySnapshot(): boolean {
  return !document.hidden;
}

function serverPageVisibilitySnapshot(): boolean {
  return true;
}

export default function BatchPreparationPanel({ projectId, active = true }: BatchPreparationPanelProps) {
  const cache = useTeamViewCache();
  if (cache && (!cache.isBound() || cache.isRemoved(projectId))) return null;
  // A session generation owns all preparation and review projections and all
  // in-flight reads. Remounting revokes the old account synchronously.
  return <BatchPreparationSession key={`${projectId}:${cache?.generation() ?? 0}`} projectId={projectId} active={active} />;
}

function BatchPreparationSession({ projectId, active = true }: BatchPreparationPanelProps) {
  const [preparation, setPreparation] = useState<BatchPreparationResult | null>(null);
  const [batches, setBatches] = useState<BatchSidebarItem[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState('');
  /** 协调器在响应回来时需要同步读到最新活动批次；render 中更新，避免 effect 滞后。 */
  const selectedBatchIdRef = useRef('');
  const selectedBatchEpochRef = useRef(0);
  const activityRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    activityRef.current = controller;
    return () => {
      activityRef.current = null;
      selectedBatchEpochRef.current += 1;
      controller.abort();
    };
  }, [active]);
  const previousSelectedBatchIdRef = useRef(selectedBatchId);
  if (previousSelectedBatchIdRef.current !== selectedBatchId) {
    previousSelectedBatchIdRef.current = selectedBatchId;
    // 每次切批次递增；A→B→A 时切换前发起的旧响应也必须失效。
    selectedBatchEpochRef.current += 1;
  }
  selectedBatchIdRef.current = selectedBatchId;
  const [newBatchName, setNewBatchName] = useState('');
  const [selectedScripts, setSelectedScripts] = useState<Record<string, number>>({});
  const [selectedAssets, setSelectedAssets] = useState<Record<string, AssetSelectionState>>({});
  const [outputPlans, setOutputPlans] = useState<Array<{ id: string; seq: number }>>([]);
  const [batchStatus, setBatchStatus] = useState<BatchProductionStatus>('draft');
  const [batchInputState, setBatchInputState] = useState<'draft' | 'frozen' | null>(null);
  const [frozenScriptSnapshots, setFrozenScriptSnapshots] = useState<BatchSnapshotDetail['scriptSnapshots']>([]);
  const [loading, setLoading] = useState(true);
  const [loadWarnings, setLoadWarnings] = useState<string[]>([]);
  const [batchesLoading, setBatchesLoading] = useState(true);
  const [modelPending, setModelPending] = useState({ script: true, tts: true });
  const modelsLoading = modelPending.script || modelPending.tts;
  const [busy, setBusy] = useState<'create' | 'snapshot' | 'start' | null>(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  /** 选中项因编辑失效被 workspace 刷新移除(B4):按最新 card 状态列出失效原因,常驻可见。 */
  const [selectionDropped, setSelectionDropped] = useState<Array<{ planId: string; seq: number | null; title: string; reason: string }>>([]);
  /** 最近一次正式导出的结构化结果(B4):成功数、服务端跳过项、前端移除项分栏展示。 */
  const [exportResult, setExportResult] = useState<{
    published: number;
    skipped: Array<{ planId: string; seq: number | null; title: string; reason: string }>;
    removed: Array<{ planId: string; seq: number | null; title: string; reason: string }>;
  } | null>(null);
  /** 当前 UI 选择是否与已确认的批次版本一致；修改脚本/素材/分析版本/LUT 后必须重新确认 */
  const [inputConfirmed, setInputConfirmed] = useState(false);

  const [luts, setLuts] = useState<BatchLutRow[]>([]);
  const [lutImporting, setLutImporting] = useState(false);
  const [managedImporting, setManagedImporting] = useState(false);
  const [proxyTasks, setProxyTasks] = useState<BatchTasksView['tasks']>([]);
  const [assetPrepareTasks, setAssetPrepareTasks] = useState<AssetPrepareTaskView[]>([]);
  const [analysisBusy, setAnalysisBusy] = useState<string | null>(null);
  const [filenameProgress, setFilenameProgress] = useState<FilenameAnalysisProgress | null>(null);
  const filenameControllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    filenameControllerRef.current?.abort();
    filenameControllerRef.current = null;
  }, [projectId]);
  const [previewAsset, setPreviewAsset] = useState<PreviewAsset | null>(null);
  const [visionProviders, setVisionProviders] = useState<VisionProviderView[]>([]);
  const [visionProviderId, setVisionProviderId] = useState('');
  const [ttsProviders, setTtsProviders] = useState<BatchTtsProviderView[]>([]);
  const [ttsConfigured, setTtsConfigured] = useState(false);
  const [bgmParams, setBgmParams] = useState<BatchBgmParamsDraft>({ gainDb: -18, fadeInSec: 1, fadeOutSec: 1.5 });
  const [bgmLibrary, setBgmLibrary] = useState<BatchBgmTrackView[]>([]);
  const [bgmRescanning, setBgmRescanning] = useState(false);
  const [bgmSelection, setBgmSelection] = useState<BatchMusicSelectionDraft>({ mode: 'auto', trackIds: [] });
  // 封面标题设置草稿:mode none 时为完整稳定形状(其余字段 null),避免 canonical 比对抖动。
  const [coverTitle, setCoverTitle] = useState<BatchCoverTitleDraft>({
    mode: 'none',
    presetId: null,
    styles: null,
    stylesByScript: {},
    framing: null,
  });
  const [subtitleStyle, setSubtitleStyle] = useState<BatchSubtitleStyleDraft>({
    style: defaultTextStyle('subtitle', 1080),
    stylesByScript: {},
  });
  const [batchTasks, setBatchTasks] = useState<BatchTasksView['tasks']>([]);
  const previewCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const analysisReloadedTaskIdsRef = useRef<Set<string>>(new Set());
  // 开跑被语义匹配/口播门禁延迟时置位,相关任务全部终态后自动续跑;
  // startBatchRef 避免把非 useCallback 的 startBatch 塞进 effect 依赖。
  const autoStartAfterGatesRef = useRef(false);
  const startBatchRef = useRef<() => Promise<void>>(async () => undefined);
  // 点开跑后把进度卡滚进视野。进度卡在脚本步内容栈末尾(「开始」按钮之下),
  // 不置顶是有意的——置顶会落在按钮的视线之外(实测用户点完看不到它)。
  const scrollToProgressRef = useRef(false);
  const [proxyBusyAssetId, setProxyBusyAssetId] = useState<string | null>(null);
  const [proxyBatchBusy, setProxyBatchBusy] = useState(false);
  const [cacheUsage, setCacheUsage] = useState<{ count: number; totalBytes: number } | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState<'selected' | 'project' | null>(null);
  const [previewInfos, setPreviewInfos] = useState<Record<string, PreviewInfo>>({});
  /** 素材级代理任务的轮询状态(key=assetId):素材卡按钮进度与播放器引导按钮的「生成中/失败」来源 */
  const [assetProxyStates, setAssetProxyStates] = useState<Record<string, { taskId: string; status: BatchTaskStatus; progressJson?: unknown }>>({});
  /** 代理请求 id → 素材 id(批次任务列表标签显示用;刷新后丢失回退默认文案) */
  const [proxyTaskAssetIds, setProxyTaskAssetIds] = useState<Record<string, string>>({});
  /** 面板卸载后停止素材级任务轮询 */
  const panelMountedRef = useRef(true);
  useEffect(() => {
    panelMountedRef.current = true;
    return () => { panelMountedRef.current = false; };
  }, []);
  /** 轮询循环是异步长跑,组件每次渲染都会重建闭包,读当前播放器状态要走 ref */
  /** 代理/原片切换后恢复播放位置与播放/暂停状态 */
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoStateRef = useRef<{ time: number; paused: boolean }>({ time: 0, paused: false });
  const { proxyPlayback } = useProxyPlaybackPreference();
  /** 轮询长跑闭包里读最新开关值 */
  const [outputPreset, setOutputPreset] = useState<OutputPreset>('3:4');
  const [workspace, setWorkspace] = useState<BatchWorkspaceView | null>(null);
  const reviewMemory = useMemo(() => new BatchReviewMemory(selectedBatchId), [selectedBatchId]);
  const rejectReview = useCallback(() => {
    selectedBatchEpochRef.current += 1;
    reviewMemory.clear();
    setWorkspace(null);
  }, [reviewMemory]);
  // 页面可见性:隐藏时暂停 3 秒轮询,恢复可见时立即刷新一次,避免后台标签页空转。
  const pageVisible = useSyncExternalStore(
    subscribePageVisibility,
    pageVisibilitySnapshot,
    serverPageVisibilitySnapshot,
  );
  const [cardFilter, setCardFilter] = useState<CardFilter>('all');
  const [selectedPlanIds, setSelectedPlanIds] = useState<string[]>([]);
  // loadWorkspace 需要读当前选择做"失效移除"计算,又不希望它进 useCallback 依赖。
  const selectedPlanIdsRef = useRef<string[]>([]);
  useEffect(() => { selectedPlanIdsRef.current = selectedPlanIds; }, [selectedPlanIds]);
  // 导出流程滞留同页的渲染条目:轮询到全部成功后自动再调一次导出接口完成发布。
  const pendingAutoExportRef = useRef<string[]>([]);
  const publishPlansRef = useRef<(planIds: string[]) => Promise<void>>(async () => undefined);
  const [phaseEBusy, setPhaseEBusy] = useState<'export' | 'control' | string | null>(null);
  const [activeStep, setActiveStep] = useState<0 | 1 | 2 | 3>(0);
  const [reviewFocusDismissed, setReviewFocusDismissed] = useState(false);
  const [focusStep, setFocusStep] = useState(activeStep);
  if (focusStep !== activeStep) {
    setFocusStep(activeStep);
    setReviewFocusDismissed(false);
  }
  const reviewFocused = activeStep === 2 && !reviewFocusDismissed;
  const [folderRelativePath, setFolderRelativePath] = useState<string | null>(null);
  const [revealBusy, setRevealBusy] = useState(false);
  // 「打开文件夹」的结果反馈渲染在第 4 步按钮旁,不再挤到面板顶部的公共错误条。
  const [revealFeedback, setRevealFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  // 「打开文件夹」只有桌面安装版能用(服务端同样门禁)。与单条模式取同一个
  // 能力端点,不可用时直接隐藏按钮,而不是摆一个点了必然失败的按钮。
  const [revealAvailable, setRevealAvailable] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    setLoadWarnings([]);
    setBatchesLoading(true);
    setModelPending({ script: true, tts: true });
    try {
      await loadPreparationProgressively<BatchPreparationResult, BatchListResponse, VisionProviderView | TtsProviderView>({
        signal,
        loadReadiness: async (requestSignal) => readJson<ReadinessResponse>(await fetch(
          '/api/batch-production/readiness',
          { cache: 'no-store', signal: requestSignal },
        )),
        loadPreparation: async (requestSignal) => readJson<BatchPreparationResult>(await fetch(
          `/api/batch-production/prepare?projectId=${encodeURIComponent(projectId)}`,
          { cache: 'no-store', signal: requestSignal },
        )),
        loadBatches: async (requestSignal) => readJson<BatchListResponse>(await fetch(
          // 归档显示由侧栏本地筛选，刷新时也必须保留可恢复的记录。
          `/api/batch-production/batches?projectId=${encodeURIComponent(projectId)}&includeArchived=1`,
          { cache: 'no-store', signal: requestSignal },
        )),
        loadScriptModels: async (requestSignal) => readJson<VisionProviderView[]>(await fetch(
          '/api/team/models?kind=script',
          { cache: 'no-store', signal: requestSignal },
        )),
        loadTtsModels: async (requestSignal) => readJson<TtsProviderView[]>(await fetch(
          '/api/team/models?kind=tts',
          { cache: 'no-store', signal: requestSignal },
        )),
        onReadinessError: (loadError) => {
          if (signal?.aborted) return;
          setPreparation(null);
          setBatches([]);
          setBatchesLoading(false);
          setModelPending({ script: false, tts: false });
          setError(loadError instanceof Error ? loadError.message : '无法读取批量准备区');
        },
        onPreparation: (result) => {
          if (!signal?.aborted) setPreparation(result);
        },
        onPreparationError: (loadError) => {
          if (signal?.aborted) return;
          setPreparation(null);
          setError(loadError instanceof Error ? loadError.message : '无法读取批量准备区');
        },
        onBatches: (batchResult) => {
          if (signal?.aborted) return;
          setBatches(batchResult.batches);
          setBatchesLoading(false);
          if (batchResult.batches.length === 0) {
            setOutputPlans([]);
            setBatchStatus('draft');
            setBatchInputState(null);
            setFrozenScriptSnapshots([]);
            setInputConfirmed(false);
            setAssetPrepareTasks([]);
          }
          setSelectedBatchId((current) => (
            batchResult.batches.some(({ id }) => id === current)
              ? current
              : batchResult.batches.find((batch) => !batch.archivedAt)?.id ?? ''
          ));
        },
        onBatchesError: () => {
          if (signal?.aborted) return;
          setBatchesLoading(false);
          setLoadWarnings((current) => [...current, '批次列表读取失败；素材与模型配置仍可继续使用，可稍后重新检查。']);
        },
        onScriptModels: (providerResult) => {
          if (signal?.aborted) return;
          const providers = providerResult as VisionProviderView[];
          setVisionProviders(providers);
          setModelPending((current) => ({ ...current, script: false }));
          // 分析模型选择持久化:沿用上次显式选择;仅当该供应商已不存在或不再可用时才回落默认
          setVisionProviderId((current) => {
            if (providers.some((provider) => provider.id === current && provider.configured && provider.supportsVision)) {
              return current;
            }
            let remembered = '';
            try {
              remembered = localStorage.getItem(visionProviderStorageKey(projectId)) ?? '';
            } catch { /* 隐私模式忽略 */ }
            if (providers.some((provider) => provider.id === remembered && provider.configured && provider.supportsVision)) {
              return remembered;
            }
            return providers.find((provider) => provider.configured && provider.supportsVision)?.id ?? '';
          });
        },
        onTtsModels: (ttsResult) => {
          if (signal?.aborted) return;
          const providers = ttsResult as TtsProviderView[];
          setTtsProviders(providers);
          setTtsConfigured(providers.some((provider) => provider.configured));
          setModelPending((current) => ({ ...current, tts: false }));
        },
        onModelsError: (kind) => {
          if (signal?.aborted) return;
          setModelPending((current) => ({ ...current, [kind]: false }));
          setLoadWarnings((current) => [...current, kind === 'script'
            ? '图片理解模型配置读取失败；素材仍可浏览，稍后可重新检查。'
            : '配音模型配置读取失败；已就绪的素材与批次仍可继续使用。']);
        },
      });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [projectId]);

  /**
   * 只刷新准备区(脚本/素材列表),不复用 load():load() 会 setBatches,
   * 连锁触发批次详情重载,把用户尚未确认的份数/素材/LUT 选择冲掉(见方案 §6.7)。
   * 失败只提示,不清空已有 preparation。
   */
  const reloadPreparation = useCallback(async () => {
    try {
      const result = await readJson<BatchPreparationResult>(await fetch(
        `/api/batch-production/prepare?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store' },
      ));
      setPreparation(result);
    } catch (reloadError) {
      setFeedback({
        kind: 'error',
        message: reloadError instanceof Error ? reloadError.message : '脚本列表刷新失败',
      });
    }
  }, [projectId]);

  const batchUploadTarget = useMemo<RemoteUploadTarget>(() => ({
    resourceType: 'project',
    resourceId: projectId,
    targetKind: 'batch_asset',
  }), [projectId]);
  const batchUploads = useControlledUploads({
    target: batchUploadTarget,
    enabled: active,
    onCompleted: () => { void reloadPreparation(); },
  });

  const loadBatchDetail = useCallback(async (batchId: string, signal?: AbortSignal) => {
    const batch = batches.find(({ id }) => id === batchId);
    setBatchStatus(batch?.status ?? 'draft');
    if (!batch?.currentVersionId) {
      setOutputPlans([]);
      setSelectedScripts({});
      setSelectedAssets({});
      setBatchInputState(null);
      setFrozenScriptSnapshots([]);
      setSubtitleStyle({ style: defaultTextStyle('subtitle', 1080), stylesByScript: {} });
      setInputConfirmed(false);
      return;
    }
    try {
      const detail = await readJson<BatchSnapshotDetail>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(batchId)}?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store', signal },
      ));
      if (signal?.aborted || selectedBatchIdRef.current !== batchId) return;
      setBatchStatus(detail.batch.status);
      setBatchInputState(detail.version.inputState);
      setOutputPlans(detail.outputPlans);
      setSelectedScripts(Object.fromEntries(detail.scriptSnapshots.map(({ sourceScriptId, copyCount }) => [sourceScriptId, copyCount])));
      setSelectedAssets(Object.fromEntries(detail.assetPool.map(({ assetId, analysisId, colorSnapshot }) => (
        [assetId, { analysisId, lutId: colorSnapshot.lutId }]
      ))));
      const defaults = detail.version.defaultsJson && typeof detail.version.defaultsJson === 'object' && !Array.isArray(detail.version.defaultsJson)
        ? detail.version.defaultsJson as Record<string, unknown>
        : {};
      const restoredWidth = defaults.outputPreset === '16:9' || defaults.outputPreset === '16x9' ? 1920 : 1080;
      const restoredBase = defaultTextStyle('subtitle', restoredWidth);
      const restoredByScript = defaults.subtitleStylesByScript && typeof defaults.subtitleStylesByScript === 'object' && !Array.isArray(defaults.subtitleStylesByScript)
        ? Object.fromEntries(Object.entries(defaults.subtitleStylesByScript as Record<string, unknown>).flatMap(([scriptId, value]) => (
          value && typeof value === 'object' && !Array.isArray(value)
            ? [[scriptId, normalizeTextStyle(value, restoredBase)] as const]
            : []
        )))
        : {};
      setSubtitleStyle({
        style: normalizeTextStyle(defaults.subtitleStyles, restoredBase),
        stylesByScript: restoredByScript,
      });
      setFrozenScriptSnapshots(detail.version.inputState === 'frozen' ? detail.scriptSnapshots : []);
      // 从已确认版本详情恢复的选择与快照一致，标记为已确认；
      // 用户随后任何修改都会通过 markInputChanged 取消该标记。
      setInputConfirmed(true);
    } catch (detailError) {
      if (signal?.aborted || selectedBatchIdRef.current !== batchId) return;
      if (accessDenied(detailError)) rejectReview();
      setOutputPlans([]);
      setInputConfirmed(false);
      setFeedback({
        kind: 'error',
        message: detailError instanceof Error ? detailError.message : '批次详情读取失败',
      });
    }
  }, [batches, projectId, rejectReview]);

  const loadLuts = useCallback(async () => {
    try {
      const result = await readJson<{ luts: BatchLutRow[] }>(await fetch(
        `/api/batch-production/luts?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store' },
      ));
      setLuts(result.luts);
    } catch {
      // LUT 列表读取失败不阻塞批量准备区其他功能，保留上一次的列表。
    }
  }, [projectId]);

  const loadCacheUsage = useCallback(async () => {
    try {
      const usage = await readJson<{ count: number; totalBytes: number }>(await fetch(
        `/api/batch-production/proxies/usage?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store' },
      ));
      setCacheUsage(usage);
    } catch {
      // 用量查询失败不阻塞清理操作本身，只是暂时不显示预计释放空间。
    }
  }, [projectId]);

  // 代理任务、素材分析任务与批次生产任务来自同一个 /tasks 端点,合并为一次拉取,
  // 派生三种视图,避免同一接口重复轮询。
  const loadTasksWorker = useCallback(async (request: WorkspaceRefreshRequest) => {
    const activity = activityRef.current?.signal;
    if (!activity || !request.isCurrent()) return;
    const { batchId } = request;
    if (!batchId) {
      if (request.isCurrent()) {
        setProxyTasks([]);
        setAssetPrepareTasks([]);
        setBatchTasks([]);
      }
      return;
    }
    try {
      const view = await readJson<BatchTasksView>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(batchId)}/tasks?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store', signal: AbortSignal.any([activity, AbortSignal.timeout(15_000)]) },
      ));
      // 切批次后到达的旧响应不得覆盖新批次的任务视图。
      if (!request.isCurrent()) return;
      setProxyTasks(view.tasks.filter((task) => task.workType === 'proxy_generate'));
      setAssetPrepareTasks(view.tasks
        .filter((task) => task.workType === 'asset_prepare')
        .map((task) => ({
          id: task.id,
          targetId: task.targetId,
          status: task.status,
          progressJson: task.progressJson,
          attemptCount: task.attemptCount,
          attempts: task.attempts,
        })));
      setBatchTasks(view.tasks);
    } catch (error) {
      if (request.isCurrent() && accessDenied(error)) rejectReview();
      // 任务状态轮询失败不阻塞其他操作，下一轮轮询会自动重试。
    }
  }, [projectId, rejectReview]);
  const loadTasksWorkerRef = useRef(loadTasksWorker);
  useEffect(() => { loadTasksWorkerRef.current = loadTasksWorker; }, [loadTasksWorker]);
  // 同类请求最多一个在途;轮询与编辑后的立即刷新共用同一个协调器。
  // 活动批次通过 ref 同步读取,切批次后、effect 提交前到达的旧响应也能被拒绝。
  const tasksRefresher = useMemo(
    () => createRefreshCoordinator(
      (request) => loadTasksWorkerRef.current(request),
      () => selectedBatchIdRef.current,
      () => selectedBatchEpochRef.current,
    ),
    [],
  );
  const loadTasks = useCallback(
    (batchId: string) => tasksRefresher.refresh(batchId),
    [tasksRefresher],
  );

  const loadWorkspaceWorker = useCallback(async (request: WorkspaceRefreshRequest) => {
    const activity = activityRef.current?.signal;
    if (!activity || !request.isCurrent()) return;
    const { batchId } = request;
    if (!batchId) {
      if (request.isCurrent()) setWorkspace(null);
      return;
    }
    try {
      const view = await readJson<BatchWorkspaceView>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(batchId)}/workspace?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store', signal: AbortSignal.any([activity, AbortSignal.timeout(15_000)]) },
      ));
      // 切批次后到达的旧响应不得覆盖当前批次的选择/卡片状态。
      if (!request.isCurrent()) return;
      setWorkspace(view);
      setBatchStatus(view.batch.status);
      if (view.cards.length > 0) {
        setOutputPlans(view.cards.map(({ planId, seq }) => ({ id: planId, seq })));
      }
      // 画面/封面/字幕/BGM 编辑会清审核;即使编辑前已经勾选,也不能把旧选择
      // 静默带进下一次「通过」或正式导出。
      // B4：被移除的既有选择必须按最新 card 状态列出失效原因,不能静默减少"已选"。
      const currentSelected = selectedPlanIdsRef.current;
      const kept = currentSelected.filter((id) => view.cards.some(({ planId, reviewable }) => (
        planId === id && reviewable
      )));
      setSelectedPlanIds(kept);
      const removed = currentSelected.filter((id) => !kept.includes(id));
      if (removed.length > 0) {
        setSelectionDropped((previous) => {
          const existing = new Set(previous.map(({ planId }) => planId));
          const fresh = removed.filter((id) => !existing.has(id)).map((id) => {
            const card = view.cards.find(({ planId }) => planId === id);
            if (!card) return { planId: id, seq: null, title: '（未知成片）', reason: '该成片已不在当前批次' };
            return {
              planId: id,
              seq: card.seq,
              title: card.scriptTitle || '未命名脚本',
              reason: '该成片已不再可编辑（批次停止或还没有候选版本）',
            };
          });
          return [...previous, ...fresh];
        });
      }
    } catch {
      if (request.isCurrent()) rejectReview();
    }
  }, [projectId, rejectReview]);
  const loadWorkspaceWorkerRef = useRef(loadWorkspaceWorker);
  useEffect(() => { loadWorkspaceWorkerRef.current = loadWorkspaceWorker; }, [loadWorkspaceWorker]);
  const workspaceRefresher = useMemo(
    () => createRefreshCoordinator(
      (request) => loadWorkspaceWorkerRef.current(request),
      () => selectedBatchIdRef.current,
      () => selectedBatchEpochRef.current,
    ),
    [],
  );
  const loadWorkspace = useCallback(
    (batchId: string) => workspaceRefresher.refresh(batchId),
    [workspaceRefresher],
  );

  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      tasksRefresher.clearPending();
      workspaceRefresher.clearPending();
    };
  }, [active, tasksRefresher, workspaceRefresher]);

  // 同页会话内:服务端每条渲染完成后已自动发布为正式产物;
  // 若有条目渲染完成但尚未自动发布,兜底再调一次导出接口完成发布。
  useEffect(() => {
    const pending = pendingAutoExportRef.current;
    if (!active || pending.length === 0 || phaseEBusy !== null || !workspace) return;
    const cards = workspace.cards.filter((card) => pending.includes(card.planId));
    if (cards.length === 0) {
      pendingAutoExportRef.current = [];
      return;
    }
    if (cards.some((card) => card.fullRenderTask?.status === 'failed')) {
      pendingAutoExportRef.current = [];
      setFeedback({ kind: 'error', message: '渲染失败，已停止自动导出；请点「重试导出」或回检查成片修改。' });
      return;
    }
    if (cards.every((card) => card.exportStatus === 'exported')) {
      pendingAutoExportRef.current = [];
      setSelectedPlanIds((current) => current.filter((id) => !pending.includes(id)));
      setFeedback({ kind: 'success', message: `已导出 ${cards.length} 条正式成片。` });
      return;
    }
    if (cards.every((card) => card.exportStatus === 'exported' || card.fullRenderTask?.status === 'succeeded')) {
      const remaining = cards
        .filter((card) => card.exportStatus !== 'exported')
        .map((card) => card.planId);
      pendingAutoExportRef.current = [];
      if (remaining.length > 0) {
        void publishPlansRef.current(remaining);
      }
    }
  }, [active, workspace, phaseEBusy]);

  const loadPreviewInfos = useCallback(async (batchId: string, versionId: string | null, assetIds: string[], signal?: AbortSignal) => {
    if (!versionId || assetIds.length === 0) {
      setPreviewInfos({});
      return;
    }
    const entries = await Promise.all(assetIds.map(async (assetId) => {
      try {
        const info = await readJson<PreviewInfo>(await fetch(
          `/api/batch-production/preview/${encodeURIComponent(assetId)}?projectId=${encodeURIComponent(projectId)}`
          + `&batchId=${encodeURIComponent(batchId)}&batchVersionId=${encodeURIComponent(versionId)}&previewInfo=1`,
          { cache: 'no-store', signal },
        ));
        return [assetId, info] as const;
      } catch {
        return [assetId, { kind: 'unavailable', originalOnline: false, warning: '预览信息读取失败' }] as const;
      }
    }));
    if (!signal?.aborted && selectedBatchIdRef.current === batchId) setPreviewInfos(Object.fromEntries(entries));
  }, [projectId]);

  const loadBgmLibrary = useCallback(async () => {
    try {
      const result = await readJson<{ tracks: BatchBgmTrackView[] }>(await fetch(
        '/api/batch-production/bgm',
        { cache: 'no-store' },
      ));
      setBgmLibrary(result.tracks);
      setBgmSelection((current) => ({
        mode: current.mode,
        trackIds: current.trackIds.filter((id) => result.tracks.some((track) => track.id === id)),
      }));
    } catch {
      // 曲库读取失败不阻塞其他功能,保留上一次的列表。
    }
  }, []);

  const rescanBgmLibrary = useCallback(async () => {
    setBgmRescanning(true);
    try {
      const result = await readJson<{ tracks: BatchBgmTrackView[] }>(await fetch('/api/batch-production/bgm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-creative-studio-action': 'rescan' },
      }));
      setBgmLibrary(result.tracks);
      setBgmSelection((current) => ({
        mode: current.mode,
        trackIds: current.trackIds.filter((id) => result.tracks.some((track) => track.id === id)),
      }));
      setFeedback({ kind: 'success', message: `曲库重新扫描完成，共 ${result.tracks.length} 首。` });
    } catch (rescanError) {
      setFeedback({ kind: 'error', message: rescanError instanceof Error ? rescanError.message : '曲库重新扫描失败' });
    } finally {
      setBgmRescanning(false);
    }
  }, []);

  const startedInitialLoadRef = useRef(false);
  useEffect(() => {
    if (!active || startedInitialLoadRef.current) return;
    const signal = activityRef.current?.signal;
    const timer = window.setTimeout(() => {
      void load(signal).then(() => {
        if (!signal?.aborted) startedInitialLoadRef.current = true;
      });
      void loadLuts(); void loadCacheUsage(); void loadBgmLibrary();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [active, load, loadLuts, loadCacheUsage, loadBgmLibrary]);

  useEffect(() => {
    void (async () => {
      try {
        const value = await readJson<{ revealInFolder: boolean }>(await fetch('/api/final-edit/capabilities'));
        setRevealAvailable(value.revealInFolder);
      } catch {
        setRevealAvailable(false);
      }
    })();
  }, []);

  // 稳定布尔:是否有活跃生产任务(queued/running 且未被暂停)。
  // 只允许布尔量进入周期轮询 effect 的依赖数组——数组/对象状态既是依赖
  // 又是产物,会让轮询 effect 以网络往返速度无限自触发。
  const hasActiveBatchTask = useMemo(
    () => batchTasks.some((task) => (
      (task.status === 'queued' || task.status === 'running') && task.expectedState === 'running'
    )),
    [batchTasks],
  );
  // 轮询闸门:除了"手上已有活跃任务",批次自称 running 时也必须轮询。
  // 否则开跑瞬间(batchTasks 尚未拉到新任务)或任务由服务端在别处创建时,
  // 闸门会因为看着一份空列表而永远不挂载。batchStatus 是字符串,进依赖安全。
  const shouldPollBatch = hasActiveBatchTask || batchStatus === 'running';

  // 任务轮询:进入/切批次时各拉一次(与周期轮询彻底分开)。
  useEffect(() => {
    if (!active || !selectedBatchId) return;
    const timer = window.setTimeout(() => void loadTasks(selectedBatchId), 0);
    return () => window.clearTimeout(timer);
  }, [active, selectedBatchId, loadTasks]);

  useEffect(() => {
    startBatchRef.current = startBatch;
  });

  // 开跑被语义匹配/口播门禁延迟时:相关任务全部进入终态后自动续跑(PUT /start 幂等)。
  useEffect(() => {
    if (!active || !selectedBatchId || !autoStartAfterGatesRef.current) return;
    const incomplete = batchTasks.filter((task) => (
      (task.workType === 'semantic_score' || task.workType === 'narration')
      && (task.status === 'queued' || task.status === 'running')
    )).length;
    if (incomplete > 0) return;
    autoStartAfterGatesRef.current = false;
    void startBatchRef.current();
  }, [active, batchTasks, selectedBatchId]);

  // 有活跃任务、或批次仍自称 running 时才周期轮询,全部结束后立即停止。
  // 页面隐藏时暂停;恢复可见由下面的 visibilitychange 监听立即补一次。
  useEffect(() => {
    if (!active || !selectedBatchId || !shouldPollBatch || !pageVisible) return;
    const interval = window.setInterval(() => void loadTasks(selectedBatchId), 3_000);
    return () => window.clearInterval(interval);
  }, [active, selectedBatchId, loadTasks, shouldPollBatch, pageVisible]);

  // workspace 轮询:与任务轮询同条件、同结构,依赖里只出现布尔量。
  useEffect(() => {
    if (!active || !selectedBatchId) return;
    const timer = window.setTimeout(() => void loadWorkspace(selectedBatchId), 0);
    return () => window.clearTimeout(timer);
  }, [active, activeStep, selectedBatchId, loadWorkspace]);

  useEffect(() => {
    if (!active || !selectedBatchId || !shouldPollBatch || !pageVisible) return;
    const interval = window.setInterval(() => void loadWorkspace(selectedBatchId), 3_000);
    return () => window.clearInterval(interval);
  }, [active, selectedBatchId, loadWorkspace, shouldPollBatch, pageVisible]);

  // 恢复可见立即刷新一次;隐藏期间不叠加轮询,避免后台空转。
  // 可见性状态本身由 useSyncExternalStore 维护,这里只做外部副作用。
  useEffect(() => {
    if (!active) return;
    const handleVisibilityChange = () => {
      if (!document.hidden && selectedBatchId) {
        void loadTasks(selectedBatchId);
        void loadWorkspace(selectedBatchId);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [active, selectedBatchId, loadTasks, loadWorkspace]);

  const loadedDetailRef = useRef<{ batchId: string; load: typeof loadBatchDetail } | null>(null);
  useEffect(() => {
    if (!active || !selectedBatchId || (loadedDetailRef.current?.batchId === selectedBatchId && loadedDetailRef.current.load === loadBatchDetail)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadBatchDetail(selectedBatchId, controller.signal).then(() => {
        if (!controller.signal.aborted) loadedDetailRef.current = { batchId: selectedBatchId, load: loadBatchDetail };
      });
    }, 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, loadBatchDetail, selectedBatchId]);

  // 计时 tick:只在有活跃任务且批次未被停止时每秒跳动一次,终态后不再更新。
  // 已停止批次里可能残留 expectedState=running 的 queued 任务(停止前排队的),
  // 没有 stopped 闸门的话,一打开页面计时器就永远空转,看起来像"还在跑"。
  const [nowMs, setNowMs] = useState(() => Date.now());
  const batchStopped = workspace?.batch.controlState === 'stopped';
  useEffect(() => {
    if (!active || !hasActiveBatchTask || batchStopped) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active, hasActiveBatchTask, batchStopped]);

  const progressView = useMemo<BatchProgressView | null>(() => {
    // 语义匹配/口播排队期间，服务端批次状态还不是 running，但生产任务已经
    // 排队——此时也必须显示进度卡，否则开跑后只剩顶部横幅、下方一片空白。
    const renderTaskGroups = splitBatchRenderTasks(batchTasks);
    const coverRenders = renderTaskGroups.cover;
    const fullRenders = renderTaskGroups.full;
    const renders = [...coverRenders, ...fullRenders];
    const productionTaskCount = batchTasks.filter((task) => task.workType === 'narration' || task.workType === 'semantic_score').length + renders.length;
    if (!['running', 'partially_completed', 'completed', 'failed'].includes(batchStatus) && productionTaskCount === 0) return null;
    const narration = batchTasks.filter((task) => task.workType === 'narration');
    const semantic = batchTasks.filter((task) => task.workType === 'semantic_score');
    // 起点只算本次生产的任务(语义打分 + 口播 + 封面/整片),不包括第 1 步的素材分析/代理生成。
    const productionTasks = [
      ...batchTasks.filter((task) => task.workType === 'narration' || task.workType === 'semantic_score'),
      ...renders,
    ];
    const coverSucceeded = coverRenders.filter((task) => task.status === 'succeeded').length;
    const fullSucceeded = fullRenders.filter((task) => task.status === 'succeeded').length;
    const narrationSucceeded = narration.filter((task) => task.status === 'succeeded').length;
    const narrationFailed = narration.filter((task) => task.status === 'failed').length;
    const narrationActive = narration.filter((task) => task.status === 'running' || task.status === 'queued').length;
    const allocationProgress = batchAllocationProgress(batchTasks, workspace);
    const semanticProgress = batchSemanticProgress(semantic, allocationProgress.status === 'done', frozenScriptSnapshots, workspace?.allocationReport);
    const startedAtMs = productionTasks.length > 0
      ? Math.min(...productionTasks.map((task) => new Date(task.createdAt).getTime()))
      : null;
    // 任务暂时为空/全部失败不代表完成；每张计划须有实际版本且当前渲染阶段成功。
    const progressRenders = fullRenders.length > 0 ? fullRenders : coverRenders;
    const allVersionsReady = Boolean(workspace?.cards.length && workspace.cards.every(card => card.versionId));
    const finished = !hasActiveBatchTask && allVersionsReady
      && allocationProgress.status === 'done'
      && narration.length > 0 && narrationSucceeded === narration.length
      && progressRenders.length > 0 && progressRenders.every(task => task.status === 'succeeded');
    const idle = !hasActiveBatchTask && productionTasks.length > 0;
    const finishedAtMs = idle
      ? Math.max(...productionTasks.flatMap((task) =>
        task.attempts.map((attempt) => (attempt.finishedAt ? new Date(attempt.finishedAt).getTime() : 0))))
      : 0;
    const endMs = idle && finishedAtMs > 0 ? finishedAtMs : nowMs;
    // 没有正式导出任务时，整体进度以封面准备为准；一旦进入第 4 步，
    // 进度切换到整片渲染。封面与整片任务只参与总进度，不再作为阶段行展示。
    const progressSucceeded = fullRenders.length > 0 ? fullSucceeded : coverSucceeded;
    const progressTotal = progressRenders.length;
    const stage = (label: string, status: BatchProgressView['stages'][number]['status'], detail?: string, percent?: number) => ({ label, status, detail, percent });
    return {
      overallPercent: progressTotal > 0 ? Math.min(finished ? 1 : 0.99, progressSucceeded / progressTotal) : 0,
      elapsedSec: startedAtMs ? Math.max(0, Math.floor((endMs - startedAtMs) / 1000)) : 0,
      finished,
      needsAttention: idle && !finished,
      stages: [
        stage('锁定设置', 'done'),
        stage(
          '匹配画面语义',
          semanticProgress.status,
          semanticProgress.detail,
          semanticProgress.percent,
        ),
        stage(
          '生成口播',
          narration.length === 0 ? 'waiting' : narrationFailed > 0 ? 'failed' : narrationActive > 0 ? 'running' : narrationSucceeded === narration.length ? 'done' : 'waiting',
          narration.length > 0 ? `${narrationSucceeded}/${narration.length}` : undefined,
          narration.length > 0 ? narrationSucceeded / narration.length : undefined,
        ),
        stage(
          '自动配画面',
          allocationProgress.status,
          allocationProgress.detail,
        ),
      ],
    };
  }, [batchStatus, batchTasks, workspace, hasActiveBatchTask, nowMs, frozenScriptSnapshots]);

  // 开跑后滚到进度卡。progressView 只在 setBatchStatus('running') 之后才非空,
  // 所以不能在 startBatch 里同步滚(那时元素还不存在);等它出现再用 rAF 滚。
  useEffect(() => {
    if (!active || !scrollToProgressRef.current || !progressView) return;
    scrollToProgressRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(BATCH_PROGRESS_ANCHOR_ID)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, progressView]);

  const currentBatch = batches.find(({ id }) => id === selectedBatchId);
  const currentVersionId = currentBatch?.currentVersionId ?? null;

  // Technical and content tasks both replace the asset's current analysis
  // pointer. Update the affected asset locally (analysisId/analysisLevel from
  // the succeeded attempt result) instead of re-running the whole prepare,
  // so upgrades from technical → content become visible without a full reload.
  useEffect(() => {
    void (async () => {
      const patches: Array<{ assetId: string; analysisId: string; level: 'technical' | 'content' }> = [];
      for (const task of assetPrepareTasks) {
        if (task.status !== 'succeeded') analysisReloadedTaskIdsRef.current.delete(task.id);
        if (task.status !== 'succeeded' || analysisReloadedTaskIdsRef.current.has(task.id)) continue;
        const result = task.attempts?.at(-1)?.resultJson as { analysisId?: unknown; analysisLevel?: unknown } | undefined;
        if (typeof result?.analysisId !== 'string' || !result.analysisId) continue;
        analysisReloadedTaskIdsRef.current.add(task.id);
        patches.push({
          assetId: task.targetId,
          analysisId: result.analysisId,
          level: result.analysisLevel === 'content' ? 'content' : 'technical',
        });
      }
      if (patches.length === 0) return;
      setPreparation((current) => {
        if (!current) return current;
        const byId = new Map(patches.map((patch) => [patch.assetId, patch]));
        return {
          ...current,
          assets: current.assets.map((asset) => {
            const patch = byId.get(asset.id);
            if (!patch) return asset;
            // 项目级文件名提取在任务队列之外完成，旧任务的历史结果不能覆盖它。
            if (asset.analysisSource === 'filename') return asset;
            return {
              ...asset,
              currentAnalysisId: patch.analysisId,
              analysisLevel: patch.level,
            };
          }),
        };
      });
    })();
  }, [assetPrepareTasks]);

  // 代理任务状态变化后刷新各素材的预览来源信息(代理就绪/未应用 LUT 警告/原片离线等)
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (!selectedBatchId || !currentVersionId) {
        setPreviewInfos({});
        return;
      }
      const assetIds = Object.keys(selectedAssets);
      if (assetIds.length === 0) {
        setPreviewInfos({});
        return;
      }
      void loadPreviewInfos(selectedBatchId, currentVersionId, assetIds, controller.signal);
    }, 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, selectedBatchId, currentVersionId, selectedAssets, proxyTasks, loadPreviewInfos]);

  const selectedScriptEntries = useMemo(() => Object.entries(selectedScripts), [selectedScripts]);
  const analysisTaskByAsset = useMemo(() => {
    const byAsset = new Map<string, AssetPrepareTaskView>();
    for (const task of assetPrepareTasks) byAsset.set(task.targetId, task);
    return byAsset;
  }, [assetPrepareTasks]);
  const plannedCount = useMemo(
    () => selectedScriptEntries.reduce((sum, [, copyCount]) => sum + copyCount, 0),
    [selectedScriptEntries],
  );
  const hasConfirmedVersion = Boolean(currentVersionId);

  function markInputChanged(): void {
    setOutputPlans([]);
    setInputConfirmed(false);
    setFeedback(null);
  }

  /** 手动脚本 CRUD 的状态迁移(方案 §7.5):三个操作各自独立,不合并。 */
  function handleScriptCreated(): void {
    // 新脚本默认未勾选,当前输入不受影响,不调 markInputChanged()。
    void reloadPreparation();
    setFeedback({ kind: 'success', message: '自定义脚本已导入，勾选后确认整体输入即可参与生产。' });
  }

  function handleScriptUpdated(scriptId: string): void {
    void reloadPreparation();
    // 已勾选的脚本内容变了:强制重新确认,避免「旧正文打分、新正文生产」(§6.7)。
    if (selectedScripts[scriptId] !== undefined) {
      markInputChanged();
      setFeedback({ kind: 'success', message: '脚本已更新；该脚本已在本批次选中，请重新确认整体输入。' });
    } else {
      setFeedback({ kind: 'success', message: '脚本已更新。' });
    }
  }

  function handleScriptsDeleted(scriptIds: string[]): void {
    const deleted = new Set(scriptIds);
    const wasSelected = scriptIds.some(id => selectedScripts[id] !== undefined);
    setSelectedScripts(current => Object.fromEntries(Object.entries(current).filter(([id]) => !deleted.has(id))));
    setPreparation(current => current ? { ...current, scripts: current.scripts.filter(script => !deleted.has(script.id)) } : current);
    void reloadPreparation();
    if (wasSelected) markInputChanged();
    setFeedback({ kind: 'success', message: '已从批量列表删除 ' + scriptIds.length + ' 条脚本。' + (wasSelected ? '请重新确认整体输入。' : '') });
  }

  useEffect(() => {
    if (!active || !previewAsset) return;
    const timer = window.setTimeout(() => previewCloseButtonRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewAsset(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [active, previewAsset]);

  /** 播放器解析路由 URL:有批次+版本走批次级(素材必须在该版本池),否则素材级模式——两条路径都经 resolvePreviewSource,不直连原片。 */
  function watchPreviewUrl(assetId: string): string {
    const base = `/api/batch-production/preview/${encodeURIComponent(assetId)}?projectId=${encodeURIComponent(projectId)}`;
    if (selectedBatchId && currentVersionId) {
      return `${base}&batchId=${encodeURIComponent(selectedBatchId)}&batchVersionId=${encodeURIComponent(currentVersionId)}`;
    }
    return base;
  }

  /** 素材网格预览:与冻结池同一条 preview/[assetId] 解析路由;解析失败(离线等)回退原片直连。 */
  function openAssetPreview(asset: PrepareAssetCardView): void {
    const watchUrl = watchPreviewUrl(asset.id);
    const originalUrl = asset.previewUrl || '';
    setPreviewAsset({
      id: asset.id,
      title: asset.media.displayName || asset.media.filename || '视频素材',
      url: proxyPlayback ? watchUrl : (originalUrl || watchUrl),
      watchUrl,
      originalUrl,
      info: null,
    });
    void refreshProxyPreviewInfo(asset.id);
  }

  function openPreparedAssetPreview(assetId: string): void {
    const asset = preparation?.assets.find((item) => item.id === assetId);
    const watchUrl = watchPreviewUrl(assetId);
    if (!asset || !watchUrl) return;
    setPreviewAsset({
      id: assetId,
      title: asset.media.displayName || asset.media.filename || '视频素材',
      url: proxyPlayback ? watchUrl : (asset.previewUrl || watchUrl),
      watchUrl,
      originalUrl: asset.previewUrl || '',
      info: previewInfos[assetId] ?? null,
    });
    void refreshProxyPreviewInfo(assetId);
  }

  async function extractFilenames(assetIds: string[]): Promise<void> {
    if (filenameControllerRef.current) return;
    const controller = new AbortController();
    filenameControllerRef.current = controller;
    setAnalysisBusy('__filename__');
    setFilenameProgress(null);
    setFeedback(null);
    const applyItems = (items: FilenameAnalysisResult['items']) => {
      const byId = new Map(items.map((item) => [item.assetId, item]));
      setPreparation((current) => current ? {
        ...current,
        assets: current.assets.map((asset) => {
          const item = byId.get(asset.id);
          return item ? { ...asset, currentAnalysisId: item.analysisId, analysisLevel: 'content', analysisSource: 'filename', filenameDescription: item.description } : asset;
        }),
      } : current);
      // 每条回执立即更新选择，连接中断也不能丢掉已落库的描述版本。
      setSelectedAssets((current) => Object.fromEntries(Object.entries(current).map(([id, selection]) => [
        id, byId.has(id) ? { ...selection, analysisId: byId.get(id)!.analysisId } : selection,
      ])));
      if (items.length) setInputConfirmed(false);
    };
    try {
      const result = await readFilenameAnalysisStream(await fetch(
        `/api/batch-production/assets/filename-description?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, body: JSON.stringify({ assetIds }), signal: controller.signal },
      ), (progress) => {
        if (controller.signal.aborted) return;
        setFilenameProgress(progress);
        if (progress.item) applyItems([progress.item]);
      });
      if (controller.signal.aborted) return;
      applyItems(result.items);
      const failures = result.errors.map(({ assetId, message }) => {
        const asset = preparation?.assets.find((entry) => entry.id === assetId);
        return `${asset?.media.displayName || asset?.media.filename || '素材'}：${message}`;
      });
      setFeedback({
        kind: result.errors.length ? 'error' : 'success',
        message: `已提取 ${result.items.length} 条文件名描述，未调用画面识别。${failures.length ? `未提取 ${failures.length} 条：${failures.join('；')}` : '可勾选素材继续匹配与剪辑。'}`,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      setFeedback({ kind: 'error', message: error instanceof Error ? error.message : '文件名描述提取失败' });
    } finally {
      if (filenameControllerRef.current === controller) {
        filenameControllerRef.current = null;
        setAnalysisBusy(null);
      }
    }
  }

  async function analyzeAssets(assetIds: string[]): Promise<void> {
    if (!selectedBatchId) {
      setFeedback({ kind: 'error', message: '请先创建或选择一个批次，再开始素材分析。' });
      return;
    }
    if (!visionProviderId) {
      setFeedback({ kind: 'error', message: '请先在设置中启用并配置一个支持图片理解的脚本供应商。' });
      return;
    }
    const candidates = new Set(
      (preparation?.assets ?? [])
        .filter((asset) => asset.status === 'online' && asset.analysisLevel !== 'content')
        .map((asset) => asset.id),
    );
    const requestedAssetIds = [...new Set(assetIds)].filter((assetId) => candidates.has(assetId));
    if (requestedAssetIds.length === 0) {
      setFeedback({ kind: 'success', message: '在线素材都已有内容分析。' });
      return;
    }
    const busyKey = requestedAssetIds.length === candidates.size ? '__all__' : requestedAssetIds[0];
    setAnalysisBusy(busyKey);
    setFeedback(null);
    try {
      const result = await readJson<AnalyzeAssetsResponse>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/assets/analyze?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetIds: requestedAssetIds, mode: 'content', providerId: visionProviderId }),
        },
      ));
      analysisReloadedTaskIdsRef.current.clear();
      await loadTasks(selectedBatchId);
      const responseItems = result.items ?? [];
      if (responseItems.some((item) => item.ready)) await load();
      const providerName = visionProviders.find((provider) => provider.id === visionProviderId)?.name;
      setFeedback({
        kind: 'success',
        message: `已为 ${requestedAssetIds.length} 条素材安排内容分析${providerName ? `，抽帧将发送给 ${providerName}` : ''}。`,
      });
    } catch (analyzeError) {
      setFeedback({ kind: 'error', message: analyzeError instanceof Error ? analyzeError.message : '素材内容分析请求失败' });
    } finally {
      setAnalysisBusy(null);
    }
  }

  async function retryAssetAnalysis(taskId: string): Promise<void> {
    if (!selectedBatchId) {
      setFeedback({ kind: 'error', message: '请先创建或选择一个批次。' });
      return;
    }
    setAnalysisBusy(taskId);
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/retry?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      analysisReloadedTaskIdsRef.current.delete(taskId);
      await loadTasks(selectedBatchId);
      setFeedback({ kind: 'success', message: '已重新排队素材分析。' });
    } catch (retryError) {
      setFeedback({ kind: 'error', message: retryError instanceof Error ? retryError.message : '素材分析重试失败' });
    } finally {
      setAnalysisBusy(null);
    }
  }

  async function createBatch(): Promise<void> {
    const name = newBatchName.trim();
    if (!name) {
      setFeedback({ kind: 'error', message: '请先输入新批次名称。' });
      return;
    }
    setBusy('create');
    setFeedback(null);
    try {
      const created = await readJson<BatchCreateResponse>(await fetch('/api/batch-production/batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, name }),
      }));
      const batch: BatchSidebarItem = {
        ...created,
        status: 'draft',
        currentVersionId: null,
        archivedAt: null,
      };
      setBatches((current) => [...current, batch]);
      setSelectedBatchId(created.id);
      setProxyTasks([]);
      setAssetPrepareTasks([]);
      analysisReloadedTaskIdsRef.current.clear();
      setNewBatchName('');
      setSelectedScripts({});
      setSelectedAssets({});
      setOutputPlans([]);
      setBatchInputState(null);
      setFrozenScriptSnapshots([]);
      setBatchStatus('draft');
      setInputConfirmed(false);
      setActiveStep(0);
      setFeedback({ kind: 'success', message: `批次已创建：${created.name}` });
    } catch (createError) {
      setFeedback({ kind: 'error', message: createError instanceof Error ? createError.message : '批次创建失败' });
    } finally {
      setBusy(null);
    }
  }

  async function archiveBatch(batchId: string, archived: boolean): Promise<void> {
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(batchId)}/archive?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ archived }),
        },
      ));
      setBatches((current) => current.map((batch) => batch.id === batchId
        ? { ...batch, archivedAt: archived ? new Date().toISOString() : null }
        : batch));
      if (archived && selectedBatchId === batchId) {
        selectBatch('');
        setWorkspace(null);
        setBatchTasks([]);
      }
      setFeedback({ kind: 'success', message: archived ? '批次已归档，成片与导出文件完好保留。勾选「显示已归档」即可查看和恢复。' : '批次已恢复。' });
      void load();
    } catch (archiveError) {
      setFeedback({ kind: 'error', message: archiveError instanceof Error ? archiveError.message : '批次归档失败' });
    }
  }

  async function confirmSnapshot(): Promise<void> {
    if (!selectedBatchId) {
      setFeedback({ kind: 'error', message: '请先创建或选择一个批次。' });
      return;
    }
    if (selectedScriptEntries.length === 0) {
      setFeedback({ kind: 'error', message: '请至少选择一份脚本。' });
      return;
    }
    const assetSelections = Object.entries(selectedAssets).map(([assetId, selection]) => ({
      assetId,
      analysisId: selection.analysisId,
      colorSnapshot: { lutId: selection.lutId },
    }));
    if (assetSelections.length === 0) {
      setFeedback({ kind: 'error', message: '请至少选择一条已完成分析的可用素材。' });
      return;
    }
    setBusy('snapshot');
    setFeedback(null);
    try {
      const result = await readJson<BatchSnapshotResponse>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/snapshot?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scriptSelections: selectedScriptEntries.map(([scriptId, copyCount]) => ({ scriptId, copyCount })),
            assetSelections,
            defaultsJson: {
              performanceMode: 'full_speed',
              outputPreset,
              preset: outputPreset,
              fps: 24,
              targetDurationSec: 15,
              batchBgmParams: bgmParams,
              batchMusicSelection: bgmSelection,
              coverTitleMode: coverTitle.mode,
              coverTitlePresetId: coverTitle.presetId,
              coverTitleStyles: coverTitle.styles,
              coverTitleFraming: coverTitle.framing,
              ...(Object.keys(coverTitle.stylesByScript).length > 0
                ? { coverTitleStylesByScript: coverTitle.stylesByScript }
                : {}),
              subtitleStyles: subtitleStyle.style,
              ...(Object.keys(subtitleStyle.stylesByScript).length > 0
                ? { subtitleStylesByScript: subtitleStyle.stylesByScript }
                : {}),
            },
          }),
        },
      ));
      if (result.planIds.length !== result.totalPlans) {
        throw new Error(`成片计划数量不一致：应有 ${result.totalPlans} 张，实际 ${result.planIds.length} 张`);
      }
      setInputConfirmed(true);
      // 确认后立即刷新 workspace:统一审片第 3 步按 workspace.cards 渲染全部成片,
      // 不刷新会停留在确认前的空卡片视图,只能等任务轮询碰运气补上。
      await loadWorkspace(selectedBatchId);
      if (result.inputState === 'frozen') {
        await loadBatchDetail(selectedBatchId);
        setFeedback({ kind: 'success', message: '整体输入没有变化，继续使用已冻结的批次版本。' });
        return;
      }
      setOutputPlans(result.planIds.map((id, index) => ({
        id,
        seq: index + 1,
      })));
      setBatchStatus('draft');
      setBatchInputState('draft');
      setFrozenScriptSnapshots([]);
      setBatches((current) => current.map((batch) => batch.id === selectedBatchId
        ? { ...batch, currentVersionId: result.batchVersionId, status: 'draft' }
        : batch));
      // 共识 13:确认整体输入不再自动为 LUT 素材请求代理(代理与 LUT 正交,
      // 只保留手动请求入口)。
      setFeedback({ kind: 'success', message: `已确认 ${result.totalPlans} 张成片计划` });
    } catch (snapshotError) {
      setFeedback({ kind: 'error', message: snapshotError instanceof Error ? snapshotError.message : '批次输入确认失败' });
    } finally {
      setBusy(null);
    }
  }

  async function startBatch(): Promise<void> {
    if (!selectedBatchId || outputPlans.length === 0) {
      setFeedback({ kind: 'error', message: '请先确认整体输入并建立成片计划。' });
      return;
    }
    setBusy('start');
    setFeedback(null);
    try {
      const result = await readJson<{
        batchId: string;
        status: 'running' | 'semantic_scoring' | 'narration_pending';
        semanticScorePending?: number;
        narrationPending?: number;
        allocationStatus?: 'completed' | 'partial' | 'blocked';
        outputCount?: number;
      }>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/start?projectId=${encodeURIComponent(projectId)}`,
        { method: 'PUT' },
      ));
      if (result.status === 'semantic_scoring') {
        // 语义打分由后端在快照确认后自动排队,这里只负责显示与自动续跑;
        // 直接进入"生产中",不再让界面停留在"没开始"的样子。
        autoStartAfterGatesRef.current = true;
        scrollToProgressRef.current = true;
        setBatchStatus('running');
        setBatches((current) => current.map((batch) => batch.id === selectedBatchId
          ? { ...batch, status: 'running' }
          : batch));
        setFeedback({
          kind: 'success',
          message: `正在按画面内容匹配素材…（还差 ${result.semanticScorePending ?? 0} 份），完成后自动继续生产，无需再点。`,
        });
        await loadTasks(selectedBatchId);
        return;
      }
      if (result.status === 'narration_pending') {
        // 口播由后端在冻结后自动排队,同样直接进入"生产中",终态后自动续跑。
        autoStartAfterGatesRef.current = true;
        scrollToProgressRef.current = true;
        setBatchStatus('running');
        setBatches((current) => current.map((batch) => batch.id === selectedBatchId
          ? { ...batch, status: 'running' }
          : batch));
        setFeedback({
          kind: 'success',
          message: `正在生成口播…（还差 ${result.narrationPending ?? 0} 份），完成后自动继续生产，无需再点。`,
        });
        await loadTasks(selectedBatchId);
        return;
      }
      autoStartAfterGatesRef.current = false;
      scrollToProgressRef.current = true;
      setBatchStatus('running');
      setBatches((current) => current.map((batch) => batch.id === selectedBatchId
        ? { ...batch, status: 'running' }
        : batch));
      setFeedback({
        kind: result.allocationStatus === 'blocked' ? 'error' : 'success',
        message: result.allocationStatus === 'blocked'
          ? '自动配画面被阻塞，请查看成片卡片中的原因。'
          : '已开跑，自动配画面与封面生成中；整片渲染会在第 4 步导出时进行。进度可在本页查看。',
      });
      await loadBatchDetail(selectedBatchId);
      await loadWorkspace(selectedBatchId);
      // 必须立刻拉一次任务列表:周期轮询的闸门是从 batchTasks 派生的,
      // 开跑瞬间它还是空的,不在这里补一次就永远挂不上轮询(进度卡会
      // 停在「等待」且已用时 0 秒)。
      await loadTasks(selectedBatchId);
      // 不自动跳到「检查成片」:开跑时一条渲染都还没完成,留在本步查看真实进度。
    } catch (startError) {
      setFeedback({ kind: 'error', message: startError instanceof Error ? startError.message : '批次启动失败' });
    } finally {
      setBusy(null);
    }
  }

  async function submitProxyRequests(batchId: string, assetIds: string[] | undefined): Promise<number> {
    if (assetIds && assetIds.length === 0) return 0;
    const result = await readJson<{ requested: Array<{ assetId: string; requestId: string }> }>(await fetch(
      `/api/batch-production/batches/${encodeURIComponent(batchId)}/proxies?projectId=${encodeURIComponent(projectId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetIds }),
      },
    ));
    const mappings = Object.fromEntries(
      result.requested
        .filter((item) => item.assetId && item.requestId)
        .map((item) => [item.requestId, item.assetId]),
    );
    if (Object.keys(mappings).length > 0) {
      setProxyTaskAssetIds((current) => ({ ...current, ...mappings }));
    }
    await loadTasks(batchId);
    return result.requested.length;
  }

  /** 批次级批量请求(弹窗按钮):按当前批次版本素材池匹配。 */
  async function requestProxies(assetIds: string[] | undefined, busyMarker: string | null): Promise<void> {
    if (!selectedBatchId) {
      setFeedback({ kind: 'error', message: '请先创建或选择一个批次。' });
      return;
    }
    if (!hasConfirmedVersion) {
      setFeedback({ kind: 'error', message: '请先确认整体输入建立批次版本；也可以在素材卡或预览播放器中直接生成代理（无需确认输入）。' });
      return;
    }
    if (busyMarker) setProxyBusyAssetId(busyMarker); else setProxyBatchBusy(true);
    setFeedback(null);
    try {
      const requestedCount = await submitProxyRequests(selectedBatchId, assetIds);
      setFeedback({ kind: 'success', message: `已为 ${requestedCount} 条素材请求代理` });
    } catch (requestError) {
      setFeedback({ kind: 'error', message: requestError instanceof Error ? requestError.message : '代理请求失败' });
    } finally {
      setProxyBusyAssetId(null);
      setProxyBatchBusy(false);
    }
  }

  /** 用户显式切换代理开关时才强制换源；后台代理完成不调用。 */
  function bustPreviewUrl(url: string): string {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}v=${Date.now()}`;
  }

  /** 拉取单个素材的预览来源信息(优先批次级,无批次时素材级);批次级查询失败时回退素材级。 */
  async function refreshProxyPreviewInfo(assetId: string, signal?: AbortSignal): Promise<PreviewInfo | null> {
    const batchMode = Boolean(selectedBatchId && currentVersionId);
    const fetchInfo = async (params: URLSearchParams): Promise<PreviewInfo> => readJson<PreviewInfo>(await fetch(
      `/api/batch-production/preview/${encodeURIComponent(assetId)}?${params.toString()}&previewInfo=1`,
      { cache: 'no-store', signal },
    ));
    try {
      const params = new URLSearchParams({ projectId });
      if (selectedBatchId && currentVersionId) {
        params.set('batchId', selectedBatchId);
        params.set('batchVersionId', currentVersionId);
      }
      const info = await fetchInfo(params);
      if (signal?.aborted) return null;
      setPreviewInfos((current) => ({ ...current, [assetId]: info }));
      setPreviewAsset((current) => current?.id === assetId ? { ...current, info } : current);
      return info;
    } catch {
      if (!batchMode || signal?.aborted) return null;
      // 素材不在该版本素材池时批次级查询 404,回退素材级查询——素材级代理(共识 2)
      // 就是给这个入口服务的,返回的 kind 同样以服务器为准。
      try {
        const info = await fetchInfo(new URLSearchParams({ projectId }));
        if (signal?.aborted) return null;
        setPreviewInfos((current) => ({ ...current, [assetId]: info }));
        setPreviewAsset((current) => current?.id === assetId ? { ...current, info } : current);
        return info;
      } catch {
        return null;
      }
    }
  }

  /** 终态只刷新来源徽标；当前解码器保留，下次加载由新 ETag 选择代理。 */
  const pendingProxyTasks = Object.entries(assetProxyStates).filter(([, task]) =>
    task.status === 'queued' || task.status === 'running');
  const hasPendingProxyTasks = pendingProxyTasks.length > 0;
  const refreshProxyTask = async (assetId: string, taskId: string, signal: AbortSignal) => {
    let task: { status: BatchTaskStatus; progressJson?: unknown };
    try {
      task = await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}?projectId=${encodeURIComponent(projectId)}`,
        { cache: 'no-store', signal },
      ));
    } catch {
      // 网络抖动不中断轮询,下一轮重试
      return;
    }
    if (signal.aborted) return;
    if (task.status === 'succeeded') {
      await refreshProxyPreviewInfo(assetId, signal);
      if (signal.aborted) return;
      setFeedback({ kind: 'success', message: '低清代理已生成，下次加载预览时使用。' });
    } else if (task.status === 'failed' || task.status === 'cancelled') {
      setFeedback({
        kind: 'error',
        message: task.status === 'cancelled'
          ? '代理生成已取消，可再次点击生成。'
          : '代理生成失败，可再次点击重试。',
      });
    }
    setAssetProxyStates((current) => current[assetId]?.taskId === taskId
      ? { ...current, [assetId]: { taskId, status: task.status, progressJson: task.progressJson } } : current);
  };
  const pollProxyTasks = useEffectEvent((signal: AbortSignal, inFlight: Set<string>) => {
    if (signal.aborted) return;
    for (const [assetId, { taskId }] of pendingProxyTasks) {
      if (inFlight.has(taskId)) continue;
      inFlight.add(taskId);
      void refreshProxyTask(assetId, taskId, signal).finally(() => inFlight.delete(taskId));
    }
  });

  useEffect(() => {
    const activity = activityRef.current;
    if (!active || !activity || !pageVisible || !hasPendingProxyTasks) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([activity.signal, controller.signal]);
    const inFlight = new Set<string>();
    const timer = window.setInterval(() => pollProxyTasks(signal, inFlight), 1200);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [active, pageVisible, hasPendingProxyTasks]);

  /** 素材级代理请求(共识 2:不要求批次存在或已确认),供素材卡按钮与播放器引导按钮调用。 */
  async function requestAssetProxy(assetId: string): Promise<void> {
    if (!panelMountedRef.current) return;
    setProxyBusyAssetId(assetId);
    setFeedback(null);
    try {
      const result = await readJson<{ requested: Array<{ taskId: string; requestId: string }> }>(await fetch(
        `/api/batch-production/assets/${encodeURIComponent(assetId)}/proxies?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      const requested = result.requested[0];
      if (!requested) {
        throw new Error('代理请求未返回任务');
      }
      if (requested.requestId) {
        setProxyTaskAssetIds((current) => ({ ...current, [requested.requestId]: assetId }));
      }
      setAssetProxyStates((current) => ({ ...current, [assetId]: { taskId: requested.taskId, status: 'queued', progressJson: null } }));
    } catch (requestError) {
      setFeedback({ kind: 'error', message: requestError instanceof Error ? requestError.message : '代理请求失败' });
    } finally {
      setProxyBusyAssetId(null);
    }
  }

  async function importLutFile(file: File): Promise<void> {
    setLutImporting(true);
    setFeedback(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const result = await readJson<{ id: string; reused: boolean }>(await fetch(
        `/api/batch-production/luts?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST', body: form },
      ));
      setFeedback({ kind: 'success', message: result.reused ? 'LUT 内容已存在，复用既有记录' : 'LUT 导入成功' });
      await loadLuts();
    } catch (importError) {
      setFeedback({ kind: 'error', message: importError instanceof Error ? importError.message : 'LUT 导入失败' });
    } finally {
      setLutImporting(false);
    }
  }

  async function importManagedFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    setManagedImporting(true);
    setFeedback(null);
    try {
      const result = { assetIds: [] as string[], errors: [] as Array<{ filename: string; message: string }> };
      for (const file of files) {
        const form = new FormData();
        form.append('files', file, file.name);
        try {
          const one = await readJson<{
            assetIds: string[];
            errors: Array<{ filename: string; message: string }>;
          }>(await fetch(`/api/batch-production/assets/import?projectId=${encodeURIComponent(projectId)}`, {
            method: 'POST',
            body: form,
          }));
          result.assetIds.push(...one.assetIds);
          result.errors.push(...one.errors);
        } catch (error) {
          result.errors.push({ filename: file.name, message: error instanceof Error ? error.message : '导入失败' });
        }
      }
      await reloadPreparation();
      const imported = result.assetIds.length;
      const failed = result.errors.length;
      setFeedback({
        kind: failed > 0 && imported === 0 ? 'error' : 'success',
        message: `已导入 ${imported} 条自定义素材${failed > 0 ? `，失败 ${failed} 条：${result.errors.map(({ filename, message }) => `${filename}（${message}）`).join('；')}` : ''}`,
      });
    } catch (importError) {
      setFeedback({ kind: 'error', message: importError instanceof Error ? importError.message : '自定义素材导入失败' });
    } finally {
      setManagedImporting(false);
    }
  }

  async function lutAction(lutId: string, action: 'archive' | 'restore' | 'delete'): Promise<void> {
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/luts/${encodeURIComponent(lutId)}/control?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        },
      ));
      await loadLuts();
    } catch (actionError) {
      setFeedback({ kind: 'error', message: actionError instanceof Error ? actionError.message : 'LUT 操作失败' });
    }
  }

  async function retryProxyTask(taskId: string): Promise<void> {
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/retry?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      if (selectedBatchId) await loadTasks(selectedBatchId);
    } catch (retryError) {
      setFeedback({ kind: 'error', message: retryError instanceof Error ? retryError.message : '重试失败' });
    }
  }

  async function controlProxyTask(taskId: string, action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/control?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        },
      ));
      if (selectedBatchId) await loadTasks(selectedBatchId);
    } catch (controlError) {
      setFeedback({ kind: 'error', message: controlError instanceof Error ? controlError.message : '任务控制失败' });
    }
  }

  async function cleanupProxies(scope: 'selected' | 'project'): Promise<void> {
    setCleanupBusy(scope);
    setFeedback(null);
    try {
      const assetIds = scope === 'selected' ? Object.keys(selectedAssets) : undefined;
      if (scope === 'selected' && (!assetIds || assetIds.length === 0)) {
        setFeedback({ kind: 'error', message: '请先选择要清理代理的素材。' });
        return;
      }
      const result = await readJson<{ deletedCount: number; freedBytes: number; skippedCount: number }>(await fetch(
        `/api/batch-production/proxies/cleanup?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetIds }),
        },
      ));
      const freedMb = (result.freedBytes / (1024 * 1024)).toFixed(1);
      setFeedback({
        kind: 'success',
        message: `已清理 ${result.deletedCount} 个代理，释放 ${freedMb}MB${result.skippedCount > 0 ? `，跳过 ${result.skippedCount} 个使用中的文件` : ''}`,
      });
      await loadCacheUsage();
    } catch (cleanupError) {
      setFeedback({ kind: 'error', message: cleanupError instanceof Error ? cleanupError.message : '代理清理失败' });
    } finally {
      setCleanupBusy(null);
    }
  }

  async function retryRenderTask(taskId: string): Promise<void> {
    setPhaseEBusy(taskId);
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/retry?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      if (selectedBatchId) await loadWorkspace(selectedBatchId);
    } catch (retryError) {
      setFeedback({ kind: 'error', message: retryError instanceof Error ? retryError.message : '重试失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function retryNarrationTask(taskId: string): Promise<void> {
    setPhaseEBusy(`narration:${taskId}`);
    setFeedback(null);
    try {
      const result = await readJson<{ subtitleOverrideCleared?: number }>(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/retry?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      if (selectedBatchId) await loadWorkspace(selectedBatchId);
      setFeedback({
        kind: 'success',
        message: result.subtitleOverrideCleared
          ? `已重新排队配音，并清除了 ${result.subtitleOverrideCleared} 条成片的手动字幕覆盖；完成后渲染会自动继续。`
          : '已重新排队配音，完成后渲染会自动继续。',
      });
    } catch (retryError) {
      setFeedback({ kind: 'error', message: retryError instanceof Error ? retryError.message : '配音重试失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function reallocateOutput(planId: string): Promise<void> {
    if (!selectedBatchId) return;
    setPhaseEBusy(planId);
    setFeedback(null);
    try {
      const result = await readJson<{ outputVersionId: string | null; taskId: string | null }>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/outputs/${encodeURIComponent(planId)}/reallocate?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: '用户从成片卡片请求重新分配' }),
        },
      ));
      setFeedback({
        kind: 'success',
        message: result.outputVersionId ? '已为这一条建立新候选，其他成片保持不变。' : '本次没有得到不同的合法安排，已保留当前版本。',
      });
      await loadWorkspace(selectedBatchId);
    } catch (reallocateError) {
      setFeedback({ kind: 'error', message: reallocateError instanceof Error ? reallocateError.message : '重新分配失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function reviewPlans(planIds: string[], decision: 'approved' | 'rework' | 'cancelled'): Promise<boolean> {
    if (!selectedBatchId) return false;
    if (planIds.length === 0) {
      setFeedback({ kind: 'error', message: '请先选择要操作的成片。' });
      return false;
    }
    setPhaseEBusy(`review:${decision}`);
    setFeedback(null);
    try {
      const reviewResult = await readJson<{ pendingRender?: boolean }>(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/outputs/review?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planIds, decision }),
        },
      ));
      if (decision === 'rework') {
        // 返工联动:逐条换一批画面;新版本没有 review 字段,天然回到未审核态。
        for (const planId of planIds) {
          await readJson(await fetch(
            `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/outputs/${encodeURIComponent(planId)}/reallocate?projectId=${encodeURIComponent(projectId)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reason: '用户审核返工,换一批画面' }),
            },
          ));
        }
        setSelectedPlanIds([]);
      }
      await loadWorkspace(selectedBatchId);
      setFeedback({
        kind: 'success',
        message: decision === 'approved'
          ? reviewResult.pendingRender
            ? `已通过 ${planIds.length} 条成片，渲染中，完成后才可导出。`
            : `已通过 ${planIds.length} 条成片，可以正式导出。`
          : decision === 'rework'
            ? `已返工 ${planIds.length} 条成片并换一批画面，新候选需要重新审核。`
            : `已撤销 ${planIds.length} 条成片的审核。`,
      });
      return true;
    } catch (reviewError) {
      setFeedback({ kind: 'error', message: reviewError instanceof Error ? reviewError.message : '审核操作失败' });
      return false;
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function toggleAssetExclusion(assetId: string, excluded: boolean): Promise<void> {
    if (!selectedBatchId) return;
    setPhaseEBusy(`exclude:${assetId}`);
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/assets/${encodeURIComponent(assetId)}/exclusion?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ excluded, reason: '用户从冻结素材池手工排除' }),
        },
      ));
      setFeedback({
        kind: 'success',
        message: excluded ? '已从后续自动配画面排除该素材；旧正式成片保持不变。' : '该素材已恢复参与后续自动配画面。',
      });
      await loadWorkspace(selectedBatchId);
    } catch (exclusionError) {
      setFeedback({ kind: 'error', message: exclusionError instanceof Error ? exclusionError.message : '素材排除修改失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function publishPlans(planIds: string[]): Promise<void> {
    const uniquePlanIds = [...new Set(planIds)];
    if (!selectedBatchId || uniquePlanIds.length === 0) {
      setFeedback({ kind: 'error', message: '请先勾选要正式导出的成片。' });
      return;
    }
    setPhaseEBusy('export');
    setFeedback(null);
    setExportResult(null);
    try {
      const response = await requestPackagingExport(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/exports?projectId=${encodeURIComponent(projectId)}`,
        { planIds: uniquePlanIds },
      );
      if (!response) { pendingAutoExportRef.current = []; return; }
      const result = await readJson<{
        published: number;
        alreadyPublished?: number;
        pending: number;
        failed: number;
        skipped: number;
        items: Array<{
          planId: string;
          status: 'skipped' | 'render_queued' | 'rendering' | 'render_failed' | 'already_published' | 'published';
          reason?: string;
          taskId?: string;
          videoRelativePath?: string;
        }>;
      }>(response);
      const cardsById = new Map((workspace?.cards ?? []).map((card) => [card.planId, card]));
      const describe = (planId: string): { seq: number | null; title: string } => {
        const card = cardsById.get(planId);
        return { seq: card?.seq ?? null, title: card?.scriptTitle || '未命名脚本' };
      };
      const skipped = result.items
        .filter(({ status }) => status === 'skipped' || status === 'render_failed')
        .map(({ planId, reason }) => ({
          planId,
          ...describe(planId),
          reason: humanizeSkipReason(reason),
        }));
      const removed = selectionDropped;
      setExportResult({ published: result.published, skipped, removed });
      // 幂等命中也是「已导出」:重复点导出与首次成功同反馈,而不是「已导出 0 条」。
      const exportedTotal = result.published + (result.alreadyPublished ?? 0);
      if (result.pending > 0) {
        // 渲染中的条目滞留同一页面:轮询到全部成功后自动再调一次导出完成发布。
        pendingAutoExportRef.current = [...new Set([
          ...pendingAutoExportRef.current,
          ...result.items
            .filter(({ status }) => status === 'render_queued' || status === 'rendering')
            .map(({ planId }) => planId),
        ])];
      } else {
        pendingAutoExportRef.current = [];
      }
      setFeedback({
        kind: exportedTotal > 0 ? 'success' : result.failed > 0 ? 'error' : result.pending > 0 ? 'success' : 'error',
        message: result.pending > 0
          ? `已开始渲染 ${result.pending} 条成片${result.skipped > 0 ? `并跳过 ${result.skipped} 条` : ''}，每条渲染完成后会自动发布为正式成片（离开或刷新页面也不影响）。`
          : `已导出 ${exportedTotal} 条${result.failed > 0 ? ` · 渲染失败 ${result.failed} 条` : ''}${result.skipped > 0 ? ` · 跳过 ${result.skipped} 条` : ''}${removed.length > 0 ? ` · 取消选择 ${removed.length} 条` : ''}`,
      });
      const exported = result.items.find(({ status }) => status === 'published');
      if (exported?.videoRelativePath) {
        const folder = exported.videoRelativePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
        setFolderRelativePath(`storage/${folder}`);
      } else {
        setFolderRelativePath(null);
      }
      if (result.pending === 0 && result.failed === 0) {
        setSelectedPlanIds([]);
        setSelectionDropped([]);
      }
      await loadWorkspace(selectedBatchId);
    } catch (publishError) {
      pendingAutoExportRef.current = [];
      setFeedback({ kind: 'error', message: publishError instanceof Error ? publishError.message : '正式导出失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function publishSelected(): Promise<void> {
    await publishPlans(selectedPlanIds);
  }

  useEffect(() => {
    publishPlansRef.current = publishPlans;
  });

  async function retryExportRender(planId: string, taskId: string): Promise<void> {
    setPhaseEBusy(`export:${taskId}`);
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/tasks/${encodeURIComponent(taskId)}/retry?projectId=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      ));
      await loadWorkspace(selectedBatchId);
      // 重新排队后直接为该计划再发起一次导出编排,让流程继续。
      // 不用 selectedPlanIds:刷新页面后选择集为空,重试必须仍能完成发布。
      await publishPlans([planId]);
    } catch (retryError) {
      setFeedback({ kind: 'error', message: retryError instanceof Error ? retryError.message : '重试导出失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function controlBatch(action: 'pause' | 'resume' | 'stop'): Promise<void> {
    if (!selectedBatchId) return;
    setPhaseEBusy('control');
    setFeedback(null);
    try {
      await readJson(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/control?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        },
      ));
      // 停止/暂停后轮询会随活跃任务消失而停,这里一次性补刷任务与 workspace,
      // 让阶段列表立刻落到 cancelled/已停止,而不是停留在「进行中」。
      await Promise.all([loadWorkspace(selectedBatchId), loadTasks(selectedBatchId)]);
    } catch (controlError) {
      setFeedback({ kind: 'error', message: controlError instanceof Error ? controlError.message : '批次控制失败' });
    } finally {
      setPhaseEBusy(null);
    }
  }

  async function revealFolder(): Promise<void> {
    if (!selectedBatchId) return;
    setRevealBusy(true);
    setRevealFeedback(null);
    try {
      // 桌面安装版优先走 Electron 主进程 shell.openPath:资源管理器前台弹出、
      // 失败带系统错误串;服务端 reveal 端点(隐藏控制台子进程 spawn)留作兜底。
      const bridge = (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge;
      const exportDirName = workspace?.exportDirName;
      if (bridge?.openFolder && exportDirName) {
        const result = await bridge.openFolder(`storage/projects/${exportDirName}/成片`);
        if (result.opened) {
          setRevealFeedback({ kind: 'ok', message: '已请求系统打开文件夹' });
        } else {
          setRevealFeedback({ kind: 'error', message: result.message ?? '打开文件夹失败' });
        }
        return;
      }
      await readJson(await fetch(
        `/api/batch-production/batches/${encodeURIComponent(selectedBatchId)}/exports/reveal?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-creative-studio-action': 'reveal' },
        },
      ));
      setRevealFeedback({ kind: 'ok', message: '已请求系统打开文件夹' });
    } catch (revealError) {
      setRevealFeedback({ kind: 'error', message: revealError instanceof Error ? revealError.message : '打开文件夹失败' });
    } finally {
      setRevealBusy(false);
    }
  }

  // useCallback + 稳定的 previewInfos 依赖:轮询重渲染期间保持徽标引用稳定,
  // 避免素材卡因徽标变化而整卡重渲染(分析时的画面闪烁)。
  const renderPreviewBadge = useCallback((assetId: string) => {
    const info = previewInfos[assetId];
    if (!info) return null;
    if (info.kind === 'unavailable') {
      return <p className="text-xs text-fail">{info.warning ?? '预览不可用'}</p>;
    }
    const badges: Array<{ text: string; tone: string }> = [];
    if (info.kind === 'proxy') {
      badges.push({ text: '低清预览片', tone: 'bg-ok/10 text-ok' });
      if (!info.originalOnline) {
        badges.push({ text: '原片离线', tone: 'bg-fail/10 text-fail' });
      }
    } else {
      badges.push({ text: '原片预览', tone: 'bg-surface-subtle text-ink-secondary' });
    }
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {badges.map((badge) => (
            <span key={badge.text} className={`rounded-full px-2 py-0.5 text-[11px] ${badge.tone}`}>{badge.text}</span>
          ))}
          {info.kind === 'proxy' && !info.originalOnline && (
            <span className="text-[11px] text-fail">正式导出不可用</span>
          )}
        </div>
        {info.kind === 'proxy' && !info.originalOnline && (
          <p className="text-xs text-fail">原片离线，当前播放已生成的代理；正式导出仍要求原片在线且内容指纹一致。</p>
        )}
      </div>
    );
  }, [previewInfos]);

  if (loading) {
    return <div className="card p-8 text-center text-sm text-ink-secondary">正在同步项目脚本和素材…</div>;
  }

  if (error) {
    return (
      <section className="card p-6">
        <h2 className="font-semibold text-ink">批量准备区暂不可用</h2>
        <p className="mt-2 text-sm text-fail">{error}</p>
        <button type="button" className="btn-secondary mt-4" onClick={() => void load()}>重新检查</button>
      </section>
    );
  }

  if (!preparation) return null;
  const prep = preparation;
  const assetCards = prep.assets as PrepareAssetCardView[];

  const selectableAssetCards = assetCards.filter(({ status, currentAnalysisId }) => status === 'online' && Boolean(currentAnalysisId));
  const selectableAssets = selectableAssetCards.length;
  const allSelectableAssetsSelected = selectableAssetCards.length > 0
    && selectableAssetCards.every(({ id }) => selectedAssets[id] !== undefined);

  function toggleSelectAllAssets(): void {
    if (selectableAssetCards.length === 0) return;
    markInputChanged();
    const selectableIds = new Set(selectableAssetCards.map(({ id }) => id));
    setSelectedAssets((current) => {
      if (selectableAssetCards.every(({ id }) => current[id] !== undefined)) {
        // Only remove the currently selectable assets. Preserve any selection
        // that may be carried by a recovery state which is no longer online.
        return Object.fromEntries(Object.entries(current).filter(([assetId]) => !selectableIds.has(assetId)));
      }
      return selectableAssetCards.reduce<Record<string, AssetSelectionState>>((next, asset) => {
        const existing = current[asset.id];
        next[asset.id] = {
          analysisId: asset.currentAnalysisId as string,
          lutId: existing?.lutId ?? null,
        };
        return next;
      }, { ...current });
    });
  }

  const selectBatch = (batchId: string) => {
    setActiveStep(0);
    // 同批次只返回准备步骤；清空后 ID 未变，不会重新加载详情，只能等轮询恢复。
    if (batchId === selectedBatchId) return;
    setSelectedBatchId(batchId);
    setProxyTasks([]);
    setAssetPrepareTasks([]);
    analysisReloadedTaskIdsRef.current.clear();
    setSelectedScripts({});
    setSelectedAssets({});
    setOutputPlans([]);
    setBatchInputState(null);
    setFrozenScriptSnapshots([]);
    setBatchStatus(batches.find(({ id }) => id === batchId)?.status ?? 'draft');
    setInputConfirmed(false);
    setFeedback(null);
  };

  const frozen = batchInputState === 'frozen';
  const visionProviderOptions = visionProviders.filter((provider) => provider.configured && provider.supportsVision);
  const visionProviderMissing = visionProviderOptions.length === 0;

  const changeVisionProvider = (providerId: string) => {
    setVisionProviderId(providerId);
    try { localStorage.setItem(visionProviderStorageKey(projectId), providerId); } catch { /* 隐私模式忽略 */ }
  };

  const overview = [
    { label: '已选素材', value: Object.keys(selectedAssets).length },
    { label: '脚本份数', value: selectedScriptEntries.length },
    { label: '目标成片', value: plannedCount, accent: true },
    { label: '已完成', value: workspace?.counts.approved ?? 0 },
  ];

  const steps: MixcutStepDef[] = [
    { label: '准备素材', hint: '勾选素材·分析·调色', icon: 'folder', enabled: true },
    { label: '脚本与口播', hint: '份数·配音·确认锁定', icon: 'sparkle', enabled: true },
    { label: '检查成片', hint: '播放·重试·换画面', icon: 'play-circle', enabled: true },
    { label: '导出成片', hint: '正式导出·打开文件夹', icon: 'download', enabled: true },
  ];

  const outputPresetLabel: OutputPresetLabel = { id: outputPreset, label: OUTPUT_PRESET_LABELS[outputPreset] };
  // 检查成片的片段编辑预览用成片画幅 ID(3:4 → 3x4),与批量输出预设一一对应。
  const reviewOutputPreset = outputPreset.replace(':', 'x') as '3x4' | '9x16' | '16x9';

  return (
    <MixcutShell
      steps={steps}
      activeStep={activeStep}
      onStepSelect={(index) => setActiveStep(index as 0 | 1 | 2 | 3)}
      stepDisabled={(index) => (
        (index >= 2 && !selectedBatchId)
        || (index === 2 && outputPlans.length === 0)
        || (index === 3 && (!workspace || workspace.cards.length === 0))
      )}
      stepsAriaLabel="批量生产步骤"
      collapseSidebarOnStep={2}
      active={active}
      focusMode={reviewFocused}
      stepsInTopbar
      dataAttributes={{ 'data-batch': '1' }}
      topbarLeft={(
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          {activeStep === 2 && (
            <button type="button" className="btn-secondary h-7 shrink-0 px-2 text-xs" onClick={() => setReviewFocusDismissed(!reviewFocusDismissed)}>
              <Icon name="chevron-left" size={14} />{reviewFocused ? '返回' : '专注编辑'}
            </button>
          )}
          <strong className="truncate text-ink" title={`${preparation?.project.name ?? ''} · ${currentBatch?.name ?? '未选择批次'}`}>
            {activeStep === 2 && preparation?.project.name ? `${preparation.project.name} · ` : ''}{currentBatch?.name ?? '未选择批次'}
          </strong>
          {selectedBatchId && (
            <Tag tone={batchStatus === 'running' ? 'run' : batchStatus === 'failed' ? 'fail' : batchStatus === 'completed' ? 'ok' : 'idle'}>
              {BATCH_STATUS_LABELS[batchStatus]}
            </Tag>
          )}
          {frozen && activeStep !== 2 && <Tag tone="run">已锁定</Tag>}
          {activeStep === 2 && workspace && <span className="shrink-0 text-xs text-ink-secondary tnum">已确认 {workspace.counts.approved}/{workspace.cards.length}</span>}
        </div>
      )}
      topbarRight={activeStep === 2 ? undefined : (
        <>
          <span className="text-xs text-ink-secondary">画幅</span>
          <Segmented
            value={outputPreset}
            onChange={(value: OutputPreset) => setOutputPreset(value)}
            label="全局画幅"
            size="small"
            semantics="toggle"
            options={(['3:4', '9:16', '16:9'] as const).map((preset) => ({ value: preset, label: preset }))}
          />
        </>
      )}
      sidebar={(
        <div className="space-y-3">
          <div className={sidebarStyles.panel}>
            <h3 className={sidebarStyles.panelHead}><Icon name="plus" size={14} />新建批次</h3>
            <div className={sidebarStyles.newRow}>
              <input
                type="text"
                aria-label="新批次名称"
                value={newBatchName}
                onChange={(event) => setNewBatchName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && busy === null) void createBatch();
                }}
                placeholder="例如：8 月产品口播"
                className={sidebarStyles.newInput}
              />
              <button
                type="button"
                className="btn-primary h-8 px-3 text-xs"
                disabled={busy !== null}
                onClick={() => void createBatch()}
              >{busy === 'create' ? '创建中…' : '创建'}</button>
            </div>
          </div>
          <BatchProductionSidebar
            batches={batches}
            selectedBatchId={selectedBatchId}
            onSelect={selectBatch}
            onArchive={(batchId, archived) => void archiveBatch(batchId, archived)}
            busy={busy !== null}
            loading={batchesLoading}
            overview={overview}
          />
        </div>
      )}
      previewActive={false}
      main={() => {
        const reviewProgressVisible = !!progressView && activeStep === 2
          && !(progressView.finished && !progressView.stages.some(stage => stage.status === 'failed'));
        const noticesVisible = !!feedback || loadWarnings.length > 0 || selectionDropped.length > 0 || !!exportResult || reviewProgressVisible;
        const NoticeRoot = activeStep === 2 ? 'details' : 'div';
        const noticeSummary = feedback?.kind === 'error' ? feedback.message
          : selectionDropped.length > 0 ? `${selectionDropped.length} 条成片已取消选择`
          : progressView?.stages.some(stage => stage.status === 'failed') ? '生产有失败任务，请展开处理'
          : feedback?.message ?? loadWarnings[0] ?? (reviewProgressVisible ? '生产仍在进行，展开查看进度与控制' : '查看导出结果');
        const commonMain = (content: React.ReactNode) => (
          <main className={`${stepStyles.mainCol} ${activeStep === 2 ? stepStyles.reviewMain : ''}`}>
            <NoticeRoot className={activeStep === 2 ? stepStyles.reviewNotices : stepStyles.notices}
              style={activeStep === 2 && !noticesVisible ? { display: 'none' } : undefined}>
              {activeStep === 2 && <summary className={stepStyles.reviewNoticeSummary}><span role={feedback?.kind === 'error' ? 'alert' : 'status'}>{noticeSummary}</span></summary>}
              <div className={activeStep === 2 ? stepStyles.reviewNoticeContent : stepStyles.notices}>
            {loadWarnings.map((warning, index) => (
              <div key={`${index}:${warning}`} className={`${stepStyles.banner} ${stepStyles.bannerWarn}`} role="status">
                <span className="min-w-0 flex-1">{warning}</span>
              </div>
            ))}
            {feedback && (
              <div
                role={feedback.kind === 'error' ? 'alert' : 'status'}
                aria-live="polite"
                className={`${stepStyles.banner} ${feedback.kind === 'error' ? stepStyles.bannerFail : stepStyles.bannerOk}`}
              >
                <span className="min-w-0 flex-1">{feedback.message}</span>
                <button
                  type="button"
                  aria-label="关闭提示"
                  className="shrink-0 opacity-60 transition-opacity hover:opacity-100"
                  onClick={() => setFeedback(null)}
                ><Icon name="close" size={14} /></button>
              </div>
            )}
            {/* B4：选中项失效列表——编辑后 workspace 刷新移除的既有选择,常驻可见,不静默消失。 */}
            {selectionDropped.length > 0 && (
              <div className={`${stepStyles.banner} ${stepStyles.bannerWarn}`} role="status">
                <div className="min-w-0 flex-1">
                  <b>以下成片已取消选择：{selectionDropped.length} 条</b>
                  <ul className="mt-1 space-y-1">
                    {selectionDropped.map((item) => (
                      <li key={`drop-${item.planId}`}>
                        成片 {item.seq != null ? String(item.seq).padStart(2, '0') : '--'} · {item.title}：{item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
            {/* B4：正式导出结构化结果——成功数、服务端跳过项、前端取消项分栏展示。 */}
            {exportResult && (
              <div className={stepStyles.banner} role="status">
                <div className="min-w-0 flex-1">
                  <b className="text-ink">导出结果：成功 {exportResult.published} 条{exportResult.skipped.length > 0 ? ` · 跳过 ${exportResult.skipped.length} 条` : ''}{exportResult.removed.length > 0 ? ` · 已取消 ${exportResult.removed.length} 条` : ''}</b>
                  {exportResult.skipped.length > 0 && (
                    <ul className={`mt-1 space-y-1 ${stepStyles.bannerWarn}`}>
                      {exportResult.skipped.map((item) => (
                        <li key={`skip-${item.planId}`}>
                          成片 {item.seq != null ? String(item.seq).padStart(2, '0') : '--'} · {item.title}：{item.reason}
                        </li>
                      ))}
                    </ul>
                  )}
                  {exportResult.removed.length > 0 && (
                    <ul className={`mt-1 space-y-1 ${stepStyles.bannerWarn}`}>
                      {exportResult.removed.map((item) => (
                        <li key={`removed-${item.planId}`}>
                          成片 {item.seq != null ? String(item.seq).padStart(2, '0') : '--'} · {item.title}：{item.reason}（已取消勾选）
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
            {/* 第 3 步显示生产进度；第 4 步单独统计导出用时。
                脚本步(activeStep === 1)不置顶——「开始」按钮在该步内容栈底部,
                进度卡置顶会落在用户视线之外(实测:点完按钮看不到它,等滚上去
                语义打分已经跑完)。那一步的完整进度卡由 BatchStepScripts 渲染在
                自己的内容栈末尾,点开跑后由 scrollToProgressRef 滚进视野。
                检查成片步在批次全部完成且无失败后收起进度条——顶栏批次徽章仍
                显示「已完成」,把纵向空间留给预览与时间轴;部分失败时保留作告警。
                注意:不要在 {content} 之后再挂同级节点——.mainCol 是 flex
                column,而各步根节点是 min-h-0 flex-1,会被压缩到容器高度、
                内容溢出并盖住后面的兄弟节点(表现为卡片叠在一起)。 */}
            {progressView && activeStep === 2
              && !(progressView.finished && !progressView.stages.some((stage) => stage.status === 'failed'))
              && (
              <div className="mb-2 shrink-0">
                <BatchProductionProgressCard
                  progress={progressView}
                  variant="inline"
                  controlState={workspace?.batch.controlState}
                  controlBusy={phaseEBusy !== null}
                  onControl={(action) => void controlBatch(action)}
                />
              </div>
            )}
              </div>
            </NoticeRoot>
            {activeStep === 3 && (() => {
              const elapsedSec = batchExportElapsedSec(batchTasks, nowMs);
              const cards = workspace?.cards ?? [];
              const rendering = cards.some(card => card.exportStatus === 'rendering');
              const failed = cards.some(card => card.exportStatus === 'failed');
              const exported = cards.some(card => card.exportStatus === 'exported');
              const status = rendering ? '导出中' : failed ? '导出失败' : exported ? '已完成' : '尚未导出';
              return (
                <section className={stepStyles.banner} aria-label="导出用时">
                  <div className="min-w-0 flex-1">
                    <b className="text-ink">导出用时 · {status}</b>
                    <p className="mt-0.5">累计 {Math.floor(elapsedSec / 60)} 分 {elapsedSec % 60} 秒</p>
                    <p className="mt-0.5">仅统计实际导出时间，不含准备与审片等待。</p>
                  </div>
                </section>
              );
            })()}
            {activeStep === 0 && !frozen && (
              <div className={stepStyles.banner}>
                <div className="min-w-0 flex-1">
                  <b className="text-ink">已有写好的脚本？</b>
                  <p className="mt-0.5">可先上传 TXT / Markdown 或粘贴文案，再选择素材、设置配音继续生产。</p>
                </div>
                <button type="button" className="btn-secondary shrink-0" onClick={() => setActiveStep(1)}>导入自己的脚本</button>
              </div>
            )}
            {content}
          </main>
        );
        if (activeStep === 0) {
          return commonMain(
            <BatchStepMaterials
              prep={prep}
              assetCards={assetCards}
              selectableAssets={selectableAssets}
              allSelectableAssetsSelected={allSelectableAssetsSelected}
              selectedAssets={selectedAssets}
              luts={luts}
              previewInfos={previewInfos}
              analysisBusy={analysisBusy}
              filenameProgress={filenameProgress}
              assetPrepareTasks={assetPrepareTasks}
              analysisTaskByAsset={analysisTaskByAsset}
              visionProviderId={visionProviderId}
              visionProviderOptions={visionProviderOptions}
              visionProviderMissing={visionProviderMissing}
              modelsLoading={modelsLoading}
              onVisionProviderChange={changeVisionProvider}
              onToggleSelectAllAssets={toggleSelectAllAssets}
              onToggleAsset={(assetId) => {
                const asset = assetCards.find((item) => item.id === assetId);
                if (!asset) return;
                markInputChanged();
                setSelectedAssets((current) => {
                  if (current[assetId]) {
                    return Object.fromEntries(Object.entries(current).filter(([id]) => id !== assetId));
                  }
                  if (asset.currentAnalysisId) {
                    return { ...current, [assetId]: { analysisId: asset.currentAnalysisId, lutId: null } };
                  }
                  return current;
                });
              }}
              onLutChange={(assetId, lutId) => {
                markInputChanged();
                setSelectedAssets((current) => (
                  current[assetId] ? { ...current, [assetId]: { ...current[assetId], lutId } } : current
                ));
              }}
              onAnalyzeContent={(assetIds) => void analyzeAssets(assetIds)}
              onExtractFilenames={(assetIds) => void extractFilenames(assetIds)}
              onRetryAnalyze={(taskId) => void retryAssetAnalysis(taskId)}
              onRequestProxy={(assetIds, busyMarker) => void requestProxies(assetIds, busyMarker)}
              onRequestAssetProxy={(assetId) => void requestAssetProxy(assetId)}
              assetProxyStates={assetProxyStates}
              proxyTasks={proxyTasks}
              proxyTaskAssetIds={proxyTaskAssetIds}
              onProxyControl={(taskId, action) => void controlProxyTask(taskId, action)}
              onProxyRetry={(taskId) => void retryProxyTask(taskId)}
              onCleanupProxies={(scope) => void cleanupProxies(scope)}
              onLutAction={(lutId, action) => void lutAction(lutId, action)}
              onImportLutFile={(file) => void importLutFile(file)}
              onImportFiles={(files) => void importManagedFiles(files)}
              videoUpload={batchUploads}
              onResync={() => void load()}
              onPreviewAsset={openAssetPreview}
              onPreviewFrozenAsset={openPreparedAssetPreview}
              onToggleAssetExclusion={(assetId, excluded) => void toggleAssetExclusion(assetId, excluded)}
              onStartBatch={() => void startBatch()}
              onCreateVersionFromCurrent={() => {
                setBatchInputState('draft');
                setFrozenScriptSnapshots([]);
                setSelectedScripts({});
                setSelectedAssets({});
                setOutputPlans([]);
                setWorkspace(null);
                setSelectedPlanIds([]);
                setInputConfirmed(false);
                setActiveStep(0);
                setFeedback({ kind: 'success', message: '请选择当前项目输入并确认，新输入会形成批次新版本。' });
              }}
              renderPreviewBadge={renderPreviewBadge}
              frozen={frozen}
              hasConfirmedVersion={hasConfirmedVersion}
              workspace={workspace}
              proxyBusyAssetId={proxyBusyAssetId}
              proxyBatchBusy={proxyBatchBusy}
              cleanupBusy={cleanupBusy}
              cacheUsage={cacheUsage}
              lutImporting={lutImporting}
              managedImporting={managedImporting}
              phaseEBusy={phaseEBusy}
            />
          );
        }
        if (activeStep === 1) {
          return commonMain(
            <BatchStepScripts
              active={active}
              batchSelected={Boolean(selectedBatchId)}
              prep={prep}
              selectedScripts={selectedScripts}
              onSetScriptsSelected={(ids, selected) => {
                markInputChanged();
                setSelectedScripts(current => {
                  const next = { ...current };
                  for (const id of ids) { if (selected) next[id] ??= 1; else delete next[id]; }
                  return next;
                });
              }}
              onToggleScript={(scriptId, selected) => {
                markInputChanged();
                setSelectedScripts((current) => {
                  if (selected) return { ...current, [scriptId]: current[scriptId] ?? 1 };
                  return Object.fromEntries(Object.entries(current).filter(([id]) => id !== scriptId));
                });
              }}
              onCopyCountChange={(scriptId, copyCount) => {
                markInputChanged();
                setSelectedScripts((current) => ({ ...current, [scriptId]: copyCount }));
              }}
              plannedCount={plannedCount}
              outputPreset={outputPresetLabel}
              frozen={frozen}
              frozenScriptSnapshots={frozenScriptSnapshots}
              busy={busy}
              outputPlans={outputPlans}
              batchStatus={batchStatus}
              ttsConfigured={ttsConfigured}
              modelsLoading={modelsLoading}
              ttsProviders={ttsProviders}
              bgmParams={bgmParams}
              bgmLibrary={bgmLibrary}
              bgmRescanning={bgmRescanning}
              bgmSelection={bgmSelection}
              onBgmParamsChange={(params) => {
                setBgmParams(params);
                markInputChanged();
              }}
              onRescanBgm={() => void rescanBgmLibrary()}
              onBgmSelectionChange={(selection) => {
                setBgmSelection(selection);
                markInputChanged();
              }}
              coverTitle={coverTitle}
              onCoverTitleChange={(draft) => {
                setCoverTitle(draft);
                markInputChanged();
              }}
              subtitleStyle={subtitleStyle}
              onSubtitleStyleChange={(draft) => {
                setSubtitleStyle(draft);
                markInputChanged();
              }}
              onNarrationConfigTouched={markInputChanged}
              onScriptCreated={handleScriptCreated}
              onScriptUpdated={handleScriptUpdated}
              onScriptsDeleted={handleScriptsDeleted}
              onConfirmSnapshot={() => void confirmSnapshot()}
              onStartBatch={() => void startBatch()}
              inputChangedWarning={!inputConfirmed && hasConfirmedVersion}
              progress={progressView}
              controlState={workspace?.batch.controlState}
              controlBusy={phaseEBusy !== null}
              onControlBatch={(action) => void controlBatch(action)}
            />
          );
        }
        if (activeStep === 2) {
          if (!workspace && outputPlans.length === 0) {
            return commonMain(
              <div className={stepStyles.empty}>
                <strong>还没有成片</strong>
                <span>先完成第 1、2 步确认并开始生产。</span>
              </div>,
            );
          }
          if (!workspace) {
            return commonMain(
              <section className={stepStyles.groupPlain} aria-label="成片计划">
                <div className={stepStyles.head}>
                  <div>
                    <h3>待生成成片</h3>
                    <small>一张卡片对应一条目标成片，重试不会增加卡片数量。</small>
                  </div>
                  <strong className={stepStyles.count}>共 {outputPlans.length} 张</strong>
                </div>
                <div className={stepStyles.materialGrid}>
                  {outputPlans.map((plan, index) => (
                    <article key={plan.id} data-testid="batch-output-card" className={stepStyles.materialCard}>
                      <div className={stepStyles.materialBody}>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="text-xs text-ink-tertiary">待生成成片</p>
                            <h4 className="mt-1 font-semibold text-ink">成片 {String(plan.seq || index + 1).padStart(2, '0')}</h4>
                          </div>
                          <Tag tone={batchStatus === 'running' ? 'run' : 'idle'}>
                            {batchStatus === 'running' ? '等待调度' : BATCH_STATUS_LABELS[batchStatus]}
                          </Tag>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              </section>,
            );
          }
          return commonMain(
            <BatchStepReview
              memory={reviewMemory}
              onAccessDenied={rejectReview}
              active={active && pageVisible}
              workspace={workspace}
              cardFilter={cardFilter}
              onCardFilterChange={setCardFilter}
              selectedPlanIds={selectedPlanIds}
              onTogglePlan={(planId, checked) => {
                setSelectionDropped([]);
                setSelectedPlanIds((current) => (
                  checked ? [...new Set([...current, planId])] : current.filter((id) => id !== planId)
                ));
              }}
              onSelectAll={() => {
                const selectable = (workspace?.cards ?? []).filter(({ approvable }) => approvable);
                const allSelected = selectable.length > 0 && selectable.every(({ planId }) => selectedPlanIds.includes(planId));
                setSelectionDropped([]);
                setSelectedPlanIds(allSelected ? [] : selectable.map(({ planId }) => planId));
              }}
              onReview={(decision) => void reviewPlans(selectedPlanIds, decision)}
              onReviewPlans={reviewPlans}
              phaseEBusy={phaseEBusy}
              onRetryRender={(taskId) => void retryRenderTask(taskId)}
              onRetryNarration={(taskId) => void retryNarrationTask(taskId)}
              onReallocate={(planId) => void reallocateOutput(planId)}
              projectId={projectId}
              selectedBatchId={selectedBatchId}
              outputPreset={reviewOutputPreset}
              onOutputChanged={() => {
                // 编辑只保存;刷新 workspace 让封面/审核/导出状态即时更新。
                if (selectedBatchId) void loadWorkspace(selectedBatchId);
              }}
              busy={busy}
              onStartBatch={() => void startBatch()}
            />
          );
        }
        return commonMain(
          <BatchStepExport
            active={active}
            workspace={workspace ?? { batch: { id: selectedBatchId, name: '', status: 'draft', controlState: 'stopped', currentVersionId: null }, phase: 'prepare_materials', exportDirName: '', counts: { total: 0, reviewable: 0, approvable: 0, approved: 0, processing: 0, needsAttention: 0, failed: 0 }, cards: [], exclusions: [], allocationReport: null }}
            selectedPlanIds={selectedPlanIds}
            onTogglePlan={(planId, checked) => {
              setSelectionDropped([]);
              setSelectedPlanIds((current) => (
                checked ? [...new Set([...current, planId])] : current.filter((id) => id !== planId)
              ));
            }}
            onSelectAll={() => {
              const selectable = (workspace?.cards ?? []).filter(({ exportEligible }) => exportEligible);
              const allSelected = selectable.length > 0 && selectable.every(({ planId }) => selectedPlanIds.includes(planId));
              setSelectionDropped([]);
              setSelectedPlanIds(allSelected ? [] : selectable.map(({ planId }) => planId));
            }}
            phaseEBusy={phaseEBusy}
            onPublish={() => void publishSelected()}
            onRetryExport={(planId, taskId) => void retryExportRender(planId, taskId)}
            onGoReview={() => setActiveStep(2)}
            onRevealFolder={() => void revealFolder()}
            revealAvailable={revealAvailable}
            revealBusy={revealBusy}
            revealFeedback={revealFeedback}
            folderRelativePath={folderRelativePath}
            projectId={projectId}
            selectedBatchId={selectedBatchId}
            productCode={prep.project.productCode}
            outputPreset={reviewOutputPreset}
          />
        );
      }}
    >
      {active && previewAsset && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="batch-asset-preview-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-3xl rounded-2xl bg-surface p-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="batch-asset-preview-title" className="mt-1 font-semibold text-ink">
                  {previewAsset.title}
                </h3>
              </div>
              <div className="flex items-center gap-3">
                <ProxyPlaybackToggle
                  disabled={previewAsset.info?.kind !== 'proxy'}
                  disabledHint="该素材还没有低清代理：生成后在代理与原片之间切换"
                  onBeforeChange={(next) => {
                    const video = previewVideoRef.current;
                    if (video) previewVideoStateRef.current = { time: video.currentTime, paused: video.paused };
                    setPreviewAsset((current) => {
                      if (!current) return current;
                      const nextUrl = next ? bustPreviewUrl(current.watchUrl) : (current.originalUrl || current.watchUrl);
                      if (nextUrl === current.url) return current;
                      return { ...current, url: nextUrl };
                    });
                  }}
                />
                <button
                  ref={previewCloseButtonRef}
                  type="button"
                  className="btn-secondary text-xs"
                  aria-label="关闭素材预览"
                  onClick={() => setPreviewAsset(null)}
                >关闭</button>
              </div>
            </div>
            {/* 素材卡 LUT 下拉的选择(会话内 selectedAssets)直接驱动实时叠加;换 LUT 即换纹理,不重载 video */}
            {(() => {
              const assetLutId = selectedAssets[previewAsset.id]?.lutId ?? null;
              return (
                <LutVideoPlayer
                  active={active && pageVisible}
                  key={previewAsset.url}
                  src={previewAsset.url}
                  ariaLabel={`素材预览：${previewAsset.title}`}
                  className="mt-4 aspect-video w-full rounded-xl bg-black"
                  videoRef={previewVideoRef}
                  lut={assetLutId ? {
                    lutId: assetLutId,
                    url: `/api/batch-production/luts/${encodeURIComponent(assetLutId)}/file?projectId=${encodeURIComponent(projectId)}`,
                  } : null}
              onLoadedMetadata={(event) => {
                // 代理/原片切换后恢复播放位置与播放/暂停状态
                const state = previewVideoStateRef.current;
                if (state.time > 0 && Number.isFinite(state.time)) {
                  try {
                    const duration = event.currentTarget.duration;
                    event.currentTarget.currentTime = Number.isFinite(duration) && duration > 0 ? Math.min(state.time, duration) : state.time;
                  } catch {
                    // 媒体源切换瞬间 currentTime 可能不可写,忽略即可
                  }
                }
                if (state.paused) event.currentTarget.pause();
              }}
              onError={() => {
                // 预览路由失败(素材不在版本池等)时回退原片地址
                if (previewAsset.originalUrl && previewAsset.url !== previewAsset.originalUrl) {
                  setPreviewAsset((current) => (
                    current ? { ...current, url: current.originalUrl } : current
                  ));
                }
              }}
              />
              );
            })()}
            {(() => {
              const assetProxyTask = assetProxyStates[previewAsset.id];
              const generating = Boolean(assetProxyTask && (assetProxyTask.status === 'queued' || assetProxyTask.status === 'running'));
              const proxyFailed = assetProxyTask?.status === 'failed' || assetProxyTask?.status === 'cancelled';
              const previewKind = previewAsset.info?.kind;
              if (previewKind === 'proxy') {
                return (
                  <p className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-ok/10 px-3 py-2 text-xs text-ok" role="status">
                    <span>低清代理 · 已就绪</span>
                    {previewAsset.info?.originalOnline === false && <span className="text-fail">原片离线，正式导出不可用</span>}
                  </p>
                );
              }
              if (generating) {
                const progress = (assetProxyTask?.progressJson && typeof assetProxyTask.progressJson === 'object'
                  ? assetProxyTask.progressJson
                  : null) as { percent?: number | null; phase?: string } | null;
                const percent = typeof progress?.percent === 'number' ? `${Math.round(progress.percent * 100)}%` : '';
                return (
                  <p className="mt-3 flex items-center gap-2 rounded-xl bg-accent/10 px-3 py-2 text-xs text-ink-secondary" role="status" aria-live="polite">
                    <span className="inline-block h-3 w-3 animate-spin rounded-full border border-accent border-t-transparent" aria-hidden="true" />
                    <span>{progress?.phase ? `${progress.phase}…` : '正在生成低清代理…'}</span>
                    {percent && <span className="text-accent">{percent}</span>}
                  </p>
                );
              }
              if (proxyFailed) {
                return (
                  <p className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-fail/10 px-3 py-2 text-xs text-fail" role="alert">
                    <span>{assetProxyTask?.status === 'cancelled' ? '代理生成已取消。' : '代理生成失败。'}</span>
                    <button type="button" className="underline" onClick={() => void requestAssetProxy(previewAsset.id)}>重新生成</button>
                  </p>
                );
              }
              return (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-subtle px-3 py-2 text-xs text-ink-secondary">
                  <span>
                    {previewKind === 'unavailable'
                      ? '原片暂不可用，生成低清代理后仍可预览。'
                      : '当前播放原片；生成低清代理后自动切换，拖动更流畅。'}
                  </span>
                  <button
                    type="button"
                    className="btn-primary h-8 px-3 text-xs"
                    onClick={() => void requestAssetProxy(previewAsset.id)}
                  >生成低清代理</button>
                </div>
              );
            })()}
          </div>
        </div>
      )}
    </MixcutShell>
  );
}
