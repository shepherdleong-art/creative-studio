'use client';

import type { CanvasGenerationMode } from '@/lib/creative-canvas/types';
import type { CanvasModelCapabilityDto } from './node-context';

/**
 * 新建生成节点时使用当前模式的模型默认参数。服务端规划也会补缺省值，
 * 但先写入节点可避免首次生成触发一次额外的参数标脏与保存。
 */
export function canvasDefaultGenerationSettings(
  capability: CanvasModelCapabilityDto,
  preferredMode: CanvasGenerationMode,
): {
  generationMode: CanvasGenerationMode;
  parameters: Record<string, string | number | boolean>;
} {
  const generationMode = capability.modes.includes(preferredMode)
    ? preferredMode
    : capability.modes.find((mode) => !capability.legacyModes?.includes(mode))
      ?? capability.modes[0]
      ?? preferredMode;
  const parameters: Record<string, string | number | boolean> = {};
  for (const parameter of capability.parameters) {
    if (parameter.default === undefined) continue;
    if (parameter.modes && !parameter.modes.includes(generationMode)) continue;
    parameters[parameter.key] = parameter.default;
  }
  return { generationMode, parameters };
}
