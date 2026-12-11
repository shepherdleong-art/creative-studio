import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import type { CanvasGraph, CanvasNodeRunProjection } from '../lib/creative-canvas/types.ts';

/**
 * T1 的接口层测试：直接调用 Next 路由处理函数，覆盖真实 HTTP 语义
 * （功能开关、修订冲突、复制、导入、Range、跨画布与越界拒绝）。
 *
 * 数据根必须在导入应用模块之前固定，所以先设置环境变量再动态 import；
 * `@/` 别名用 Node 的同步模块钩子映射到仓库根。
 */

const repoRoot = path.resolve(import.meta.dirname, '..');
const EXISTING_EXTENSIONS = ['.ts', '.tsx', '/index.ts', '/index.tsx'];

// @types/node 20 还没有 module.registerHooks 的声明；这里给出测试需要的最小签名。
interface ResolvedModule {
  url: string;
  format?: string | null;
  shortCircuit?: boolean;
}
type NextResolve = (specifier: string, context?: unknown) => ResolvedModule;
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: { resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule }) => void;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base
        : EXISTING_EXTENSIONS.map((extension) => `${base}${extension}`).find((file) => fs.existsSync(file));
      if (candidate) return nextResolve(pathToFileURL(candidate).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        (error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND'
        && specifier.startsWith('.')
        && !/\.[a-z0-9]+$/i.test(specifier)
      ) {
        for (const extension of ['.ts', '.tsx']) {
          try {
            return nextResolve(`${specifier}${extension}`, context);
          } catch (candidateError) {
            if ((candidateError as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') throw candidateError;
          }
        }
      }
      // Node 的 ESM 解析不走 next 的 exports 子路径；测试里补上显式 .js
      if (
        (error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND'
        && !specifier.startsWith('.')
        && !specifier.startsWith('/')
      ) {
        return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-api-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_CANVAS_TEST_ROOT = '1';
delete process.env.CREATIVE_STUDIO_CANVAS_ENABLE;

const databaseFile = path.join(root, 'data', 'workbench.db');

const canvasRoute = await import('../app/api/canvas/route.ts');
const canvasItemRoute = await import('../app/api/canvas/[id]/route.ts');
const canvasCopiesRoute = await import('../app/api/canvas/[id]/copies/route.ts');
const canvasAssetsRoute = await import('../app/api/canvas/[id]/assets/route.ts');
const canvasAssetItemRoute = await import('../app/api/canvas/assets/[assetId]/route.ts');
const canvasModelsRoute = await import('../app/api/canvas/models/route.ts');

function params<T extends Record<string, string>>(value: T): { params: Promise<T> } {
  return { params: Promise.resolve(value) };
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

// --- 功能关闭：API 拒绝，且完全不触碰画布表 ------------------------------------

{
  const listResponse = await canvasRoute.GET();
  assert.equal(listResponse.status, 503);
  const listBody = await body(listResponse);
  assert.equal(listBody.error, 'canvas_disabled');

  const createResponse = await canvasRoute.POST(new Request('http://127.0.0.1/api/canvas', {
    method: 'POST',
    body: JSON.stringify({ name: '不该被创建' }),
  }));
  assert.equal(createResponse.status, 503);

  // 开关关闭时不执行画布迁移：数据库文件与画布表都不存在
  assert.equal(fs.existsSync(databaseFile), false);
}

// --- 打开开关后走 readiness（含迁移） -----------------------------------------

process.env.CREATIVE_STUDIO_CANVAS_ENABLE = '1';

let canvasId = '';
let graphRevision = 0;
let imageNodeId = '';

{
  const createResponse = await canvasRoute.POST(new Request('http://127.0.0.1/api/canvas', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '沙发场景探索' }),
  }));
  assert.equal(createResponse.status, 201);
  const created = (await body(createResponse)).canvas as Record<string, unknown>;
  canvasId = String(created.id);
  assert.equal(created.graphRevision, 0);
  assert.deepEqual(created.nodeStates, []);

  const listResponse = await canvasRoute.GET();
  assert.equal(listResponse.status, 200);
  const canvases = (await body(listResponse)).canvases as Array<Record<string, unknown>>;
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].name, '沙发场景探索');

  const emptyNameResponse = await canvasRoute.POST(new Request('http://127.0.0.1/api/canvas', {
    method: 'POST',
    body: JSON.stringify({ name: '   ' }),
  }));
  assert.equal(emptyNameResponse.status, 400);
}

// --- 保存编辑定义：修订号、连接对账、运行字段拒写 ------------------------------

function graphPayload(extraNodeData: Record<string, unknown> = {}): CanvasGraph {
  return {
    schemaVersion: 1,
    nodes: [
      { id: 'm1', kind: 'material' as const, position: { x: 0, y: 0 }, data: { title: '沙发底图', assetId: null, mediaKind: 'image' as const } },
      {
        id: 'g1',
        kind: 'image-generation' as const,
        position: { x: 260, y: 0 },
        data: {
          title: '场景图',
          modelKey: null,
          generationMode: 'image-to-image' as const,
          prompt: '把 @参考1 放到客厅',
          parameters: {},
          references: [],
          referenceLabelCounter: 0,
          ...extraNodeData,
        },
      },
    ],
    edges: [{ id: 'e1', source: 'm1', target: 'g1' }],
  } as CanvasGraph;
}

function reconcilableGraph(): CanvasGraph {
  const graph = graphPayload();
  return {
    ...graph,
    nodes: graph.nodes.map((node) => (
      node.id === 'g1'
        ? {
            ...node,
            data: {
              ...node.data,
              references: [{
                refId: 'ref-m1',
                label: 1,
                role: 'subject' as const,
                note: '',
                sourceNodeId: 'm1',
                sourceKind: 'asset' as const,
              }],
              referenceLabelCounter: 1,
            },
          }
        : node
    )),
  } as CanvasGraph;
}

{
  const save = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({ expectedGraphRevision: 0, graph: graphPayload(), viewport: { x: 10, y: 20, zoom: 0.8 } }),
  }), params({ id: canvasId }));
  assert.equal(save.status, 200);
  const saved = (await body(save)).canvas as Record<string, unknown>;
  graphRevision = Number(saved.graphRevision);
  assert.equal(graphRevision, 1);
  const savedGraph = saved.graph as { nodes: Array<Record<string, unknown>> };
  const generationNode = savedGraph.nodes.find((node) => node.id === 'g1') as {
    data: { references: Array<Record<string, unknown>>; referenceLabelCounter: number };
  };
  imageNodeId = String(generationNode && 'id' in generationNode ? (generationNode as unknown as { id: string }).id : 'g1');
  // 连接自动补出参考槽位
  assert.equal(generationNode.data.references.length, 1);
  assert.equal(generationNode.data.references[0].label, 1);
  assert.equal(generationNode.data.references[0].sourceNodeId, 'm1');
  const nodeStates = saved.nodeStates as Array<Record<string, unknown>>;
  assert.deepEqual(nodeStates.map((state) => state.nodeId).sort(), ['g1', 'm1']);
  assert.equal(nodeStates.every((state) => state.nodeEpoch === 1 && state.deleted === false), true);

  // 读取回图与视口
  const read = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  assert.equal(read.status, 200);
  const readCanvas = (await body(read)).canvas as Record<string, unknown>;
  assert.equal(readCanvas.graphRevision, 1);
  assert.deepEqual(readCanvas.viewport, { x: 10, y: 20, zoom: 0.8 });

  const runtimeView = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x?view=runtime'), params({ id: canvasId }));
  assert.deepEqual((await body(runtimeView)).canvas, {
    nodeStates: readCanvas.nodeStates, tasks: readCanvas.tasks, nodeCandidates: readCanvas.nodeCandidates,
  });
  const viewport = { x: 40, y: 60, zoom: 0.5 };
  const moved = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ viewport }),
  }), params({ id: canvasId }));
  assert.equal(moved.status, 204);
  assert.equal(await moved.text(), '');
  const restored = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  const restoredCanvas = (await body(restored)).canvas as Record<string, unknown>;
  assert.deepEqual(restoredCanvas.viewport, viewport);
  assert.equal(restoredCanvas.graphRevision, readCanvas.graphRevision);
  assert.deepEqual(restoredCanvas.graph, readCanvas.graph);
}

{
  // 修订号过期 → 409，且带回当前修订号让前端保留草稿并重试
  const conflict = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({ expectedGraphRevision: 0, graph: graphPayload() }),
  }), params({ id: canvasId }));
  assert.equal(conflict.status, 409);
  const conflictBody = await body(conflict);
  assert.equal(conflictBody.error, 'conflict');
  assert.equal(conflictBody.currentGraphRevision, 1);

  // 画布内容没有被这次失败保存改动
  const read = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  assert.equal(((await body(read)).canvas as Record<string, unknown>).graphRevision, 1);

  // 缺少期望修订号 → 400
  const missingRevision = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({ graph: graphPayload() }),
  }), params({ id: canvasId }));
  assert.equal(missingRevision.status, 400);
}

{
  // 客户端不能写运行投影字段
  const runtimeField = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({
      expectedGraphRevision: graphRevision,
      graph: graphPayload({ currentAssetId: 'forged-asset' }),
    }),
  }), params({ id: canvasId }));
  assert.equal(runtimeField.status, 400);
  assert.equal((await body(runtimeField)).error, 'runtime_field_not_writable');

  const activeTask = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({
      expectedGraphRevision: graphRevision,
      graph: graphPayload({ activeTaskId: 'forged-task' }),
    }),
  }), params({ id: canvasId }));
  assert.equal(activeTask.status, 400);
  assert.equal((await body(activeTask)).error, 'runtime_field_not_writable');

  // 循环连接被拒绝
  const cyclic = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({
      expectedGraphRevision: graphRevision,
      graph: {
        schemaVersion: 1,
        nodes: [
          { id: 'm1', kind: 'material', position: { x: 0, y: 0 }, data: { title: '沙发底图', assetId: null, mediaKind: 'image' } },
          { id: 'g1', kind: 'image-generation', position: { x: 260, y: 0 }, data: { title: '场景图', modelKey: null, generationMode: 'image-to-image', prompt: '', parameters: {}, references: [], referenceLabelCounter: 0 } },
        ],
        edges: [
          { id: 'e1', source: 'm1', target: 'g1' },
          { id: 'e2', source: 'g1', target: 'g1' },
        ],
      },
    }),
  }), params({ id: canvasId }));
  assert.equal(cyclic.status, 400);
  assert.equal((await body(cyclic)).error, 'self_loop');

  // 改名不改变修订号
  const renamed = await canvasItemRoute.PATCH(new Request('http://127.0.0.1/api/canvas/x', {
    method: 'PATCH',
    body: JSON.stringify({ name: '沙发场景探索 2' }),
  }), params({ id: canvasId }));
  assert.equal(renamed.status, 200);
  const renamedCanvas = (await body(renamed)).canvas as Record<string, unknown>;
  assert.equal(renamedCanvas.name, '沙发场景探索 2');
  assert.equal(renamedCanvas.graphRevision, graphRevision);
}

// --- 素材导入与 Range 读取 ----------------------------------------------------

let assetId = '';
const assetBytes = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#123456' } }).png().toBuffer();

{
  const form = new FormData();
  form.append('file', new File([new Uint8Array(assetBytes)], '沙发.png', { type: 'image/png' }));
  const upload = await canvasAssetsRoute.POST(new Request('http://127.0.0.1/api/canvas/x/assets', {
    method: 'POST',
    body: form,
  }), params({ id: canvasId }));
  assert.equal(upload.status, 201);
  const asset = (await body(upload)).asset as Record<string, unknown>;
  assetId = String(asset.id);
  assert.equal(asset.mediaKind, 'image');
  assert.equal(asset.width, 640);

  const missingFile = await canvasAssetsRoute.POST(new Request('http://127.0.0.1/api/canvas/x/assets', {
    method: 'POST',
    body: new FormData(),
  }), params({ id: canvasId }));
  assert.equal(missingFile.status, 400);

  const unknownCanvas = await canvasAssetsRoute.POST(new Request('http://127.0.0.1/api/canvas/x/assets', {
    method: 'POST',
    body: new FormData(),
  }), params({ id: 'ghost-canvas' }));
  assert.equal(unknownCanvas.status, 404);

  const full = await canvasAssetItemRoute.GET(
    new Request(`http://127.0.0.1/api/canvas/assets/${assetId}`),
    params({ assetId }),
  );
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), assetBytes);

  const thumbnailUrl = `http://127.0.0.1/api/canvas/assets/${assetId}?thumbnail=1`;
  const getThumbnail = () => canvasAssetItemRoute.GET(new Request(thumbnailUrl), params({ assetId }));
  const [first, concurrent] = await Promise.all([getThumbnail(), getThumbnail()]);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Content-Type'), 'image/webp');
  assert.notEqual(first.headers.get('etag'), full.headers.get('etag'));
  const thumbnail = Buffer.from(await first.arrayBuffer());
  assert.deepEqual(Buffer.from(await concurrent.arrayBuffer()), thumbnail);
  const metadata = await sharp(thumbnail).metadata();
  assert.deepEqual([metadata.width, metadata.height], [160, 120]);
  const cached = await canvasAssetItemRoute.GET(new Request(thumbnailUrl, {
    headers: { 'If-None-Match': first.headers.get('etag')! },
  }), params({ assetId }));
  assert.equal(cached.status, 304);

  const download = await canvasAssetItemRoute.GET(
    new Request(`http://127.0.0.1/api/canvas/assets/${assetId}?download=1`), params({ assetId }),
  );
  assert.equal(download.status, 200);
  assert.match(decodeURIComponent(download.headers.get('content-disposition') ?? ''), /filename\*=UTF-8''沙发_/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), assetBytes);

  const ranged = await canvasAssetItemRoute.GET(
    new Request(`http://127.0.0.1/api/canvas/assets/${assetId}`, { headers: { range: 'bytes=0-7' } }),
    params({ assetId }),
  );
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-7/${assetBytes.byteLength}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), assetBytes.subarray(0, 8));

  const unsatisfiable = await canvasAssetItemRoute.GET(
    new Request(`http://127.0.0.1/api/canvas/assets/${assetId}`, { headers: { range: 'bytes=99999-' } }),
    params({ assetId }),
  );
  assert.equal(unsatisfiable.status, 416);

  const missing = await canvasAssetItemRoute.GET(
    new Request('http://127.0.0.1/api/canvas/assets/ghost'),
    params({ assetId: 'ghost' }),
  );
  assert.equal(missing.status, 404);
}

{
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  const video = path.join(root, '竖屏.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=240x320:r=1:d=1', '-c:v', 'libx264', '-y', video], { timeoutMs: 15_000 });
  const form = new FormData();
  form.append('file', new File([new Uint8Array(fs.readFileSync(video))], '竖屏.mp4', { type: 'video/mp4' }));
  const upload = await canvasAssetsRoute.POST(new Request('http://127.0.0.1/api/canvas/x/assets', {
    method: 'POST', body: form,
  }), params({ id: canvasId }));
  assert.equal(upload.status, 201);
  const { asset } = await upload.json();
  const poster = await canvasAssetItemRoute.GET(new Request(`http://127.0.0.1/api/canvas/assets/${asset.id}?thumbnail=1`),
    params({ assetId: asset.id }));
  assert.equal(poster.status, 200);
  const metadata = await sharp(Buffer.from(await poster.arrayBuffer())).metadata();
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 120, 160]);
}

// --- 完整复制 -----------------------------------------------------------------

{
  // 让 g1 有一个“当前结果”，模拟任务已经发布过产物
  const { getDb } = await import('../lib/db.ts');
  const { setCanvasNodeActiveTask, publishCanvasNodeResult, listCanvasNodeStates } = await import('../lib/creative-canvas/repository.ts');
  const db = getDb();
  // v2 发布门禁：任务行必须真实存在（succeeded + 输出资产匹配）
  db.prepare(`
    INSERT INTO creative_canvas_tasks
      (id, runId, canvasId, nodeId, nodeEpoch, mediaKind, phase, providerSnapshot, parameterSnapshot,
       submissionState, slotHeld, fence, pollCount, outputAssetId, variantIndex, createdAt, updatedAt)
    VALUES ('task-1', NULL, ?, 'g1', 1, 'image', 'succeeded', '{}', '{}', 'terminal', 0, 0, 0, ?, 0, ?, ?)
  `).run(canvasId, assetId, new Date().toISOString(), new Date().toISOString());
  setCanvasNodeActiveTask(db, { canvasId, nodeId: imageNodeId, taskId: 'task-1' });
  const published = publishCanvasNodeResult({
    db,
    canvasId,
    nodeId: imageNodeId,
    taskId: 'task-1',
    nodeEpoch: 1,
    assetId,
  });
  assert.deepEqual(published, { published: true });

  const snapshot = {
    sourceCanvasId: canvasId,
    snapshotKey: 'paste-1',
    expectedGraphRevision: graphRevision,
    nodes: [
      {
        id: 'g1',
        kind: 'image-generation',
        position: { x: 260, y: 0 },
        data: {
          title: '场景图',
          modelKey: null,
          generationMode: 'image-to-image',
          prompt: '把 @参考1 放到客厅',
          parameters: {},
          references: [
            { refId: 'ref-m1', label: 1, role: 'subject', note: '', sourceNodeId: 'm1', sourceKind: 'asset' },
          ],
          referenceLabelCounter: 1,
        },
      },
    ],
    edges: [],
    resultAssetIds: { g1: assetId },
  };

  const copied = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify(snapshot),
  }), params({ id: canvasId }));
  assert.equal(copied.status, 200);
  const copy = (await body(copied)).copy as Record<string, unknown>;
  const copyNodeId = String((copy.nodes as Array<Record<string, unknown>>)[0].id);
  assert.notEqual(copyNodeId, 'g1');
  assert.deepEqual(copy.nodeIdMap, { g1: copyNodeId });
  assert.equal(copy.idempotentReplay, false);
  graphRevision = Number(copy.graphRevision);
  assert.equal(graphRevision, 2);

  // 副本保留复制时的画面与设置，但不复制任务
  const states = listCanvasNodeStates(db, canvasId);
  const copyState = states.find((state) => state.nodeId === copyNodeId);
  assert.equal(copyState?.currentAssetId, assetId);
  assert.equal(copyState?.activeTaskId, null);
  const originalState = states.find((state) => state.nodeId === imageNodeId);
  assert.equal(originalState?.currentAssetId, assetId);
  assert.equal(originalState?.activeTaskId, null);

  const copiedNode = (copy.nodes as Array<Record<string, unknown>>)[0] as {
    data: { prompt: string; references: Array<Record<string, unknown>>; referenceLabelCounter: number };
    position: { x: number; y: number };
  };
  assert.equal(copiedNode.data.prompt, '把 @参考1 放到客厅');
  // 外部输入继续引用原来源，编号稳定
  assert.equal(copiedNode.data.references[0].sourceNodeId, 'm1');
  assert.equal(copiedNode.data.references[0].label, 1);
  assert.equal(copiedNode.position.x, 260 + 48);
  assert.equal('currentAssetId' in copiedNode.data, false);

  const readBack = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  const readCanvas = (await body(readBack)).canvas as { graph: { nodes: Array<{ id: string; data: unknown }>; edges: Array<{ source: string; target: string }> } };
  assert.equal(readCanvas.graph.nodes.length, 3);
  assert.deepEqual(readCanvas.graph.nodes.find((node) => node.id === copyNodeId)?.data, copiedNode.data,
    '复制响应与实际保存的参考及提示词必须一致');
  assert.ok(readCanvas.graph.edges.some((edge) => edge.source === 'm1' && edge.target === copyNodeId),
    '副本通过真实连线继续使用复制时的外部输入');

  // 同一 snapshotKey 重试：幂等，不再新增节点、不再推进修订号
  const replay = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify(snapshot),
  }), params({ id: canvasId }));
  assert.equal(replay.status, 200);
  const replayed = (await body(replay)).copy as Record<string, unknown>;
  assert.equal(replayed.idempotentReplay, true);
  assert.deepEqual(replayed.nodeIdMap, { g1: copyNodeId });
  assert.equal(replayed.graphRevision, 2);

  const afterReplay = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  assert.equal(((await body(afterReplay)).canvas as { graph: { nodes: unknown[] } }).graph.nodes.length, 3);

  // 跨画布复制明确拒绝
  const crossCanvas = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify({ ...snapshot, sourceCanvasId: 'other-canvas', snapshotKey: 'paste-2' }),
  }), params({ id: canvasId }));
  assert.equal(crossCanvas.status, 403);
  assert.equal((await body(crossCanvas)).error, 'forbidden');

  // 快照引用不属于本画布的素材 → 400，不产生副本
  const foreignAsset = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify({
      ...snapshot,
      snapshotKey: 'paste-3',
      resultAssetIds: { g1: 'foreign-asset' },
    }),
  }), params({ id: canvasId }));
  assert.equal(foreignAsset.status, 400);

  // 快照引用画布外的节点来源 → 400
  const ghostSource = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify({
      ...snapshot,
      snapshotKey: 'paste-4',
      nodes: [{
        ...(snapshot.nodes[0] as Record<string, unknown>),
        data: {
          ...(snapshot.nodes[0] as { data: Record<string, unknown> }).data,
          references: [{ refId: 'ref-ghost', label: 1, role: 'subject', note: '', sourceNodeId: 'ghost', sourceKind: 'asset' }],
        },
      }],
    }),
  }), params({ id: canvasId }));
  assert.equal(ghostSource.status, 400);

  // 快照内部连线必须两端都在范围内
  const externalEdge = await canvasCopiesRoute.POST(new Request('http://127.0.0.1/api/canvas/x/copies', {
    method: 'POST',
    body: JSON.stringify({
      ...snapshot,
      snapshotKey: 'paste-5',
      edges: [{ id: 'e1', source: 'm1', target: 'g1' }],
    }),
  }), params({ id: canvasId }));
  assert.equal(externalEdge.status, 400);
}

// --- 删除节点：图与运行状态分离 -----------------------------------------------

{
  const { getDb } = await import('../lib/db.ts');
  const { saveCanvasGraph, listCanvasNodeStates } = await import('../lib/creative-canvas/repository.ts');
  const db = getDb();
  const current = await canvasItemRoute.GET(new Request('http://127.0.0.1/api/canvas/x'), params({ id: canvasId }));
  const canvas = (await body(current)).canvas as { graphRevision: number; graph: { schemaVersion: number; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } };
  const withoutMaterial = {
    ...canvas.graph,
    nodes: canvas.graph.nodes.filter((node) => node.id !== 'm1'),
    edges: canvas.graph.edges.filter((edge) => edge.source !== 'm1' && edge.target !== 'm1'),
  };
  const saved = saveCanvasGraph({
    db,
    canvasId,
    expectedGraphRevision: canvas.graphRevision,
    graph: withoutMaterial,
  });
  assert.equal(saved.graphRevision, canvas.graphRevision + 1);
  const tombstoned = listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === 'm1');
  // 删除保留身份记录（tombstone），并递增 epoch 让旧任务失去发布权
  assert.equal(tombstoned?.deleted, true);
  assert.equal(tombstoned?.nodeEpoch, 2);
  // 生成节点上指向被删素材的参考槽位随对账移除
  const generationNode = saved.graph.nodes.find((node) => node.id === imageNodeId) as { data: { references: unknown[] } };
  assert.equal(generationNode.data.references.length, 0);

  // 撤销删除：恢复编辑定义，但不恢复旧运行状态，也不重置 epoch
  const restored = saveCanvasGraph({
    db,
    canvasId,
    expectedGraphRevision: saved.graphRevision,
    graph: canvas.graph,
  });
  const restoredState = listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === 'm1');
  assert.equal(restoredState?.deleted, false);
  assert.equal(restoredState?.nodeEpoch, 2);
  assert.equal(restoredState?.activeTaskId, null);
  assert.equal(restored.graph.nodes.some((node) => node.id === 'm1'), true);

  // 删除生成节点再撤销：已有画面保留，但删除前启动的旧任务永久失去发布权
  const withoutGeneration = {
    ...restored.graph,
    nodes: restored.graph.nodes.filter((node) => node.id !== imageNodeId),
    edges: restored.graph.edges.filter((edge) => edge.source !== imageNodeId && edge.target !== imageNodeId),
  };
  const deletedGeneration = saveCanvasGraph({
    db,
    canvasId,
    expectedGraphRevision: restored.graphRevision,
    graph: withoutGeneration,
  });
  const generationDeleted = listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === imageNodeId);
  assert.equal(generationDeleted?.deleted, true);
  assert.equal(generationDeleted?.nodeEpoch, 2);
  assert.equal(generationDeleted?.currentAssetId, assetId);

  const restoredGeneration = saveCanvasGraph({
    db,
    canvasId,
    expectedGraphRevision: deletedGeneration.graphRevision,
    graph: restored.graph,
  });
  const generationRestored = listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === imageNodeId);
  assert.equal(generationRestored?.deleted, false);
  assert.equal(generationRestored?.nodeEpoch, 2);
  assert.equal(generationRestored?.currentAssetId, assetId);

  const { publishCanvasNodeResult } = await import('../lib/creative-canvas/repository.ts');
  const stalePublish = publishCanvasNodeResult({
    db,
    canvasId,
    nodeId: imageNodeId,
    taskId: 'task-1',
    nodeEpoch: 1,
    assetId,
  });
  assert.deepEqual(stalePublish, { published: false, reason: 'epoch_mismatch' });
  graphRevision = restoredGeneration.graphRevision;
}

// --- 模型能力接口 -------------------------------------------------------------

{
  const models = await canvasModelsRoute.GET();
  assert.equal(models.status, 200);
  const payload = await body(models);
  assert.deepEqual(payload.models, []);
  assert.equal(payload.executor, 'disabled');
}

// --- 客户端响应解析与保存重试 ------------------------------------------------

{
  const { CanvasApiError, canvasApi } = await import('../components/creative-canvas/api.ts');
  const {
    canvasGraphsEquivalentForServer,
    saveCanvasGraphWithRetry,
  } = await import('../components/creative-canvas/editor/save-retry.ts');
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response('<html><body>Bad gateway</body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    })) as typeof fetch;
    const nonJson = await canvasApi.get('parse-502').catch((error: unknown) => error);
    assert.ok(nonJson instanceof CanvasApiError);
    assert.equal(nonJson.status, 502);
    assert.equal(nonJson.code, 'invalid_response');
    assert.equal(nonJson.retryable, true);
    assert.match(nonJson.message, /502/);
    assert.doesNotMatch(nonJson.message, /JSON|Unexpected token/i);

    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: 'conflict',
      message: '画布已在别处被修改。',
      currentGraphRevision: 7,
    }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    const jsonError = await canvasApi.get('parse-409').catch((error: unknown) => error);
    assert.ok(jsonError instanceof CanvasApiError);
    assert.equal(jsonError.status, 409);
    assert.equal(jsonError.code, 'conflict');
    assert.equal(jsonError.retryable, false);
    assert.equal(jsonError.details.currentGraphRevision, 7);
    assert.equal(jsonError.message, '画布已在别处被修改。');

    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const networkError = await canvasApi.get('network').catch((error: unknown) => error);
    assert.ok(networkError instanceof CanvasApiError);
    assert.equal(networkError.status, 0);
    assert.equal(networkError.code, 'network_error');
    assert.equal(networkError.retryable, true);
    assert.match(networkError.message, /网络/);

    globalThis.fetch = (async () => new Response('not-json', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })) as typeof fetch;
    const invalidSuccess = await canvasApi.get('invalid-success').catch((error: unknown) => error);
    assert.ok(invalidSuccess instanceof CanvasApiError);
    assert.equal(invalidSuccess.status, 200);
    assert.equal(invalidSuccess.code, 'invalid_response');
    assert.equal(invalidSuccess.retryable, false);
    assert.doesNotMatch(invalidSuccess.message, /Unexpected token/i);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const attemptedGraph = graphPayload();
  const serverGraph = reconcilableGraph();
  assert.equal(canvasGraphsEquivalentForServer(attemptedGraph, serverGraph), true,
    '服务端自动补参考槽位后应与本次提交图等价');
  assert.equal(canvasGraphsEquivalentForServer({
    ...serverGraph,
    nodes: [...serverGraph.nodes].reverse(),
    edges: [...serverGraph.edges].reverse(),
  }, serverGraph), true, '规范化比较不应把节点／连线纯顺序差异误判为冲突');
  const transient = () => new CanvasApiError(
    502,
    'invalid_response',
    '画布服务暂时不可用（HTTP 502），请稍后重试。',
    {},
    true,
  );
  const saveResult = (revision: number, graph: CanvasGraph): {
    canvas: {
      graphRevision: number;
      graph: CanvasGraph;
      nodeStates: CanvasNodeRunProjection[];
      updatedAt: string;
    };
  } => ({
    canvas: {
      graphRevision: revision,
      graph,
      nodeStates: [],
      updatedAt: '2026-12-11T00:00:00.000Z',
    },
  });

  {
    let saves = 0;
    let reads = 0;
    const result = await saveCanvasGraphWithRetry('retry-success', {
      expectedGraphRevision: 3,
      graph: attemptedGraph,
    }, {
      delaysMs: [0],
      api: {
        saveGraph: async () => {
          saves += 1;
          if (saves === 1) throw transient();
          return saveResult(4, serverGraph);
        },
        get: async () => {
          reads += 1;
          throw new Error('重试成功时不应读取画布');
        },
      },
    });
    assert.equal(result.canvas.graphRevision, 4);
    assert.equal(saves, 2);
    assert.equal(reads, 0);
  }

  {
    let saves = 0;
    let reads = 0;
    const result = await saveCanvasGraphWithRetry('retry-conflict-equal', {
      expectedGraphRevision: 3,
      graph: attemptedGraph,
    }, {
      delaysMs: [0],
      api: {
        saveGraph: async () => {
          saves += 1;
          if (saves === 1) throw transient();
          throw new CanvasApiError(409, 'conflict', '画布已在别处被修改。', { currentGraphRevision: 4 });
        },
        get: async () => {
          reads += 1;
          return {
            canvas: {
              id: 'retry-conflict-equal',
              name: '冲突核对',
              graphRevision: 4,
              graph: serverGraph,
              viewport: { x: 0, y: 0, zoom: 1 },
              createdAt: '2026-12-11T00:00:00.000Z',
              updatedAt: '2026-12-11T00:00:00.000Z',
              nodeStates: [],
              tasks: [],
              nodeCandidates: [],
            },
          };
        },
      },
    });
    assert.equal(result.canvas.graphRevision, 4);
    assert.equal(saves, 2);
    assert.equal(reads, 1);
  }

  {
    let saves = 0;
    let reads = 0;
    const differentServerGraph: CanvasGraph = {
      ...serverGraph,
      nodes: serverGraph.nodes.map((node) => (
        node.id === 'g1'
          ? { ...node, data: { ...node.data, title: '另一窗口的修改' } }
          : node
      )) as CanvasGraph['nodes'],
    };
    const conflict = await saveCanvasGraphWithRetry('retry-conflict-different', {
      expectedGraphRevision: 3,
      graph: attemptedGraph,
    }, {
      delaysMs: [0],
      api: {
        saveGraph: async () => {
          saves += 1;
          if (saves === 1) throw transient();
          throw new CanvasApiError(409, 'conflict', '画布已在别处被修改。', { currentGraphRevision: 4 });
        },
        get: async () => {
          reads += 1;
          return {
            canvas: {
              id: 'retry-conflict-different',
              name: '真实冲突',
              graphRevision: 4,
              graph: differentServerGraph,
              viewport: { x: 0, y: 0, zoom: 1 },
              createdAt: '2026-12-11T00:00:00.000Z',
              updatedAt: '2026-12-11T00:00:00.000Z',
              nodeStates: [],
              tasks: [],
              nodeCandidates: [],
            },
          };
        },
      },
    }).catch((error: unknown) => error);
    assert.ok(conflict instanceof CanvasApiError);
    assert.equal(conflict.status, 409);
    assert.equal(saves, 2);
    assert.equal(reads, 1);
  }

  {
    let saves = 0;
    let reads = 0;
    const conflict = await saveCanvasGraphWithRetry('initial-conflict', {
      expectedGraphRevision: 3,
      graph: attemptedGraph,
    }, {
      delaysMs: [0],
      api: {
        saveGraph: async () => {
          saves += 1;
          throw new CanvasApiError(409, 'conflict', '画布已在别处被修改。', { currentGraphRevision: 4 });
        },
        get: async () => {
          reads += 1;
          throw new Error('首次保存就冲突时不应做“上次是否落库”核对');
        },
      },
    }).catch((error: unknown) => error);
    assert.ok(conflict instanceof CanvasApiError);
    assert.equal(conflict.status, 409);
    assert.equal(saves, 1);
    assert.equal(reads, 0);
  }

  {
    let saves = 0;
    const finalError = await saveCanvasGraphWithRetry('bounded-retry', {
      expectedGraphRevision: 3,
      graph: attemptedGraph,
    }, {
      delaysMs: [0, 0, 0],
      api: {
        saveGraph: async () => {
          saves += 1;
          throw transient();
        },
        get: async () => {
          throw new Error('持续瞬时错误不应读取画布');
        },
      },
    }).catch((error: unknown) => error);
    assert.ok(finalError instanceof CanvasApiError);
    assert.equal(finalError.status, 502);
    assert.equal(saves, 4, '首次请求后最多再重试三次');
  }
}

{
  const { closeDb } = await import('../lib/db.ts');
  closeDb();
}

fs.rmSync(root, { recursive: true, force: true });
console.log('creative-canvas-api.test.ts 通过');
