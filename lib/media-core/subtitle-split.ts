import { splitSubtitleTextOnHardWhitespace } from '../subtitle-display.ts';
import { FINAL_EDIT_FPS } from './render-contract.ts';

export interface SubtitleCueForSplit {
  text: string;
  startUs: number;
  endUs: number;
}

export interface SubtitleCueSplitPlan {
  splitUs: number;
  leftText: string;
  rightText: string;
}

export function frameToUs(frame: number, fps: number = FINAL_EDIT_FPS): number {
  return Math.round(frame * 1_000_000 / fps);
}

export function minimumFrameDurationUs(fps: number = FINAL_EDIT_FPS): number {
  return Math.floor(1_000_000 / fps);
}

export function nearestFrameTimeUs(timeUs: number, fps: number = FINAL_EDIT_FPS): number {
  return frameToUs(Math.round(timeUs * fps / 1_000_000), fps);
}

export function splitTimeAtNearestFrame(
  startUs: number,
  endUs: number,
  requestedUs: number,
  fps: number = FINAL_EDIT_FPS,
): number | null {
  if (![startUs, endUs, requestedUs, fps].every(Number.isFinite) || fps <= 0 || endUs <= startUs) return null;
  const splitUs = nearestFrameTimeUs(requestedUs, fps);
  const minimumUs = minimumFrameDurationUs(fps);
  return splitUs - startUs >= minimumUs && endUs - splitUs >= minimumUs ? splitUs : null;
}

function nearestHardWhitespaceSplit(
  text: string,
  targetRatio: number,
): Pick<SubtitleCueSplitPlan, 'leftText' | 'rightText'> | null {
  const parts = splitSubtitleTextOnHardWhitespace(text);
  if (parts.length < 2) return null;
  const weights = parts.map((part) => Math.max(1, Array.from(part).length));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const targetWeight = Math.max(0, Math.min(1, targetRatio)) * totalWeight;
  let consumed = 0;
  let bestBoundary = 1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 1; index < parts.length; index += 1) {
    consumed += weights[index - 1]!;
    const distance = Math.abs(consumed - targetWeight);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestBoundary = index;
    }
  }
  return {
    leftText: parts.slice(0, bestBoundary).join(' '),
    rightText: parts.slice(bestBoundary).join(' '),
  };
}

function nearestPunctuationSplit(
  text: string,
  targetRatio: number,
): Pick<SubtitleCueSplitPlan, 'leftText' | 'rightText'> | null {
  const characters = Array.from(text);
  const target = Math.max(0, Math.min(1, targetRatio)) * characters.length;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < characters.length - 1; index += 1) {
    if (!'，,、；;。！？!?：:'.includes(characters[index]!)) continue;
    const left = characters.slice(0, index + 1).join('').trim();
    const right = characters.slice(index + 1).join('').trim();
    if (!left || !right) continue;
    const distance = Math.abs(index + 1 - target);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  if (bestIndex < 0) return null;
  return {
    leftText: characters.slice(0, bestIndex + 1).join('').trim(),
    rightText: characters.slice(bestIndex + 1).join('').trim(),
  };
}

function proportionalCharacterSplit(
  text: string,
  targetRatio: number,
): Pick<SubtitleCueSplitPlan, 'leftText' | 'rightText'> | null {
  const characters = Array.from(text.trim());
  if (characters.length < 2) return null;
  const cut = Math.max(1, Math.min(characters.length - 1, Math.round(targetRatio * characters.length)));
  const leftText = characters.slice(0, cut).join('').trim();
  const rightText = characters.slice(cut).join('').trim();
  return leftText && rightText ? { leftText, rightText } : null;
}

/** 字幕切分先尊重空白和自然标点，再按点击时间比例兜底，并量化到帧。 */
export function planSubtitleCueSplit<T extends SubtitleCueForSplit>({ cue, requestedSplitUs, fps }: {
  cue: T;
  requestedSplitUs: number;
  fps: number;
}): SubtitleCueSplitPlan | null {
  if (!Number.isFinite(requestedSplitUs) || !Number.isFinite(fps) || fps <= 0 || cue.endUs <= cue.startUs) return null;
  const targetRatio = (requestedSplitUs - cue.startUs) / (cue.endUs - cue.startUs);
  const splitUs = splitTimeAtNearestFrame(cue.startUs, cue.endUs, requestedSplitUs, fps);
  if (splitUs == null) return null;
  const textPlan = nearestHardWhitespaceSplit(cue.text, targetRatio)
    || nearestPunctuationSplit(cue.text, targetRatio)
    || proportionalCharacterSplit(cue.text, targetRatio);
  return textPlan ? { splitUs, ...textPlan } : null;
}
