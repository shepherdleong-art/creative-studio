/**
 * 整帧落点解析：把 React Flow 的连接拖拽方向、指针位置与节点卡片矩形
 * 归一成可提交的 source → target 连线。纯函数，不导入 React 或浏览器 API。
 */

import { checkCanvasConnection, type CanvasConnectionCheck } from './graph.ts';
import { canvasNodeFallbackSize, outputKindOf } from './node-kinds.ts';
import { isGenerationNode } from './types.ts';
import type {
  CanvasGraph,
  CanvasNodeKind,
  CanvasPoint,
} from './types.ts';

export type CanvasConnectHandleType = 'source' | 'target';
export type CanvasConnectCardSide = 'left' | 'right';

export interface CanvasConnectCardNode {
  id: string;
  type?: string;
  position: CanvasPoint;
  width?: number;
  height?: number;
  measured?: {
    width?: number;
    height?: number;
  };
  style?: {
    width?: number | string;
    height?: number | string;
  };
}

export interface CanvasConnectOrigin {
  nodeId: string;
  handleType: CanvasConnectHandleType;
}

export interface CanvasConnectCardRect extends CanvasPoint {
  id: string;
  width: number;
  height: number;
}

export interface CanvasClientRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type CanvasConnectDropResolution =
  | {
    kind: 'connect';
    sourceId: string;
    targetId: string;
    /** 拖拽过程中应高亮的卡片；反向拉线时是来源卡片。 */
    hoverNodeId: string;
    /** 松手前展示的接入提示。 */
    hint: string;
    /** 预览线吸附点：正向为目标左缘中点，反向为来源右缘中点。 */
    snapPoint: CanvasPoint;
  }
  | {
    kind: 'reject';
    hoverNodeId: string;
    reason: string;
  }
  | {
    kind: 'open-create-menu';
    fromNodeId: string;
    anchorFlow: CanvasPoint;
  };

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function kindOf(card: CanvasConnectCardNode): CanvasNodeKind | null {
  return card.type === 'material'
    || card.type === 'prompt'
    || card.type === 'image-generation'
    || card.type === 'video-generation'
    ? card.type
    : null;
}

export function cardBounds(card: CanvasConnectCardNode): CanvasConnectCardRect {
  const kind = kindOf(card);
  const fallback = canvasNodeFallbackSize(kind);
  const width = positiveNumber(card.measured?.width)
    ?? positiveNumber(card.width)
    ?? positiveNumber(card.style?.width)
    ?? fallback.width;
  const height = positiveNumber(card.measured?.height)
    ?? positiveNumber(card.height)
    ?? positiveNumber(card.style?.height)
    ?? fallback.height;
  return { id: card.id, x: card.position.x, y: card.position.y, width, height };
}

export function pointWithinClientRect(point: CanvasPoint, rect: CanvasClientRect): boolean {
  return point.x >= rect.left && point.x <= rect.right
    && point.y >= rect.top && point.y <= rect.bottom;
}

/** Prefer the pointer's right/bottom, flip when needed, then clamp to the visible surface. */
export function canvasDropMenuPosition(
  pointer: CanvasPoint,
  menu: { width: number; height: number },
  bounds: CanvasClientRect,
): CanvasPoint {
  const x = pointer.x + 12 + menu.width <= bounds.right ? pointer.x + 12 : pointer.x - 12 - menu.width;
  const y = pointer.y + 8 + menu.height <= bounds.bottom ? pointer.y + 8 : pointer.y - 8 - menu.height;
  return {
    x: Math.max(bounds.left, Math.min(x, bounds.right - menu.width)),
    y: Math.max(bounds.top, Math.min(y, bounds.bottom - menu.height)),
  };
}

/** Only automatic materialization may create a lineage edge into a material node. */
export function checkManualCanvasConnection(graph: CanvasGraph, source: string, target: string): CanvasConnectionCheck {
  const targetNode = graph.nodes.find((node) => node.id === target);
  if (targetNode && !isGenerationNode(targetNode)) {
    return { ok: false, code: 'target_not_generation', message: '只有生成节点接受输入。' };
  }
  return checkCanvasConnection(graph, { id: '__canvas_connect_preview__', source, target });
}

export function cardAnchor(card: CanvasConnectCardNode, side: CanvasConnectCardSide): CanvasPoint {
  const bounds = cardBounds(card);
  return {
    x: bounds.x + (side === 'right' ? bounds.width : 0),
    y: bounds.y + bounds.height / 2,
  };
}

function cardAtPoint(
  cards: readonly CanvasConnectCardNode[],
  point: CanvasPoint,
  zIndexOf?: (id: string) => number,
): CanvasConnectCardNode | null {
  let top: CanvasConnectCardNode | null = null;
  let topZ = -Infinity;
  // Equal stacking levels follow DOM order; React Flow elevates selected nodes independently.
  for (let index = cards.length - 1; index >= 0; index -= 1) {
    const card = cards[index];
    const bounds = cardBounds(card);
    if (
      point.x >= bounds.x
      && point.x <= bounds.x + bounds.width
      && point.y >= bounds.y
      && point.y <= bounds.y + bounds.height
    ) {
      const z = zIndexOf?.(card.id) ?? 0;
      if (z > topZ) {
        top = card;
        topZ = z;
      }
    }
  }
  return top;
}

function connectHint(graph: CanvasGraph, sourceId: string, targetId: string): string {
  const source = graph.nodes.find((node) => node.id === sourceId);
  const target = graph.nodes.find((node) => node.id === targetId);
  if (!source || !target || !isGenerationNode(target)) return '松手接入';
  if (outputKindOf(source) === 'text') return '松手关联提示词';
  const mediaReferences = target.data.references?.filter((slot) => slot.sourceKind !== 'text').length ?? 0;
  return `松手接入 · @参考${mediaReferences + 1}`;
}

export function resolveCanvasConnectDrop(params: {
  graph: CanvasGraph;
  cards: readonly CanvasConnectCardNode[];
  origin: CanvasConnectOrigin;
  pointer: CanvasPoint;
  zIndexOf?: (id: string) => number;
  nearbyHandleNodeId?: string;
}): CanvasConnectDropResolution | null {
  const { graph, cards, origin, pointer } = params;
  const hit = cardAtPoint(cards, pointer, params.zIndexOf)
    ?? (params.nearbyHandleNodeId ? cards.find((card) => card.id === params.nearbyHandleNodeId) : null);
  if (!hit) {
    return origin.handleType === 'source'
      ? { kind: 'open-create-menu', fromNodeId: origin.nodeId, anchorFlow: pointer }
      : null;
  }

  const sourceId = origin.handleType === 'source' ? origin.nodeId : hit.id;
  const targetId = origin.handleType === 'source' ? hit.id : origin.nodeId;
  const check = checkManualCanvasConnection(graph, sourceId, targetId);
  if (!check.ok) {
    return { kind: 'reject', hoverNodeId: hit.id, reason: check.message };
  }

  const snapPoint = cardAnchor(hit, origin.handleType === 'source' ? 'left' : 'right');
  return {
    kind: 'connect',
    sourceId,
    targetId,
    hoverNodeId: hit.id,
    hint: connectHint(graph, sourceId, targetId),
    snapPoint,
  };
}
