'use client';

import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_FRAMES } from '@/lib/media-core/render-contract';
import { clamp, filmCaptionSvg, resolveFilmCoverTitleParts, resolveFilmSubtitleStyle, syncFilmPointStickers, STICKERS, type Position } from '@/lib/one-click-film/packaging-edit';
import { applyPackagingStickerEdit, createManualPackagingSticker, MAX_STICKER_INSTANCES, planStickerFramesAtPlayhead, STICKER_MIN_DURATION_FRAMES, type PackagingStickerEditPatch } from '@/lib/media-core/packaging-stickers';
import { measureSubtitleOverflowWidths, subtitleOverflowIds } from '@/lib/media-core/subtitle-overflow';
import type { PackagingOptions, PackagingRecord, TextCue } from '@/lib/one-click-film/packaging';
import {
  addPointCueAt,
  addSubtitleCueAt,
  createDraftHistory,
  deletePointCue,
  deleteSubtitleCue,
  mergeSubtitleWithNext,
  pushDraftHistory,
  redoDraft,
  splitPointCueAt,
  splitSubtitleCueAt,
  undoDraft,
  type PackagingDraftSnapshot,
} from '@/lib/one-click-film/packaging-timeline-ops';
import { fallbackFilmCover, resolveFilmCoverMedia, type FilmCoverMedia } from '@/lib/one-click-film/cover-media';
import type { CoverFraming } from '@/lib/media-core/cover-types';
import { FilmCoverAutoControls } from './FilmCoverAutoControls';
import { FilmCoverPanel } from './FilmCoverPanel';
import { FilmCoverFramingPreview } from './FilmCoverFramingPreview';
import { PackagingTimeline, type PackagingTrack, type TimelineClip, type TimelineOverflowItem, type TimelineTool } from './PackagingTimeline';
import { useShotThumbnails } from './useShotThumbnails';
import { ensureServerFontLoaded } from '@/components/system-fonts';
import BatchTextStyleEditor from '@/components/batch-production/BatchTextStyleEditor';
import { PackagingAppearanceControls } from '@/components/packaging/PackagingAppearanceControls';
import PackagingOverlay from '@/components/packaging/PackagingOverlay';
import { StickerPanel, type StickerAssetChoice } from '@/components/mixcut/StickerPanel';
import { BgmTrackOptions } from '@/components/ui/BgmTrackOptions';
import { Segmented, ToolbarButton } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import { TimelineShortcutsDialog, type TimelineShortcut } from '@/components/timeline/TimelineShortcutsDialog';
import { ShotInspector, type FilmReview } from './ReviewStage';
import type { FilmImage, FilmEntry } from './types';
import styles from './one-click-film.module.css';

export type PackagingMedia = {
  url: string | null;
  poster?: string;
  durationSec: number;
  sharedFonts: boolean;
  signature: string;
  review: FilmReview;
};
type Tab = 'picture' | 'subtitle' | 'packaging' | 'sticker' | 'music';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'picture', label: '镜头' }, { id: 'subtitle', label: '字幕' }, { id: 'packaging', label: '花字包装' },
  { id: 'sticker', label: '贴纸' }, { id: 'music', label: '配乐' },
];
const frameSec = 1 / FINAL_EDIT_FPS;
const CENTERED_COVER: CoverFraming = { scale: 1, offsetX: 0, offsetY: 0 };
const ONE_CLICK_FILM_SHORTCUTS: readonly TimelineShortcut[] = [
  ['Space', '播放 / 暂停'],
  ['V / B', '选择工具 / 切割工具'],
  ['⌘ / Ctrl + B', '在播放头处切割当前选中片段'],
  ['← / →', '后退 / 前进 1 帧'],
  ['Shift + ← / →', '后退 / 前进 10 帧'],
  ['Delete / Backspace', '删除选中的字幕、花字或贴纸'],
  ['⌘ / Ctrl + Z', '撤销包装草稿修改'],
  ['⌘ / Ctrl + Shift + Z', '重做包装草稿修改'],
  ['+ / −', '以播放头为中心缩放时间轴'],
  ['Esc', '退出切割工具并清空选中'],
];

function activeAt<T extends Pick<TextCue, 'startSec' | 'endSec'>>(rows: T[], position: number) {
  return rows.find((cue) => position >= cue.startSec && position < cue.endSec);
}

function draftSnapshot(draft: PackagingRecord): PackagingDraftSnapshot {
  return {
    title: draft.title,
    template: draft.template,
    options: draft.options,
    subtitleCues: draft.subtitleCues,
    pointCues: draft.pointCues,
    coverFrameClamped: draft.coverFrameClamped,
  };
}

function applyDraftSnapshot(draft: PackagingRecord, snapshot: PackagingDraftSnapshot): PackagingRecord {
  return {
    ...draft,
    title: snapshot.title,
    template: snapshot.template,
    options: structuredClone(snapshot.options),
    subtitleCues: structuredClone(snapshot.subtitleCues),
    pointCues: structuredClone(snapshot.pointCues),
    coverFrameClamped: snapshot.coverFrameClamped,
  };
}

function isEditableShortcutTarget(target: EventTarget | null) {
  return target instanceof HTMLElement
    && Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], dialog'));
}

export function PackagingDraftEditor({ projectId, images, entry, initialShot, draft, historyVersion = 0, media, tracks, busy, onChange: onDraftChange, onRecognize, onRefresh, onAdjustSound, onRetryAutoCover }: {
  projectId: string;
  images: FilmImage[];
  entry: FilmEntry;
  initialShot?: string;
  onRefresh: () => Promise<void>;
  onAdjustSound: () => void;
  draft: PackagingRecord;
  historyVersion?: number;
  media: PackagingMedia;
  tracks: Array<{ id: string; name: string }>;
  busy: boolean;
  onChange: (next: PackagingRecord) => void;
  onRecognize: () => void;
  onRetryAutoCover: () => void;
}) {
  const offset = draft.options.cover ? FINAL_EDIT_INTRO_FRAMES / FINAL_EDIT_FPS : 0;
  const duration = media.durationSec + offset;
  const initial = media.review.shots.find(shot => shot.id === initialShot);
  const [position, setPosition] = useState(initial ? offset + initial.startUs / 1e6 : 0);
  const playUntil = useRef<number | null>(null);
  const [pickedShot, setPickedShot] = useState(initialShot);
  const [playing, setPlaying] = useState(false);
  const [safeArea, setSafeArea] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draggingSticker, setDraggingSticker] = useState(false);
  const [size, setSize] = useState({ width: 540, height: 720 });
  const [tab, setTab] = useState<Tab>(initial ? 'picture' : 'packaging');
  const [selected, setSelected] = useState('');
  const [overlay, setOverlay] = useState('');
  const [coverImage, setCoverImage] = useState('');
  const [coverExpanded, setCoverExpanded] = useState(false);
  const [coverMode, setCoverMode] = useState<'overlay' | 'framing'>('overlay');
  const [previewError, setPreviewError] = useState('');
  const [coverField, setCoverField] = useState('title');
  const [tool, setTool] = useState<TimelineTool>('select');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [recognizeConfirm, setRecognizeConfirm] = useState(false);
  const [overflow, setOverflow] = useState<TimelineOverflowItem[]>([]);
  const [historyState, setHistoryState] = useState({ undo: false, redo: false });
  const history = useRef(createDraftHistory(draftSnapshot(draft)));
  const lastHistoryVersion = useRef(historyVersion);
  const historyRecordId = useRef(draft.id);
  const monitor = useRef<HTMLDivElement>(null);
  const overlayFrame = useRef<HTMLIFrameElement | null>(null);
  const handleOverlayFrame = useCallback((frame: HTMLIFrameElement | null) => { overlayFrame.current = frame; }, []);
  const overlayDocument = useRef<{
    structural: string;
    points: Map<string, string>;
    stickers: Map<string, string>;
  } | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [loadedUrl, setLoadedUrl] = useState<string>();
  const music = useRef<HTMLAudioElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const time = useRef(position);
  const positionDrag = useRef<{ pointer: number; x: number; y: number; origin: Position; width: number; height: number; token: string } | null>(null);
  const positionGesture = useRef(0);
  const captionText = useRef<HTMLTextAreaElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const coverPanel = useRef<HTMLDivElement>(null);
  const pointInput = useRef<HTMLInputElement>(null);
  const dragSticker = useRef<StickerAssetChoice | null>(null);
  const pointRequest = useRef<AbortController | null>(null);
  useEffect(() => () => pointRequest.current?.abort(), []);
  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === monitor.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [expanded]);

  const syncHistoryState = () => setHistoryState({
    undo: history.current.past.length > 0,
    redo: history.current.future.length > 0,
  });
  const changeDraft = (next: PackagingRecord, coalesceKey?: string) => {
    history.current = pushDraftHistory(history.current, draftSnapshot(next), { coalesceKey });
    syncHistoryState();
    onDraftChange(next);
  };
  const undo = () => {
    const next = undoDraft(history.current);
    if (next === history.current) return;
    history.current = next;
    syncHistoryState();
    onDraftChange(applyDraftSnapshot(draft, next.present));
  };
  const redo = () => {
    const next = redoDraft(history.current);
    if (next === history.current) return;
    history.current = next;
    syncHistoryState();
    onDraftChange(applyDraftSnapshot(draft, next.present));
  };
  useEffect(() => {
    if (lastHistoryVersion.current === historyVersion && historyRecordId.current === draft.id) return;
    lastHistoryVersion.current = historyVersion;
    historyRecordId.current = draft.id;
    history.current = createDraftHistory(draftSnapshot(draft));
    syncHistoryState();
  }, [draft, historyVersion]);

  const toggleFullscreen = async () => {
    if (expanded) { setExpanded(false); return; }
    if (document.fullscreenElement === monitor.current) { await document.exitFullscreen(); return; }
    try {
      if (!monitor.current?.requestFullscreen) { setExpanded(true); return; }
      await monitor.current.requestFullscreen();
    } catch { setExpanded(true); }
  };

  // Only HyperFrames inputs reload the iframe. Captions stay synchronized to the monitor clock.
  const overlayStructuralInput = JSON.stringify({
    action: 'preview', projectId, draftId: draft.id, mediaSignature: media.signature, mediaUrl: media.url,
    entryCode: draft.entryCode, title: draft.title,
    options: { template: draft.template, cover: draft.options.cover, decoration: draft.options.decoration,
      coverMedia: draft.options.coverMedia,
      titleFont: draft.options.titleFont, subtitleFont: draft.options.subtitleFont, pointFont: draft.options.pointFont,
      layouts: draft.options.layouts, coverText: draft.options.coverText,
      stickerDefaults: draft.options.stickerDefaults },
  });
  const overlayInput = JSON.stringify({
    ...JSON.parse(overlayStructuralInput) as Record<string, unknown>,
    pointCues: draft.pointCues,
    options: { ...(JSON.parse(overlayStructuralInput) as { options: Record<string, unknown> }).options,
      assetStickers: draft.options.assetStickers },
  });
  const pointContentJson = JSON.stringify(draft.pointCues);
  const stickerContentJson = JSON.stringify(draft.options.assetStickers ?? []);
  useEffect(() => {
    if (!media.url) return;
    const points = new Map((JSON.parse(pointContentJson) as TextCue[]).map((cue) => [cue.id, JSON.stringify(cue)]));
    const stickers = new Map((JSON.parse(stickerContentJson) as Array<{ id: string }>)
      .map((sticker) => [sticker.id, JSON.stringify(sticker)]));
    const loaded = overlayDocument.current;
    // 删除/排序只影响已有图层：保留当前 iframe 文档，由 PackagingOverlay
    // 原地移除对应元素。新增或文字/时间变化才重新请求包装文档。
    if (loaded && loaded.structural === overlayStructuralInput
      && [...points].every(([id, content]) => loaded.points.get(id) === content)
      && [...stickers].every(([id, content]) => loaded.stickers.get(id) === content)) {
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/one-click-film/${projectId}/packaging`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: overlayInput, signal: abort.signal,
        });
        const payload = await response.json() as { html?: string; coverImage?: string; message?: string };
        if (!response.ok) throw new Error(payload.message || '包装图层准备失败');
        if (abort.signal.aborted) return;
        overlayDocument.current = { structural: overlayStructuralInput, points, stickers };
        setOverlay(payload.html ?? '');
        setCoverImage(payload.coverImage ?? '');
        setPreviewError('');
      } catch (cause) {
        if (!abort.signal.aborted) setPreviewError(cause instanceof Error ? cause.message : String(cause));
      }
    }, loaded ? 160 : 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [projectId, media.signature, media.url, overlayInput, overlayStructuralInput, pointContentJson, stickerContentJson]);

  const updateOptions = (patch: Partial<PackagingOptions>, coalesceKey?: string) =>
    changeDraft({ ...draft, options: { ...draft.options, ...patch } }, coalesceKey);

  const musicId = draft.options.bgm ? draft.options.bgmId || tracks[0]?.id : undefined;
  const seek = (value: number) => {
    const next = clamp(value, 0, duration);
    video.current?.pause();
    music.current?.pause();
    if (video.current?.readyState) video.current.currentTime = clamp(next - offset, 0, media.durationSec);
    time.current = next;
    playUntil.current = null;
    setPlaying(false);
    setPosition(next);
  };
  const startPlayback = () => {
    if (time.current >= duration - frameSec / 2) seek(0);
    const audio = music.current;
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = time.current % audio.duration;
      audio.volume = draft.options.bgmVolume / 100;
      void audio.play().catch(() => {});
    }
    setPreviewError('');
    setPlaying(true);
  };
  useEffect(() => {
    if (!playing) return;
    const element = video.current;
    if (!element) return;
    const origin = time.current;
    let started: number | null = null;
    let bodyPlaying = origin >= offset;
    let animation = 0;
    const playBody = () => { void element.play().catch(() => { setPlaying(false); setPreviewError('正文视频暂时无法播放'); }); };
    if (bodyPlaying) playBody();
    const tick = (now: number) => {
      started ??= now;
      if (!bodyPlaying) {
        time.current = Math.min(offset, origin + (now - started) / 1000);
        if (time.current >= offset) { bodyPlaying = true; playBody(); }
      } else {
        time.current = Math.min(duration, offset + element.currentTime);
      }
      if (playUntil.current !== null && time.current >= playUntil.current) {
        const end = playUntil.current;
        playUntil.current = null;
        element.currentTime = Math.max(0, end - offset);
        time.current = end;
        setPosition(end);
        setPlaying(false);
        return;
      }
      setPosition(time.current);
      if (element.ended || time.current >= duration) { setPlaying(false); return; }
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    const background = music.current;
    return () => { cancelAnimationFrame(animation); element.pause(); background?.pause(); };
  }, [playing, offset, duration, media.url]);

  const bodyTime = Math.round((position - offset) * 1e6) / 1e6;
  const hasSubtitleCues = draft.subtitleCues.length > 0;
  const narrationSubtitlesEnabled = draft.options.subtitles && draft.soundMode !== 'none';
  const editingResidualSubtitles = draft.soundMode === 'none' && !playing && tab === 'subtitle';
  const caption = hasSubtitleCues && (narrationSubtitlesEnabled || editingResidualSubtitles)
    ? activeAt(draft.subtitleCues, bodyTime) : undefined;
  const subtitleHint = !hasSubtitleCues || (!narrationSubtitlesEnabled && draft.soundMode !== 'none')
    ? ''
    : draft.soundMode === 'none'
      ? '不配音成片不导出口播字幕。'
      : !draft.subtitlesPrepared
        ? '草稿字幕：时间按稿件估算，导出前需完成口播对时'
        : '';
  const stickers = draft.options.stickers ?? [];
  const assetStickers = draft.options.assetStickers ?? [];
  const bodyFrames = Math.round(media.durationSec * FINAL_EDIT_FPS);
  const editingCover = offset > 0 && position < offset && !playing;
  const framingMode = editingCover && coverMode === 'framing' && !busy;
  const coverMedia = resolveFilmCoverMedia(draft.options.coverMedia, { frames: bodyFrames, signature: media.signature });
  const coverFraming = coverMedia.framing ?? CENTERED_COVER;
  const coverFramingInput = JSON.stringify({ action: 'cover-framing-source', entryCode: draft.entryCode,
    options: { coverMedia: { ...coverMedia, framing: undefined } } });
  const updateFraming = (framing?: CoverFraming, coalesceKey?: string) =>
    updateOptions({ coverMedia: { ...coverMedia, framing } }, coalesceKey);
  const selectCover = (coverMedia?: FilmCoverMedia) => {
    const automatic = draft.autoCover?.sourceSignature === media.signature ? draft.autoCover.media : undefined;
    const selected = coverMedia ?? automatic
      ?? fallbackFilmCover(media.signature);
    changeDraft({ ...draft, coverFrameClamped: false, options: { ...draft.options, coverMedia: selected } });
    if (offset) seek(0);
  };
  const takeCurrentCover = () => {
    if (time.current < offset) return;
    const seconds = video.current?.currentTime ?? time.current - offset;
    const frame = clamp(Math.floor(seconds * FINAL_EDIT_FPS + 1e-6), 0, bodyFrames - 1);
    const atUs = Math.round(frame / FINAL_EDIT_FPS * 1e6);
    const shotId = media.review.shots.find(shot => atUs >= shot.startUs && atUs < shot.endUs)?.id;
    selectCover({ kind: 'video_frame', frame, shotId });
  };
  const selectedSubtitle = draft.subtitleCues.find((cue) => selected === `subtitle:${cue.id}`);
  const selectedPoint = draft.pointCues.find((cue) => selected === `point:${cue.id}`);
  const selectedSticker = stickers.find((cue) => selected === `sticker:${cue.id}`);
  const selectedAssetSticker = assetStickers.find(sticker => selected === `asset:${sticker.id}`);
  const subtitleStyle = resolveFilmSubtitleStyle(draft.options.subtitleStyle, draft.options.subtitlePosition);
  useEffect(() => {
    if (media.sharedFonts) void ensureServerFontLoaded(subtitleStyle.fontFamily).catch(() => setPreviewError('字幕预览字体加载失败'));
  }, [media.sharedFonts, subtitleStyle.fontFamily]);
  const changeStyle = (next: typeof subtitleStyle, coalesceKey?: string) =>
    updateOptions({ subtitleStyle: next, subtitlePosition: { x: next.x * 100, y: next.y * 100 } }, coalesceKey);
  const positionOfSubtitle = { x: subtitleStyle.x * 100, y: subtitleStyle.y * 100 };
  const bodyUs = Math.round(bodyTime * 1e6);
  const shot = media.review.shots.find(item => item.id === pickedShot) ?? media.review.shots.find(item => bodyUs >= item.startUs && bodyUs < item.endUs)
    ?? (bodyTime >= media.durationSec ? media.review.shots.at(-1) : media.review.shots[0]);
  const moveOnCanvas = (event: PointerEvent<HTMLButtonElement>, origin: Position, callback: (next: Position) => void) => {
    const gesture = positionDrag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    callback({ x: clamp(origin.x + (event.clientX - gesture.x) / gesture.width * 100, 4, 96),
      y: clamp(origin.y + (event.clientY - gesture.y) / gesture.height * 100, 4, 96) });
  };
  const startCanvasDrag = (event: PointerEvent<HTMLButtonElement>, origin: Position, target: Tab, id: string) => {
    if (event.button !== 0 || busy || framingMode) return;
    const bounds = canvas.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    positionDrag.current = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin,
      width: bounds.width,
      height: bounds.height,
      token: `canvas:${id}:${positionGesture.current += 1}`,
    };
    seek(time.current);
    setSelected(id);
    setTab(target);
  };
  const stopDrag = () => { positionDrag.current = null; };

  // 首帧抵达后再启动第二个解码器，避免时间轴抽帧和主播放器抢带宽。
  const thumbnail = useShotThumbnails(loadedUrl === media.url ? media.url : null,
    media.review.shots.map((shot) => Math.round((shot.startUs + shot.endUs) / 2)).join(','));
  const cueClip = (cue: TextCue, prefix: string): TimelineClip => ({
    id: `${prefix}:${cue.id}`, text: cue.text, start: cue.startSec + offset, end: Math.min(duration, cue.endSec + offset), editable: !busy,
  });
  const rows: PackagingTrack[] = [
    { kind: 'subtitle', label: '字幕', start: offset, clips: hasSubtitleCues && (draft.options.subtitles || draft.soundMode === 'none')
      ? draft.subtitleCues.map((cue) => cueClip(cue, 'subtitle')) : [] },
    { kind: 'packaging', label: '花字包装', start: offset, clips: [
      ...(offset ? [{ id: 'cover', text: '封面', start: 0, end: offset, image: coverImage || undefined }] : []),
      ...(draft.options.decoration ? draft.pointCues.map((cue) => cueClip(cue, 'point')) : []),
    ] },
    { kind: 'sticker', label: '贴纸', start: offset, clips: [
      ...stickers.map((cue) => cueClip({ ...cue, text: STICKERS[cue.kind].label }, 'sticker')),
      ...assetStickers
        .map((sticker, index) => cueClip({ id: sticker.id, text: `贴纸 ${String(index + 1).padStart(2, '0')}`, startSec: (sticker.startFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec,
        endSec: (sticker.endFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec }, 'asset')),
    ] },
    { kind: 'picture', label: '主画面', clips: media.review.shots.map((shot) => ({
      id: shot.id, text: `镜头 ${String(shot.index).padStart(2, '0')}`, start: offset + shot.startUs / 1e6,
      end: Math.min(duration, offset + shot.endUs / 1e6), image: thumbnail(Math.round((shot.startUs + shot.endUs) / 2)),
    })) },
    { kind: 'voice', label: '原声／旁白', clips: [{ id: 'voice', text: '正文声音', start: offset, end: duration }] },
    { kind: 'music', label: '配乐', clips: musicId ? [{ id: 'music', text: tracks.find((track) => track.id === musicId)?.name ?? '配乐', start: 0, end: duration }] : [] },
  ];

  const selectedText = tab === 'subtitle' ? selectedSubtitle : selectedPoint;
  const updateSubtitleText = (cue: TextCue, text: string) => changeDraft({
    ...draft,
    subtitleCues: draft.subtitleCues.map((item) => item.id === cue.id ? { ...item, text } : item),
    options: { ...draft.options, subtitleCuesEdited: true },
  });
  const stickerFrames = planStickerFramesAtPlayhead(bodyTime + FINAL_EDIT_INTRO_FRAMES * frameSec, bodyFrames);
  const addSticker = (choice: StickerAssetChoice, center?: Position) => {
    if (!stickerFrames || assetStickers.length >= MAX_STICKER_INSTANCES) return;
    const sticker = createManualPackagingSticker({ ...stickerFrames, id: crypto.randomUUID(), assetId: choice.asset.id,
      styleMode: choice.styleMode, fixedStyle: choice.fixedStyle, centerXPct: center?.x ?? 25, centerYPct: center?.y ?? 68,
      animation: draft.options.stickerDefaults?.animation ?? 'follow-template' });
    updateOptions({ assetStickers: [...assetStickers, sticker] });
    setSelected(`asset:${sticker.id}`);
    setTab('sticker');
    seek((sticker.startFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec + offset);
  };
  const editSticker = (id: string, patch: PackagingStickerEditPatch, coalesceKey?: string) => {
    updateOptions({ assetStickers: assetStickers.map(sticker => sticker.id === id ? applyPackagingStickerEdit(sticker, patch) : sticker) }, coalesceKey);
    return true;
  };
  const replaceAutomaticStickers = (points: TextCue[]) => syncFilmPointStickers(assetStickers, points, bodyFrames);
  const extractPoints = async () => {
    pointRequest.current?.abort();
    const request = new AbortController();
    pointRequest.current = request;
    try {
      const response = await fetch(`/api/one-click-film/${projectId}/packaging`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, signal: request.signal,
        body: JSON.stringify({ action: 'extract-points', entryCode: draft.entryCode }) });
      const result = await response.json() as { pointCues?: TextCue[]; message?: string };
      if (!response.ok || !result.pointCues) throw new Error(result.message || '无法提取卖点');
      if (request.signal.aborted) return;
      const layouts = Object.fromEntries(Object.entries(draft.options.layouts ?? {}).map(([template, layout]) => [template, { ...layout, cues: {} }]));
      changeDraft({ ...draft, pointCues: result.pointCues, options: { ...draft.options, layouts, pointCuesEdited: false } });
      setPreviewError('');
      setSelected(result.pointCues[0] ? `point:${result.pointCues[0].id}` : '');
      seek((result.pointCues[0]?.startSec ?? 0) + offset);
    } catch (error) { if (!request.signal.aborted) setPreviewError(error instanceof Error ? error.message : String(error)); }
  };

  const commitSubtitleCues = (cues: TextCue[], cueId?: string | null, coalesceKey?: string) => {
    changeDraft({
      ...draft,
      subtitleCues: cues,
      options: { ...draft.options, subtitleCuesEdited: true },
    }, coalesceKey);
    if (cueId) setSelected(`subtitle:${cueId}`);
    setTab('subtitle');
  };
  const clonePointLayouts = (sourceId: string, targetId: string) => {
    if (!draft.options.layouts) return draft.options.layouts;
    return Object.fromEntries(Object.entries(draft.options.layouts).map(([template, layout]) => {
      const source = layout.cues?.[sourceId];
      return [template, source
        ? { ...layout, cues: { ...layout.cues, [targetId]: structuredClone(source) } }
        : layout];
    }));
  };
  const commitPointCues = (cues: TextCue[], cueId?: string | null, layouts = draft.options.layouts, coalesceKey?: string) => {
    changeDraft({
      ...draft,
      pointCues: cues,
      options: {
        ...draft.options,
        pointCuesEdited: true,
        layouts,
      },
    }, coalesceKey);
    if (cueId) setSelected(`point:${cueId}`);
    setTab('packaging');
  };
  const splitSubtitleCue = (id: string, atBodySec: number) => {
    if (busy) return;
    const result = splitSubtitleCueAt(draft.subtitleCues, id, atBodySec);
    if (!result.newId) return;
    commitSubtitleCues(result.cues, result.newId);
  };
  const splitPointCue = (id: string, atBodySec: number) => {
    if (busy) return;
    const result = splitPointCueAt(draft.pointCues, id, atBodySec);
    if (!result.newId) return;
    commitPointCues(result.cues, result.newId, clonePointLayouts(id, result.newId));
  };
  const splitShotAt = async (shotId: string, atBodySec: number) => {
    if (busy) return;
    const target = media.review.shots.find((item) => item.id === shotId);
    const atUs = Math.round(atBodySec * 1e6);
    if (!target || atUs <= target.startUs + 100_000 || atUs >= target.endUs - 100_000) return;
    setPreviewError('');
    try {
      const response = await fetch(`/api/one-click-film/${projectId}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'split', jobId: media.review.jobId, shotId, atUs }),
      });
      if (!response.ok) {
        const payload = await response.json() as { message?: string };
        throw new Error(payload.message || '镜头切分失败');
      }
      await onRefresh();
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : String(error));
    }
  };
  const splitSelected = () => {
    if (busy) return;
    if (tab === 'picture' && shot) {
      void splitShotAt(shot.id, bodyTime);
      return;
    }
    if (selectedSubtitle) splitSubtitleCue(selectedSubtitle.id, bodyTime);
    else if (selectedPoint) splitPointCue(selectedPoint.id, bodyTime);
  };
  const splitTimelineClip = (kind: PackagingTrack['kind'], clip: TimelineClip, at: number) => {
    const key = clip.id.slice(clip.id.indexOf(':') + 1);
    const atBodySec = at - offset;
    if (kind === 'subtitle') splitSubtitleCue(key, atBodySec);
    else if (kind === 'packaging') splitPointCue(key, atBodySec);
    else if (kind === 'picture') void splitShotAt(clip.id, atBodySec);
  };
  const updateTimelineText = (kind: PackagingTrack['kind'], clip: TimelineClip, text: string) => {
    const key = clip.id.slice(clip.id.indexOf(':') + 1);
    if (kind === 'subtitle') {
      commitSubtitleCues(draft.subtitleCues.map((cue) => cue.id === key ? { ...cue, text } : cue));
    } else if (kind === 'packaging') {
      commitPointCues(draft.pointCues.map((cue) => cue.id === key ? { ...cue, text } : cue), key);
    }
  };
  const addSubtitle = () => {
    if (busy) return;
    const desired = Math.min(2.5, media.durationSec - bodyTime);
    const result = addSubtitleCueAt(draft.subtitleCues, bodyTime, desired, media.durationSec);
    if (!result.newId) {
      setPreviewError('当前播放头没有足够空档，请先移开字幕或把播放头放到空档。');
      return;
    }
    const added = result.cues.find((cue) => cue.id === result.newId);
    changeDraft({
      ...draft,
      subtitleCues: result.cues,
      options: { ...draft.options, subtitles: true, subtitleCuesEdited: true },
    });
    setSelected(`subtitle:${result.newId}`);
    setTab('subtitle');
    if (added) seek(added.startSec + offset);
    setPreviewError('');
  };
  const addPoint = () => {
    if (busy) return;
    const result = addPointCueAt(draft.pointCues, bodyTime, '新花字', media.durationSec);
    if (!result.newId) {
      setPreviewError('当前播放头没有足够空档，请把播放头移到空白位置。');
      return;
    }
    const added = result.cues.find((cue) => cue.id === result.newId);
    changeDraft({
      ...draft,
      pointCues: result.cues,
      options: { ...draft.options, decoration: true, pointCuesEdited: true },
    });
    setSelected(`point:${result.newId}`);
    setTab('packaging');
    if (added) seek(added.startSec + offset);
    setPreviewError('');
  };
  const mergeNext = () => {
    if (busy || !selectedSubtitle) return;
    const result = mergeSubtitleWithNext(draft.subtitleCues, selectedSubtitle.id);
    if (!result.newId) return;
    commitSubtitleCues(result.cues, result.newId);
  };
  const deleteSelected = () => {
    if (busy) return;
    if (selectedSubtitle) {
      commitSubtitleCues(deleteSubtitleCue(draft.subtitleCues, selectedSubtitle.id));
      setSelected('');
    } else if (selectedPoint) {
      commitPointCues(deletePointCue(draft.pointCues, selectedPoint.id));
      setSelected('');
    } else if (selectedSticker) {
      updateOptions({ stickers: stickers.filter((cue) => cue.id !== selectedSticker.id) });
      setSelected('');
    } else if (selectedAssetSticker) {
      updateOptions({ assetStickers: assetStickers.filter((sticker) => sticker.id !== selectedAssetSticker.id) });
      setSelected('');
    }
  };
  const locateOverflow = (item: TimelineOverflowItem) => {
    setSelected(item.id);
    setTab('subtitle');
    setTool('select');
    seek(item.start);
  };
  const canMergeNext = Boolean(selectedSubtitle
    && draft.subtitleCues.findIndex((cue) => cue.id === selectedSubtitle.id) >= 0
    && draft.subtitleCues.findIndex((cue) => cue.id === selectedSubtitle.id) < draft.subtitleCues.length - 1);
  const canSplitCurrent = tab === 'picture'
    ? Boolean(shot && bodyUs > shot.startUs + 100_000 && bodyUs < shot.endUs - 100_000)
    : Boolean(selectedSubtitle
      ? bodyTime - selectedSubtitle.startSec >= frameSec - 1e-9 && selectedSubtitle.endSec - bodyTime >= frameSec - 1e-9
      : selectedPoint
        ? bodyTime - selectedPoint.startSec >= frameSec - 1e-9 && selectedPoint.endSec - bodyTime >= frameSec - 1e-9
        : false);

  const subtitleStyleSignature = JSON.stringify(subtitleStyle);
  useEffect(() => {
    const cues: TextCue[] = draft.options.subtitles || draft.soundMode === 'none' ? draft.subtitleCues : [];
    if (!cues.length) {
      const timer = setTimeout(() => setOverflow([]), 0);
      return () => clearTimeout(timer);
    }
    const abort = new AbortController();
    void measureSubtitleOverflowWidths(cues, '3x4', subtitleStyle, abort.signal, {
      ensureFont: media.sharedFonts ? ensureServerFontLoaded : undefined,
    }).then((widths) => {
      if (abort.signal.aborted) return;
      const ids = new Set(subtitleOverflowIds(cues, widths, subtitleStyle.boxWidthPx));
      setOverflow(cues.filter((cue) => ids.has(cue.id)).map((cue) => ({
        id: `subtitle:${cue.id}`,
        text: cue.text,
        track: 'subtitle' as const,
        start: cue.startSec + offset,
      })));
    }).catch((error) => {
      if (!abort.signal.aborted) setPreviewError(error instanceof Error ? error.message : String(error));
    });
    return () => abort.abort();
    // subtitleStyleSignature deliberately captures nested style changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.options.subtitles, draft.soundMode, draft.subtitleCues, media.sharedFonts, offset, subtitleStyleSignature]);

  const requestRecognize = () => {
    if (draft.options.subtitleCuesEdited) setRecognizeConfirm(true);
    else onRecognize();
  };

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableShortcutTarget(event.target)) return;
      const command = event.ctrlKey || event.metaKey;
      if (command && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        splitSelected();
        return;
      }
      if (command && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (command || event.altKey) return;
      if (event.code === 'Space') {
        event.preventDefault();
        if (!busy) {
          if (playing) seek(time.current);
          else startPlayback();
        }
        return;
      }
      if (event.key.toLowerCase() === 'v') {
        event.preventDefault();
        setTool('select');
        return;
      }
      if (event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setTool('split');
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const frames = event.shiftKey ? 10 : 1;
        seek(position + (event.key === 'ArrowLeft' ? -frames : frames) * frameSec);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        deleteSelected();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        window.dispatchEvent(new Event('one-click-film-cancel-drag'));
        stopDrag();
        setTool('select');
        setSelected('');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  return <div className={styles.draftEditor} inert={!media.url}>
    <div className={styles.draftCenter}>
      <div className={styles.draftMonitor} ref={monitor} data-expanded={expanded}>
        <div className={styles.draftCanvas} ref={canvas} style={{ aspectRatio: size.width / size.height }}
          onDragOver={event => { if (!framingMode && dragSticker.current) event.preventDefault(); }}
          onDrop={event => {
            const choice = dragSticker.current;
            if (!choice || framingMode) return;
            event.preventDefault();
            dragSticker.current = null;
            setDraggingSticker(false);
            const bounds = event.currentTarget.getBoundingClientRect();
            addSticker(choice, { x: clamp((event.clientX - bounds.left) / bounds.width * 100, 17, 83),
              y: clamp((event.clientY - bounds.top) / bounds.height * 100, 10, 85) });
          }}>
          <video ref={video} src={media.url ?? undefined} poster={media.poster} aria-label={`${draft.entryCode} 编辑预览`} playsInline preload="auto"
            onLoadedData={() => setLoadedUrl(media.url ?? undefined)}
            onLoadedMetadata={(event) => {
              const element = event.currentTarget;
              element.currentTime = clamp(time.current - offset, 0, media.durationSec);
              if (element.videoWidth && element.videoHeight) setSize({ width: element.videoWidth, height: element.videoHeight });
            }} onError={() => setPreviewError('正文视频无法加载')} />
          {offset > 0 && position < offset && coverImage ? (
            // eslint-disable-next-line @next/next/no-img-element -- 草稿封面与服务器取色使用同一图片
            <img className={styles.draftCoverImage} src={coverImage} alt="片头封面底图" />
          ) : null}
          {framingMode ? <FilmCoverFramingPreview key={`${media.url}:${coverFramingInput}`}
            url={`/api/one-click-film/${encodeURIComponent(projectId)}/packaging`} input={coverFramingInput}
            size={size} framing={coverFraming} onChange={(framing) => updateFraming(framing, 'cover-framing')}
            onError={setPreviewError} /> : null}
          {stickers.filter((cue) => bodyTime >= cue.startSec && bodyTime < cue.endSec).map((cue) =>
            <button key={cue.id} type="button" className={styles.previewSticker} data-active={selected === `sticker:${cue.id}`}
              style={{ left: `${cue.x}%`, top: `${cue.y}%` }} aria-label={`移动${STICKERS[cue.kind].label}贴纸`}
              onPointerDown={(event) => startCanvasDrag(event, cue, 'sticker', `sticker:${cue.id}`)}
              onPointerMove={(event) => moveOnCanvas(event, positionDrag.current?.origin ?? cue,
                (next) => updateOptions({ stickers: stickers.map((item) => item.id === cue.id ? { ...item, ...next } : item) },
                  positionDrag.current?.token))}
              onPointerUp={stopDrag} onPointerCancel={stopDrag}>
              <svg viewBox="-15 -15 30 30" aria-hidden="true"><path d={STICKERS[cue.kind].path} fill={STICKERS[cue.kind].fill} /></svg>
            </button>)}
          {overlay ? <PackagingOverlay srcDoc={overlay} timeSec={position}
            pointCues={draft.pointCues} assetStickers={assetStickers}
            onFrame={handleOverlayFrame}
            editable={!framingMode && !playing && !busy && (editingCover || tab === 'packaging' || tab === 'sticker') && !draggingSticker}
            stickerEditId={!framingMode && !playing && !busy && !draggingSticker && tab === 'sticker' && selectedAssetSticker
              && bodyTime >= (selectedAssetSticker.startFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec
              && bodyTime < (selectedAssetSticker.endFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec ? selectedAssetSticker.id : ''}
            onLayout={(key, layout) => {
              if (layout && ![layout.x, layout.y, layout.scale].every(Number.isFinite)) return;
              const section = key.startsWith('cover:') ? 'cover' : 'cues';
              const id = key.slice(key.indexOf(':') + 1);
              const layouts = draft.options.layouts ?? {};
              const template = layouts[draft.template] ?? {};
              const elements = { ...template[section] };
              if (layout) {
                const root = overlayFrame.current?.contentDocument?.getElementById('root');
                const box = Array.from(root?.querySelectorAll<HTMLElement>('[data-point-id]') ?? []).find(el => el.dataset.pointId === key);
                const rootRect = root?.getBoundingClientRect();
                const rect = box?.getBoundingClientRect();
                const width = rootRect?.width && rect ? rect.width / rootRect.width * 100 : 32;
                const height = rootRect?.height && rect ? rect.height / rootRect.height * 100 : 10;
                const fit = Math.min(1, 92 / width, 92 / height);
                const xInset = 4 + width * fit / 2;
                const yInset = 4 + height * fit / 2;
                elements[id] = { ...layout, scale: layout.scale * fit, x: clamp(layout.x, xInset, 100 - xInset),
                  y: clamp(layout.y, yInset, 100 - yInset) };
              } else delete elements[id];
              updateOptions({ layouts: { ...layouts, [draft.template]: { ...template, [section]: elements } },
                pointCuesEdited: draft.options.pointCuesEdited || section === 'cues' });
            }}
            onText={({ pointId }) => {
              const isCover = pointId.startsWith('cover:');
              const id = pointId.slice(pointId.indexOf(':') + 1);
              setTab('packaging');
              setSelected(isCover ? 'cover' : `point:${id}`);
              if (isCover && ['title', 'subtitle', 'point1', 'point2', 'point3'].includes(id)) setCoverField(id);
              requestAnimationFrame(() => (isCover ? coverInput : pointInput).current?.focus());
            }}
            onStickerSelect={id => { setSelected(`asset:${id}`); setTab('sticker'); }}
            onStickerCommit={editSticker}
            onStickerDelete={id => { updateOptions({ assetStickers: assetStickers.filter(sticker => sticker.id !== id) }); setSelected(''); }}
            onStickerExit={() => { if (tab === 'sticker') setSelected(''); }} /> : null}
          {caption ? <div className={styles.captionLayer}>
            <div className={styles.captionArt} aria-hidden="true"
              dangerouslySetInnerHTML={{ __html: filmCaptionSvg(subtitleStyle, caption.text, size.width, size.height, draft.options.subtitleCuesEdited) }} />
            <button type="button" className={styles.captionHandle} data-active={selected === `subtitle:${caption.id}`}
              style={{ left: `${positionOfSubtitle.x}%`, top: `${positionOfSubtitle.y}%`,
                width: `${subtitleStyle.boxWidthPx / 1080 * 100}%`,
                height: `${Math.max(4, subtitleStyle.fontSizePx * subtitleStyle.scale / (1080 * size.height / size.width) * 120)}%`,
                transform: `translate(${subtitleStyle.align === 'left' ? 0 : subtitleStyle.align === 'right' ? -100 : -50}%, -85%)` }}
              onPointerDown={event => startCanvasDrag(event, positionOfSubtitle, 'subtitle', `subtitle:${caption.id}`)}
              onPointerMove={event => moveOnCanvas(event, positionDrag.current?.origin ?? positionOfSubtitle,
                next => changeStyle({ ...subtitleStyle, x: next.x / 100, y: next.y / 100 }, positionDrag.current?.token))}
              onPointerUp={stopDrag} onPointerCancel={stopDrag} onDoubleClick={() => captionText.current?.focus()}
              aria-label="移动画面字幕" />
          </div> : null}
          {safeArea ? <div className={styles.draftSafeArea} aria-label="4% 预览安全区" /> : null}
        </div>
        <div className={styles.previewFooter}>
        <div className={styles.previewControls} aria-label="预览控制">
          <ToolbarButton icon={playing ? 'pause' : 'play'} disabled={busy} onClick={() => playing ? seek(time.current) : startPlayback()}>
            {playing ? '暂停' : '播放'}
          </ToolbarButton>
          <button type="button" className="cap" aria-pressed={safeArea} onClick={() => setSafeArea(!safeArea)}>安全区</button>
          <ToolbarButton icon="maximize" onClick={() => void toggleFullscreen()}>{fullscreen || expanded ? '退出全屏' : '全屏'}</ToolbarButton>
          {previewError ? <span className={styles.hintFail} role="alert">{previewError}</span> : null}
        </div>
        {editingCover ? <div className={styles.previewControls}>
          <Segmented value={coverMode} onChange={next => {
            setCoverMode(next);
            if (next === 'overlay' && tab !== 'packaging' && tab !== 'sticker') setTab('packaging');
          }} label="封面编辑模式" size="small" semantics="toggle" options={[
            { value: 'overlay', label: '编辑文字/贴纸' }, { value: 'framing', label: '调整封面底图' },
          ]} />
          {framingMode ? <>
            <label className={styles.coverZoom}>缩放 <output className="tnum">{Math.round(coverFraming.scale * 100)}%</output>
              <input type="range" min={1} max={3} step={0.05} aria-label="封面缩放" value={coverFraming.scale}
                onChange={event => updateFraming({ ...coverFraming, scale: event.target.valueAsNumber }, 'cover-zoom')} />
            </label>
            <button type="button" className="cap" disabled={!coverMedia.framing} onClick={() => updateFraming()}>重置构图</button>
          </> : null}
        </div> : null}
        {subtitleHint ? <p className={styles.draftSubtitleHint} role="status" data-testid="one-click-film-subtitle-hint">
          {subtitleHint}
        </p> : null}
        </div>
      </div>
      {musicId ? <audio ref={music} src={`/api/final-edit-bgm/${encodeURIComponent(musicId)}/file`} preload="auto" loop /> : null}
      <PackagingTimeline tracks={rows} duration={duration} position={position}
        selected={tab === 'picture' ? shot?.id ?? '' : selected}
        tool={tool} disabled={busy} canMergeNext={canMergeNext}
        canUndo={historyState.undo} canRedo={historyState.redo} overflow={overflow}
        onToolChange={setTool} onAddSubtitle={addSubtitle} onAddPoint={addPoint} onMergeNext={mergeNext}
        onUndo={undo} onRedo={redo} onLocateOverflow={locateOverflow}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onSeek={at => {
          const us = Math.round((at - offset) * 1e6);
          setPickedShot(media.review.shots.find(item => us >= item.startUs && us < item.endUs)?.id);
          seek(at);
        }}
        onPick={(kind, clip) => {
          setSelected(clip.id);
          if (kind === 'picture') setPickedShot(clip.id);
          if (kind === 'picture' || kind === 'subtitle' || kind === 'packaging' || kind === 'sticker' || kind === 'music') setTab(kind);
          if (clip.id === 'cover') {
            setCoverExpanded(true);
            requestAnimationFrame(() => coverPanel.current?.scrollIntoView({ block: 'nearest' }));
          }
        }}
        onSplit={splitTimelineClip}
        onText={updateTimelineText}
        onRange={(kind, clip, range, at, gesture) => {
          const key = clip.id.slice(clip.id.indexOf(':') + 1);
          const times = { startSec: Math.max(0, range.start - offset), endSec: range.end - offset };
          if (kind === 'subtitle') changeDraft({ ...draft,
            subtitleCues: draft.subtitleCues.map((cue) => cue.id === key ? { ...cue, ...times } : cue),
            options: { ...draft.options, subtitleCuesEdited: true } }, gesture);
          if (kind === 'packaging') {
            const pointCues = draft.pointCues.map((cue) => cue.id === key ? { ...cue, ...times } : cue);
            changeDraft({ ...draft, pointCues, options: { ...draft.options, pointCuesEdited: true } }, gesture);
          }
          if (kind === 'sticker' && clip.id.startsWith('asset:')) {
            const startFrame = Math.round(times.startSec * FINAL_EDIT_FPS) + FINAL_EDIT_INTRO_FRAMES;
            const endFrame = Math.min(bodyFrames + FINAL_EDIT_INTRO_FRAMES, Math.round(times.endSec * FINAL_EDIT_FPS) + FINAL_EDIT_INTRO_FRAMES);
            if (endFrame - startFrame >= STICKER_MIN_DURATION_FRAMES) editSticker(key, { startFrame, endFrame }, gesture);
          } else if (kind === 'sticker') updateOptions({ stickers: stickers.map((cue) => cue.id === key ? { ...cue, ...times } : cue) }, gesture);
          seek(at);
        }} />
    </div>
    <aside className={styles.reviewRight} aria-label="审片属性">
      <div className={styles.inlineActions} role="tablist" aria-label="包装图层">
        {TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
          className={`cap${tab === item.id ? ' cap-primary' : ''}`} onClick={() => {
            setTab(item.id);
            if (item.id === 'subtitle' && !selectedSubtitle && draft.subtitleCues[0]) {
              setSelected(`subtitle:${draft.subtitleCues[0].id}`);
              seek(draft.subtitleCues[0].startSec + offset);
            }
            if (item.id === 'packaging' && !selectedPoint && position < offset) setSelected('cover');
          }}>{item.label}</button>)}
      </div>
      {tab === 'picture' && shot && <ShotInspector key={`${media.review.jobId}:${shot.id}`} projectId={projectId} images={images}
        review={media.review} shot={shot} fallbackPromptText={entry.promptText} positionUs={Math.round(Math.round(bodyTime * FINAL_EDIT_FPS) / FINAL_EDIT_FPS * 1e6)} busy={busy} reload={onRefresh}
        onPlay={() => {
          seek(offset + shot.startUs / 1e6);
          playUntil.current = offset + shot.endUs / 1e6;
          if (playing) void video.current?.play().catch(() => setPreviewError('正文视频暂时无法播放'));
          startPlayback();
        }}
        onAdjustSound={onAdjustSound} />}
      {tab === 'subtitle' ? <>
        <label className={styles.editRow}>显示口播字幕<input type="checkbox" checked={draft.options.subtitles}
          onChange={(event) => updateOptions({ subtitles: event.target.checked })} /></label>
        <p className={styles.hint}>
          时间轴控制字幕出现与消失的时间；画面位置请在预览中拖动字幕框，两者分别保存。
        </p>
        {selectedText ? <label className={styles.editRow}>当前字幕
          <textarea ref={captionText} className="input-field" value={selectedText.text}
            onChange={(event) => updateSubtitleText(selectedText, event.target.value)} />
        </label> : <p className={styles.hint}>点选时间轴上的字幕即可改字。</p>}
        <div className={styles.inlineActions}>
          <button type="button" className="cap" disabled={busy || !canSplitCurrent} onClick={splitSelected}>在播放头处分割</button>
          <button type="button" className="cap" disabled={busy || !canMergeNext} onClick={mergeNext}>与下一句合并</button>
          <button type="button" className="cap" disabled={busy || !selectedSubtitle}
            onClick={() => {
              if (!selectedSubtitle) return;
              commitSubtitleCues(deleteSubtitleCue(draft.subtitleCues, selectedSubtitle.id));
              setSelected('');
            }}>删除本句</button>
          <button type="button" className="cap" disabled={busy} onClick={() => changeStyle(resolveFilmSubtitleStyle())}>恢复默认样式</button>
          <button type="button" className="cap" disabled={busy || !draft.options.subtitles} onClick={requestRecognize}>
            {draft.subtitlesPrepared ? '重新识别口播' : '识别口播字幕'}
          </button>
        </div>
        <BatchTextStyleEditor label="字幕样式" value={subtitleStyle} outputWidth={1080} disabled={busy} onChange={changeStyle} />
      </> : null}
      {tab === 'packaging' ? <>
        <PackagingAppearanceControls config={draft.options} disabled={busy} inlinePanel sharedFonts={media.sharedFonts} onChange={patch => {
          const template = patch.template ?? draft.template;
          changeDraft({ ...draft, template, options: { ...draft.options, ...patch, template } });
        }} />
        <div className={styles.inlineActions}>
          <label><input type="checkbox" checked={draft.options.cover} onChange={(event) => { seek(0); updateOptions({ cover: event.target.checked }); }} /> 封面</label>
          <label><input type="checkbox" checked={draft.options.decoration} onChange={(event) => updateOptions({ decoration: event.target.checked })} /> 花字</label>
        </div>
        <div ref={coverPanel}>
          <FilmCoverPanel media={draft.options.coverMedia} frames={bodyFrames} signature={media.signature} shots={media.review.shots}
            image={coverImage} thumbnail={thumbnail} expanded={coverExpanded} busy={busy} canTakeCurrent={position >= offset}
            projectId={projectId} images={images} entryCode={draft.entryCode} template={draft.template}
            onSelect={selectCover} onTakeCurrent={takeCurrentCover} onToggle={() => setCoverExpanded(current => !current)} />
          {draft.coverFrameClamped ? <p className={styles.hint} role="status">原选帧超出正文，已定位到最后一帧。</p> : null}
          {coverExpanded ? <FilmCoverAutoControls state={draft.autoCover}
            current={!draft.options.coverMedia || draft.options.coverMedia.kind === 'auto_frame'}
            disabled={busy || draft.autoCover?.sourceSignature !== media.signature} onRetry={onRetryAutoCover} /> : null}
        </div>
        {selectedPoint ? <>
          <label className={styles.editRow}>当前花字<input ref={pointInput} className="input-field" maxLength={60}
            value={selectedPoint.text} onChange={(event) => changeDraft({ ...draft, options: { ...draft.options, pointCuesEdited: true }, pointCues: draft.pointCues.map((cue) =>
              cue.id === selectedPoint.id ? { ...cue, text: event.target.value } : cue) })} /></label>
          <div className={styles.inlineActions}>
            <button type="button" className="cap" disabled={busy || !canSplitCurrent}
              onClick={() => splitPointCue(selectedPoint.id, bodyTime)}>在播放头处分割</button>
            <button type="button" className="cap" disabled={busy}
              onClick={() => {
                commitPointCues(deletePointCue(draft.pointCues, selectedPoint.id));
                setSelected('');
              }}>删除本条</button>
          </div>
        </>
          : <label className={styles.editRow}>封面文字
            <select className="input-field" aria-label="封面文字对象" value={coverField} onChange={(event) => setCoverField(event.target.value)}>
              <option value="title">主标题</option><option value="subtitle">副标题</option>
              <option value="point1">卖点 1</option><option value="point2">卖点 2</option><option value="point3">卖点 3</option>
            </select>
            <input ref={coverInput} className="input-field" aria-label={`${draft.entryCode} 标题`} maxLength={60}
              value={coverField === 'title' ? draft.title : draft.options.coverText?.[coverField as 'subtitle' | 'point1' | 'point2' | 'point3'] ?? ''}
              onChange={(event) => {
                if (coverField === 'title') {
                  changeDraft({ ...draft, title: event.target.value, options: { ...draft.options, coverTextMode: 'manual' } });
                } else if (coverField === 'subtitle') {
                  updateOptions({
                    coverText: { ...draft.options.coverText, subtitle: event.target.value },
                    coverTextMode: 'manual',
                  });
                } else updateOptions({ coverText: { ...draft.options.coverText, [coverField]: event.target.value } });
              }} />
          </label>}
        <div className={styles.inlineActions}>
          <button type="button" className="cap" disabled={!offset} onClick={() => { setSelected('cover'); seek(0); }}>跳到封面</button>
          <button type="button" className="cap" onClick={() => updateOptions({ layouts: { ...draft.options.layouts, [draft.template]: {} } })}>恢复默认版式</button>
          <button type="button" className="cap" onClick={() => {
            const title = resolveFilmCoverTitleParts(entry);
            changeDraft({
              ...draft,
              title: title.title,
              options: {
                ...draft.options,
                coverText: { ...draft.options.coverText, subtitle: title.subtitle },
                coverTextMode: 'auto',
              },
            });
          }}>恢复默认文案</button>
          <button type="button" className="cap" disabled={busy} onClick={() => void extractPoints()}>重新提取卖点</button>
        </div>
        <p className={styles.hint}>暂停时可在画面拖动或双击改字，花字时长在轨道上调整。</p>
      </> : null}
      {tab === 'sticker' ? <>
        <StickerPanel active enabled busy={busy} template={draft.template}
          stickers={assetStickers} selectedSticker={selectedAssetSticker ?? null}
          defaultAnimation={draft.options.stickerDefaults?.animation ?? 'follow-template'}
          addBlockedReason={assetStickers.length >= MAX_STICKER_INSTANCES ? '已达到贴纸数量上限' : stickerFrames ? '' : '请把播放头移到有足够空间的位置'}
          autoLayoutBlockedReason={draft.pointCues.length ? '' : '请先提取花字卖点'} autoLayoutLabel="随花字布置"
          onAdd={addSticker}
          onDragStart={choice => { dragSticker.current = choice; setDraggingSticker(true); }}
          onDragEnd={() => { dragSticker.current = null; setDraggingSticker(false); }}
          onPatchSticker={async (id, patch) => editSticker(id, patch)}
          onDefaultAnimationChange={animation => updateOptions({ stickerDefaults: { animation } })}
          onApplyAnimationToAll={animation => updateOptions({ assetStickers: assetStickers.map(sticker => applyPackagingStickerEdit(sticker, { animation })) })}
          onPlaySticker={id => {
            const sticker = assetStickers.find(item => item.id === id);
            if (!sticker) return;
            seek((sticker.startFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec + offset);
            playUntil.current = (sticker.endFrame - FINAL_EDIT_INTRO_FRAMES) * frameSec + offset;
            startPlayback();
          }} onAutoLayout={() => updateOptions({ assetStickers: replaceAutomaticStickers(draft.pointCues) })} />
        {selectedSticker ? <button type="button" className="cap" disabled={busy}
          onClick={() => updateOptions({ stickers: stickers.filter((cue) => cue.id !== selectedSticker.id) })}>移除选中贴纸</button> : null}
      </> : null}
      {tab === 'music' ? <>
        <label className={styles.editRow}>启用配乐<input type="checkbox" checked={draft.options.bgm} onChange={(event) => {
          seek(time.current); updateOptions({ bgm: event.target.checked });
        }} /></label>
        <label className={styles.editRow}>配乐<select className="input-field" value={draft.options.bgmId ?? ''} onChange={(event) => {
          seek(time.current); updateOptions({ bgmId: event.target.value });
        }}><option value="">曲库默认</option><BgmTrackOptions tracks={tracks} getLabel={(track) => track.name} /></select></label>
        <label className={styles.editRow}>音量 {draft.options.bgmVolume}%<input type="range" min={0} max={100} value={draft.options.bgmVolume}
          onChange={(event) => {
            const bgmVolume = Number(event.target.value);
            if (music.current) music.current.volume = bgmVolume / 100;
            updateOptions({ bgmVolume }, 'bgm-volume');
          }} /></label>
      </> : null}
    </aside>
    {shortcutsOpen ? <TimelineShortcutsDialog shortcuts={ONE_CLICK_FILM_SHORTCUTS} onClose={() => setShortcutsOpen(false)} /> : null}
    <Dialog open={recognizeConfirm} title="重新识别会覆盖已改字幕"
      description="当前草稿里的字幕文字或时间已手动调整。继续后会重新对时并用识别结果覆盖这些修改。"
      onClose={() => setRecognizeConfirm(false)} footer={<>
        <button type="button" className="cap" onClick={() => setRecognizeConfirm(false)}>取消</button>
        <button type="button" className="cap cap-primary" onClick={() => {
          setRecognizeConfirm(false);
          onRecognize();
        }}>覆盖并重新识别</button>
      </>}>
      <p className={styles.hint}>取消会保留当前字幕与所有未保存修改。</p>
    </Dialog>
  </div>;
}
