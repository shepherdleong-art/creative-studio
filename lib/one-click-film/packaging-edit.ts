import { defaultTextStyle, normalizeTextStyle } from '../media-core/cover-domain.ts';
import { textStyleToSvgElements } from '../media-core/cover-title-svg.ts';
import type { TextStyle } from '../media-core/cover-types.ts';
import type { FinalEditPackagingConfig } from '../media-core/packaging-vars.ts';
import { createManualPackagingSticker, MAX_STICKER_INSTANCES, STICKER_MIN_DURATION_FRAMES, type PackagingStickerInstance } from '../media-core/packaging-stickers.ts';
import { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_FRAMES } from '../media-core/render-contract.ts';
import { normalizeAutomaticSubtitleText, splitNarrationForDisplay } from '../subtitle-display.ts';
import type { PackagingRecord, TextCue } from './packaging.ts';

export type Position = { x: number; y: number };
export const DEFAULT_SUBTITLE_POSITION: Position = { x: 50, y: 91 };
export function resolveFilmSubtitleStyle(value?: unknown, legacyPosition?: Position): TextStyle {
  const defaults = defaultTextStyle('subtitle', 1080);
  if (legacyPosition) Object.assign(defaults, { x: legacyPosition.x / 100, y: legacyPosition.y / 100 });
  return normalizeTextStyle(value, defaults);
}

export function filmCaptionSvg(style: TextStyle, text: string, width: number, height: number, manuallyEdited = false) {
  const design = { width: 1080, height: 1080 * height / width };
  const elements = textStyleToSvgElements(style, manuallyEdited ? text : normalizeAutomaticSubtitleText(text), design);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 1080 ${design.height}">${elements}</svg>`;
}

export const STICKERS = {
  star: { label: '星星', path: 'M 0 -13 L 4 -4 L 14 -4 L 6 2 L 9 12 L 0 6 L -9 12 L -6 2 L -14 -4 L -4 -4 Z',
    drawing: 'm 0 -13 l 4 -4 14 -4 6 2 9 12 0 6 -9 12 -6 2 -14 -4 -4 -4', fill: '#F9CB67', assColor: '67CBF9' },
  heart: { label: '爱心', path: 'M 0 12 L -12 0 L -12 -6 L -7 -10 L -3 -10 L 0 -7 L 3 -10 L 7 -10 L 12 -6 L 12 0 Z',
    drawing: 'm 0 12 l -12 0 -12 -6 -7 -10 -3 -10 0 -7 3 -10 7 -10 12 -6 12 0', fill: '#FBA7AA', assColor: 'AAA7FB' },
} as const;
export type StickerCue = Omit<TextCue, 'text'> & Position & { kind: keyof typeof STICKERS };

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function parsePosition(input: unknown): Position | undefined {
  const value = input as Partial<Position> | null | undefined;
  if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return undefined;
  return { x: clamp(value.x!, 0, 100), y: clamp(value.y!, 0, 100) };
}

export function splitSubtitleCues(cues: readonly TextCue[]): TextCue[] {
  return cues.flatMap((cue) => splitTimedSubtitle(cue));
}

type WordEnd = { at: number; sec: number; pauseSec?: number };
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

// 在整句上选择总成本最低的切法，避免前一句占满、末尾只剩一两个字。
function phraseParts(source: string, maxChars: number, timings: Map<number, WordEnd>, offset: number) {
  const text = source.trim();
  if (Array.from(text).length <= maxChars) return [text];
  const boundaries = new Set(Array.from(segmenter.segment(text), word => word.index));
  // 型号、比例和数值单位视为整体。长度超过字幕框的单个型号交给审片页提示。
  const units = Array.from(text.matchAll(/[a-zA-Z0-9]+(?:[.:-][a-zA-Z0-9]+)*(?:[%°℃]|厘米|毫米|公斤|米)?|./gu));
  const costs = new Array<number>(units.length + 1).fill(Infinity);
  const next = new Array<number>(units.length);
  costs[units.length] = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    let width = 0;
    for (let j = i + 1; j <= units.length; j++) {
      const unit = units[j - 1]!;
      width += Array.from(unit[0]).length;
      if (width > maxChars && j > i + 1) break;
      const end = unit.index! + unit[0].length;
      let cost = costs[j]! + 12 + (width - Math.min(9, maxChars)) ** 2;
      if (width <= 2) cost += 80;
      if (j < units.length) {
        const timing = timings.get(offset + end);
        const right = text.slice(end, end + 5);
        if (!boundaries.has(end)) cost += 25;
        if (/[一第把往在和的就很更]/u.test(unit[0].slice(-1)) || /^[了的着过里]/u.test(right)) cost += 30;
        if (/^(就是|但是|所以|而且|然后|因为|还能|可以|不用|让你)/u.test(right)) cost -= 10;
        if (timing) cost -= 3 + Math.min(18, (timing.pauseSec ?? 0) * 60);
      }
      if (cost < costs[i]!) {
        costs[i] = cost;
        next[i] = j;
      }
    }
  }
  const parts: string[] = [];
  for (let i = 0; i < units.length; i = next[i]!) {
    parts.push(text.slice(units[i]!.index, units[next[i]!]?.index).trim());
  }
  return parts;
}

export function splitTimedSubtitle(cue: TextCue, timestamps?: WordEnd[], style?: TextStyle): TextCue[] {
  const maxChars = style ? Math.max(1, Math.min(12, Math.floor(style.boxWidthPx / style.fontSizePx))) : 12;
  const timings = new Map(timestamps?.map(time => [time.at, time]));
  let offset = 0;
  const parts = splitNarrationForDisplay(cue.text, { maxContentCharacters: Infinity }).flatMap(part => {
    const start = cue.text.indexOf(part.sourceText, offset);
    offset = start + part.sourceText.length;
    const clean = part.sourceText.replace(/[，、；。！？,.!?;：:…]+$/u, "");
    if (part.displayText.length <= maxChars) return [part];
    return phraseParts(clean, maxChars, timings, start).map(sourceText => ({
      sourceText, displayText: normalizeAutomaticSubtitleText(sourceText),
    })).filter(item => item.displayText);
  });
  if (parts.length < 2) {
    const text = normalizeAutomaticSubtitleText(cue.text);
    return text ? [{ ...cue, text }] : [];
  }
  const total = parts.reduce((n, part) => n + Array.from(part.sourceText).length, 0);
  let consumed = 0;
  let cursor = cue.startSec;
  let textCursor = 0;
  return parts.map((part, index) => {
    consumed += Array.from(part.sourceText).length;
    const found = cue.text.indexOf(part.sourceText, textCursor);
    if (found >= 0) textCursor = found + part.sourceText.length;
    const wordEnd = found < 0 ? undefined : timings.get(textCursor)?.sec;
    const proportional = cue.startSec + (cue.endSec - cue.startSec) * consumed / total;
    const slice = (cue.endSec - cue.startSec) / (total * 2);
    const limit = cue.endSec - (parts.length - index - 1) * slice;
    const endSec = index === parts.length - 1 ? cue.endSec : clamp(wordEnd ?? proportional, cursor + slice, limit);
    const next = { id: `${cue.id}-${index + 1}`, text: part.displayText, startSec: cursor, endSec };
    cursor = endSec;
    return next;
  });
}

type FilmCoverTitleDraft = {
  title: string;
  options: {
    coverText?: { subtitle?: string };
    coverTextMode?: 'auto' | 'manual';
  };
};

function splitAtSeparator(clean: string, index: number, width: number, minTitle: number) {
  const title = clean.slice(0, index).trim().replace(/[：:｜|，,；;！!？?—\s]+$/u, '');
  const subtitle = clean.slice(index + width).trim().replace(/^[：:｜|，,；;！!？?—\s]+/u, '');
  if (Array.from(title).length < minTitle || !subtitle) return null;
  return { title, subtitle };
}

/** 旧稿只有单标题时，按常用分隔符与语义停顿拆成封面主副标题。 */
export function splitFilmCoverTitle(text: string): { title: string; subtitle: string } {
  const clean = text.trim();
  if (!clean) return { title: '', subtitle: '' };
  const groups: Array<{ pattern: RegExp; minTitle: number }> = [
    { pattern: /[：:\n｜|]/gu, minTitle: 1 },
    { pattern: /——|—/gu, minTitle: 1 },
    { pattern: /[，,；;！!？?]/gu, minTitle: 3 },
  ];
  for (const { pattern, minTitle } of groups) {
    for (const match of clean.matchAll(pattern)) {
      if (match.index === undefined) continue;
      const split = splitAtSeparator(clean, match.index, match[0].length, minTitle);
      if (split) return split;
    }
  }
  if (Array.from(clean).length > 10) {
    for (const match of clean.matchAll(/\s+/gu)) {
      if (match.index === undefined) continue;
      const split = splitAtSeparator(clean, match.index, match[0].length, 3);
      if (split) return split;
    }
  }
  return { title: clean, subtitle: '' };
}

export function isManualFilmCoverTitleDraft(
  entry: { code?: string; title: string },
  draft: FilmCoverTitleDraft,
): boolean {
  if (draft.options.coverTextMode === 'manual') return true;
  if (draft.options.coverTextMode === 'auto') return false;
  const entryTitle = entry.title.trim();
  const code = entry.code?.trim() ?? '';
  const expected = splitFilmCoverTitle(entryTitle || code);
  const savedTitle = draft.title.trim();
  if (savedTitle && savedTitle !== entryTitle && savedTitle !== expected.title && savedTitle !== code) return true;
  const coverText = draft.options.coverText;
  const subtitle = coverText?.subtitle;
  // A missing or empty subtitle is the legacy auto-draft shape. New manual clears
  // are explicitly marked `coverTextMode: 'manual'`, so this does not refill them.
  return typeof subtitle === 'string' && subtitle.trim() !== '' && subtitle !== expected.subtitle;
}

/** 新脚本双字段优先；旧单字段仅在草稿未手改时按标点拆分。 */
export function resolveFilmCoverTitleParts(
  entry: { code?: string; title: string; subtitle?: string; subtitleExplicit?: boolean },
  existingDraft?: FilmCoverTitleDraft,
): { title: string; subtitle: string } {
  if (existingDraft && isManualFilmCoverTitleDraft(entry, existingDraft)) {
    return {
      title: existingDraft.title.trim(),
      subtitle: existingDraft.options.coverText?.subtitle ?? '',
    };
  }
  const title = entry.title.trim() || entry.code?.trim() || '';
  const subtitle = entry.subtitle?.trim() ?? '';
  return subtitle || entry.subtitleExplicit ? { title, subtitle } : splitFilmCoverTitle(title);
}

export const isUneditedFilmPointSticker = (sticker: PackagingStickerInstance) =>
  sticker.origin.kind === 'auto' && sticker.origin.autoGroupId === 'film-points' && !sticker.origin.autoEdited;

export function stickersForFilmPoints(cues: TextCue[], bodyFrames: number) {
  const assets = ['look_here', 'highlight', 'details', 'another_angle', 'also_here', 'more_details'] as const;
  return cues.slice(0, assets.length).flatMap((cue, index) => {
    const start = Math.max(0, Math.round(cue.startSec * FINAL_EDIT_FPS));
    const end = Math.min(bodyFrames, Math.round(cue.endSec * FINAL_EDIT_FPS));
    if (end - start < STICKER_MIN_DURATION_FRAMES) return [];
    const sticker = createManualPackagingSticker({
      id: `film-point-${index}`, assetId: assets[index]!, styleMode: 'follow-template', fixedStyle: null,
      startFrame: FINAL_EDIT_INTRO_FRAMES + start, endFrame: FINAL_EDIT_INTRO_FRAMES + end,
      centerXPct: 23, centerYPct: 69, animation: 'follow-template',
    });
    return [{ ...sticker, visualWidthPct: 22, origin: { kind: 'auto' as const, autoGroupId: 'film-points', autoEdited: false } }];
  });
}

export function syncFilmPointStickers(stickers: readonly PackagingStickerInstance[], cues: TextCue[], bodyFrames: number) {
  const kept = stickers.filter(sticker => !isUneditedFilmPointSticker(sticker));
  const generated = stickersForFilmPoints(cues, bodyFrames).filter(sticker => !kept.some(item => item.id === sticker.id));
  return [...kept, ...generated].slice(0, MAX_STICKER_INSTANCES);
}

export function packagingOverlayConfig(record: Pick<PackagingRecord, 'title' | 'pointCues' | 'options' | 'template'>): FinalEditPackagingConfig {
  const offset = record.options.cover ? FINAL_EDIT_INTRO_FRAMES / FINAL_EDIT_FPS : 0;
  const stickerOffset = record.options.cover ? 0 : FINAL_EDIT_INTRO_FRAMES;
  const stickers = record.options.assetStickers;
  return {
    enabled: record.options.cover || record.options.decoration || Boolean(stickers?.length),
    template: record.template,
    varsOverrides: { title: record.title, ...record.options.coverText },
    layouts: record.options.layouts,
    titleFont: record.options.titleFont, subtitleFont: record.options.subtitleFont, pointFont: record.options.pointFont,
    pointCues: record.options.decoration
      ? record.pointCues.map((cue) => ({ ...cue, startSec: cue.startSec + offset, endSec: cue.endSec + offset }))
      : [],
    pointCuesMode: record.options.decoration ? 'timed' : 'none',
    stickers: stickers?.map((sticker) => ({
      ...sticker, startFrame: sticker.startFrame - stickerOffset, endFrame: sticker.endFrame - stickerOffset,
    })),
    stickerDefaults: record.options.stickerDefaults,
  };
}
