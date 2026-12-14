'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { syncPackagingPreviewText, usePackagingPreviewGeometry } from '@/components/packaging/usePackagingPreviewGeometry';
import { Icon } from '@/components/ui/Icon';
import { Dialog } from '@/components/ui/Dialog';
import { FinalEditPreview } from '@/components/final-edit/FinalEditPreview';
import { StyleEditor } from '@/components/final-edit/FinalEditInspector';
import { drawText, textStyleFont } from '@/components/final-edit/text-canvas-renderer';
import type { GroupCommandInput, VariantCommandInput } from '@/components/final-edit/command-types';
import { drawFramedImage } from '@/lib/final-edit/cover-framing';
import { timelineGaps } from '@/lib/final-edit/domain';
import { hasLegacyAutomaticSubtitleCuesToNormalize } from '@/lib/final-edit/subtitle-cue-normalize';
import { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_FRAMES, FINAL_EDIT_MIN_CLIP_FRAMES, OUTPUT_PRESETS, type CoverEditorDraft, type FinalEditAssetView, type FinalEditGroupView, type FinalEditVariantView, type TimelineClip } from '@/lib/final-edit/types';
import { NARRATION_GAIN_DB_DEFAULT } from '@/lib/media-core/audio-gain';
import type { FinalEditPackagingConfig, PackagingLayoutsPatch, PackagingPointLayout, PackagingVars } from '@/lib/final-edit/packaging-vars';
import type { PointCue } from '@/lib/final-edit/packaging-cues';
import {
  createPackagingPreviewTiming,
  markPackagingPreviewFirstPaint,
  markPackagingPreviewLayoutStable,
  mergePackagingPreviewConfig,
  packagingLayoutNeedsRevalidation,
  packagingPreviewConfigMatches,
  packagingPreviewStructureKey,
  packagingPreviewTextKey,
  type PackagingPreviewOptimistic,
  type PackagingPreviewTiming,
  type PackagingPreviewTimingKind,
} from '@/lib/media-core/packaging-preview-state';
import { MATERIAL_DRAG_TYPE, MixcutTimeline } from './MixcutTimeline';
import { NarrationPlaybackRateControl } from './NarrationPlaybackRateControl';
import { NarrationGainControl } from './NarrationGainControl';
import { TrimEditor } from './TrimEditor';
import { VideoPlaybackRateControl } from '@/components/mixcut/VideoPlaybackRateControl';
import { ClipFramingControl } from './ClipFramingControl';
import { CoverEditorDrawer, hasUsableMaterialFile as materialEditable } from './CoverEditorDrawer';
import { preloadSystemFonts, ensureServerFontLoaded } from '@/components/system-fonts';
import { useBrowserPreviewRecovery } from '@/components/media/use-browser-preview-recovery';
import { BgmCard, type BgmImportUiResult } from './BgmCard';
import { PackagingCard, type PackagingCardTab, type PackagingPreviewData } from './PackagingCard';
import { StickerPanel, type StickerAssetChoice } from './StickerPanel';
import {
  DEFAULT_PACKAGING_STICKER_DEFAULTS,
  MAX_STICKER_INSTANCES,
  STICKER_AUTO_MIN_BODY_FRAMES,
  applyPackagingStickerEdit,
  createManualPackagingSticker,
  planStickerFramesAtPlayhead,
  type PackagingStickerEditPatch,
  type PackagingStickerInstance,
  type StickerAnimation,
} from '@/lib/media-core/packaging-stickers';
import {
  insertPackagingStickerAtTop,
  normalizePackagingStickerTracks,
} from '@/lib/media-core/packaging-sticker-timeline';
import { PackagingTextEditPopover } from '@/components/packaging/PackagingTextEditor';
import { installStickerBridgeCallbacks } from '@/components/packaging/sticker-bridge-callbacks';
import { PackagingOverlaySync } from './packaging-overlay-sync';
import type { BgmImportResponse } from '@/lib/final-edit/types';
import styles from './mixcut-content.module.css';

const FPS = FINAL_EDIT_FPS;
type PreviewMode = 'output' | 'material';

async function responseBody<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.message || body.error || `HTTP ${response.status}`) as Error & { details?: unknown; code?: string };
    if (body.details !== undefined) error.details = body.details;
    if (typeof body.error === 'string') error.code = body.error;
    throw error;
  }
  return body as T;
}

type VariantCommandRequest = VariantCommandInput | ((variant: FinalEditVariantView) => VariantCommandInput);
type GroupCommandRequest = GroupCommandInput | ((group: FinalEditGroupView) => GroupCommandInput);

/** Partial<PackagingVars>（值可缺省）→ 命令要求的 Record<string, string>（与 PackagingCard.overridesRecord 同逻辑）。 */
function packagingVarsOverridesRecord(overrides: Partial<PackagingVars>): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === 'string') record[key] = value;
  }
  return record;
}

// V2 第 3 步（规格 §6）：直接渲染网格子节点——素材替换列 / Resizer / 主区（工具行+大纸）/ Resizer / 右栏三卡。

// 列宽与折叠由 MixcutPanel 通过 CSS 变量与 body class 驱动。
export function PreviewStep({ group, active, onGroupChange, onExport, onRepCollapse, onRgtCollapse, onResizeStart }: {
  group: FinalEditGroupView;
  active: boolean;
  onGroupChange: (group: FinalEditGroupView) => void;
  onExport: (variantId: string) => void;
  onRepCollapse: (collapsed: boolean) => void;
  onRgtCollapse: (collapsed: boolean) => void;
  onResizeStart: (side: 'rep' | 'rgt') => (event: React.PointerEvent<HTMLDivElement>) => void;
}) {
  const [selectedVariantId, setSelectedVariantId] = useState(group.variants[0]?.id || '');
  const [selectedClipId, setSelectedClipId] = useState('');
  const [selectedMaterialKey, setSelectedMaterialKey] = useState('');
  const [previewMode, setPreviewMode] = useState<PreviewMode>('output');
  const [previewMaterialKey, setPreviewMaterialKey] = useState('');
  const [selectedCueId, setSelectedCueId] = useState(group.subtitleCues[0]?.id || '');
  const [selectedPointId, setSelectedPointId] = useState('');
  const [playheadSec, setPlayheadSec] = useState(0);
  const [seekRequestId, setSeekRequestId] = useState(0);
  const [message, setMessage] = useState('已从本地草稿恢复');
  const [packagingPreview, setPackagingPreview] = useState<PackagingPreviewData | null>(null);
  const [packagingPreviewError, setPackagingPreviewError] = useState('');
  const [packagingPreviewRefreshId, setPackagingPreviewRefreshId] = useState(0);
  const [packagingOptimistic, setPackagingOptimistic] = useState<PackagingPreviewOptimistic | null>(null);
  const [packagingSaveError, setPackagingSaveError] = useState('');
  const packagingMetadataLoadedKey = useRef('');
  const packagingOptimisticRef = useRef<PackagingPreviewOptimistic | null>(null);
  const packagingOptimisticTokenRef = useRef(0);
  const packagingTimingRef = useRef<PackagingPreviewTiming | null>(null);
  const packagingLayoutReadyRef = useRef(false);
  const packagingLayoutReadyKeyRef = useRef('');

  const publishPackagingTiming = useCallback((timing: PackagingPreviewTiming | null) => {
    packagingTimingRef.current = timing;
    (window as Window & { __packagingPreviewTimings?: PackagingPreviewTiming | null }).__packagingPreviewTimings = timing;
  }, []);
  const beginPackagingTiming = useCallback((kind: PackagingPreviewTimingKind, token: number) => {
    const timing = createPackagingPreviewTiming(kind, token);
    packagingLayoutReadyRef.current = false;
    try { performance.mark('packaging-preview-input'); } catch { /* 性能标记不可用不影响编辑 */ }
    publishPackagingTiming(timing);
    return timing;
  }, [publishPackagingTiming]);
  const markPackagingLayoutStable = useCallback(() => {
    const current = packagingTimingRef.current;
    if (!current?.firstPaintMs) return;
    const next = markPackagingPreviewLayoutStable(current);
    if (!next) return;
    try {
      performance.measure('packaging-preview-layout-stable', { start: current!.inputAt, end: performance.now() });
    } catch { /* 性能标记不可用不影响编辑 */ }
    publishPackagingTiming(next);
  }, [publishPackagingTiming]);
  const markPackagingFirstPaint = useCallback(() => {
    const current = packagingTimingRef.current;
    const next = markPackagingPreviewFirstPaint(current);
    if (!next) return;
    try {
      performance.measure('packaging-preview-first-paint', { start: current!.inputAt, end: performance.now() });
    } catch { /* 性能标记不可用不影响编辑 */ }
    publishPackagingTiming(next);
    // 精排可能先于新模板首帧完成；首帧到达后再补记稳定耗时，保证两个指标顺序可解释。
    if (packagingLayoutReadyRef.current) markPackagingLayoutStable();
  }, [markPackagingLayoutStable, publishPackagingTiming]);
  const beginPackagingOptimistic = useCallback((
    kind: PackagingPreviewTimingKind,
    patch: Omit<PackagingPreviewOptimistic, 'token' | 'kind' | 'inputAt'>,
  ) => {
    const token = ++packagingOptimisticTokenRef.current;
    beginPackagingTiming(kind, token);
    const optimistic: PackagingPreviewOptimistic = {
      ...patch,
      token,
      kind,
      inputAt: performance.now(),
    };
    packagingOptimisticRef.current = optimistic;
    setPackagingOptimistic(optimistic);
    setPackagingSaveError('');
    return optimistic;
  }, [beginPackagingTiming]);
  const clearPackagingOptimistic = useCallback((token?: number) => {
    if (token !== undefined && packagingOptimisticRef.current?.token !== token) return;
    packagingOptimisticRef.current = null;
    setPackagingOptimistic(null);
  }, []);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const diagnosticsTriggerRef = useRef<HTMLButtonElement>(null);
  const closeDiagnostics = useCallback(() => {
    setDiagnosticsOpen(false);
    diagnosticsTriggerRef.current?.focus();
  }, []);
  const [busy, setBusy] = useState(false);
  const [narrationGainPreview, setNarrationGainPreview] = useState<{ groupId: string; gainDb: number } | null>(null);
  const [bgmGainPreview, setBgmGainPreview] = useState<{ variantId: string; gainDb: number } | null>(null);
  const [previewStopRequestId, setPreviewStopRequestId] = useState(0);
  const [auditionStopRequestId, setAuditionStopRequestId] = useState(0);
  const [coverOpen, setCoverOpen] = useState(false);
  const [trimClip, setTrimClip] = useState<TimelineClip | null>(null);
  const [trimPreviewInFrame, setTrimPreviewInFrame] = useState(0);
  const [materialDrag, setMaterialDrag] = useState<{
    token: string; materialKey: string; fingerprint: string; variantId: string; revision: number;
  } | null>(null);
  const [selectedStickerId, setSelectedStickerId] = useState('');
  const selectedStickerIdRef = useRef('');
  const [packagingCardTab, setPackagingCardTab] = useState<PackagingCardTab>('settings');
  const [draggedStickerChoice, setDraggedStickerChoice] = useState<StickerAssetChoice | null>(null);
  const stickerClickOffsetRef = useRef(0);
  const stickerPlaybackRequestRef = useRef(0);
  const [timelineSnapEnabled, setTimelineSnapEnabled] = useState(true);
  type HistoryEntry =
    | { scope: 'variant'; id: string; before: number; after: number }
    | { scope: 'group'; id: string; target: 'subtitle' | 'packaging'; before: number; after: number };
  const historyRef = useRef<{ undo: HistoryEntry[]; redo: HistoryEntry[] }>({ undo: [], redo: [] });
  const [historyAvailable, setHistoryAvailable] = useState({ undo: false, redo: false });
  const syncHistory = () => setHistoryAvailable({ undo: historyRef.current.undo.length > 0, redo: historyRef.current.redo.length > 0 });
  const groupRef = useRef(group);
  const previewRootRef = useRef<HTMLElement>(null);
  const materialVideoRef = useRef<HTMLVideoElement>(null);
  const clearHistory = () => { historyRef.current = { undo: [], redo: [] }; syncHistory(); };
  const recordHistory = (entry: HistoryEntry) => {
    historyRef.current.undo.push(entry);
    historyRef.current.redo = [];
    syncHistory();
  };
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const previewTabRefs = useRef<Record<PreviewMode, HTMLButtonElement | null>>({ output: null, material: null });
  const pendingRef = useRef(0);
  const mountedRef = useRef(true);
  const layoutCommandAbortRef = useRef<AbortController | null>(null);
  const layoutCommandGenerationRef = useRef(0);
  const [layoutCommandPending, setLayoutCommandPending] = useState(false);
  const [statusErrorOpen, setStatusErrorOpen] = useState(false);
  const statusErrorWrapRef = useRef<HTMLDivElement>(null);
  const autoLayoutDraftRef = useRef<{
    key: string;
    candidatePayload: { autoGroupId: string; stickers: PackagingStickerInstance[] };
  } | null>(null);
  const applyGroupRef = useRef<(request: GroupCommandRequest) => Promise<boolean>>(async () => false);
  const automaticSubtitleNormalizationRef = useRef(new Set<string>());
  const variant = group.variants.find((item) => item.id === selectedVariantId) || group.variants[0] || null;
  const previewVariantId = variant?.id ?? '';
  const selectedClip = variant?.timeline.clips.find((clip) => clip.id === selectedClipId) || null;
  const selectedMaterial = group.assets.find((asset) => (asset.assetKey || asset.videoJobId) === selectedMaterialKey) || null;
  const previewMaterial = group.assets.find((asset) => (asset.assetKey || asset.videoJobId) === previewMaterialKey) || null;
  const materialRecovery = useBrowserPreviewRecovery(materialVideoRef, previewMaterial?.previewUrl, active && previewMode === 'material');
  // 用户可见名称一律走 displayName（D5）；filename 只服务播放 URL/物理路径。
  const materialName = (asset: FinalEditAssetView | null) => (asset ? asset.displayName || asset.filename : '');
  const timelineSelectedCueId = group.subtitleCues.some((cue) => cue.id === selectedCueId) ? selectedCueId : '';
  // 卖点选中态：与 selectedCueId 同级；选中 id 可能因删除/重提取失效，下游一律用校验后的 timelineSelectedPointId
  const selectedPointIdRef = useRef('');
  const timelineSelectedPointId = group.packaging.pointCues?.some((cue) => cue.id === selectedPointId) ? selectedPointId : '';
  const timelineSelectedStickerId = group.packaging.stickers?.some((sticker) => sticker.id === selectedStickerId) ? selectedStickerId : '';
  const orderedClips = useMemo(() => variant ? [...variant.timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame) : [], [variant]);
  const trimClipIndex = trimClip ? orderedClips.findIndex((clip) => clip.id === trimClip.id) : -1;
  const trimAsset = trimClip ? group.assets.find((asset) => asset.videoJobId === trimClip.videoJobId) ?? null : null;
  // 截取草稿只交给播放器；点击“完成”前不改时间轴数据或保存历史。
  const trimPreviewVariant = useMemo(() => {
    if (!variant || !trimClip) return variant;
    return {
      ...variant,
      timeline: {
        ...variant.timeline,
        clips: variant.timeline.clips.map((clip) => clip.id === trimClip.id ? {
          ...clip,
          sourceInFrame: trimPreviewInFrame,
          sourceOutFrame: trimPreviewInFrame + trimClip.sourceOutFrame - trimClip.sourceInFrame,
        } : clip),
      },
    };
  }, [variant, trimClip, trimPreviewInFrame]);
  const usedVideoJobIds = useMemo(() => new Set(variant?.timeline.clips.map((clip) => clip.videoJobId) ?? []), [variant]);
  const firstInsertableGap = useMemo(() => variant
    ? timelineGaps(variant.timeline.bodyFrames, variant.timeline.clips)
      .find((gap) => gap.endFrame - gap.startFrame >= FINAL_EDIT_MIN_CLIP_FRAMES) || null
    : null, [variant]);
  const selectedBgmTrack = group.bgmTracks.find(
    (track) => track.id === variant?.bgm.trackId,
  );

  useEffect(() => { groupRef.current = group; }, [group]);
  // 进入混剪步骤即预取字体列表：封面抽屉是条件挂载，预取让它打开的首帧就是全量字体。
  useEffect(() => { preloadSystemFonts(); }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!active || !statusErrorOpen) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (statusErrorWrapRef.current && !statusErrorWrapRef.current.contains(event.target as Node)) {
        setStatusErrorOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setStatusErrorOpen(false);
    };
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [active, statusErrorOpen]);

  const publishGroup = (next: FinalEditGroupView) => {
    groupRef.current = next;
    if (mountedRef.current) onGroupChange(next);
  };
  const publishGroupRef = useRef(publishGroup);
  useEffect(() => { publishGroupRef.current = publishGroup; });

  const reloadGroup = async (groupId: string) => {
    const current = await responseBody<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${groupId}`));
    if (groupRef.current.id === groupId) publishGroup(current);
    return current;
  };
  // 供预览 JSON 副作用使用（effect 依赖不含函数本体，沿用 applyGroupRef 同款持法）
  const reloadGroupRef = useRef(reloadGroup);
  useEffect(() => { reloadGroupRef.current = reloadGroup; });

  // Refresh only the library: background video completion must not overwrite
  // unsaved text, framing, playback state, or the current timeline.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let refreshing = false;
    const refreshAssets = async () => {
      if (controller.signal.aborted || refreshing || pendingRef.current || document.hidden) return;
      refreshing = true;
      try {
        const next = await responseBody<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${group.id}`, { signal: controller.signal }));
        const current = groupRef.current;
        if (!controller.signal.aborted && !pendingRef.current && current.id === next.id && JSON.stringify(current.assets) !== JSON.stringify(next.assets)) {
          const merged = { ...current, assets: next.assets };
          groupRef.current = merged;
          onGroupChange(merged);
        }
      } catch { /* Keep the local edit on a transient refresh failure. */ }
      finally { refreshing = false; }
    };
    const timer = window.setInterval(() => void refreshAssets(), 10_000);
    const refresh = () => void refreshAssets();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [active, group.id, onGroupChange]);

  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    pendingRef.current += 1;
    setBusy(true);
    const scheduled = queueRef.current.then(work, work);
    queueRef.current = scheduled.then(() => undefined, () => undefined);
    return scheduled.finally(() => {
      pendingRef.current -= 1;
      if (mountedRef.current && pendingRef.current === 0) setBusy(false);
    });
  };

  const applyVariantNow = async (request: VariantCommandRequest, record = true): Promise<boolean> => {
    const currentGroup = groupRef.current;
    const currentVariant = currentGroup.variants.find((item) => item.id === selectedVariantId) || currentGroup.variants[0];
    if (!currentVariant) return false;
    const command = typeof request === 'function' ? request(currentVariant) : request;
    try {
      const result = await responseBody<{ view: FinalEditVariantView }>(await fetch(`/api/final-edit-variants/${currentVariant.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: currentVariant.revision, ...command }),
      }));
      const latest = groupRef.current;
      if (latest.id === currentGroup.id) publishGroup({ ...latest, variants: latest.variants.map((item) => item.id === result.view.id ? result.view : item) });
      if (record) recordHistory({ scope: 'variant', id: currentVariant.id, before: currentVariant.revision, after: result.view.revision });
      if (mountedRef.current) setMessage('已自动保存');
      return true;
    } catch (error) {
      clearHistory();
      await reloadGroup(currentGroup.id).catch(() => undefined);
      if (mountedRef.current) setMessage(`保存失败，已恢复服务端版本：${error instanceof Error ? error.message : String(error)}`);
      // 源校验失败时后端 details 会给出 clipId，直接定位到出问题的片段
      // （复用 TextOverflowError 的「点击提示定位」交互）。
      const details = (error as { details?: { clipId?: string } } | undefined)?.details;
      if (details?.clipId) setSelectedClipId(details.clipId);
      return false;
    }
  };

  const applyVariant = (request: VariantCommandRequest): Promise<boolean> =>
    enqueue(() => applyVariantNow(request));

  const importBgmFiles = (files: File[]): Promise<BgmImportUiResult> => {
    const targetGroupId = groupRef.current.id;
    return enqueue(async () => {
      const formData = new FormData();
      for (const file of files) formData.append('files', file);
      const response = await fetch('/api/final-edit-bgm', {
        method: 'POST',
        body: formData,
      });
      const body = await response.json().catch(() => ({})) as Partial<BgmImportResponse> & {
        error?: string;
        message?: string;
      };
      if (!response.ok && response.status !== 422) {
        throw new Error(body.message || body.error || `HTTP ${response.status}`);
      }
      const imported = body.imported || [];
      const reused = body.reused || [];
      const errors = body.errors || [];
      const detailParts: string[] = [];
      if (imported.length) detailParts.push(`已导入 ${imported.length} 首`);
      if (reused.length) detailParts.push(`已复用 ${reused.length} 首`);
      if (errors.length) detailParts.push(`${errors.length} 首失败`);
      const details = detailParts.join('，');
      const errorMessages = errors.map((error) => `${error.filename}：${error.message}`).join('\n');

      if (groupRef.current.id !== targetGroupId) {
        if (errorMessages && mountedRef.current) setMessage(errorMessages);
        return body.firstSuccessfulTrackId
          ? { outcome: 'imported' as const, announcement: `音乐已添加到音乐库，未应用到当前音轨（${details}）`, details }
          : { outcome: 'failed' as const, announcement: '添加失败', details };
      }

      const refreshed = await reloadGroup(targetGroupId);
      const firstId = body.firstSuccessfulTrackId || null;
      if (!firstId) {
        if (errorMessages && mountedRef.current) setMessage(errorMessages);
        return { outcome: 'failed' as const, announcement: '添加失败', details };
      }

      const refreshedVariant = refreshed.variants.find((item) => item.id === selectedVariantId) || refreshed.variants[0];
      if (!refreshedVariant) {
        if (errorMessages && mountedRef.current) setMessage(errorMessages);
        return { outcome: 'failed' as const, announcement: '添加失败', details };
      }

      const succeeded = await applyVariantNow({ type: 'set_bgm', trackId: firstId });
      if (succeeded) {
        if (errorMessages && mountedRef.current) setMessage(errorMessages);
        return { outcome: 'applied' as const, announcement: `已添加并应用到音轨（${details}）`, details };
      }
      return { outcome: 'failed' as const, announcement: '添加失败', details };
    }).then((result) => result, () => ({ outcome: 'failed' as const, announcement: '添加失败，请重试', details: '' }));
  };

  const applyGroup = (request: GroupCommandRequest, record = true): Promise<boolean> => {
    const targetGroupId = groupRef.current.id;
    return enqueue(async () => {
      const currentGroup = groupRef.current;
      if (currentGroup.id !== targetGroupId) return false;
      const command = typeof request === 'function' ? request(currentGroup) : request;
      try {
        const result = await responseBody<{ view: FinalEditGroupView }>(await fetch(`/api/final-edit-groups/${currentGroup.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedRevision: currentGroup.revision, ...command }),
        }));
        if (groupRef.current.id === currentGroup.id) publishGroup(result.view);
        if (record && /subtitle/.test(command.type) && command.type !== 'normalize_automatic_subtitles') {
          recordHistory({ scope: 'group', target: 'subtitle', id: currentGroup.id, before: currentGroup.revision, after: result.view.revision });
        } else if (record && command.type === 'set_packaging_config') {
          recordHistory({ scope: 'group', target: 'packaging', id: currentGroup.id, before: currentGroup.revision, after: result.view.revision });
        } else if (record) clearHistory();
        if (mountedRef.current) setMessage('已自动保存');
        return true;
      } catch (error) {
        clearHistory();
        await reloadGroup(currentGroup.id).catch(() => undefined);
        if (mountedRef.current) setMessage(`保存失败，已恢复服务端版本：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    });
  };
  useEffect(() => {
    applyGroupRef.current = applyGroup;
  });

  const applyPackagingGroup = (request: GroupCommandRequest): Promise<boolean> => {
    const token = packagingOptimisticRef.current?.token;
    return applyGroup(request).then((accepted) => {
      if (accepted) {
        setPackagingSaveError('');
        return true;
      }
      if (token !== undefined && packagingOptimisticRef.current?.token !== token) return false;
      if (token !== undefined) clearPackagingOptimistic(token);
      packagingLayoutReadyRef.current = false;
      publishPackagingTiming(null);
      setPackagingSaveError('包装保存失败，已恢复上次保存的精确布局。请重试。');
      return false;
    });
  };

  const layoutRevalidateRef = useRef({ key: '', generation: 0, pending: false });
  const selectedLayoutVariant = group.variants.find(item => item.id === previewVariantId);
  const layoutValidationKey = JSON.stringify([group.id, group.revision, previewVariantId, selectedLayoutVariant?.revision,
    selectedLayoutVariant?.outputPreset, selectedLayoutVariant?.layoutInputHash, group.packaging.enabled, group.packaging.layoutRuntimeBundleVersion,
    group.packaging.layoutResolution?.status, { ...group.packaging, layoutResolution: undefined }]);
  useEffect(() => {
    const currentGroup = groupRef.current;
    const selected = currentGroup.variants.find(item => item.id === previewVariantId);
    if (!selected || !currentGroup.packaging.enabled || currentGroup.packaging.layoutRuntimeBundleVersion !== 2) return;
    const key = layoutValidationKey;
    if (layoutRevalidateRef.current.key === key) return;
    const generation = layoutRevalidateRef.current.generation + 1;
    layoutRevalidateRef.current = { key, generation, pending: false };
    const expectedRevision = currentGroup.revision;
    const expectedPackaging = currentGroup.packaging;
    const presetSize = OUTPUT_PRESETS[selected.outputPreset];
    if (!packagingLayoutNeedsRevalidation(expectedPackaging, presetSize, selected.layoutInputHash ?? '')) return;
    const controller = new AbortController();
    layoutRevalidateRef.current.pending = true;
    setMessage('正在更新自动布局…');
    void (async () => {
      try {
        const result = await responseBody<{ status: string; view?: FinalEditGroupView; message?: string }>(await fetch(`/api/final-edit-groups/${currentGroup.id}/packaging-layout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({ operation: 'revalidate', expectedRevision, expectedPackaging, variantId: previewVariantId }),
        }));
        if (controller.signal.aborted || layoutRevalidateRef.current.generation !== generation) return;
        if (result.status === 'resolved' && result.view && groupRef.current.revision === expectedRevision) {
          publishGroupRef.current(result.view);
          setPackagingPreviewRefreshId((value) => value + 1);
          setMessage('自动布局已更新');
        } else if (result.status !== 'resolved') {
          layoutRevalidateRef.current.key = '';
          setMessage(result.message || '自动布局未完成，请调整后重试');
        }
      } catch (error) {
        if (layoutRevalidateRef.current.generation !== generation || controller.signal.aborted) return;
        layoutRevalidateRef.current.key = '';
        setMessage(`自动布局更新失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (layoutRevalidateRef.current.generation === generation) layoutRevalidateRef.current.pending = false;
      }
    })();
    return () => {
      controller.abort();
      if (layoutRevalidateRef.current.generation === generation) {
        layoutRevalidateRef.current.key = '';
        layoutRevalidateRef.current.pending = false;
      }
    };
  }, [layoutValidationKey, previewVariantId]);

  useEffect(() => {
    if (!hasLegacyAutomaticSubtitleCuesToNormalize(group.subtitleCues)) return;
    const requestKey = group.id + ':' + group.revision;
    if (automaticSubtitleNormalizationRef.current.has(requestKey)) return;
    automaticSubtitleNormalizationRef.current.add(requestKey);
    void applyGroupRef.current({ type: 'normalize_automatic_subtitles' }).then((accepted) => {
      if (!accepted) automaticSubtitleNormalizationRef.current.delete(requestKey);
    });
  }, [group.id, group.revision, group.subtitleCues]);

  const restoreHistory = async (redo: boolean) => {
    if (busy) return;
    const history = historyRef.current;
    const entry = (redo ? history.redo : history.undo).at(-1);
    if (!entry) return;
    if (entry.scope === 'variant' && entry.id !== variant?.id) return;
    const revision = redo ? entry.after : entry.before;
    let accepted: boolean;
    if (entry.scope === 'variant') accepted = await enqueue(() => applyVariantNow({ type: 'restore_revision', revision }, false));
    else if (entry.target === 'packaging') accepted = await applyGroup({ type: 'restore_packaging_revision', revision }, false);
    else accepted = await applyGroup({ type: 'restore_subtitle_revision', revision }, false);
    if (!accepted) return;
    (redo ? history.redo : history.undo).pop();
    (redo ? history.undo : history.redo).push(entry);
    syncHistory();
    setSelectedClipId(''); setSelectedCueId('');
    selectedPointIdRef.current = ''; selectedStickerIdRef.current = '';
    setSelectedPointId(''); setSelectedStickerId('');
    setPackagingTextEdit(null); packagingTextEditRef.current = null;
    if (entry.scope === 'group' && entry.target === 'packaging') {
      // 日常 layouts 拖动不重载 overlay；只有历史恢复显式刷新，避免版式与预览分叉。
      setPackagingPreviewRefreshId((value) => value + 1);
    }
    setMessage(redo ? '已重做' : '已撤销');
  };

  const previewSubtitleStyle = (style: FinalEditGroupView['textStyles']['3x4']['subtitle']) => {
    const current = groupRef.current;
    publishGroup({
      ...current,
      textStyles: {
        ...current.textStyles,
        [variant!.outputPreset]: { ...current.textStyles[variant!.outputPreset], subtitle: style },
      },
    });
  };

  const seek = (seconds: number) => {
    // 丢弃播放中的尾随上报，避免它把截取预览拉回拖动前的位置。
    window.clearTimeout(playheadCommitRef.current.timer);
    playheadCommitRef.current.timer = 0;
    setPlayheadSec(seconds);
    setSeekRequestId((value) => value + 1);
  };

  // 播放头上报降频：播放中 FinalEditPreview 每 rAF（60fps）回调一次，全量重渲 PreviewStep+时间线成本不小；
  // 降到 30fps 提交（UI 足够流畅），尾随定时器保证暂停时的精确值 33ms 内到达。弱机收益显著（①修复配套）。
  const playheadCommitRef = useRef({ latest: 0, lastAt: 0, timer: 0 });
  const handlePlayheadChange = useCallback((timeSec: number) => {
    const s = playheadCommitRef.current;
    s.latest = timeSec;
    const now = performance.now();
    const elapsed = now - s.lastAt;
    if (elapsed >= 33) {
      s.lastAt = now;
      setPlayheadSec(timeSec);
      return;
    }
    if (!s.timer) {
      s.timer = window.setTimeout(() => {
        s.timer = 0;
        s.lastAt = performance.now();
        setPlayheadSec(playheadCommitRef.current.latest);
      }, 33 - elapsed);
    }
  }, []);
  useLayoutEffect(() => {
    if (!active) return;
    const video = materialVideoRef.current;
    const playheadCommit = playheadCommitRef.current;
    return () => {
      window.clearTimeout(playheadCommit.timer);
      playheadCommit.timer = 0;
      video?.pause();
    };
  }, [active, previewMaterial?.previewUrl, previewMode]);

  // §B 画面内文字直改：桥 dblclick 上报打开的浮框状态（rect=元素在 iframe 内的视口 rect，frame=iframe 自身视口左上）
  const [packagingTextEdit, setPackagingTextEdit] = useState<{
    pointId: string;
    rect: { left: number; top: number; width: number; height: number };
    frame: { left: number; top: number };
    initialText: string;
    defaultText?: string;
  } | null>(null);
  const packagingTextEditRef = useRef<typeof packagingTextEdit>(null);
  const openPackagingTextEdit = (edit: Omit<NonNullable<typeof packagingTextEdit>, 'initialText' | 'defaultText'> | null) => {
    const next = edit ? { ...edit, ...resolvePackagingTextEditValues(edit.pointId) } : null;
    packagingTextEditRef.current = next;
    setPackagingTextEdit(next);
  };

  const packagingIframeRef = useRef<HTMLIFrameElement | null>(null);
  // ---- §5/§6 卖点选中与卖点轨变更 ----
  const setPointSelection = (pointId: string) => {
    selectedPointIdRef.current = pointId;
    setSelectedPointId(pointId);
  };
  const setStickerSelection = (stickerId: string) => {
    selectedStickerIdRef.current = stickerId;
    setSelectedStickerId(stickerId);
  };
  const handleSelectSticker = (stickerId: string) => {
    const previousStickerId = selectedStickerIdRef.current;
    if (stickerId !== previousStickerId) stickerPlaybackRequestRef.current += 1;
    setPointSelection('');
    openPackagingTextEdit(null);
    setStickerSelection(stickerId);
    if (!stickerId) return;
    setPackagingCardTab('stickers');
    setPreviewMode('output');
    const sticker = groupRef.current.packaging.stickers?.find((item) => item.id === stickerId);
    if (!sticker) return;
    const frame = Math.floor(playheadSec * FPS + 1e-6);
    if (stickerId !== previousStickerId || frame < sticker.startFrame || frame >= sticker.endFrame) {
      seek(Math.floor((sticker.startFrame + sticker.endFrame) / 2) / FPS);
    }
  };
  // 卖点数据变更（重新提取/删除）后选中 id 可能已失效：失效即清除——
  // 否则桥 only 过滤会拿失效 id 把全部气泡挡在门外，编辑整体锁死（2026-10-09 实锤）
  useEffect(() => {
    if (selectedPointId && !(group.packaging.pointCues ?? []).some((cue) => cue.id === selectedPointId)) {
      const timer = window.setTimeout(() => setPointSelection(''), 0);
      return () => window.clearTimeout(timer);
    }
  }, [group.packaging.pointCues, selectedPointId]);
  useEffect(() => {
    if (selectedStickerId && !(group.packaging.stickers ?? []).some((sticker) => sticker.id === selectedStickerId)) {
      const timer = window.setTimeout(() => setStickerSelection(''), 0);
      return () => window.clearTimeout(timer);
    }
  }, [group.packaging.stickers, selectedStickerId]);
  // 卖点选中取消出口（§18.5 摩擦项）：父页面捕获阶段 Esc 清选中——卖点文本框聚焦时 Esc 会被输入框吞掉，
  // 桥内 Esc 只覆盖 iframe 聚焦场景，这里兜底；blur 一并放下输入框焦点。
  // 包装文字浮框打开时 Esc 归浮框自己（取消编辑），不清卖点选中。
  useEffect(() => {
    if (!active || !timelineSelectedPointId || diagnosticsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (packagingTextEditRef.current) return;
      setPointSelection('');
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, diagnosticsOpen, timelineSelectedPointId]);
  // 卖点块单击（含拖动手势起始）：选中；新选中时 seek 到弹出中点（自动暂停，§5）
  const handleSelectPoint = (pointId: string) => {
    const previous = selectedPointIdRef.current;
    setStickerSelection('');
    setPointSelection(pointId);
    if (pointId && pointId !== previous) {
      const cue = groupRef.current.packaging.pointCues?.find((item) => item.id === pointId);
      if (cue) seek((cue.startSec + cue.endSec) / 2);
    }
  };

  // 正片卖点/贴纸直点：编辑模式关闭时叠加层 iframe pointer-events 为 none，点击穿透到本层——
  // 父页按真实命中堆叠选择可见 cue 或 sticker，随后对应独立编辑桥激活；封面段仍只由文字桥处理。
  const probePackagingHit = (event: React.PointerEvent<HTMLDivElement>) => {
    if (packagingEditModeKey !== 'off' || stickerEditActive) return;
    const iframe = packagingIframeRef.current;
    const win = iframe?.contentWindow;
    const doc = iframe?.contentDocument;
    if (!iframe || !win || !doc) return;
    const rect = iframe.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;
    const stack = doc.elementsFromPoint(x, y);
    for (const node of stack) {
      const element = node as Element;
      const point = element.closest?.('[data-point-id^="cue:"]');
      const sticker = element.closest?.('.packaging-sticker[data-sticker-id]');
      const target = point || sticker;
      if (!target) continue;
      const cs = win.getComputedStyle(target);
      const opacity = parseFloat(cs.opacity);
      if (cs.display === 'none' || cs.visibility === 'hidden' || (isFinite(opacity) ? opacity : 1) < 0.05) continue;
      if (point) handleSelectPoint(point.getAttribute('data-point-id')!.slice('cue:'.length));
      else if (sticker) handleSelectSticker(sticker.getAttribute('data-sticker-id')!);
      break;
    }
  };
  // 卖点轨增/删/改字/移动/修剪：enabled/template/varsOverrides 必须携带现值（省略即重置），pointCues 整体替换
  const applyPointCues = (next: PointCue[]) => {
    const previousText = new Map((groupRef.current.packaging.pointCues ?? []).map((cue) => [cue.id, cue.text]));
    const nextText = new Map(next.map((cue) => [cue.id, cue.text]));
    // 只有既有卖点改字走原地乐观预览；新增/删除/移动需要重载文档以生成对应 DOM。
    const textChanged = previousText.size === nextText.size
      && [...previousText].some(([id, text]) => nextText.get(id) !== text);
    if (textChanged) beginPackagingOptimistic('points', { pointCues: next });
    void applyPackagingGroup((current) => ({
      type: 'set_packaging_config',
      config: {
        enabled: current.packaging.enabled,
        template: current.packaging.template,
        varsOverrides: packagingVarsOverridesRecord(current.packaging.varsOverrides),
        pointCues: next,
      },
    }));
  };

  // §B 画面内文字直改提交：cover:* → varsOverrides（与默认值相同删键）；cue:* → pointCues 文本替换
  // （空文本拒绝，与时间线改字同规则）。提交后叠加层经既有重载键刷新，模板 refitAll 自动重排。
  const commitPackagingTextEdit = (pointId: string, rawText: string) => {
    const edit = packagingTextEditRef.current;
    openPackagingTextEdit(null);
    if (rawText === edit?.initialText) return;
    const value = rawText.trim().slice(0, 40);
    if (pointId.startsWith('cover:')) {
      const key = pointId.slice('cover:'.length);
      if (!['title', 'subtitle', 'point1', 'point2', 'point3'].includes(key)) return;
      const nextOverrides = packagingVarsOverridesRecord(previewPackagingConfigRef.current.varsOverrides);
      if (value === edit?.defaultText) delete nextOverrides[key];
      else nextOverrides[key] = value;
      beginPackagingOptimistic('text', { varsOverrides: nextOverrides });
      void applyPackagingGroup((current): GroupCommandInput => {
        return {
          type: 'set_packaging_config',
          config: {
            enabled: current.packaging.enabled,
            template: current.packaging.template,
            varsOverrides: nextOverrides,
          },
        };
      }).then((accepted) => {
        if (accepted) mergePackagingPreviewVars({ [key]: value });
      });
      return;
    }
    if (pointId.startsWith('cue:')) {
      const cueId = pointId.slice('cue:'.length);
      const cues = groupRef.current.packaging.pointCues ?? [];
      const cue = cues.find((item) => item.id === cueId);
      if (!cue || !value || value === cue.text) return;
      applyPointCues(cues.map((item) => (item.id === cueId ? { ...item, text: value } : item)));
    }
  };

  const resolvePackagingTextEditValues = (pointId: string) => {
    if (pointId.startsWith('cover:')) {
      const key = pointId.slice('cover:'.length) as keyof PackagingVars;
      const frame = packagingIframeRef.current?.contentWindow as (Window & {
        __hyperframes?: { getVariables?: () => Partial<PackagingVars> };
        __packagingPreviewDefaults?: PackagingVars;
      }) | null;
      return {
        initialText: previewPackagingConfigRef.current.varsOverrides[key]
          ?? frame?.__hyperframes?.getVariables?.()?.[key] ?? packagingPreview?.vars[key] ?? '',
        defaultText: frame?.__packagingPreviewDefaults?.[key] ?? packagingPreview?.defaults[key],
      };
    }
    const cueId = pointId.slice('cue:'.length);
    return {
      initialText: previewPackagingConfigRef.current.pointCues?.find((item) => item.id === cueId)?.text
        ?? group.packaging.pointCues?.find((item) => item.id === cueId)?.text ?? '',
    };
  };

  const previewNarrationPlaybackRate = (playbackRate: number) => {
    const current = groupRef.current;
    publishGroup({
      ...current,
      script: {
        ...current.script,
        narrationConfig: { ...current.script.narrationConfig, playbackRate },
      },
    });
  };
  const persistedNarrationGainDb = group.script.narrationConfig.gainDb ?? NARRATION_GAIN_DB_DEFAULT;
  const effectiveNarrationGainDb = narrationGainPreview?.groupId === group.id
    ? narrationGainPreview.gainDb
    : persistedNarrationGainDb;
  const persistedBgmGainDb = variant?.bgm.gainDb ?? 0;
  const effectiveBgmGainDb = bgmGainPreview?.variantId === variant?.id
    ? bgmGainPreview.gainDb
    : persistedBgmGainDb;
  const previewNarrationGain = (gainDb: number) => {
    setNarrationGainPreview({ groupId: group.id, gainDb });
  };
  const commitNarrationGain = (gainDb: number): Promise<boolean> => {
    const targetGroupId = group.id;
    return applyGroup({ type: 'set_narration_gain', gainDb }).then((accepted) => {
      if (mountedRef.current && groupRef.current.id === targetGroupId) {
        setNarrationGainPreview((current) => current?.groupId === targetGroupId ? null : current);
      }
      return accepted;
    });
  };
  const previewBgmGain = (gainDb: number) => {
    if (!variant) return;
    setBgmGainPreview({ variantId: variant.id, gainDb });
  };
  const commitBgmGain = (gainDb: number): Promise<boolean> => {
    const targetVariantId = variant?.id;
    if (!targetVariantId) return Promise.resolve(false);
    return applyVariant({ type: 'set_bgm_gain', gainDb }).then((accepted) => {
      if (mountedRef.current) {
        setBgmGainPreview((current) => current?.variantId === targetVariantId ? null : current);
      }
      return accepted;
    });
  };
  const closeCover = useCallback(() => setCoverOpen(false), []);

  const draggedMaterial = active && !busy && !coverOpen && materialDrag && variant?.id === materialDrag.variantId
    && variant.revision === materialDrag.revision && materialEditable(selectedMaterial)
    && selectedMaterialKey === materialDrag.materialKey && selectedMaterial.fingerprint === materialDrag.fingerprint
    ? materialDrag : null;

  // 素材替换：把指定（或选中）片段的素材换成另一个（规格 §6.5），保留片段时长、从 0 帧起截
  const replaceClipWithAsset = (targetClip: TimelineClip, asset: FinalEditAssetView) => {
    if (busy || !materialEditable(asset)) return;
    const sourceFrames = Math.max(1, Math.floor((asset.durationUs / 1_000_000) * FPS));
    const length = targetClip.sourceOutFrame - targetClip.sourceInFrame;
    setSelectedClipId(targetClip.id);
    setPreviewMode('output');
    void applyVariant({
      type: 'replace_clip',
      clipId: targetClip.id,
      videoJobId: asset.videoJobId,
      sourceFingerprint: asset.fingerprint,
      sourceInFrame: 0,
      sourceOutFrame: Math.min(length, sourceFrames),
    });
  };

  const replaceClipAsset = (asset: FinalEditAssetView) => {
    if (!selectedClip) return;
    replaceClipWithAsset(selectedClip, asset);
  };

  const insertClipAssetAtGap = (asset: FinalEditAssetView, gap: { startFrame: number; endFrame: number }) => {
    if (busy || !materialEditable(asset)) return;
    const sourceFrames = Math.max(0, Math.floor((asset.durationUs / 1_000_000) * FPS));
    const length = Math.min(gap.endFrame - gap.startFrame, sourceFrames);
    if (length < FINAL_EDIT_MIN_CLIP_FRAMES) {
      setMessage('该素材或目标空缺不足 0.5 秒，无法插入时间轴');
      return;
    }
    setPreviewMode('output');
    void applyVariant({
      type: 'insert_clip',
      videoJobId: asset.videoJobId,
      sourceFingerprint: asset.fingerprint,
      sourceInFrame: 0,
      sourceOutFrame: length,
      timelineInFrame: gap.startFrame,
      timelineOutFrame: gap.startFrame + length,
    });
  };

  const insertClipAsset = (asset: FinalEditAssetView) => {
    if (!firstInsertableGap) return;
    insertClipAssetAtGap(asset, firstInsertableGap);
  };

  const findMaterialByKey = (materialKey: string): FinalEditAssetView | null =>
    groupRef.current.assets.find((item) => (item.assetKey || item.videoJobId) === materialKey || item.videoJobId === materialKey) || null;

  const handleDropMaterialOnClip = (materialKey: string, clipId: string) => {
    setMaterialDrag(null);
    const asset = findMaterialByKey(materialKey);
    const targetClip = variant?.timeline.clips.find((clip) => clip.id === clipId);
    if (!asset || !targetClip) return;
    setSelectedMaterialKey(asset.assetKey || asset.videoJobId);
    replaceClipWithAsset(targetClip, asset);
  };

  const handleDropMaterialInGap = (materialKey: string, gap: { startFrame: number; endFrame: number }) => {
    setMaterialDrag(null);
    const asset = findMaterialByKey(materialKey);
    if (!asset) return;
    setSelectedMaterialKey(asset.assetKey || asset.videoJobId);
    insertClipAssetAtGap(asset, gap);
  };

  const openTrim = (clip: TimelineClip) => {
    setSelectedClipId(clip.id);
    setTrimClip(clip);
    setTrimPreviewInFrame(clip.sourceInFrame);
    setPreviewMode('output');
    seek((FINAL_EDIT_INTRO_FRAMES + clip.timelineInFrame) / FPS);
  };

  const narrationSec = group.narrationDurationUs / 1_000_000 / group.script.narrationConfig.playbackRate;
  const totalSec = variant ? narrationSec + (variant.cover ? 20 / FPS : 0) : 0;
  const effectivePlayheadSec = Math.min(playheadSec, totalSec);
  const bodySec = variant ? variant.timeline.bodyFrames / FPS : 0;
  const narrationMatch = Math.abs(narrationSec - bodySec) < 1;
  const coverSourceIndex = variant ? orderedClips.findIndex((clip) => clip.videoJobId === variant.cover.sourceKey) : -1;

  // ---- §3 包装叠加层 + §2 右栏包装卡 ----
  const packagingConfig = group.packaging;
  const previewPackagingConfig = useMemo(
    () => mergePackagingPreviewConfig(packagingConfig, packagingOptimistic),
    [packagingConfig, packagingOptimistic],
  );
  const previewPackagingConfigRef = useRef(previewPackagingConfig);
  useEffect(() => { previewPackagingConfigRef.current = previewPackagingConfig; }, [previewPackagingConfig]);
  const packagingEnabled = previewPackagingConfig.enabled;
  const packagingTemplate = previewPackagingConfig.template;
  const packagingStickers = previewPackagingConfig.stickers ?? [];
  const stickerDefaultAnimation = (previewPackagingConfig.stickerDefaults ?? DEFAULT_PACKAGING_STICKER_DEFAULTS).animation;
  const packagingLayoutPending = Boolean(packagingOptimistic) || Boolean(packagingEnabled && selectedLayoutVariant
    && packagingLayoutNeedsRevalidation(
      previewPackagingConfig,
      OUTPUT_PRESETS[selectedLayoutVariant.outputPreset],
      selectedLayoutVariant.layoutInputHash ?? '',
    ));
  const selectedSticker = packagingStickers.find((sticker) => sticker.id === timelineSelectedStickerId) ?? null;
  const stickerPlacement = variant ? planStickerFramesAtPlayhead(effectivePlayheadSec, variant.timeline.bodyFrames) : null;
  const stickerAddBlockedReason = !packagingEnabled
    ? '开启视频包装后可添加与编辑贴纸；已有贴纸数据会继续保留。'
    : packagingStickers.length >= MAX_STICKER_INSTANCES
      ? `单个视频最多放置 ${MAX_STICKER_INSTANCES} 张贴纸。`
      : !variant
        ? '请先选择成片草稿。'
        : !stickerPlacement
          ? variant.timeline.bodyFrames < 19 ? '正文不足 19 帧，无法添加贴纸。' : '当前位置剩余正文不足 19 帧，请将播放头前移后再添加。'
          : '';
  const autoLayoutBlockedReason = !variant
    ? '请先选择成片草稿。'
    : variant.timeline.bodyFrames < STICKER_AUTO_MIN_BODY_FRAMES
      ? '正文不足 6 秒，无法一键布置；请手动添加贴纸。'
      : packagingStickers.filter((sticker) => sticker.origin.kind !== 'auto').length + 6 > MAX_STICKER_INSTANCES
        ? `手动贴纸过多，自动布置后不能超过 ${MAX_STICKER_INSTANCES} 张。`
        : '';
  const timelineFrame = variant ? Math.min(20 + variant.timeline.bodyFrames, Math.max(20, Math.floor(effectivePlayheadSec * FPS + 1e-6))) : 20;
  const stickerEditActive = Boolean(packagingEnabled && previewMode === 'output' && selectedSticker
    && timelineFrame >= selectedSticker.startFrame && timelineFrame < selectedSticker.endFrame);
  const stickerPlaybackContext = `${group.id}:${previewVariantId}:${active}:${previewMode}:${packagingEnabled}`;
  const stickerPlaybackContextRef = useRef(stickerPlaybackContext);
  useEffect(() => {
    stickerPlaybackContextRef.current = stickerPlaybackContext;
    stickerPlaybackRequestRef.current += 1;
    return () => { stickerPlaybackRequestRef.current += 1; };
  }, [stickerPlaybackContext]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setStickerSelection('');
      setDraggedStickerChoice(null);
      stickerClickOffsetRef.current = 0;
    }, 0);
    return () => window.clearTimeout(timer);
  }, [group.id, previewVariantId]);

  const resolveStickerCenter = (stickerId: string): { x: number; y: number } | null => {
    const previewWindow = packagingIframeRef.current?.contentWindow as (Window & {
      __packagingAutoLayoutReplay?: { getCenter: (id: string) => { x: number; y: number } | null };
    }) | null;
    const replayCenter = previewWindow?.__packagingAutoLayoutReplay?.getCenter(stickerId);
    if (replayCenter) return replayCenter;
    const persisted = groupRef.current.packaging.layoutResolution?.elements[stickerId];
    return persisted ? { x: persisted.centerXPct, y: persisted.centerYPct } : null;
  };

  const applyStickerInstances = (update: (stickers: PackagingStickerInstance[]) => PackagingStickerInstance[]): Promise<boolean> => (
    applyGroupRef.current((current): GroupCommandInput => ({
      type: 'set_packaging_config',
      variantId: previewVariantId,
      config: {
        enabled: current.packaging.enabled,
        template: current.packaging.template,
        varsOverrides: packagingVarsOverridesRecord(current.packaging.varsOverrides),
        stickers: normalizePackagingStickerTracks(update(current.packaging.stickers ?? [])),
      },
    }))
  );

  const applyStickerPatch = (stickerId: string, patch: PackagingStickerEditPatch): Promise<boolean> => {
    const normalized: PackagingStickerEditPatch = { ...patch };
    if (normalized.centerXPct !== undefined) normalized.centerXPct = Math.min(100, Math.max(0, normalized.centerXPct));
    if (normalized.centerYPct !== undefined) normalized.centerYPct = Math.min(100, Math.max(0, normalized.centerYPct));
    if (normalized.visualWidthPct !== undefined) normalized.visualWidthPct = Math.min(1000, Math.max(1, normalized.visualWidthPct));
    if (normalized.rotationDeg !== undefined) normalized.rotationDeg = Math.min(180, Math.max(-180, normalized.rotationDeg));
    const target = groupRef.current.packaging.stickers?.find((sticker) => sticker.id === stickerId);
    const resolvedCenter = normalized.centerXPct !== undefined && normalized.centerYPct !== undefined
      ? { x: normalized.centerXPct, y: normalized.centerYPct }
      : resolveStickerCenter(stickerId) ?? undefined;
    if (target?.origin.kind === 'auto' && target.origin.layoutVersion === 2 && !target.origin.positionPinned && !resolvedCenter) {
      setMessage('贴纸实际位置尚未就绪，请等待预览布局完成后重试');
      return Promise.resolve(false);
    }
    return applyStickerInstances((stickers) => stickers.map((sticker) => sticker.id === stickerId ? applyPackagingStickerEdit(sticker, normalized, resolvedCenter) : sticker));
  };

  const handleAddSticker = (choice: StickerAssetChoice, dropCenter?: { x: number; y: number }) => {
    if (busy) return;
    if (stickerAddBlockedReason || !stickerPlacement) {
      if (stickerAddBlockedReason) setMessage(stickerAddBlockedReason);
      return;
    }
    const sequence = stickerClickOffsetRef.current;
    if (!dropCenter) stickerClickOffsetRef.current += 1;
    const offsets = [[0, 0], [-3, 2], [3, -2], [-2, -3], [2, 3]] as const;
    const offset = offsets[sequence % offsets.length];
    const center = dropCenter ?? { x: 50 + offset[0], y: 50 + offset[1] };
    const stickerId = `s_${crypto.randomUUID()}`;
    const startFrame = stickerPlacement.startFrame;
    void applyGroupRef.current((current): GroupCommandInput => {
      const sticker = createManualPackagingSticker({
        id: stickerId,
        assetId: choice.asset.id,
        styleMode: choice.styleMode,
        fixedStyle: choice.fixedStyle,
        startFrame,
        endFrame: stickerPlacement.endFrame,
        centerXPct: center.x,
        centerYPct: center.y,
        animation: (current.packaging.stickerDefaults ?? DEFAULT_PACKAGING_STICKER_DEFAULTS).animation,
      });
      return {
        type: 'set_packaging_config',
        variantId: previewVariantId,
        config: {
          enabled: current.packaging.enabled,
          template: current.packaging.template,
          varsOverrides: packagingVarsOverridesRecord(current.packaging.varsOverrides),
          stickers: insertPackagingStickerAtTop(current.packaging.stickers ?? [], sticker),
        },
      };
    }).then((accepted) => {
      if (!accepted) return;
      handleSelectSticker(stickerId);
    });
  };

  const handleTimelineStickersChange = (next: PackagingStickerInstance[]) => {
    if (busy || !packagingEnabled) return;
    void applyStickerInstances(() => next);
  };

  const handleDeleteSticker = (stickerId: string) => {
    if (busy || !packagingEnabled) return;
    void applyStickerInstances((stickers) => stickers.filter((sticker) => sticker.id !== stickerId)).then((accepted) => {
      if (accepted && selectedStickerIdRef.current === stickerId) handleSelectSticker('');
    });
  };

  const playStickerOnce = (stickerId: string) => {
    // 保存完成回调也可能属于上一个草稿，不能重新激活已经失效的播放请求。
    if (!mountedRef.current || stickerPlaybackContextRef.current !== stickerPlaybackContext || !active || !packagingEnabled || previewMode !== 'output') return;
    const sticker = groupRef.current.packaging.stickers?.find((item) => item.id === stickerId);
    if (!sticker) return;
    handleSelectSticker(stickerId);
    const expectedAnimation = sticker.animation;
    const requestId = ++stickerPlaybackRequestRef.current;
    let deadline = Date.now() + 4_000;
    const attempt = () => {
      if (!mountedRef.current || requestId !== stickerPlaybackRequestRef.current) return;
      const current = groupRef.current;
      const selected = current.variants.find(item => item.id === previewVariantId);
      if (!selected) return;
      const layoutPending = packagingLayoutNeedsRevalidation(current.packaging, OUTPUT_PRESETS[selected.outputPreset], selected.layoutInputHash ?? '');
      // 布局计算期间保留播放请求，四秒只用于新文档的加载与初始化。
      if (layoutPending && layoutRevalidateRef.current.pending) deadline = Date.now() + 4_000;
      try {
        const previewWindow = packagingIframeRef.current?.contentWindow as (Window & {
          compositionVariables?: { stickers?: PackagingStickerInstance[] };
          __hyperframes?: { getVariables?: () => { stickers?: PackagingStickerInstance[] } };
          __timelines?: Record<string, unknown>;
        }) | null;
        // 原地同步会修改 compositionVariables，动效时间线仍由当前文档初始化。
        const vars = previewWindow?.__hyperframes?.getVariables?.() ?? previewWindow?.compositionVariables;
        const runtimeSticker = vars?.stickers?.find((item) => item.id === stickerId);
        const ready = !layoutPending && previewWindow?.document.readyState === 'complete'
          && runtimeSticker?.animation === expectedAnimation
          && Boolean(previewWindow.__timelines?.overlay);
        if (ready) {
          seek(sticker.startFrame / FPS);
          window.setTimeout(() => {
            if (!mountedRef.current || requestId !== stickerPlaybackRequestRef.current) return;
            const button = previewRootRef.current?.querySelector<HTMLButtonElement>('[data-mixcut-toggle-play]');
            if (button?.getAttribute('aria-label') === '播放成片') button.click();
          }, 60);
          return;
        }
      } catch { /* iframe 正在替换，下一帧继续确认新时间线 */ }
      if (Date.now() < deadline) {
        window.setTimeout(attempt, 50);
      } else {
        setMessage('动效已保存，预览仍在加载，请稍后手动播放');
      }
    };
    window.requestAnimationFrame(attempt);
  };

  const handleDefaultAnimationChange = (animation: StickerAnimation) => {
    if (busy || !packagingEnabled) return;
    void applyGroupRef.current((current): GroupCommandInput => ({
      type: 'set_packaging_config',
      variantId: previewVariantId,
      config: {
        enabled: current.packaging.enabled,
        template: current.packaging.template,
        varsOverrides: packagingVarsOverridesRecord(current.packaging.varsOverrides),
        stickerDefaults: { animation },
      },
    }));
  };

  const handleApplyAnimationToAll = (animation: StickerAnimation) => {
    if (busy || !packagingEnabled) return;
    const current = groupRef.current;
    const stickers = current.packaging.stickers ?? [];
    if (stickers.length === 0) return;
    if (stickers.some((sticker) => sticker.animation !== animation)
      && !window.confirm('部分贴纸使用了单独动效，应用后将重置这些覆盖。是否继续？')) return;
    const unresolved = stickers.some((sticker) => sticker.origin.kind === 'auto' && sticker.origin.layoutVersion === 2
      && !sticker.origin.positionPinned && !resolveStickerCenter(sticker.id));
    if (unresolved) {
      setMessage('部分贴纸实际位置尚未就绪，请等待预览布局完成后重试');
      return;
    }
    void applyStickerInstances((currentStickers) => currentStickers.map((sticker) => applyPackagingStickerEdit(sticker, { animation }, resolveStickerCenter(sticker.id) ?? undefined))).then((accepted) => {
      if (!accepted) return;
      const targetId = selectedStickerIdRef.current || stickers[0]?.id;
      if (targetId) playStickerOnce(targetId);
    });
  };

  const startLayoutCommand = () => {
    layoutCommandAbortRef.current?.abort();
    const controller = new AbortController();
    const generation = layoutCommandGenerationRef.current + 1;
    layoutCommandGenerationRef.current = generation;
    layoutCommandAbortRef.current = controller;
    setLayoutCommandPending(true);
    return { controller, generation };
  };
  const finishLayoutCommand = (generation: number) => {
    if (layoutCommandGenerationRef.current !== generation) return;
    layoutCommandAbortRef.current = null;
    setLayoutCommandPending(false);
  };
  const cancelLayoutCommand = () => {
    layoutCommandGenerationRef.current += 1;
    layoutCommandAbortRef.current?.abort();
    layoutCommandAbortRef.current = null;
    setLayoutCommandPending(false);
    setMessage('已取消自动布局');
  };
  useEffect(() => () => layoutCommandAbortRef.current?.abort(), []);

  const handleAutoLayout = () => {
    if (busy || !packagingEnabled || !variant) return;
    if (autoLayoutBlockedReason) {
      setMessage(autoLayoutBlockedReason);
      return;
    }
    const current = groupRef.current;
    const automatic = (current.packaging.stickers ?? []).filter((sticker) => sticker.origin.kind === 'auto');
    if (automatic.some((sticker) => sticker.origin.kind === 'auto' && sticker.origin.autoEdited)
      && !window.confirm('当前自动组合中有已编辑贴纸，换一组将重置这些调整。是否继续？')) return;
    const bodyFrames = current.variants.find((item) => item.id === previewVariantId)?.timeline.bodyFrames ?? 0;
    const draftKey = `${current.id}:${previewVariantId}:${current.packaging.template}:${bodyFrames}`;
    const draft = autoLayoutDraftRef.current?.key === draftKey ? autoLayoutDraftRef.current : null;
    if (!draft) autoLayoutDraftRef.current = null;
    const { controller, generation } = startLayoutCommand();
    void enqueue(async () => {
      if (layoutCommandGenerationRef.current !== generation) return;
      const currentGroup = groupRef.current;
      try {
        const result = await responseBody<{
          status: 'resolved' | 'infeasible' | 'budget_exceeded';
          view?: FinalEditGroupView;
          message?: string;
          candidatePayload?: { autoGroupId: string; stickers: PackagingStickerInstance[] } | null;
        }>(await fetch(`/api/final-edit-groups/${currentGroup.id}/packaging-layout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            operation: 'auto-stickers',
            expectedRevision: currentGroup.revision,
            expectedPackaging: currentGroup.packaging,
            variantId: previewVariantId,
            candidatePayload: draft?.candidatePayload,
          }),
        }));
        if (result.status !== 'resolved' || !result.view) {
          if (result.candidatePayload) autoLayoutDraftRef.current = { key: draftKey, candidatePayload: result.candidatePayload };
          if (mountedRef.current) setMessage(result.message || '自动布局未完成，请重试');
          return;
        }
        autoLayoutDraftRef.current = null;
        if (layoutCommandGenerationRef.current !== generation) return;
        publishGroup(result.view);
        recordHistory({ scope: 'group', target: 'packaging', id: currentGroup.id, before: currentGroup.revision, after: result.view.revision });
        if (mountedRef.current) setMessage(automatic.length > 0 ? '已换一组基础贴纸，手动贴纸已保留' : '已生成 6 张基础贴纸');
      } catch (error) {
        if (layoutCommandGenerationRef.current !== generation || controller.signal.aborted) return;
        await reloadGroup(currentGroup.id).catch(() => undefined);
        if (mountedRef.current) setMessage(`自动布局失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        finishLayoutCommand(generation);
      }
    });
  };

  const handleReextractPoints = (): Promise<boolean> => {
    const { controller, generation } = startLayoutCommand();
    return enqueue(async () => {
      if (layoutCommandGenerationRef.current !== generation) return false;
      const currentGroup = groupRef.current;
      try {
        const result = await responseBody<{
          status: 'resolved' | 'infeasible' | 'budget_exceeded';
          view?: FinalEditGroupView;
          message?: string;
        }>(await fetch(`/api/final-edit-groups/${currentGroup.id}/packaging-layout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            operation: 'reextract-points',
            expectedRevision: currentGroup.revision,
            expectedPackaging: currentGroup.packaging,
            variantId: previewVariantId,
          }),
        }));
        if (result.status !== 'resolved' || !result.view) {
          if (mountedRef.current) setMessage(result.message || '卖点布局未完成，请调整后重试');
          return false;
        }
        if (layoutCommandGenerationRef.current !== generation) return false;
        publishGroup(result.view);
        recordHistory({ scope: 'group', target: 'packaging', id: currentGroup.id, before: currentGroup.revision, after: result.view.revision });
        if (mountedRef.current) setMessage('已重新提取卖点并更新自动布局');
        return true;
      } catch (error) {
        if (layoutCommandGenerationRef.current !== generation || controller.signal.aborted) return false;
        await reloadGroup(currentGroup.id).catch(() => undefined);
        if (mountedRef.current) setMessage(`卖点重提失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      } finally {
        finishLayoutCommand(generation);
      }
    });
  };
  const packagingSyncRef = useRef<PackagingOverlaySync | null>(null);
  // §6 编辑模式：iframe 元素引用（写 __editMode 用）；布局提交防抖队列（瞬态值入 ref，不新增渲染订阅）
  const packagingLayoutPendingRef = useRef<Map<string, PackagingPointLayout | null> | null>(null);
  const packagingLayoutTimerRef = useRef(0);
  // 叠加层 iframe 挂载态（入 __editMode effect 依赖：iframe 挂载前 effect 落空须重跑，2026-10-10 竞态实锤）
  const [overlayMounted, setOverlayMounted] = useState(false);

  useEffect(() => {
    const sync = new PackagingOverlaySync();
    packagingSyncRef.current = sync;
    sync.attach(packagingIframeRef.current);
    return () => {
      sync.destroy();
      packagingSyncRef.current = null;
    };
  }, []);

  // §6 编辑桥接线：__packagingEditCommit 实实现（pointId 解析 + 防抖 500ms 合并连续提交后经 applyGroup 写 layouts）、
  // __packagingEditExit（ESC → 清卖点选中）。layouts 合并语义（workspace/packaging-vars）：段级并入、叶子 null=删除该键。
  const flushPackagingLayoutCommits = useCallback(() => {
    const pending = packagingLayoutPendingRef.current;
    packagingLayoutPendingRef.current = null;
    if (!pending || pending.size === 0) return;
    const entries = [...pending].filter(([pointId]) => pointId.startsWith('cover:') || pointId.startsWith('cue:'));
    if (entries.length === 0) return;
    void applyGroupRef.current((current): GroupCommandInput => {
      const template = current.packaging.template;
      const section: { cover?: Record<string, PackagingPointLayout | null>; cues?: Record<string, PackagingPointLayout | null> } = {};
      for (const [pointId, layout] of entries) {
        if (pointId.startsWith('cover:')) {
          section.cover = section.cover ?? {};
          section.cover[pointId.slice('cover:'.length)] = layout; // cover:pointN → layouts.<模板>.cover.pointN
        } else {
          section.cues = section.cues ?? {};
          section.cues[pointId.slice('cue:'.length)] = layout; // cue:<id> → layouts.<模板>.cues.<id>
        }
      }
      const layouts: PackagingLayoutsPatch = { [template]: section };
      return {
        type: 'set_packaging_config',
        config: {
          enabled: current.packaging.enabled,
          template: current.packaging.template,
          varsOverrides: packagingVarsOverridesRecord(current.packaging.varsOverrides),
          layouts,
        },
      };
    });
  }, []);

  const schedulePackagingLayoutCommit = useCallback((pointId: string, layout: PackagingPointLayout | null) => {
    const pending = packagingLayoutPendingRef.current ?? new Map<string, PackagingPointLayout | null>();
    packagingLayoutPendingRef.current = pending;
    pending.set(pointId, layout); // 同键后写覆盖先写（拖拽连续提交只留终态）
    if (packagingLayoutTimerRef.current) window.clearTimeout(packagingLayoutTimerRef.current);
    packagingLayoutTimerRef.current = window.setTimeout(() => {
      packagingLayoutTimerRef.current = 0;
      flushPackagingLayoutCommits();
    }, 500);
  }, [flushPackagingLayoutCommits]);

  const packagingBridgeHandlersRef = useRef({ handleSelectPoint, openPackagingTextEdit });
  useEffect(() => { packagingBridgeHandlersRef.current = { handleSelectPoint, openPackagingTextEdit }; });

  useEffect(() => {
    const target = window as Window & {
      __packagingEditCommit?: (pointId: string, layout: PackagingPointLayout | null, numeric: PackagingPointLayout | null) => void;
      __packagingEditExit?: () => void;
      __packagingEditText?: (pointId: string, rect: { left: number; top: number; width: number; height: number }) => void;
      __packagingEditCueSelect?: (cueId: string) => void;
    };
    target.__packagingEditCommit = (pointId, layout) => schedulePackagingLayoutCommit(pointId, layout);
    target.__packagingEditExit = () => setPointSelection('');
    // ⑤ 桥内直点另一条正片卖点气泡的上报通道：与时间线点选同效（选中+跳中点暂停，only 模式随后自动激活）
    target.__packagingEditCueSelect = (cueId) => packagingBridgeHandlersRef.current.handleSelectPoint(cueId);
    // §B 桥 dblclick 上报：换算 iframe 视口坐标后开浮框（元素 rect 冻结于打开时刻，提交后叠加层经重载键刷新）
    target.__packagingEditText = (pointId, rect) => {
      const iframe = packagingIframeRef.current;
      if (!iframe) return;
      const frameRect = iframe.getBoundingClientRect();
      packagingBridgeHandlersRef.current.openPackagingTextEdit({ pointId, rect, frame: { left: frameRect.left, top: frameRect.top } });
    };
    return () => {
      delete target.__packagingEditCommit;
      delete target.__packagingEditExit;
      delete target.__packagingEditText;
      delete target.__packagingEditCueSelect;
      if (packagingLayoutTimerRef.current) {
        window.clearTimeout(packagingLayoutTimerRef.current);
        packagingLayoutTimerRef.current = 0;
      }
    };
  }, [schedulePackagingLayoutCommit]);

  // 贴纸空间编辑桥：iframe 内命中/手势经父页回调保存；回调绑定当前组与草稿身份，切对象即失效。
  const stickerBridgeHandlersRef = useRef({ handleSelectSticker, applyStickerPatch, handleDeleteSticker });
  useEffect(() => { stickerBridgeHandlersRef.current = { handleSelectSticker, applyStickerPatch, handleDeleteSticker }; });
  useEffect(() => {
    return installStickerBridgeCallbacks(window, () => packagingIframeRef.current, () => ({
      onStickerSelect: stickerBridgeHandlersRef.current.handleSelectSticker,
      onStickerExit: () => stickerBridgeHandlersRef.current.handleSelectSticker(''),
      onStickerCommit: stickerBridgeHandlersRef.current.applyStickerPatch,
      onStickerDelete: stickerBridgeHandlersRef.current.handleDeleteSticker,
    }));
  }, []);

  // 包装设置和卖点补提取与画面加载并行。
  useEffect(() => {
    if (!active || !packagingEnabled || !previewVariantId) return;
    const metadataKey = JSON.stringify([
      group.id, group.revision, previewVariantId, packagingTemplate, packagingPreviewRefreshId,
    ]);
    if (packagingMetadataLoadedKey.current === metadataKey) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const query = new URLSearchParams({ variantId: previewVariantId, template: packagingTemplate, metadata: '1' });
        const next = await responseBody<PackagingPreviewData>(
          await fetch(`/api/final-edit-groups/${encodeURIComponent(group.id)}/packaging-preview?${query}`, { signal: controller.signal }),
        );
        if (!controller.signal.aborted) {
          packagingMetadataLoadedKey.current = metadataKey;
          setPackagingPreview(next);
          setPackagingPreviewError('');
          // 预览端点会按需补提取卖点并静默落库（派生缓存不 bump revision，组视图感知不到）：
          // 比对预览时间轴与组视图卖点，不一致即重拉组视图同步时间轴卖点轨——
          // 覆盖重新生成、异步重新提取等所有静默落库路径（屏幕有、时间轴无的断链实锤）。
          const cueKey = (cues: Array<{ id?: string; text: string; startSec: number; endSec: number }>) =>
            cues.map((cue) => `${cue.id ?? ''}${cue.text}${cue.startSec}${cue.endSec}`).join('~');
          const current = groupRef.current;
          const currentLayout = current.packaging.layoutResolution;
          if (cueKey(next.timeline?.pointCues ?? []) !== cueKey(current.packaging.pointCues ?? [])
            || next.layoutResolution?.status !== currentLayout?.status
            || next.layoutResolution?.geometryManifestHash !== currentLayout?.geometryManifestHash) {
            void reloadGroupRef.current(current.id).catch(() => undefined);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPackagingPreview(null);
          setPackagingPreviewError(error instanceof Error ? error.message : String(error));
        }
      }
    })();
    return () => controller.abort();
  }, [active, packagingEnabled, packagingTemplate, group.id, group.revision, previewVariantId, packagingPreviewRefreshId]);

  // 播放头转发（暂停态 rAF 节流 seek；播放态仅更新漂移基准）——沿用既有 playheadSec state，不新增订阅
  useEffect(() => {
    packagingSyncRef.current?.setPlayhead(effectivePlayheadSec);
  }, [effectivePlayheadSec]);

  const handlePreviewPlayingChange = useCallback((playing: boolean) => {
    packagingSyncRef.current?.setPlaying(playing);
  }, []);

  const attachPackagingOverlay = useCallback((element: HTMLIFrameElement | null) => {
    packagingIframeRef.current = element;
    packagingSyncRef.current?.attach(element);
    setOverlayMounted(Boolean(element));
  }, []);

  const mergePackagingPreviewVars = useCallback((saved: Partial<PackagingVars>) => {
    setPackagingPreview((current) => (current ? { ...current, vars: { ...current.vars, ...saved } } : current));
  }, []);

  const refreshPackagingPreview = useCallback(() => {
    setPackagingPreviewRefreshId((value) => value + 1);
  }, []);

  // 与批量共用 PR #14 的原地同步，布局保存和撤销不重建 iframe。
  const overlayStructureKey = JSON.stringify([previewVariantId, packagingPreviewStructureKey(previewPackagingConfig)]);
  const overlayConfig = previewPackagingConfig;
  const packagingOverlayKey = usePackagingPreviewGeometry(packagingIframeRef, overlayConfig, overlayStructureKey, busy, overlayMounted);
  const optimisticPreviewQuery = packagingOptimistic || previewPackagingConfig.layoutResolution?.status === 'resolved'
    ? '&optimistic=1'
    : '';
  const packagingOverlaySrc = packagingEnabled && previewVariantId
    ? `/api/final-edit-groups/${encodeURIComponent(group.id)}/packaging-preview?variantId=${encodeURIComponent(previewVariantId)}&template=${encodeURIComponent(packagingTemplate)}&format=html&sync=1&edit=1${optimisticPreviewQuery}`
    : '';
  const overlayReadyKey = `${packagingOverlayKey}|${packagingOverlaySrc}`;
  const [readyOverlay, setReadyOverlay] = useState<{ key: string; ready: boolean }>({ key: '', ready: false });
  const overlayReady = readyOverlay.key === overlayReadyKey && readyOverlay.ready;

  const previewPackagingVars = useMemo<Partial<PackagingVars>>(() => {
    const base = (packagingPreview?.vars ?? {}) as Partial<PackagingVars>;
    const defaults = (packagingPreview?.defaults ?? {}) as Partial<PackagingVars>;
    const overrides = previewPackagingConfig.varsOverrides ?? {};
    const next: Partial<PackagingVars> = {};
    for (const key of ['title', 'subtitle', 'point1', 'point2', 'point3'] as const) {
      if (overrides[key] !== undefined) next[key] = overrides[key];
      else if (defaults[key] !== undefined) next[key] = defaults[key];
      else if (typeof base[key] === 'string') next[key] = base[key];
    }
    return next;
  }, [packagingPreview, previewPackagingConfig.varsOverrides]);
  const previewPackagingCues = useMemo<NonNullable<FinalEditPackagingConfig['pointCues']>>(() => {
    const cues = previewPackagingConfig.pointCues ?? packagingPreview?.timeline.pointCues ?? [];
    return cues.map((cue) => ({
      id: cue.id ?? '',
      text: cue.text,
      startSec: cue.startSec,
      endSec: cue.endSec,
    }));
  }, [packagingPreview?.timeline.pointCues, previewPackagingConfig.pointCues]);
  const packagingTextSyncKey = useMemo(
    () => `${packagingPreviewTextKey(previewPackagingConfig)}|${JSON.stringify(previewPackagingVars)}`,
    [previewPackagingConfig, previewPackagingVars],
  );

  useEffect(() => {
    if (!active || !packagingEnabled || !previewVariantId) return;
    const frame = packagingIframeRef.current;
    if (!frame) return;
    const apply = () => {
      if (!frame.contentDocument?.querySelector('[data-point-id]')) return;
      syncPackagingPreviewText(frame, previewPackagingVars, previewPackagingCues);
      markPackagingFirstPaint();
    };
    apply();
    frame.addEventListener('load', apply);
    return () => frame.removeEventListener('load', apply);
  }, [active, markPackagingFirstPaint, overlayMounted, packagingEnabled, packagingOverlaySrc,
    packagingTextSyncKey, previewPackagingCues, previewPackagingVars, previewVariantId]);

  const packagingLayoutStableKey = JSON.stringify([
    group.id, group.revision, previewVariantId,
    group.packaging.layoutResolution?.inputHash, selectedLayoutVariant?.layoutInputHash,
    packagingOptimistic?.token, previewPackagingConfig.template,
    previewPackagingConfig.varsOverrides, previewPackagingConfig.pointCues,
  ]);
  useEffect(() => {
    if (packagingLayoutReadyKeyRef.current !== packagingLayoutStableKey) {
      packagingLayoutReadyKeyRef.current = packagingLayoutStableKey;
      packagingLayoutReadyRef.current = false;
    }
    const timing = packagingTimingRef.current;
    if (!timing) return;
    const selected = group.variants.find((item) => item.id === previewVariantId);
    const resolution = group.packaging.layoutResolution;
    // v1 布局没有 layoutResolution；只要保存回包与乐观选择一致就视为稳定，
    // 否则「正在完成精确排版」会永久停留。
    const layoutReady = !resolution
      || (resolution.status === 'resolved' && resolution.inputHash === selected?.layoutInputHash);
    if (!selected || !layoutReady) return;
    if (!packagingPreviewConfigMatches(group.packaging, previewPackagingConfig)) return;
    packagingLayoutReadyRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      markPackagingLayoutStable();
      if (packagingOptimisticRef.current?.token === timing.token) clearPackagingOptimistic(timing.token);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [clearPackagingOptimistic, group.packaging, group.variants, markPackagingLayoutStable,
    packagingLayoutStableKey, previewPackagingConfig, previewVariantId]);

  const previousPreviewVariantRef = useRef(previewVariantId);
  useEffect(() => {
    if (previousPreviewVariantRef.current === previewVariantId) return;
    previousPreviewVariantRef.current = previewVariantId;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      packagingOptimisticTokenRef.current += 1;
      packagingOptimisticRef.current = null;
      setPackagingOptimistic(null);
      setPackagingSaveError('');
      packagingLayoutReadyRef.current = false;
      publishPackagingTiming(null);
      packagingMetadataLoadedKey.current = '';
      setPackagingPreview(null);
      setPackagingPreviewError('');
      setReadyOverlay({ key: '', ready: false });
    });
    return () => { cancelled = true; };
  }, [previewVariantId, publishPackagingTiming]);

  useEffect(() => {
    if (active) return;
    packagingSyncRef.current?.setPlaying(false);
  }, [active]);

  // §6 编辑模式三态：封面段（播放头 < coverSec）封面 point1-3 可拖（only=null）——封面段正片气泡本就不可见，
  // 封面编辑必须优先于选中态（否则选中过正片卖点后封面全部被 only 过滤锁死，2026-10-09 实锤）；
  // 正片段且选中卖点 → 仅该条可拖（only=cue:<id>）；其余关闭。
  const packagingCoverSec = packagingPreview?.timeline.coverSec ?? FINAL_EDIT_INTRO_FRAMES / FPS;
  const packagingEditModeKey = !packagingEnabled
    ? 'off'
    : effectivePlayheadSec < packagingCoverSec
      ? 'cover'
      : timelineSelectedPointId
        ? `cue:${timelineSelectedPointId}`
        : 'off';
  const packagingEditActive = packagingEditModeKey !== 'off';

  // iframe load 后与三态变化时写 contentWindow.__editMode（同源可用；跨域/文档销毁静默降级——桥内读不到即不激活）。
  // overlayMounted 入依赖：预览 JSON 到达前 iframe 未挂载，effect 首跑必落空——F5 且播放头在封面段时
  // modeKey/overlayKey 此后均不再变化，__editMode 永远写不进（2026-10-10 验收竞态实锤：点击全放行选不中）
  useEffect(() => {
    const mode: { active: boolean; only: string | null } = packagingEditModeKey === 'off'
      ? { active: false, only: null }
      : packagingEditModeKey === 'cover'
        ? { active: true, only: null }
        : { active: true, only: packagingEditModeKey };
    const iframe = packagingIframeRef.current;
    if (!iframe) return;
    const apply = () => {
      try {
        const win = iframe.contentWindow as (Window & { __editMode?: { active: boolean; only: string | null } }) | null;
        if (win) win.__editMode = mode;
      } catch { /* 跨域或文档已销毁：静默降级 */ }
    };
    apply();
    iframe.addEventListener('load', apply);
    return () => iframe.removeEventListener('load', apply);
  }, [packagingEditModeKey, packagingOverlayKey, overlayMounted]);

  // 贴纸空间编辑：选中实例且播放头落在其时间区间内才激活独立桥；磁吸开关与时间轴共用。
  const stickerEditModeKey = stickerEditActive ? timelineSelectedStickerId : '';
  useEffect(() => {
    const iframe = packagingIframeRef.current;
    if (!iframe) return;
    const apply = () => {
      try {
        const win = iframe.contentWindow as (Window & {
          __stickerEditMode?: { active: boolean; only: string | null; snapEnabled: boolean };
          __packagingStickerEditBridge?: { sync?: () => void };
        }) | null;
        if (!win) return;
        win.__stickerEditMode = { active: Boolean(stickerEditModeKey), only: stickerEditModeKey || null, snapEnabled: timelineSnapEnabled };
        win.__packagingStickerEditBridge?.sync?.();
      } catch { /* 文档切换期间等待下一次 load 或状态同步 */ }
    };
    apply();
    iframe.addEventListener('load', apply);
    return () => iframe.removeEventListener('load', apply);
  }, [stickerEditModeKey, packagingOverlayKey, overlayMounted, timelineSnapEnabled]);

  // 「+ 卖点」默认文案：当前播放头处字幕句（与 FinalEditPreview 同口径：bodyTimeUs=(playhead-INTRO)*1e6*rate）
  const playbackRateForCueLookup = group.script.narrationConfig.playbackRate;
  const activeCueText = useMemo(() => {
    if (effectivePlayheadSec < packagingCoverSec) return '';
    const bodyTimeUs = (effectivePlayheadSec - packagingCoverSec) * 1_000_000 * playbackRateForCueLookup;
    return group.subtitleCues.find((cue) => bodyTimeUs >= cue.startUs && bodyTimeUs < cue.endUs)?.text ?? '';
  }, [effectivePlayheadSec, packagingCoverSec, playbackRateForCueLookup, group.subtitleCues]);

  const blockingIssues = variant.issues.filter((issue) => issue.severity === 'blocking');
  const warningIssues = variant.issues.filter((issue) => issue.severity === 'warning');
  const diagnosticsSummary = [
    blockingIssues.length > 0 ? `${blockingIssues.length} 项需处理` : '',
    warningIssues.length > 0 ? `${warningIssues.length} 条提醒` : '',
  ].filter(Boolean).join(' · ');
  const selectedAssetKey = selectedClip ? group.assets.find((asset) => asset.videoJobId === selectedClip.videoJobId)?.assetKey : null;
  const selectedMatchReason = selectedClip && selectedAssetKey
    ? variant.matchDiagnostics?.selectionReasons.find((reason) => reason.sentenceId === selectedClip.boundSegmentId && reason.assetKey === selectedAssetKey)
    : null;
  const selectedMatchReasonLabel = selectedMatchReason ? ({
    manual_lock: '手动锁定',
    opening_priority: '分镜开场',
    semantic_primary: '语义首选',
    semantic_backoff: '语义降级',
    keyword_fallback: '关键词兜底',
    material_length_fallback: '短素材拼接',
    scene_reuse_fallback: '场景复用',
  } as const)[selectedMatchReason.reason] : null;

  const openMaterialPreview = (materialKey: string) => {
    setPreviewMaterialKey(materialKey);
    setPreviewMode('material');
    setPreviewStopRequestId((value) => value + 1);
  };

  if (!variant) {
    return (
      <main className={styles.mainCol}>
        <div className={styles.emptyState}><strong>还没有可预览的成片草稿</strong><span>返回智能创作，等待后台四个阶段完成后再进入。</span></div>
      </main>
    );
  }

  return (
    <>
      {/* 素材替换列 */}
      <aside className={styles.replaceCol}>
        <button type="button" className={styles.collapseBtn} title="隐藏素材替换" onClick={() => onRepCollapse(true)}>‹</button>
        <button type="button" className={styles.expandBtn} title="展开素材替换" onClick={() => onRepCollapse(false)}>›</button>
        <section className={`${styles.panel} ${styles.panelGrow}`}>
          <h3><Icon name="retry" size={15} />素材调整</h3>
          <div className={styles.hintLine} style={{ color: '#B25E00' }}>{selectedClip && firstInsertableGap
            ? `可直接将下方素材拖到时间轴片段上替换，或拖到 ${((firstInsertableGap.endFrame - firstInsertableGap.startFrame) / FPS).toFixed(2)}s 空缺处插入；也可单击选中后点下方按钮。`
            : selectedClip
              ? '可直接将下方素材拖到时间轴片段上替换，或单击选中后点“替换当前片段”；裁剪或删除可腾出插入空缺。'
              : firstInsertableGap
                ? `时间轴有 ${((firstInsertableGap.endFrame - firstInsertableGap.startFrame) / FPS).toFixed(2)}s 空缺。可直接拖入素材到空缺处，或选中后点“添加到缺口”。`
                : '可直接将下方素材拖到时间轴片段上替换；点“预览”查看视频，右键片段可删除并腾出插入空缺。'}</div>
          <div className={styles.replaceSelection} aria-live="polite">
            <span className={styles.replaceSelectionName} title={materialName(selectedMaterial)}>
              {selectedMaterial ? `已选：${materialName(selectedMaterial)}${!materialEditable(selectedMaterial) ? '（素材文件或时长未就绪）' : ''}` : '尚未选择素材'}
            </span>
            <div className={styles.replaceActions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.small}`}
                disabled={busy || !materialEditable(selectedMaterial) || !selectedClip}
                title={!selectedClip ? '先在时间轴单击选中要替换的片段' : !selectedMaterial ? '先在下方选择素材' : !materialEditable(selectedMaterial) ? '素材文件或时长未就绪' : undefined}
                onClick={() => selectedMaterial && replaceClipAsset(selectedMaterial)}
              >替换当前片段</button>
              <button
                type="button"
                className={`${styles.btn} ${styles.small} ${styles.primary}`}
                disabled={busy || !materialEditable(selectedMaterial) || !firstInsertableGap}
                title={!firstInsertableGap ? '时间轴当前没有可插入的缺口' : !selectedMaterial ? '先在下方选择素材' : !materialEditable(selectedMaterial) ? '素材文件或时长未就绪' : undefined}
                onClick={() => selectedMaterial && insertClipAsset(selectedMaterial)}
              ><Icon name="plus" size={12} />添加到缺口</button>
            </div>
          </div>
          <div className={styles.replaceList}>
            {group.assets.map((asset) => {
              const materialKey = asset.assetKey || asset.videoJobId;
              const materialSelected = materialKey === selectedMaterialKey;
              const canUseMaterial = materialEditable(asset);
              return (
                <div
                  className={`${styles.replaceItem} ${draggedMaterial?.materialKey === materialKey ? styles.replaceItemDragging : ''}`}
                  key={materialKey}
                  data-material-key={materialKey}
                  draggable={!busy && canUseMaterial}
                  onDragStart={(event) => {
                    if (!active || coverOpen || busy || !canUseMaterial) { event.preventDefault(); return; }
                    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
                    event.dataTransfer.effectAllowed = 'copy';
                    event.dataTransfer.setData(MATERIAL_DRAG_TYPE, token);
                    setSelectedMaterialKey(materialKey);
                    setMaterialDrag({ token, materialKey, fingerprint: asset.fingerprint, variantId: variant.id, revision: variant.revision });
                  }}
                  onDragEnd={() => setMaterialDrag(null)}
                >
                  <button
                    type="button"
                    className={`${styles.rep} ${materialSelected ? styles.repActive : ''} ${canUseMaterial && !busy ? styles.repDraggable : ''}`}
                    disabled={busy}
                    aria-pressed={materialSelected}
                    onClick={() => setSelectedMaterialKey(materialKey)}
                    title={`选择素材「${materialName(asset)}」`}
                  >
                    <span className={styles.repThumb}>
                      {asset.thumbnailUrl ? <img src={asset.thumbnailUrl} alt="" draggable={false} loading="lazy" decoding="async" /> : <Icon name="video" size={14} />}
                    </span>
                    <span className={styles.repInfo}>
                      <span className={styles.repN}>{materialName(asset)}</span>
                      <span className={styles.repM}>{(asset.durationUs / 1_000_000).toFixed(1)}s · {asset.source === 'external' ? '外部导入' : '第 4 步视频'} · {asset.analysisStatus === 'local' ? '本地切镜' : asset.analysisStatus === 'succeeded' ? '已分析' : asset.analysisStatus === 'failed' ? '分析失败' : '待分析'}{!canUseMaterial ? '（素材文件或时长未就绪）' : asset.analysisStatus !== 'succeeded' ? '（可直接使用）' : ''}</span>
                    </span>
                    {materialSelected
                      ? <span className={`${styles.chip} ${styles.chipBlue}`}><Icon name="check" size={10} />已选</span>
                      : usedVideoJobIds.has(asset.videoJobId) && <span className={`${styles.chip} ${styles.chipGreen}`}>已用</span>}
                  </button>
                  <div className={styles.replaceItemActions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.small} ${styles.replacePreviewButton}`}
                      aria-label={`预览素材 ${materialName(asset)}`}
                      disabled={!asset.previewUrl && !asset.thumbnailUrl}
                      onClick={() => openMaterialPreview(materialKey)}
                    >预览</button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </aside>
      <div className={styles.rz} role="separator" aria-orientation="vertical" title="拖拽调整宽度" onPointerDown={onResizeStart('rep')} />

      {/* 主区：工具行 + 大纸 */}
      <main ref={previewRootRef} className={styles.mainCol}>
        <div className={styles.t3Toolbar}>
          <span className={styles.t3Title}>预览调整</span>
          <span className={`${styles.chip} ${styles.chipGrey}`}>{orderedClips.length} 片段</span>
          <span className={`${styles.chip} ${styles.chipBlue}`}>总时长 {totalSec.toFixed(1)}s</span>
          <span className={`${styles.chip} ${narrationMatch ? styles.chipGreen : styles.chipGrey}`}>口播 {narrationSec.toFixed(1)}s {narrationMatch ? '✓' : '⚠'}</span>
          {diagnosticsSummary && (
            <button
              ref={diagnosticsTriggerRef}
              type="button"
              className={`${styles.chip} ${styles.diagnosticsTrigger}`}
              data-blocking={blockingIssues.length > 0}
              aria-haspopup="dialog"
              title="查看预览诊断"
              onClick={() => setDiagnosticsOpen(true)}
            >
              <Icon name="alert" size={13} />{diagnosticsSummary}
            </button>
          )}
          <span className={`${styles.chip} ${styles.chipGrey}`} title="单击选中 | 拖拽排序 | 双击片段重选时段 | 右键视频/字幕删除 | 右键口播调速 | 双击字幕编辑">单击选中 · 拖拽排序 · 双击编辑 · 右键视频/字幕删除、口播调速</span>
          {selectedMatchReason && selectedMatchReasonLabel && (
            <span className={`${styles.chip} ${styles.chipBlue}`}>匹配：{selectedMatchReasonLabel} · {selectedMatchReason.score.toFixed(2)}</span>
          )}
          <span className={styles.spacer} />
          {(() => {
            const statusText = (layoutCommandPending ? '正在计算自动布局…' : busy ? '正在保存…' : message).replace(/\s+/g, ' ').trim();
            const isError = !layoutCommandPending && !busy && /(失败|未完成|不足|缺失|冲突|无效|错误|超时)/.test(statusText);
            if (!statusText) return null;
            if (!isError) {
              return (
                <span className={styles.flowHint} title={statusText} aria-live="polite">{statusText}</span>
              );
            }
            const shortLabel = statusText.startsWith('自动布局')
              ? '自动布局异常'
              : statusText.startsWith('保存失败')
                ? '保存失败'
                : '操作异常';
            return (
              <div ref={statusErrorWrapRef} className={styles.statusErrorWrap}>
                <button
                  type="button"
                  className={`${styles.chip} ${styles.statusErrorTrigger}`}
                  aria-expanded={statusErrorOpen}
                  aria-haspopup="dialog"
                  title="点击展开或收起报错详情"
                  onClick={() => setStatusErrorOpen((open) => !open)}
                >
                  <Icon name="alert" size={12} />
                  <span>{shortLabel}</span>
                  <span className={styles.statusErrorToggle}>{statusErrorOpen ? '收起' : '详情'}</span>
                </button>
                {statusErrorOpen && (
                  <div className={styles.statusErrorPopover} role="alert">
                    <div className={styles.statusErrorPopoverHead}>
                      <strong>{shortLabel}</strong>
                      <button type="button" className={styles.statusErrorClose} onClick={() => setStatusErrorOpen(false)}>收起</button>
                    </div>
                    <p className={styles.statusErrorPopoverBody}>{statusText}</p>
                  </div>
                )}
              </div>
            );
          })()}
          {layoutCommandPending && <button type="button" className={`${styles.btn} ${styles.small}`} onClick={cancelLayoutCommand}>取消自动布局</button>}
          {group.variants.length > 1 && (
            <select aria-label="选择成片草稿" value={variant.id} onChange={(event) => { setSelectedVariantId(event.target.value); clearHistory(); setSelectedCueId(''); setSelectedClipId(''); setSelectedMaterialKey(''); setPreviewMaterialKey(''); setPreviewMode('output'); setTrimClip(null); setPlayheadSec(0); }}>
              {group.variants.map((item) => <option key={item.id} value={item.id}>成片 {item.indexNum} · {item.outputPreset.replace('x', ':')}</option>)}
            </select>
          )}
          <button type="button" className={`${styles.btn} ${styles.primary}`} disabled={busy} onClick={() => onExport(variant.id)}>下一步：导出</button>
        </div>

        <Dialog open={active && diagnosticsOpen} title="预览诊断" onClose={closeDiagnostics}>
          {[
            { title: '需处理', issues: blockingIssues, style: styles.errorBanner },
            { title: '提醒', issues: warningIssues, style: styles.warningNotice },
          ].map(({ title, issues, style }) => issues.length > 0 && (
            <section key={title} className={`${style} ${styles.diagnosticsSection}`}>
              <h3>{title}</h3>
              <ul>
                {issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}
              </ul>
            </section>
          ))}
        </Dialog>

        <div className={styles.bigPaper} data-preview-preset={variant.outputPreset}>
          <div className={styles.previewModeHeader}>
            <div
              className={styles.previewModeTabs}
              role="tablist"
              aria-label="预览内容"
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                const nextMode: PreviewMode = previewMode === 'output' ? 'material' : 'output';
                setPreviewMode(nextMode);
                previewTabRefs.current[nextMode]?.focus();
              }}
            >
              <button
                type="button"
                role="tab"
                id="mixcut-output-preview-tab"
                aria-controls="mixcut-preview-panel"
                aria-selected={previewMode === 'output'}
                tabIndex={previewMode === 'output' ? 0 : -1}
                ref={(element) => { previewTabRefs.current.output = element; }}
                className={`${styles.previewModeTab} ${previewMode === 'output' ? styles.previewModeTabActive : ''}`}
                onClick={() => setPreviewMode('output')}
              >成片预览</button>
              <button
                type="button"
                role="tab"
                id="mixcut-material-preview-tab"
                aria-controls="mixcut-preview-panel"
                aria-selected={previewMode === 'material'}
                tabIndex={previewMode === 'material' ? 0 : -1}
                ref={(element) => { previewTabRefs.current.material = element; }}
                className={`${styles.previewModeTab} ${previewMode === 'material' ? styles.previewModeTabActive : ''}`}
                onClick={() => setPreviewMode('material')}
              >素材预览</button>
            </div>
            <span className={styles.previewModeLabel} title={materialName(previewMaterial)}>
              {previewMode === 'material' ? (materialName(previewMaterial) || '请从左侧素材列表点击“预览”') : '实时合成预览'}
            </span>
          </div>
          <div
            id="mixcut-preview-panel"
            role="tabpanel"
            aria-labelledby={previewMode === 'output' ? 'mixcut-output-preview-tab' : 'mixcut-material-preview-tab'}
            className={styles.previewModePanel}
          >
            <div className={styles.previewWrap}>
                <div className={styles.previewFrame} data-preview-preset={variant.outputPreset} onPointerDown={probePackagingHit}>
                {previewMode === 'material' ? (
                  <div className={styles.materialPreview} data-testid="mixcut-material-preview">
                    {previewMaterial?.previewUrl ? (
                      <video
                        ref={materialVideoRef}
                        key={`material-preview-${previewMaterial.assetKey || previewMaterial.videoJobId}`}
                        className={styles.materialPreviewVideo}
                        src={previewMaterial.previewUrl}
                        controls
                        muted
                        playsInline
                        preload="metadata"
                        poster={previewMaterial.thumbnailUrl}
                        aria-label={`素材预览：${materialName(previewMaterial)}`}
                      />
                    ) : previewMaterial?.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img className={styles.materialPreviewImage} src={previewMaterial.thumbnailUrl} alt={materialName(previewMaterial)} loading="lazy" decoding="async" />
                    ) : (
                      <p className={styles.materialPreviewEmpty}>请从左侧素材列表点击“预览”</p>
                    )}
                    {previewMaterial && <p className={styles.materialPreviewName} title={materialName(previewMaterial)}>{materialName(previewMaterial)}</p>}
                    {materialRecovery.state === 'pending' && <p role="status">视频预览准备中…</p>}
                    {materialRecovery.state === 'failed' && <button type="button" className={styles.btn} onClick={materialRecovery.retry}>重试预览</button>}
                  </div>
                ) : (
                  <FinalEditPreview
                    group={group}
                    variant={trimPreviewVariant ?? variant}
                    assets={group.assets}
                    selectedAsset={null}
                    playheadSec={effectivePlayheadSec}
                    seekRequestId={seekRequestId}
                    stopRequestId={previewStopRequestId}
                    active={active}
                    overlayReady={!packagingOverlaySrc || overlayReady}
                    trimPreviewActive={Boolean(trimClip)}
                    textTarget={null}
                    narrationGainDb={effectiveNarrationGainDb}
                    bgmGainDb={effectiveBgmGainDb}
                overlay={packagingOverlaySrc ? (
                  <>
                    <iframe
                      key={packagingOverlayKey}
                      ref={attachPackagingOverlay}
                      data-packaging-overlay=""
                      src={packagingOverlaySrc}
                      onLoad={() => setReadyOverlay({ key: overlayReadyKey, ready: true })}
                      title="包装效果叠加层"
                      aria-hidden="true"
                      tabIndex={-1}
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0, colorScheme: 'light', pointerEvents: packagingEditActive || stickerEditActive ? 'auto' : 'none' }}
                    />
                    {draggedStickerChoice && (
                      <div
                        className={styles.stickerDropSurface}
                        data-testid="sticker-drop-surface"
                        onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
                        onDrop={(event) => {
                          event.preventDefault();
                          const choice = draggedStickerChoice;
                          setDraggedStickerChoice(null);
                          const bounds = event.currentTarget.getBoundingClientRect();
                          if (bounds.width <= 0 || bounds.height <= 0) return;
                          handleAddSticker(choice, {
                            x: Math.min(100, Math.max(0, (event.clientX - bounds.left) / bounds.width * 100)),
                            y: Math.min(100, Math.max(0, (event.clientY - bounds.top) / bounds.height * 100)),
                          });
                        }}
                      ><span>松开以放置贴纸</span></div>
                    )}
                  </>
                ) : null}
                    onPlaybackStart={() => setAuditionStopRequestId((value) => value + 1)}
                    onPlayheadChange={handlePlayheadChange}
                    onPlayingChange={handlePreviewPlayingChange}
                    onTextPositionChange={() => undefined}
                  />
                )}
              </div>
            </div>
          </div>

          {/* §B 画面内文字直改浮框（桥 dblclick 上报打开） */}
          {packagingTextEdit && (
            <PackagingTextEditPopover
              textEdit={packagingTextEdit}
              initialText={packagingTextEdit.initialText}
              onCommit={(value) => commitPackagingTextEdit(packagingTextEdit.pointId, value)}
              onCancel={() => openPackagingTextEdit(null)}
            />
          )}

          {trimClip && (
            <TrimEditor
              key={trimClip.id}
              clip={trimClip}
              clipIndex={Math.max(0, trimClipIndex)}
              asset={trimAsset}
              disabled={busy}
              onPreview={(sourceInSec) => {
                setTrimPreviewInFrame(Math.round(sourceInSec * FPS));
                setPreviewMode('output');
                seek((FINAL_EDIT_INTRO_FRAMES + trimClip.timelineInFrame) / FPS);
              }}
              onCommit={(sourceInFrame, sourceOutFrame) => applyVariant({
                type: 'trim_clip',
                clipId: trimClip.id,
                sourceInFrame,
                sourceOutFrame,
                timelineInFrame: trimClip.timelineInFrame,
                timelineOutFrame: trimClip.timelineOutFrame,
              })}
              onClose={() => setTrimClip(null)}
            />
          )}

          <MixcutTimeline
            key={variant.id}
            variant={variant}
            cues={group.subtitleCues}
            subtitleStyle={active && !group.reassembled ? group.textStyles[variant.outputPreset].subtitle : null}
            assets={group.assets}
            selectedClipId={selectedClipId}
            selectedCueId={timelineSelectedCueId}
            playheadSec={effectivePlayheadSec}
            disabled={busy}
            active={active && !coverOpen && previewMode === 'output'}
            onTogglePlay={() => previewRootRef.current?.querySelector<HTMLButtonElement>('[data-mixcut-toggle-play]')?.click()}
            onUndo={() => void restoreHistory(false)}
            onRedo={() => void restoreHistory(true)}
            canUndo={historyAvailable.undo}
            canRedo={historyAvailable.redo}
            onSeek={seek}
            onSelectClip={(clipId) => {
              setSelectedClipId(clipId);
              setSelectedCueId('');
              const clip = variant.timeline.clips.find((item) => item.id === clipId);
              if (clip) { setPreviewMode('output'); seek((20 + clip.timelineInFrame) / FPS); }
            }}
            onSelectCue={(cueId, seekSec) => {
              setSelectedCueId(cueId);
              setSelectedClipId('');
              if (seekSec !== undefined) {
                setPointSelection('');
                setStickerSelection('');
                setTrimClip(null);
                setPreviewMode('output');
                seek(seekSec);
              }
            }}
            onVariantCommand={(command) => applyVariant(command)}
            onGroupCommand={applyGroup}
            onTrimClip={openTrim}
            onEditCueText={(cueId, text) => void applyGroup({ type: 'set_subtitle_cue_text', cueId, text })}
            narrationPlaybackRate={group.script.narrationConfig.playbackRate}
            narrationDurationSec={narrationSec}
            onNarrationPlaybackRatePreview={previewNarrationPlaybackRate}
            onNarrationPlaybackRateCommit={(playbackRate) => void applyGroup({ type: 'set_narration_playback_rate', playbackRate })}
            bgmTrackName={selectedBgmTrack?.filename ?? null}
            pointCues={previewPackagingConfig.pointCues ?? []}
            coverSec={packagingCoverSec}
            selectedPointId={timelineSelectedPointId}
            packagingEnabled={packagingEnabled}
            packagingTemplate={packagingTemplate}
            activeCueText={activeCueText}
            onSelectPoint={handleSelectPoint}
            onPointsChange={applyPointCues}
            stickers={packagingStickers}
            selectedStickerId={timelineSelectedStickerId}
            snapEnabled={timelineSnapEnabled}
            onSnapEnabledChange={setTimelineSnapEnabled}
            onSelectSticker={handleSelectSticker}
            onStickersChange={handleTimelineStickersChange}
            onDeleteSticker={handleDeleteSticker}
            resolveStickerCenter={resolveStickerCenter}
            draggedMaterial={draggedMaterial}
            onDropMaterialOnClip={handleDropMaterialOnClip}
            onDropMaterialInGap={handleDropMaterialInGap}
          />
        </div>
      </main>
      <div className={styles.rz} role="separator" aria-orientation="vertical" title="拖拽调整宽度" onPointerDown={onResizeStart('rgt')} />

      {/* 右栏：字幕样式 / 背景音乐 / 口播音频变速与音量 / 封面 */}
      <aside className={styles.rightCol}>
        <button type="button" className={styles.collapseBtn} title="隐藏面板" onClick={() => onRgtCollapse(true)}>›</button>
        <button type="button" className={styles.expandBtn} title="展开面板" onClick={() => onRgtCollapse(false)}>‹</button>

        {selectedClip && <VideoPlaybackRateControl key={`speed:${selectedClip.id}`} value={selectedClip.playbackRate ?? 1} disabled={busy}
          onCommit={(playbackRate) => applyVariant({ type: 'set_clip_playback_rate', clipId: selectedClip.id, playbackRate })} />}

        {selectedClip && <ClipFramingControl key={`framing:${selectedClip.id}`} clip={selectedClip} disabled={busy}
          onPreview={(framing) => {
            const current = groupRef.current;
            publishGroup({ ...current, variants: current.variants.map((item) => item.id === variant.id ? { ...item, timeline: { ...item.timeline, clips: item.timeline.clips.map((clip) => clip.id === selectedClip.id ? { ...clip, framing } : clip) } } : item) });
          }}
          onCommit={(framing) => void applyVariant({ type: 'set_framing', clipId: selectedClip.id, ...framing })}
        />}
        <PackagingCard
          group={group}
          previewConfig={previewPackagingConfig}
          variantId={variant.id}
          preview={packagingPreview}
          previewError={packagingPreviewError}
          saveError={packagingSaveError}
          layoutPending={packagingLayoutPending}
          busy={busy}
          activeTab={packagingCardTab}
          onTabChange={setPackagingCardTab}
          stickerPanel={(
            <StickerPanel
              active={packagingCardTab === 'stickers'}
              enabled={packagingEnabled}
              busy={busy}
              template={packagingTemplate}
              stickers={packagingStickers}
              selectedSticker={selectedSticker}
              defaultAnimation={stickerDefaultAnimation}
              addBlockedReason={stickerAddBlockedReason}
              autoLayoutBlockedReason={autoLayoutBlockedReason}
              onAdd={(choice) => handleAddSticker(choice)}
              onDragStart={setDraggedStickerChoice}
              onDragEnd={() => setDraggedStickerChoice(null)}
              onPatchSticker={applyStickerPatch}
              onDefaultAnimationChange={handleDefaultAnimationChange}
              onApplyAnimationToAll={handleApplyAnimationToAll}
              onPlaySticker={playStickerOnce}
              onAutoLayout={handleAutoLayout}
            />
          )}
          onApplyGroup={applyPackagingGroup}
          onPreviewTemplate={(templateId) => beginPackagingOptimistic('template', {
            template: templateId as FinalEditPackagingConfig['template'],
          })}
          onSeek={seek}
          onPreviewVarsMerge={mergePackagingPreviewVars}
          onPreviewRefresh={refreshPackagingPreview}
          onReextractPoints={handleReextractPoints}
        />

        <section className={styles.rcard}>
          <h4><Icon name="text" size={15} />字幕样式</h4>
          <div className={styles.ctlRow} style={{ justifyContent: 'flex-end', marginBottom: 6 }}>
            <button type="button" className={styles.linkBtn} onClick={() => void applyGroup({ type: 'reset_text_style', preset: variant.outputPreset, target: 'subtitle' })}>恢复默认</button>
          </div>
          <StyleEditor
            key={`subtitle-style-${variant.outputPreset}-${group.revision}`}
            value={group.textStyles[variant.outputPreset].subtitle}
            onPreview={previewSubtitleStyle}
            onCommit={(style) => void applyGroup({ type: 'set_text_style', preset: variant.outputPreset, target: 'subtitle', style })}
          />
        </section>

        <BgmCard
          key={`bgm-${group.id}-${variant.id}`}
          scopeId={group.id}
          tracks={group.bgmTracks}
          bgm={variant.bgm}
          revision={variant.revision}
          disabled={busy}
          active={active}
          stopRequestId={auditionStopRequestId}
          onAuditionStart={() => setPreviewStopRequestId((value) => value + 1)}
          onCommand={applyVariant}
          onGainPreview={previewBgmGain}
          onGainCommit={commitBgmGain}
          onImportFiles={importBgmFiles}
        />

        <section className={styles.rcard} data-testid="mixcut-narration-speed-card">
          <h4><Icon name="speaker" size={15} />口播音频变速</h4>
          <div className={styles.narrationSpeedSummary}>
            <span>整条口播音轨</span>
            <strong>{group.script.narrationConfig.playbackRate.toFixed(1)}x</strong>
          </div>
          <p className={styles.narrationSpeedCardHint}>同步调整口播、字幕与成片时长</p>
          <NarrationPlaybackRateControl
            idPrefix="mixcut-narration-sidebar-speed"
            value={group.script.narrationConfig.playbackRate}
            disabled={busy}
            showPresets
            ariaLabelPrefix="右侧音频倍速"
            onPreview={previewNarrationPlaybackRate}
            onCommit={(playbackRate) => void applyGroup({ type: 'set_narration_playback_rate', playbackRate })}
          />
        </section>

        <section className={styles.rcard} data-testid="mixcut-narration-volume-card">
          <h4><Icon name="speaker" size={15} />口播音量</h4>
          <div className={styles.narrationSpeedSummary}>
            <span>整条口播音轨</span>
            <strong>{effectiveNarrationGainDb.toFixed(0)} dB</strong>
          </div>
          <p className={styles.narrationSpeedCardHint}>只调整口播响度，不改变口播内容与成片时长</p>
          <NarrationGainControl
            idPrefix="mixcut-narration-sidebar-gain"
            value={persistedNarrationGainDb}
            disabled={busy}
            ariaLabelPrefix="右侧口播音量"
            onPreview={previewNarrationGain}
            onCommit={commitNarrationGain}
          />
        </section>

        <section className={styles.rcard}>
          <button type="button" className={styles.coverEntry} onClick={() => setCoverOpen(true)}>
            <span className={styles.coverThumb}>
              {variant.cover.sourceUrl ? <CoverThumbnail group={group} variant={variant} /> : <Icon name="image" size={18} />}
            </span>
            <span>
              <span className={styles.coverEntryT} style={{ display: 'block' }}>视频封面设置</span>
              <span className={styles.coverEntryS} style={{ display: 'block' }}>{variant.cover.sourceUrl ? '已自定义' : '默认封面'} · {variant.outputPreset.replace('x', ':')}{coverSourceIndex >= 0 ? ` · 片段 #${coverSourceIndex + 1}` : ''}</span>
            </span>
            <span className={styles.coverEntryGo}><Icon name="chevron-right" size={16} /></span>
          </button>
        </section>
      </aside>

      {coverOpen && <CoverEditorDrawer
        active={active}
        group={group}
        variant={variant}
        busy={busy}
        onClose={closeCover}
        onApply={(draft: CoverEditorDraft) => applyGroup((current) => {
          const currentVariant = current.variants.find((item) => item.id === variant.id) || current.variants[0];
          if (!currentVariant) throw new Error('当前没有可编辑的成片草稿');
          return { type: 'apply_cover_editor', variantId: currentVariant.id, expectedVariantRevision: currentVariant.revision, draft };
        })}
      />}
    </>
  );
}

function CoverThumbnail({ group, variant }: { group: FinalEditGroupView; variant: FinalEditVariantView }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const output = OUTPUT_PRESETS[variant.outputPreset];
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !variant.cover.sourceUrl) return;
    canvas.width = output.width;
    canvas.height = output.height;
    const context = canvas.getContext('2d');
    if (!context) return;
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (cancelled) return;
      const primary = group.textStyles[variant.outputPreset].coverPrimary;
      const secondary = group.textStyles[variant.outputPreset].coverSecondary;
      void Promise.all([
        ensureServerFontLoaded(primary.fontFamily),
        ensureServerFontLoaded(secondary.fontFamily),
        document.fonts.load(textStyleFont(primary), group.coverTitle.primary.text),
        document.fonts.load(textStyleFont(secondary), group.coverTitle.secondary.text),
      ]).catch(() => undefined).then(() => {
        if (cancelled) return;
        drawFramedImage(context, image, variant.cover.framing);
        // §4 封面标题点选启用：关闭时缩略图不画主/副标题
        if (!group.coverTitle.enabled) return;
        drawText(context, group.coverTitle.primary.text, primary);
        drawText(context, group.coverTitle.secondary.text, secondary);
      });
    };
    image.src = variant.cover.sourceUrl;
    return () => { cancelled = true; };
  }, [group.coverTitle.enabled, group.coverTitle.primary.text, group.coverTitle.secondary.text, group.textStyles, output.height, output.width, variant.cover.framing, variant.cover.sourceUrl, variant.outputPreset]);
  return <canvas ref={canvasRef} width={output.width} height={output.height} aria-label="当前真实封面" />;
}
