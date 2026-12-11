/**
 * 画布接口客户端。所有写操作都由服务端校验，这里只做类型与错误归一化。
 */

import type {
  CanvasGraph,
  CanvasGraphEdge,
  CanvasGraphNode,
  CanvasMediaKind,
  CanvasNodeKind,
  CanvasNodeRunProjection,
  CanvasTaskPhase,
  CanvasViewport,
} from '@/lib/creative-canvas/types';

export interface CanvasPreviewNodeDto {
  id: string;
  kind: CanvasNodeKind;
  x: number;
  y: number;
  width: number | null;
  assetId: string | null;
  mediaKind: CanvasMediaKind | null;
}

export interface CanvasPreviewEdgeDto {
  source: string;
  target: string;
}

export interface CanvasPreviewDto {
  nodes: CanvasPreviewNodeDto[];
  edges: CanvasPreviewEdgeDto[];
}

export interface CanvasSummaryDto {
  id: string;
  name: string;
  ownerDisplayName?: string;
  graphRevision: number;
  nodeCount: number;
  createdAt: string;
  updatedAt: string;
  preview: CanvasPreviewDto;
}

export interface CanvasTaskDto {
  id: string;
  runId: string | null;
  canvasId: string;
  canvasName?: string;
  nodeId: string;
  mediaKind: 'image' | 'video';
  phase: CanvasTaskPhase;
  submissionState: string;
  slotHeld: boolean;
  outputAssetId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  cancelRequestedAt: string | null;
  variantIndex: number;
  createdAt: string;
  updatedAt: string;
}

/** 节点候选投影（v2）：该节点一次成功任务及其输出。 */
export interface CanvasNodeCandidateDto {
  materialized?: boolean;
  tailMaterialized?: boolean;
  tailAssetId?: string | null;
  nodeId: string;
  taskId: string;
  assetId: string;
  variantIndex: number;
  createdAt: string;
  completedAt?: string;
}

export interface CanvasAssetDto {
  id: string;
  canvasId: string;
  mediaKind: CanvasMediaKind;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  ready: boolean;
  createdAt: string;
}

export interface CanvasDto {
  id: string;
  name: string;
  graphRevision: number;
  graph: CanvasGraph;
  viewport: CanvasViewport;
  createdAt: string;
  updatedAt: string;
  nodeStates: CanvasNodeRunProjection[];
  tasks: CanvasTaskDto[];
  nodeCandidates: CanvasNodeCandidateDto[];
}

export type CanvasRuntimeDto = Pick<CanvasDto, 'nodeStates' | 'tasks' | 'nodeCandidates'>;

export interface PlanInputDto {
  refId: string;
  orderIndex: number;
  role: string;
  sourceNodeId: string;
  kind: 'asset' | 'text' | 'result';
  assetId: string | null;
  upstreamNodeId: string | null;
  textContent: string | null;
}

export interface PlanTaskDto {
  nodeId: string;
  nodeEpoch: number;
  mediaKind: 'image' | 'video';
  capabilityKey: string;
  generationMode: string;
  prompt: string;
  inputs: PlanInputDto[];
}

export interface CanvasPlanDto {
  canvasId: string;
  mode: 'single' | 'branch';
  graphRevision: number;
  fingerprint: string;
  tasks: PlanTaskDto[];
  reused: Array<{ nodeId: string; assetId: string }>;
  scope: string[];
}

export class CanvasApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    retryable = isTransientCanvasStatus(status),
  ) {
    super(message);
    this.name = 'CanvasApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export function isTransientCanvasStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

function httpErrorMessage(status: number): string {
  if (status === 502) return '画布服务暂时不可用（HTTP 502），请稍后重试。';
  if (status === 503) return '画布服务正在恢复（HTTP 503），请稍后重试。';
  if (status === 504) return '画布服务响应超时（HTTP 504），请稍后重试。';
  return `画布服务返回错误（HTTP ${status}），请稍后重试。`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        ...(init?.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        ...(init?.headers ?? {}),
      },
    });
    text = await response.text();
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new CanvasApiError(
      0,
      'network_error',
      '网络连接中断，请检查网络后重试。',
      {},
      true,
    );
  }

  let payload: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      } else {
        throw new Error('not_object');
      }
    } catch {
      throw new CanvasApiError(
        response.status,
        'invalid_response',
        response.ok
          ? `画布服务返回了无法识别的响应（HTTP ${response.status}）。`
          : httpErrorMessage(response.status),
        {
          httpStatus: response.status,
          contentType: response.headers.get('content-type'),
        },
        isTransientCanvasStatus(response.status),
      );
    }
  }

  if (!response.ok) {
    throw new CanvasApiError(
      response.status,
      String(payload.error ?? 'canvas_error'),
      String(payload.message ?? httpErrorMessage(response.status)),
      payload,
    );
  }
  return payload as T;
}

export interface CopySnapshot {
  sourceCanvasId: string;
  snapshotKey: string;
  nodes: CanvasGraphNode[];
  edges: CanvasGraphEdge[];
  resultAssetIds: Record<string, string | null>;
  expectedGraphRevision?: number;
}

export interface CopyResultDto {
  canvasId: string;
  graphRevision: number;
  nodes: CanvasGraphNode[];
  edges: CanvasGraphEdge[];
  nodeIdMap: Record<string, string>;
  idempotentReplay: boolean;
}

export const canvasApi = {
  list: () => request<{ canvases: CanvasSummaryDto[] }>('/api/canvas'),
  create: (name: string) => request<{ canvas: CanvasDto }>('/api/canvas', {
    method: 'POST',
    body: JSON.stringify({ name }),
  }),
  get: (canvasId: string) => request<{ canvas: CanvasDto }>(`/api/canvas/${canvasId}`),
  getRuntime: (canvasId: string) => request<{ canvas: CanvasRuntimeDto }>(`/api/canvas/${canvasId}?view=runtime`),
  delete: (canvasId: string) => request<{ success: true }>(`/api/canvas/${encodeURIComponent(canvasId)}`, {
    method: 'DELETE',
  }),
  saveGraph: (
    canvasId: string,
    body: { expectedGraphRevision: number; graph: CanvasGraph; viewport?: CanvasViewport },
  ) => request<{ canvas: { graphRevision: number; graph: CanvasGraph; nodeStates: CanvasNodeRunProjection[]; updatedAt: string } }>(
    `/api/canvas/${canvasId}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  ),
  saveViewport: (canvasId: string, viewport: CanvasViewport) => request<void>(
    `/api/canvas/${canvasId}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ viewport }) },
  ),
  rename: (canvasId: string, name: string) => request<{ canvas: CanvasDto }>(`/api/canvas/${canvasId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  }),
  uploadAsset: async (canvasId: string, file: File) => {
    if (typeof document !== 'undefined' && document.documentElement.dataset.deploymentMode === 'server') {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const sourceFingerprint = `${file.size}:${file.lastModified}:${sha256}`;
      const upload = await request<{ uploadId: string; partSize: number; missingParts: number[] }>('/api/team/uploads', {
        method: 'POST',
        body: JSON.stringify({
          targetKind: 'canvas_asset', targetScope: { resourceType: 'canvas', resourceId: canvasId },
          usage: 'canvas_asset', relativeName: file.name, mimeType: file.type || 'application/octet-stream',
          expectedSize: file.size, expectedSha256: sha256, sourceFingerprint, idempotencyKey: crypto.randomUUID(),
        }),
      });
      for (const part of upload.missingParts) {
        const start = (part - 1) * upload.partSize;
        await request(`/api/team/uploads/${upload.uploadId}/parts/${part}`, {
          method: 'PUT', headers: { 'content-type': 'application/octet-stream' },
          body: file.slice(start, Math.min(start + upload.partSize, file.size)),
        });
      }
      const completed = await request<{ state: string; resultResourceType: string; resultResourceId: string }>(`/api/team/uploads/${upload.uploadId}/complete`, {
        method: 'POST', body: JSON.stringify({ expectedSha256: sha256, sourceFingerprint }),
      });
      if (completed.state !== 'ready' || completed.resultResourceType !== 'canvas_asset' || !completed.resultResourceId) {
        throw new CanvasApiError(409, 'upload_not_ready', '素材尚未完成归库，请重试。');
      }
      const { assets } = await request<{ assets: CanvasAssetDto[] }>(`/api/canvas/${canvasId}/assets`);
      const asset = assets.find(item => item.id === completed.resultResourceId && item.canvasId === canvasId);
      if (!asset) throw new CanvasApiError(409, 'asset_not_ready', '素材已上传，但读取归库结果失败，请刷新画布。');
      return { asset };
    }
    const form = new FormData();
    form.append('file', file);
    return request<{ asset: CanvasAssetDto }>(`/api/canvas/${canvasId}/assets`, {
      method: 'POST',
      body: form,
    });
  },
  copy: (canvasId: string, snapshot: CopySnapshot) => request<{ copy: CopyResultDto }>(
    `/api/canvas/${canvasId}/copies`,
    { method: 'POST', body: JSON.stringify(snapshot) },
  ),
  plan: (canvasId: string, body: Record<string, unknown>) => request<{ plan: CanvasPlanDto }>(
    `/api/canvas/${canvasId}/plan`,
    { method: 'POST', body: JSON.stringify(body) },
  ),
  run: (canvasId: string, body: Record<string, unknown>) => request<{
    run: { id: string; mode: string; status: string; createdAt: string };
    plan: CanvasPlanDto;
    idempotentReplay: boolean;
    tasks: Array<{ id: string; nodeId: string; mediaKind: string; phase: string }>;
  }>(`/api/canvas/${canvasId}/runs`, { method: 'POST', body: JSON.stringify(body) }),
  tasks: (query: { canvasId?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.canvasId) params.set('canvasId', query.canvasId);
    if (query.limit) params.set('limit', String(query.limit));
    const suffix = params.toString();
    return request<{ tasks: CanvasTaskDto[] }>(`/api/canvas/tasks${suffix ? `?${suffix}` : ''}`);
  },
  /** 任务操作统一入口：停止／继续／核查／补下载。 */
  taskAction: (
    taskId: string,
    action: 'cancel' | 'resume' | 'reconcile' | 'download-retry',
    body?: unknown,
  ) => request<Record<string, unknown>>(`/api/canvas/tasks/${taskId}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }),
  models: () => request<{ models: unknown[]; executor: string }>('/api/canvas/models'),
};

export function canvasAssetUrl(assetId: string): string {
  return `/api/canvas/assets/${assetId}`;
}

export function canvasAssetThumbnailUrl(assetId: string): string {
  return `${canvasAssetUrl(assetId)}?thumbnail=1`;
}
