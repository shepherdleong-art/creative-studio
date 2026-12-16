import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { register } from 'node:module';
import Database from 'better-sqlite3';
import sharp from 'sharp';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-detail-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
register('./typescript-extension-loader.mjs', import.meta.url);

const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');
const { computeDetailStatus } = await import('../lib/script-studio/selling-point-normalize.ts');
const { createLibraryRevision, getCurrentLibraryRevision, getLibraryRevision, manualEditLibraryRevision } = await import('../lib/script-studio/libraries.ts');
const { dedupeSellingPoints } = await import('../lib/script-studio/dedupe.ts');
const { createVisionExtractor } = await import('../lib/script-studio/adapters/vision-extract.ts');
const { createDirectVisionExtractor } = await import('../lib/script-studio/adapters/direct-vision.ts');
const { executeScriptStudioTask } = await import('../lib/script-studio/runner.ts');
const { createTask, getTask } = await import('../lib/script-studio/tasks.ts');
const { toTaskSnapshot } = await import('../lib/script-studio/snapshot.ts');
const { requestScriptStudioTaskCancel } = await import('../lib/script-studio/scheduler.ts');
const { completeOpenAiCompatibleJson } = await import('../lib/script-providers/openai-compatible.ts');

/**
 * 卖点详解（爆文模板改写迁移方案 §4.1 / A04 / A05）：
 * - 标题与多句详解同次提取成组保存，没有额外卖点归纳或人群画像请求；
 * - detailStatus 本地确定性判定：missing / verified / unverified；
 * - 编辑详解产生新修订且新增事实同样受约束（含未获支持数字→unverified）；
 * - 旧输入缺详解时标 missing，不把原子事实重复一遍冒充详解迁移。
 */

function createDb(root: string): Database.Database {
  const db = new Database(path.join(root, 'workbench.db'));
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO projects VALUES ('p1','项目');`);
  return db;
}

fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
const db = createDb(root);
const migration = await ensureScriptStudioSchemaReady({ db, backupRoot: path.join(root, 'backups') });
assert.equal(migration.state, 'ready');

// ---- 1. computeDetailStatus 判定矩阵 ----
assert.equal(computeDetailStatus({ detailText: '', factText: 'x', evidenceQuote: 'x' }), 'missing');
assert.equal(
  computeDetailStatus({
    detailText: '层板可调 → 可根据物品高度调整收纳；层板拿下后还能放大件。', // 多句、含分号
    factText: '层板可调节，层板可拆卸',
    evidenceQuote: '层板可调节 层板可拆卸',
  }),
  'verified',
  '保留前提与范围的价值解释通过，且无数字/高风险词越界',
);
assert.equal(
  computeDetailStatus({
    detailText: '层板承重 200kg，可根据物品高度调整',
    factText: '层板可调节',
    evidenceQuote: '层板可调节',
  }),
  'unverified',
  '详解含未获支持的数字 → 整组暂不可用',
);
assert.equal(
  computeDetailStatus({
    detailText: '坐深 60cm，久坐不闷',
    factText: '坐深 60cm',
    evidenceQuote: '坐深 60cm',
  }),
  'verified',
  '详解数字在事实中有依据',
);
assert.equal(
  computeDetailStatus({
    detailText: '采用真皮面料，亲肤透气',
    factText: '科技布面料',
    evidenceQuote: '科技布面料',
  }),
  'unverified',
  '详解含未获支持的材质 → 整组暂不可用',
);
assert.equal(
  computeDetailStatus({
    detailText: '实木框架，结实耐用',
    factText: '框架为实木',
    evidenceQuote: '实木框架',
  }),
  'verified',
  '材质词在证据中有依据',
);

// ---- 2. 提取输入持久化：详解成组保存，detailStatus 入库时本地判定 ----
db.prepare(`
  INSERT INTO script_studio_source_sets (id, projectId, contentFingerprint, imageAssetIdsJson, createdAt)
  VALUES ('source-1', 'p1', 'fp-1', '["img-1"]', '2026-09-17T00:00:10.000Z')
`).run();
const library = createLibraryRevision(db, {
  projectId: 'p1',
  sourceSetId: 'source-1',
  sourceFingerprint: 'fp-1',
  productName: '测试柜',
  category: '柜类',
  sellingPoints: [
    {
      title: '层板可调', factText: '层板可调节，层板可拆卸', pointType: 'structure',
      evidenceQuote: '层板可调节 层板可拆卸', sourcePageIndex: 0, tileRefs: ['1'],
      detailText: '可根据物品高度调整收纳；层板拿下后还能放大件。',
      usable: true,
    },
    {
      title: '加宽坐深', factText: '坐深 60cm', pointType: 'spec',
      evidenceQuote: '坐深 60cm', sourcePageIndex: 0, tileRefs: ['2'],
      detailText: '坐深 80cm 更宽敞', // 数字与事实冲突
      usable: true,
    },
    {
      title: '无详解卖点', factText: '普通事实', pointType: 'other',
      evidenceQuote: '普通事实', sourcePageIndex: 0, tileRefs: ['3'],
      usable: true,
    },
  ],
}, () => new Date('2026-09-17T00:01:00.000Z'));
const points = getLibraryRevision(db, 'p1', library.id)!.sellingPoints;
assert.equal(points[0]!.detailText, '可根据物品高度调整收纳；层板拿下后还能放大件。', '多句、含分号的详解完整保存');
assert.equal(points[0]!.detailStatus, 'verified');
assert.equal(points[1]!.detailStatus, 'unverified', '详解数字与事实冲突 → 整组暂不可用');
assert.equal(points[2]!.detailStatus, 'missing', '旧输入缺详解标 missing，不拿 factText 冒充详解');

// ---- 3. 编辑详解 → 新修订 + 重算（A05：解释编辑新增事实需重验） ----
const edited = manualEditLibraryRevision(db, 'p1', [
  { sellingPointId: points[1]!.id, detailText: '坐深 60cm，盘腿坐也够用' },
], { now: () => new Date('2026-09-17T00:02:00.000Z') });
assert.equal(edited.origin, 'manual_edit');
const editedPoint = getLibraryRevision(db, 'p1', edited.id)!.sellingPoints.find((p) => p.title === '加宽坐深')!;
assert.equal(editedPoint.detailStatus, 'verified', '修正后的详解重新校验通过');
const editedAgain = manualEditLibraryRevision(db, 'p1', [
  { sellingPointId: editedPoint.id, detailText: '真皮包裹，坐深 60cm' },
], { now: () => new Date('2026-09-17T00:03:00.000Z') });
const editedAgainPoint = getLibraryRevision(db, 'p1', editedAgain.id)!.sellingPoints.find((p) => p.title === '加宽坐深')!;
assert.equal(editedAgainPoint.detailStatus, 'unverified', '编辑新增无据材质同样被拦截');
// 未编辑的卖点详解原样保留
const untouched = getLibraryRevision(db, 'p1', editedAgain.id)!.sellingPoints.find((p) => p.title === '层板可调')!;
assert.equal(untouched.detailText.includes('放大件'), true, '人工编辑不丢其他卖点的详解');

// ---- 4. dedupe 合并：详解取首个非空 ----
const deduped = dedupeSellingPoints([
  { title: '层板可调', factText: '层板可调节', pointType: 'structure', evidenceQuote: '层板可调节', tileRefs: ['1'], detailText: '可根据物品高度调整收纳' },
  { title: '层板可调', factText: '层板可调节', pointType: 'structure', evidenceQuote: '层板可拆卸', tileRefs: ['2'], detailText: '另一份详解' },
]);
assert.equal(deduped.length, 1);
assert.equal(deduped[0]!.detailText, '可根据物品高度调整收纳');
const dedupedFill = dedupeSellingPoints([
  { title: '层板可调', factText: '层板可调节', pointType: 'structure', evidenceQuote: '层板可调节', tileRefs: ['1'], detailText: '' },
  { title: '层板可调', factText: '层板可调节', pointType: 'structure', evidenceQuote: '层板可拆卸', tileRefs: ['2'], detailText: '后来者补上详解' },
]);
assert.equal(dedupedFill[0]!.detailText, '后来者补上详解', '前者为空时取后者详解');

// ---- 5. 视觉契约 v5：同批输出 detail；解析进 detailText；老响应缺字段回退空串 ----
const visionCalls: Array<{ userPrompt: string }> = [];
const extractor = createVisionExtractor(async (request) => {
  visionCalls.push(request);
  return {
    productName: '测试柜', category: '柜类', brand: '',
    sellingPoints: [
      {
        title: '层板可调', factText: '层板可调节', pointType: 'structure',
        evidenceQuote: '层板可调节', tileRefs: ['tile_1'],
        detail: '可根据物品高度调整收纳',
      },
      { title: '老响应卖点', factText: '普通事实', pointType: 'other', evidenceQuote: '普通事实', tileRefs: ['tile_1'] },
    ],
  };
}, { id: 'fake', model: 'fake' }, { tileBatchSize: 50, concurrency: 1 });
const extraction = await extractor.extract({
  pages: [{ pageIndex: 0, imageAssetId: 'img-1', filename: 'page1.jpg', sourceWidth: 800, sourceHeight: 1200, tiles: [{ mimeType: 'image/jpeg', imageBase64: 'AA==' }] }],
});
assert.equal(extraction.promptContractVersion, 5);
assert.equal(extraction.sellingPoints[0]!.detailText, '可根据物品高度调整收纳', '同批输出的详解解析进 detailText');
assert.equal(extraction.sellingPoints[1]!.detailText, '', '老响应缺 detail 回退空串（入库标 missing）');
const outputDecl = JSON.stringify(JSON.parse(visionCalls[0]!.userPrompt).output);
assert.ok(outputDecl.includes('detail'), 'output 声明含 detail 字段');
assert.ok(visionCalls[0]!.userPrompt.includes('详解'), '提示词包含详解要求');

// 实际切片、识图适配器及落库任务快照。只有回环模型代理是夹具。
const imagePath = path.join(root, 'long-detail.png');
await sharp({ create: { width: 760, height: 37_000, channels: 3, background: '#ececec' } }).png().toFile(imagePath);
db.exec(`CREATE TABLE image_assets (
  id TEXT PRIMARY KEY, projectId TEXT, role TEXT, filename TEXT,
  path TEXT, originalPath TEXT, mimeType TEXT, originalWidth INTEGER, originalHeight INTEGER
);`);
db.prepare(`INSERT INTO image_assets VALUES ('img-1', 'p1', 'input', 'long-detail.png', ?, ?, 'image/png', 760, 37000)`).run(imagePath, imagePath);

const readyPoint = {
  title: '层板可调', detail: '层板可调整位置，便于放下不同高度的物品。',
  factText: '层板可调整位置', evidenceQuote: '层板可调整位置', imageRefs: [1], pointType: 'structure',
};
const successfulVision = { productName: '回环识图柜', category: '柜类', sellingPoints: [readyPoint] };

const requestImages: number[] = [];
const upstreamResponses: Array<408 | 500 | Record<string, unknown>> = [];
let failSecondBatch = false;
let onRequest: (() => void) | undefined;
const upstream = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requestImages.push(body.messages[1].content.filter((part: { type: string }) => part.type === 'image_url').length);
  const firstPageIndex = JSON.parse(body.messages[1].content[0].text).images[0].sourcePageIndex;
  const next = failSecondBatch ? (firstPageIndex === 0 ? successfulVision : 408) : upstreamResponses.shift();
  const headers = { 'content-type': 'application/json' };
  onRequest?.();
  if (typeof next === 'number') {
    response.writeHead(next, headers).end(JSON.stringify({
      error: { message: next === 408 ? 'Request timed out; fixture-secret upstream body' : 'fixture-secret upstream body' },
    }));
  } else {
    response.writeHead(200, headers).end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(next ?? {}) } }],
    }));
  }
});
await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));

try {
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const provider = { id: 'fixture-provider', name: '假视觉模型', model: 'fixture-vision', apiStyle: 'openai-compatible' as const, maxTokens: 8000 };
  const inputSnapshot = { extractOnly: true, requestedCount: 1, targetDurationSec: 15, providerId: provider.id, providerModel: provider.model };
  const visionExtractor = createDirectVisionExtractor((input) => completeOpenAiCompatibleJson(
    { ...provider, defaultBaseUrl: baseUrl, defaultModel: provider.model,
      keyEnv: 'FIXTURE_KEY', baseUrlEnv: 'FIXTURE_BASE_URL', modelEnv: 'FIXTURE_MODEL' },
    input, { ...provider, baseUrl, apiKey: 'fixture-placeholder', enabled: true, configured: true, missing: [],
      hasApiKey: true, supportsVision: true, visionCostPerRequest: 0, executionScope: 'external' },
  ), provider);
  async function extract(requestKey: string, responses: typeof upstreamResponses, sourceSetId = 'source-1', cancelOnRequest = false) {
    requestImages.length = 0;
    upstreamResponses.push(...responses);
    const task = createTask(db, { projectId: 'p1', requestKey, mode: 'first_extraction',
      sourceSetId, requestedCount: 1, inputSnapshot }).task;
    const controller = new AbortController();
    if (cancelOnRequest) {
      onRequest = () => {
        requestScriptStudioTaskCancel(task.id);
        controller.abort();
        onRequest = undefined;
      };
    }
    await executeScriptStudioTask({
      db, projectId: 'p1', taskId: task.id, sourceSetId, inputSnapshot, directVision: true,
      visionExtractor, signal: controller.signal,
      reprobe: { kind: 'vision_closed_question', async verify() { throw new Error('本流程按需手动核对'); } },
      generator: { async generate() { throw new Error('仅提取任务不生成脚本'); } },
    });
    return toTaskSnapshot(getTask(db, 'p1', task.id)!);
  }

  const finished = await extract('timeout', [408, 408]);
  const stage = finished.stages.find(({ stage }) => stage === 'extract');
  assert.deepEqual(requestImages, [10, 10], '一张长图十切片，只发起原有两次顺序请求');
  assert.equal(finished.status, 'failed');
  assert.equal(stage?.status, 'failed');
  assert.equal(stage?.payload.candidateCount, undefined, '没有回执就没有可报告的候选数');
  assert.equal(getCurrentLibraryRevision(db, 'p1')?.id, editedAgain.id);
  assert.equal(finished.errorCode, 'vision_timeout');
  assert.equal(finished.errorMessage, '识图请求超时，未取得候选卖点');
  assert.ok(!JSON.stringify(finished).includes('fixture-secret'));

  const empty = { productName: '测试柜', category: '柜类', sellingPoints: [] };
  const zero = await extract('zero', [empty, empty]);
  assert.deepEqual(requestImages, [10, 10]);
  assert.equal(zero.status, 'failed', '真实零候选不能写入新卖点库');
  assert.equal(zero.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, 0);
  assert.equal(zero.errorMessage, '详情页中没有提取到可识别的卖点');
  assert.equal(getCurrentLibraryRevision(db, 'p1')?.id, editedAgain.id);

  const zeroThenTimeout = await extract('zero-then-timeout', [empty, 408]);
  assert.deepEqual(requestImages, [10, 10]);
  assert.equal(zeroThenTimeout.status, 'failed');
  assert.equal(zeroThenTimeout.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, 0);
  assert.equal(zeroThenTimeout.errorMessage, '详情页中没有提取到可识别的卖点');
  assert.equal(getCurrentLibraryRevision(db, 'p1')?.id, editedAgain.id);

  const multiPageIds = ['img-1'];
  for (let page = 2; page <= 6; page++) {
    const id = `img-${page}`;
    db.prepare(`INSERT INTO image_assets VALUES (?, 'p1', 'input', ?, ?, ?, 'image/png', 760, 37000)`).run(id, `page-${page}.png`, imagePath, imagePath);
    multiPageIds.push(id);
  }
  db.prepare(`INSERT INTO script_studio_source_sets (id, projectId, contentFingerprint, imageAssetIdsJson, createdAt)
    VALUES ('source-multi', 'p1', 'multi-fingerprint', ?, '2026-12-16T04:00:00.000Z')`).run(JSON.stringify(multiPageIds));
  failSecondBatch = true;
  const partial = await extract('partial', [], 'source-multi');
  assert.deepEqual(requestImages, [30, 30, 30], '只重试超时的第二批');
  assert.equal(partial.status, 'failed');
  assert.equal(partial.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, 1);
  assert.match(partial.errorMessage ?? '', /部分识图请求超时/);
  assert.equal(getCurrentLibraryRevision(db, 'p1')?.id, editedAgain.id, '部分候选不替换当前库');
  failSecondBatch = false;

  const invalid = await extract('invalid', [{}, {}]);
  assert.deepEqual(requestImages, [10, 10]);
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, undefined);
  assert.doesNotMatch(invalid.errorMessage ?? '', /超时/);
  const unavailable = await extract('unavailable', [500, 500]);
  assert.deepEqual(requestImages, [10, 10]);
  assert.equal(unavailable.status, 'failed');
  assert.equal(unavailable.errorMessage, '识图未完成，未取得候选卖点');

  const cancelled = await extract('cancelled', [408], 'source-1', true);
  assert.deepEqual(requestImages, [10], '用户停止后不再发起第二次识图');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.errorCode, 'cancelled');
  assert.equal(cancelled.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, undefined);
  assert.equal(getCurrentLibraryRevision(db, 'p1')?.id, editedAgain.id);

  const retried = await extract('retry-success', [408, successfulVision]);
  assert.deepEqual(requestImages, [10, 10]);
  assert.equal(retried.status, 'succeeded');
  assert.equal(retried.errorCode, null);
  assert.equal(retried.errorMessage, null);
  assert.equal(retried.stages.find(({ stage }) => stage === 'extract')?.payload.candidateCount, 1);
  const saved = getCurrentLibraryRevision(db, 'p1');
  assert.equal(saved?.productName, '回环识图柜');
  assert.notEqual(saved?.id, editedAgain.id);
  assert.ok(getLibraryRevision(db, 'p1', editedAgain.id), '旧卖点库修订仍可读取');
} finally {
  await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  db.close();
}

console.log('script-studio-detail-status tests passed');
