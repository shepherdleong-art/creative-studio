import type { FinalEditPackagingConfig } from './packaging-vars.ts';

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
