'use client';

/**
 * FlowNode ↔ GraphNode 的纯映射（从 editor-store 拆出，供保存管线／剪贴板／
 * 主状态机共享）。拆出原因：save-pipeline 与 clipboard 都需要 buildCanvasGraph，
 * 若留在 editor-store 会形成运行时循环依赖。
 */

import { MarkerType, type Edge } from '@xyflow/react';
import { canvasPromptNodeSize, nodeKindWidth } from '@/lib/creative-canvas/node-kinds';
import type {
  CanvasGenerationMode,
  CanvasGraph,
  CanvasGraphEdge,
  CanvasGraphNode,
  CanvasMediaKind,
} from '@/lib/creative-canvas/types';
import type { CanvasFlowNode } from '../editor-store';

/** 全部连线统一的方向箭头（颜色由 React Flow 默认 marker 提供）。 */
export const CANVAS_EDGE_MARKER_END = { type: MarkerType.ArrowClosed } as const;

export function cloneNodes(nodes: CanvasFlowNode[]): CanvasFlowNode[] {
  return nodes.map((node) => ({
    ...node,
    position: { ...node.position },
    data: { ...node.data },
    ...(node.style ? { style: { ...node.style } } : {}),
  }));
}

export function cloneEdges(edges: Edge[]): Edge[] {
  return edges.map((edge) => ({ ...edge }));
}

export function toFlowNode(node: CanvasGraphNode): CanvasFlowNode {
  const style = {
    // 素材与生成节点忽略历史 size，继续按系统尺寸布局。
    width: nodeKindWidth(node.kind, node.data),
  };
  if (node.kind === 'material') {
    return {
      id: node.id,
      type: 'material',
      position: { ...node.position },
      style,
      data: { title: node.data.title, assetId: node.data.assetId, mediaKind: node.data.mediaKind },
    };
  }
  if (node.kind === 'prompt') {
    return {
      id: node.id,
      type: 'prompt',
      position: { ...node.position },
      style: canvasPromptNodeSize(),
      ...(node.size ? canvasPromptNodeSize(node.size) : {}),
      data: { title: node.data.title, text: node.data.text,
        ...(node.data.references ? { references: node.data.references.map((slot) => ({ ...slot })) } : {}) },
    };
  }
  return {
    id: node.id,
    type: node.kind,
    position: { ...node.position },
    style,
    data: {
      title: node.data.title,
      modelKey: node.data.modelKey,
      generationMode: node.data.generationMode,
      prompt: node.data.prompt,
      parameters: { ...node.data.parameters },
      references: node.data.references.map((slot) => ({ ...slot })),
      referenceLabelCounter: node.data.referenceLabelCounter,
    },
  };
}

/** 提交给服务端的节点只包含编辑定义；运行投影字段不会出现在这里。 */
export function toGraphNode(node: CanvasFlowNode): CanvasGraphNode {
  if (node.type === 'material') {
    return {
      id: node.id,
      kind: 'material',
      position: { x: node.position.x, y: node.position.y },
      data: {
        title: String(node.data.title ?? ''),
        assetId: (node.data.assetId as string | null) ?? null,
        mediaKind: (node.data.mediaKind as CanvasMediaKind) ?? 'image',
      },
    };
  }
  if (node.type === 'prompt') {
    return {
      id: node.id,
      kind: 'prompt',
      position: { x: node.position.x, y: node.position.y },
      ...(node.width !== undefined ? { size: canvasPromptNodeSize({ width: node.width, height: node.height }) } : {}),
      data: { title: String(node.data.title ?? ''), text: String(node.data.text ?? ''),
        ...(node.data.references ? { references: node.data.references.map((slot) => ({ ...slot })) } : {}) },
    };
  }
  const kind = node.type === 'video-generation' ? 'video-generation' : 'image-generation';
  return {
    id: node.id,
    kind,
    position: { x: node.position.x, y: node.position.y },
    data: {
      title: String(node.data.title ?? ''),
      modelKey: (node.data.modelKey as string | null) ?? null,
      generationMode: (node.data.generationMode as CanvasGenerationMode) ?? 'image-to-image',
      prompt: String(node.data.prompt ?? ''),
      parameters: { ...(node.data.parameters ?? {}) },
      references: (node.data.references ?? []).map((slot) => ({ ...slot })),
      referenceLabelCounter: Number(node.data.referenceLabelCounter ?? 0),
    },
  };
}

export function toGraphEdge(edge: Edge): CanvasGraphEdge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
  };
}

export function buildCanvasGraph(nodes: CanvasFlowNode[], edges: Edge[]): CanvasGraph {
  return {
    schemaVersion: 1,
    nodes: nodes.map(toGraphNode),
    edges: edges.map(toGraphEdge),
  };
}

export function toFlowEdge(edge: CanvasGraphEdge): Edge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'canvas',
    markerEnd: CANVAS_EDGE_MARKER_END,
    ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
  };
}
