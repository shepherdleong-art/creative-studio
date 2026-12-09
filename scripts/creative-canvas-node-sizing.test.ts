import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { CanvasGraph, CanvasGraphNode } from '../lib/creative-canvas/types.ts';
import type { CanvasFlowNode } from '../components/creative-canvas/editor-store.ts';

register('./typescript-extension-loader.mjs', import.meta.url);

const {
  buildCanvasGraph,
  toFlowNode,
  toGraphNode,
} = await import('../components/creative-canvas/editor/graph-mapping.ts');
const { parseCanvasGraph } = await import('../lib/creative-canvas/graph.ts');
const { canvasNodeFallbackSize, nodeKindWidth } = await import('../lib/creative-canvas/node-kinds.ts');

function widthOf(node: ReturnType<typeof toFlowNode>): number | undefined {
  const width = node.style?.width;
  return typeof width === 'number' ? width : undefined;
}

const nodes: CanvasGraphNode[] = [
  {
    id: 'material-image', kind: 'material', position: { x: 0, y: 0 },
    size: { width: 480, height: 900 },
    data: { title: '图片', assetId: 'asset-image', mediaKind: 'image' },
  },
  {
    id: 'material-audio', kind: 'material', position: { x: 0, y: 100 },
    size: { width: 480, height: 200 },
    data: { title: '音频', assetId: 'asset-audio', mediaKind: 'audio' },
  },
  {
    id: 'prompt', kind: 'prompt', position: { x: 300, y: 0 },
    size: { width: 520, height: 640 },
    data: { title: '提示词', text: '' },
  },
  {
    id: 'image-generation', kind: 'image-generation', position: { x: 600, y: 0 },
    size: { width: 640, height: 700 },
    data: {
      title: '图片生成', modelKey: null, generationMode: 'image-to-image', prompt: '',
      parameters: {}, references: [], referenceLabelCounter: 0,
    },
  },
  {
    id: 'video-generation', kind: 'video-generation', position: { x: 900, y: 0 },
    size: { width: 640, height: 700 },
    data: {
      title: '视频生成', modelKey: null, generationMode: 'image-to-video', prompt: '',
      parameters: {}, references: [], referenceLabelCounter: 0,
    },
  },
];

for (const node of nodes.filter((node) => node.kind !== 'prompt')) {
  const flow = toFlowNode(node);
  assert.equal(flow.style?.height, undefined, `${node.id} 不得恢复历史 size.height`);
  assert.equal(widthOf(flow), nodeKindWidth(node.kind, node.data), `${node.id} 必须使用系统宽度`);
  assert.equal(toGraphNode({ ...flow, width: 500, height: 600 }).size, undefined);
}

assert.equal(nodeKindWidth('material', { mediaKind: 'image' }), 260);
assert.equal(nodeKindWidth('material', { mediaKind: 'video' }), 260);
assert.equal(nodeKindWidth('material', { mediaKind: 'audio' }), 240);
assert.equal(nodeKindWidth('prompt'), 380);
assert.equal(nodeKindWidth('image-generation'), 360);
assert.equal(nodeKindWidth('video-generation'), 360);
assert.deepEqual(canvasNodeFallbackSize('material'), { width: 260, height: 260 });
assert.deepEqual(canvasNodeFallbackSize('prompt'), { width: 380, height: 260 });
assert.deepEqual(canvasNodeFallbackSize('image-generation'), { width: 360, height: 500 });
assert.deepEqual(canvasNodeFallbackSize('video-generation'), { width: 360, height: 520 });
assert.deepEqual(canvasNodeFallbackSize('unknown'), { width: 280, height: 260 }, '未知节点共用同一兜底几何');

const prompt = nodes.find((node) => node.kind === 'prompt')!;
const defaultFlowNode = toFlowNode({ ...prompt, size: undefined });
assert.deepEqual(defaultFlowNode.style, { width: 380, height: 260 });
const measuredNode: CanvasFlowNode = { ...defaultFlowNode, measured: { width: 380, height: 260 } };
assert.equal(buildCanvasGraph([measuredNode], []).nodes[0].size, undefined, '自动测量不能变成自定义尺寸');
const resizedNode: CanvasFlowNode = { ...measuredNode, width: 510, height: 620 };
const saved = buildCanvasGraph([resizedNode], []).nodes[0];
assert.deepEqual(saved.size, { width: 510, height: 620 });
assert.equal(toFlowNode(saved).width, 510);
assert.equal(toFlowNode(saved).height, 620);
assert.deepEqual(toGraphNode(toFlowNode({ ...prompt, size: { width: 130 } })).size, { width: 260, height: 260 });

const legacyGraph: CanvasGraph = {
  schemaVersion: 1,
  nodes: [{
    id: 'legacy', kind: 'prompt', position: { x: 12, y: 24 },
    size: { width: 500, height: 620 },
    data: { title: '旧画布', text: '仍然可读' },
  }],
  edges: [],
};
const parsed = parseCanvasGraph(JSON.parse(JSON.stringify(legacyGraph)));
assert.deepEqual(parsed.nodes[0].size, { width: 500, height: 620 }, '服务端必须继续接受历史 size');
assert.deepEqual(toGraphNode(toFlowNode(parsed.nodes[0])).size, { width: 500, height: 620 });

console.log('creative-canvas-node-sizing.test.ts passed');
