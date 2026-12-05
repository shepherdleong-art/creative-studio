'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { CanvasConnectHandleType } from '@/lib/creative-canvas/connection-drop';
import type { CanvasPoint } from '@/lib/creative-canvas/types';

export interface CanvasConnectionIntent {
  targetId: string;
  status: 'valid' | 'invalid';
  hint: string;
  originNodeId: string;
  originHandleType: CanvasConnectHandleType;
  snapPoint: CanvasPoint | null;
}

function samePoint(a: CanvasPoint | null, b: CanvasPoint | null): boolean {
  return a === b || Boolean(
    a
    && b
    && a.x === b.x
    && a.y === b.y
  );
}

/**
 * 连接拖拽期间的轻量订阅：卡片组件只在本节点成为目标时重渲染。
 * 指针在目标卡片内移动不会通知无关节点。
 */
export class CanvasConnectionIntentStore {
  private snapshot: CanvasConnectionIntent | null = null;
  private listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): CanvasConnectionIntent | null => this.snapshot;

  set(next: CanvasConnectionIntent | null): void {
    const current = this.snapshot;
    if (
      current === next
      || (
        current
        && next
        && current.targetId === next.targetId
        && current.status === next.status
        && current.hint === next.hint
        && current.originNodeId === next.originNodeId
        && current.originHandleType === next.originHandleType
        && samePoint(current.snapPoint, next.snapPoint)
      )
      || (!current && !next)
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

export function useCanvasConnectionIntent(
  store: CanvasConnectionIntentStore,
): CanvasConnectionIntent | null {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
}

export function useCanvasConnectionIntentForNode(
  store: CanvasConnectionIntentStore,
  nodeId: string,
): CanvasConnectionIntent | null {
  const getNodeSnapshot = useCallback(
    () => (store.getSnapshot()?.targetId === nodeId ? store.getSnapshot() : null),
    [nodeId, store],
  );
  return useSyncExternalStore(store.subscribe, getNodeSnapshot, () => null);
}
