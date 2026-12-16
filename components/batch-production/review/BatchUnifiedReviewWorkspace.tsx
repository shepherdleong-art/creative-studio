'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BatchWorkspaceView } from '@/lib/batch-production/batch-workspace';
import { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_FRAMES } from '@/lib/media-core/render-contract';
import { audioClips } from '@/lib/media-core/audio-edit';
import type { OutputPresetId } from '@/lib/media-core/cover-types';
import type { BatchOutputClipEditResult, BatchOutputClipEditView, BatchOutputPoolAssetView } from '@/lib/batch-production/output-arrangement';
import type { SourceMonitorSession } from './BatchSourceMonitor';
import BatchReviewPoolDock from './BatchReviewPoolDock';
import BatchReviewPreviewDock from './BatchReviewPreviewDock';
import BatchReviewInspectorDock from './BatchReviewInspectorDock';
import BatchReviewTimelineDock from './BatchReviewTimelineDock';
import type { InspectorTab, SelectionTarget, TimelineTool, UnifiedFilmState } from './types';
import styles from './batch-unified-review.module.css';
import { subtitleSplitEdit } from './subtitle-edit';
import { createArrangementLoader } from './arrangement-loader';
import { batchReviewRevisions, type BatchReviewMemory } from './review-memory';
import type { StickerAssetChoice } from '@/components/mixcut/StickerPanel';
import type { BatchStickerPlaybackRequest } from '../BatchPackagingOverlay';
import BatchStickerCopyDialog, { type BatchStickerCopyDialogTarget } from './BatchStickerCopyDialog';
import type { BatchStickerMutationResult } from '@/lib/batch-production/sticker-copy';
import { advanceStickerCopyHistory, type EditHistoryEntry, type LocalRevisionChange, type ReviewHistoryEntry, type StickerCopyHistoryEntry } from './sticker-copy-history';
import type { BatchAutoLayoutCandidatePayload, BatchAutoLayoutCommandResult, BatchPackagingLayoutCommand } from '../BatchStickerPanel';
import {
  MAX_STICKER_INSTANCES,
  createManualPackagingSticker,
  planStickerFramesAtPlayhead,
  type PackagingStickerInstance,
} from '@/lib/media-core/packaging-stickers';
import { insertPackagingStickerAtTop, normalizePackagingStickerTracks } from '@/lib/media-core/packaging-sticker-timeline';

const FPS = FINAL_EDIT_FPS;
const INTRO_SEC = FINAL_EDIT_INTRO_FRAMES / FINAL_EDIT_FPS;
type ArrangementStatus = 'loading' | 'ready' | 'error';

/** 从编辑器数据视图派生后端 restore_arrangement 快照(只含可编辑字段)。 */
function buildRestoreSnapshot(view: BatchOutputClipEditView): Record<string, unknown> {
  return {
    clips: view.clips,
    packaging: view.packaging,
    ...(view.audio !== undefined ? { audio: view.audio } : {}),
    preserveGaps: view.preserveGaps === true,
    subtitleOverride: view.subtitleOverride,
    subtitleCues: view.subtitleCues,
    subtitleStyle: view.subtitleStyle,
    subtitleStyleOverride: view.subtitleStyleOverride,
    coverAssetId: view.coverAssetId,
    coverTimeUs: view.coverTimeUs,
    coverFraming: view.coverFraming,
    coverTitle: view.coverTitle,
    coverTitleOverride: view.coverTitleOverride,
    musicTrackId: view.music.trackId,
    musicGainDb: view.music.gainDb,
    musicFadeInSec: view.music.fadeInSec,
    musicFadeOutSec: view.music.fadeOutSec,
    narrationGainDb: view.narration.gainDb,
  };
}

export interface BatchUnifiedReviewWorkspaceProps {
  memory?: BatchReviewMemory;
  onAccessDenied?: () => void;
  active?: boolean;
  projectId: string;
  batchId: string;
  workspace: BatchWorkspaceView;
  outputPreset: OutputPresetId;
  selectedPlanIds: string[];
  onTogglePlan: (planId: string, checked: boolean) => void;
  onSelectAll: () => void;
  onReview: (decision: 'approved' | 'rework' | 'cancelled') => void;
  /** 按明确成片集合审核;预览区「确认这条」只作用于正在预览的那一条。 */
  onReviewPlans: (planIds: string[], decision: 'approved' | 'rework' | 'cancelled') => Promise<boolean>;
  onReallocate: (planId: string) => void;
  onRetryNarration: (taskId: string) => void;
  onRetryRender: (taskId: string) => void;
  /** Phase E 单条任务重试/重分配的进行中标记(`narration:<id>` / `render:<id>` / planId)。 */
  phaseEBusy: string | null;
  onOutputChanged?: () => void;
}

const DEFAULT_LEFT = 250;
const DEFAULT_RIGHT = 300;
const DEFAULT_UPPER_PCT = 100; // 默认把一条完整成片行之外的高度全部让给预览
const MIN_UPPER = 200;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export default function BatchUnifiedReviewWorkspace({
  memory,
  onAccessDenied,
  active = true,
  projectId,
  batchId,
  workspace,
  outputPreset,
  selectedPlanIds,
  onTogglePlan,
  onSelectAll,
  onReview,
  onReviewPlans,
  onReallocate,
  onRetryNarration,
  onRetryRender,
  phaseEBusy,
  onOutputChanged,
}: BatchUnifiedReviewWorkspaceProps) {
  const arrangementRevisions = useMemo(() => batchReviewRevisions(workspace), [workspace]);
  const memoryKey = JSON.stringify([projectId, batchId, workspace.batch.currentVersionId]);
  const [restored] = useState(() => memory?.read(memoryKey) ?? null);
  const initialArrangementSeedRef = useRef(restored
    ? { revisions: restored.revisions, planIds: Object.keys(restored.arrangements) }
    : undefined);
  const accessDeniedRef = useRef(onAccessDenied);
  useLayoutEffect(() => { accessDeniedRef.current = onAccessDenied; }, [onAccessDenied]);
  // Splitter panel sizes
  const [leftWidth, setLeftWidth] = useState<number | null>(restored?.leftWidth ?? null);
  const [rightWidth, setRightWidth] = useState<number | null>(restored?.rightWidth ?? null);
  const [upperHeightPct, setUpperHeightPct] = useState(restored?.upperHeightPct ?? DEFAULT_UPPER_PCT);
  const [resizing, setResizing] = useState<'left' | 'right' | 'top' | null>(null);

  const workbenchRef = useRef<HTMLDivElement>(null);
  const restoredGeometry = typeof window !== 'undefined' && restored?.geometry.viewportWidth === window.innerWidth
    && restored.geometry.viewportHeight === window.innerHeight ? restored.geometry : null;
  const [workbenchSize, setWorkbenchSize] = useState(restoredGeometry?.workbenchSize ?? { width: 1000, height: 694 });
  const [minimumTimelineHeight, setMinimumTimelineHeight] = useState(restoredGeometry?.minimumTimelineHeight ?? 320);
  useEffect(() => {
    const element = workbenchRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.borderBoxSize[0].inlineSize, height = entry.borderBoxSize[0].blockSize;
      setWorkbenchSize(current => current.width === width && current.height === height ? current : { width, height });
    });
    observer.observe(element);
    // 下限包含真实工具栏、标尺和一条完整成片行；窄窗口换行也计入，不能只留 240px。
    const timeline = element.querySelector<HTMLElement>('[aria-label="统一时间轴"]');
    const scroll = timeline?.querySelector<HTMLElement>(`.${styles.timelineScroll}`);
    const measureTimeline = () => {
      if (!timeline || !scroll) return;
      const row = scroll.querySelector<HTMLElement>(`.${styles.filmRow}`);
      const ruler = scroll.querySelector<HTMLElement>(`.${styles.rulerRow}`);
      if (!row || !ruler) return;
      const chrome = [...timeline.children].filter(child => child !== scroll)
        .reduce((height, child) => height + child.getBoundingClientRect().height, 0);
      // 横向滚动条与边框也占用可见高度，避免最后一条音轨差几像素。
      const scrollbar = Math.max(0, scroll.offsetHeight - scroll.clientHeight);
      setMinimumTimelineHeight(Math.ceil(chrome + row.getBoundingClientRect().height
        + ruler.getBoundingClientRect().height + scrollbar + 3));
    };
    const timelineObserver = new ResizeObserver(measureTimeline);
    if (timeline) for (const child of timeline.children) timelineObserver.observe(child);
    measureTimeline();
    return () => { observer.disconnect(); timelineObserver.disconnect(); };
  }, []);
  // Grid padding (16px) and gaps (8px each) are excluded from the usable tracks.
  const columnsWidth = workbenchSize.width - 32;
  const rowsHeight = Math.max(0, workbenchSize.height - 24);
  const minTimelineHeight = Math.min(minimumTimelineHeight, Math.max(0, rowsHeight - 160));
  const minUpperHeight = Math.min(MIN_UPPER, Math.max(0, rowsHeight - minTimelineHeight));
  // 宽窗口的新增空间也分给素材与属性；手动拖动后保留用户设定。
  const defaultLeft = clamp(columnsWidth * 0.26, DEFAULT_LEFT, 480);
  const defaultRight = clamp(columnsWidth * 0.2, DEFAULT_RIGHT, 380);
  const actualRight = clamp(rightWidth ?? defaultRight, 280, columnsWidth - 220 - 280);
  const actualLeft = clamp(leftWidth ?? defaultLeft, 220, columnsWidth - actualRight - 280);
  const upperHeight = clamp(rowsHeight * upperHeightPct / 100, minUpperHeight, rowsHeight - minTimelineHeight);

  // Playhead and playback
  const [playheadSec, setPlayheadSec] = useState(restored?.playheadSec ?? 0);

  // Tools & modes
  const [tool, setTool] = useState<TimelineTool>(restored?.tool ?? 'select');
  const [snapEnabled, setSnapEnabled] = useState(restored?.snapEnabled ?? true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(restored?.inspectorTab ?? 'subtitle');
  const [coverEditorOpen, setCoverEditorOpen] = useState(false);

  // Selection
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(() => restored?.selectedPlanId ?? workspace.cards[0]?.planId ?? null);
  const [selection, setSelection] = useState<SelectionTarget | null>(restored?.selection ?? null);
  const [focusedAssetId, setFocusedAssetId] = useState<string | null>(null);
  const [previewAsset, setPreviewAsset] = useState<BatchOutputPoolAssetView | null>(null);

  const [sourceSession, setSourceSession] = useState<SourceMonitorSession | null>(null);

  // Arrangements cache: planId -> BatchOutputClipEditView
  const [arrangementState, setArrangementState] = useState<{
    revisions: Record<string, string>;
    values: Record<string, BatchOutputClipEditView>;
  }>({
    revisions: restored?.revisions ?? {},
    values: restored?.arrangements ?? {},
  });
  const [arrangementStatus, setArrangementStatus] = useState<Record<string, ArrangementStatus>>(() => (
    Object.fromEntries(Object.keys(restored?.arrangements ?? {}).map(planId => [planId, 'ready' as const]))
  ));
  // 只保留当前工作区仍存在的成片。修订变化的成片先保留上一次可用画面，
  // 新详情到达后再原子替换；被撤权/软删的成片立即从投影中移除。
  const arrangements = useMemo<Record<string, BatchOutputClipEditView>>(() => {
    const currentPlans = new Set(workspace.cards.filter(card => card.versionId).map(card => card.planId));
    return Object.fromEntries(Object.entries(arrangementState.values)
      .filter(([planId]) => currentPlans.has(planId)));
  }, [arrangementState.values, workspace.cards]);
  // Eye visibility map: planId -> boolean (default true)
  const [eyeMap, setEyeMap] = useState<Record<string, boolean>>(restored?.eyeMap ?? {});
  const reviewPendingRef = useRef(false);
  const [reviewPending, setReviewPending] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  // Undo / Redo history:撤销/重做把快照整包回放到后端(restore_arrangement),
  // 由后端走正式修订/冲突门禁——前端本地状态不再作为"已保存"的事实来源。
  const [undoStack, setUndoStack] = useState<ReviewHistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<ReviewHistoryEntry[]>([]);
  const historyPendingRef = useRef(false);
  const [historyPending, setHistoryPending] = useState(false);
  const [stickerCopySourceId, setStickerCopySourceId] = useState<string | null>(null);
  const [draggedSticker, setDraggedSticker] = useState<{ planId: string; choice: StickerAssetChoice } | null>(null);
  const [stickerPlaybackRequest, setStickerPlaybackRequest] = useState<BatchStickerPlaybackRequest | null>(null);
  const stickerPlaybackRequestRef = useRef(0);
  const stickerClickOffsetsRef = useRef<Record<string, number>>({});
  const stickerAddBusyRef = useRef(new Set<string>());
  const selectedPlanIdRef = useRef<string | null>(null);
  useEffect(() => { selectedPlanIdRef.current = selectedPlanId; }, [selectedPlanId]);

  const arrangementLoaderRef = useRef<ReturnType<typeof createArrangementLoader<BatchOutputClipEditView>> | null>(null);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
    if (!active) return;
    return () => {
      activeRef.current = false;
      arrangementLoaderRef.current?.pause();
    };
  }, [active]);

  // 详情中的素材使用次数跨成片共享；实际内容变化时整体失效，进度轮询不失效。
  useLayoutEffect(() => {
    memory?.write(!historyPending
      ? { key: memoryKey, revisions: arrangementState.revisions, arrangements, playheadSec, selectedPlanId, selection,
          eyeMap, inspectorTab, tool, snapEnabled, leftWidth, rightWidth, upperHeightPct,
          geometry: { viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, workbenchSize, minimumTimelineHeight } }
      : null);
  }, [memory, memoryKey, historyPending, arrangementState.revisions, arrangements, playheadSec, selectedPlanId, selection, eyeMap, inspectorTab, tool, snapEnabled, leftWidth, rightWidth, upperHeightPct, workbenchSize, minimumTimelineHeight]);
  const arrangementTargetsRef = useRef({
    revisions: {} as Record<string, string>,
    plans: [] as string[],
    priority: [] as string[],
  });
  useEffect(() => {
    const loader = createArrangementLoader<BatchOutputClipEditView>({
      initial: initialArrangementSeedRef.current,
      load: async (planId, signal) => {
        setArrangementStatus(current => current[planId] === 'loading' ? current : { ...current, [planId]: 'loading' });
        try {
          const response = await fetch(
            `/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/${encodeURIComponent(planId)}/arrangement?projectId=${encodeURIComponent(projectId)}`,
            { cache: 'no-store', signal },
          );
          if (!response.ok) {
            if ([401, 403, 404].includes(response.status) && !signal.aborted) accessDeniedRef.current?.();
            throw new Error('读取成片安排失败');
          }
          return response.json() as Promise<BatchOutputClipEditView>;
        } catch (error) {
          if (!signal.aborted) {
            setArrangementStatus(current => ({ ...current, [planId]: 'error' }));
          }
          throw error;
        }
      },
      apply: (planId, data, revision) => {
        setArrangementState(current => ({
          revisions: { ...current.revisions, [planId]: revision },
          values: { ...current.values, [planId]: data },
        }));
        setArrangementStatus(current => ({ ...current, [planId]: 'ready' }));
      },
    });
    arrangementLoaderRef.current = loader;
    return () => { loader.dispose(); arrangementLoaderRef.current = null; };
  }, [batchId, projectId]);
  useEffect(() => {
    const targets = {
      revisions: arrangementRevisions,
      plans: workspace.cards.filter(card => card.versionId).map(card => card.planId),
      priority: [workspace.cards.find(card => eyeMap[card.planId] !== false)?.planId, selectedPlanId].filter((id): id is string => Boolean(id)),
    };
    arrangementTargetsRef.current = targets;
    if (active) arrangementLoaderRef.current?.update(targets.revisions, targets.plans, targets.priority);
  }, [active, arrangementRevisions, eyeMap, selectedPlanId, workspace.cards]);

  const loadAllArrangements = useCallback(async () => {
    if (!activeRef.current) return;
    const { revisions, plans, priority } = arrangementTargetsRef.current;
    arrangementLoaderRef.current?.update(revisions, plans, priority, true);
  }, []);

  const refreshFilmArrangement = useCallback(async (planId: string) => {
    const data = await arrangementLoaderRef.current?.refresh(planId) ?? null;
    // A successful edit can settle after this substep has unmounted. The outer
    // batch must still revalidate its revision rather than keep the old view.
    onOutputChanged?.();
    return data;
  }, [onOutputChanged]);

  const advanceLocalHistory = useCallback((changes: readonly LocalRevisionChange[]) => {
    setUndoStack((stack) => advanceStickerCopyHistory(stack, changes));
    setRedoStack((stack) => advanceStickerCopyHistory(stack, changes));
  }, []);

  // Submit an edit to a film's arrangement via REST API;成功后记录撤销历史
  const detailStatus = useCallback((planId: string): ArrangementStatus => {
    if (arrangementStatus[planId] === 'error') return 'error';
    return arrangementStatus[planId] === 'ready' && arrangementState.revisions[planId] === arrangementRevisions[planId]
      ? 'ready' : 'loading';
  }, [arrangementStatus, arrangementState.revisions, arrangementRevisions]);

  // 显示旧画面不代表允许写入。快捷键、弹窗回调、撤销和跨片操作共享同一个门禁。
  const editableView = useCallback((planId: string) => {
    const view = arrangements[planId];
    return detailStatus(planId) === 'ready' && view?.editable && view.outputVersionId ? view : null;
  }, [arrangements, detailStatus]);

  const handleMediaEdit = useCallback(
    async (planId: string, edit: Record<string, unknown>): Promise<boolean> => {
      const beforeView = editableView(planId);
      if (!beforeView || historyPendingRef.current) return false;
      historyPendingRef.current = true;
      setHistoryPending(true);
      try {
        const response = await fetch(
          `/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/${encodeURIComponent(planId)}/clips?projectId=${encodeURIComponent(projectId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...edit, projectId,
              expectedOutputVersionId: edit.expectedOutputVersionId ?? beforeView.outputVersionId,
              expectedEditRevision: edit.expectedEditRevision ?? beforeView.editRevision,
            }),
          }
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status)) accessDeniedRef.current?.();
          throw new Error(data.message || '编辑失败');
        }
        const { coverRebase, savedCoverBasis } = data as BatchOutputClipEditResult;
        const coverOnly = savedCoverBasis && !coverRebase && beforeView.packaging?.enabled
          && beforeView.packaging.stickers === undefined && beforeView.coverAssetId
          ? { basis: savedCoverBasis, revision: data.editRevision } : undefined;
        if (coverRebase && !data.changed) {
          await refreshFilmArrangement(planId);
          return true;
        }
        advanceLocalHistory([{ planId, outputVersionId: data.outputVersionId,
          beforeEditRevision: coverRebase?.beforeEditRevision ?? beforeView.editRevision, afterEditRevision: data.editRevision }]);
        const afterView = await refreshFilmArrangement(planId);
        // 首次贴纸也可能先于此次刷新返回。回放只提交本次保存的封面和原始修订，
        // 由服务端核对自动写入前后快照；其他窗口的编辑仍会得到 409。
        if (afterView && afterView.outputVersionId === data.outputVersionId
          && (afterView.editRevision === data.editRevision || (coverOnly && afterView.editRevision === data.editRevision + 1))) {
          setUndoStack((stack) => [
            ...stack.slice(-20),
            {
              kind: 'edit',
              planId, outputVersionId: data.outputVersionId, currentEditRevision: data.editRevision,
              ...(coverOnly ? { coverOnly } : {}),
              before: {
                ...buildRestoreSnapshot(beforeView),
                ...(coverRebase ? { packaging: coverRebase.packaging } : {}),
              },
              after: coverOnly ? { coverAssetId: edit.assetId, coverTimeUs: edit.timeUs,
                coverFraming: edit.framing ?? beforeView.coverFraming } : buildRestoreSnapshot(afterView),
            },
          ]);
          setRedoStack([]);
        }
        return true;
      } catch (err) {
        alert(err instanceof Error ? err.message : '操作失败');
        return false;
      } finally {
        historyPendingRef.current = false;
        setHistoryPending(false);
      }
    },
    [editableView, batchId, projectId, refreshFilmArrangement, advanceLocalHistory]
  );

  // 自动布局命令：服务端生成候选并经 CLS 预检后才落库；失败返回同一候选供不重抽重试。
  const handlePackagingLayoutCommand = useCallback(async (
    planId: string,
    type: BatchPackagingLayoutCommand,
    candidatePayload?: BatchAutoLayoutCandidatePayload,
  ): Promise<BatchAutoLayoutCommandResult> => {
    if (historyPendingRef.current) throw new Error('正在保存编辑，请稍后重试布局。');
    const beforeView = editableView(planId);
    if (!beforeView?.outputVersionId) throw new Error('成片尚未就绪，请刷新后重试');
    historyPendingRef.current = true;
    setHistoryPending(true);
    try {
    const response = await fetch(
      `/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/${encodeURIComponent(planId)}/clips?projectId=${encodeURIComponent(projectId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          type,
          candidatePayload,
          expectedEditRevision: beforeView.editRevision,
          expectedOutputVersionId: beforeView.outputVersionId,
        }),
      }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) accessDeniedRef.current?.();
      throw new Error(data.message || '自动布局失败');
    }
    if (data.status !== 'resolved') return data as BatchAutoLayoutCommandResult;
    advanceLocalHistory([{ planId, outputVersionId: data.outputVersionId,
      beforeEditRevision: beforeView.editRevision, afterEditRevision: data.editRevision }]);
    const afterView = await refreshFilmArrangement(planId);
    if (type !== 'revalidate_packaging_layout' && afterView
      && afterView.outputVersionId === data.outputVersionId && afterView.editRevision === data.editRevision) {
      setUndoStack((stack) => [...stack.slice(-20), {
        kind: 'edit',
        planId, outputVersionId: data.outputVersionId, currentEditRevision: data.editRevision,
        before: buildRestoreSnapshot(beforeView),
        after: buildRestoreSnapshot(afterView),
      }]);
      setRedoStack([]);
    }
    return data as BatchAutoLayoutCommandResult;
    } finally {
      historyPendingRef.current = false;
      setHistoryPending(false);
    }
  }, [editableView, batchId, projectId, refreshFilmArrangement, advanceLocalHistory]);

  // Replay a restore snapshot to the backend (undo/redo shared path)
  const postRestoreSnapshot = useCallback(
    async (entry: EditHistoryEntry, snapshot: Record<string, unknown>): Promise<EditHistoryEntry | 'conflict' | 'error'> => {
      const { planId, outputVersionId, currentEditRevision } = entry;
      const current = editableView(planId);
      if (!current) return 'error';
      const proof = entry.coverOnly?.revision === currentEditRevision ? entry.coverOnly.basis : undefined;
      if (current.outputVersionId !== outputVersionId
        || (current.editRevision !== currentEditRevision && !(proof && current.editRevision === currentEditRevision + 1))) return 'conflict';
      try {
        const response = await fetch(
          `/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/${encodeURIComponent(planId)}/clips?projectId=${encodeURIComponent(projectId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId,
              ...(entry.coverOnly ? {
                type: 'set_cover', assetId: snapshot.coverAssetId, timeUs: snapshot.coverTimeUs,
                framing: snapshot.coverFraming, expectedCoverEditBasis: proof,
              } : { type: 'restore_arrangement', snapshot }),
              expectedOutputVersionId: outputVersionId,
              expectedEditRevision: currentEditRevision,
            }),
          }
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status)) accessDeniedRef.current?.();
          if (response.status === 409 || data.code === 'conflict') return 'conflict';
          throw new Error(data.message || '撤销/重做失败');
        }
        if (current) advanceLocalHistory([{ planId, outputVersionId: data.outputVersionId,
          beforeEditRevision: current.editRevision, afterEditRevision: data.editRevision }]);
        await refreshFilmArrangement(planId);
        return { ...entry, currentEditRevision: data.editRevision,
          ...(entry.coverOnly && data.savedCoverBasis
            ? { coverOnly: { basis: data.savedCoverBasis, revision: data.editRevision } } : {}) };
      } catch (err) {
        alert(err instanceof Error ? err.message : '操作失败');
        return 'error';
      }
    },
    [editableView, batchId, projectId, refreshFilmArrangement, advanceLocalHistory]
  );

  const handleCopyStickers = useCallback(async (source: BatchStickerCopyDialogTarget, targets: BatchStickerCopyDialogTarget[], requestId: string) => {
    if (historyPendingRef.current) throw new Error('正在保存编辑，请稍后重试复制。');
    if (![source, ...targets].every(target => editableView(target.planId))) {
      throw new Error('成片安排正在更新，请在刷新完成后重试。');
    }
    historyPendingRef.current = true;
    setHistoryPending(true);
    try {
      const response = await fetch(`/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/sticker-copy?projectId=${encodeURIComponent(projectId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'copy', requestId, sourcePlanId: source.planId,
          expectedSourceOutputVersionId: source.expectedOutputVersionId, expectedSourceEditRevision: source.expectedEditRevision, targets }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) accessDeniedRef.current?.();
        await Promise.allSettled([source, ...targets].map(item => refreshFilmArrangement(item.planId)));
        throw new Error(data.message || '跨片贴纸复制失败');
      }
      const result = data as BatchStickerMutationResult;
      advanceLocalHistory(result.targets);
      const entry: StickerCopyHistoryEntry = {
        kind: 'sticker-copy',
        targets: result.targets.map((target) => ({
          planId: target.planId,
          outputVersionId: target.outputVersionId,
          currentEditRevision: target.afterEditRevision,
          before: target.before,
          after: target.after,
        })),
      };
      setUndoStack((stack) => [...stack.slice(-20), entry]);
      setRedoStack([]);
      await Promise.all(result.targets.map((target) => refreshFilmArrangement(target.planId)));
    } finally {
      historyPendingRef.current = false;
      setHistoryPending(false);
    }
  }, [editableView, batchId, projectId, refreshFilmArrangement, advanceLocalHistory]);

  const stickerCopyTargetsReady = useCallback((entry: StickerCopyHistoryEntry) => (
    entry.targets.every(target => editableView(target.planId))
  ), [editableView]);

  const postRestoreStickerCopy = useCallback(async (entry: StickerCopyHistoryEntry, side: 'before' | 'after'): Promise<
    { status: 'ok'; entry: StickerCopyHistoryEntry } | { status: 'conflict' | 'error' }
  > => {
    if (!stickerCopyTargetsReady(entry)) return { status: 'error' };
    try {
      const response = await fetch(`/api/batch-production/batches/${encodeURIComponent(batchId)}/outputs/sticker-copy?projectId=${encodeURIComponent(projectId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'restore',
          targets: entry.targets.map((target) => ({
            planId: target.planId,
            expectedOutputVersionId: target.outputVersionId,
            expectedEditRevision: target.currentEditRevision,
            snapshot: target[side],
          })),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) accessDeniedRef.current?.();
        if (data.code === 'conflict' || data.error === 'conflict') return { status: 'conflict' };
        throw new Error(data.message || '跨片贴纸撤销/重做失败');
      }
      const result = data as BatchStickerMutationResult;
      advanceLocalHistory(result.targets);
      const nextEntry: StickerCopyHistoryEntry = {
        ...entry,
        targets: entry.targets.map((target) => {
          const mutated = result.targets.find((item) => item.planId === target.planId);
          if (!mutated) throw new Error('跨片贴纸恢复结果缺少目标成片');
          return { ...target, currentEditRevision: mutated.afterEditRevision };
        }),
      };
      await Promise.all(result.targets.map((target) => refreshFilmArrangement(target.planId)));
      return { status: 'ok', entry: nextEntry };
    } catch (error) {
      alert(error instanceof Error ? error.message : '跨片贴纸撤销/重做失败');
      return { status: 'error' };
    }
  }, [stickerCopyTargetsReady, batchId, projectId, refreshFilmArrangement, advanceLocalHistory]);

  // Pool assets: aggregate from all loaded arrangements
  const poolAssets = useMemo(() => {
    const assetMap = new Map<string, BatchOutputPoolAssetView>();
    for (const view of Object.values(arrangements)) {
      if (!view?.poolAssets) continue;
      for (const asset of view.poolAssets) {
        if (!assetMap.has(asset.assetId)) {
          assetMap.set(asset.assetId, asset);
        } else {
          // Merge use counts
          const existing = assetMap.get(asset.assetId)!;
          const mergedCounts = { ...existing.useCountByPlanId, ...asset.useCountByPlanId };
          const mergedCoverPlans = Array.from(new Set([...existing.coverUsedByPlanIds, ...asset.coverUsedByPlanIds]));
          assetMap.set(asset.assetId, {
            ...existing,
            useCountByPlanId: mergedCounts,
            coverUsedByPlanIds: mergedCoverPlans,
          });
        }
      }
    }
    return Array.from(assetMap.values());
  }, [arrangements]);

  // Unified film states
  const films: UnifiedFilmState[] = useMemo(() => {
    return workspace.cards.map((card) => {
      const status = detailStatus(card.planId);
      const cachedArrangement = arrangements[card.planId] ?? null;
      // 新详情到达前保留当前播放器画面；但修订未确认时停止编辑，
      // 避免把旧修订的 expectedEditRevision 提交回服务端。
      const arrangement = cachedArrangement && status !== 'ready'
        ? { ...cachedArrangement, editable: false }
        : cachedArrangement;
      const lastClipEndSec = arrangement?.clips?.at(-1)?.timelineEndUs ? arrangement.clips.at(-1)!.timelineEndUs / 1e6 : 0;
      const narrationSec = arrangement?.narration?.durationUs ? arrangement.narration.durationUs / 1e6 : 0;
      const durationSec = Math.max(lastClipEndSec, narrationSec, 5);

      return {
        planId: card.planId,
        seq: card.seq,
        scriptTitle: card.scriptTitle || '未命名脚本',
        status: card.status,
        approved: card.approved,
        approvable: card.approvable,
        formalOutdated: card.formalOutdated,
        coverAttemptId: card.coverAttemptId,
        coverStatus: card.coverStatus,
        durationSec,
        arrangement,
        arrangementStatus: status,
        visible: eyeMap[card.planId] ?? true,
        warnings: card.warnings,
        sourceWarnings: arrangement?.sourceWarnings ?? card.sourceWarnings,
        sourceConflictAssetIds: arrangement?.sourceConflictAssetIds ?? card.sourceConflictAssetIds,
        sourceConflictGroups: arrangement ? arrangement.sourceConflictGroups : card.sourceConflictGroups,
        blockers: card.blockers,
        narrationTask: card.narrationTask,
        coverTask: card.coverTask,
        fullRenderTask: card.fullRenderTask,
        subtitleOverride: card.subtitleOverride,
      };
    });
  }, [workspace.cards, arrangements, detailStatus, eyeMap]);

  const latestFilmsRef = useRef(films);
  useEffect(() => { latestFilmsRef.current = films; }, [films]);

  const [coverPreviewRequest, setCoverPreviewRequest] = useState(0);

  // Preview film: the FIRST film in `films` where visible === true
  const previewFilm = useMemo(() => {
    if (inspectorTab === 'packaging') return films.find(f => f.planId === selectedPlanId) ?? films.find(f => f.visible) ?? null;
    return films.find((f) => f.visible) ?? null;
  }, [films, inspectorTab, selectedPlanId]);

  // Selected film for inspector
  const activeFilm = useMemo(() => {
    return films.find((f) => f.planId === selectedPlanId) ?? films[0] ?? null;
  }, [films, selectedPlanId]);
  const stickerCopySource = stickerCopySourceId ? films.find((film) => film.planId === stickerCopySourceId) ?? null : null;

  const handleSelectFilm = useCallback((planId: string) => {
    if (planId !== selectedPlanIdRef.current) setDraggedSticker(null);
    setSelection(null);
    setStickerPlaybackRequest(null);
    setSelectedPlanId(planId);
  }, []);

  const handleSelectSticker = useCallback((planId: string, stickerId: string, knownSticker?: PackagingStickerInstance) => {
    if (!stickerId) {
      setSelection((current) => current?.planId === planId && current.kind === 'sticker' ? null : current);
      setStickerPlaybackRequest((current) => current?.planId === planId ? null : current);
      return;
    }
    const sticker = knownSticker ?? arrangements[planId]?.packaging?.stickers?.find((item) => item.id === stickerId);
    if (!sticker) return;
    handleSelectFilm(planId);
    setPreviewAsset(null);
    setSourceSession(null);
    setSelection({ planId, kind: 'sticker', stickerId });
    setInspectorTab('packaging');
    const startSec = sticker.startFrame / FPS - INTRO_SEC;
    const endSec = sticker.endFrame / FPS - INTRO_SEC;
    if (selection?.planId !== planId || selection.kind !== 'sticker' || selection.stickerId !== stickerId || playheadSec < startSec || playheadSec >= endSec) {
      setPlayheadSec((startSec + endSec) / 2);
    }
  }, [arrangements, handleSelectFilm, playheadSec, selection]);

  const handleSelectTarget = useCallback((target: SelectionTarget | null) => {
    if (target?.kind === 'sticker' && target.stickerId) {
      handleSelectSticker(target.planId, target.stickerId);
      return;
    }
    if (target) handleSelectFilm(target.planId);
    setSelection(target);
    setStickerPlaybackRequest(null);
  }, [handleSelectFilm, handleSelectSticker]);

  const saveStickerInstances = useCallback(async (planId: string, nextStickers: PackagingStickerInstance[]) => {
    const view = arrangements[planId];
    if (!view?.packaging?.enabled || !view.editable) return false;
    return handleMediaEdit(planId, {
      type: 'set_packaging',
      config: { ...view.packaging, stickers: normalizePackagingStickerTracks(nextStickers) },
      expectedEditRevision: view.editRevision,
      expectedOutputVersionId: view.outputVersionId,
    });
  }, [arrangements, handleMediaEdit]);

  const handleDeleteSticker = useCallback(async (planId: string, stickerId: string) => {
    const stickers = arrangements[planId]?.packaging?.stickers ?? [];
    if (!stickers.some((sticker) => sticker.id === stickerId)) return false;
    const accepted = await saveStickerInstances(planId, stickers.filter((sticker) => sticker.id !== stickerId));
    if (accepted) {
      setSelection((current) => current?.planId === planId && current.kind === 'sticker' && current.stickerId === stickerId ? null : current);
      setStickerPlaybackRequest((current) => current?.planId === planId && current.stickerId === stickerId ? null : current);
    }
    return accepted;
  }, [arrangements, saveStickerInstances]);

  const handleAddSticker = useCallback(async (planId: string, choice: StickerAssetChoice, dropCenter?: { x: number; y: number }) => {
    const view = arrangements[planId];
    const config = view?.packaging;
    if (!view || !config?.enabled || !view.editable || stickerAddBusyRef.current.has(planId)) return;
    const stickers = config.stickers ?? [];
    if (stickers.length >= MAX_STICKER_INSTANCES) return;
    const bodyFrames = Math.floor(Math.max(view.visualDurationUs, view.narration.durationUs ?? 0) / 1e6 * FPS + 1e-6);
    const placement = planStickerFramesAtPlayhead(playheadSec + INTRO_SEC, bodyFrames);
    if (!placement) return;
    const scopeKey = `${planId}:${view.outputVersionId ?? ''}`;
    const sequence = stickerClickOffsetsRef.current[scopeKey] ?? 0;
    if (!dropCenter) stickerClickOffsetsRef.current[scopeKey] = sequence + 1;
    const offsets = [[0, 0], [-3, 2], [3, -2], [-2, -3], [2, 3]] as const;
    const offset = offsets[sequence % offsets.length];
    const center = dropCenter ?? { x: 50 + offset[0], y: 50 + offset[1] };
    const stickerId = `s_${crypto.randomUUID()}`;
    const sticker = createManualPackagingSticker({
      id: stickerId,
      assetId: choice.asset.id,
      styleMode: choice.styleMode,
      fixedStyle: choice.fixedStyle,
      startFrame: placement.startFrame,
      endFrame: placement.endFrame,
      centerXPct: center.x,
      centerYPct: center.y,
      animation: config.stickerDefaults?.animation ?? 'follow-template',
    });
    stickerAddBusyRef.current.add(planId);
    try {
      if (await saveStickerInstances(planId, insertPackagingStickerAtTop(stickers, sticker))
        && selectedPlanIdRef.current === planId) {
        handleSelectSticker(planId, stickerId, sticker);
      }
    } finally {
      stickerAddBusyRef.current.delete(planId);
    }
  }, [arrangements, handleSelectSticker, playheadSec, saveStickerInstances]);

  const handlePlaySticker = useCallback((planId: string, stickerId: string) => {
    if (selectedPlanIdRef.current !== planId || !arrangements[planId]?.packaging?.stickers?.some((sticker) => sticker.id === stickerId)) return;
    handleSelectSticker(planId, stickerId);
    setStickerPlaybackRequest({ requestId: ++stickerPlaybackRequestRef.current, planId, stickerId });
  }, [arrangements, handleSelectSticker]);

  const handleDropSticker = useCallback((choice: StickerAssetChoice, center: { x: number; y: number }) => {
    const planId = draggedSticker?.planId;
    setDraggedSticker(null);
    if (planId) void handleAddSticker(planId, choice, center);
  }, [draggedSticker, handleAddSticker]);

  // Toggle eye visibility for a film
  const handleToggleEye = useCallback((planId: string) => {
    setEyeMap((curr) => ({
      ...curr,
      [planId]: !(curr[planId] ?? true),
    }));
  }, []);

  const handleToggleReview = async (planId: string, currentApproved: boolean) => {
    if (reviewPendingRef.current || phaseEBusy !== null) return;
    reviewPendingRef.current = true;
    setReviewPending(true);
    setReviewError(null);
    try {
      const saved = await onReviewPlans([planId], currentApproved ? 'cancelled' : 'approved');
      if (!saved) {
        setReviewError('审核未保存，请查看页面上方提示后重试。');
        return;
      }
      if (currentApproved) return;
      // 只在本次单条确认成功后推进；不改变多选导出集合或其他行的眼睛。
      setEyeMap((current) => ({ ...current, [planId]: false }));
      const nextFilm = latestFilmsRef.current.find((film) => film.planId !== planId && film.visible);
      setSelectedPlanId(nextFilm?.planId ?? planId);
      setSelection(null);
      setPreviewAsset(null);
      setPlayheadSec(0);
    } catch {
      setReviewError('审核未保存，请重试。');
    } finally {
      reviewPendingRef.current = false;
      setReviewPending(false);
    }
  };

  // Splitter pointer drag handlers
  const handleSplitterPointerDown = (type: 'left' | 'right' | 'top', e: React.PointerEvent) => {
    e.preventDefault();
    setResizing(type);

    const startX = e.clientX;
    const startY = e.clientY;
    const initLeft = actualLeft;
    const initRight = actualRight;
    const initUpper = upperHeight;

    const onMove = (moveEvent: PointerEvent) => {
      if (type === 'left') {
        const delta = moveEvent.clientX - startX;
        setLeftWidth(clamp(initLeft + delta, 220, columnsWidth - actualRight - 280));
      } else if (type === 'right') {
        const delta = startX - moveEvent.clientX;
        setRightWidth(clamp(initRight + delta, 280, columnsWidth - actualLeft - 280));
      } else if (type === 'top') {
        const deltaY = moveEvent.clientY - startY;
        setUpperHeightPct(clamp(initUpper + deltaY, minUpperHeight, rowsHeight - minTimelineHeight) / rowsHeight * 100);
      }
    };

    const onUp = () => {
      setResizing(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  // Undo / Redo:把编辑前(后)快照回放到后端,由后端完成正式修订与审核清理;
  // 冲突(期间发生了更新的正式编辑)时不覆盖新修订,历史整体作废。
  const handleUndo = useCallback(async () => {
    if (historyPendingRef.current) return;
    const entry = undoStack[undoStack.length - 1];
    if (!entry) return;
    historyPendingRef.current = true;
    setHistoryPending(true);
    try {
      if (entry.kind === 'sticker-copy') {
        const outcome = await postRestoreStickerCopy(entry, 'before');
        if (outcome.status === 'ok') {
          setUndoStack((stack) => stack.slice(0, -1));
          setRedoStack((stack) => [...stack, outcome.entry]);
        } else if (outcome.status === 'conflict') {
          setUndoStack([]);
          setRedoStack([]);
          alert('这次跨片复制涉及更新的正式编辑，整体撤销已被拒绝，历史已重置。');
        }
        return;
      }
      const outcome = await postRestoreSnapshot(entry, entry.before);
      if (typeof outcome === 'object') {
        setUndoStack((s) => s.slice(0, -1));
        setRedoStack((s) => [...s, outcome]);
      } else if (outcome === 'conflict') {
        setUndoStack([]);
        setRedoStack([]);
        alert('这条成片已有更新的正式编辑，撤销被拒绝。已按最新状态刷新，历史已重置。');
      }
    } finally {
      historyPendingRef.current = false;
      setHistoryPending(false);
    }
  }, [undoStack, postRestoreSnapshot, postRestoreStickerCopy]);

  const handleRedo = useCallback(async () => {
    if (historyPendingRef.current) return;
    const entry = redoStack[redoStack.length - 1];
    if (!entry) return;
    historyPendingRef.current = true;
    setHistoryPending(true);
    try {
      if (entry.kind === 'sticker-copy') {
        const outcome = await postRestoreStickerCopy(entry, 'after');
        if (outcome.status === 'ok') {
          setRedoStack((stack) => stack.slice(0, -1));
          setUndoStack((stack) => [...stack, outcome.entry]);
        } else if (outcome.status === 'conflict') {
          setUndoStack([]);
          setRedoStack([]);
          alert('这次跨片复制涉及更新的正式编辑，整体重做已被拒绝，历史已重置。');
        }
        return;
      }
      const outcome = await postRestoreSnapshot(entry, entry.after);
      if (typeof outcome === 'object') {
        setRedoStack((s) => s.slice(0, -1));
        setUndoStack((s) => [...s, outcome]);
      } else if (outcome === 'conflict') {
        setUndoStack([]);
        setRedoStack([]);
        alert('这条成片已有更新的正式编辑，重做被拒绝。已按最新状态刷新，历史已重置。');
      }
    } finally {
      historyPendingRef.current = false;
      setHistoryPending(false);
    }
  }, [redoStack, postRestoreSnapshot, postRestoreStickerCopy]);

  // Global Keyboard Shortcuts (PRD T-06)
  useEffect(() => {
    if (!active) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (coverEditorOpen || sourceSession || stickerCopySourceId || e.defaultPrevented || e.isComposing) return;
      // Ignore if focus is in input / textarea
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (
        target &&
        (target.closest('[role="dialog"], dialog') ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        // Space triggers play/pause in BatchTimelinePreview
        const playBtn = document.querySelector<HTMLButtonElement>('[data-toggle-play]');
        playBtn?.click();
      } else if (e.key === 'v' || e.key === 'V') {
        setTool('select');
      } else if (e.key === 'b' || e.key === 'B') {
        if (e.metaKey || e.ctrlKey) {
          // Split at playhead(视频或选中的音频片段)
          e.preventDefault();
          if (selectedPlanId) {
            const film = films.find((f) => f.planId === selectedPlanId);
            if (!film?.arrangement?.editable || selection?.planId !== selectedPlanId) return;
            if (selection?.kind === 'clip' && selection.clipId) {
              const clip = film?.arrangement?.clips.find((c) => c.clipId === selection.clipId);
              if (clip) {
                const offsetUs = Math.round((playheadSec - clip.timelineStartUs / 1e6) * 1e6);
                if (offsetUs >= 500_000 && clip.sourceEndUs - clip.sourceStartUs - offsetUs >= 500_000) {
                  void handleMediaEdit(selectedPlanId, {
                    type: 'split',
                    clipId: clip.clipId,
                    offsetUs,
                  });
                }
              }
            } else if (selection?.kind === 'subtitle' && selection.cueId && film?.arrangement?.editable) {
              const cue = film.arrangement.subtitleCues.find(c => c.id === selection.cueId);
              const edit = cue ? subtitleSplitEdit(cue, Math.round(playheadSec * 1e6)) : null;
              if (edit) void handleMediaEdit(selectedPlanId, edit);
            } else if (selection?.kind === 'audio' && selection.track && selection.clipId && film?.arrangement) {
              const trackClips = audioClips(
                { audio: film.arrangement.audio },
                selection.track,
                film.arrangement.narration?.durationUs ?? film.durationSec * 1e6
              );
              const audioClip = trackClips.find((c) => c.id === selection.clipId);
              const atUs = Math.round(playheadSec * 1e6);
              if (audioClip && atUs - audioClip.timelineStartUs >= 500_000 && audioClip.timelineEndUs - atUs >= 500_000) {
                void handleMediaEdit(selectedPlanId, {
                  type: 'split_audio_clip',
                  track: selection.track,
                  clipId: audioClip.id,
                  atUs,
                });
              }
            }
          }
        } else {
          setTool('split');
        }
      } else if (e.key === 'n' || e.key === 'N') {
        setSnapEnabled((s) => !s);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedPlanId && selection?.planId === selectedPlanId) {
          if (!films.find(f => f.planId === selectedPlanId)?.arrangement?.editable) return;
          if (selection.kind === 'sticker' && selection.stickerId) {
            e.preventDefault();
            void handleDeleteSticker(selectedPlanId, selection.stickerId);
          } else if (selection.kind === 'clip' && selection.clipId) {
            e.preventDefault();
            void handleMediaEdit(selectedPlanId, { type: 'delete', clipId: selection.clipId });
            setSelection(null);
          } else if (selection.kind === 'subtitle' && selection.cueId) {
            e.preventDefault();
            void handleMediaEdit(selectedPlanId, { type: 'delete_subtitle_cue', cueId: selection.cueId });
            setSelection(null);
          } else if (selection.kind === 'audio' && selection.track && selection.clipId) {
            e.preventDefault();
            void handleMediaEdit(selectedPlanId, {
              type: 'delete_audio_clip',
              track: selection.track,
              clipId: selection.clipId,
            });
            setSelection(null);
          }
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const step = e.shiftKey ? 10 / FPS : 1 / FPS;
        setPlayheadSec((t) => Math.max(0, t - step));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? 10 / FPS : 1 / FPS;
        setPlayheadSec((t) => t + step);
      } else if (e.key === 'Escape') {
        setPreviewAsset(null);
        setFocusedAssetId(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, coverEditorOpen, sourceSession, stickerCopySourceId, selection, selectedPlanId, films, playheadSec, handleMediaEdit, handleDeleteSticker, handleUndo, handleRedo]);

  const canRestoreHistory = (entry: ReviewHistoryEntry | undefined) => !historyPending && !!entry
    && (entry.kind === 'sticker-copy' ? stickerCopyTargetsReady(entry) : !!editableView(entry.planId));
  const approvedCount = films.filter((f) => f.approved).length;

  // v14 时间轴行筛选:全部 / 待检查 / 已确认 / 区间重复(只影响行展示,不改数据与眼睛)
  const [rowFilter, setRowFilter] = useState<'all' | 'pending' | 'approved' | 'overlap'>('all');

  // v14「显示全部轨道」:一键恢复所有眼睛可见性
  const handleShowAll = useCallback(() => {
    setEyeMap((curr) => {
      const next = { ...curr };
      for (const card of workspace.cards) next[card.planId] = true;
      return next;
    });
  }, [workspace.cards]);

  return (
    <div className={styles.reviewContainer}>
      {/* 导出统一在第 4 步进行；检查页只保留审核数量。 */}
      <header className={styles.reviewHeader}>
        <div className="flex min-w-0 items-baseline gap-3">
          <h2 className="shrink-0 text-sm font-semibold text-ink">批量剪辑 · 统一审片</h2>
          <p className="truncate text-xs text-ink-secondary hidden lg:inline">
            拖动分隔线调整各区大小，双击恢复默认。共用播放头，只播放最上层可见成片。
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          <div className="flex items-center gap-1 text-xs text-ink-secondary">
            <span>已确认</span>
            <strong className="text-sm font-semibold text-ink">{approvedCount}</strong>
            <span>/ {films.length}</span>
          </div>

        </div>
      </header>

      {/* Main 4-zone Workbench */}
      <div
        ref={workbenchRef}
        className={styles.reviewWorkbench}
        style={{
          gridTemplateColumns: `${actualLeft}px minmax(280px, 1fr) ${actualRight}px`,
          gridTemplateRows: `${upperHeight}px minmax(${minTimelineHeight}px, 1fr)`,
        }}
      >
        {/* Zone 1: Material Pool Dock (Upper Left) */}
        <div style={{ gridColumn: 1, gridRow: 1 }} className="min-h-0 min-w-0">
          <BatchReviewPoolDock
            projectId={projectId}
            batchId={batchId}
            selectedPlanId={selectedPlanId}
            poolAssets={poolAssets}
            focusedAssetId={focusedAssetId}
            onSelectFocusedAsset={setFocusedAssetId}
            onPreviewAsset={(asset) => { setSourceSession(null); setPreviewAsset(asset); }}
            onAssetImported={loadAllArrangements}
          />
        </div>

        {/* Zone 2: Video Preview Dock (Upper Middle) */}
        <div style={{ gridColumn: 2, gridRow: 1 }} className="min-h-0 min-w-0">
          <BatchReviewPreviewDock
            active={active}
            projectId={projectId}
            batchId={batchId}
            outputPreset={outputPreset}
            previewFilm={previewFilm}
            previewAsset={sourceSession?.asset ?? previewAsset}
            sourceSession={sourceSession}
            onSourceApply={handleMediaEdit}
            arrangementStatus={previewFilm?.arrangementStatus}
            onRetryArrangement={previewFilm ? () => { void refreshFilmArrangement(previewFilm.planId); } : undefined}
            packagingEditable={inspectorTab === 'packaging' && !historyPending}
            coverPreviewRequest={coverPreviewRequest}
            onClearPreviewAsset={() => { setPreviewAsset(null); setSourceSession(null); }}
            playheadSec={playheadSec}
            onSeek={setPlayheadSec}
            poolAssets={poolAssets}
            onToggleReview={handleToggleReview}
            reviewBusy={reviewPending || phaseEBusy !== null}
            reviewError={reviewError}
            selectedStickerId={selection?.kind === 'sticker' && selection.planId === previewFilm?.planId ? selection.stickerId ?? '' : ''}
            snapEnabled={snapEnabled}
            onSelectSticker={handleSelectSticker}
            onDeleteSticker={(planId, stickerId) => { void handleDeleteSticker(planId, stickerId); }}
            onStickerExit={(planId) => handleSelectSticker(planId, '')}
            stickerPlaybackRequest={stickerPlaybackRequest}
            draggedStickerChoice={draggedSticker && draggedSticker.planId === previewFilm?.planId ? draggedSticker.choice : null}
            onDropSticker={handleDropSticker}
          />
        </div>

        {/* Zone 3: Inspector Dock (Right, spanning rows 1 & 2) */}
        <div style={{ gridColumn: 3, gridRow: '1 / 3' }} className="min-h-0 min-w-0">
          <BatchReviewInspectorDock
            active={active}
            commandPending={historyPending}
            onAddSticker={handleAddSticker}
            onStickerDragStart={(planId, choice) => setDraggedSticker({ planId, choice })}
            onStickerDragEnd={() => setDraggedSticker(null)}
            onPlaySticker={handlePlaySticker}
            onCopyStickers={setStickerCopySourceId}
            onJumpToCover={planId => { setSelectedPlanId(planId); setPreviewAsset(null); setSourceSession(null); setPlayheadSec(-10 / 24); setCoverPreviewRequest(value => value + 1); }}
            projectId={projectId}
            batchId={batchId}
            outputPreset={outputPreset}
            film={activeFilm}
            selection={selection}
            inspectorTab={inspectorTab}
            coverEditorOpen={coverEditorOpen}
            onOpenCoverEditor={() => {
              setPreviewAsset(null); setSourceSession(null); setPlayheadSec(-10 / 24);
              setCoverPreviewRequest(value => value + 1); setCoverEditorOpen(true);
            }}
            onCloseCoverEditor={() => setCoverEditorOpen(false)}
            onTabChange={setInspectorTab}
            poolAssets={poolAssets}
            onMediaEdit={handleMediaEdit}
            onLayoutCommand={handlePackagingLayoutCommand}
            onRefreshFilm={async (planId) => {
              await refreshFilmArrangement(planId);
            }}
          />
        </div>

        {/* Zone 4: Unified Timeline Dock (Bottom, spanning columns 1 & 2) */}
        <div style={{ gridColumn: '1 / 3', gridRow: 2 }} className="min-h-0 min-w-0">
          <BatchReviewTimelineDock
            projectId={projectId}
            batchId={batchId}
            films={films}
            selectedPlanId={selectedPlanId}
            onSelectFilm={handleSelectFilm}
            selection={selection}
            onSelectTarget={handleSelectTarget}
            focusedAssetId={focusedAssetId}
            onSelectFocusedAsset={setFocusedAssetId}
            playheadSec={playheadSec}
            onSeek={setPlayheadSec}
            tool={tool}
            onToolChange={setTool}
            snapEnabled={snapEnabled}
            onToggleSnap={() => setSnapEnabled((s) => !s)}
            onUndo={handleUndo}
            onRedo={handleRedo}
            canUndo={canRestoreHistory(undoStack.at(-1))}
            canRedo={canRestoreHistory(redoStack.at(-1))}
            poolAssets={poolAssets}
            onToggleEye={handleToggleEye}
            onTogglePlanSelect={(planId, checked) => onTogglePlan(planId, checked)}
            selectedPlanIds={selectedPlanIds}
            onSelectAll={onSelectAll}
            onReview={onReview}
            rowFilter={rowFilter}
            onRowFilterChange={setRowFilter}
            onShowAll={handleShowAll}
            batchControlState={workspace.batch.controlState}
            phaseEBusy={phaseEBusy}
            onReallocate={onReallocate}
            onRetryNarration={onRetryNarration}
            onRetryRender={onRetryRender}
            onMediaEdit={handleMediaEdit}
            onStickersChange={saveStickerInstances}
            onDeleteSticker={handleDeleteSticker}
            onRefreshFilm={async (planId) => {
              await refreshFilmArrangement(planId);
            }}
            onOpenSource={(planId, clipId) => {
              const view = arrangements[planId];
              const clip = view?.clips.find(item => item.clipId === clipId);
              const asset = clip && poolAssets.find(item => item.assetId === clip.assetId);
              if (!view || !asset) return;
              setSelectedPlanId(planId); setSelection({ planId, kind: 'clip', clipId });
              setPreviewAsset(null); setSourceSession({ view: structuredClone(view), clipId, asset });
            }}
            onOpenCoverEditor={(planId) => {
              setSelectedPlanId(planId);
              setInspectorTab('cover');
              setPreviewAsset(null); setSourceSession(null); setPlayheadSec(-10 / 24);
              setCoverPreviewRequest(value => value + 1);
              setCoverEditorOpen(true);
            }}
          />
        </div>

        {active && stickerCopySource && <BatchStickerCopyDialog
          key={stickerCopySource.planId}
          source={stickerCopySource}
          films={films}
          initialSelectedPlanIds={selectedPlanIds}
          onClose={() => setStickerCopySourceId(null)}
          onConfirm={handleCopyStickers}
        />}

        {/* Left Splitter */}
        <div
          tabIndex={0}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整素材池宽度"
          aria-valuemin={220}
          aria-valuemax={columnsWidth - actualRight - 280}
          aria-valuenow={actualLeft}
          className={`${styles.splitter} ${styles.splitterCol} ${resizing === 'left' ? styles.splitterDragging : ''}`}
          style={{ left: actualLeft + 8, height: upperHeight }}
          onPointerDown={(e) => handleSplitterPointerDown('left', e)}
          onDoubleClick={() => setLeftWidth(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); setLeftWidth(clamp(actualLeft - 12, 220, columnsWidth - actualRight - 280)); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); setLeftWidth(clamp(actualLeft + 12, 220, columnsWidth - actualRight - 280)); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setLeftWidth(null); }
          }}
        />

        {/* Right Splitter */}
        <div
          tabIndex={0}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整属性检查器宽度"
          aria-valuemin={280}
          aria-valuemax={columnsWidth - actualLeft - 280}
          aria-valuenow={actualRight}
          className={`${styles.splitter} ${styles.splitterCol} ${resizing === 'right' ? styles.splitterDragging : ''}`}
          style={{ right: actualRight + 8, top: 8, bottom: 8 }}
          onPointerDown={(e) => handleSplitterPointerDown('right', e)}
          onDoubleClick={() => setRightWidth(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); setRightWidth(clamp(actualRight + 12, 280, columnsWidth - actualLeft - 280)); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); setRightWidth(clamp(actualRight - 12, 280, columnsWidth - actualLeft - 280)); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setRightWidth(null); }
          }}
        />

        {/* Top Horizontal Splitter */}
        <div
          tabIndex={0}
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整上下区域比例"
          aria-valuemin={Math.round(minUpperHeight / rowsHeight * 100)}
          aria-valuemax={Math.round((rowsHeight - minTimelineHeight) / rowsHeight * 100)}
          aria-valuenow={Math.round(upperHeight / rowsHeight * 100)}
          className={`${styles.splitter} ${styles.splitterRow} ${resizing === 'top' ? styles.splitterDragging : ''}`}
          style={{
            top: upperHeight + 8,
            width: `calc(100% - ${actualRight + 24}px)`,
          }}
          onPointerDown={(e) => handleSplitterPointerDown('top', e)}
          onDoubleClick={() => setUpperHeightPct(DEFAULT_UPPER_PCT)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); setUpperHeightPct(clamp(upperHeight - 16, minUpperHeight, rowsHeight - minTimelineHeight) / rowsHeight * 100); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); setUpperHeightPct(clamp(upperHeight + 16, minUpperHeight, rowsHeight - minTimelineHeight) / rowsHeight * 100); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setUpperHeightPct(DEFAULT_UPPER_PCT); }
          }}
        />
      </div>

    </div>
  );
}
