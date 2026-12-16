import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { register } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAsset, createAnalysisVersion } from '../lib/batch-production/assets.ts';
import { persistBatchAllocation } from '../lib/batch-production/allocation-store.ts';
import { setBatchPlanReviews } from '../lib/batch-production/review.ts';
import { createOutputPlansForSnapshot } from '../lib/batch-production/plans.ts';
import { assertBatchApiReady } from '../lib/batch-production/runtime-readiness.ts';
import { createManualProjectScript, snapshotScriptIntoBatch } from '../lib/batch-production/scripts.ts';
import { addAssetToPool, createBatchProduction, createBatchProductionVersion } from '../lib/batch-production/versions.ts';

const root = process.env.CREATIVE_STUDIO_DATA_ROOT;
const token = process.env.STICKER_BATCH_COVER_FIXTURE_TOKEN;
const marker = root && path.join(root, '.batch-cover-fixture');
const isolationMessage = '批量封面 fixture 需要测试启动器创建的临时数据根';
assert.ok(root && marker && token && path.isAbsolute(root) && fs.existsSync(marker), isolationMessage);
const realRoot = fs.realpathSync(root);
assert.ok(path.dirname(realRoot) === fs.realpathSync(os.tmpdir())
  && path.basename(realRoot).startsWith('creative-sticker-editor-')
  && fs.readFileSync(marker, 'utf8') === token, isolationMessage);
const { closeDb, getDb } = await import('../lib/db.ts');
await assertBatchApiReady();
const db = getDb();
function seed(projectId = 'batch-cover-title-fixture', targetDurationSec = 5, controlState = 'paused') {
  db.exec(`
    INSERT OR IGNORE INTO providers (id, name, baseUrl, model, type)
    VALUES ('batch-cover-fixture-provider', '封面验收', 'http://127.0.0.1:1', 'fixture', 'openai-compatible');

  `);
  db.prepare("INSERT INTO projects (id, name, providerId, model, prompt, workflowType, productCode) VALUES (?, '封面验收项目', 'batch-cover-fixture-provider', 'fixture', '', 'complex_product', 'COVER')")
    .run(projectId);
  const batchId = createBatchProduction(db, projectId, '两条脚本封面');
  const batchVersionId = createBatchProductionVersion(db, batchId, { copyCount: 2 });
  const planIds = ['桌边好收纳，取放更方便', '沙发旁留白，走动更轻松'].map(title => {
    const scriptId = createManualProjectScript(db, projectId, { title, bodyText: '轻松收好日常物品，空间宽敞又舒适。', targetDurationSec });
    const snapshotId = snapshotScriptIntoBatch(db, batchVersionId, { scriptId, copyCount: 1 });
    return createOutputPlansForSnapshot(db, batchVersionId, snapshotId)[0];
  });
  for (const key of ['a', 'b', 'c', 'd']) {
    const assetId = createAsset(db, { projectId, sourceKind: 'managed', locationJson: { key }, contentFingerprint: 'sha256:' + projectId + '-' + key, mediaKind: 'video' });
    const analysisId = createAnalysisVersion(db, { assetId, analyzerVersion: 'test', providerId: 'local', model: 'none',
      analysisJson: { durationUs: 8_000_000, usableRanges: [{ startUs: 0, endUs: 8_000_000, qualityScore: 1 }] },
    });
    addAssetToPool(db, batchVersionId, { assetId, analysisId });
  }
  // 冻结供分配入口读取；暂停任务消费，封面请求仍走真实保存逻辑。
  db.prepare("UPDATE batch_production_versions SET inputState='frozen', frozenAt=datetime('now') WHERE id=?").run(batchVersionId);
  db.prepare("UPDATE batch_productions SET status='running', controlState=?, currentVersionId=? WHERE id=?").run(controlState, batchVersionId, batchId);
  const allocation = persistBatchAllocation(db, projectId, batchVersionId, { seed: 'cover-title-fixture' });
  assert.equal(Object.keys(allocation.outputVersionIds).length, 2, '两条脚本各分配一条成片');
  return { projectId, batchId, planIds, outputVersionIds: allocation.outputVersionIds };
}

const fixture = seed();
const port = Number(process.argv[2]);
if (!port) {
  closeDb();
  console.log(JSON.stringify(fixture));
} else {
  const short = seed('batch-short-packaging-fixture', 5, 'running');
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = json_set(arrangementJson,
    '$.narration', json('{"productionReady":true,"durationUs":5958334}'),
    '$.packaging.layoutRuntimeBundleVersion', 2, '$.packaging.pointCues',
    json('[{"id":"short-point","text":"取放便利","startSec":1,"endSec":3}]'))
    WHERE id = ?`).run(short.outputVersionIds[short.planIds[0]]);
  const recovery = seed('batch-sticker-recovery-fixture', 8, 'running');
  db.prepare("UPDATE batch_output_versions SET arrangementJson=json_remove(json_set(arrangementJson, '$.editRevision', 1), '$.initialStickerIntent') WHERE id=?")
    .run(recovery.outputVersionIds[recovery.planIds[0]]);
  db.prepare("UPDATE batch_output_versions SET arrangementJson=json_set(arrangementJson, '$.packaging.stickers', json('[]'), '$.initialStickerIntent', 'handled') WHERE id=?")
    .run(recovery.outputVersionIds[recovery.planIds[1]]);
  setBatchPlanReviews(db, recovery.projectId, recovery.batchId, { planIds: [recovery.planIds[0]], decision: 'approved' });
  // 只给浏览器连到测试用的真实路由处理器，不需要编译无关的页面。
  const resolveNextServer = "export const resolve = (specifier, context, next) => next(specifier === 'next/server' ? 'next/server.js' : specifier, context);";
  register('data:text/javascript,' + encodeURIComponent(resolveNextServer));
  const { NextRequest } = await import('next/server');
  const { GET: arrangement } = await import('../app/api/batch-production/batches/[id]/outputs/[planId]/arrangement/route.ts');
  const { GET: readPreview, POST: draftPreview } = await import('../app/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview/route.ts');
  const { POST: clips } = await import('../app/api/batch-production/batches/[id]/outputs/[planId]/clips/route.ts');
  const { POST: reallocate } = await import('../app/api/batch-production/batches/[id]/outputs/[planId]/reallocate/route.ts');
  const { GET: templateAsset } = await import('../app/api/packaging/templates/[...path]/route.ts');
  const actions = new Map([
    ['GET arrangement', arrangement], ['GET packaging-preview', readPreview], ['POST packaging-preview', draftPreview],
    ['POST clips', clips], ['POST reallocate', reallocate],
  ]);
  const origin = 'http://127.0.0.1:' + port;
  createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', origin);
      if (url.pathname === '/__fixture') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fixture));
        return;
      }
      if (url.pathname === '/__short_fixture') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(short));
        return;
      }
      if (url.pathname === '/__recovery_fixture') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(recovery));
        return;
      }
      if (url.pathname === '/__recovery_fixture/rework' && request.method === 'POST') {
        setBatchPlanReviews(db, recovery.projectId, recovery.batchId, { planIds: [recovery.planIds[0]], decision: 'rework' });
        response.writeHead(204).end();
        return;
      }
      const templatePrefix = '/api/packaging/templates/';
      if (request.method === 'GET' && url.pathname.startsWith(templatePrefix)) {
        const path = url.pathname.slice(templatePrefix.length).split('/').map(decodeURIComponent);
        const result = await templateAsset(new Request(url), { params: Promise.resolve({ path }) });
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
        return;
      }
      const parts = /^\/api\/batch-production\/batches\/([^/]+)\/outputs\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      const action = parts && actions.get(request.method + ' ' + parts[3]);
      if (!parts || !action || ![fixture, recovery, short].some(batch => parts[1] === batch.batchId && batch.planIds.includes(parts[2]))) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await action(new NextRequest(url, {
        method: request.method, headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
      }), { params: Promise.resolve({ id: parts[1], planId: parts[2] }) });
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      console.error(error);
      response.writeHead(500).end('批量封面测试路由失败');
    }
  }).listen(port, '127.0.0.1');
}
