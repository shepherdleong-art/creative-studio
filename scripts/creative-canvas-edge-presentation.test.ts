import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { Edge } from '@xyflow/react';
import type { CanvasGraph } from '../lib/creative-canvas/types.ts';

register('./typescript-extension-loader.mjs', import.meta.url);
const { canvasDisplayEdges } = await import('../components/creative-canvas/editor/edge-presentation.ts');

const graph: CanvasGraph = {
  schemaVersion: 1,
  nodes: [
    { id: 'image', kind: 'material', position: { x: 0, y: 0 }, data: { title: '图片', assetId: 'image-asset', mediaKind: 'image' } },
    { id: 'generation', kind: 'image-generation', position: { x: 320, y: 0 }, data: {
      title: '生成', modelKey: 'fixture-image-edit', generationMode: 'image-to-image', prompt: '',
      parameters: {}, references: [], referenceLabelCounter: 0,
    } },
    { id: 'result', kind: 'material', position: { x: 640, y: 0 }, data: { title: '结果', assetId: 'result-asset', mediaKind: 'image' } },
    { id: 'sample', kind: 'material', position: { x: 0, y: 260 }, data: { title: '样片', assetId: 'draft-asset', mediaKind: 'video' } },
    { id: 'formal', kind: 'video-generation', position: { x: 320, y: 260 }, data: {
      title: '生成正式版', modelKey: 'external-jimeng-seedance-2-5', generationMode: 'reference-to-video', prompt: '',
      parameters: { generationStage: 'final-from-draft', draftAssetId: 'draft-asset' }, references: [], referenceLabelCounter: 0,
    } },
  ],
  edges: [
    { id: 'reference', source: 'image', target: 'generation' },
    { id: 'provenance', source: 'generation', target: 'result' },
  ],
};
const sourceEdges: Edge[] = graph.edges.map((edge) => ({ ...edge, type: 'canvas' }));
const before = JSON.stringify(sourceEdges);

const displayed = canvasDisplayEdges(sourceEdges, graph);
const reference = displayed.find((edge) => edge.id === 'reference');
const provenance = displayed.find((edge) => edge.id === 'provenance');
const draftBinding = displayed.find((edge) => edge.id === 'draft-binding:formal');

assert.ok(reference);
assert.equal(reference.deletable, undefined, '普通参考连线继续允许裁断');
assert.equal(reference.selectable, undefined, '普通参考连线继续允许选中');
assert.equal(reference.data?.canvasProtected, undefined);
assert.ok(provenance);
assert.equal(provenance.deletable, false, '溯源连线不能被 ×、双击、右键或 Delete 删除');
assert.equal(provenance.selectable, false, '受保护的溯源连线不能被键盘选中后删除');
assert.equal(provenance.focusable, false);
assert.equal(provenance.data?.canvasProtected, true);
assert.ok(provenance.className?.includes('sc-canvas-edge-protected'));
assert.ok(draftBinding);
assert.equal(draftBinding.deletable, false, '固定样片只读虚线继续受保护');
assert.equal(draftBinding.selectable, false);
assert.equal(draftBinding.type, 'smoothstep');
assert.equal(draftBinding.label, '固定样片');
assert.equal(draftBinding.data?.canvasProtected, true);
assert.equal(JSON.stringify(sourceEdges), before, '展示层不得修改已保存的普通连线定义');
const hovered = canvasDisplayEdges(sourceEdges, graph, 'reference').find((edge) => edge.id === 'reference');
assert.ok(hovered);
assert.equal(hovered.data?.canvasEdgeHovered, true, '线段悬停状态应传给中点按钮');

console.log('creative-canvas-edge-presentation.test.ts passed');
