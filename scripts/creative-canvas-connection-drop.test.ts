import assert from 'node:assert/strict';
import {
  cardAnchor,
  canvasDropMenuPosition,
  checkManualCanvasConnection,
  pointWithinClientRect,
  resolveCanvasConnectDrop,
  type CanvasConnectCardNode,
} from '../lib/creative-canvas/connection-drop.ts';
import { CANVAS_DRAFT_FINAL_HANDLE, appendEdge, isProvenanceEdge } from '../lib/creative-canvas/graph.ts';
import type {
  CanvasGenerationNode,
  CanvasGraph,
  CanvasGraphEdge,
  CanvasGraphNode,
  CanvasMediaKind,
} from '../lib/creative-canvas/types.ts';

function material(
  id: string,
  mediaKind: CanvasMediaKind = 'image',
): CanvasGraphNode {
  return { id, kind: 'material', position: { x: 0, y: 0 }, data: { title: id, assetId: `a-${id}`, mediaKind } };
}

function promptNode(id: string): CanvasGraphNode {
  return { id, kind: 'prompt', position: { x: 0, y: 0 }, data: { title: id, text: '提示词' } };
}

function generationNode(
  id: string,
  kind: 'image-generation' | 'video-generation',
  references = 0,
): CanvasGenerationNode {
  return {
    id,
    kind,
    position: { x: 0, y: 0 },
    data: {
      title: id,
      modelKey: null,
      generationMode: kind === 'video-generation' ? 'image-to-video' : 'image-to-image',
      prompt: '',
      parameters: {},
      references: Array.from({ length: references }, (_, index) => ({
        refId: `ref-${index + 1}`,
        label: index + 1,
        role: 'reference' as const,
        note: '',
        sourceNodeId: `source-${index + 1}`,
        sourceKind: 'asset' as const,
      })),
      referenceLabelCounter: references,
    },
  };
}

function edge(id: string, source: string, target: string): CanvasGraphEdge {
  return { id, source, target };
}

function graph(nodes: CanvasGraphNode[], edges: CanvasGraphEdge[] = []): CanvasGraph {
  return { schemaVersion: 1, nodes, edges };
}

function card(
  id: string,
  x: number,
  y: number,
  width = 300,
  height = 420,
): CanvasConnectCardNode {
  return { id, position: { x, y }, measured: { width, height } };
}

{
  const value = graph([material('material'), generationNode('target', 'image-generation')]);
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'material', handleType: 'source' },
    pointer: { x: 570, y: 220 },
  });

  assert.deepEqual(result, {
    kind: 'connect',
    sourceId: 'material',
    targetId: 'target',
    hoverNodeId: 'target',
    hint: '松手接入 · @参考1',
    snapPoint: { x: 420, y: 250 },
  });
}

{
  const value = graph([material('material'), generationNode('target', 'video-generation', 2)]);
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'target', handleType: 'target' },
    pointer: { x: 90, y: 100 },
  });

  assert.deepEqual(result, {
    kind: 'connect',
    sourceId: 'material',
    targetId: 'target',
    hoverNodeId: 'material',
    hint: '松手接入 · @参考3',
    snapPoint: { x: 200, y: 100 },
  });
}

{
  const target = generationNode('target', 'video-generation', 1);
  target.data.references.unshift({
    refId: 'text-ref',
    label: 1,
    role: 'reference',
    note: '',
    sourceNodeId: 'prompt',
    sourceKind: 'text',
  });
  const value = graph([material('material'), target]);
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'material', handleType: 'source' },
    pointer: { x: 500, y: 100 },
  });

  assert.equal(
    result?.kind === 'connect' ? result.hint : null,
    '松手接入 · @参考2',
    '提示中的 @参考N 只按媒体槽位预测，不能被文本提示词槽位挤大',
  );
}

{
  const value = graph([promptNode('prompt'), generationNode('target', 'image-generation')]);
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('prompt', 0, 0, 220, 170), card('target', 420, 40)],
    origin: { nodeId: 'prompt', handleType: 'source' },
    pointer: { x: 500, y: 100 },
  });

  assert.equal(result?.kind, 'connect');
  assert.equal(result?.kind === 'connect' && result.hint, '松手关联提示词');
}

{
  const value = graph([material('video', 'video'), generationNode('target', 'image-generation')]);
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('video', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'video', handleType: 'source' },
    pointer: { x: 500, y: 100 },
  });

  assert.equal(result?.kind, 'reject');
  assert.equal(result?.kind === 'reject' && result.hoverNodeId, 'target');
  assert.match(result?.kind === 'reject' ? result.reason : '', /不能连接到图片生成节点/);
}

{
  const value = graph(
    [material('material'), generationNode('target', 'image-generation')],
    [edge('e1', 'material', 'target')],
  );
  const result = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'material', handleType: 'source' },
    pointer: { x: 500, y: 100 },
  });

  assert.equal(result?.kind, 'reject');
  assert.equal(result?.kind === 'reject' && result.reason, '这两个节点已经连接。');
}

{
  const value = graph([material('material'), generationNode('target', 'image-generation')]);
  const blank = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'material', handleType: 'source' },
    pointer: { x: 80, y: 360 },
  });
  assert.deepEqual(blank, {
    kind: 'open-create-menu',
    fromNodeId: 'material',
    anchorFlow: { x: 80, y: 360 },
  });

  const reverseBlank = resolveCanvasConnectDrop({
    graph: value,
    cards: [card('material', 0, 0, 200, 200), card('target', 420, 40)],
    origin: { nodeId: 'target', handleType: 'target' },
    pointer: { x: 80, y: 360 },
  });
  assert.equal(reverseBlank, null);
}

{
  assert.deepEqual(cardAnchor(card('material', 20, 30, 200, 120), 'right'), { x: 220, y: 90 });
  assert.deepEqual(cardAnchor(card('target', 420, 40, 300, 420), 'left'), { x: 420, y: 250 });
}

{
  const bounds = { left: 100, top: 80, right: 500, bottom: 400 };
  assert.equal(pointWithinClientRect({ x: 100, y: 80 }, bounds), true, '左/上边界属于画布表面');
  assert.equal(pointWithinClientRect({ x: 500, y: 400 }, bounds), true, '右/下边界属于画布表面');
  assert.equal(pointWithinClientRect({ x: 99, y: 200 }, bounds), false, '画布左侧外必须取消');
  assert.equal(pointWithinClientRect({ x: 501, y: 200 }, bounds), false, '画布右侧外必须取消');
  assert.equal(pointWithinClientRect({ x: 200, y: 401 }, bounds), false, '画布底部外必须取消');
}

{
  const value = graph([generationNode('generator', 'video-generation'), material('clip', 'video'), material('final', 'video')]);
  const ordinary = edge('lineage', 'generator', 'clip');
  const draft = { ...edge('draft-lineage', 'clip', 'final'), sourceHandle: CANVAS_DRAFT_FINAL_HANDLE };
  for (const lineage of [ordinary, draft]) {
    assert.equal(checkManualCanvasConnection(value, lineage.source, lineage.target).ok, false);
    const saved = appendEdge(value, lineage);
    assert.ok(isProvenanceEdge(saved, saved.edges[0]), '自动物化仍可保存溯源边');
  }
  const cards = [card('generator', 0, 0), card('clip', 400, 0)];
  for (const handleType of ['source', 'target'] as const) {
    const forward = handleType === 'source';
    const drop = resolveCanvasConnectDrop({
      graph: value, cards, origin: { nodeId: forward ? 'generator' : 'clip', handleType },
      pointer: { x: forward ? 450 : 50, y: 40 },
    });
    assert.equal(drop?.kind, 'reject', '正向与反向手动连线都不能生成溯源');
  }
}

{
  const value = graph([material('source'), generationNode('first', 'image-generation'), generationNode('second', 'video-generation')]);
  const drop = {
    graph: value, cards: [card('first', 0, 0), card('second', 0, 0)],
    origin: { nodeId: 'source', handleType: 'source' as const }, pointer: { x: 30, y: 50 },
    nearbyHandleNodeId: 'second',
  };
  const selected = resolveCanvasConnectDrop({ ...drop, zIndexOf: (id) => id === 'first' ? 1000 : 0 });
  assert.equal(selected?.kind === 'connect' && selected.targetId, 'first', '置顶卡优先于数组尾部及底层端口');
  const tied = resolveCanvasConnectDrop({ ...drop, zIndexOf: () => 0 });
  assert.equal(tied?.kind === 'connect' && tied.targetId, 'second', '同层按绘制顺序');
  const near = resolveCanvasConnectDrop({ ...drop, pointer: { x: -6, y: 210 } });
  assert.equal(near?.kind === 'connect' && near.targetId, 'second', '卡外仍保留端口吸附');
}

{
  const bounds = { left: 110, top: 70, right: 510, bottom: 310 };
  const point = { x: 490, y: 300 };
  assert.deepEqual(canvasDropMenuPosition(point, { width: 127, height: 64 }, bounds), { x: 351, y: 228 });
  assert.deepEqual(canvasDropMenuPosition(point, { width: 196, height: 97 }, bounds), { x: 282, y: 195 });
  assert.deepEqual(canvasDropMenuPosition({ x: 110, y: 70 }, { width: 120, height: 60 }, bounds), { x: 122, y: 78 });
  assert.deepEqual(canvasDropMenuPosition(point, { width: 400, height: 240 }, bounds), { x: 110, y: 70 });
}

console.log('creative-canvas-connection-drop.test.ts 通过');
