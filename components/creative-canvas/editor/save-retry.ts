'use client';

/**
 * 画布保存的瞬时错误重试与「上次是否已落库」核对。
 *
 * 第一请求遇到 502/503/504/网络中断后，服务端仍可能已经成功落库，只是响应
 * 在代理层丢失。重试携带旧修订号会得到 409；此时只能把服务端图与本次尝试
 * 保存的图按服务端同一套解析／对账规则归一化后比较。相同才采用服务端修订号，
 * 不同则保留真实冲突与本地草稿。
 */

import { CanvasApiError, canvasApi } from '../api';
import {
  parseCanvasGraph,
  reconcileCanvasGraph,
} from '@/lib/creative-canvas/graph';
import type { CanvasGraph } from '@/lib/creative-canvas/types';

export const SAVE_RETRY_DELAYS_MS = [500, 1_500, 4_000] as const;

type SaveGraphResult = Awaited<ReturnType<typeof canvasApi.saveGraph>>;
type CanvasResult = Awaited<ReturnType<typeof canvasApi.get>>;

export interface SaveRetryApi {
  saveGraph: typeof canvasApi.saveGraph;
  get: typeof canvasApi.get;
}

export interface SaveCanvasGraphRequest {
  expectedGraphRevision: number;
  graph: CanvasGraph;
}

export interface SaveCanvasGraphRetryOptions {
  api?: SaveRetryApi;
  delaysMs?: readonly number[];
  sleep?: (delayMs: number) => Promise<void>;
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, sortObjectKeys((value as Record<string, unknown>)[key])]),
  );
}

/**
 * 服务端保存前执行 parseCanvasGraph + reconcileCanvasGraph。比较前使用同一
 * 规则，并规范化节点／连线顺序与参数键顺序，避免纯顺序差异被误判为冲突。
 */
export function normalizeCanvasGraphForServerComparison(value: unknown): CanvasGraph {
  const parsed = parseCanvasGraph(value);
  const canonical = {
    ...parsed,
    nodes: [...parsed.nodes].sort((left, right) => left.id.localeCompare(right.id)),
    edges: [...parsed.edges].sort((left, right) => left.id.localeCompare(right.id)),
  };
  const reconciled = reconcileCanvasGraph(canonical);
  return {
    ...reconciled,
    nodes: reconciled.nodes.map((node) => (
      JSON.parse(JSON.stringify(sortObjectKeys(node))) as CanvasGraph['nodes'][number]
    )),
    edges: reconciled.edges.map((edge) => (
      JSON.parse(JSON.stringify(sortObjectKeys(edge))) as CanvasGraph['edges'][number]
    )),
  };
}

export function canvasGraphsEquivalentForServer(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(normalizeCanvasGraphForServerComparison(left))
      === JSON.stringify(normalizeCanvasGraphForServerComparison(right));
  } catch {
    return false;
  }
}

function isTransientSaveError(error: unknown): boolean {
  if (error instanceof CanvasApiError) {
    return error.retryable || error.status === 502 || error.status === 503 || error.status === 504;
  }
  return error instanceof TypeError;
}

function delay(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function adoptedServerSave(canvas: CanvasResult['canvas']): SaveGraphResult {
  return {
    canvas: {
      graphRevision: canvas.graphRevision,
      graph: canvas.graph,
      nodeStates: canvas.nodeStates,
      updatedAt: canvas.updatedAt,
    },
  };
}

export async function saveCanvasGraphWithRetry(
  canvasId: string,
  body: SaveCanvasGraphRequest,
  options: SaveCanvasGraphRetryOptions = {},
): Promise<SaveGraphResult> {
  const api = options.api ?? canvasApi;
  const delays = options.delaysMs ?? SAVE_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? delay;
  let retries = 0;

  while (true) {
    try {
      return await api.saveGraph(canvasId, body);
    } catch (error) {
      const conflictAfterRetry = error instanceof CanvasApiError
        && error.status === 409
        && retries > 0;
      if (conflictAfterRetry) {
        const { canvas } = await api.get(canvasId);
        if (canvasGraphsEquivalentForServer(body.graph, canvas.graph)) {
          return adoptedServerSave(canvas);
        }
        throw error;
      }
      if (!isTransientSaveError(error) || retries >= delays.length) throw error;
      await sleep(delays[retries] ?? 0);
      retries += 1;
    }
  }
}
