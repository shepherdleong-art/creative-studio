'use client';

import MediaThumbnail from '@/components/media/MediaThumbnail';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DesktopBridge } from '@/desktop/bridge-types';
import type { FilenameAnalysisProgress } from '@/lib/batch-production/filename-analysis';
import type { BatchPreparationResult } from '@/lib/batch-production/prepare';
import type { BatchLutRow } from '@/lib/batch-production/lut-catalog';
import type { BatchWorkspaceView } from '@/lib/batch-production/batch-workspace';
import type { BatchTaskStatus, BatchTasksView } from '@/lib/batch-production/tasks';
import {
  type AssetPrepareTaskView,
  BatchAssetSelectionCard,
  type PrepareAssetCardView,
} from './BatchInputSelectionCards';
import { Tag } from '@/components/ui/Appearance';
import { Icon } from '@/components/ui/Icon';
import {
  ControlledUploadHint,
  ControlledUploadProgress,
  type ControlledUploadsController,
} from '@/components/team/ControlledUploads';
import { VIDEO_FILE_ACCEPT } from '@/lib/video-file-types';
import styles from './batch-steps.module.css';

export interface AssetSelectionState {
  analysisId: string;
  lutId: string | null;
}

export interface VisionProviderView {
  id: string;
  name: string;
  model: string;
  configured: boolean;
  supportsVision?: boolean;
}

export interface BatchStepMaterialsProps {
  prep: BatchPreparationResult;
  assetCards: PrepareAssetCardView[];
  selectableAssets: number;
  allSelectableAssetsSelected: boolean;
  selectedAssets: Record<string, AssetSelectionState>;
  luts: BatchLutRow[];
  previewInfos: Record<string, PreviewInfoLike>;
  analysisBusy: string | null;
  filenameProgress?: FilenameAnalysisProgress | null;
  assetPrepareTasks: AssetPrepareTaskView[];
  analysisTaskByAsset: Map<string, AssetPrepareTaskView>;
  visionProviderId: string;
  visionProviderOptions: VisionProviderView[];
  visionProviderMissing: boolean;
  modelsLoading?: boolean;
  onVisionProviderChange: (providerId: string) => void;
  onToggleSelectAllAssets: () => void;
  onToggleAsset: (assetId: string) => void;
  onLutChange: (assetId: string, lutId: string | null) => void;
  onAnalyzeContent: (assetIds: string[]) => void;
  onExtractFilenames: (assetIds: string[]) => void;
  onRetryAnalyze: (taskId: string) => void;
  onRequestProxy: (assetIds: string[] | undefined, busyMarker: string | null) => void;
  /** 素材级代理请求(不要求批次存在/已确认),供素材卡按钮与播放器引导按钮使用 */
  onRequestAssetProxy: (assetId: string) => void;
  /** 本会话内代理任务的状态(spec B2 素材卡按钮进度/失败态来源) */
  assetProxyStates: Record<string, { taskId: string; status: BatchTaskStatus; progressJson?: unknown }>;
  /** 批次级代理任务(弹窗任务列表只显示 proxy_generate,不再混入分析任务) */
  proxyTasks: BatchTasksView['tasks'];
  /** 请求行 id → 素材 id(标签显示用;会话外丢失时回退) */
  proxyTaskAssetIds: Record<string, string>;
  onProxyControl: (taskId: string, action: 'pause' | 'resume' | 'cancel') => void;
  onProxyRetry: (taskId: string) => void;
  onCleanupProxies: (scope: 'selected' | 'project') => void;
  onLutAction: (lutId: string, action: 'archive' | 'restore' | 'delete') => void;
  onImportLutFile: (file: File) => void;
  onImportFiles: (files: File[]) => void;
  videoUpload?: ControlledUploadsController;
  onResync: () => void;
  onPreviewAsset: (asset: PrepareAssetCardView) => void;
  /** 锁定后素材卡点击播放(走批次版本预览接口) */
  onPreviewFrozenAsset: (assetId: string) => void;
  onToggleAssetExclusion: (assetId: string, excluded: boolean) => void;
  onStartBatch: () => void;
  onCreateVersionFromCurrent: () => void;
  renderPreviewBadge: (assetId: string) => React.ReactNode;
  frozen: boolean;
  hasConfirmedVersion: boolean;
  workspace: BatchWorkspaceView | null;
  proxyBusyAssetId: string | null;
  proxyBatchBusy: boolean;
  cleanupBusy: 'selected' | 'project' | null;
  cacheUsage: { count: number; totalBytes: number } | null;
  lutImporting: boolean;
  managedImporting: boolean;
  phaseEBusy: string | null;
  loading?: boolean;
  quietLoading?: boolean;
}

interface PreviewInfoLike {
  kind: 'proxy' | 'original' | 'unavailable';
  originalOnline: boolean;
  warning?: string;
}

const TASK_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const TASK_PHASE_LABELS: Record<string, string> = {
  starting: '准备中',
  running: '执行中',
  locating: '定位来源',
  preflight: '环境检查',
  probing: '探测媒体',
  content_analyzing: '画面内容分析',
  encoding: '编码中',
  verifying: '核验产物',
  ready: '已就绪',
  rendering: '渲染中',
  cover: '生成封面',
  semantic_score: '语义匹配',
};

const subscribeToDesktopBridge = () => () => undefined;
const readDesktopBridge = (): boolean => Boolean(
  (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge,
);
const readDesktopBridgeOnServer = (): boolean => false;

/**
 * 第 1 步 · 准备素材:统一的素材区 + 工具行的「画质与调色」弹窗入口。
 * 整个步骤在单一滚动容器内自然排布,没有固定高度内滚区。
 */
export default function BatchStepMaterials(props: BatchStepMaterialsProps) {
  const [prepOpen, setPrepOpen] = useState(false);
  const prepCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const lutFileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaFileInputRef = useRef<HTMLInputElement | null>(null);
  const [showFinishedTasks, setShowFinishedTasks] = useState(false);
  const [linkedImportBusy, setLinkedImportBusy] = useState<'files' | 'folder' | null>(null);
  const [linkedImportProgress, setLinkedImportProgress] = useState<{ requestId: string; completed: number; total: number } | null>(null);
  const linkedImportProgressRef = useRef<{ active: boolean; requestId: string | null }>({ active: false, requestId: null });
  const [linkedRelocateBusy, setLinkedRelocateBusy] = useState<string | null>(null);
  const [linkedImportFeedback, setLinkedImportFeedback] = useState<string | null>(null);
  const desktopAvailable = useSyncExternalStore(
    subscribeToDesktopBridge,
    readDesktopBridge,
    readDesktopBridgeOnServer,
  );

  useEffect(() => {
    const onProgress = (event: Event) => {
      const progressState = linkedImportProgressRef.current;
      if (!progressState.active) return;
      const detail = (event as CustomEvent<unknown>).detail;
      if (!detail || typeof detail !== 'object') return;
      const candidate = detail as Partial<{ requestId: string; completed: number; total: number }>;
      const { requestId, completed, total } = candidate;
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) return;
      if (typeof completed !== 'number' || typeof total !== 'number') return;
      if (!Number.isInteger(completed) || !Number.isInteger(total)) return;
      if (completed < 0 || total < completed || total > 500) return;
      if (progressState.requestId === null) {
        progressState.requestId = requestId;
      } else if (progressState.requestId !== requestId) {
        return;
      }
      setLinkedImportProgress({ requestId, completed, total });
      setLinkedImportFeedback(`正在校验 ${completed}/${total}`);
    };
    window.addEventListener('creative-studio:linked-import-progress', onProgress);
    return () => window.removeEventListener('creative-studio:linked-import-progress', onProgress);
  }, []);

  async function importLinked(kind: 'files' | 'folder'): Promise<void> {
    const bridge = (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge;
    if (!bridge) return;
    linkedImportProgressRef.current = { active: true, requestId: null };
    setLinkedImportBusy(kind);
    setLinkedImportProgress(null);
    setLinkedImportFeedback(null);
    try {
      const result = kind === 'files'
        ? await bridge.chooseMediaFiles()
        : await bridge.chooseFolder();
      if (result === null) {
        setLinkedImportFeedback('已取消选择文件夹');
        return;
      }
      setLinkedImportFeedback(result.count > 0
        ? `已登记 ${result.count} 条原片（不复制原文件）`
        : '没有登记新的原片，请确认选择的是支持的视频文件');
      props.onResync();
    } catch (error: unknown) {
      setLinkedImportFeedback(error instanceof Error ? error.message : '原片登记失败');
    } finally {
      linkedImportProgressRef.current = { active: false, requestId: null };
      setLinkedImportBusy(null);
      setLinkedImportProgress(null);
    }
  }

  async function relocateLinked(assetId: string, sourceId: string): Promise<void> {
    const bridge = (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge;
    if (!bridge) return;
    const busyKey = `${assetId}:${sourceId}`;
    setLinkedRelocateBusy(busyKey);
    setLinkedImportFeedback(null);
    try {
      const result = await bridge.relocateLinkedSource(assetId, sourceId);
      setLinkedImportFeedback(result.relocated ? '原片已重新定位并恢复在线' : '已取消重新定位');
      if (result.relocated) props.onResync();
    } catch (error: unknown) {
      setLinkedImportFeedback(error instanceof Error ? error.message : '原片重新定位失败');
    } finally {
      setLinkedRelocateBusy(null);
    }
  }

  useEffect(() => {
    if (!prepOpen) return;
    const timer = window.setTimeout(() => prepCloseButtonRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPrepOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [prepOpen]);
  const {
    prep,
    assetCards,
    renderPreviewBadge,
    selectableAssets,
    allSelectableAssetsSelected,
    selectedAssets,
    luts,
    previewInfos,
    analysisBusy,
    assetPrepareTasks,
    analysisTaskByAsset,
    assetProxyStates,
    proxyTasks,
    proxyTaskAssetIds,
    visionProviderId,
    visionProviderOptions,
    visionProviderMissing,
    modelsLoading = false,
    loading = false,
    frozen,
    hasConfirmedVersion,
    workspace,
    proxyBusyAssetId,
    proxyBatchBusy,
    cleanupBusy,
    cacheUsage,
    lutImporting,
    managedImporting,
    phaseEBusy,
    videoUpload,
  } = props;
  const remoteImport = Boolean(videoUpload && videoUpload.mode !== 'local');
  const importBusy = remoteImport ? Boolean(videoUpload?.busy) : managedImporting;
  const importEnabled = remoteImport
    ? Boolean(videoUpload?.canImport) && !loading
    : Boolean(props.onImportFiles) && !loading;

  const contentAnalysisCandidates = (prep.assets ?? []).filter(({ status, analysisLevel }) => status === 'online' && analysisLevel !== 'content');
  const filenameCandidates = contentAnalysisCandidates.filter((asset) => asset.sources.some((source) => source.sourceKind !== 'module4'));

  // 徽标按素材缓存:轮询重渲染期间引用保持稳定,配合 memo 卡片避免整卡重渲染
  const previewBadges = useMemo(
    () => Object.fromEntries(assetCards.map((asset) => [asset.id, renderPreviewBadge(asset.id)])),
    [assetCards, renderPreviewBadge],
  );

  // 素材卡代理按钮状态:生成中任务优先,其次失败态,再次已有代理(kind==='proxy'),
  // 其余为「生成低清代理」;「原片指纹变化导致代理失配」时 previewInfo 不再是
  // proxy,自然回到「生成低清代理」(不含 LUT,重新生成即覆盖键,共识 9/13)。
  function assetProxyState(assetId: string): { kind: 'none' | 'generating' | 'ready' | 'failed'; percent?: string } {
    const live = assetProxyStates[assetId];
    if (live && (live.status === 'queued' || live.status === 'running')) {
      const progress = (live.progressJson && typeof live.progressJson === 'object'
        ? live.progressJson
        : null) as { percent?: number | null } | null;
      return {
        kind: 'generating',
        percent: typeof progress?.percent === 'number' ? `${Math.round(progress.percent * 100)}%` : undefined,
      };
    }
    if (live && live.status === 'failed') {
      return { kind: 'failed' };
    }
    if (previewInfos[assetId]?.kind === 'proxy') {
      return { kind: 'ready' };
    }
    return { kind: 'none' };
  }

  const proxyButtonsDisabled = proxyBatchBusy;

  const onlineAssetCount = prep.assets.filter(({ status }) => status === 'online').length;
  const unanalyzedCount = onlineAssetCount - selectableAssets;

  // 分析整体进度:assetPrepareTasks 是本批次全部历史的分析任务(不是"本次点击"
  // 的那一批),所以进度行只在还有活跃任务时出现,文案说「已完成 x/y」。
  const analysisTotal = assetPrepareTasks.length;
  const analysisDone = assetPrepareTasks.filter(({ status }) => status === 'succeeded').length;
  const analysisFailed = assetPrepareTasks.filter(({ status }) => status === 'failed').length;
  const analysisActive = assetPrepareTasks.filter(({ status }) => status === 'queued' || status === 'running').length;

  return (
    <div className={styles.page}>
      {frozen && (
        <div className={styles.lock}>
          <Icon name="lock" size={15} />
          <div>
            <h3>已锁定的批次设置</h3>
            <small>以下素材、分析版本与调色来自锁定快照，不随项目当前内容变化。</small>
          </div>
          <div className="flex flex-wrap gap-2">
            {workspace && workspace.cards.some(({ versionId }) => !versionId) && (
              <button type="button" className="btn-primary" onClick={() => props.onStartBatch()}>继续自动配画面</button>
            )}
            <button type="button" className="btn-secondary" onClick={() => props.onCreateVersionFromCurrent()}>
              基于当前项目输入创建新版本
            </button>
          </div>
        </div>
      )}

      <section
        className={styles.group}
        aria-label="素材区"
        onDragOver={(event) => {
          if (remoteImport && videoUpload?.canImport) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!remoteImport || !videoUpload?.canImport) return;
          event.preventDefault();
          const files = Array.from(event.dataTransfer.files);
          if (files.length) void videoUpload.drop(files).catch(() => undefined);
        }}
      >
        <div className={styles.head}>
          <div>
            <h3>素材区</h3>
            <small>
              当前在线 {onlineAssetCount} 条，可用（已分析）{selectableAssets} 条{unanalyzedCount > 0 ? `，${unanalyzedCount} 条待分析` : ''}。
            </small>
            {!frozen && (
              <small className="mt-1 block">先提取文件名描述或进行 AI 画面分析，再勾选进入本批次的素材。</small>
            )}
            {!frozen && (
              <small className="mt-1 block">文件名已写明内容时，可点击“提取文件名描述”跳过 AI 画面识别。提取后整条视频按一个镜头匹配，后续文字语义匹配仍可能产生调用费用。</small>
            )}
            {!frozen && analysisActive > 0 && (
              <div className="mt-2">
                <p className="text-xs text-ink-secondary" role="status" aria-live="polite">
                  分析中 {analysisActive} 条 · 已完成 {analysisDone}/{analysisTotal}
                  {analysisFailed > 0 ? ` · 失败 ${analysisFailed} 条` : ''}
                </p>
                <progress max={analysisTotal} value={analysisDone} className="mt-1 h-1.5 w-full" />
              </div>
            )}
            {!frozen && (analysisBusy === '__filename__' || props.filenameProgress) && (
              <div className="mt-3 rounded-xl bg-surface-subtle px-3 py-2 text-xs text-ink-secondary" role="status" aria-live="polite">
                <p>{analysisBusy === '__filename__' ? '正在提取文件名描述' : '文件名提取已结束'} · 已处理 {props.filenameProgress?.completed ?? 0}/{props.filenameProgress?.total ?? filenameCandidates.length}</p>
                <progress aria-label="文件名描述提取进度" max={props.filenameProgress?.total || filenameCandidates.length || 1} value={props.filenameProgress?.completed ?? 0} className="mt-2 h-2 w-full accent-accent" />
                <p className="mt-1">成功 {props.filenameProgress?.succeeded ?? 0} 条 · 失败 {props.filenameProgress?.failed ?? 0} 条 · 本地处理，不调用 AI</p>
                {analysisBusy === '__filename__' && props.filenameProgress?.status === 'processing' && (
                  <p className="mt-1 break-all">正在核验：{props.filenameProgress.displayName}</p>
                )}
              </div>
            )}
            {!frozen && analysisActive === 0 && analysisFailed > 0 && (
              <p className="mt-1 text-xs text-warn" role="status">
                {analysisFailed} 条分析失败：失败的素材卡片上可单独重试。
              </p>
            )}
          </div>
        </div>
        {!frozen && (
          /* 工具行独立成行（原型 .bt-tools）：挤在标题行里时，一排按钮的固有宽度会把
             整行撑出容器、右侧按钮被切掉一截。 */
          <div className={styles.tools}>
            <span className={styles.count}>已选 {Object.keys(selectedAssets).length} / 可用 {selectableAssets} 条</span>
            {modelsLoading ? (
              <p className="text-xs text-ink-tertiary" role="status">正在读取可用的图片理解供应商…</p>
            ) : visionProviderMissing ? (
              <p className="text-xs text-warn">没有开启图片理解的供应商 —— 请到「供应商设置」为任一脚本供应商开启视觉能力后再做内容分析。</p>
            ) : (
              <select
                aria-label="内容分析模型"
                value={visionProviderId}
                onChange={(event) => props.onVisionProviderChange(event.target.value)}
                className={`${styles.shellSelect} h-9 max-w-60 rounded-xl border border-hairline bg-surface px-3 text-sm text-ink`}
              >
                {visionProviderOptions.length === 0 && <option value="">未配置视觉供应商</option>}
                {visionProviderOptions.map((provider) => (
                  <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>
                ))}
              </select>
            )}
              <button
                type="button"
                className="btn-primary"
                disabled={modelsLoading || !visionProviderId || visionProviderMissing || contentAnalysisCandidates.length === 0 || analysisBusy !== null || analysisActive > 0}
                onClick={() => props.onAnalyzeContent(contentAnalysisCandidates.map((asset) => asset.id))}
                title="调用视觉模型识别真实画面；文件名已写明内容时可选择提取文件名描述"
              >{analysisBusy === '__all__' ? 'AI 分析中…' : analysisActive > 0 ? `AI 分析中 ${analysisDone}/${analysisTotal}` : `AI 画面分析（${contentAnalysisCandidates.length}）`}</button>
              <button
                type="button"
                className="btn-secondary"
                aria-label={allSelectableAssetsSelected ? '取消全选' : '一键全选'}
                disabled={selectableAssets === 0}
                onClick={props.onToggleSelectAllAssets}
              >{allSelectableAssetsSelected ? '取消全选' : '一键全选'}</button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setPrepOpen(true)}
              >画质与调色</button>
              <input
                ref={mediaFileInputRef}
                type="file"
                accept={VIDEO_FILE_ACCEPT}
                multiple
                aria-label="选择自定义视频素材"
                className="hidden"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.currentTarget.value = '';
                  if (files.length > 0 && !remoteImport) props.onImportFiles(files);
                }}
                disabled={remoteImport || !importEnabled}
              />
              <button
                type="button"
                className="btn-primary"
                disabled={importBusy || linkedImportBusy !== null || !importEnabled}
                onClick={() => {
                  if (remoteImport) void videoUpload?.choose().catch(() => undefined);
                  else mediaFileInputRef.current?.click();
                }}
              >{importBusy ? '导入中…' : '自定义导入素材'}</button>
              <button
                type="button"
                className="btn-secondary"
                title="为尚无内容分析的外部素材提取文件名，全程本地处理，不调用视觉模型"
                disabled={filenameCandidates.length === 0 || analysisBusy !== null || managedImporting || linkedImportBusy !== null || analysisActive > 0}
                onClick={() => props.onExtractFilenames(filenameCandidates.map((asset) => asset.id))}
              >{analysisBusy === '__filename__' ? '正在提取文件名…' : `提取文件名描述（${filenameCandidates.length}）`}</button>
              {desktopAvailable && (
                <>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={linkedImportBusy !== null || managedImporting}
                    onClick={() => void importLinked('files')}
                  >{linkedImportBusy === 'files'
                    ? linkedImportProgress ? `正在校验 ${linkedImportProgress.completed}/${linkedImportProgress.total}` : '准备校验…'
                    : '从本机选择原片（不复制）'}</button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={linkedImportBusy !== null || managedImporting}
                    onClick={() => void importLinked('folder')}
                  >{linkedImportBusy === 'folder'
                    ? linkedImportProgress ? `正在校验 ${linkedImportProgress.completed}/${linkedImportProgress.total}` : '准备校验…'
                    : '选择原片文件夹'}</button>
                </>
              )}
          </div>
        )}
        {!frozen && remoteImport && (
          <>
            <ControlledUploadHint controller={videoUpload!} className="mt-2" />
            <ControlledUploadProgress controller={videoUpload!} className="mt-2" />
          </>
        )}
        {linkedImportFeedback && (
          <p className="rounded-xl bg-surface-subtle px-3 py-2 text-xs text-ink-secondary" role="status" aria-live="polite">
            {linkedImportFeedback}
          </p>
        )}
        {frozen && (
          <div className={styles.groupPlain} aria-label="已锁定素材列表">
            <div className={styles.head}>
              <div><h3>已锁定素材 · {Object.keys(selectedAssets).length} 条</h3></div>
            </div>
            <div className={styles.materialGrid}>
              {Object.entries(selectedAssets).map(([assetId, selection]) => {
                const asset = prep.assets.find((item) => item.id === assetId);
                const exclusion = workspace?.exclusions.find((item) => item.assetId === assetId);
                const displayName = asset?.media.displayName || asset?.media.filename || `素材 ${assetId.slice(0, 8)}`;
                const lutName = selection.lutId ? luts.find((lut) => lut.id === selection.lutId)?.displayName : null;
                return (
                  <article key={assetId} className={styles.materialCard}>
                    <button
                      type="button"
                      className={`${styles.materialThumb} group text-left`}
                      aria-label={`播放锁定素材 ${displayName}`}
                      onClick={() => props.onPreviewFrozenAsset(assetId)}
                    >
                      {asset?.thumbnailUrl ? (
                        <>
                          <MediaThumbnail
                            src={asset.thumbnailUrl}
                            alt={`${displayName} 缩略图`}
                            className="transition group-hover:scale-[1.02]"
                          />
                          <span className={styles.thumbHover}>
                            <span className={styles.thumbPlay}>播放</span>
                          </span>
                        </>
                      ) : (
                        <span className="flex h-full w-full items-center justify-center text-xs text-ink-tertiary">缩略图暂不可用</span>
                      )}
                    </button>
                    <div className={styles.materialBody}>
                      <div className="flex items-start justify-between gap-2">
                        <p className={styles.materialName} title={displayName}>{displayName}</p>
                        <Tag tone={exclusion ? 'warn' : 'ok'}>{exclusion ? '已排除' : '已锁定'}</Tag>
                      </div>
                      <p className={styles.materialMeta}>
                        分析版本 {selection.analysisId.slice(0, 8)}
                        {lutName && <> · 调色 {lutName}</>}
                        {exclusion && <span className="block">已排除:{exclusion.reason || '未填写原因'}</span>}
                      </p>
                      {workspace && workspace.batch.controlState !== 'stopped' && (
                        <button
                          type="button"
                          className="btn-secondary h-8 px-3 text-xs"
                          disabled={phaseEBusy !== null}
                          onClick={() => props.onToggleAssetExclusion(assetId, !exclusion)}
                        >
                          {phaseEBusy === `exclude:${assetId}` ? '处理中…' : exclusion ? '恢复参与分配' : '从后续分配排除'}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}
        {!frozen && (
          <div className={styles.groupPlain} aria-label="素材列表">
          {assetCards.length > 0 ? (
            <div className={styles.materialGrid}>
              {assetCards.map((asset) => {
                const analysisTask = analysisTaskByAsset.get(asset.id);
                const assetAnalysisBusy = analysisBusy === asset.id
                  || analysisBusy === analysisTask?.id
                  || analysisBusy === '__all__';
                return (
                  <BatchAssetSelectionCard
                    key={asset.id}
                    asset={asset}
                    selected={selectedAssets[asset.id] !== undefined}
                    onSelectedChange={() => props.onToggleAsset(asset.id)}
                    luts={luts}
                    lutId={selectedAssets[asset.id]?.lutId ?? null}
                    onLutChange={(lutId) => props.onLutChange(asset.id, lutId)}
                    onRequestProxy={() => props.onRequestAssetProxy(asset.id)}
                    proxyState={assetProxyState(asset.id)}
                    proxyBusy={proxyBusyAssetId === asset.id}
                    analysisTask={analysisTask}
                    onAnalyzeContent={asset.analysisLevel !== 'content' && visionProviderId
                      ? () => props.onAnalyzeContent([asset.id])
                      : undefined}
                    onRetryAnalyze={analysisTask?.status === 'failed' ? () => props.onRetryAnalyze(analysisTask.id) : undefined}
                    onResync={props.onResync}
                    onRelocateLinkedSource={desktopAvailable
                      ? (sourceId) => void relocateLinked(asset.id, sourceId)
                      : undefined}
                    relocatingSourceId={linkedRelocateBusy?.startsWith(`${asset.id}:`) ? linkedRelocateBusy.slice(asset.id.length + 1) : null}
                    analyzeBusy={assetAnalysisBusy}
                    analysisDisabled={analysisBusy === '__filename__'}
                    onPreview={() => props.onPreviewAsset(asset)}
                    previewBadge={previewBadges[asset.id]}
                  />
                );
              })}
            </div>
          ) : (
            <div className={styles.empty}>暂无可用视频素材，请先导入自定义素材或在第 4 步完成视频生成。</div>
          )}
        </div>
        )}
      </section>

      {prepOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="batch-media-prep-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-media-scrim p-4"
        >
          <div className="max-h-[85vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-2xl bg-surface p-5 shadow-xl">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 id="batch-media-prep-title" className="font-semibold text-ink">画质与调色（进阶）</h3>
                <p className="mt-1 text-sm text-ink-secondary">调色滤镜与低清预览片；默认用不到，卡顿或需要调色时再打开。</p>
              </div>
              <button
                ref={prepCloseButtonRef}
                type="button"
                className="btn-secondary text-xs"
                aria-label="关闭画质与调色设置"
                onClick={() => setPrepOpen(false)}
              >关闭</button>
            </div>
            <div className="space-y-4">
              <div className="tile space-y-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-ink">调色滤镜（LUT）</p>
                    <p className="mt-0.5 text-[11px] text-ink-tertiary">预览为实时近似效果，以正式导出成片为准（正式渲染按冻结快照烘焙 LUT）。</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      ref={lutFileInputRef}
                      type="file"
                      accept=".cube"
                      aria-label="导入 LUT 文件"
                      className="hidden"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) props.onImportLutFile(file);
                      }}
                    />
                    <button
                      type="button"
                      className="btn-secondary text-xs"
                      disabled={lutImporting}
                      onClick={() => lutFileInputRef.current?.click()}
                    >{lutImporting ? '导入中…' : '导入 .cube LUT'}</button>
                  </div>
                </div>
                {luts.length === 0
                  ? <p className="text-xs text-ink-tertiary">尚未导入任何调色滤镜。</p>
                  : <ul className="space-y-2">
                    {luts.map((lut) => (
                      <li key={lut.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-subtle px-3 py-2 text-xs">
                        <span className="min-w-0 truncate text-ink-secondary">
                          {lut.displayName}{lut.status === 'archived' && <span className="ml-2 text-ink-tertiary">已归档</span>}
                        </span>
                        <span className="flex gap-2">
                          {lut.status === 'active'
                            ? <button type="button" className="text-ink-tertiary underline" onClick={() => props.onLutAction(lut.id, 'archive')}>归档</button>
                            : <>
                              <button type="button" className="text-ink-tertiary underline" onClick={() => props.onLutAction(lut.id, 'restore')}>恢复</button>
                              <button type="button" className="text-fail underline" onClick={() => props.onLutAction(lut.id, 'delete')}>清理</button>
                            </>}
                        </span>
                      </li>
                    ))}
                  </ul>}
              </div>

              <div className="tile space-y-3 p-4">
                <p className="text-sm font-medium text-ink">低清预览片</p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn-secondary text-xs"
                    disabled={proxyButtonsDisabled || Object.keys(selectedAssets).length === 0}
                    onClick={() => props.onRequestProxy(Object.keys(selectedAssets), null)}
                  >{proxyBatchBusy ? '请求中…' : '为选中素材生成低清预览片'}</button>
                  <button
                    type="button"
                    className="btn-secondary text-xs"
                    disabled={proxyButtonsDisabled}
                    onClick={() => props.onRequestProxy(undefined, null)}
                  >为当前批次全部素材生成低清预览片</button>
                </div>
                {!hasConfirmedVersion && <p className="text-xs text-ink-tertiary">批量请求按当前批次版本的素材池匹配；未确认输入时可在素材卡或预览播放器中单独生成（无需确认）。</p>}
                {proxyTasks.length > 0 && (() => {
                  const activeTasks = proxyTasks.filter((task) => task.status === 'queued' || task.status === 'running' || task.status === 'failed');
                  const finishedTasks = proxyTasks.filter((task) => task.status === 'succeeded' || task.status === 'cancelled');
                  const visibleTasks = showFinishedTasks ? proxyTasks : activeTasks;
                  // 任务目标指向稳定代理请求(proxy_request),经 requestId→assetId
                  // 映射显示素材名;会话外(刷新后)映射丢失时回退为「代理任务」。
                  const taskAssetLabel = (task: BatchTasksView['tasks'][number]): string => {
                    const assetId = proxyTaskAssetIds[task.targetId];
                    if (!assetId) return `代理任务 ${task.targetId.slice(0, 8)}`;
                    const asset = prep.assets.find((item) => item.id === assetId);
                    return asset?.media.displayName || asset?.media.filename || `素材 ${assetId.slice(0, 8)}`;
                  };
                  return (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-ink-secondary">
                          进行中 {activeTasks.length} 条{finishedTasks.length > 0 && ` · 已完成 ${finishedTasks.length} 条`}
                        </p>
                        <div className="flex items-center gap-3">
                          {finishedTasks.length > 0 && (
                            <button
                              type="button"
                              className="text-xs text-accent underline"
                              onClick={() => setShowFinishedTasks((value) => !value)}
                            >{showFinishedTasks ? '收起已完成' : `显示全部（${finishedTasks.length}）`}</button>
                          )}
                          {showFinishedTasks && visibleTasks.some((task) => task.status === 'succeeded' || task.status === 'cancelled') && (
                            <button
                              type="button"
                              className="text-xs text-ink-tertiary underline"
                              onClick={() => setShowFinishedTasks(false)}
                            >清除已完成</button>
                          )}
                        </div>
                      </div>
                      <ul className="space-y-1.5">
                        {visibleTasks.map((task) => {
                          const progress = task.progressJson as { phase?: string; percent?: number | null; description?: string } | null;
                          const percent = typeof progress?.percent === 'number' ? `${Math.round(progress.percent * 100)}%` : '';
                          const phaseLabel = progress?.phase ? TASK_PHASE_LABELS[progress.phase] : undefined;
                          const statusLabel = TASK_STATUS_LABELS[task.status] ?? task.status;
                          return (
                            <li key={task.id} className="flex items-center justify-between gap-3 rounded-xl bg-surface-subtle px-3 py-2 text-xs">
                              <span className="flex min-w-0 items-center gap-2">
                                <span className="shrink-0 truncate font-medium text-ink" title={taskAssetLabel(task)}>{taskAssetLabel(task)}</span>
                                {(phaseLabel || progress?.description) && (
                                  <span className="shrink-0 text-ink-tertiary">
                                    {phaseLabel || progress?.description}
                                    {percent ? ` ${percent}` : ''}
                                    {(task.attemptCount ?? 0) > 1 && ` · 第 ${task.attemptCount} 次尝试`}
                                  </span>
                                )}
                              </span>
                              <span className="flex shrink-0 items-center gap-2">
                                <span className={`rounded-full px-2 py-0.5 ${task.status === 'failed' ? 'bg-fail/10 text-fail' : task.status === 'succeeded' ? 'bg-ok/10 text-ok' : task.status === 'cancelled' ? 'bg-surface-subtle text-ink-tertiary' : 'bg-accent/10 text-accent'}`}>
                                  {statusLabel}
                                </span>
                                {task.status === 'failed' && (
                                  <button type="button" className="text-accent underline" onClick={() => props.onProxyRetry(task.id)}>重试</button>
                                )}
                                {(task.status === 'queued' || task.status === 'running') && (
                                  <button type="button" className="text-ink-tertiary underline" onClick={() => props.onProxyControl(task.id, 'pause')}>暂停</button>
                                )}
                                {task.status === 'queued' && (
                                  <button type="button" className="text-accent underline" onClick={() => props.onProxyControl(task.id, 'resume')}>继续</button>
                                )}
                                {(task.status === 'queued' || task.status === 'running') && (
                                  <button type="button" className="text-fail underline" onClick={() => props.onProxyControl(task.id, 'cancel')}>取消</button>
                                )}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })()}
              </div>

              <div className="tile space-y-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm font-medium text-ink">预览片缓存清理</p>
                  {cacheUsage && <span className="text-xs text-ink-tertiary">当前项目占用 {(cacheUsage.totalBytes / (1024 * 1024)).toFixed(1)}MB · {cacheUsage.count} 个文件</span>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn-secondary text-xs"
                    disabled={cleanupBusy !== null || Object.keys(selectedAssets).length === 0}
                    onClick={() => props.onCleanupProxies('selected')}
                  >{cleanupBusy === 'selected' ? '清理中…' : '清理选中素材预览片'}</button>
                  <button
                    type="button"
                    className="btn-secondary text-xs"
                    disabled={cleanupBusy !== null}
                    onClick={() => props.onCleanupProxies('project')}
                  >{cleanupBusy === 'project' ? '清理中…' : '清理当前项目预览片'}</button>
                </div>
                <p className="text-xs text-ink-tertiary">清理不影响原片、分析结果、批次快照和正式成片；清理后预览自动回退原片，可随时重新生成。正在使用中的文件会自动延后删除，不需要再次点击清理。</p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
