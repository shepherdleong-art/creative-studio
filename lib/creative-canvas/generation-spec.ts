import type { CanvasCapabilityParameter, CanvasModelCapability } from './capabilities.ts';
import type { CanvasGenerationMode } from './types.ts';

export interface CanvasDurationOption {
  value: string;
  label: string;
}

export type CanvasDurationControl =
  | { kind: 'hidden' }
  | { kind: 'slider'; min: number; max: number; valueType: 'integer' | 'string' }
  | { kind: 'options'; options: CanvasDurationOption[]; valueType: 'integer' | 'string' };

export interface CanvasDurationSelection {
  control: Exclude<CanvasDurationControl, { kind: 'hidden' }>;
  value: string;
  submitValue: string | number;
  seconds: number;
}

function parameterAppliesToMode(parameter: CanvasCapabilityParameter, mode: CanvasGenerationMode): boolean {
  return !parameter.modes || parameter.modes.includes(mode);
}

function numericOptions(parameter: CanvasCapabilityParameter): number[] | null {
  if (parameter.type !== 'enum' || !parameter.options?.length) return null;
  const values = parameter.options.map(Number);
  return values.every((value) => Number.isSafeInteger(value)) ? values : null;
}

/** 能力表 → 时长控件形状。连续数字区间用滑块，其余只允许声明档位。 */
export function canvasDurationControl(
  parameter: CanvasCapabilityParameter | undefined,
  mode: CanvasGenerationMode,
): CanvasDurationControl {
  if (!parameter || parameter.key !== 'durationSec' || mode === 'video-edit' || !parameterAppliesToMode(parameter, mode)) {
    return { kind: 'hidden' };
  }

  if (parameter.type === 'integer' && parameter.min !== undefined && parameter.max !== undefined
    && Number.isSafeInteger(parameter.min) && Number.isSafeInteger(parameter.max)
    && parameter.max >= parameter.min) {
    const count = parameter.max - parameter.min + 1;
    if (count <= 3) {
      return {
        kind: 'options',
        options: Array.from({ length: count }, (_, index) => {
          const value = String(parameter.min! + index);
          return { value, label: `${value} 秒` };
        }),
        valueType: 'integer',
      };
    }
    return { kind: 'slider', min: parameter.min, max: parameter.max, valueType: 'integer' };
  }

  const values = numericOptions(parameter);
  if (values && parameter.options) {
    const sorted = [...parameter.options].sort((left, right) => Number(left) - Number(right));
    if (sorted.length <= 3) {
      return {
        kind: 'options',
        options: sorted.map((value) => ({ value, label: `${value} 秒` })),
        valueType: 'string',
      };
    }
    const numbers = sorted.map(Number);
    const continuous = numbers.every((value, index) => index === 0 || value === numbers[index - 1] + 1);
    if (continuous) {
      return { kind: 'slider', min: numbers[0], max: numbers[numbers.length - 1], valueType: 'string' };
    }
    return {
      kind: 'options',
      options: sorted.map((value) => ({ value, label: `${value} 秒` })),
      valueType: 'string',
    };
  }

  return {
    kind: 'options',
    options: (parameter.options ?? []).map((value) => ({ value, label: `${value} 秒` })),
    valueType: parameter.type === 'string' ? 'string' : 'integer',
  };
}

function defaultDurationSeconds(
  parameter: CanvasCapabilityParameter,
  control: Exclude<CanvasDurationControl, { kind: 'hidden' }>,
): number {
  const fallback = control.kind === 'slider' ? control.min : Number(control.options[0]?.value ?? 0);
  const raw = typeof parameter.default === 'number' || typeof parameter.default === 'string'
    ? Number(parameter.default)
    : fallback;
  const integer = Number.isSafeInteger(raw) ? raw : fallback;
  if (control.kind === 'slider') return Math.max(control.min, Math.min(control.max, integer));
  const declared = control.options.map((option) => Number(option.value));
  return declared.includes(integer) ? integer : fallback;
}

/** 节点里的历史值 → 控件显示值与提交值；不再把 -1（自动）暴露给用户。 */
export function canvasDurationSelection(
  parameter: CanvasCapabilityParameter,
  mode: CanvasGenerationMode,
  stored: unknown,
): CanvasDurationSelection | null {
  const control = canvasDurationControl(parameter, mode);
  if (control.kind === 'hidden') return null;
  const numericStored = typeof stored === 'number' || (typeof stored === 'string' && stored.trim() !== '')
    ? Number(stored)
    : null;
  const validStored = numericStored !== null && Number.isSafeInteger(numericStored) && numericStored > 0
    ? numericStored
    : null;
  let seconds = validStored ?? defaultDurationSeconds(parameter, control);
  if (control.kind === 'slider') {
    seconds = Math.max(control.min, Math.min(control.max, seconds));
  } else {
    const declared = control.options.map((option) => ({ value: option.value, seconds: Number(option.value) }));
    if (!declared.some((option) => option.seconds === seconds)) seconds = defaultDurationSeconds(parameter, control);
  }
  return {
    control,
    value: String(seconds),
    submitValue: control.valueType === 'string' ? String(seconds) : seconds,
    seconds,
  };
}

export const CANVAS_RATIO_PARAMETER_KEYS = new Set(['aspectRatio', 'frameAspectRatio', 'textAspectRatio']);

function parameterFor(
  capability: Pick<CanvasModelCapability, 'parameters'>,
  key: string,
): CanvasCapabilityParameter | undefined {
  return capability.parameters.find((parameter) => parameter.key === key);
}

export function canvasParametersWithTextAspectRatio(
  capability: Pick<CanvasModelCapability, 'parameters'>,
  mode: CanvasGenerationMode,
  parameters: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  if (mode !== 'text-to-video' || parameters.textAspectRatio !== undefined) return parameters;
  const ratio = parameterFor(capability, 'textAspectRatio');
  if (ratio?.default === undefined) return parameters;
  const previousRatio = parameters.aspectRatio;
  return {
    ...parameters,
    textAspectRatio: typeof previousRatio === 'string' && ratio.options?.includes(previousRatio)
      ? previousRatio : ratio.default,
  };
}

function appliesToMode(
  parameter: CanvasCapabilityParameter | undefined,
  mode: CanvasGenerationMode,
): parameter is CanvasCapabilityParameter {
  return Boolean(parameter && parameterAppliesToMode(parameter, mode));
}

/** 提交前统一处理历史值：可选时长默认值、样片清晰度和 video-edit 的 -1。 */
export function canvasGenerationSubmitParameters(
  capability: Pick<CanvasModelCapability, 'parameters'>,
  mode: CanvasGenerationMode,
  parameters: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const next = { ...parameters };
  if (next.generationStage === 'final-from-draft') return { ...next, resolution: '1080p' };
  const durationParameter = parameterFor(capability, 'durationSec');
  const stored = next.durationSec;
  const duration = durationParameter ? canvasDurationSelection(durationParameter, mode, stored) : null;
  if (mode === 'video-edit' && durationParameter) {
    next.durationSec = -1;
  } else if (duration && (stored === undefined || String(stored) === '-1' || String(stored) === duration.value)) {
    // 只转换旧的自动时长、缺省值和同秒数的类型；非法值交给能力表报错。
    next.durationSec = duration.submitValue;
  }
  if (next.generationStage === 'draft' && appliesToMode(parameterFor(capability, 'resolution'), mode)) {
    next.resolution = '480p';
  }
  return next;
}

export function canvasResolutionLabel(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text === 'gateway-default') return '网关默认';
  return text.toUpperCase();
}

export function canvasAspectRatioLabel(value: unknown): string {
  return String(value ?? '') === 'adaptive' ? '自适应' : String(value ?? '');
}

/** 规格胶囊只放 currentNode 的高频参数，不用截断来换取宽度。 */
export function canvasGenerationSpecSummary(
  capability: Pick<CanvasModelCapability, 'parameters'>,
  mode: CanvasGenerationMode,
  parameters: Record<string, string | number | boolean>,
  variantCount: number,
): string {
  const next = canvasGenerationSubmitParameters(capability, mode, parameters);
  const tokens: string[] = [];
  // 时长、比例和声音取自固定样片，节点上的模型缺省值不能代表实际成片。
  if (next.generationStage === 'final-from-draft') return `正式·1080P·×${variantCount}`;
  if (next.generationStage === 'draft') tokens.push('样片');

  const resolution = parameterFor(capability, 'resolution');
  if (appliesToMode(resolution, mode)) {
    tokens.push(canvasResolutionLabel(next.resolution ?? resolution.default));
  }

  const durationParameter = parameterFor(capability, 'durationSec');
  const duration = durationParameter ? canvasDurationSelection(durationParameter, mode, next.durationSec) : null;
  if (duration) tokens.push(`${duration.seconds}s`);

  const ratioCandidates = capability.parameters.filter((parameter) =>
    CANVAS_RATIO_PARAMETER_KEYS.has(parameter.key)
    && parameterAppliesToMode(parameter, mode),
  );
  const ratio = ratioCandidates.find((parameter) => next[parameter.key] !== undefined) ?? ratioCandidates[0];
  if (ratio) {
    tokens.push(canvasAspectRatioLabel(next[ratio.key] ?? ratio.default));
  }

  tokens.push(`×${variantCount}`);
  const audio = parameterFor(capability, 'withAudio');
  if (appliesToMode(audio, mode)) {
    tokens.push((next.withAudio ?? audio.default) === true ? '🔊' : '🔇');
  }
  return tokens.filter(Boolean).join('·') || '默认参数';
}

export interface CanvasSpecPopoverPlacement {
  left: number;
  top: number;
  maxHeight: number;
  placement: 'top' | 'bottom';
}

/** 顶层规格面板定位：优先完整落在锚点下方，空间不足时翻到上方并夹在视口内。 */
export function canvasSpecPopoverPosition(input: {
  anchor: { top: number; left: number; width: number; height: number };
  panel: { width: number; height: number };
  viewport: { width: number; height: number };
  gap?: number;
  margin?: number;
}): CanvasSpecPopoverPlacement {
  const gap = input.gap ?? 6;
  const margin = input.margin ?? 8;
  const anchorBottom = input.anchor.top + input.anchor.height;
  const belowSpace = Math.max(0, input.viewport.height - anchorBottom - gap - margin);
  const aboveSpace = Math.max(0, input.anchor.top - gap - margin);
  const openBelow = belowSpace >= input.panel.height || belowSpace >= aboveSpace;
  const available = openBelow ? belowSpace : aboveSpace;
  const top = openBelow
    ? anchorBottom + gap
    : Math.max(margin, input.anchor.top - gap - Math.min(input.panel.height, available));
  const maxWidth = Math.max(0, input.viewport.width - margin * 2);
  const width = Math.min(input.panel.width, maxWidth);
  const left = Math.max(margin, Math.min(input.anchor.left, input.viewport.width - width - margin));
  return {
    left,
    top,
    maxHeight: Math.max(0, available),
    placement: openBelow ? 'bottom' : 'top',
  };
}
