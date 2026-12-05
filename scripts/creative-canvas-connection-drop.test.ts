import assert from 'node:assert/strict';
import {
  cardAnchor,
  pointWithinClientRect,
  resolveCanvasConnectDrop,
  type CanvasConnectCardNode,
} from '../lib/creative-canvas/connection-drop.ts';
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

console.log('creative-canvas-connection-drop.test.ts 通过');
