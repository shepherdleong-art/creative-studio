import { FINAL_EDIT_FPS } from './types.ts';
import {
  frameToUs,
  minimumFrameDurationUs,
  nearestFrameTimeUs,
  splitTimeAtNearestFrame,
} from '../media-core/subtitle-split.ts';
export {
  frameToUs,
  minimumFrameDurationUs,
  nearestFrameTimeUs,
  splitTimeAtNearestFrame,
} from '../media-core/subtitle-split.ts';

export function firstFrameAtOrAfter(timeUs: number, fps: number = FINAL_EDIT_FPS): number {
  let frame = Math.floor(timeUs * fps / 1_000_000) - 1;
  while (frameToUs(frame, fps) < timeUs) frame += 1;
  return frame;
}

export function lastFrameAtOrBefore(timeUs: number, fps: number = FINAL_EDIT_FPS): number {
  let frame = Math.ceil(timeUs * fps / 1_000_000) + 1;
  while (frameToUs(frame, fps) > timeUs) frame -= 1;
  return frame;
}
