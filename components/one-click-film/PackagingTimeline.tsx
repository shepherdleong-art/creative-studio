'use client';

import { useEffect, useRef, useState } from 'react';
import { FINAL_EDIT_FPS } from '@/lib/media-core/render-contract';
import { clamp } from '@/lib/one-click-film/packaging-edit';
import { useTimelineZoom } from '@/components/timeline/use-timeline-zoom';
import styles from './one-click-film.module.css';

export type TrackKind = 'subtitle' | 'packaging' | 'sticker' | 'picture' | 'voice' | 'music';
export type TimelineTool = 'select' | 'split';
export type TimelineClip = {
  id: string;
  text: string;
  start: number;
  end: number;
  editable?: boolean;
  image?: string;
};
export type PackagingTrack = { kind: TrackKind; label: string; clips: TimelineClip[]; start?: number };
export type TimelineOverflowItem = {
  id: string;
  text: string;
  track: TrackKind;
  start: number;
};
type Range = Pick<TimelineClip, 'start' | 'end'>;
type Edge = 'start' | 'end' | 'move';

const frameSec = 1 / FINAL_EDIT_FPS;
const splitTracks = new Set<TrackKind>(['subtitle', 'packaging', 'picture']);

function splitAtSecond(second: number) {
  return Math.round(second * FINAL_EDIT_FPS) / FINAL_EDIT_FPS;
}

function Clip({ clip, track, duration, active, tool, disabled, overflow, onPick, onRange, onText }: {
  clip: TimelineClip;
  track: PackagingTrack;
  duration: number;
  active: boolean;
  tool: TimelineTool;
  disabled: boolean;
  overflow: boolean;
  onPick: () => void;
  onRange: (range: Range, at: number, gesture: string) => void;
  onText: (text: string) => void;
}) {
  const gesture = useRef<{ edge: Edge; x: number; range: Range; width: number; moved: boolean; token: string } | null>(null);
  const gestureIndex = useRef(0);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(clip.text);
  const cancelEdit = useRef(false);
  useEffect(() => {
    const cancelGesture = () => {
      const state = gesture.current;
      if (state?.moved) onRange(state.range, state.range.start, state.token);
      gesture.current = null;
    };
    window.addEventListener('one-click-film-cancel-drag', cancelGesture);
    return () => window.removeEventListener('one-click-film-cancel-drag', cancelGesture);
  }, [onRange]);
  const startDrag = (event: React.PointerEvent<HTMLElement>, edge: Edge) => {
    if (!clip.editable || disabled || tool === 'split' || event.button !== 0) return;
    const lane = event.currentTarget.closest<HTMLElement>('[data-track-lane]');
    if (!lane) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      edge,
      x: event.clientX,
      range: clip,
      width: lane.clientWidth,
      moved: false,
      token: `${track.kind}:${clip.id}:${gestureIndex.current += 1}`,
    };
    onPick();
  };
  const drag = (event: React.PointerEvent<HTMLElement>) => {
    const state = gesture.current;
    if (!state || state.width <= 0) return;
    const dx = event.clientX - state.x;
    if (!state.moved && Math.abs(dx) < 3) return;
    state.moved = true;
    const { start, end } = state.range;
    const minimum = Math.min(frameSec, end - start);
    const neighbors = track.kind === 'subtitle' ? track.clips.filter((item) => item.id !== clip.id) : [];
    const left = Math.max(track.start ?? 0, ...neighbors.filter((item) => item.end <= start).map((item) => item.end));
    const right = Math.min(duration, ...neighbors.filter((item) => item.start >= end).map((item) => item.start));
    const delta = Math.round(dx / state.width * duration * FINAL_EDIT_FPS) / FINAL_EDIT_FPS;
    let range: Range;
    if (state.edge === 'start') range = { start: clamp(start + delta, left, end - minimum), end };
    else if (state.edge === 'end') range = { start, end: clamp(end + delta, start + minimum, right) };
    else {
      const shift = clamp(delta, left - start, right - end);
      range = { start: start + shift, end: end + shift };
    }
    onRange(range, state.edge === 'end' ? Math.max(range.start, range.end - frameSec) : range.start, state.token);
  };
  const cancel = () => {
    const state = gesture.current;
    if (state?.moved) onRange(state.range, state.range.start, state.token);
    gesture.current = null;
  };
  const beginEdit = () => {
    if (!clip.editable || disabled || tool === 'split' || track.kind === 'picture') return;
    onPick();
    setEditText(clip.text);
    setEditing(true);
  };
  const commitEdit = () => {
    if (cancelEdit.current) {
      cancelEdit.current = false;
      setEditing(false);
      return;
    }
    const text = editText.trim();
    if (text && text !== clip.text) onText(text);
    setEditing(false);
  };
  const editable = Boolean(clip.editable) && !disabled;
  return <div className={styles.draftClip} data-active={active} data-editable={editable}
    data-overflow={overflow || undefined}
    style={{ left: `${clip.start / duration * 100}%`, width: `${Math.max(0, clip.end - clip.start) / duration * 100}%` }}
    onPointerMove={drag} onPointerUp={() => { gesture.current = null; }} onPointerCancel={cancel}
    onDoubleClick={(event) => {
      if (event.target instanceof HTMLInputElement) return;
      event.preventDefault();
      event.stopPropagation();
      beginEdit();
    }}>
    {editing ? (
      <input className={styles.draftInlineInput} aria-label={`编辑${track.label}文字`} autoFocus value={editText}
        maxLength={track.kind === 'subtitle' ? undefined : 60}
        onPointerDown={(event) => event.stopPropagation()}
        onChange={(event) => setEditText(event.target.value)}
        onBlur={commitEdit}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            commitEdit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelEdit.current = true;
            setEditing(false);
          }
        }} />
    ) : (
      <button type="button" title={clip.text} aria-current={track.kind === 'picture' ? active : undefined}
        onPointerDown={(event) => startDrag(event, 'move')}
        onClick={(event) => {
          if (tool === 'split') return;
          if (event.detail === 0 || !clip.editable) onPick();
        }}>
        {clip.image ? (
          // eslint-disable-next-line @next/next/no-img-element -- 从成片取出的本地视频帧
          <img src={clip.image} alt="" draggable={false} />
        ) : null}
        <span>{clip.text}</span>
      </button>
    )}
    {overflow ? <em className={styles.draftClipOverflow} aria-label="超出单行安全宽度">超长</em> : null}
    {editable && tool === 'select' ? <>
      <span className={styles.draftTrimStart} aria-label={`调整${track.label}入点`} onPointerDown={(event) => startDrag(event, 'start')} />
      <span className={styles.draftTrimEnd} aria-label={`调整${track.label}出点`} onPointerDown={(event) => startDrag(event, 'end')} />
    </> : null}
  </div>;
}

export function PackagingTimeline({
  tracks, duration, position, selected, tool, disabled = false, canMergeNext = false,
  canUndo = false, canRedo = false, overflow = [], onSeek, onPick, onRange, onSplit, onText,
  onToolChange, onAddSubtitle, onAddPoint, onMergeNext, onUndo, onRedo, onLocateOverflow, onOpenShortcuts,
}: {
  tracks: PackagingTrack[];
  duration: number;
  position: number;
  selected: string;
  tool: TimelineTool;
  disabled?: boolean;
  canMergeNext?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  overflow?: TimelineOverflowItem[];
  onSeek: (time: number) => void;
  onPick: (track: TrackKind, clip: TimelineClip) => void;
  onRange: (track: TrackKind, clip: TimelineClip, range: Range, at: number, gesture: string) => void;
  onSplit: (track: TrackKind, clip: TimelineClip, at: number) => void;
  onText: (track: TrackKind, clip: TimelineClip, text: string) => void;
  onToolChange: (tool: TimelineTool) => void;
  onAddSubtitle: () => void;
  onAddPoint: () => void;
  onMergeNext: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onLocateOverflow: (item: TimelineOverflowItem) => void;
  onOpenShortcuts: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [splitPreview, setSplitPreview] = useState<{ track: TrackKind; at: number } | null>(null);
  const { zoom, changeZoom, inputRef } = useTimelineZoom({
    scrollRef,
    playheadSec: position,
    leadingWidth: 78,
    minimum: 40,
    maximum: 240,
    step: 20,
    shortcutsEnabled: !disabled,
  });
  const safeDuration = Math.max(duration, frameSec);
  const trackWidth = Math.max(480, Math.round(safeDuration * zoom));
  const splitTarget = (track: PackagingTrack, event: React.PointerEvent<HTMLElement>) => {
    if (!splitTracks.has(track.kind)) return null;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width) return null;
    const at = splitAtSecond(clamp((event.clientX - bounds.left) / bounds.width, 0, 1) * safeDuration);
    const clip = track.clips.find((item) => at >= item.start - 1e-9 && at < item.end);
    if (!clip || clip.id === 'cover') return null;
    if (track.kind === 'picture' && (at <= clip.start + 0.1 || at >= clip.end - 0.1)) return null;
    return { clip, at };
  };
  const overflowIds = new Set(overflow.map((item) => item.id));
  return <section className={styles.draftTimeline} aria-label="审片时间轴">
    <div className={styles.draftTimelineHead}><b>审片时间轴</b><span className="tnum">{position.toFixed(2)} / {duration.toFixed(2)} 秒</span></div>
    <div className={styles.draftTimelineTools} role="toolbar" aria-label="时间轴工具">
      <button type="button" className={`cap${tool === 'select' ? ' cap-primary' : ''}`} aria-pressed={tool === 'select'}
        disabled={disabled} onClick={() => onToolChange('select')}>选择 <kbd>V</kbd></button>
      <button type="button" className={`cap${tool === 'split' ? ' cap-primary' : ''}`} aria-pressed={tool === 'split'}
        disabled={disabled} onClick={() => onToolChange('split')}>切割 <kbd>B</kbd></button>
      <button type="button" className="cap" disabled={disabled} onClick={onAddSubtitle}>+ 字幕</button>
      <button type="button" className="cap" disabled={disabled} onClick={onAddPoint}>+ 花字</button>
      <button type="button" className="cap" disabled={disabled || !canMergeNext} onClick={onMergeNext}>合并下一句</button>
      <button type="button" className="cap" disabled={disabled || !canUndo} onClick={onUndo}>撤销</button>
      <button type="button" className="cap" disabled={disabled || !canRedo} onClick={onRedo}>重做</button>
      <label className={styles.draftZoom}>缩放 <output className="tnum">{zoom}px/s</output>
        <input ref={inputRef} type="range" aria-label="时间轴缩放" min={40} max={240} step={20} value={zoom}
          onChange={(event) => changeZoom(event.currentTarget.valueAsNumber)} />
      </label>
      <select className={styles.draftOverflowPicker} aria-label="超长字幕定位器" value="" disabled={!overflow.length}
        onChange={(event) => {
          const item = overflow.find((entry) => entry.id === event.currentTarget.value);
          if (item) onLocateOverflow(item);
        }}>
        <option value="">{overflow.length ? `超长字幕 ${overflow.length}` : '无超长字幕'}</option>
        {overflow.map((item, index) => <option key={item.id} value={item.id}>超长 {index + 1}：{item.text.slice(0, 18)}</option>)}
      </select>
      <button type="button" className="cap" onClick={onOpenShortcuts}>快捷键说明</button>
    </div>
    <div ref={scrollRef} className={styles.draftTimelineScroll}>
      <div className={styles.draftTracks} data-tool={tool} style={{ minWidth: `${Math.ceil(78 + trackWidth)}px` }}>
        <span className={styles.trackName}>时间</span>
        <div className={styles.draftRuler}>
          <div className={styles.rulerLabels} aria-hidden="true">{Array.from({ length: 6 }, (_, index) =>
            <span key={index}>{(safeDuration * index / 5).toFixed(1)}s</span>)}</div>
          <input type="range" aria-label="审片时间轴播放头" className={styles.timelineScrubber}
            min={0} max={Math.round(safeDuration * FINAL_EDIT_FPS)} value={Math.round(position * FINAL_EDIT_FPS)}
            onChange={(event) => onSeek(Number(event.currentTarget.value) / FINAL_EDIT_FPS)} />
        </div>
        {tracks.map((track) => <div className={styles.draftTrack} key={track.kind} role="group" aria-label={track.label} data-packaging-track={track.kind}>
          <span className={styles.trackName}>{track.label}</span>
          <div className={styles.draftLane} data-track-lane=""
            onPointerMove={(event) => {
              if (tool !== 'split' || disabled) return;
              const target = splitTarget(track, event);
              setSplitPreview(target ? { track: track.kind, at: target.at } : null);
            }}
            onPointerLeave={() => setSplitPreview((current) => current?.track === track.kind ? null : current)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              if (tool === 'split' && !disabled) {
                const target = splitTarget(track, event);
                if (target) {
                  event.preventDefault();
                  event.stopPropagation();
                  onSplit(track.kind, target.clip, target.at);
                }
                return;
              }
              if (event.target !== event.currentTarget) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              onSeek((event.clientX - bounds.left) / bounds.width * safeDuration);
            }}>
            {track.clips.map((clip) => <Clip key={clip.id} clip={clip} track={track} duration={safeDuration}
              active={selected === clip.id} tool={tool} disabled={disabled} overflow={overflowIds.has(clip.id)}
              onPick={() => onPick(track.kind, clip)}
              onRange={(range, at, gesture) => onRange(track.kind, clip, range, at, gesture)}
              onText={(text) => onText(track.kind, clip, text)} />)}
            {splitPreview?.track === track.kind ? <span className={styles.draftSplitLine} data-split-preview={track.kind}
              style={{ left: `${splitPreview.at / safeDuration * 100}%` }} aria-hidden="true" /> : null}
          </div>
        </div>)}
        <span className={styles.draftPlayhead} aria-hidden="true"><i style={{ left: `${position / safeDuration * 100}%` }} /></span>
      </div>
    </div>
  </section>;
}
