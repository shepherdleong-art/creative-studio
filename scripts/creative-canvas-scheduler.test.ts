import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { ensureCreativeCanvasSchemaReady } from '../lib/creative-canvas/schema.ts';
import { clearCanvasCapabilities, registerCanvasCapability, type CanvasModelCapability } from '../lib/creative-canvas/capabilities.ts';
import { canvasStorageRoot, importCanvasAsset } from '../lib/creative-canvas/assets.ts';
import { createCanvas, listCanvasNodeCandidates, listCanvasNodeStates, saveCanvasGraph } from '../lib/creative-canvas/repository.ts';
import { startCanvasRun } from '../lib/creative-canvas/runs.ts';
import { createCanvasScheduler } from '../lib/creative-canvas/scheduler.ts';
import { createCanvasFixtureAdapter } from '../lib/creative-canvas/adapters/fixture.ts';
import type { CanvasTaskAdapter } from '../lib/creative-canvas/adapters/types.ts';
import {
  CANVAS_DEFAULT_GLOBAL_TASK_LIMIT,
  canvasTaskSlotUsage,
  claimCanvasTasks,
  findActiveTaskForCanvasNode,
  getCanvasTask,
  listCanvasTasks,
  renewCanvasTaskLease,
} from '../lib/creative-canvas/tasks.ts';
import type { CanvasGraphEdge, CanvasGraphNode } from '../lib/creative-canvas/types.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-scheduler-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_CANVAS_TEST_ROOT = '1';
process.env.CREATIVE_STUDIO_CANVAS_EXECUTOR = 'fixture';

interface TestDatabase {
  db: Database.Database;
  db2: Database.Database;
  storageRoot: string;
  dispose: () => void;
}

/**
 * 每个用例独立文件库：调度器是「所有创作画布共享 10 个名额」的全局设施，
 * 复用同一个库会让上一个用例残留的排队任务被下一个用例的调度器领取。
 */
async function freshDatabase(name: string): Promise<TestDatabase> {
  const directory = fs.mkdtempSync(path.join(root, `${name}-`));
  const databaseFile = path.join(directory, 'workbench.db');
  const connection = new Database(databaseFile);
  connection.pragma('journal_mode = WAL');
  connection.pragma('foreign_keys = ON');
  const migrated = await ensureCreativeCanvasSchemaReady({ db: connection, backupRoot: path.join(directory, 'backups') });
  assert.equal(migrated.state, 'ready');
  // 第二个连接模拟另一个调度器实例（同一文件库、各自进程内状态）
  const second = new Database(databaseFile);
  second.pragma('journal_mode = WAL');
  second.pragma('foreign_keys = ON');
  return {
    db: connection,
    db2: second,
    storageRoot: canvasStorageRoot(directory),
    dispose: () => {
      second.close();
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

clearCanvasCapabilities();
function capability(key: string, mediaKind: 'image' | 'video', extra: Partial<CanvasModelCapability> = {}): CanvasModelCapability {
  return {
    key,
    displayName: key,
    providerKind: 'external',
    providerIdentity: `provider-${key}`,
    modelAlias: `alias/${key}`,
    mediaKind,
    modes: mediaKind === 'image' ? ['image-to-image', 'text-to-image'] : ['image-to-video', 'text-to-video'],
    inputs: [
      { kind: 'image', roles: ['subject', 'first-frame', 'reference', 'style'], min: 0, max: 2 },
      { kind: 'text', roles: ['reference'], min: 0, max: 1 },
    ],
    parameters: [],
    cancellation: false,
    evidence: 'candidate',
    evidenceNote: '本地 fixture 能力，只用于测试。',
    ...extra,
  };
}
const IMAGE_CAP = capability('fixture-image', 'image');
const VIDEO_CAP = capability('fixture-video', 'video');
const LIMITED_CAP = capability('fixture-limited', 'image');
registerCanvasCapability(IMAGE_CAP);
registerCanvasCapability(VIDEO_CAP);
registerCanvasCapability(LIMITED_CAP);

function imageNode(id: string, modelKey: string, prompt = ''): CanvasGraphNode {
  return {
    id,
    kind: 'image-generation',
    position: { x: 0, y: 0 },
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

function material(id: string, assetId: string | null): CanvasGraphNode {
  return { id, kind: 'material', position: { x: 0, y: 0 }, data: { title: id, assetId, mediaKind: 'image' } };
}

async function makeAsset(env: TestDatabase, canvasId: string, name: string): Promise<string> {
  const data = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#556677' } }).png().toBuffer();
  const asset = await importCanvasAsset({
    db: env.db,
    canvasId,
    storageRoot: env.storageRoot,
    filename: name,
    mimeType: 'image/png',
    data,
  });
  return asset.id;
}

function save(
  env: TestDatabase,
  canvasId: string,
  nodes: CanvasGraphNode[],
  edges: CanvasGraphEdge[],
  expectedRevision: number,
) {
  return saveCanvasGraph({
    db: env.db,
    canvasId,
    expectedGraphRevision: expectedRevision,
    graph: { schemaVersion: 1, nodes, edges },
  });
}

// Default polling waits 30 seconds before the first and each subsequent query.
{
  const env = await freshDatabase('poll-interval');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: 'poll-interval' }).id;
  save(env, canvasId, [imageNode('poll-node', IMAGE_CAP.key, 'poll interval')], [], 0);
  const taskId = startCanvasRun({
    db, request: { canvasId, mode: 'single', targetNodeId: 'poll-node', requestKey: 'poll-interval' },
  }).tasks[0].id;
  const adapter = createCanvasFixtureAdapter({ defaultScript: { pollsBeforeSuccess: 3 } });
  const scheduler = createCanvasScheduler({ db, workerId: 'poll-worker', adapter, storageRoot });
  // 临时写锁不能让后台扫描卡住同进程的 HTTP 响应，下一轮仍只提交一次。
  const timeout = db.pragma('busy_timeout', { simple: true });
  env.db2.exec('BEGIN IMMEDIATE');
  try {
    const started = performance.now();
    const busy = await scheduler.tick();
    const ms = performance.now() - started;
    assert.ok(ms < 500, `画布调度阻塞 ${ms} ms`);
    assert.deepEqual(busy, { promoted: [], blocked: [], claimed: [], running: 0 });
    assert.equal(db.pragma('busy_timeout', { simple: true }), timeout);
    assert.equal(db.inTransaction, false);
    assert.equal(getCanvasTask(db, taskId)?.phase, 'queued');
    assert.equal(adapter.submitCountForNode('poll-node'), 0);
  } finally {
    env.db2.exec('ROLLBACK');
  }
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await scheduler.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(getCanvasTask(db, taskId)?.providerTaskId, 'Persist the remote receipt before waiting');
    assert.equal(adapter.pollCalls.length, 0);
    for (let count = 0; count < 3; count += 1) {
      mock.timers.tick(29_999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(adapter.pollCalls.length, count, 'Do not query before 30 seconds');
      mock.timers.tick(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(adapter.pollCalls.length, count + 1, 'Query once every 30 seconds');
    }
    await scheduler.drain();
    assert.equal(getCanvasTask(db, taskId)?.phase, 'succeeded');
    assert.equal(getCanvasTask(db, taskId)?.pollCount, 3);
    assert.equal(adapter.submitCountForNode('poll-node'), 1);
  } finally {
    const stopping = scheduler.stop();
    mock.timers.tick(30_000);
    await stopping;
    mock.timers.reset();
    env.dispose();
  }
}

// Stopping during the wait must not query or discard the accepted remote task.
{
  const env = await freshDatabase('poll-stop');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: 'poll-stop' }).id;
  save(env, canvasId, [imageNode('stop-node', IMAGE_CAP.key, 'stop during wait')], [], 0);
  const taskId = startCanvasRun({
    db, request: { canvasId, mode: 'single', targetNodeId: 'stop-node', requestKey: 'poll-stop' },
  }).tasks[0].id;
  const adapter = createCanvasFixtureAdapter();
  const scheduler = createCanvasScheduler({ db, workerId: 'stop-worker', adapter, storageRoot });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await scheduler.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const remoteId = getCanvasTask(db, taskId)?.providerTaskId;
    assert.ok(remoteId);
    let stopped = false;
    const stopping = scheduler.stop().then(() => { stopped = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stopped, true, 'Stop without waiting out the polling interval');
    await stopping;
    assert.equal(adapter.pollCalls.length, 0, 'Do not query after aborting the wait');
    assert.equal(getCanvasTask(db, taskId)?.providerTaskId, remoteId);
    assert.equal(getCanvasTask(db, taskId)?.phase, 'polling');
  } finally {
    const stopping = scheduler.stop();
    mock.timers.tick(30_000);
    await stopping;
    mock.timers.reset();
    env.dispose();
  }
}


// --- 全局名额：11 个就绪任务，两个调度实例 --------------------------------

{
  const env = await freshDatabase('concurrency');
  const { db, db2, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '并发画布' }).id;
  const nodes: CanvasGraphNode[] = [];
  const edges: CanvasGraphEdge[] = [];
  for (let index = 0; index < 11; index += 1) {
    const assetId = await makeAsset(env, canvasId, `素材${index}.png`);
    nodes.push(material(`m${index}`, assetId), imageNode(`g${index}`, IMAGE_CAP.key, `任务 ${index}`));
    edges.push({ id: `e${index}`, source: `m${index}`, target: `g${index}` });
  }
  const saved = save(env, canvasId, nodes, edges, 0);

  for (let index = 0; index < 11; index += 1) {
    startCanvasRun({
      db,
      request: {
        canvasId,
        mode: 'single',
        targetNodeId: `g${index}`,
        requestKey: `run-${index}`,
      },
    });
  }
  assert.equal(listCanvasTasks(db, { canvasId }).length, 11);
  assert.equal(canvasTaskSlotUsage(db).held, 0);
  void saved;

  const adapterA = createCanvasFixtureAdapter({ defaultScript: { delayMs: 15 } });
  const adapterB = createCanvasFixtureAdapter({ defaultScript: { delayMs: 15 } });
  const schedulerA = createCanvasScheduler({
    db,
    workerId: 'scheduler-a',
    adapter: adapterA,
    storageRoot,
    pollIntervalMs: 1,
  });
  const schedulerB = createCanvasScheduler({
    db: db2,
    workerId: 'scheduler-b',
    adapter: adapterB,
    storageRoot,
    pollIntervalMs: 1,
  });

  const tickA = await schedulerA.tick();
  assert.equal(tickA.claimed.length, CANVAS_DEFAULT_GLOBAL_TASK_LIMIT);
  assert.equal(canvasTaskSlotUsage(db).held, CANVAS_DEFAULT_GLOBAL_TASK_LIMIT);

  // 第二个实例这时拿不到名额
  const tickB = await schedulerB.tick();
  assert.equal(tickB.claimed.length, 0);
  assert.equal(canvasTaskSlotUsage(db).held, CANVAS_DEFAULT_GLOBAL_TASK_LIMIT);

  // 第 11 个任务仍在排队
  const queued = listCanvasTasks(db, { canvasId, phases: ['queued'] });
  assert.equal(queued.length, 1);

  await schedulerA.drain();
  assert.equal(canvasTaskSlotUsage(db).held, 0);

  // 名额释放后第二个实例可以领取剩下的任务
  const tickB2 = await schedulerB.tick();
  assert.equal(tickB2.claimed.length, 1);
  await schedulerB.drain();

  const finished = listCanvasTasks(db, { canvasId });
  assert.equal(finished.length, 11);
  assert.equal(finished.every((task) => task.phase === 'succeeded'), true);
  // 每个节点只提交一次
  for (let index = 0; index < 11; index += 1) {
    assert.equal(adapterA.submitCountForNode(`g${index}`) + adapterB.submitCountForNode(`g${index}`), 1);
  }
  // 结果都发布到了各自的节点
  const states = listCanvasNodeStates(db, canvasId);
  assert.equal(states.filter((state) => state.currentAssetId).length, 11);

  // 重启恢复：全局名额已满时，过期的远端任务仍可接管原名额，不得被 globalLimit-held 卡死。
  const recoveryTasks = listCanvasTasks(db, { canvasId }).slice(0, 10);
  for (const [index, task] of recoveryTasks.entries()) {
    db.prepare(`UPDATE creative_canvas_tasks
      SET phase = 'polling', providerTaskId = ?, submissionState = 'accepted',
          slotHeld = 1, leaseOwner = 'dead-worker', leaseUntil = '2020-01-01T00:00:00.000Z', fence = 3
      WHERE id = ?`).run(`remote-recovery-${index}`, task.id);
  }
  const recovered = claimCanvasTasks({
    db: db2,
    workerId: 'recovery-worker',
    globalLimit: CANVAS_DEFAULT_GLOBAL_TASK_LIMIT,
    limit: 10,
    now: () => new Date('2026-09-12T00:00:00.000Z'),
  });
  assert.equal(recovered.length, 10);
  assert.equal(recovered.every(({ task }) => task.providerTaskId?.startsWith('remote-recovery-')), true);
  assert.equal(recovered.every(({ task }) => task.slotHeld), true);
  env.dispose();
}

// --- 直接争抢：两个连接交替领取，任何时刻都不超过全局上限 --------------------

{
  const env = await freshDatabase('contention');
  const { db, db2 } = env;
  const canvasId = createCanvas(db, { name: '争抢画布' }).id;
  const nodes: CanvasGraphNode[] = [];
  const edges: CanvasGraphEdge[] = [];
  for (let index = 0; index < 11; index += 1) {
    const assetId = await makeAsset(env, canvasId, `争抢素材${index}.png`);
    nodes.push(material(`m${index}`, assetId), imageNode(`g${index}`, IMAGE_CAP.key));
    edges.push({ id: `e${index}`, source: `m${index}`, target: `g${index}` });
  }
  save(env, canvasId, nodes, edges, 0);
  for (let index = 0; index < 11; index += 1) {
    startCanvasRun({
      db,
      request: { canvasId, mode: 'single', targetNodeId: `g${index}`, requestKey: `race-${index}` },
    });
  }

  let maxHeld = 0;
  for (let round = 0; round < 12; round += 1) {
    claimCanvasTasks({ db, workerId: `race-a-${round}`, limit: 3 });
    maxHeld = Math.max(maxHeld, canvasTaskSlotUsage(db).held);
    claimCanvasTasks({ db: db2, workerId: `race-b-${round}`, limit: 4 });
    maxHeld = Math.max(maxHeld, canvasTaskSlotUsage(db).held);
    assert.ok(maxHeld <= CANVAS_DEFAULT_GLOBAL_TASK_LIMIT, `占用达到 ${maxHeld}`);
    // 累积两轮后释放，继续争抢；期间不得越过全局上限
    if (round % 2 === 1) {
      db.prepare(`UPDATE creative_canvas_tasks SET slotHeld = 0, phase = 'queued' WHERE slotHeld = 1`).run();
    }
  }
  assert.equal(maxHeld, CANVAS_DEFAULT_GLOBAL_TASK_LIMIT);
  env.dispose();
}

// --- 等待输入不占名额；上游完成后才提交下游 ----------------------------------

{
  const env = await freshDatabase('dependency');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '依赖画布' }).id;
  const assetId = await makeAsset(env, canvasId, '依赖素材.png');
  save(env, canvasId, [
    material('m1', assetId),
    imageNode('up', IMAGE_CAP.key, '上游'),
    imageNode('down', IMAGE_CAP.key, '下游'),
  ], [
    { id: 'e1', source: 'm1', target: 'up' },
    { id: 'e2', source: 'up', target: 'down' },
  ], 0);

  const adapter = createCanvasFixtureAdapter({ defaultScript: { delayMs: 1 } });
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'dependency-scheduler',
    adapter,
    storageRoot,
    pollIntervalMs: 1,
  });

  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'branch', startNodeId: 'up', requestKey: 'dependency-run' },
  });
  assert.equal(started.tasks.length, 2);
  const upTask = started.tasks.find((task) => task.nodeId === 'up');
  const downTask = started.tasks.find((task) => task.nodeId === 'down');
  assert.equal(upTask?.phase, 'queued');
  // 等待上游的任务不占名额
  assert.equal(downTask?.phase, 'waiting_input');
  assert.equal(canvasTaskSlotUsage(db).held, 0);

  const first = await scheduler.tick();
  assert.equal(first.claimed.length, 1);
  await scheduler.drain();

  assert.equal(getCanvasTask(db, upTask?.id ?? '')?.phase, 'succeeded');
  const upResult = getCanvasTask(db, upTask?.id ?? '');
  assert.ok(upResult?.outputAssetId);
  // 上游完成后、下一次调度之前，下游仍在等待（本地结果保存才算输入可用）
  assert.equal(getCanvasTask(db, downTask?.id ?? '')?.phase, 'waiting_input');

  // 下一次调度先把绑定任务的产物登记为已解析输入，再让下游排队
  const second = await scheduler.tick();
  assert.deepEqual(second.promoted, [downTask?.id]);
  await scheduler.drain();
  const downFinal = getCanvasTask(db, downTask?.id ?? '');
  assert.equal(downFinal?.phase, 'succeeded');
  const resolved = db.prepare(
    `SELECT resolvedAssetId FROM creative_canvas_task_inputs WHERE taskId = ? AND upstreamTaskId = ?`,
  ).get(downTask?.id, upTask?.id) as { resolvedAssetId: string | null };
  assert.equal(resolved.resolvedAssetId, upResult?.outputAssetId);
  // 下游使用的正是绑定任务的产物
  assert.equal(adapter.submissions.find((entry) => entry.nodeId === 'down')?.inputs[0].assetId, upResult?.outputAssetId);

  // 上游节点后来的当前结果不会改变已经绑定的输入
  const downStates = listCanvasNodeStates(db, canvasId);
  assert.equal(downStates.find((state) => state.nodeId === 'down')?.currentAssetId, downFinal?.outputAssetId);
  assert.equal(downStates.find((state) => state.nodeId === 'up')?.currentAssetId, upResult?.outputAssetId);
  env.dispose();
}

// --- 上游失败只阻塞后代，独立任务继续 ----------------------------------------

{
  const env = await freshDatabase('isolation');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '失败隔离画布' }).id;
  const assetId = await makeAsset(env, canvasId, '隔离素材.png');
  save(env, canvasId, [
    material('m1', assetId),
    imageNode('up', IMAGE_CAP.key, '会失败'),
    imageNode('down', IMAGE_CAP.key, '后代'),
    material('m2', assetId),
    imageNode('independent', IMAGE_CAP.key, '独立'),
  ], [
    { id: 'e1', source: 'm1', target: 'up' },
    { id: 'e2', source: 'up', target: 'down' },
    { id: 'e3', source: 'm2', target: 'independent' },
  ], 0);

  const adapter = createCanvasFixtureAdapter({ defaultScript: { delayMs: 1 } });
  adapter.setScriptForNode('up', { poll: 'fail' });
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'isolation-scheduler',
    adapter,
    storageRoot,
    pollIntervalMs: 1,
  });

  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'branch', startNodeId: 'up', requestKey: 'isolation-run' },
  });
  const independentStarted = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'independent', requestKey: 'independent-run' },
  });
  assert.equal(started.tasks.length, 2);
  assert.equal(independentStarted.tasks.length, 1);

  await scheduler.tick();
  await scheduler.drain();
  await scheduler.tick();
  await scheduler.drain();

  const tasks = listCanvasTasks(db, { canvasId });
  const byNode = new Map(tasks.map((task) => [task.nodeId, task]));
  assert.equal(byNode.get('up')?.phase, 'failed');
  // 后代被阻塞，且不自动改等后来新建的任务
  assert.equal(byNode.get('down')?.phase, 'blocked');
  assert.equal(byNode.get('down')?.errorCode, 'upstream_incomplete');
  // 独立任务照常完成
  assert.equal(byNode.get('independent')?.phase, 'succeeded');
  assert.equal(adapter.submitCountForNode('down'), 0);
  // 失败不占名额
  assert.equal(canvasTaskSlotUsage(db).held, 0);
  env.dispose();
}

// --- 模型名额不足不造成队头阻塞 ----------------------------------------------

{
  // 名额用例只关心领取结果，不需要真实素材交付
  const env = await freshDatabase('quota');
  const { db } = env;
  const canvasId = createCanvas(db, { name: '模型名额画布' }).id;
  const nodes: CanvasGraphNode[] = [];
  const edges: CanvasGraphEdge[] = [];
  for (const [index, modelKey] of [LIMITED_CAP.key, LIMITED_CAP.key, IMAGE_CAP.key, IMAGE_CAP.key].entries()) {
    const assetId = await makeAsset(env, canvasId, `名额素材${index}.png`);
    nodes.push(material(`m${index}`, assetId), imageNode(`g${index}`, modelKey));
    edges.push({ id: `e${index}`, source: `m${index}`, target: `g${index}` });
  }
  save(env, canvasId, nodes, edges, 0);
  for (let index = 0; index < 4; index += 1) {
    startCanvasRun({
      db,
      request: { canvasId, mode: 'single', targetNodeId: `g${index}`, requestKey: `quota-${index}` },
    });
  }

  // 受限模型只有 1 个名额：被它挡住的第 2 个任务要跳过，先跑其他模型
  const claimed = claimCanvasTasks({
    db,
    workerId: 'quota-worker',
    quotaLimits: { [LIMITED_CAP.key]: 1 },
  });
  const claimedNodes = claimed.map(({ task }) => task.nodeId).sort();
  assert.deepEqual(claimedNodes, ['g0', 'g2', 'g3']);
  const usage = canvasTaskSlotUsage(db);
  assert.equal(usage.held, 3);
  assert.equal(usage.byQuotaKey[LIMITED_CAP.key], 1);
  assert.equal(usage.byQuotaKey[IMAGE_CAP.key], 2);
  env.dispose();
}

// --- 下载失败：保留远端身份、补下载不重新生成 ---------------------------------

{
  const env = await freshDatabase('download');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '下载失败画布' }).id;
  const assetId = await makeAsset(env, canvasId, '下载素材.png');
  save(env, canvasId, [material('m1', assetId), imageNode('g1', IMAGE_CAP.key)], [
    { id: 'e1', source: 'm1', target: 'g1' },
  ], 0);

  const adapter = createCanvasFixtureAdapter({ defaultScript: { delayMs: 1, download: 'fail' } });
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'download-scheduler',
    adapter,
    storageRoot,
    pollIntervalMs: 1,
  });
  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'g1', requestKey: 'download-run' },
  });
  const taskId = started.tasks[0].id;
  await scheduler.tick();
  await scheduler.drain();

  const failed = getCanvasTask(db, taskId);
  assert.equal(failed?.phase, 'download_failed');
  assert.equal(failed?.slotHeld, false);
  assert.ok(failed?.providerTaskId);
  assert.equal(failed?.outputAssetId, null);
  assert.equal(adapter.submitCountForNode('g1'), 1);

  // 再次调度不会重新提交（任务不在可领取阶段）
  await scheduler.tick();
  await scheduler.drain();
  assert.equal(adapter.submitCountForNode('g1'), 1);
  assert.equal(getCanvasTask(db, taskId)?.phase, 'download_failed');

  // 节点没有当前结果；下载失败不占全局名额，但仍占用该节点的活跃位置：
  // 远端产物还需要用户补下载或明确取消，不能用「再生成一次」绕过。
  assert.equal(listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === 'g1')?.currentAssetId, null);
  assert.equal(findActiveTaskForCanvasNode(db, canvasId, 'g1')?.phase, 'download_failed');
  const reusedSlot = claimCanvasTasks({ db, workerId: 'after-download-failure' });
  assert.equal(reusedSlot.some(({ task }) => task.nodeId === 'g1'), false);
  env.dispose();
}

// --- 未知响应进入待核查，释放本地 slot 且不自动重发 ---------------------------

{
  const env = await freshDatabase('uncertain');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '待核查画布' }).id;
  const assetId = await makeAsset(env, canvasId, '待核查素材.png');
  save(env, canvasId, [material('m1', assetId), imageNode('g1', IMAGE_CAP.key)], [
    { id: 'e1', source: 'm1', target: 'g1' },
  ], 0);

  const adapter = createCanvasFixtureAdapter({ defaultScript: { delayMs: 1, submit: 'uncertain' } });
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'uncertain-scheduler',
    adapter,
    storageRoot,
    pollIntervalMs: 1,
  });
  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'g1', requestKey: 'uncertain-run' },
  });
  const taskId = started.tasks[0].id;
  await scheduler.tick();
  await scheduler.drain();

  const uncertain = getCanvasTask(db, taskId);
  assert.equal(uncertain?.phase, 'uncertain');
  assert.equal(uncertain?.submissionState, 'maybe_sent');
  // 提交结果不明时保留远端身份，但不继续占本地 worker slot，也绝不自动重发
  assert.equal(uncertain?.slotHeld, false);
  assert.equal(adapter.submitCountForNode('g1'), 1);

  await scheduler.tick();
  await scheduler.drain();
  assert.equal(adapter.submitCountForNode('g1'), 1);
  assert.equal(getCanvasTask(db, taskId)?.phase, 'uncertain');
  env.dispose();
}

// --- 长任务续租：受控时钟推进 61 秒时，第二次 tick 不得接管在飞任务 --------

{
  const env = await freshDatabase('heartbeat');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '长任务续租画布' }).id;
  save(env, canvasId, [imageNode('heartbeat-node', IMAGE_CAP.key, '长任务')], [], 0);

  let clock = new Date('2026-09-12T00:00:00.000Z');
  let resolvePollStarted!: () => void;
  const pollStarted = new Promise<void>((resolve) => { resolvePollStarted = resolve; });
  let resolvePoll!: () => void;
  const pollRelease = new Promise<void>((resolve) => { resolvePoll = resolve; });
  const bytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: '#228844' },
  }).png().toBuffer();
  const adapter: CanvasTaskAdapter = {
    kind: 'heartbeat-test',
    async prepare(): Promise<void> {},
    async submit(): Promise<{ providerTaskId: string }> {
      return { providerTaskId: 'heartbeat-remote' };
    },
    async poll(): Promise<{ status: 'succeeded' }> {
      resolvePollStarted();
      await pollRelease;
      return { status: 'succeeded' };
    },
    async download(): Promise<{ bytes: Buffer; mimeType: string }> {
      return { bytes, mimeType: 'image/png' };
    },
  };
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'heartbeat-worker',
    adapter,
    storageRoot,
    leaseMs: 1_500,
    pollIntervalMs: 0,
    now: () => clock,
    sleep: async () => {},
  });
  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'heartbeat-node', requestKey: 'heartbeat-run' },
  });
  const taskId = started.tasks[0].id;
  const firstTick = await scheduler.tick();
  assert.equal(firstTick.claimed.length, 1);
  const firstFence = getCanvasTask(db, taskId)?.fence;
  assert.ok(firstFence !== undefined);
  await pollStarted;

  // 真正等待一次 heartbeat，让受控 now 写入新的 leaseUntil；不靠 sleep 模拟第二个调度器。
  clock = new Date(clock.getTime() + 61_000);
  await new Promise<void>((resolve) => setTimeout(resolve, 800));
  const beforeSecondTick = getCanvasTask(db, taskId)!;
  assert.equal(beforeSecondTick.fence, firstFence);
  assert.equal(beforeSecondTick.leaseOwner, 'heartbeat-worker');
  assert.equal(new Date(beforeSecondTick.leaseUntil as string).getTime(), clock.getTime() + 1_500);

  const secondTick = await scheduler.tick();
  assert.deepEqual(secondTick.claimed, [], '在飞任务第二次 tick 不得重复领取');
  assert.equal(getCanvasTask(db, taskId)?.fence, firstFence, '续租后 fence 必须保持不变');
  assert.equal(renewCanvasTaskLease(db, {
    taskId,
    fence: firstFence as number,
    workerId: 'heartbeat-worker',
    leaseMs: 1_500,
    now: () => clock,
  }), true, '当前 fence 与 owner 可以续租');
  assert.equal(renewCanvasTaskLease(db, {
    taskId,
    fence: (firstFence as number) - 1,
    workerId: 'heartbeat-worker',
    leaseMs: 1_500,
    now: () => clock,
  }), false, '旧 fence 不得续租');

  resolvePoll();
  await scheduler.drain();
  const finished = getCanvasTask(db, taskId)!;
  assert.equal(finished.phase, 'succeeded');
  assert.equal(finished.slotHeld, false, '任务成功后必须释放名额');
  assert.equal(finished.leaseOwner, null);
  assert.ok(finished.outputAssetId);
  assert.equal(listCanvasNodeStates(db, canvasId).find((state) => state.nodeId === 'heartbeat-node')?.currentAssetId, finished.outputAssetId);
  env.dispose();
}

// --- 模型名额接管：quota=1 时接管已有远端任务不重新计算名额 ---------------

{
  const env = await freshDatabase('quota-takeover');
  const { db, db2 } = env;
  const canvasId = createCanvas(db, { name: '模型名额接管画布' }).id;
  save(env, canvasId, [
    imageNode('quota-first', LIMITED_CAP.key, '已有远端任务'),
    imageNode('quota-second', LIMITED_CAP.key, '排队任务'),
  ], [], 0);
  const first = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'quota-first', requestKey: 'quota-first-run' },
  });
  const second = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'quota-second', requestKey: 'quota-second-run' },
  });
  const firstClaim = claimCanvasTasks({
    db,
    workerId: 'quota-dead-worker',
    limit: 1,
    globalLimit: 1,
    quotaLimits: { [LIMITED_CAP.key]: 1 },
    now: () => new Date('2026-09-12T00:00:00.000Z'),
  });
  assert.equal(firstClaim.length, 1);
  const firstFence = firstClaim[0].fence;
  db.prepare(`
    UPDATE creative_canvas_tasks
       SET phase = 'polling', providerTaskId = ?, submissionState = 'accepted',
           slotHeld = 1, leaseOwner = ?, leaseUntil = ?, fence = ?
     WHERE id = ?
  `).run('quota-remote', 'dead-worker', '2020-01-01T00:00:00.000Z', firstFence, first.tasks[0].id);

  const takeover = claimCanvasTasks({
    db: db2,
    workerId: 'quota-recovery-worker',
    limit: 2,
    globalLimit: 1,
    quotaLimits: { [LIMITED_CAP.key]: 1 },
    now: () => new Date('2026-09-12T00:01:00.000Z'),
  });
  assert.equal(takeover.length, 1, 'quota=1 满额时只应接管已有远端任务');
  assert.equal(takeover[0].task.id, first.tasks[0].id);
  assert.equal(takeover[0].task.providerTaskId, 'quota-remote');
  assert.equal(takeover[0].task.fence, firstFence + 1);
  assert.equal(takeover[0].task.leaseOwner, 'quota-recovery-worker');
  assert.equal(getCanvasTask(db, second.tasks[0].id)?.phase, 'queued');
  assert.equal(getCanvasTask(db, second.tasks[0].id)?.slotHeld, false);
  assert.equal(canvasTaskSlotUsage(db).held, 1, '接管不得新增第二个模型名额');
  env.dispose();
}

// --- v2 并发多变体：同节点 4 变体全部领取、独立 fence、独立发布 ---------------

{
  const env = await freshDatabase('variants');
  const { db, storageRoot } = env;
  const canvasId = createCanvas(db, { name: '多变体画布' }).id;
  save(env, canvasId, [imageNode('vg1', IMAGE_CAP.key, '多变体提示词')], [], 0);

  const adapter = createCanvasFixtureAdapter({ defaultScript: { delayMs: 5 } });
  const scheduler = createCanvasScheduler({
    db,
    workerId: 'variant-worker',
    adapter,
    storageRoot,
    pollIntervalMs: 1,
  });

  const started = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'vg1', variantCount: 4, requestKey: 'variant-run' },
  });
  assert.equal(started.tasks.length, 4);
  assert.equal(new Set(started.tasks.map((task) => task.id)).size, 4, '多变体必须是独立任务行');

  // 同节点 4 个变体全部领取：v1 的「每节点单活跃任务」约束不得残留
  const tick = await scheduler.tick();
  assert.equal(tick.claimed.length, 4);
  assert.equal(new Set(tick.claimed).size, 4);
  const claimedTasks = tick.claimed.map((taskId) => getCanvasTask(db, taskId));
  assert.equal(claimedTasks.every((task) => task?.nodeId === 'vg1'), true);
  // 每个变体独立 fence（fence 是行级计数器：各自领取时独立 0→1，不共享节点计数）
  const fences = claimedTasks.map((task) => task?.fence);
  assert.deepEqual(fences, [1, 1, 1, 1], '每个变体领取后 fence 应各自独立从 0 递增到 1');
  assert.equal(canvasTaskSlotUsage(db).held, 4);

  await scheduler.drain();
  const finished = listCanvasTasks(db, { canvasId });
  assert.equal(finished.length, 4);
  assert.equal(finished.every((task) => task.phase === 'succeeded'), true);
  assert.equal(adapter.submitCountForNode('vg1'), 4, '每个变体独立提交一次');
  assert.equal(canvasTaskSlotUsage(db).held, 0);

  // 全部变体完成后 activeTaskId 清空、名额释放
  const state = listCanvasNodeStates(db, canvasId).find((row) => row.nodeId === 'vg1');
  assert.ok(state);
  assert.equal(state.activeTaskId, null);
  // 主结果是最后完成者：必属于 4 个变体产物之一
  const outputs = finished.flatMap((task) => (task.outputAssetId ? [task.outputAssetId] : []));
  assert.equal(outputs.length, 4, '4 个变体都应有产物');
  assert.ok(outputs.includes(state.currentAssetId ?? ''), '主结果必属于 4 个变体产物之一');

  // 候选投影：4 个变体产物全部出现在该节点的候选列表里
  const candidates = listCanvasNodeCandidates(db, canvasId);
  assert.equal(candidates.length, 4);
  assert.equal(new Set(candidates.map((candidate) => candidate.assetId)).size, 4);
  assert.equal(candidates.every((candidate) => outputs.includes(candidate.assetId)), true);

  // 追加 2 个变体：不重新领取已终态任务，只提交新增
  const appended = startCanvasRun({
    db,
    request: { canvasId, mode: 'single', targetNodeId: 'vg1', variantCount: 2, requestKey: 'variant-append' },
  });
  assert.equal(appended.tasks.length, 2);
  const appendTick = await scheduler.tick();
  assert.equal(appendTick.claimed.length, 2);
  await scheduler.drain();
  assert.equal(adapter.submitCountForNode('vg1'), 6);
  assert.equal(listCanvasNodeCandidates(db, canvasId).length, 6);
  env.dispose();
}

fs.rmSync(root, { recursive: true, force: true });
console.log('creative-canvas-scheduler.test.ts 通过');
