/**
 * 节点落位工具：新节点（工具栏创建／拉线派生）的碰撞避让。
 * 用 React Flow v12 的 measured 实测尺寸建 AABB；测量缺失（首帧）退回
 * 按节点种类的估算尺寸。避让策略：保持期望 x，沿 y 向下步进直到找到
 * 与既有节点都不重叠（含 24px 呼吸间距）的位置，最多 40 步。
 */

import type { Node, XYPosition } from '@xyflow/react';
import { canvasNodeFallbackSize } from '@/lib/creative-canvas/node-kinds';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SPACING = 24;
const STEP = 80;
const MAX_STEPS = 40;

function nodeRect(node: Node): Rect {
  const fallback = canvasNodeFallbackSize(node.type, node.data);
  return {
    x: node.position.x,
    y: node.position.y,
    width: node.measured?.width ?? node.width ?? fallback.width,
    height: node.measured?.height ?? node.height ?? fallback.height,
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x - SPACING < b.x + b.width + SPACING
    && b.x - SPACING < a.x + a.width + SPACING
    && a.y - SPACING < b.y + b.height + SPACING
    && b.y - SPACING < a.y + a.height + SPACING;
}

export function findOpenPosition(desired: XYPosition, nodes: Node[], kind: string): XYPosition {
  const size = canvasNodeFallbackSize(kind);
  const rects = nodes.map(nodeRect);
  const candidate = (position: XYPosition): Rect => ({ ...size, x: position.x, y: position.y });
  if (!rects.some((rect) => overlaps(candidate(desired), rect))) return desired;
  for (let step = 1; step <= MAX_STEPS; step += 1) {
    const position = { x: desired.x, y: desired.y + step * STEP };
    if (!rects.some((rect) => overlaps(candidate(position), rect))) return position;
  }
  return { x: desired.x, y: desired.y + MAX_STEPS * STEP };
}
