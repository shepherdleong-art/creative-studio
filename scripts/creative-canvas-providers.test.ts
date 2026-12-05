import { planCanvasRun } from '../lib/creative-canvas/planner.ts';
import { requireCanvasDraftSource } from '../lib/creative-canvas/video-metadata.ts';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { ensureCreativeCanvasSchemaReady } from '../lib/creative-canvas/schema.ts';
import { clearCanvasCapabilities, registerCanvasCapability } from '../lib/creative-canvas/capabilities.ts';
import { COMPANY_CANVAS_CAPABILITIES, COMPANY_CANVAS_KLING_3_0_CAPABILITY, COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY } from '../lib/creative-canvas/adapters/company-capabilities.ts';
import { configuredCanvasVideos } from '../lib/creative-canvas/adapters/configured-videos.ts';
import { QINIU_KLING_4_MODEL, QINIU_KLING_4_PROVIDER_ID } from '../lib/company-qiniu-kling-4.ts';
import { createCanvasExecutorAdapter } from '../lib/creative-canvas/adapters/index.ts';
import { registerExternalCanvasCapabilities } from '../lib/creative-canvas/adapters/external-capabilities.ts';
import { ensureCanvasCapabilitiesRegistered } from '../lib/creative-canvas/capabilities-bootstrap.ts';
import { createDefaultCanvasDeliverer, type CanvasMediaDeliverer } from '../lib/creative-canvas/adapters/media-delivery.ts';
import { canvasStorageRoot, importCanvasAsset } from '../lib/creative-canvas/assets.ts';
import { createCanvas, saveCanvasGraph, listCanvasNodeCandidates } from '../lib/creative-canvas/repository.ts';
import { startCanvasRun } from '../lib/creative-canvas/runs.ts';
import { runCanvasTask } from '../lib/creative-canvas/runner.ts';
import { claimCanvasTasks, getCanvasTask, listCanvasTasks } from '../lib/creative-canvas/tasks.ts';
import { snapCompanyVideoSize, companyVideoCapsForModel } from '../lib/company-gateway-size.ts';
import type { CanvasGenerationMode, CanvasGraphEdge, CanvasGraphNode, CanvasMediaKind } from '../lib/creative-canvas/types.ts';

/**
 * T4：公司模型的画布请求捕获。
 *
 * 用本地 HTTP 上游捕获真实请求体，断言「应用构造了预期请求」，并验证
 * 缺能力、缺 COS、非法组合、中止信号这些情况下**生成 POST 为零**。
 * 这不证明公司网关继续转发了所有字段——那需要 P7 的真实样本。
 */

process.env.CREATIVE_STUDIO_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-providers-'));
process.env.CREATIVE_STUDIO_CANVAS_EXECUTOR = 'company';
process.env.CREATIVE_STUDIO_CANVAS_TEST_ROOT = '1';

const root = process.env.CREATIVE_STUDIO_DATA_ROOT;
const storageRoot = canvasStorageRoot(root);
const db = new Database(path.join(root, 'workbench.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// 画布模块只建自己的表；供应商路由表属于核心库，这里按 lib/db.ts 的定义补最小结构。
db.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    baseUrl TEXT NOT NULL,
    apiKeyEnv TEXT NOT NULL DEFAULT '',
    apiKey TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT 'gpt-image-2',
    type TEXT NOT NULL DEFAULT 'openai-compatible',
    enabled INTEGER NOT NULL DEFAULT 1,
    defaultCostPerImage REAL
  );
  CREATE TABLE IF NOT EXISTS video_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    baseUrlEnv TEXT NOT NULL,
    apiKeyEnv TEXT NOT NULL,
    modelEnv TEXT NOT NULL,
    defaultModel TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    defaultDurationSec INTEGER NOT NULL DEFAULT 5,
    defaultCostPerVideo REAL,
    baseUrl TEXT NOT NULL DEFAULT '',
    apiKey TEXT NOT NULL DEFAULT '',
    accessKey TEXT NOT NULL DEFAULT '',
    secretKey TEXT NOT NULL DEFAULT ''
  );
`);
const migrated = await ensureCreativeCanvasSchemaReady({ db, backupRoot: path.join(root, 'backups') });
assert.equal(migrated.state, 'ready');

// --- 本地捕获上游 -------------------------------------------------------------

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
  authorization: string | undefined;
}

const captured: CapturedRequest[] = [];
const resultPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#3d6b8f' } }).png().toBuffer();
const resultMp4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom', 'latin1'),
  Buffer.alloc(128, 5),
]);

let rejectFinal = false;
const arkResponses = new Map<string, Record<string, unknown>>();
const companyArkResponses = new Map<string, Record<string, unknown>>();
const server = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    captured.push({
      method: request.method ?? '',
      url: request.url ?? '',
      body,
      authorization: request.headers.authorization,
    });
    if (request.method === 'POST' && request.url === '/v1/videos') {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed.content)) {
        const id = `company-ark-${companyArkResponses.size + 1}`;
        // 真实公司网关把响应重写成自有包装：不回显请求体（无 draft/content 回显），
        // 只有 id/model/status/created_at —— 测试必须模拟这个形态，否则测不出对 draft 回显的依赖。
        companyArkResponses.set(id, { id, model: parsed.model, status: 'queued', created_at: Math.floor(Date.now() / 1000) });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id, status: 'queued' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'gateway-task-1', status: 'queued' }));
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: `![result](data:image/png;base64,${resultPng.toString('base64')})` } }] }));
      return;
    }
    // 外部图片供应商：OpenAI 风格同步出图
    if (request.method === 'POST' && (request.url === '/v1/images/generations' || request.url === '/v1/images/edits')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      const seedream = request.url === '/v1/images/generations'
        && ['doubao-seedream-5-0-pro-image', 'doubao-seedream-5-5-261028'].includes(JSON.parse(body).model);
      response.end(JSON.stringify({ created: 1, data: [seedream ? { url: '/files/result' } : { b64_json: resultPng.toString('base64') }] }));
      return;
    }
    // 方舟直连：文生／图生视频的任务创建与查询
    if (request.method === 'POST' && request.url === '/contents/generations/tasks') {
      if (rejectFinal && JSON.parse(body).content?.[0]?.type === 'draft_task') { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":"invalid draft"}'); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      const id = `ark-task-${arkResponses.size + 1}`;
      arkResponses.set(id, { ...JSON.parse(body), created_at: Math.floor(Date.now() / 1000) });
      response.end(JSON.stringify({ id }));
      return;
    }
    if (request.method === 'GET' && /^\/contents\/generations\/tasks\/[^/]+$/.test(request.url ?? '')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: request.url!.split('/').at(-1),
        ...arkResponses.get(request.url!.split('/').at(-1)!),
        status: 'succeeded',
        content: { video_url: `http://127.0.0.1:${port}/files/result`, last_frame_url: `http://127.0.0.1:${port}/files/tail` },
      }));
      return;
    }
    if (request.method === 'GET' && /^\/v1\/videos\/[^/]+$/.test(request.url ?? '')) {
      const companyArk = companyArkResponses.get(request.url!.split('/').at(-1)!);
      if (companyArk) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ...companyArk, status: 'completed',
          content: { video_url: `http://127.0.0.1:${port}/files/result`, last_frame_url: `http://127.0.0.1:${port}/files/tail` },
        }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: 'gateway-task-1',
        status: 'completed',
        metadata: { url: `http://127.0.0.1:${port}/files/result` },
      }));
      return;
    }
    if (request.method === 'GET' && request.url === '/files/tail') { response.writeHead(200, { 'content-type': 'image/png' }); response.end(resultPng); return; }
    if (request.method === 'GET' && request.url === '/files/result') {
      const isImage = (request.headers.authorization ?? '').includes('image-key');
      response.writeHead(200, { 'content-type': isImage ? 'image/png' : 'video/mp4' });
      response.end(isImage ? resultPng : resultMp4);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":{"message":"not found"}}');
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address === 'object');
const port = address.port;
const baseUrl = `http://127.0.0.1:${port}`;

// --- 供应商路由与能力 ---------------------------------------------------------

const insertVideoProvider = db.prepare(`
  INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
  VALUES (?, ?, 'openai-video', '', '', '', ?, 1, 5, ?, ?, '', '')
`);
insertVideoProvider.run('company-qiniuyun-kling-3-0', '公司七牛可灵 3.0', 'qiniuyun/kling-3.0', baseUrl, 'video-key');
insertVideoProvider.run('company-seedance-2-5', '公司即梦 Seedance 2.5', 'doubao-seedance-2-5-260628', baseUrl, 'video-key');
insertVideoProvider.run('company-seedance-2-0-fast', '公司即梦 Fast', 'doubao-seedance-2-0-fast-260128', baseUrl, 'video-key');
insertVideoProvider.run('company-kling-3-0', '公司可灵 3.0', 'kling-3.0', baseUrl, 'video-key');
db.prepare(`
  INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled)
  VALUES ('company-gateway-image2-medium', '公司网关 image2-medium', ?, '', 'image-key', 'image2-medium', 'gateway-task-image', 1)
`).run(baseUrl);

clearCanvasCapabilities();
for (const capability of COMPANY_CANVAS_CAPABILITIES) registerCanvasCapability(capability);

/** 测试交付：不访问真实 COS，按「角色 + 落盘文件名」给出可断言的假签名地址。 */
const fakeDeliverer: CanvasMediaDeliverer = {
  name: 'test-fake',
  async deliver(request) {
    return `https://cos.test/${request.role}/${path.basename(request.absolutePath)}?sign=fake`;
  },
};

function expectedRef(assetId: string, role: string): string {
  const row = db.prepare(
    `SELECT relativePath FROM creative_canvas_assets WHERE id = ?`,
  ).get(assetId) as { relativePath: string };
  return `https://cos.test/${role}/${path.basename(row.relativePath)}?sign=fake`;
}

function companyAdapter(deliverer: CanvasMediaDeliverer = fakeDeliverer) {
  // 用真实执行器入口：它会按能力表的 providerKind 在公司／外部适配器之间分流
  return createCanvasExecutorAdapter({ db, storageRoot }, { deliverer });
}

// --- 画布与素材 ---------------------------------------------------------------

const canvas = createCanvas(db, { name: '公司通道请求捕获' });

async function makeAsset(name: string, kind: 'image' | 'video' = 'image'): Promise<string> {
  // 每份素材内容不同：内容哈希去重会把完全相同的文件合并成同一资产
  const seed = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  let data = kind === 'image'
    ? await sharp({
      create: {
        width: 480,
        height: 640,
        channels: 3,
        background: { r: seed % 200, g: (seed * 3) % 200, b: (seed * 7) % 200 },
      },
    }).png().toBuffer()
    : Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64, seed % 251)]);
  if (kind === 'video') {
    const sample = path.join(root, `video-fixture-${seed}.mp4`);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', `color=c=0x${seed.toString(16).padStart(6,'0').slice(-6)}:s=640x640:r=24`, '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sample]);
    data = fs.readFileSync(sample);
  }
  const asset = await importCanvasAsset({
    db,
    canvasId: canvas.id,
    storageRoot,
    filename: name,
    mimeType: kind === 'image' ? 'image/png' : 'video/mp4',
    data,
  });
  return asset.id;
}

const firstFrameAsset = await makeAsset('首帧.png');
const lastFrameAsset = await makeAsset('尾帧.png');
const extraRefAsset = await makeAsset('参考.png');
const videoRefAsset = await makeAsset('参考视频.mp4', 'video');

function material(id: string, assetId: string, mediaKind: CanvasMediaKind = 'image'): CanvasGraphNode {
  return { id, kind: 'material', position: { x: 0, y: 0 }, data: { title: id, assetId, mediaKind } };
}

function videoNode(
  id: string,
  modelKey: string,
  parameters: Record<string, string | number | boolean> = {},
  generationMode: CanvasGenerationMode = 'image-to-video',
): CanvasGraphNode {
  return {
    id,
    kind: 'video-generation',
    position: { x: 400, y: 0 },
    data: {
      title: id,
      modelKey,
      generationMode,
      prompt: '让镜头缓慢推进',
      parameters,
      references: [],
      referenceLabelCounter: 0,
    },
  };
}

function imageNode(id: string, modelKey: string, parameters: Record<string, string | number | boolean> = {}, generationMode: CanvasGenerationMode = 'image-to-image'): CanvasGraphNode {
  return {
    id,
    kind: 'image-generation',
    position: { x: 400, y: 0 },
    data: {
      title: id,
      modelKey,
      generationMode,
      prompt: '把产品放到明亮的客厅里',
      parameters,
      references: [],
      referenceLabelCounter: 0,
    },
  };
}

function save(nodes: CanvasGraphNode[], edges: CanvasGraphEdge[]) {
  return saveCanvasGraph({
    db,
    canvasId: canvas.id,
    expectedGraphRevision: currentRevision(),
    graph: { schemaVersion: 1, nodes, edges },
  });
}

function edge(id: string, source: string, target: string): CanvasGraphEdge {
  return { id, source, target };
}

function currentRevision(): number {
  const row = db.prepare(`SELECT graphRevision FROM creative_canvases WHERE id = ?`).get(canvas.id) as { graphRevision: number };
  return Number(row.graphRevision);
}

/** 走真实 planner → 幂等创建 → 领取 → 执行器，返回本次任务的提交计数。 */
async function runOnce(
  targetNodeId: string,
  adapter = companyAdapter(),
  options: { signal?: AbortSignal } = {},
): Promise<{
  body: Record<string, unknown> | null;
  posts: number;
  phase: string;
  errorCode: string | null;
  errorMessage: string | null;
}> {
  const before = captured.filter((entry) => entry.method === 'POST').length;
  startCanvasRun({
    db,
    request: {
      canvasId: canvas.id,
      mode: 'single',
      targetNodeId,
      requestKey: `req-${crypto.randomUUID()}`,
    },
  });
  const claimed = claimCanvasTasks({ db, workerId: 't4-worker', limit: 1 });
  assert.equal(claimed.length, 1, '任务应能被领取');
  const { task, fence } = claimed[0];
  assert.equal(task.nodeId, targetNodeId, '领取到的必须是本次目标节点的任务');
  await runCanvasTask({
    db,
    taskId: task.id,
    adapter,
    workerId: 't4-worker',
    fence,
    storageRoot,
    pollIntervalMs: 1,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const posts = captured.filter((entry) => entry.method === 'POST').length - before;
  const post = captured.filter((entry) => entry.method === 'POST')[captured.filter((entry) => entry.method === 'POST').length - 1];
  const settled = getCanvasTask(db, task.id);
  return {
    body: posts > 0 ? JSON.parse(post.body) as Record<string, unknown> : null,
    posts,
    phase: settled?.phase ?? 'unknown',
    errorCode: settled?.errorCode ?? null,
    errorMessage: settled?.errorMessage ?? null,
  };
}

// --- 1. 七牛可灵 3.0：首帧 images[0] + 尾帧 end_image_url ----------------------

{
  const saved = save([
    material('m-first', firstFrameAsset),
    material('m-last', lastFrameAsset),
    videoNode('v-qiniu', COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY.key, { durationSec: 6, multiShot: false }),
  ], [
    { id: 'e1', source: 'm-first', target: 'v-qiniu' },
    { id: 'e2', source: 'm-last', target: 'v-qiniu' },
  ]);
  // 角色改成首帧／尾帧，模拟用户在节点里显式标注用途
  const graph = saved.graph;
  const node = graph.nodes.find((candidate) => candidate.id === 'v-qiniu');
  assert.ok(node && node.kind === 'video-generation');
  node.data.references = node.data.references.map((slot) => ({
    ...slot,
    role: slot.sourceNodeId === 'm-first' ? 'first-frame' : 'last-frame',
  }));
  saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: saved.graphRevision, graph });

  const result = await runOnce('v-qiniu');
  assert.equal(result.posts, 1, '已映射组合必须恰好一次 POST');
  assert.equal(result.phase, 'succeeded');
  const body = result.body;
  assert.ok(body);
  assert.equal(body.model, 'qiniuyun/kling-3.0');
  assert.equal(body.mode, 'pro');
  assert.equal(body.generate_audio, true);
  assert.equal(body.multi_shot, false, '关闭智能分镜必须显式传 false');
  assert.equal(body.shot_type, undefined);
  assert.equal(body.seconds, '6');
  assert.equal(body.end_image_url, expectedRef(lastFrameAsset, 'last-frame'));
  assert.deepEqual(body.images, [expectedRef(firstFrameAsset, 'first-frame')]);
  assert.equal(body.LastFrameUrl, undefined, '七牛不使用腾讯 LastFrameUrl');
  // 1K 名义尺寸按首帧比例吸附（3:4）
  const expectedSize = snapCompanyVideoSize(24, 32, companyVideoCapsForModel('qiniuyun/kling-3.0')!);
  assert.equal(body.size, expectedSize);
  assert.match(String(body.size), /^\d+x\d+$/);
  assert.equal(body.response_format, undefined, '七牛渠道不发 response_format');

  // 每张参考图都走了 COS 预签名交付
  const delivererCalls = captured.filter((entry) => entry.url.startsWith('/files/'));
  void delivererCalls;

  // 开启智能分镜时，上游只接受 intelligence / customize，拒绝 intelligent。
  node.data.parameters.multiShot = true;
  saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: currentRevision(), graph });
  const multiShotResult = await runOnce('v-qiniu');
  assert.equal(multiShotResult.posts, 1);
  assert.equal(multiShotResult.phase, 'succeeded');
  assert.equal(multiShotResult.body?.multi_shot, true);
  assert.equal(multiShotResult.body?.shot_type, 'intelligence');
}

{
  insertVideoProvider.run(QINIU_KLING_4_PROVIDER_ID, '公司七牛可灵 4.0', QINIU_KLING_4_MODEL, 'https://fixture.invalid', 'fixture-key');
  const capability = configuredCanvasVideos(db).find((model) => model.key === QINIU_KLING_4_PROVIDER_ID);
  assert.ok(capability);
  registerCanvasCapability(capability);
  save([
    material('m-first', firstFrameAsset),
    material('m-last', lastFrameAsset),
    videoNode('v-kling4', capability.key, { durationSec: 3 }),
  ], [edge('e-first', 'm-first', 'v-kling4'), edge('e-last', 'm-last', 'v-kling4')]);
  let deliveries = 0;
  const result = await runOnce('v-kling4', companyAdapter({
    name: 'blocked-transport',
    async deliver() {
      deliveries++;
      throw new Error('unexpected delivery');
    },
  }));
  assert.match(result.errorMessage ?? '', /必须通过本机 LiteLLM 地址/);
  assert.equal(deliveries, 0, '公司尾帧必须在交付素材前拒绝非回环网关');
  assert.equal(result.posts, 0);
  for (const mode of ['reference-to-video', 'image-to-video'] as const) {
    const key = mode === 'reference-to-video' ? 'aspectRatio' : 'frameAspectRatio';
    for (const ratio of ['3:4', '1:1']) {
      const node = videoNode('portrait-plan', capability.key, { resolution: '720p', durationSec: '8', [key]: ratio }, mode);
      save([material('ref', firstFrameAsset), node], [edge('ref-edge', 'ref', node.id)]);
      const result = planCanvasRun(db, { canvasId: canvas.id, mode: 'single', targetNodeId: node.id, requestKey: 'portrait-plan' });
      assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.problems));
      assert.equal(result.plan.tasks[0].parameters.resolution, ratio === '3:4' ? '1080p' : '720p');
      assert.equal(result.plan.tasks[0].parameters.durationSec, '8');
    }
  }

  // 文生不走素材交付，三个精确通道各走自己的输出字段。
  db.prepare('UPDATE video_providers SET baseUrl = ? WHERE id = ?').run(baseUrl, QINIU_KLING_4_PROVIDER_ID);
  const textVideoAdapter = companyAdapter({
    name: 'text-only',
    async deliver() { throw new Error('文生视频不应交付素材'); },
  });
  const textVideoCases: Array<{
    key: string; modelAlias: string;
    parameters: Record<string, string | number | boolean>;
    output: Record<string, unknown>;
  }> = [
    {
      ...capability,
      parameters: { durationSec: 18, resolution: '1080p', textAspectRatio: '9:16' },
      output: { duration: 18, seconds: '18', resolution: '1080p', aspect_ratio: '9:16' },
    },
    {
      ...COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY,
      parameters: { durationSec: 6, textAspectRatio: '1:1' },
      output: { duration: '6', seconds: '6', mode: 'pro', generate_audio: true, multi_shot: false, aspect_ratio: '1:1' },
    },
    {
      ...COMPANY_CANVAS_KLING_3_0_CAPABILITY,
      parameters: { durationSec: 8, aspectRatio: '9:16' },
      output: { seconds: '8', response_format: 'mp4', OutputConfig: { Duration: 8, Resolution: '1080P', AspectRatio: '9:16' } },
    },
  ];
  for (const { key, modelAlias, parameters, output } of textVideoCases) {
    const node = videoNode('kling-text', key, parameters, 'text-to-video');
    save([node], []);
    const result = await runOnce(node.id, textVideoAdapter);
    assert.equal(result.phase, 'succeeded', result.errorMessage ?? '');
    assert.equal(result.posts, 1);
    assert.deepEqual(result.body, { model: modelAlias, prompt: '让镜头缓慢推进', ...output });
  }
  const textNode = videoNode('invalid-kling-text', capability.key, {}, 'text-to-video');
  assert.ok(textNode.kind === 'video-generation');
  save([material('text-ref', firstFrameAsset), textNode], [edge('text-edge', 'text-ref', textNode.id)]);
  const request = { canvasId: canvas.id, mode: 'single', targetNodeId: textNode.id, requestKey: textNode.id } as const;
  const withMedia = planCanvasRun(db, request);
  assert.equal(withMedia.ok, false);
  if (!withMedia.ok) assert.ok(withMedia.problems.some(problem => /输入类型/.test(problem.message)));
  textNode.data.prompt = '  ';
  save([textNode], []);
  const empty = planCanvasRun(db, request);
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.ok(empty.problems.some(problem => /提示词/.test(problem.message)));
}

// --- 2. Seedance 2.5：双图参考 + 1080p size -----------------------------------

{
  const saved = save([
    material('m-a', firstFrameAsset),
    material('m-b', lastFrameAsset),
    videoNode('v-seedance', 'company-seedance-2-5', { durationSec: 5 }),
  ], [
    { id: 'e1', source: 'm-a', target: 'v-seedance' },
    { id: 'e2', source: 'm-b', target: 'v-seedance' },
  ]);
  void saved;
  const result = await runOnce('v-seedance');
  const body = result.body;
  assert.ok(body);
  assert.equal(result.posts, 1);
  assert.equal(body.model, 'doubao-seedance-2-5-260628');
  assert.equal(Array.isArray(body.images), true);
  assert.equal((body.images as string[]).length, 2, '双图按参考图模式提交');
  assert.equal(body.LastFrameUrl, undefined);
  assert.equal(body.end_image_url, undefined, '2.5 双图不声明严格首尾帧锚定');
  assert.equal(body.seconds, '5');
  const expectedSize = snapCompanyVideoSize(24, 32, companyVideoCapsForModel('doubao-seedance-2-5-260628')!);
  assert.equal(body.size, expectedSize, '2.5 固定送 1080p 像素表里的 size');
  assert.match(String(body.size), /1080|1920|1664|1248/);
}

// main 整合：公司 2.5 的 30 秒与 Fast 的固定 720p 使用共享规则。
{
  save([videoNode('v-company-30', 'company-seedance-2-5', { durationSec: 30, aspectRatio: '9:16' })], []);
  const result = await runOnce('v-company-30');
  assert.equal(result.posts, 1);
  assert.equal(result.body?.seconds, '30');
}
{
  save([material('m-fast', firstFrameAsset), videoNode('v-fast-legacy', 'company-seedance-2-0-fast', { durationSec: 5, resolution: 'gateway-default' })], [
    { id: 'fast-ref', source: 'm-fast', target: 'v-fast-legacy' },
  ]);
  const result = await runOnce('v-fast-legacy');
  assert.equal(result.posts, 1, result.errorMessage ?? undefined);
  assert.equal(result.body?.size, '834x1112', '旧 Fast 节点按 3:4 的方舟 720p 表交付');
}

// --- 3. 文生视频：不伪造首帧 ---------------------------------------------------

{
  save([videoNode('v-t2v', 'company-seedance-2-5', { durationSec: 5, aspectRatio: '9:16' })], []);
  const result = await runOnce('v-t2v');
  const body = result.body;
  assert.ok(body, `文生视频应发出一次 POST，实际 phase=${result.phase} error=${result.errorCode}/${result.errorMessage}`);
  assert.equal(result.posts, 1);
  assert.equal(body.images, undefined, '纯文本不发送占位首帧');
  assert.equal(body.size, snapCompanyVideoSize(9, 16, companyVideoCapsForModel('doubao-seedance-2-5-260628')!));
}

// --- 4. 图片：无图输入与多参考顺序 --------------------------------------------

{
  save([imageNode('i-t2i', 'company-image2-medium', { aspectRatio: '3:4', resolution: '2K' })], []);
  const result = await runOnce('i-t2i');
  const body = result.body;
  assert.ok(body, `文生图应发出一次 POST，实际 phase=${result.phase} error=${result.errorCode}/${result.errorMessage}`);
  assert.equal(result.posts, 1);
  assert.equal(body.images, undefined, '文生图不伪造底图');
  assert.equal(body.response_format, 'jpeg', 'image2 渠道沿用历史验证过的 jpeg（qiniuyun 才用 png）');
  assert.match(String(body.size), /^\d+x\d+$/);
}

{
  save([
    material('m-1', firstFrameAsset),
    material('m-2', lastFrameAsset),
    material('m-3', extraRefAsset),
    imageNode('i-multi', 'company-image2-medium', { aspectRatio: '1:1', resolution: '2K' }),
  ], [
    { id: 'e1', source: 'm-1', target: 'i-multi' },
    { id: 'e2', source: 'm-2', target: 'i-multi' },
    { id: 'e3', source: 'm-3', target: 'i-multi' },
  ]);
  const result = await runOnce('i-multi');
  const body = result.body;
  assert.ok(body);
  assert.equal(result.posts, 1);
  assert.deepEqual(body.images, [
    expectedRef(firstFrameAsset, 'subject'),
    expectedRef(lastFrameAsset, 'subject'),
    expectedRef(extraRefAsset, 'subject'),
  ], '参考顺序与节点内顺序一致');
}

// --- 5. 未知能力 / 非法组合：POST 为零 ----------------------------------------

{
  const postsBefore = captured.filter((entry) => entry.method === 'POST').length;
  save([videoNode('v-unknown', 'ghost-model', { durationSec: 5 })], []);
  assert.throws(
    () => startCanvasRun({
      db,
      request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-unknown', requestKey: `req-${crypto.randomUUID()}` },
    }),
    (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
  );
  assert.equal(captured.filter((entry) => entry.method === 'POST').length, postsBefore, '能力未开放时 POST 必须为零');
}

{
  const postsBefore = captured.filter((entry) => entry.method === 'POST').length;
  // 参考视频接到不接受视频输入的模型上：能力校验应在提交前拦下
  save([
    material('m-video', videoRefAsset, 'video'),
    videoNode('v-badref', 'company-seedance-2-5', { durationSec: 5 }),
  ], [{ id: 'e1', source: 'm-video', target: 'v-badref' }]);
  assert.throws(
    () => startCanvasRun({
      db,
      request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-badref', requestKey: `req-${crypto.randomUUID()}` },
    }),
    (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
  );
  assert.equal(captured.filter((entry) => entry.method === 'POST').length, postsBefore, '非法组合 POST 必须为零');
}

// --- 6. 缺 COS 的七牛渠道：fail closed ----------------------------------------

{
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('CREATIVE_STUDIO_COS_')) delete process.env[key];
  }
  save([
    material('m-first2', firstFrameAsset),
    videoNode('v-nocos', COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY.key, { durationSec: 6, multiShot: false }),
  ], [{ id: 'e1', source: 'm-first2', target: 'v-nocos' }]);

  const result = await runOnce('v-nocos', companyAdapter(createDefaultCanvasDeliverer()));
  assert.equal(result.posts, 0, '缺 COS 时七牛渠道必须在 POST 前结束');
  assert.equal(result.phase, 'failed');
  const task = listCanvasTasks(db, { canvasId: canvas.id })[0];
  assert.equal(task.errorCode, 'cos_not_configured');
}

// --- 7. 停机信号：已中止时不得发出生成 POST ----------------------------------

{
  save([
    material('m-first3', firstFrameAsset),
    videoNode('v-abort', 'company-seedance-2-5', { durationSec: 5 }),
  ], [{ id: 'e1', source: 'm-first3', target: 'v-abort' }]);

  const controller = new AbortController();
  controller.abort();
  const result = await runOnce('v-abort', companyAdapter(), { signal: controller.signal });
  assert.equal(result.posts, 0, '已中止的信号不得发出生成 POST');
  // 中止发生在提交之前，任务不算已提交：保守进入待核查还是失败，取决于中止时机，
  // 这里只要求「没有生成 POST」这一条硬结论。
  assert.ok(['uncertain', 'failed', 'queued'].includes(result.phase), `实际阶段 ${result.phase}`);
}

// --- 8. 外部（非公司）供应商：同一条画布链路也能用真实 HTTP 跑通 --------------

{
  // 外部网关：库里有行、有 Key、指向可达地址即可；不需要公司内网
  db.prepare(`
    INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled)
    VALUES ('external-image-test', '外部测试图片', ?, '', 'image-key-ext', 'ext/image-1', 'gateway-task-image', 1)
  `).run(baseUrl);
  registerCanvasCapability({
    key: 'external-image-1',
    displayName: '外部图片模型（本地假上游）',
    providerKind: 'external',
    providerIdentity: 'external-image-test',
    modelAlias: 'ext/image-1',
    mediaKind: 'image',
    modes: ['text-to-image', 'image-to-image'],
    inputs: [
      { kind: 'image', roles: ['subject', 'reference'], min: 0, max: 3 },
      { kind: 'text', roles: ['reference'], min: 0, max: 1 },
    ],
    parameters: [
      { key: 'aspectRatio', label: '比例', type: 'enum', options: ['1:1', '3:4'], default: '1:1' },
      { key: 'resolution', label: '清晰度', type: 'enum', options: ['1K', '2K'], default: '2K' },
    ],
    cancellation: false,
    evidence: 'candidate',
    evidenceNote: '本地假上游，仅用于验证画布的外部供应商通道；不代表任何真实模型。',
  });

  save([imageNode('i-ext', 'external-image-1', { aspectRatio: '1:1', resolution: '2K' })], []);
  const result = await runOnce('i-ext');
  assert.equal(result.posts, 1, '外部供应商应恰好一次 POST');
  assert.equal(result.phase, 'succeeded', `外部供应商链路应走通：${result.errorCode}/${result.errorMessage}`);
  const body = result.body;
  assert.ok(body);
  assert.equal(body.model, 'ext/image-1');
  assert.equal(body.images, undefined, '文生图不伪造底图');
  assert.equal(body.response_format, undefined, '不替外部网关决定输出格式');
  assert.match(String(body.size), /^\d+x\d+$/);

  // 认证头用的是该外部供应商自己的 Key，而不是公司占位 Key
  const post = captured.filter((entry) => entry.method === 'POST').at(-1);
  assert.equal(post?.authorization, 'Bearer image-key-ext');

  // 产物真实落盘、可下载、可发布到节点
  const task = listCanvasTasks(db, { canvasId: canvas.id })[0];
  assert.ok(task.outputAssetId, '外部链路也要登记本地产物');
  const assetRow = db.prepare(`SELECT mediaKind, byteSize FROM creative_canvas_assets WHERE id = ?`).get(task.outputAssetId) as { mediaKind: string; byteSize: number };
  assert.equal(assetRow.mediaKind, 'image');
  assert.ok(assetRow.byteSize > 0);
  const state = db.prepare(
    `SELECT currentAssetId FROM creative_canvas_node_states WHERE canvasId = ? AND nodeId = 'i-ext'`,
  ).get(canvas.id) as { currentAssetId: string | null };
  assert.equal(state.currentAssetId, task.outputAssetId, '结果应发布到原节点');
}

// --- 9. 外部视频供应商的文生视频：content 只有文本项，不塞占位首帧 ------------

{
  // 方舟直连协议：POST /contents/generations/tasks，content 是类型数组
  db.prepare(`
    INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
    VALUES ('jimeng-test', '即梦直连（测试）', 'jimeng', '', '', '', 'doubao-seedance-2-0-260128', 1, 5, ?, 'ark-key', '', '')
  `).run(baseUrl);
  registerCanvasCapability({
    key: 'external-jimeng-test',
    displayName: '即梦直连（本地假上游）',
    providerKind: 'external',
    providerIdentity: 'jimeng-test',
    modelAlias: 'doubao-seedance-2-0-260128',
    mediaKind: 'video',
    modes: ['text-to-video', 'image-to-video'],
    inputs: [
      { kind: 'image', roles: ['first-frame', 'subject', 'reference'], min: 1, max: 2, modes: ['image-to-video'] },
      { kind: 'text', roles: ['reference'], min: 0, max: 1 },
    ],
    parameters: [
      { key: 'durationSec', label: '时长', type: 'integer', min: 4, max: 12, default: 5 },
      { key: 'aspectRatio', label: '比例', type: 'enum', options: ['16:9', '9:16'], default: '16:9', modes: ['text-to-video'] },
    ],
    cancellation: false,
    evidence: 'candidate',
    evidenceNote: '本地假上游，仅用于验证文生视频的请求构造。',
  });

  const postsBefore = captured.filter((entry) => entry.method === 'POST').length;
  save([videoNode('v-t2v', 'external-jimeng-test', { durationSec: 5, aspectRatio: '16:9' }, 'text-to-video')], []);
  const result = await runOnce('v-t2v');
  assert.equal(result.posts, 1, '文生视频应恰好一次 POST');
  const body = result.body;
  assert.ok(body, `文生视频应发出请求：${result.phase}/${result.errorCode}`);
  assert.equal(body.model, 'doubao-seedance-2-0-260128');
  assert.deepEqual(
    body.content,
    [{ type: 'text', text: '让镜头缓慢推进' }],
    '文生视频的 content 只能有文本项，不得塞占位首帧',
  );
  assert.equal(body.ratio, '16:9');
  assert.equal(body.resolution, '1080p');
  assert.equal(body.duration, 5);
  const post = captured.filter((entry) => entry.method === 'POST').at(-1);
  assert.equal(post?.url, '/contents/generations/tasks', '走方舟直连路径');
  void postsBefore;
}

// --- 10. 外部方舟的参考模式：多模态参考 content 与首尾帧透传 --------------------

/** 真实可解析的 WAV：时长由 ffprobe 探出，用于验证「参考素材 2–15 秒」这类与时长有关的闸门。 */
function wavBuffer(seconds: number): Buffer {
  const sampleRate = 8000;
  const samples = Math.round(sampleRate * seconds);
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function makeAudioAsset(name: string, seconds: number): Promise<string> {
  const asset = await importCanvasAsset({
    db,
    canvasId: canvas.id,
    storageRoot,
    filename: name,
    mimeType: 'audio/wav',
    data: wavBuffer(seconds),
  });
  assert.equal(asset.mediaKind, 'audio');
  assert.ok(asset.durationSec && Math.abs(asset.durationSec - seconds) < 0.2, '音频时长应被探测出来');
  return asset.id;
}

{
  // 用真实的外部能力表（external-capabilities.ts），不另写一份测试副本：
  // 「行存在 + 已启用 + 已配置 Key」才注册，这条注册闸门本身也被验证。
  db.prepare(`
    INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec, baseUrl, apiKey, accessKey, secretKey)
    VALUES ('jimeng-2-0', '即梦直连（测试）', 'jimeng', '', '', '', 'doubao-seedance-2-0-260128', 1, 5, ?, 'ark-key', '', '')
  `).run(baseUrl);
  const registered = registerExternalCanvasCapabilities(db, (capability) => registerCanvasCapability(capability));
  assert.equal(registered.filter((key) => !key.includes(':provider:')).length, 2, 'canonical keys remain available');
  assert.ok(registered.some((key) => key.includes(':provider:jimeng-test:')), '用户添加的渠道也应自动同步');
  const jimengKey = 'external-jimeng-seedance-2-0';

  const audioAsset = await makeAudioAsset('参考音频.wav', 3);
  const shortAudioAsset = await makeAudioAsset('过短音频.wav', 1.5);
  const postCount = () => captured.filter((entry) => entry.method === 'POST').length;

  // 10.1 参考生成：图片 + 视频 + 音频三种 content 项各一份
  {
    const saved = save([
      material('r-img', firstFrameAsset),
      material('r-vid', videoRefAsset, 'video'),
      material('r-aud', audioAsset, 'audio'),
      videoNode('v-ref', jimengKey, { durationSec: 6, aspectRatio: '9:16' }, 'reference-to-video'),
    ], [
      { id: 'e1', source: 'r-img', target: 'v-ref' },
      { id: 'e2', source: 'r-vid', target: 'v-ref' },
      { id: 'e3', source: 'r-aud', target: 'v-ref' },
    ]);
    const node = saved.graph.nodes.find((candidate) => candidate.id === 'v-ref');
    assert.ok(node && node.kind === 'video-generation');
    assert.deepEqual(
      node.data.references.map((slot) => slot.role),
      ['subject', 'reference', 'audio'],
      '默认角色：图片=主体、视频=参考、音频=音频',
    );

    const result = await runOnce('v-ref');
    assert.equal(result.posts, 1, `参考生成应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    assert.equal(result.phase, 'succeeded', `${result.errorCode}/${result.errorMessage}`);
    const body = result.body;
    assert.ok(body);
    assert.equal(body.model, 'doubao-seedance-2-0-260128');
    assert.equal(body.ratio, '9:16', '参考模式没有首帧可吸附，比例取节点参数');
    assert.equal(body.resolution, '1080p');
    assert.deepEqual(body.content, [
      { type: 'text', text: '让镜头缓慢推进' },
      { type: 'image_url', image_url: { url: expectedRef(firstFrameAsset, 'subject') }, role: 'reference_image' },
      { type: 'video_url', video_url: { url: expectedRef(videoRefAsset, 'reference') }, role: 'reference_video' },
      { type: 'audio_url', audio_url: { url: expectedRef(audioAsset, 'audio') }, role: 'reference_audio' },
    ], '参考素材按角色进 content，顺序与节点一致，视频／音频地址来自交付层');
  }

  // 10.2 视频生视频：参考视频必填，图片可选
  {
    save([
      material('v-vid', videoRefAsset, 'video'),
      material('v-img', extraRefAsset),
      videoNode('v-v2v', jimengKey, { durationSec: 5 }, 'video-to-video'),
    ], [
      { id: 'e1', source: 'v-vid', target: 'v-v2v' },
      { id: 'e2', source: 'v-img', target: 'v-v2v' },
    ]);
    const result = await runOnce('v-v2v');
    assert.equal(result.posts, 1, `视频生视频应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    const body = result.body;
    assert.ok(body);
    assert.equal(body.ratio, '16:9', '未给比例时按显式默认值提交，不假定参考视频比例');
    assert.deepEqual(body.content, [
      { type: 'text', text: '让镜头缓慢推进' },
      { type: 'video_url', video_url: { url: expectedRef(videoRefAsset, 'reference') }, role: 'reference_video' },
      { type: 'image_url', image_url: { url: expectedRef(extraRefAsset, 'subject') }, role: 'reference_image' },
    ]);
  }

  // 10.3 图生视频 + 尾帧：两张图按参考顺序推断首帧／尾帧，尾帧不再被静默丢掉
  {
    save([
      material('f-first', firstFrameAsset),
      material('f-last', lastFrameAsset),
      videoNode('v-tail', jimengKey, { durationSec: 5 }),
    ], [
      { id: 'e1', source: 'f-first', target: 'v-tail' },
      { id: 'e2', source: 'f-last', target: 'v-tail' },
    ]);

    const result = await runOnce('v-tail');
    assert.equal(result.posts, 1, `首尾帧应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    const body = result.body;
    assert.ok(body);
    const content = body.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 3, '文本 + 首帧 + 尾帧');
    assert.equal(content[1].role, 'first_frame');
    assert.equal(content[2].role, 'last_frame');
    assert.equal(
      String((content[1].image_url as { url: string }).url).startsWith('data:image/png;base64,'),
      true,
      '首帧按本机文件转 data URL（既有已验证路径）',
    );
    assert.equal(body.ratio, 'adaptive', '图生视频仍按首帧吸附比例');
  }

  // 10.4 帧角色跟随参考列表顺序：↑↓ 排序即调换首尾帧（界面不再手标用途）
  {
    const saved = save([
      material('d-a', firstFrameAsset),
      material('d-b', lastFrameAsset),
      videoNode('v-ambiguous', jimengKey, { durationSec: 5 }),
    ], [
      { id: 'e1', source: 'd-a', target: 'v-ambiguous' },
      { id: 'e2', source: 'd-b', target: 'v-ambiguous' },
    ]);
    // 调换参考顺序：d-b 在前 → d-b 成为首帧
    const graph = saved.graph;
    const node = graph.nodes.find((candidate) => candidate.id === 'v-ambiguous');
    assert.ok(node && node.kind === 'video-generation');
    node.data.references = [...node.data.references].reverse();
    saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: saved.graphRevision, graph });

    const result = await runOnce('v-ambiguous');
    assert.equal(result.posts, 1, `顺序推断首尾帧应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    const taskRow = db.prepare(
      `SELECT id FROM creative_canvas_tasks WHERE canvasId = ? AND nodeId = 'v-ambiguous' ORDER BY createdAt DESC LIMIT 1`,
    ).get(canvas.id) as { id: string };
    const inputRows = db.prepare(
      `SELECT sourceNodeId, role FROM creative_canvas_task_inputs WHERE taskId = ? ORDER BY orderIndex`,
    ).all(taskRow.id) as Array<{ sourceNodeId: string; role: string }>;
    assert.deepEqual(inputRows, [
      { sourceNodeId: 'd-b', role: 'first-frame' },
      { sourceNodeId: 'd-a', role: 'last-frame' },
    ], '参考列表顺序即首帧→尾帧顺序');
  }

  // 10.5 参考音频过短：prepare 阶段 fail closed
  {
    const before = postCount();
    save([
      material('s-img', extraRefAsset),
      material('s-aud', shortAudioAsset, 'audio'),
      videoNode('v-short-audio', jimengKey, { durationSec: 5, aspectRatio: '16:9' }, 'reference-to-video'),
    ], [
      { id: 'e1', source: 's-img', target: 'v-short-audio' },
      { id: 'e2', source: 's-aud', target: 'v-short-audio' },
    ]);
    const result = await runOnce('v-short-audio');
    assert.equal(result.posts, 0, '参考音频短于 2 秒时不得发出生成 POST');
    assert.equal(postCount(), before);
    assert.equal(result.errorCode, 'reference_combination_invalid');
    assert.match(String(result.errorMessage), /短于 2s/);
  }

  // 10.6 只有音频、没有图或视频：计划校验就拦下（方舟不允许音频单独作为参考）
  {
    const before = postCount();
    save([
      material('a-only', audioAsset, 'audio'),
      videoNode('v-audio-only', jimengKey, { durationSec: 5, aspectRatio: '16:9' }, 'reference-to-video'),
    ], [{ id: 'e1', source: 'a-only', target: 'v-audio-only' }]);
    assert.throws(
      () => startCanvasRun({
        db,
        request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-audio-only', requestKey: `req-${crypto.randomUUID()}` },
      }),
      (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
    );
    assert.equal(postCount(), before, '非法组合 POST 必须为零');
  }

  // 10.7 模式互斥：参考模式不接受首帧角色（首帧合同只属于图生视频）
  {
    const before = postCount();
    const saved = save([
      material('x-img', firstFrameAsset),
      videoNode('v-mode', jimengKey, { durationSec: 5, aspectRatio: '16:9' }, 'reference-to-video'),
    ], [{ id: 'e1', source: 'x-img', target: 'v-mode' }]);
    const graph = saved.graph;
    const node = graph.nodes.find((candidate) => candidate.id === 'v-mode');
    assert.ok(node && node.kind === 'video-generation');
    node.data.references = node.data.references.map((slot) => ({ ...slot, role: 'first-frame' as const }));
    saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: saved.graphRevision, graph });
    assert.throws(
      () => startCanvasRun({
        db,
        request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-mode', requestKey: `req-${crypto.randomUUID()}` },
      }),
      (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
    );
    assert.equal(postCount(), before);
  }

  // 10.8 Seedance 2.5：30 秒时长透传、参考子任务显式引导、参考素材单段上限放宽到 30 秒
  {
    const jimeng25Key = 'external-jimeng-seedance-2-5';
    // 20 秒参考音频：2.0 的 15 秒单段上限会拒，2.5 的 30 秒上限放行
    const longAudioAsset = await makeAudioAsset('长参考音频.wav', 20);

    save([
      material('r25-img', extraRefAsset),
      material('r25-aud', longAudioAsset, 'audio'),
      videoNode('v-ref25', jimeng25Key, { durationSec: 20, aspectRatio: '21:9' }, 'reference-to-video'),
    ], [
      { id: 'e1', source: 'r25-img', target: 'v-ref25' },
      { id: 'e2', source: 'r25-aud', target: 'v-ref25' },
    ]);
    const reference = await runOnce('v-ref25');
    assert.equal(reference.posts, 1, `2.5 参考生成应恰好一次 POST：${reference.errorCode}/${reference.errorMessage}`);
    assert.ok(reference.body);
    assert.equal(reference.body.model, 'doubao-seedance-2-5-260628');
    assert.equal(reference.body.duration, 20, '2.5 单段上限 30 秒，20 秒原样透传');
    assert.equal(reference.body.ratio, '21:9');
    assert.equal(reference.body.omni_reference_task_type, 'reference', '2.5 全模态参考显式引导为纯参考子任务');
    assert.equal(reference.body.camera_fixed, undefined, '2.5 属 2.x 家族，不送 camera_fixed');

    // 首尾帧：与 2.0 同一 content-role 合同，ratio 锁 adaptive，30 秒不被 2.0 的 15 秒钳住
    save([
      material('f25-first', firstFrameAsset),
      material('f25-last', lastFrameAsset),
      videoNode('v-tail25', jimeng25Key, { durationSec: 30 }),
    ], [
      { id: 'e1', source: 'f25-first', target: 'v-tail25' },
      { id: 'e2', source: 'f25-last', target: 'v-tail25' },
    ]);
    const tail = await runOnce('v-tail25');
    assert.equal(tail.posts, 1, `2.5 首尾帧应恰好一次 POST：${tail.errorCode}/${tail.errorMessage}`);
    assert.ok(tail.body);
    const tailContent = tail.body.content as Array<Record<string, unknown>>;
    assert.equal(tailContent.length, 3, '文本 + 首帧 + 尾帧');
    assert.equal(tailContent[1].role, 'first_frame');
    assert.equal(tailContent[2].role, 'last_frame');
    assert.equal(tail.body.ratio, 'adaptive', '2.5 首尾帧锁定 adaptive');
    assert.equal(tail.body.duration, 30, '2.5 时长上限 30 秒');
  }

  // 10.9 全能参考合并入口：只接 1 段参考视频（旧「至少 1 图」规则会拒，合并后合法）
  {
    const jimeng25Key = 'external-jimeng-seedance-2-5';
    save([
      material('r9-vid', videoRefAsset, 'video'),
      videoNode('v-omni', jimeng25Key, { durationSec: 6, aspectRatio: '16:9' }, 'reference-to-video'),
    ], [{ id: 'e1', source: 'r9-vid', target: 'v-omni' }]);
    const result = await runOnce('v-omni');
    assert.equal(result.posts, 1, `全能参考仅视频应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    assert.ok(result.body);
    assert.equal(result.body.omni_reference_task_type, 'reference');
    assert.equal(result.body.ratio, '16:9', '全能参考比例取节点参数');
    assert.equal(result.body.duration, 6);
  }

  // 10.10 全能参考零媒体：跨类型至少 1 份素材（minMediaInputs），计划校验拦下
  {
    const before = postCount();
    save([videoNode('v-empty', 'external-jimeng-seedance-2-5', { durationSec: 5 }, 'reference-to-video')], []);
    assert.throws(
      () => startCanvasRun({
        db,
        request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-empty', requestKey: `req-${crypto.randomUUID()}` },
      }),
      (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
    );
    assert.equal(postCount(), before, '零媒体参考不得发出 POST');
  }

  // 10.11 智能多帧：≥2 张关键帧图走多模态参考；1 图或接入视频都在计划校验拦下
  {
    const jimeng25Key = 'external-jimeng-seedance-2-5';
    save([
      material('mf-a', firstFrameAsset),
      material('mf-b', extraRefAsset),
      videoNode('v-frames', jimeng25Key, { durationSec: 8, aspectRatio: '4:3' }, 'frames-to-video'),
    ], [
      { id: 'e1', source: 'mf-a', target: 'v-frames' },
      { id: 'e2', source: 'mf-b', target: 'v-frames' },
    ]);
    const result = await runOnce('v-frames');
    assert.equal(result.posts, 1, `智能多帧应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    assert.ok(result.body);
    assert.equal(result.body.omni_reference_task_type, 'reference', '智能多帧是纯参考子任务');
    assert.equal(result.body.ratio, '4:3', '智能多帧比例取节点参数');
    assert.equal(result.body.duration, 8);
    const frameContent = result.body.content as Array<Record<string, unknown>>;
    assert.equal(frameContent.length, 3, '文本 + 两张关键帧图');
    assert.ok(frameContent.every((item, index) => index === 0 || item.role === 'reference_image'), '关键帧按 reference_image 进 content');

    const beforeSingle = postCount();
    save([
      material('mf-c', firstFrameAsset),
      videoNode('v-frames-one', jimeng25Key, { durationSec: 5 }, 'frames-to-video'),
    ], [{ id: 'e1', source: 'mf-c', target: 'v-frames-one' }]);
    assert.throws(
      () => startCanvasRun({
        db,
        request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-frames-one', requestKey: `req-${crypto.randomUUID()}` },
      }),
      (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
      '智能多帧只有 1 张图时必须拦下（至少 2 张关键帧）',
    );
    assert.equal(postCount(), beforeSingle);

    const beforeVideo = postCount();
    save([
      material('mf-v', videoRefAsset, 'video'),
      material('mf-i', firstFrameAsset),
      videoNode('v-frames-vid', jimeng25Key, { durationSec: 5 }, 'frames-to-video'),
    ], [
      { id: 'e1', source: 'mf-v', target: 'v-frames-vid' },
      { id: 'e2', source: 'mf-i', target: 'v-frames-vid' },
    ]);
    assert.throws(
      () => startCanvasRun({
        db,
        request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'v-frames-vid', requestKey: `req-${crypto.randomUUID()}` },
      }),
      (error: unknown) => (error as { code?: string }).code === 'capability_unavailable',
      '智能多帧不接受视频输入',
    );
    assert.equal(postCount(), beforeVideo);
  }

  // 10.12 智能编辑：omni=edit、ratio 锁 adaptive、duration 锁 -1；残留越界参数不进计划；关键词与 4 秒下限前置
  {
    const jimeng25Key = 'external-jimeng-seedance-2-5';
    const saved = save([
      material('ed-vid', videoRefAsset, 'video'),
      material('ed-img', extraRefAsset),
      // 故意残留 aspectRatio/durationSec：edit 模式都不接受，planner 应静默丢弃
      videoNode('v-edit', jimeng25Key, { durationSec: 12, aspectRatio: '9:16' }, 'video-edit'),
    ], [
      { id: 'e1', source: 'ed-vid', target: 'v-edit' },
      { id: 'e2', source: 'ed-img', target: 'v-edit' },
    ]);
    const graph = saved.graph;
    const editNode = graph.nodes.find((candidate) => candidate.id === 'v-edit');
    assert.ok(editNode && editNode.kind === 'video-generation');
    editNode.data.prompt = '把参考1里的沙发替换成参考图的款式';
    saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: saved.graphRevision, graph });

    const result = await runOnce('v-edit');
    assert.equal(result.posts, 1, `智能编辑应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    assert.ok(result.body);
    assert.equal(result.body.omni_reference_task_type, 'edit');
    assert.equal(result.body.ratio, 'adaptive', '编辑子任务比例锁 adaptive（残留 9:16 不得生效）');
    assert.equal(result.body.duration, -1, '编辑子任务时长锁 -1（残留 12 不得生效）');

    // 缺编辑关键词：prepare 前置拦下
    const beforeKeyword = postCount();
    save([
      material('ed2-vid', videoRefAsset, 'video'),
      videoNode('v-edit-kw', jimeng25Key, {}, 'video-edit'),
    ], [{ id: 'e1', source: 'ed2-vid', target: 'v-edit-kw' }]);
    const keywordResult = await runOnce('v-edit-kw');
    assert.equal(keywordResult.posts, 0, '缺编辑关键词不得发出 POST');
    assert.equal(postCount(), beforeKeyword);
    assert.equal(keywordResult.errorCode, 'prompt_keyword_missing');

    // 参考视频短于 4 秒：编辑子任务的硬性下限
    const shortVideoAsset = await makeAsset('3秒视频.mp4', 'video');
    db.prepare(`UPDATE creative_canvas_assets SET durationSec = 3 WHERE id = ?`).run(shortVideoAsset);
    const beforeShort = postCount();
    const savedShort = save([
      material('ed3-vid', shortVideoAsset, 'video'),
      videoNode('v-edit-short', jimeng25Key, {}, 'video-edit'),
    ], [{ id: 'e1', source: 'ed3-vid', target: 'v-edit-short' }]);
    const shortGraph = savedShort.graph;
    const shortNode = shortGraph.nodes.find((candidate) => candidate.id === 'v-edit-short');
    assert.ok(shortNode && shortNode.kind === 'video-generation');
    shortNode.data.prompt = '删除参考1里的路人';
    saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: savedShort.graphRevision, graph: shortGraph });
    const shortResult = await runOnce('v-edit-short');
    assert.equal(shortResult.posts, 0, '3 秒参考视频不得发出 POST');
    assert.equal(postCount(), beforeShort);
    assert.equal(shortResult.errorCode, 'reference_combination_invalid');
    assert.match(String(shortResult.errorMessage), /短于 4s/);
  }

  // 10.13 超长视频：omni=extend、ratio 锁 adaptive、显式时长透传
  {
    const jimeng25Key = 'external-jimeng-seedance-2-5';
    const saved = save([
      material('ex-vid', videoRefAsset, 'video'),
      videoNode('v-extend', jimeng25Key, { durationSec: 12 }, 'video-extend'),
    ], [{ id: 'e1', source: 'ex-vid', target: 'v-extend' }]);
    const graph = saved.graph;
    const extendNode = graph.nodes.find((candidate) => candidate.id === 'v-extend');
    assert.ok(extendNode && extendNode.kind === 'video-generation');
    extendNode.data.prompt = '向后延长 @参考1，镜头继续向前推进';
    saveCanvasGraph({ db, canvasId: canvas.id, expectedGraphRevision: saved.graphRevision, graph });

    const result = await runOnce('v-extend');
    assert.equal(result.posts, 1, `超长视频应恰好一次 POST：${result.errorCode}/${result.errorMessage}`);
    assert.ok(result.body);
    assert.equal(result.body.omni_reference_task_type, 'extend');
    assert.equal(result.body.ratio, 'adaptive', '延长子任务比例锁 adaptive');
    assert.equal(result.body.duration, 12, '延长子任务时长取节点参数');
  }

  // Draft request matrix: all six modes keep their own input contract and add draft + 480p.
  for (const mode of ['text-to-video', 'reference-to-video', 'image-to-video', 'frames-to-video', 'video-edit', 'video-extend'] as const) {
    const node = videoNode(`draft-${mode}`, 'external-jimeng-seedance-2-5', { generationStage: 'draft', resolution: '1080p', durationSec: -1, withAudio: false }, mode);
    assert.ok(node.kind === 'video-generation');
    node.data.prompt = mode === 'video-edit' ? '修改视频里的背景' : mode === 'video-extend' ? '向后延长视频' : '蓝色立方体缓慢旋转';
    const sources = mode === 'text-to-video' ? [] : mode === 'video-edit' || mode === 'video-extend' ? [material('source-video', videoRefAsset, 'video')] : mode === 'frames-to-video' ? [material('source-first', firstFrameAsset), material('source-last', lastFrameAsset)] : [material('source-first', firstFrameAsset)];
    save([...sources, node], sources.map((source, index) => ({ id: `e-${index}`, source: source.id, target: node.id })));
    const result = await runOnce(node.id);
    assert.equal(result.phase, 'succeeded', `${mode}: ${result.errorMessage}`);
    assert.equal(result.posts, 1); assert.equal(result.body?.draft, true); assert.equal(result.body?.resolution, '480p');
    assert.equal(result.body?.generate_audio, false);
    assert.equal(result.body?.duration, mode === 'video-edit' ? -1 : 5);
  }
}

// Draft -> fixed source -> final: production planner, persistence and runner, local HTTP only.
{
  const key = 'external-jimeng-seedance-2-5';
  save([videoNode('draft-source', key, { generationStage: 'draft', durationSec: -1, resolution: '1080p', withAudio: false, returnLastFrame: true }, 'text-to-video')], []);
  const draft = await runOnce('draft-source');
  assert.equal(draft.phase, 'succeeded', draft.errorMessage ?? '');
  assert.equal(draft.body?.draft, true);
  assert.equal(draft.body?.resolution, '480p');
  assert.equal(draft.body?.duration, 5);
  assert.equal(draft.body?.generate_audio, false);
  const task = listCanvasTasks(db, { canvasId: canvas.id }).find((task) => task.nodeId === 'draft-source')!;
  const source = requireCanvasDraftSource(db, canvas.id, task.outputAssetId!);
  assert.equal(source.providerTaskId, task.providerTaskId);
  const metadata = JSON.parse((db.prepare('SELECT metadataJson FROM creative_canvas_video_metadata WHERE taskId = ?').get(task.id) as { metadataJson: string }).metadataJson);
  assert.ok(metadata.tailAssetId, '返回尾帧必须保存为关联素材');
  assert.equal(listCanvasNodeCandidates(db, canvas.id).find((entry) => entry.taskId === task.id)?.tailAssetId, metadata.tailAssetId, '轮询投影必须同时携带尾帧');
  assert.equal(source.capabilityKey, key, '转正式保留来源模型能力键');
  const rerun = await runOnce('draft-source');
  assert.equal(rerun.phase, 'succeeded');
  assert.equal(requireCanvasDraftSource(db, canvas.id, source.assetId).providerTaskId, source.providerTaskId, '上游重跑不得替换已选样片 A');
  const final = videoNode('final', key, { generationStage: 'final-from-draft', draftAssetId: source.assetId, resolution: '480p', durationSec: 7, withAudio: true, aspectRatio: '9:16', outputFormat: 'mov', watermark: true }, 'text-to-video');
  save([final], []);
  const branch = planCanvasRun(db, { canvasId: canvas.id, mode: 'branch', startNodeId: 'final', requestKey: 'skip-final' });
  assert.ok(branch.ok);
  assert.equal(branch.plan.tasks.length, 0, '分支运行不能自动消耗正式转化');
  const converted = await runOnce('final');
  assert.equal(converted.phase, 'succeeded', converted.errorMessage ?? '');
  assert.deepEqual(converted.body, { model: 'doubao-seedance-2-5-260628', content: [{ type: 'draft_task', draft_task: { id: source.providerTaskId } }], resolution: '1080p', output_format: 'mov', watermark: true });
  rejectFinal = true;
  const rejected = await runOnce('final');
  assert.equal(rejected.posts, 1);
  assert.equal(rejected.phase, 'failed', '明确的 Final 400 是拒绝，不是结果不明');
  rejectFinal = false;
  // Restart/lease takeover for both stages: an accepted remote ID resumes without another POST.
  for (const stage of ['draft', 'final-from-draft'] as const) {
    const nodeId = `restart-${stage}`;
    save([videoNode(nodeId, key, stage === 'draft' ? { generationStage: 'draft', durationSec: 4 } : { generationStage: stage, draftAssetId: source.assetId }, 'text-to-video')], []);
    const run = startCanvasRun({ db, request: { canvasId: canvas.id, mode: 'single', targetNodeId: nodeId, requestKey: nodeId } });
    const firstClaim = claimCanvasTasks({ db, workerId: 'before-restart', limit: 1 })[0];
    assert.equal(firstClaim.task.id, run.tasks[0].id);
    const before = captured.filter((r) => r.method === 'POST').length;
    await runCanvasTask({ db, taskId: firstClaim.task.id, adapter: companyAdapter(), workerId: 'before-restart', fence: firstClaim.fence, storageRoot, maxPollAttempts: 0 });
    assert.equal(captured.filter((r) => r.method === 'POST').length, before + 1);
    assert.ok(getCanvasTask(db, firstClaim.task.id)?.providerTaskId);
    db.prepare('UPDATE creative_canvas_tasks SET leaseOwner = NULL, leaseUntil = NULL WHERE id = ?').run(firstClaim.task.id);
    if (stage === 'final-from-draft') db.prepare('UPDATE creative_canvas_video_metadata SET metadataJson = ? WHERE taskId = ?').run(JSON.stringify({ ...metadata, expiresAt: new Date(Date.now() - 1).toISOString() }), task.id);
    const resumed = claimCanvasTasks({ db, workerId: 'after-restart', limit: 1 })[0];
    assert.equal(resumed.task.id, firstClaim.task.id);
    const result = await runCanvasTask({ db, taskId: resumed.task.id, adapter: companyAdapter(), workerId: 'after-restart', fence: resumed.fence, storageRoot, pollIntervalMs: 1 });
    assert.equal(result.phase, 'succeeded', '已提交的正式任务不因原样片到期停止恢复');
    assert.equal(captured.filter((r) => r.method === 'POST').length, before + 1);
    db.prepare('UPDATE creative_canvas_video_metadata SET metadataJson = ? WHERE taskId = ?').run(JSON.stringify(metadata), task.id);
  }
  save([final], []);
  // Failure before POST: cross-canvas source and expiry cannot be bypassed by ordinary client parameters.
  assert.throws(() => requireCanvasDraftSource(db, 'another-canvas', source.assetId), /来源不可用/);
  const queued = startCanvasRun({ db, request: { canvasId: canvas.id, mode: 'single', targetNodeId: 'final', requestKey: 'expire-while-queued' } });
  metadata.expiresAt = new Date(Date.now() - 1).toISOString();
  db.prepare('UPDATE creative_canvas_video_metadata SET metadataJson = ? WHERE taskId = ?').run(JSON.stringify(metadata), task.id);
  const beforeExpiredPost = captured.filter((entry) => entry.method === 'POST').length;
  const claim = claimCanvasTasks({ db, workerId: 'expired-worker', limit: 1 })[0];
  assert.equal(claim.task.id, queued.tasks[0].id);
  const expiredRun = await runCanvasTask({ db, taskId: claim.task.id, adapter: companyAdapter(), workerId: 'expired-worker', fence: claim.fence, storageRoot, pollIntervalMs: 1 });
  assert.equal(expiredRun.phase, 'failed');
  assert.equal(captured.filter((entry) => entry.method === 'POST').length, beforeExpiredPost);
  const expired = planCanvasRun(db, { canvasId: canvas.id, mode: 'single', targetNodeId: 'final', requestKey: 'expired' });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.match(expired.problems[0].message, /7 天/);
}

// 设置模型 -> 注册 -> planner -> 执行器 -> 产物发布，全链路使用本地模拟网关。
for (const [id, model] of [
  ['company-gateway-qiniuyun-gpt-image-2-medium', 'qiniuyun/gpt-image-2-medium'],
  ['company-gateway-seedream-5-0-pro', 'doubao-seedream-5-0-pro-image'],
  ['company-gateway-seedream-5-5', 'doubao-seedream-5-5-261028'],
  ['company-gateway-nano-banana-pro', 'nano-banana-3.0'],
  ['company-gateway-nano-banana-2', 'nano-banana-3.1'],
]) {
  db.prepare(`INSERT INTO providers (id, name, type, model, baseUrl, apiKey, enabled) VALUES (?, ?, 'gateway-task-image', ?, ?, 'image-key', 1)`).run(id, model, model, baseUrl);
  const capability = ensureCanvasCapabilitiesRegistered(db).find((entry) => entry.providerIdentity === id)!;
  assert.ok(capability);
  for (const withImages of [false, true]) {
    const nodeId = 'configured-image';
    const seedream55 = model === 'doubao-seedream-5-5-261028';
    const seedream = seedream55 || model === 'doubao-seedream-5-0-pro-image';
    const resolution = seedream55 ? '1.5K' : seedream ? '1K' : '4K';
    save([
      ...(withImages ? [material('cfg-ref-1', firstFrameAsset), material('cfg-ref-2', lastFrameAsset)] : []),
      imageNode(nodeId, capability.key, { aspectRatio: '16:9', resolution }),
    ], withImages ? [edge('cfg-e1', 'cfg-ref-1', nodeId), edge('cfg-e2', 'cfg-ref-2', nodeId)] : []);
    const result = await runOnce(nodeId);
    assert.equal(result.phase, 'succeeded', `${model}: ${result.errorMessage}`);
    assert.equal(result.posts, 1);
    assert.equal(result.body?.model, model);
    if (seedream) {
      assert.equal(result.body?.size, resolution);
      assert.equal(result.body?.response_format, 'url');
      assert.ok(String(result.body?.prompt).includes(`输出画幅为16:9，清晰度为${resolution}`));
      assert.equal(result.body?.n, seedream55 ? undefined : 1);
      assert.equal((result.body?.image as string[] | undefined)?.length ?? 0, withImages ? 2 : 0);
    } else if (model.startsWith('nano-banana')) {
      assert.deepEqual(result.body?.OutputConfig, { Resolution: '4K', AspectRatio: '16:9' });
    } else assert.equal(result.body?.response_format, 'png');
  }
  if (model.startsWith('nano-banana')) {
    const failure = await runOnce('configured-image', companyAdapter(createDefaultCanvasDeliverer()));
    assert.equal(failure.posts, 0, 'Banana 缺 COS 必须在 POST 前失败');
  }
}
for (const [id, model] of [['company-seedance-2-0', 'doubao-seedance-2-0-260128'], ['company-kling-2-5', 'kling-2.5']]) {
  insertVideoProvider.run(id, model, model, baseUrl, 'video-key');
  const capability = ensureCanvasCapabilitiesRegistered(db).find((entry) => entry.providerIdentity === id)!;
  for (const withImages of [false, true]) {
    save([
      ...(withImages ? [material('cfg-first', firstFrameAsset), material('cfg-last', lastFrameAsset)] : []),
      videoNode('configured-video', capability.key, { durationSec: 10, aspectRatio: '3:4' }, withImages ? 'image-to-video' : 'text-to-video'),
    ], withImages ? [edge('cfg-first-e', 'cfg-first', 'configured-video'), edge('cfg-last-e', 'cfg-last', 'configured-video')] : []);
    const result = await runOnce('configured-video');
    assert.equal(result.phase, 'succeeded', `${model}: ${result.errorMessage}`);
    assert.equal(result.posts, 1);
    if (model === 'kling-2.5') {
      assert.deepEqual(result.body?.OutputConfig, { Duration: 10, Resolution: '1080P', AspectRatio: '3:4' });
      assert.equal((result.body?.images as string[] | undefined)?.length ?? 0, withImages ? 1 : 0);
      assert.equal(Boolean(result.body?.LastFrameUrl), withImages);
    } else {
      assert.equal(result.body?.resolution, '1080p');
      assert.equal((result.body?.content as unknown[]).length, withImages ? 3 : 1);
    }
  }
}

// 公司方舟透传：两代 + Fast 六模式；每个任务只发一次 /v1/videos。
const companyAudio = await makeAudioAsset('company-reference.wav', 3);
for (const alias of ['doubao-seedance-2-0-260128', 'doubao-seedance-2-0-fast-260128', 'doubao-seedance-2-5-260628']) {
  const capability = ensureCanvasCapabilitiesRegistered(db).find((entry) => entry.providerKind === 'company' && entry.modelAlias === alias)!;
  assert.ok(capability.key.endsWith(':ark-v1'));
  for (const mode of ['text-to-video', 'reference-to-video', 'image-to-video', 'frames-to-video', 'video-edit', 'video-extend'] as const) {
    const node = videoNode('company-native', capability.key, { durationSec: -1, withAudio: false }, mode);
    assert.ok(node.kind === 'video-generation');
    node.data.prompt = mode === 'video-edit' ? '修改参考视频的背景' : mode === 'video-extend' ? '继续延长视频' : '蓝色立方体缓慢旋转';
    const sources = mode === 'text-to-video' ? []
      : mode === 'video-edit' || mode === 'video-extend' ? [material('native-video', videoRefAsset, 'video')]
      : mode === 'reference-to-video' ? [material('native-img', firstFrameAsset), material('native-video', videoRefAsset, 'video'), material('native-audio', companyAudio, 'audio')]
      : [material('native-first', firstFrameAsset), material('native-last', lastFrameAsset)];
    save([...sources, node], sources.map((source, index) => edge(`native-e${index}`, source.id, node.id)));
    const result = await runOnce(node.id);
    assert.equal(result.phase, 'succeeded', `${alias}/${mode}: ${result.errorMessage}`);
    assert.equal(result.posts, 1);
    assert.equal(captured.filter((entry) => entry.method === 'POST').at(-1)?.url, '/v1/videos');
    const expectedDuration = mode === 'video-edit' ? -1 : 5;
    assert.equal(result.body?.duration, expectedDuration);
    assert.equal(result.body?.seconds, String(expectedDuration));
    assert.equal(result.body?.generate_audio, false);
    assert.equal(result.body?.resolution, alias.includes('fast') ? '720p' : '1080p');
    const content = result.body?.content as Array<{ type: string; role?: string; image_url?: { url: string }; video_url?: { url: string }; audio_url?: { url: string } }>;
    for (const item of content.slice(1)) assert.match(String((item.image_url ?? item.video_url ?? item.audio_url)?.url), /^https:\/\/cos\.test\//);
    if (mode === 'reference-to-video') assert.deepEqual(content.slice(1).map((item) => item.role), ['reference_image', 'reference_video', 'reference_audio']);
    if (mode === 'image-to-video') assert.deepEqual(content.slice(1).map((item) => item.role), ['first_frame', 'last_frame']);
    if (alias.includes('2-5') && ['reference-to-video', 'frames-to-video', 'video-edit', 'video-extend'].includes(mode)) {
      assert.equal(result.body?.omni_reference_task_type, mode === 'video-edit' ? 'edit' : mode === 'video-extend' ? 'extend' : 'reference');
    } else assert.equal(result.body?.omni_reference_task_type, undefined);
  }
  const noCos = await runOnce('company-native', companyAdapter(createDefaultCanvasDeliverer()));
  assert.equal(noCos.posts, 0, '公司原生多模态缺 COS 不得提交');
}
{
  const capability = ensureCanvasCapabilitiesRegistered(db).find((entry) => entry.providerKind === 'company' && entry.modelAlias === 'doubao-seedance-2-5-260628')!;
  save([videoNode('company-draft', capability.key, { generationStage: 'draft', durationSec: 4, returnLastFrame: true }, 'text-to-video')], []);
  const draft = await runOnce('company-draft');
  assert.equal(draft.phase, 'succeeded', draft.errorMessage ?? '');
  assert.equal(draft.body?.resolution, '480p');
  assert.equal(draft.body?.draft, true);
  const task = listCanvasTasks(db, { canvasId: canvas.id }).find((entry) => entry.nodeId === 'company-draft')!;
  const source = requireCanvasDraftSource(db, canvas.id, task.outputAssetId!);
  save([videoNode('company-final', capability.key, { generationStage: 'final-from-draft', draftAssetId: source.assetId, outputFormat: 'mov', watermark: true }, 'text-to-video')], []);
  const final = await runOnce('company-final');
  assert.equal(final.phase, 'succeeded', final.errorMessage ?? '');
  assert.deepEqual(final.body, { model: capability.modelAlias, content: [{ type: 'draft_task', draft_task: { id: source.providerTaskId } }], resolution: '1080p', prompt: '' },
    '公司转正式仅发送最小合同，旧节点的格式和水印选项不得透传');
}

// New company native video models: configured list -> planner -> executor -> publication.
for (const [id, model, durationSec, resolution] of [
  ['company-minimax-h3', 'minimax-h3', 4, '2K'],
  ['company-wan-3-0', 'wan-3.0', 2, '1080P'],
] as const) {
  insertVideoProvider.run(id, model, model, baseUrl, 'video-key');
  const capability = ensureCanvasCapabilitiesRegistered(db).find((entry) => entry.providerIdentity === id)!;
  for (const withTail of [false, true]) {
    save([
      material('native-first', firstFrameAsset),
      ...(withTail ? [material('native-last', lastFrameAsset)] : []),
      videoNode('native-video', capability.key, { durationSec, resolution }, 'image-to-video'),
    ], [edge('native-first-edge', 'native-first', 'native-video'),
      ...(withTail ? [edge('native-last-edge', 'native-last', 'native-video')] : [])]);
    const deliveries: string[] = [];
    const result = await runOnce('native-video', companyAdapter({
      name: 'native-cos-check',
      async deliver(request, signal) {
        assert.equal(request.requireCos, true, `${model}: every frame requires COS`);
        assert.equal(request.isFrameImage, true);
        deliveries.push(request.role);
        return fakeDeliverer.deliver(request, signal);
      },
    }));
    assert.equal(result.phase, 'succeeded', result.errorMessage ?? model);
    assert.equal(result.posts, 1);
    assert.deepEqual(deliveries, withTail ? ['first-frame', 'last-frame'] : ['first-frame']);
    assert.equal(result.body?.model, model);
    assert.equal(result.body?.seconds, String(durationSec));
    assert.deepEqual(result.body?.OutputConfig, {
      Duration: durationSec, Resolution: resolution, ...(model === 'wan-3.0' ? { AspectRatio: '3:4' } : {}),
    });
    assert.deepEqual(result.body?.FileInfos, [
      { Type: 'Url', Category: 'Image', Url: expectedRef(firstFrameAsset, 'first-frame'), Usage: 'FirstFrame' },
      ...(withTail ? [{ Type: 'Url', Category: 'Image', Url: expectedRef(lastFrameAsset, 'last-frame'), Usage: 'LastFrame' }] : []),
    ]);
    for (const key of ['images', 'size', 'LastFrameUrl', 'multi_shot', 'shot_type', 'response_format']) assert.equal(result.body?.[key], undefined);
    const noCos = await runOnce('native-video', companyAdapter(createDefaultCanvasDeliverer()));
    assert.equal(noCos.posts, 0, `${model}: missing COS must fail before POST`);
  }
  db.prepare('UPDATE video_providers SET baseUrl = ? WHERE id = ?').run('https://example.invalid', id);
  const nonLoopback = await runOnce('native-video');
  assert.equal(nonLoopback.posts, 0);
  assert.equal(nonLoopback.errorCode, 'provider_route_invalid');
  db.prepare('UPDATE video_providers SET baseUrl = ? WHERE id = ?').run(baseUrl, id);
  // All declared resolutions must reach OutputConfig unchanged in text and reference modes.
  for (const resolutionOption of model === 'minimax-h3' ? ['768P', '2K'] : ['480P', '720P', '1080P']) {
    for (const mode of ['text-to-video', 'reference-to-video'] as const) {
      const sources = mode === 'reference-to-video' ? [material('native-ref-image', firstFrameAsset),
        material('native-ref-video', videoRefAsset, 'video'), material('native-ref-audio', companyAudio, 'audio')] : [];
      save([...sources, videoNode('native-modes', capability.key, { durationSec, resolution: resolutionOption, aspectRatio: '16:9' }, mode)],
        sources.map((source, index) => edge(`native-ref-${index}`, source.id, 'native-modes')));
      const result = await runOnce('native-modes', companyAdapter({
        name: 'native-reference-cos-check',
        async deliver(request, signal) {
          assert.equal(request.requireCos, true);
          return fakeDeliverer.deliver(request, signal);
        },
      }));
      assert.equal(result.phase, 'succeeded', `${model}/${mode}/${resolutionOption}: ${result.errorMessage}`);
      assert.equal(result.posts, 1);
      assert.deepEqual(result.body?.OutputConfig, { Duration: durationSec, Resolution: resolutionOption, AspectRatio: '16:9' });
      assert.equal(result.body?.images, undefined);
      const files = result.body?.FileInfos as Array<{ Category: string; Usage: string; Url: string }> | undefined;
      if (mode === 'text-to-video') assert.equal(files, undefined, 'Text mode must not send placeholder images');
      else {
        assert.deepEqual(files?.map((file) => [file.Category, file.Usage]), [['Image', 'Reference'], ['Video', 'Reference'], ['Audio', 'Reference']]);
        assert.ok(files?.every((file) => file.Url.startsWith('https://cos.test/')));
      }
    }
  }
  // Persisted media duration is validated before any paid POST, including unknown duration.
  const originalDuration = (db.prepare('SELECT durationSec FROM creative_canvas_assets WHERE id = ?').get(videoRefAsset) as { durationSec: number }).durationSec;
  save([material('bad-duration-video', videoRefAsset, 'video'),
    videoNode('bad-native-duration', capability.key, { durationSec, resolution }, 'reference-to-video')],
  [edge('bad-duration-edge', 'bad-duration-video', 'bad-native-duration')]);
  for (const invalidDuration of [null, 0.5, 16]) {
    db.prepare('UPDATE creative_canvas_assets SET durationSec = ? WHERE id = ?').run(invalidDuration, videoRefAsset);
    const result = await runOnce('bad-native-duration');
    assert.equal(result.posts, 0);
    assert.equal(result.errorCode, 'invalid_reference_duration');
  }
  db.prepare('UPDATE creative_canvas_assets SET durationSec = ? WHERE id = ?').run(originalDuration, videoRefAsset);
  if (model === 'wan-3.0') {
    save([material('wan-duration-video', videoRefAsset, 'video'),
      videoNode('wan-duration-total', capability.key, { durationSec: 30, resolution }, 'reference-to-video')],
    [edge('wan-duration-edge', 'wan-duration-video', 'wan-duration-total')]);
    const result = await runOnce('wan-duration-total');
    assert.equal(result.posts, 0, 'Wan input video plus output must not exceed 30 seconds');
    assert.equal(result.errorCode, 'invalid_reference_duration');
  }
}

// 设置页新增或复制的供应商无需再次配置即可用于画布；真实本地请求验证协议。
for (const [id, type, model] of [
  ['copied-gpt', 'packy-images', 'gpt-image-2'],
  ['copied-gemini', 'packy-gemini-image', 'gemini-3.1-flash-image-preview'],
  ['copied-ark-image', 'ark-images', 'doubao-seedream-5-0-pro-260628'],
]) {
  db.prepare('INSERT INTO providers (id, name, type, model, baseUrl, apiKey) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `自定义名称 ${id}`, type, model, baseUrl, 'test-image-key');
}
db.prepare(`INSERT INTO video_providers (id, name, type, defaultModel, baseUrl, apiKey, baseUrlEnv, apiKeyEnv, modelEnv)
  VALUES ('copied-video', '自定义视频渠道', 'jimeng', 'doubao-seedance-2-0-260128', ?, 'test-video-key', '', '', '')`).run(baseUrl);
const synced = ensureCanvasCapabilitiesRegistered(db);
for (const id of ['copied-gpt', 'copied-gemini', 'copied-ark-image', 'copied-video']) {
  assert.ok(synced.some((capability) => capability.providerIdentity === id), `${id} must sync from settings`);
}
const gemini = synced.find((capability) => capability.providerIdentity === 'copied-gemini')!;
for (const withReference of [false, true]) {
  const output = imageNode('gemini-output', gemini.key, { aspectRatio: '3:4', resolution: '2K' }, withReference ? 'image-to-image' : 'text-to-image');
  save([...(withReference ? [material('gemini-input', firstFrameAsset)] : []),
    output],
    withReference ? [edge('gemini-edge', 'gemini-input', 'gemini-output')] : []);
  const result = await runOnce('gemini-output');
  assert.equal(result.phase, 'succeeded', result.errorMessage ?? '');
  const request = captured.filter((entry) => entry.method === 'POST' && entry.url === '/v1/chat/completions').at(-1)!;
  const body = JSON.parse(request.body);
  assert.equal(body.model, gemini.modelAlias);
  assert.equal(body.messages[0].content.filter((part: { type: string }) => part.type === 'image_url').length, withReference ? 1 : 0);
  assert.ok(!body.messages[0].content[0].text.includes('待编辑底图'));
}
db.prepare("UPDATE providers SET enabled = 0 WHERE id = 'copied-gemini'").run();
assert.ok(!ensureCanvasCapabilitiesRegistered(db).some((capability) => capability.providerIdentity === 'copied-gemini'), '停用立即同步');

server.close();
db.close();
fs.rmSync(root, { recursive: true, force: true });
console.log('creative-canvas-providers.test.ts 通过');
