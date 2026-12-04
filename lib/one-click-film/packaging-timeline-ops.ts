import { FINAL_EDIT_FPS } from '../media-core/render-contract.ts';
import { planSubtitleCueSplit, splitTimeAtNearestFrame } from '../media-core/subtitle-split.ts';
import type { PackagingRecord, TextCue } from './packaging.ts';

export interface TimelineCueMutation<T extends TextCue = TextCue> {
  cues: T[];
  newId: string | null;
}

export type PackagingDraftSnapshot = Pick<
  PackagingRecord,
  'title' | 'template' | 'options' | 'subtitleCues' | 'pointCues' | 'coverFrameClamped'
>;

export interface DraftHistory {
  past: PackagingDraftSnapshot[];
  present: PackagingDraftSnapshot;
  future: PackagingDraftSnapshot[];
  limit: number;
  coalesceKey: string | null;
  coalesceAt: number;
}

export interface PushDraftHistoryOptions {
  coalesceKey?: string;
  now?: number;
}

const COALESCE_WINDOW_MS = 750;
const DEFAULT_CUE_DURATION_SEC = 2;

const frameSec = 1 / FINAL_EDIT_FPS;

function cloneSnapshot(snapshot: PackagingDraftSnapshot): PackagingDraftSnapshot {
  return structuredClone(snapshot);
}

function sameSnapshot(left: PackagingDraftSnapshot, right: PackagingDraftSnapshot) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function uniqueDerivedId<T extends TextCue>(cues: readonly T[], sourceId: string) {
  const base = `${sourceId}-b`;
  if (!cues.some((cue) => cue.id === base)) return base;
  let index = 2;
  while (cues.some((cue) => cue.id === `${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

function nextSequentialId<T extends TextCue>(cues: readonly T[], prefix: string) {
  let index = 0;
  while (cues.some((cue) => cue.id === `${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

function alignedSecond(value: number, fps: number) {
  return Math.round(value * fps) / fps;
}

function splitCue<T extends TextCue>(
  cues: readonly T[],
  id: string,
  bodySec: number,
  fps: number,
  kind: 'subtitle' | 'point',
): TimelineCueMutation<T> {
  const index = cues.findIndex((cue) => cue.id === id);
  if (index < 0) return { cues: [...cues], newId: null };
  const cue = cues[index]!;
  const plan = planSubtitleCueSplit({
    cue: {
      text: cue.text,
      startUs: Math.round(cue.startSec * 1e6),
      endUs: Math.round(cue.endSec * 1e6),
    },
    requestedSplitUs: Math.round(bodySec * 1e6),
    fps,
  });
  const splitUs = plan?.splitUs ?? (kind === 'point'
    ? splitTimeAtNearestFrame(Math.round(cue.startSec * 1e6), Math.round(cue.endSec * 1e6), Math.round(bodySec * 1e6), fps)
    : null);
  if (splitUs === null) return { cues: [...cues], newId: null };
  const splitSec = alignedSecond(splitUs / 1e6, fps);
  if (splitSec - cue.startSec < frameSec - 1e-9 || cue.endSec - splitSec < frameSec - 1e-9) {
    return { cues: [...cues], newId: null };
  }
  const rightId = uniqueDerivedId(cues, id);
  const left = { ...cue, text: plan?.leftText ?? cue.text, endSec: splitSec };
  const right = { ...cue, id: rightId, text: plan?.rightText ?? cue.text, startSec: splitSec };
  return {
    cues: cues.flatMap((item, itemIndex) => itemIndex === index ? [left, right] : [item]),
    newId: rightId,
  };
}

export function splitSubtitleCueAt(
  cues: readonly TextCue[],
  id: string,
  bodySec: number,
  fps = FINAL_EDIT_FPS,
): TimelineCueMutation {
  return splitCue(cues, id, bodySec, fps, 'subtitle');
}

export function mergeSubtitleWithNext(cues: readonly TextCue[], id: string): TimelineCueMutation {
  const index = cues.findIndex((cue) => cue.id === id);
  if (index < 0 || index >= cues.length - 1) return { cues: [...cues], newId: null };
  const current = cues[index]!;
  const next = cues[index + 1]!;
  const merged: TextCue = {
    ...current,
    text: `${current.text.trim()} ${next.text.trim()}`.trim(),
    startSec: Math.min(current.startSec, next.startSec),
    endSec: Math.max(current.endSec, next.endSec),
  };
  return {
    cues: cues.flatMap((cue, cueIndex) => {
      if (cueIndex === index) return [merged];
      return cueIndex === index + 1 ? [] : [cue];
    }),
    newId: merged.id,
  };
}

function availableGap(
  cues: readonly TextCue[],
  requestedStart: number,
  desiredDuration: number,
  totalDuration?: number,
) {
  const minimum = frameSec;
  const start = Math.max(0, alignedSecond(requestedStart, FINAL_EDIT_FPS));
  if (cues.some((cue) => start >= cue.startSec - 1e-9 && start < cue.endSec - 1e-9)) {
    return null;
  }
  const next = [...cues]
    .filter((cue) => cue.startSec >= start - 1e-9 || cue.endSec > start)
    .sort((left, right) => left.startSec - right.startSec)[0];
  const limit = totalDuration ?? Number.POSITIVE_INFINITY;
  const end = Math.min(limit, next ? next.startSec : limit, start + Math.max(minimum, desiredDuration));
  return end - start >= minimum - 1e-9 ? { startSec: start, endSec: alignedSecond(end, FINAL_EDIT_FPS) } : null;
}

export function addSubtitleCueAt(
  cues: readonly TextCue[],
  bodySec: number,
  durationSec: number,
  totalDurationSec?: number,
): TimelineCueMutation {
  const gap = availableGap(cues, bodySec, durationSec, totalDurationSec);
  if (!gap) return { cues: [...cues], newId: null };
  const id = nextSequentialId(cues, 'sub');
  const added: TextCue = { id, text: '新字幕', ...gap };
  return {
    cues: [...cues, added].sort((left, right) => left.startSec - right.startSec),
    newId: id,
  };
}

export function deleteSubtitleCue(cues: readonly TextCue[], id: string): TextCue[] {
  return cues.filter((cue) => cue.id !== id);
}

export function splitPointCueAt(
  cues: readonly TextCue[],
  id: string,
  bodySec: number,
  fps = FINAL_EDIT_FPS,
): TimelineCueMutation {
  return splitCue(cues, id, bodySec, fps, 'point');
}

export function addPointCueAt(
  cues: readonly TextCue[],
  bodySec: number,
  text: string,
  totalDurationSec?: number,
): TimelineCueMutation {
  const cleanText = text.trim().slice(0, 60);
  if (!cleanText) return { cues: [...cues], newId: null };
  const gap = availableGap(cues, bodySec, DEFAULT_CUE_DURATION_SEC, totalDurationSec);
  if (!gap) return { cues: [...cues], newId: null };
  const id = nextSequentialId(cues, 'point');
  const added: TextCue = { id, text: cleanText, ...gap };
  return {
    cues: [...cues, added].sort((left, right) => left.startSec - right.startSec),
    newId: id,
  };
}

export function deletePointCue(cues: readonly TextCue[], id: string): TextCue[] {
  return cues.filter((cue) => cue.id !== id);
}

export function createDraftHistory(initial: PackagingDraftSnapshot, limit = 50): DraftHistory {
  return {
    past: [],
    present: cloneSnapshot(initial),
    future: [],
    limit: Math.max(1, Math.trunc(limit)),
    coalesceKey: null,
    coalesceAt: 0,
  };
}

export function pushDraftHistory(
  history: DraftHistory,
  next: PackagingDraftSnapshot,
  options: PushDraftHistoryOptions = {},
): DraftHistory {
  const snapshot = cloneSnapshot(next);
  if (sameSnapshot(history.present, snapshot)) return history;
  const now = options.now ?? Date.now();
  const coalesced = options.coalesceKey != null
    && history.coalesceKey === options.coalesceKey
    && now - history.coalesceAt <= COALESCE_WINDOW_MS;
  return {
    ...history,
    past: coalesced ? history.past : [...history.past, cloneSnapshot(history.present)].slice(-history.limit),
    present: snapshot,
    future: [],
    coalesceKey: options.coalesceKey ?? null,
    coalesceAt: now,
  };
}

export function undoDraft(history: DraftHistory): DraftHistory {
  const previous = history.past.at(-1);
  if (!previous) return history;
  return {
    ...history,
    past: history.past.slice(0, -1),
    present: cloneSnapshot(previous),
    future: [cloneSnapshot(history.present), ...history.future],
    coalesceKey: null,
    coalesceAt: 0,
  };
}

export function redoDraft(history: DraftHistory): DraftHistory {
  const next = history.future[0];
  if (!next) return history;
  return {
    ...history,
    past: [...history.past, cloneSnapshot(history.present)].slice(-history.limit),
    present: cloneSnapshot(next),
    future: history.future.slice(1),
    coalesceKey: null,
    coalesceAt: 0,
  };
}
