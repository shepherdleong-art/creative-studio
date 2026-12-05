'use client';

import { createContext } from 'react';
import type { CanvasGenerationMode, CanvasGraph, CanvasMediaKind, CanvasPoint, CanvasReferenceRole } from '@/lib/creative-canvas/types';
import type { CanvasImageCombination } from '@/lib/creative-canvas/capabilities';
import type { CanvasEditorController } from './editor-store';
import type { CanvasConnectionIntentStore } from './connection-intent-store';

export interface CanvasCapabilityParameterDto {
  key: string;
  label: string;
  type: 'enum' | 'integer' | 'number' | 'boolean' | 'string';
  options?: string[];
  specialValues?: number[];
  min?: number;
  max?: number;
  default?: string | number | boolean;
  /** 该参数只允许出现在列出的模式里；未列出时对所有模式可用。 */
  modes?: CanvasGenerationMode[];
}

export interface CanvasModelCapabilityDto {
  key: string;
  displayName: string;
  selectionAliasOf?: string;
  mediaKind: Exclude<CanvasMediaKind, 'audio'>;
  modes: CanvasGenerationMode[];
  legacyModes?: CanvasGenerationMode[];
  inputs: Array<{ kind: CanvasMediaKind | 'text'; roles: CanvasReferenceRole[]; min: number; max: number }>;
  parameters: CanvasCapabilityParameterDto[];
  imageCombinations?: CanvasImageCombination[];
  cancellation: boolean;
  evidence: 'verified' | 'mapped' | 'candidate';
  evidenceNote: string;
  providerKind: 'company' | 'external';
  /** 按模型覆盖的界面模式名／模式提示（缺省用节点内全局文案）。 */
  modeLabels?: Partial<Record<CanvasGenerationMode, string>>;
  modeHints?: Partial<Record<CanvasGenerationMode, string>>;
}

export interface CanvasPromptEditor {
  input: HTMLTextAreaElement;
  insertReference: (sourceNodeId: string) => boolean;
}

export interface CanvasNodeContextValue {
  controller: CanvasEditorController;
  renamingNodeId: string | null;
  finishRenaming: () => void;
  capabilities: CanvasModelCapabilityDto[];
  /** 当前本地图（含未保存草稿）的解析结果，用于连线与提及校验。 */
  graph: CanvasGraph;
  promptEditors: Map<string, CanvasPromptEditor>;
  /** 某个来源节点当前可用的素材（素材节点取 assetId，生成节点取当前结果）。 */
  resolveSourceAssetId: (sourceNodeId: string) => string | null;
  /** 连接拖拽目标状态的定向订阅源。 */
  connectionIntent: CanvasConnectionIntentStore;
  /** 单击右侧 + 未拖动时，按来源节点打开下游新建菜单。 */
  openCreateMenuFromPort: (nodeId: string, point: CanvasPoint) => void;
}

export const CanvasNodeContext = createContext<CanvasNodeContextValue | null>(null);
