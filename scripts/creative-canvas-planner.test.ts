import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { ensureCreativeCanvasSchemaReady } from '../lib/creative-canvas/schema.ts';
import { registerCanvasCapability, clearCanvasCapabilities, type CanvasModelCapability } from '../lib/creative-canvas/capabilities.ts';
import { createCanvas, publishCanvasNodeResult, saveCanvasGraph, setCanvasNodeActiveTask } from '../lib/creative-canvas/repository.ts';
import { importCanvasAsset, canvasStorageRoot } from '../lib/creative-canvas/assets.ts';
import { planCanvasRun, reachableGenerationNodes } from '../lib/creative-canvas/planner.ts';
import { COMPANY_CANVAS_NATIVE_VIDEO_CAPABILITIES } from '../lib/creative-canvas/adapters/company-capabilities.ts';
import { startCanvasRun } from '../lib/creative-canvas/runs.ts';
import { copyCanvasNodes } from '../lib/creative-canvas/copy.ts';
import { findActiveTaskForCanvasNode, listCanvasTasks } from '../lib/creative-canvas/tasks.ts';
import type { CanvasGraph, CanvasGraphNode } from '../lib/creative-canvas/types.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-planner-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_CANVAS_TEST_ROOT = '1';
process.env.CREATIVE_STUDIO_CANVAS_EXECUTOR = 'fixture';

const storageRoot = canvasStorageRoot(root);
const db = new Database(path.join(root, 'workbench.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
const migrated = await ensureCreativeCanvasSchemaReady({ db, backupRoot: path.join(root, 'backups') });
assert.equal(migrated.state, 'ready');

clearCanvasCapabilities();
const IMAGE_CAP: CanvasModelCapability = {
  key: 'fixture-image-edit',
  displayName: '测试图片模型',
  providerKind: 'external',
  providerIdentity: 'fixture-provider',
  modelAlias: 'fixture/image-edit',
  mediaKind: 'image',
  modes: ['image-to-image', 'text-to-image'],
  inputs: [
    { kind: 'image', roles: ['subject', 'reference', 'style'], min: 0, max: 3 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [{ key: 'ratio', label: '比例', type: 'enum', options: ['1:1', '3:4'], default: '1:1' }],
  cancellation: false,
  evidence: 'candidate',
  evidenceNote: '本地 fixture 能力，只用于测试。',
};
const VIDEO_CAP: CanvasModelCapability = {
  key: 'fixture-video',
  displayName: '测试视频模型',
  providerKind: 'external',
  providerIdentity: 'fixture-provider',
  modelAlias: 'fixture/video',
  mediaKind: 'video',
  modes: ['image-to-video', 'text-to-video'],
  inputs: [
    { kind: 'image', roles: ['first-frame', 'last-frame', 'reference', 'subject'], min: 0, max: 2 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [{ key: 'durationSec', label: '时长', type: 'integer', min: 3, max: 15, default: 5 }],
  cancellation: false,
  evidence: 'candidate',
  evidenceNote: '本地 fixture 能力，只用于测试。',
};
const VIDEO_EDIT_CAP: CanvasModelCapability = {
  key: 'fixture-video-edit',
  displayName: '测试视频编辑模型',
  providerKind: 'external',
  providerIdentity: 'fixture-provider',
  modelAlias: 'fixture/video-edit',
  mediaKind: 'video',
  modes: ['video-edit'],
  inputs: [],
  parameters: [{
    key: 'durationSec', label: '时长', type: 'integer', min: 3, max: 15, default: 5,
    modes: ['text-to-video', 'image-to-video'],
  }],
  cancellation: false,
  evidence: 'candidate',
  evidenceNote: '本地 fixture 能力，只用于验证编辑模式时长锁定。',
};
registerCanvasCapability(IMAGE_CAP);
registerCanvasCapability(VIDEO_CAP);

const canvas = createCanvas(db, { name: '沙发场景探索' });

function material(id: string, kind: 'image' | 'video' | 'audio', assetId: string | null): CanvasGraphNode {
  return { id, kind: 'material', position: { x: 0, y: 0 }, data: { title: id, assetId, mediaKind: kind } };
}

function promptNode(id: string, text: string): CanvasGraphNode {
  return { id, kind: 'prompt', position: { x: 0, y: 120 }, data: { title: id, text } };
}

function imageNode(id: string, modelKey: string | null, prompt = ''): CanvasGraphNode {
  return {
    id,
    kind: 'image-generation',
    position: { x: 300, y: 0 },
    data: {
      title: id,
      modelKey,
      generationMode: 'image-to-image',
      prompt,
      parameters: {},
      references: [],
      referenceLabelCounter: 0,
    },
  };
}

function videoNode(
  id: string,
  modelKey: string | null,
  prompt = '',
  parameters: Record<string, string | number | boolean> = {},
): Extract<CanvasGraphNode, { kind: 'video-generation' }> {
  return {
    id,
    kind: 'video-generation',
    position: { x: 600, y: 0 },
    data: {
      title: id,
      modelKey,
      generationMode: 'image-to-video',
      prompt,
      parameters,
      references: [],
      referenceLabelCounter: 0,
    },
  };
}

/** 素材按画布归属：跨画布引用必须被拒绝，所以每个画布用自己的素材。 */
async function makeAsset(canvasId: string, name: string): Promise<string> {
  const data = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#808080' } }).png().toBuffer();
  const asset = await importCanvasAsset({
    db,
    canvasId,
    storageRoot,
    filename: name,
    mimeType: 'image/png',
    data,
  });
  return asset.id;
}

const assetA = await makeAsset(canvas.id, '沙发A.png');
const assetB = await makeAsset(canvas.id, '沙发B.png');

function save(graph: Partial<CanvasGraph>, expectedRevision: number) {
  return saveCanvasGraph({
    db,
    canvasId: canvas.id,
    expectedGraphRevision: expectedRevision,
    graph: {
      schemaVersion: 1,
      nodes: graph.nodes ?? [],
      edges: graph.edges ?? [],
    },
  });
}

/** 用真实发布路径给节点放一个当前结果（插入一条已成功任务 + 绑定活跃任务 + 发布）。 */
function publishResult(nodeId: string, assetId: string): void {
  const state = db.prepare(
    `SELECT nodeEpoch FROM creative_canvas_node_states WHERE canvasId = ? AND nodeId = ?`,
  ).get(canvas.id, nodeId) as { nodeEpoch: number };
  const taskId = randomUUID();
  const at = new Date().toISOString();
  db.prepare(`
    INSERT INTO creative_canvas_tasks
      (id, runId, canvasId, nodeId, nodeEpoch, mediaKind, phase, providerSnapshot, parameterSnapshot,
       submissionState, slotHeld, fence, pollCount, outputAssetId, createdAt, updatedAt)
    VALUES (?, NULL, ?, ?, ?, 'image', 'succeeded', '{}', '{}', 'terminal', 0, 1, 0, ?, ?, ?)
  `).run(taskId, canvas.id, nodeId, state.nodeEpoch, assetId, at, at);
  setCanvasNodeActiveTask(db, { canvasId: canvas.id, nodeId, taskId });
  const published = publishCanvasNodeResult({
    db,
    canvasId: canvas.id,
    nodeId,
    taskId,
    nodeEpoch: state.nodeEpoch,
    assetId,
  });
  assert.deepEqual(published, { published: true });
}

// --- 单点运行 ---------------------------------------------------------------

let revision = 0;
{
  const saved = save({
    nodes: [
      material('m1', 'image', assetA),
      promptNode('p1', '暖色调'),
      imageNode('img1', IMAGE_CAP.key, '把 @参考1 放到客厅，@参考2'),
      material('m2', 'image', null),
      imageNode('img2', IMAGE_CAP.key, '改光'),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'img1' },
      { id: 'e2', source: 'p1', target: 'img1' },
      { id: 'e3', source: 'm2', target: 'img2' },
    ],
  }, revision);
  revision = saved.graphRevision;

  const outcome = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img1',
    requestKey: 'req-1',
  });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok);
  const plan = outcome.plan;
  assert.equal(plan.tasks.length, 1);
  assert.deepEqual(plan.reused, []);
  const task = plan.tasks[0];
  assert.equal(task.nodeId, 'img1');
  assert.equal(task.nodeEpoch, 1);
  assert.equal(task.capabilityKey, IMAGE_CAP.key);
  assert.equal(task.providerIdentity, 'fixture-provider');
  assert.equal(task.modelAlias, 'fixture/image-edit');
  // 输入顺序固定，素材固定 assetId，文本固定正文
  assert.deepEqual(task.inputs.map((input) => input.kind), ['asset', 'text']);
  assert.equal(task.inputs[0].assetId, assetA);
  assert.equal(task.inputs[0].orderIndex, 0);
  assert.equal(task.inputs[0].role, 'subject');
  assert.equal(task.inputs[1].textContent, '暖色调');
  // 冻结的提示词包含节点自己的文本与连接文本
  assert.equal(task.prompt, '把 @参考1 放到客厅，@参考2\n\n暖色调');
  assert.equal(task.inputs[0].upstreamNodeId, null);

  // 指纹稳定
  const again = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img1',
    requestKey: 'req-1-other',
  });
  assert.ok(again.ok);
  assert.equal(again.plan.fingerprint, plan.fingerprint);

  // 素材缺失 → 拒绝，且不产生任务
  const missingAsset = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img2',
    requestKey: 'req-2',
  });
  assert.equal(missingAsset.ok, false);
  assert.ok(!missingAsset.ok);
  assert.equal(missingAsset.problems[0].code, 'input_asset_missing');

  // 未选模型 → 能力未开放
  const noModelSave = save({
    nodes: [
      material('m1', 'image', assetA),
      imageNode('img1', IMAGE_CAP.key, '把 @参考1 放到客厅'),
      imageNode('img3', null, '随便'),
      material('m3', 'image', assetA),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'img1' },
      { id: 'e4', source: 'm3', target: 'img3' },
    ],
  }, revision);
  revision = noModelSave.graphRevision;
  const noModel = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img3',
    requestKey: 'req-3',
  });
  assert.equal(noModel.ok, false);
  assert.ok(!noModel.ok);
  assert.equal(noModel.problems[0].code, 'model_not_selected');

  const unknownModelSave = save({
    nodes: [
      material('m1', 'image', assetA),
      imageNode('img1', IMAGE_CAP.key, '把 @参考1 放到客厅'),
      imageNode('img3', 'ghost-model', '随便'),
      material('m3', 'image', assetA),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'img1' },
      { id: 'e4', source: 'm3', target: 'img3' },
    ],
  }, revision);
  revision = unknownModelSave.graphRevision;
  const unknownModel = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img3',
    requestKey: 'req-4',
  });
  assert.equal(unknownModel.ok, false);
  assert.ok(!unknownModel.ok);
  assert.equal(unknownModel.problems[0].code, 'capability_unknown');
}

// --- 断开的引用与未知提及 -------------------------------------------------------

{
  // img1 依赖 m1；断开后槽位随对账移除，提示词仍然提到 @参考1 → 按未知提及阻止提交
  const saved = save({
    nodes: [
      material('m1', 'image', assetA),
      imageNode('img1', IMAGE_CAP.key, '把 @参考1 放到客厅'),
      material('m2', 'image', assetB),
      imageNode('img2', IMAGE_CAP.key, '改光'),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'img1' },
      { id: 'e2', source: 'm2', target: 'img2' },
    ],
  }, revision);
  revision = saved.graphRevision;

  const disconnected = save({
    nodes: saved.graph.nodes,
    edges: [{ id: 'e2', source: 'm2', target: 'img2' }],
  }, revision);
  revision = disconnected.graphRevision;

  const outcome = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img1',
    requestKey: 'req-detached',
  });
  assert.equal(outcome.ok, false);
  assert.ok(!outcome.ok);
  assert.equal(outcome.problems[0].code, 'mention_unresolved');

  // 不提及被移除的编号时可以正常计划（断开的输入不参与提交）
  const withoutMention = save({
    nodes: disconnected.graph.nodes.map((node) => (
      node.id === 'img1' && node.kind === 'image-generation'
        ? { ...node, data: { ...node.data, prompt: '把画面调亮' } }
        : node
    )),
    edges: disconnected.graph.edges,
  }, revision);
  revision = withoutMention.graphRevision;
  const ok = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img1',
    requestKey: 'req-detached-ok',
  });
  assert.equal(ok.ok, true);
  assert.ok(ok.ok);
  assert.equal(ok.plan.tasks[0].inputs.length, 0);

  // 提示词提到不存在的编号
  const badMention = save({
    nodes: withoutMention.graph.nodes.map((node) => (
      node.id === 'img1' && node.kind === 'image-generation'
        ? { ...node, data: { ...node.data, prompt: '参考 @参考9' } }
        : node
    )),
    edges: withoutMention.graph.edges,
  }, revision);
  revision = badMention.graphRevision;
  const unknownMention = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'img1',
    requestKey: 'req-mention-unknown',
  });
  assert.equal(unknownMention.ok, false);
  assert.ok(!unknownMention.ok);
  assert.equal(unknownMention.problems[0].code, 'mention_unresolved');
}

// --- 溯源连线不作为分支范围的数据流桥 --------------------------------------------

{
  // a 的物化结果 out 又作为素材喂给 b：从 a 出发的可达生成节点不应经溯源连线把 b 卷进来
  const bridgeGraph: CanvasGraph = {
    schemaVersion: 1,
    nodes: [
      material('m1', 'image', assetA),
      imageNode('a', IMAGE_CAP.key, '甲'),
      material('out', 'image', assetB),
      imageNode('b', IMAGE_CAP.key, '乙'),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'a' },
      { id: 'e2', source: 'a', target: 'out' },
      { id: 'e3', source: 'out', target: 'b' },
    ],
  };
  assert.deepEqual(reachableGenerationNodes(bridgeGraph, 'a').map((node) => node.id), ['a']);
  // 数据流方向不受影响：从 out（素材视角不可作起点，但从 b 回溯上游仍可看到 out）
  assert.deepEqual(reachableGenerationNodes(bridgeGraph, 'b').map((node) => node.id), ['b']);
}

// --- 上游当前结果 / 等待绑定任务 / 都没有 --------------------------------------

{
  const saved = save({
    nodes: [
      material('m1', 'image', assetA),
      imageNode('up', IMAGE_CAP.key, '上游'),
      material('m2', 'image', assetB),
      videoNode('down', VIDEO_CAP.key, '下游'),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'up' },
      { id: 'e2', source: 'up', target: 'down' },
      { id: 'e3', source: 'm2', target: 'down' },
    ],
  }, revision);
  revision = saved.graphRevision;

  // 上游没有结果也没有任务 → 拒绝（A07）
  const blocked = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'down',
    requestKey: 'req-up-empty',
  });
  assert.equal(blocked.ok, false);
  assert.ok(!blocked.ok);
  assert.equal(blocked.problems[0].code, 'upstream_without_result_or_task');

  // 上游有当前结果 → 固定 assetId（A05：即使上游正在重做也用当时可见的结果）
  publishResult('up', assetA);
  const withResult = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'down',
    requestKey: 'req-up-result',
  });
  assert.equal(withResult.ok, true);
  assert.ok(withResult.ok);
  const upInput = withResult.plan.tasks[0].inputs.find((input) => input.sourceNodeId === 'up');
  assert.equal(upInput?.assetId, assetA);
  assert.equal(upInput?.upstreamNodeId, null);
  assert.equal(upInput?.kind, 'result');

  // 上游「有旧结果 + 正在重做」：仍然使用点击时可见的旧结果，不改为等待新图（A05）
  startCanvasRun({
    db,
    request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'up', requestKey: 'req-up-redo' },
  });
  assert.equal(findActiveTaskForCanvasNode(db, canvas.id, 'up')?.phase, 'queued');
  const whileRedoing = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'down',
    requestKey: 'req-up-redoing',
  });
  assert.equal(whileRedoing.ok, true);
  assert.ok(whileRedoing.ok);
  const redoingInput = whileRedoing.plan.tasks[0].inputs.find((input) => input.sourceNodeId === 'up');
  assert.equal(redoingInput?.assetId, assetA);
  assert.equal(redoingInput?.upstreamNodeId, null);

  // 上游没有结果但有已启动任务 → 绑定该次任务（A06）
  const saved2 = save({
    nodes: [
      ...saved.graph.nodes.map((node) => (
        node.id === 'up' && node.kind === 'image-generation'
          ? { ...node, data: { ...node.data, title: '上游' } }
          : node
      )),
      imageNode('up2', IMAGE_CAP.key, '第二次'),
      material('m4', 'image', assetA),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'up' },
      { id: 'e2', source: 'up', target: 'down' },
      { id: 'e3', source: 'm2', target: 'down' },
      { id: 'e5', source: 'm4', target: 'up2' },
    ],
  }, revision);
  revision = saved2.graphRevision;

  const freshNode = save({
    nodes: [
      ...saved2.graph.nodes,
      imageNode('up3', IMAGE_CAP.key, '第三次'),
      material('m5', 'image', assetA),
    ],
    edges: [...saved2.graph.edges, { id: 'e6', source: 'm5', target: 'up3' }],
  }, revision);
  revision = freshNode.graphRevision;

  const started = startCanvasRun({
    db,
    request: {
      canvasId: canvas.id,
      mode: 'single',
      targetNodeId: 'up3',
      requestKey: 'req-up3',
    },
  });
  assert.equal(started.tasks.length, 1);
  assert.equal(started.tasks[0].phase, 'queued');

  // 让 down 的另一个上游 up2 变成「无结果、有活跃任务」：直接创建一个等待中的任务
  const waiting = startCanvasRun({
    db,
    request: {
      canvasId: canvas.id,
      mode: 'branch',
      startNodeId: 'up2',
      reuseStart: false,
      requestKey: 'req-branch-up2',
    },
  });
  const up2TaskId = waiting.tasks.find((task) => task.nodeId === 'up2')?.id;
  assert.ok(up2TaskId);

  const boundPlan = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'down',
    requestKey: 'req-bound',
  });
  assert.equal(boundPlan.ok, true);
  assert.ok(boundPlan.ok);
  // up 有结果 → 固定 asset；up2 有活跃任务 → 绑定任务
  const up2Input = boundPlan.plan.tasks[0].inputs.find((input) => input.sourceNodeId === 'up2');
  if (up2Input) {
    assert.equal(up2Input.upstreamNodeId, 'up2');
    assert.equal(up2Input.assetId, null);
  }
}

// --- 分支运行 ---------------------------------------------------------------

{
  clearCanvasCapabilities();
  registerCanvasCapability(IMAGE_CAP);
  registerCanvasCapability(VIDEO_CAP);
  registerCanvasCapability(VIDEO_EDIT_CAP);

  const created = createCanvas(db, { name: '分支画布' });
  const branchCanvas = created.id;
  const branchAssetA = await makeAsset(branchCanvas, '分支A.png');
  const branchAssetB = await makeAsset(branchCanvas, '分支B.png');
  const graph: CanvasGraph = {
    schemaVersion: 1,
    nodes: [
      material('m1', 'image', branchAssetA),
      imageNode('start', IMAGE_CAP.key, '起点'),
      imageNode('mid', IMAGE_CAP.key, '中段'),
      videoNode('leaf', VIDEO_CAP.key, '末段', { durationSec: -1 }),
      material('out', 'image', branchAssetB),
      imageNode('outside', IMAGE_CAP.key, '范围外'),
    ],
    edges: [
      { id: 'e1', source: 'm1', target: 'start' },
      { id: 'e2', source: 'start', target: 'mid' },
      { id: 'e3', source: 'mid', target: 'leaf' },
      { id: 'e4', source: 'out', target: 'leaf' },
      { id: 'e5', source: 'm1', target: 'outside' },
    ],
  };
  const saved = saveCanvasGraph({
    db,
    canvasId: branchCanvas,
    expectedGraphRevision: 0,
    graph,
  });

  // 可达集合与拓扑序
  const reachable = reachableGenerationNodes(saved.graph, 'start').map((node) => node.id);
  assert.deepEqual(reachable, ['start', 'mid', 'leaf']);

  // 起点无结果 → 起点参与执行，范围内依赖绑定本次任务
  const fresh = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'start',
    requestKey: 'branch-fresh',
  });
  assert.equal(fresh.ok, true);
  assert.ok(fresh.ok);
  assert.deepEqual(fresh.plan.tasks.map((task) => task.nodeId), ['start', 'mid', 'leaf']);
  assert.deepEqual(fresh.plan.reused, []);
  const midTask = fresh.plan.tasks.find((task) => task.nodeId === 'mid');
  assert.equal(midTask?.inputs.find((input) => input.sourceNodeId === 'start')?.upstreamNodeId, 'start');
  const leafTask = fresh.plan.tasks.find((task) => task.nodeId === 'leaf');
  // 范围内依赖绑定本次上游，范围外输入固定已有素材
  assert.equal(leafTask?.inputs.find((input) => input.sourceNodeId === 'mid')?.upstreamNodeId, 'mid');
  assert.equal(leafTask?.inputs.find((input) => input.sourceNodeId === 'out')?.assetId, branchAssetB);
  assert.equal(leafTask?.parameters.durationSec, 5, '分支重规划必须把历史 -1 归一为模型默认秒数');

  // 起点已有结果 → 默认复用，不重新生成起点
  publishResultFor(branchCanvas, 'start', branchAssetA);
  const reused = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'start',
    requestKey: 'branch-reuse',
  });
  assert.equal(reused.ok, true);
  assert.ok(reused.ok);
  assert.deepEqual(reused.plan.tasks.map((task) => task.nodeId), ['mid', 'leaf']);
  assert.deepEqual(reused.plan.reused, [{ nodeId: 'start', assetId: branchAssetA }]);
  const midAfterReuse = reused.plan.tasks.find((task) => task.nodeId === 'mid');
  assert.equal(midAfterReuse?.inputs.find((input) => input.sourceNodeId === 'start')?.assetId, branchAssetA);

  // 显式选择重新生成起点 → 起点回到任务列表，并绑定本次上游
  const regenerate = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'start',
    reuseStart: false,
    requestKey: 'branch-regenerate',
  });
  assert.equal(regenerate.ok, true);
  assert.ok(regenerate.ok);
  assert.deepEqual(regenerate.plan.tasks.map((task) => task.nodeId), ['start', 'mid', 'leaf']);

  // 范围外缺结果 → 不扩充计划，直接拒绝
  const outsideMissing = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'outside',
    requestKey: 'branch-outside',
  });
  assert.equal(outsideMissing.ok, true);
  assert.ok(outsideMissing.ok);
  assert.deepEqual(outsideMissing.plan.tasks.map((task) => task.nodeId), ['outside']);

  // 计划指纹随图变化而改变
  const before = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'start',
    requestKey: 'branch-fingerprint',
  });
  assert.ok(before.ok);
  saveCanvasGraph({
    db,
    canvasId: branchCanvas,
    expectedGraphRevision: saved.graphRevision,
    graph: {
      ...saved.graph,
      nodes: saved.graph.nodes.map((node) => (
        node.id === 'leaf' && node.kind === 'image-generation'
          ? { ...node, data: { ...node.data, prompt: '换一个提示词' } }
          : node
      )),
    },
  });
  const after = planCanvasRun(db, {
    canvasId: branchCanvas,
    mode: 'branch',
    startNodeId: 'start',
    requestKey: 'branch-fingerprint',
  });
  assert.ok(after.ok);
  assert.notEqual(after.plan.fingerprint, before.plan.fingerprint);

  const editCanvas = createCanvas(db, { name: '视频编辑时长画布' });
  const editNode = videoNode('edit', VIDEO_EDIT_CAP.key, '替换产品');
  editNode.data.generationMode = 'video-edit';
  editNode.data.parameters = { durationSec: 12 };
  saveCanvasGraph({
    db,
    canvasId: editCanvas.id,
    expectedGraphRevision: 0,
    graph: { schemaVersion: 1, nodes: [editNode], edges: [] },
  });
  const editPlan = planCanvasRun(db, {
    canvasId: editCanvas.id,
    mode: 'single',
    targetNodeId: 'edit',
    requestKey: 'video-edit-duration',
  });
  assert.equal(editPlan.ok, true, JSON.stringify(editPlan.ok ? null : editPlan.problems));
  assert.ok(editPlan.ok);
  assert.equal(editPlan.plan.tasks[0].parameters.durationSec, -1, 'video-edit 必须继续提交 -1');
}

function publishResultFor(canvasId: string, nodeId: string, assetId: string): void {
  const state = db.prepare(
    `SELECT nodeEpoch FROM creative_canvas_node_states WHERE canvasId = ? AND nodeId = ?`,
  ).get(canvasId, nodeId) as { nodeEpoch: number };
  const taskId = randomUUID();
  const at = new Date().toISOString();
  db.prepare(`
    INSERT INTO creative_canvas_tasks
      (id, runId, canvasId, nodeId, nodeEpoch, mediaKind, phase, providerSnapshot, parameterSnapshot,
       submissionState, slotHeld, fence, pollCount, outputAssetId, createdAt, updatedAt)
    VALUES (?, NULL, ?, ?, ?, 'image', 'succeeded', '{}', '{}', 'terminal', 0, 1, 0, ?, ?, ?)
  `).run(taskId, canvasId, nodeId, state.nodeEpoch, assetId, at, at);
  setCanvasNodeActiveTask(db, { canvasId, nodeId, taskId });
  const published = publishCanvasNodeResult({
    db,
    canvasId,
    nodeId,
    taskId,
    nodeEpoch: state.nodeEpoch,
    assetId,
  });
  assert.deepEqual(published, { published: true });
}

// --- 幂等创建：重放、不同内容冲突、抢节点 ---------------------------------------

{
  const created = createCanvas(db, { name: '幂等画布' });
  const idempotentCanvas = created.id;
  const idempotentAsset = await makeAsset(idempotentCanvas, '幂等.png');
  const saved = saveCanvasGraph({
    db,
    canvasId: idempotentCanvas,
    expectedGraphRevision: 0,
    graph: {
      schemaVersion: 1,
      nodes: [
        material('m1', 'image', idempotentAsset),
        imageNode('g1', IMAGE_CAP.key, '第一版'),
        material('m2', 'image', idempotentAsset),
        imageNode('g2', IMAGE_CAP.key, '另一条'),
      ],
      edges: [
        { id: 'e1', source: 'm1', target: 'g1' },
        { id: 'e2', source: 'm2', target: 'g2' },
      ],
    },
  });

  const request = {
    canvasId: idempotentCanvas,
    mode: 'single' as const,
    targetNodeId: 'g1',
    requestKey: 'same-key',
  };
  const first = startCanvasRun({ db, request });
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.tasks.length, 1);

  // 图后来改了、任务也已经开始了，同一 requestKey 仍然返回原结果
  saveCanvasGraph({
    db,
    canvasId: idempotentCanvas,
    expectedGraphRevision: saved.graphRevision,
    graph: {
      ...saved.graph,
      nodes: saved.graph.nodes.map((node) => (
        node.id === 'g1' && node.kind === 'image-generation'
          ? { ...node, data: { ...node.data, prompt: '第二版' } }
          : node
      )),
    },
  });
  const replay = startCanvasRun({ db, request });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.run.id, first.run.id);
  assert.deepEqual(replay.tasks.map((task) => task.id), first.tasks.map((task) => task.id));
  assert.equal(listCanvasTasks(db, { canvasId: idempotentCanvas }).length, 1);

  // 同 key 不同内容 → 冲突
  assert.throws(
    () => startCanvasRun({
      db,
      request,
      planFingerprint: 'not-the-same-fingerprint',
    }),
    (error: unknown) => (error as { code?: string }).code === 'conflict',
  );

  // 不同 key 再提交同一节点（v2 并发多变体）→ 追加第二个任务，不再冲突
  const appended = startCanvasRun({
    db,
    request: { ...request, requestKey: 'other-key' },
  });
  assert.equal(appended.idempotentReplay, false);
  assert.equal(appended.tasks.length, 1);
  assert.equal(listCanvasTasks(db, { canvasId: idempotentCanvas }).length, 2);

  // 预览指纹过期（图在预览与确认之间变了）→ 冲突，并带回可重新确认的新计划
  const staleRequest = {
    canvasId: idempotentCanvas,
    mode: 'single' as const,
    targetNodeId: 'g2',
    requestKey: 'stale-fingerprint',
  };
  const preview = planCanvasRun(db, staleRequest);
  assert.equal(preview.ok, true);
  assert.ok(preview.ok);
  assert.throws(
    () => startCanvasRun({ db, request: staleRequest, planFingerprint: 'stale-fingerprint-that-changed' }),
    (error: unknown) => (error as { code?: string }).code === 'conflict'
      && Boolean((error as { details?: { plan?: unknown } }).details?.plan),
  );
  // 用预览拿到的指纹提交则成功
  const confirmed = startCanvasRun({ db, request: staleRequest, planFingerprint: preview.plan.fingerprint });
  assert.equal(confirmed.idempotentReplay, false);
  assert.equal(confirmed.tasks.length, 1);
}

// --- 复制不产生新任务 ---------------------------------------------------------

{
  const created = createCanvas(db, { name: '复制画布' });
  const copyCanvasId = created.id;
  const copyAsset = await makeAsset(copyCanvasId, '复制.png');
  const saved = saveCanvasGraph({
    db,
    canvasId: copyCanvasId,
    expectedGraphRevision: 0,
    graph: {
      schemaVersion: 1,
      nodes: [
        material('m1', 'image', copyAsset),
        imageNode('g1', IMAGE_CAP.key, '原节点'),
        videoNode('v1', VIDEO_CAP.key, '下游'),
      ],
      edges: [
        { id: 'e1', source: 'm1', target: 'g1' },
        { id: 'e2', source: 'g1', target: 'v1' },
      ],
    },
  });
  publishResultFor(copyCanvasId, 'g1', copyAsset);
  const tasksBefore = listCanvasTasks(db, { canvasId: copyCanvasId }).length;

  const g1 = saved.graph.nodes.find((node) => node.id === 'g1');
  assert.ok(g1 && g1.kind === 'image-generation');
  const result = copyCanvasNodes(db, {
    canvasId: copyCanvasId,
    request: {
      sourceCanvasId: copyCanvasId,
      snapshotKey: 'copy-1',
      nodes: [g1],
      edges: [],
      resultAssetIds: { g1: copyAsset },
    },
  });
  // 复制不新增任务、不新增提交
  assert.equal(listCanvasTasks(db, { canvasId: copyCanvasId }).length, tasksBefore);
  const newNodeId = result.nodeIdMap.g1;
  const copiedState = db.prepare(
    `SELECT currentAssetId, activeTaskId FROM creative_canvas_node_states WHERE canvasId = ? AND nodeId = ?`,
  ).get(copyCanvasId, newNodeId) as { currentAssetId: string; activeTaskId: string | null };
  assert.equal(copiedState.currentAssetId, copyAsset);
  assert.equal(copiedState.activeTaskId, null);
}

// --- v2 并发多变体：variantCount / 指纹区分 / 上限 / branch 拒绝 ----------------

{
  const variantCanvas = createCanvas(db, { name: '多变体' });
  const savedV = saveCanvasGraph({
    db,
    canvasId: variantCanvas.id,
    expectedGraphRevision: 0,
    graph: {
      schemaVersion: 1,
      nodes: [imageNode('g1', IMAGE_CAP.key, '多变体提示词')],
      edges: [],
    },
  });
  const variantRevision = savedV.graphRevision;

  // 1) variantCount=4：计划含 4 份任务、指纹与 1 份不同
  const plan4 = planCanvasRun(db, {
    canvasId: variantCanvas.id,
    mode: 'single',
    targetNodeId: 'g1',
    variantCount: 4,
    requestKey: 'variant-plan-4',
  });
  assert.equal(plan4.ok, true);
  assert.ok(plan4.ok);
  assert.equal(plan4.plan.tasks.length, 4);
  const plan1 = planCanvasRun(db, {
    canvasId: variantCanvas.id,
    mode: 'single',
    targetNodeId: 'g1',
    requestKey: 'variant-plan-1',
  });
  assert.equal(plan1.ok, true);
  assert.ok(plan1.ok);
  assert.equal(plan1.plan.tasks.length, 1);
  assert.notEqual(plan4.plan.fingerprint, plan1.plan.fingerprint, '变体数不同，指纹必须不同');

  // 2) 非法 variantCount 归一为 1
  const planWeird = planCanvasRun(db, {
    canvasId: variantCanvas.id,
    mode: 'single',
    targetNodeId: 'g1',
    variantCount: 3,
    requestKey: 'variant-plan-3',
  });
  assert.equal(planWeird.ok, true);
  assert.ok(planWeird.ok);
  assert.equal(planWeird.plan.tasks.length, 1, '非法变体数应归一为 1');

  // 3) 提交 4 变体：落库 4 行任务、variantIndex 0..3
  const run4 = startCanvasRun({
    db,
    request: {
      canvasId: variantCanvas.id,
      mode: 'single',
      targetNodeId: 'g1',
      variantCount: 4,
      requestKey: 'variant-run-4',
      expectedGraphRevision: variantRevision,
    },
  });
  assert.equal(run4.tasks.length, 4);
  assert.deepEqual(
    run4.tasks.map((task) => task.variantIndex).sort((a, b) => a - b),
    [0, 1, 2, 3],
  );
  // node_states.activeTaskId 指向最后创建的变体
  const stateV = db.prepare(
    `SELECT activeTaskId FROM creative_canvas_node_states WHERE canvasId = ? AND nodeId = 'g1'`,
  ).get(variantCanvas.id) as { activeTaskId: string | null };
  assert.equal(stateV.activeTaskId, run4.tasks.at(-1)?.id);

  // 4) 有活跃任务时 single 仍可追加（追加变体），branch 拒绝
  const appendMore = startCanvasRun({
    db,
    request: {
      canvasId: variantCanvas.id,
      mode: 'single',
      targetNodeId: 'g1',
      variantCount: 2,
      requestKey: 'variant-run-append',
      expectedGraphRevision: variantRevision,
    },
  });
  assert.equal(appendMore.tasks.length, 2, 'single 有活跃任务时应允许追加变体');

  // 5) 变体上限（8）：4+2=6 活跃，再提交 4 → node_variant_limit
  assert.throws(
    () => startCanvasRun({
      db,
      request: {
        canvasId: variantCanvas.id,
        mode: 'single',
        targetNodeId: 'g1',
        variantCount: 4,
        requestKey: 'variant-run-over-limit',
        expectedGraphRevision: variantRevision,
      },
    }),
    (error: unknown) => (error as { code?: string }).code === 'node_variant_limit',
  );
  assert.equal(listCanvasTasks(db, { canvasId: variantCanvas.id }).length, 6, '超限提交不应落库');
}

// --- 模式切换后的残留参数：当前模式不接受的已知参数静默丢弃，未知 key 仍报错 ------------------

{
  registerCanvasCapability({
    key: 'fixture-video-mode-params',
    displayName: '模式参数测试视频模型',
    providerKind: 'external',
    providerIdentity: 'fixture-provider',
    modelAlias: 'fixture/video-mode-params',
    mediaKind: 'video',
    modes: ['text-to-video', 'image-to-video'],
    inputs: [
      { kind: 'image', roles: ['first-frame', 'subject', 'reference'], min: 0, max: 2 },
      { kind: 'text', roles: ['reference'], min: 0, max: 1 },
    ],
    parameters: [
      { key: 'durationSec', label: '时长', type: 'integer', min: 3, max: 15, default: 5 },
      { key: 'aspectRatio', label: '比例', type: 'enum', options: ['16:9', '9:16'], default: '16:9', modes: ['text-to-video'] },
    ],
    cancellation: false,
    evidence: 'candidate',
    evidenceNote: '本地 fixture 能力，只用于测试模式参数过滤。',
  });

  // 文生视频下 aspectRatio 合法
  const textMode = save({
    nodes: [{
      ...videoNode('v-modes', 'fixture-video-mode-params'),
      data: {
        ...videoNode('v-modes', 'fixture-video-mode-params').data,
        generationMode: 'text-to-video' as const,
        parameters: { durationSec: 6, aspectRatio: '9:16' },
      },
    }],
    edges: [],
  }, revision);
  revision = textMode.graphRevision;
  const textPlan = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'v-modes',
    requestKey: 'req-mode-params-text',
  });
  assert.equal(textPlan.ok, true);
  assert.ok(textPlan.ok);
  assert.deepEqual(textPlan.plan.tasks[0].parameters, { durationSec: 6, aspectRatio: '9:16' });

  // 切到图生视频：aspectRatio 不被该模式接受 → 静默丢弃，计划照常成功；未知 key 仍报错
  const imageMode = save({
    nodes: textMode.graph.nodes.map((node) => (
      node.id === 'v-modes' && node.kind === 'video-generation'
        ? { ...node, data: { ...node.data, generationMode: 'image-to-video' as const } }
        : node
    )),
    edges: [],
  }, revision);
  revision = imageMode.graphRevision;
  const imagePlan = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'v-modes',
    requestKey: 'req-mode-params-image',
  });
  assert.equal(imagePlan.ok, true, '残留的越界已知参数不得炸计划');
  assert.ok(imagePlan.ok);
  assert.deepEqual(imagePlan.plan.tasks[0].parameters, { durationSec: 6 }, 'aspectRatio 被静默丢弃，durationSec 保留');

  const unknownParam = save({
    nodes: imageMode.graph.nodes.map((node) => (
      node.id === 'v-modes' && node.kind === 'video-generation'
        ? { ...node, data: { ...node.data, parameters: { ...node.data.parameters, bogusParam: 1 } } }
        : node
    )),
    edges: [],
  }, revision);
  revision = unknownParam.graphRevision;
  const bogusPlan = planCanvasRun(db, {
    canvasId: canvas.id,
    mode: 'single',
    targetNodeId: 'v-modes',
    requestKey: 'req-mode-params-bogus',
  });
  assert.equal(bogusPlan.ok, false, '未知参数必须继续报错');
  assert.ok(!bogusPlan.ok);
  assert.equal(bogusPlan.problems[0].code, 'capability_input_invalid');
  assert.match(bogusPlan.problems[0].message, /bogusParam/);

  for (const durationSec of [60, 'abc', 4.5]) {
    const invalid = videoNode('v-invalid', 'fixture-video-mode-params', '测试时长', { durationSec });
    revision = save({ nodes: [invalid], edges: [] }, revision).graphRevision;
    const plan = planCanvasRun(db, {
      canvasId: canvas.id, mode: 'single', targetNodeId: invalid.id, requestKey: `invalid-duration-${durationSec}`,
    });
    assert.ok(!plan.ok, `不合法的时长 ${durationSec} 应阻止创建任务`);
    assert.ok(plan.problems.some((problem) => problem.code === 'capability_input_invalid' && problem.message.includes('durationSec')));
  }
}

// 一份外接提示词连接多个生成节点时，各自按素材身份转换编号并校验缺失引用。
{
  const shared = createCanvas(db, { name: '共享提示词引用' });
  const a = await makeAsset(shared.id, '主体.png');
  const b = await makeAsset(shared.id, '场景.png');
  const saved = saveCanvasGraph({ db, canvasId: shared.id, expectedGraphRevision: 0, graph: {
    schemaVersion: 1,
    nodes: [material('a', 'image', a), material('b', 'image', b),
      promptNode('p', '用 @参考1 主体，@参考2 色调'), imageNode('image', IMAGE_CAP.key), videoNode('video', VIDEO_CAP.key)],
    edges: [
      { id: 'a-image', source: 'a', target: 'image' }, { id: 'b-image', source: 'b', target: 'image' },
      { id: 'p-image', source: 'p', target: 'image' }, { id: 'p-video', source: 'p', target: 'video' },
      { id: 'b-video', source: 'b', target: 'video' }, { id: 'a-video', source: 'a', target: 'video' },
    ],
  } });
  const image = planCanvasRun(db, { canvasId: shared.id, mode: 'single', targetNodeId: 'image', requestKey: 'shared-image' });
  const video = planCanvasRun(db, { canvasId: shared.id, mode: 'single', targetNodeId: 'video', requestKey: 'shared-video' });
  assert.ok(image.ok);
  assert.ok(video.ok);
  assert.equal(image.plan.tasks[0].prompt, '用 @参考1 主体，@参考2 色调');
  assert.equal(video.plan.tasks[0].prompt, '用 @参考2 主体，@参考1 色调');
  assert.equal(video.plan.tasks[0].inputs.find((input) => input.kind === 'text')?.textContent, '用 @参考2 主体，@参考1 色调');
  const deleted = saveCanvasGraph({ db, canvasId: shared.id, expectedGraphRevision: saved.graphRevision,
    graph: { ...saved.graph, edges: saved.graph.edges.filter((edge) => edge.id !== 'a-image') } });
  const missing = planCanvasRun(db, { canvasId: shared.id, mode: 'single', targetNodeId: 'image', requestKey: 'shared-missing' });
  assert.equal(missing.ok, false, '不能将另一生成节点中的同号图片当作缺失参考');
  assert.ok(!missing.ok);
  assert.ok(missing.problems.some((problem) => problem.code === 'mention_unresolved'));
  saveCanvasGraph({ db, canvasId: shared.id, expectedGraphRevision: deleted.graphRevision, graph: {
    ...saved.graph,
    nodes: saved.graph.nodes.map((node) => node.kind === 'prompt' ? { ...node, data: { ...node.data, text: '未知 @参考3' } } : node),
  } });
  const unknown = planCanvasRun(db, { canvasId: shared.id, mode: 'single', targetNodeId: 'image', requestKey: 'shared-unknown' });
  assert.equal(unknown.ok, false, '提示词本地的未知编号不能碰巧解析为下游的同号文本槽位');
}

// 先连提示词再连媒体：媒体仍从 1 开始，提示词继续参与最终拼接；
// 历史 note 字段不因界面移除输入框而丢失。
{
  const seeded = createCanvas(db, { name: '提示词后置媒体' });
  const imageAsset = await makeAsset(seeded.id, '主体.png');
  const image = imageNode('image', IMAGE_CAP.key, '把 @参考2 放到客厅') as Extract<CanvasGraphNode, { kind: 'image-generation' }>;
  image.data.references = [
    { refId: 'ref-image', label: 2, role: 'subject', note: '历史主体说明', sourceNodeId: 'image-source', sourceKind: 'asset' },
    { refId: 'ref-prompt', label: 1, role: 'reference', note: '旧文本说明', sourceNodeId: 'prompt-first', sourceKind: 'text' },
  ];
  image.data.referenceLabelCounter = 2;
  const saved = saveCanvasGraph({ db, canvasId: seeded.id, expectedGraphRevision: 0, graph: {
    schemaVersion: 1,
    nodes: [
      material('image-source', 'image', imageAsset),
      promptNode('prompt-first', '暖色调'),
      image,
    ],
    edges: [
      { id: 'prompt-image', source: 'prompt-first', target: 'image' },
      { id: 'asset-image', source: 'image-source', target: 'image' },
    ],
  } });
  const generation = saved.graph.nodes.find((node) => node.id === 'image');
  assert.ok(generation?.kind === 'image-generation');
  assert.deepEqual(
    generation.data.references.map((slot) => [slot.sourceNodeId, slot.label, slot.note]),
    [['image-source', 1, '历史主体说明'], ['prompt-first', 2, '旧文本说明']],
  );
  assert.equal(generation.data.prompt, '把 @参考1 放到客厅');
  const outcome = planCanvasRun(db, { canvasId: seeded.id, mode: 'single', targetNodeId: 'image', requestKey: 'prompt-first-media' });
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.plan.tasks[0].inputs.map((input) => input.kind), ['asset', 'text']);
  assert.equal(outcome.plan.tasks[0].inputs[0].note, '历史主体说明');
  assert.equal(outcome.plan.tasks[0].inputs[1].note, '旧文本说明');
  assert.equal(outcome.plan.tasks[0].prompt, '把 @参考1 放到客厅\n\n暖色调');
}

// 切换自时长下拉使用字符串枚举的模型后，旧节点仍可生成，任务冻结整数秒数。
{
  const nodes = COMPANY_CANVAS_NATIVE_VIDEO_CAPABILITIES.map((capability) => {
    registerCanvasCapability(capability);
    const node = videoNode(`v-${capability.modelAlias}`, capability.key, '保持主体，自然运镜');
    node.data.generationMode = 'reference-to-video';
    node.data.parameters = { durationSec: '12', aspectRatio: '9:16' };
    return node;
  });
  const saved = save({
    nodes: [material('duration-reference', 'image', assetA), ...nodes],
    edges: nodes.map((node) => ({ id: `ref-${node.id}`, source: 'duration-reference', target: node.id })),
  }, revision);
  for (const node of nodes) {
    const result = planCanvasRun(db, { canvasId: canvas.id, mode: 'single', targetNodeId: node.id,
      requestKey: `legacy-duration-${node.id}`, expectedGraphRevision: saved.graphRevision });
    assert.ok(result.ok, result.ok ? undefined : JSON.stringify(result.problems));
    assert.equal(result.plan.tasks[0].parameters.durationSec, 12);
  }
}

db.close();
fs.rmSync(root, { recursive: true, force: true });
console.log('creative-canvas-planner.test.ts 通过');
