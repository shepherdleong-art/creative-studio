import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { closeDb, getDb } from '../lib/db.ts';
import { createAsset, createAnalysisVersion } from '../lib/batch-production/assets.ts';
import { persistBatchAllocation } from '../lib/batch-production/allocation-store.ts';
import { createOutputPlansForSnapshot } from '../lib/batch-production/plans.ts';
import { assertBatchApiReady } from '../lib/batch-production/runtime-readiness.ts';
import { createManualProjectScript, snapshotScriptIntoBatch } from '../lib/batch-production/scripts.ts';
import { addAssetToPool, createBatchProduction, createBatchProductionVersion } from '../lib/batch-production/versions.ts';

assert.ok(process.env.CREATIVE_STUDIO_DATA_ROOT, '批量封面 fixture 需要临时数据根');
await assertBatchApiReady();
const db = getDb();
function seed() {
  const projectId = 'batch-cover-title-fixture';
  db.exec(`
    INSERT INTO providers (id, name, baseUrl, model, type)
    VALUES ('batch-cover-fixture-provider', '封面验收', 'http://127.0.0.1:1', 'fixture', 'openai-compatible');
    INSERT INTO projects (id, name, providerId, model, prompt, workflowType, productCode)
    VALUES ('batch-cover-title-fixture', '封面验收项目', 'batch-cover-fixture-provider', 'fixture', '', 'complex_product', 'COVER');
  `);
  const batchId = createBatchProduction(db, projectId, '两条脚本封面');
  const batchVersionId = createBatchProductionVersion(db, batchId, { copyCount: 2 });
  const planIds = ['桌边好收纳，取放更方便', '沙发旁留白，走动更轻松'].map(title => {
    const scriptId = createManualProjectScript(db, projectId, { title, bodyText: '轻松收好日常物品，空间宽敞又舒适。', targetDurationSec: 5 });
    const snapshotId = snapshotScriptIntoBatch(db, batchVersionId, { scriptId, copyCount: 1 });
    return createOutputPlansForSnapshot(db, batchVersionId, snapshotId)[0];
  });
  for (const key of ['a', 'b', 'c', 'd']) {
    const assetId = createAsset(db, { projectId, sourceKind: 'managed', locationJson: { key }, contentFingerprint: 'sha256:cover-fixture-' + key, mediaKind: 'video' });
    const analysisId = createAnalysisVersion(db, { assetId, analyzerVersion: 'test', providerId: 'local', model: 'none',
      analysisJson: { durationUs: 8_000_000, usableRanges: [{ startUs: 0, endUs: 8_000_000, qualityScore: 1 }] },
    });
    addAssetToPool(db, batchVersionId, { assetId, analysisId });
  }
  // 冻结供分配入口读取；暂停任务消费，封面请求仍走真实保存逻辑。
  db.prepare("UPDATE batch_production_versions SET inputState='frozen', frozenAt=datetime('now') WHERE id=?").run(batchVersionId);
  db.prepare("UPDATE batch_productions SET status='running', controlState='paused', currentVersionId=? WHERE id=?").run(batchVersionId, batchId);
  const allocation = persistBatchAllocation(db, projectId, batchVersionId, { seed: 'cover-title-fixture' });
  assert.equal(Object.keys(allocation.outputVersionIds).length, 2, '两条脚本各分配一条成片');
  return { projectId, batchId, planIds };
}

const fixture = seed();
const port = Number(process.argv[2]);
if (!port) {
  closeDb();
  console.log(JSON.stringify(fixture));
} else {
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
      const templatePrefix = '/api/packaging/templates/';
      if (request.method === 'GET' && url.pathname.startsWith(templatePrefix)) {
        const path = url.pathname.slice(templatePrefix.length).split('/').map(decodeURIComponent);
        const result = await templateAsset(new Request(url), { params: Promise.resolve({ path }) });
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
        return;
      }
      const parts = /^\/api\/batch-production\/batches\/([^/]+)\/outputs\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      const action = parts && actions.get(request.method + ' ' + parts[3]);
      if (!parts || !action || parts[1] !== fixture.batchId || !fixture.planIds.includes(parts[2])) {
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
