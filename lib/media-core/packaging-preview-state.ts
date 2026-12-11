import type { FinalEditPackagingConfig } from './packaging-vars.ts';

export type PackagingPreviewTimingKind = 'text' | 'template' | 'points';

export interface PackagingPreviewTiming {
  token: number;
  kind: PackagingPreviewTimingKind;
  inputAt: number;
  firstPaintMs?: number;
  layoutStableMs?: number;
}

/** 本地乐观预览只覆盖用户刚选择的内容；精排结果到达前不写回组数据。 */
export type PackagingPreviewOptimistic = Partial<FinalEditPackagingConfig> & {
  token: number;
  kind: PackagingPreviewTimingKind;
  inputAt: number;
};

export function mergePackagingPreviewConfig(
  saved: FinalEditPackagingConfig,
  optimistic: PackagingPreviewOptimistic | null,
): FinalEditPackagingConfig {
  if (!optimistic) return saved;
  const { token, kind, inputAt, ...patch } = optimistic;
  void token; void kind; void inputAt;
  return { ...saved, ...patch };
}

function pointCueTiming(cues: FinalEditPackagingConfig['pointCues']) {
  return cues?.map(({ id, startSec, endSec }) => ({ id, startSec, endSec }));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * 文档结构键：文案变化必须原地同步，不能重建 iframe；模板、字体、贴纸、卖点时序
 * 与画幅相关配置变化才需要新文档。布局结果由几何同步单独处理。
 */
export function packagingPreviewStructureKey(config: FinalEditPackagingConfig | undefined): string {
  if (!config) return '';
  return stableStringify({
    ...config,
    varsOverrides: undefined,
    pointCues: pointCueTiming(config.pointCues),
    layouts: undefined,
    layoutResolution: undefined,
  });
}

/** 文案同步键：标题、副标题、卖点文字变化时更新已加载文档的文本节点。 */
export function packagingPreviewTextKey(config: FinalEditPackagingConfig | undefined): string {
  if (!config) return '';
  return stableStringify({
    template: config.template,
    varsOverrides: config.varsOverrides,
    pointCues: config.pointCues?.map(({ id, text }) => ({ id, text })),
  });
}

export function packagingPreviewConfigMatches(
  saved: FinalEditPackagingConfig,
  preview: FinalEditPackagingConfig,
): boolean {
  return saved.template === preview.template
    && stableStringify(saved.varsOverrides) === stableStringify(preview.varsOverrides)
    && stableStringify(saved.pointCues ?? []) === stableStringify(preview.pointCues ?? []);
}

export function createPackagingPreviewTiming(
  kind: PackagingPreviewTimingKind,
  token: number,
  now = performance.now(),
): PackagingPreviewTiming {
  return { token, kind, inputAt: now };
}

export function markPackagingPreviewFirstPaint(
  timing: PackagingPreviewTiming | null,
  now = performance.now(),
): PackagingPreviewTiming | null {
  if (!timing || timing.firstPaintMs !== undefined) return null;
  return { ...timing, firstPaintMs: Math.max(0, now - timing.inputAt) };
}

export function markPackagingPreviewLayoutStable(
  timing: PackagingPreviewTiming | null,
  now = performance.now(),
): PackagingPreviewTiming | null {
  if (!timing || timing.layoutStableMs !== undefined) return null;
  return { ...timing, layoutStableMs: Math.max(0, now - timing.inputAt) };
}

export function packagingLayoutNeedsRevalidation(
  config: FinalEditPackagingConfig,
  output: { width: number; height: number },
  currentLayoutInputHash: string,
): boolean {
  if (!config.enabled || config.layoutRuntimeBundleVersion !== 2) return false;
  const resolution = config.layoutResolution;
  return resolution?.status !== 'resolved'
    || resolution.outputWidth !== output.width
    || resolution.outputHeight !== output.height
    || !currentLayoutInputHash
    || resolution.inputHash !== currentLayoutInputHash;
}
