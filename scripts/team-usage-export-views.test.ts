/**
 * 04 号票：团队用量 CSV 导出视角（调用明细兼容 / 项目成片成本 / 成员成片成本）。
 *
 * 真实 SQLite（临时数据根 + 全量迁移）＋ 真实路由调用：
 * - 缺省与 `view=detail` 必须逐字节等于改造前的调用明细 CSV（表头 + 整行）；
 * - `view=project` / `view=member` 的列顺序、空值、金额与时间格式；
 * - 账期 / scope / actorUserId 实际收敛导出范围，分页参数不得截断；
 * - 公式注入转义、员工 403、非法视角 400。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
interface ResolvedModule { url: string; format?: string | null; shortCircuit?: boolean }
type NextResolve = (specifier: string, context?: unknown) => ResolvedModule;
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: { resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule }) => void;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base : extensions.map((extension) => `${base}${extension}`).find((file) => fs.existsSync(file));
      if (candidate) return nextResolve(pathToFileURL(candidate).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') {
        if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
        if (!specifier.startsWith('/')) return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-usage-export-views-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-usage-export-views',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-export-views',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { ONE_CLICK_FILM_MIGRATIONS } = await import('../lib/one-click-film/schema.ts');
const { registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
const { exportTeamCostCsv, exportTeamUsageCsv } = await import('../lib/team-service/usage.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const exportRoute = await import('../app/api/team/usage/export/route.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-usage-export-views', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
// 一键成片表不在 getDb() 启动建表范围，必须显式建。
for (const migration of ONE_CLICK_FILM_MIGRATIONS) db.exec(migration.sql);

const NOW = '2026-11-01T00:00:00.000Z';

// ── 账号（真实登录会话，路由鉴权走同一套中间件） ────────────────────────────────
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-export-views-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-export-views-password' });
const admin = adminSession.principal;
const adminCookie = sessionCookie(adminSession.token).split(';', 1)[0];

async function account(employeeId: string, displayName: string) {
  const created = await service.createUser(admin, { employeeId, displayName, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-export-views-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-export-views-password` });
  return {
    userId: authenticated.principal.userId,
    cookie: sessionCookie(authenticated.token).split(';', 1)[0],
  };
}
const alice = await account('0001', '张三');
const bob = await account('0002', '李四');

const adminView = { userId: admin.userId, role: 'admin' as const };

// ── 数据夹具 ────────────────────────────────────────────────────────────────
db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider-export-views', '导出夹具供应商', 'http://127.0.0.1:9', 'fixture', 'image2-medium')").run();

interface ProjectFixture {
  id: string;
  name: string;
  ownerUserId: string;
  workflowType?: 'complex_product' | 'one_click_film';
  productionType?: string;
  namingDate?: string;
  createdAt?: string;
  storeCode?: string;
  productCode?: string;
  editorName?: string;
}
function insertProject(input: ProjectFixture): void {
  db.prepare(`INSERT INTO projects (
    id, name, providerId, model, prompt, status, createdAt,
    workflowType, productionType, namingDate, storeCode, productCode, productSubmodel, editorName
  ) VALUES (?, ?, 'provider-export-views', 'image2-medium', '', 'draft', ?,
    ?, ?, ?, ?, ?, '', ?)`)
    .run(
      input.id, input.name, input.createdAt ?? NOW,
      input.workflowType ?? 'complex_product', input.productionType ?? 'AI种草',
      input.namingDate ?? '', input.storeCode ?? 'B店', input.productCode ?? 'PC672-A',
      input.editorName ?? '张三',
    );
  registerRootScope(db, { resourceType: 'project', resourceId: input.id, ownerUserId: input.ownerUserId });
}

let readySeq = 0;
function insertOperation(input: {
  id: string; actorUserId: string; taskId: string; createdAt: string; scopeId: string;
}): void {
  readySeq += 1;
  db.prepare(`INSERT INTO execution_operations (
    id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision,
    businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey,
    providerSnapshotJson, requiredPoolsJson, quoteJson, status, waitReason, readySeq,
    createdAt, updatedAt, mediaTaskId, channelKey
  ) VALUES (?, ?, ?, 'project', ?, 'image', ?, 'submit', 'r1', ?, 1, ?, '{}', 'image.submit',
    '{"model":"image2-medium"}', '[]', '{"kind":"priced"}', 'succeeded', NULL, ?, ?, ?, NULL, NULL)`)
    .run(
      input.id, `key-${input.id}`, input.actorUserId, input.scopeId, input.taskId,
      `business-${input.id}`, `hash-${input.id}`, readySeq, input.createdAt, input.createdAt,
    );
}

let transportSeq = 0;
function insertAttempt(input: {
  id: string; operationId: string; actorUserId: string; createdAt: string;
  costState: 'reserved' | 'settled'; reservedMinor: number; actualMinor: number | null;
}): void {
  transportSeq += 1;
  db.prepare(`INSERT INTO execution_attempts (
    id, operationId, permitId, actorId, businessAttemptNo, submitRound, transportSeq,
    providerSnapshotJson, pricingSnapshotJson, submissionState, terminalState,
    instanceId, fence, leaseOwner, leaseUntil, remoteId, receiptJson,
    intentJournalSeq, receiptJournalSeq, errorCode, policyVersion, accountingPeriod,
    currency, reservedMinor, actualMinor, costState, createdAt, updatedAt
  ) VALUES (?, ?, ?, ?, 1, 1, ?, '{"model":"image2-medium"}', NULL, 'terminal', 'succeeded',
    'export-views', 1, 'test', '2099-01-01T00:00:00.000Z', NULL, NULL, 1, NULL, NULL, 1, '2026-11',
    'CNY', ?, ?, ?, ?, ?)`)
    .run(
      input.id, input.operationId, `permit-${input.id}`, input.actorUserId, transportSeq,
      input.reservedMinor, input.actualMinor, input.costState, input.createdAt, input.createdAt,
    );
}

interface CostEntry { chargedMinor: number; createdAt: string; settled?: boolean }
function projectCost(projectId: string, actorUserId: string, entries: readonly CostEntry[]): void {
  for (const [index, entry] of entries.entries()) {
    const operationId = `op-${projectId}-${index}`;
    insertOperation({
      id: operationId, actorUserId, taskId: `task-${projectId}-${index}`,
      createdAt: entry.createdAt, scopeId: projectId,
    });
    insertAttempt({
      id: `attempt-${projectId}-${index}`, operationId, actorUserId, createdAt: entry.createdAt,
      costState: entry.settled ? 'settled' : 'reserved',
      reservedMinor: entry.chargedMinor,
      actualMinor: entry.settled ? entry.chargedMinor : null,
    });
  }
}

function insertOneClickRun(projectId: string): string {
  const runId = `run-${projectId}`;
  db.prepare(`INSERT OR IGNORE INTO one_click_film_runs (id, projectId, createdAt, updatedAt)
    VALUES (?, ?, ?, ?)`).run(runId, projectId, NOW, NOW);
  return runId;
}
function insertOneClickEntry(runId: string, projectId: string, entryId: string, ordinal: number): void {
  db.prepare(`INSERT OR IGNORE INTO one_click_film_entries (id, runId, projectId, ordinal, code,
    structure, analysisId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, '{}', 'analysis', ?, ?)`)
    .run(entryId, runId, projectId, ordinal, `F${String(ordinal).padStart(2, '0')}`, NOW, NOW);
}
function insertOneClickExport(input: {
  id: string; runId: string; projectId: string; entryId: string; entryCode: string;
  requestKey: string; createdAt: string;
}): void {
  db.prepare(`INSERT INTO one_click_film_exports (id, runId, projectId, entryId, entryCode,
    requestKey, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.runId, input.projectId, input.entryId, input.entryCode,
      input.requestKey, input.createdAt);
}
function insertFinalEditGroup(id: string, projectId: string): void {
  db.prepare(`INSERT INTO final_edit_groups (id, projectId, scriptDraftId, shotSetId,
    scriptSnapshotJson, narrationHash, narrationConfigJson, coverTitleJson, textStylesJson,
    createdAt, updatedAt) VALUES (?, ?, 'draft', 'set', '{}', ?, '{}', '{}', '{}', ?, ?)`)
    .run(id, projectId, `hash-${id}`, NOW, NOW);
}
function insertFinalEditVariant(id: string, groupId: string, indexNum: number): void {
  db.prepare(`INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset,
    timelineJson, bgmJson, coverJson, createdAt, updatedAt) VALUES (?, ?, ?, 'default', '{}', '{}', '{}', ?, ?)`)
    .run(id, groupId, indexNum, NOW, NOW);
}
function insertFinalEditJob(input: { id: string; projectId: string; groupId: string; variantId: string }): void {
  db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase,
    requestKey, inputSnapshotJson, createdAt) VALUES (?, ?, ?, ?, 'render', 'succeeded', 'done', ?, '{}', ?)`)
    .run(input.id, input.projectId, input.groupId, input.variantId, `req-${input.id}`, NOW);
}
function insertArtifact(input: {
  id: string; projectId: string; kind: 'final_video' | 'packaged_video';
  sourceJobId: string; createdAt: string;
}): void {
  db.prepare(`INSERT INTO project_artifacts (id, projectId, kind, displayName, relativePath,
    mimeType, sourceJobId, createdAt) VALUES (?, ?, ?, ?, ?, 'video/mp4', ?, ?)`)
    .run(input.id, input.projectId, input.kind, `${input.id}.mp4`,
      `projects/${input.projectId}/${input.id}`, input.sourceJobId, input.createdAt);
}

// 十月项目：只用于「缺省导出逐字节兼容」与「账期收敛」——尝试先插，transportSeq 固定为 1。
insertProject({ id: 'p-oct', name: '十月项目', ownerUserId: alice.userId, namingDate: '20261020' });
projectCost('p-oct', alice.userId, [{ chargedMinor: 999, createdAt: '2026-10-20T03:00:00.000Z', settled: true }]);

// 十一月项目：
// p-variety bob  新品种草 11-18 成本 300，1 条成片（常规变体去重）→ 已导出
// p-formula 张三 AI种草   11-15 成本   7，0 条，名称/字段全部以公式字符开头
// p-deleted 张三 历史空类型 11-12 成本 30，0 条，软删除
// p-zero    李四 AI种草   11-10 成本  52，0 条
// p-ocf     张三 一键成片 11-05 成本 100，2 条（entry-A 重导2次 + entry-B）
insertProject({ id: 'p-variety', name: '新品种草项目', ownerUserId: bob.userId, productionType: '新品种草', namingDate: '20261118', editorName: '李四' });
projectCost('p-variety', bob.userId, [{ chargedMinor: 300, createdAt: '2026-11-18T03:00:00.000Z', settled: true }]);
insertProject({ id: 'p-formula', name: '=2+3', ownerUserId: alice.userId, productionType: 'AI种草', namingDate: '20261115', storeCode: '+1', productCode: '-1', editorName: '@x' });
projectCost('p-formula', alice.userId, [{ chargedMinor: 7, createdAt: '2026-11-15T03:00:00.000Z' }]);
insertProject({ id: 'p-deleted', name: '已删除项目', ownerUserId: alice.userId, productionType: '', namingDate: '20261112' });
projectCost('p-deleted', alice.userId, [{ chargedMinor: 30, createdAt: '2026-11-12T03:00:00.000Z' }]);
insertProject({ id: 'p-zero', name: '零成片项目', ownerUserId: bob.userId, productionType: 'AI种草', namingDate: '20261110', editorName: '李四' });
projectCost('p-zero', bob.userId, [{ chargedMinor: 52, createdAt: '2026-11-10T03:00:00.000Z' }]);
insertProject({ id: 'p-ocf', name: '一键成片项目', ownerUserId: alice.userId, workflowType: 'one_click_film', productionType: 'AI种草', namingDate: '20261105' });
projectCost('p-ocf', alice.userId, [{ chargedMinor: 100, createdAt: '2026-11-05T03:00:00.000Z' }]);

const ocfRun = insertOneClickRun('p-ocf');
insertOneClickEntry(ocfRun, 'p-ocf', 'entry-A', 1);
insertOneClickEntry(ocfRun, 'p-ocf', 'entry-B', 2);
insertOneClickExport({ id: 'ocf-export-1', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-A', entryCode: 'F01', requestKey: 'A:v1', createdAt: '2026-11-07T03:00:00.000Z' });
insertOneClickExport({ id: 'ocf-export-2', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-A', entryCode: 'F01', requestKey: 'A:v2', createdAt: '2026-11-09T03:00:00.000Z' });
insertOneClickExport({ id: 'ocf-export-3', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-B', entryCode: 'F02', requestKey: 'B:v1', createdAt: '2026-11-08T03:00:00.000Z' });

insertFinalEditGroup('g-variety', 'p-variety');
insertFinalEditVariant('v-variety-ok', 'g-variety', 1);
insertFinalEditJob({ id: 'j-variety-1', projectId: 'p-variety', groupId: 'g-variety', variantId: 'v-variety-ok' });
insertArtifact({ id: 'a-variety-1', projectId: 'p-variety', kind: 'final_video', sourceJobId: 'j-variety-1', createdAt: '2026-11-18T03:00:00.000Z' });

db.prepare("UPDATE team_resource_scopes SET deletedAt = ?, deletedBy = ? WHERE resourceType = 'project' AND resourceId = 'p-deleted'")
  .run('2026-11-28T03:00:00.000Z', admin.userId);

// ── 期望值（独立于实现手写；金额为裸两位小数，时间为 Asia/Shanghai） ─────────────
const BOM = '\uFEFF';
const RANGE_OCT = 'from=2026-09-30T16%3A00%3A00.000Z&to=2026-10-31T16%3A00%3A00.000Z';
const RANGE_NOV = 'from=2026-10-31T16%3A00%3A00.000Z&to=2026-11-30T16%3A00%3A00.000Z';

const DETAIL_HEADER = [
  'attemptId', 'operationId', 'taskId', 'actorUserId', 'employeeId', 'actorDisplayName',
  'module', 'step', 'model', 'businessAttemptNo', 'submitRound', 'transportSeq',
  'submissionState', 'outcome', 'remoteId', 'accountingPeriod', 'policyVersion',
  'configVersion', 'clientVersion', 'serverReleaseId', 'errorId', 'costStatus',
  'reservedMinor', 'actualMinor', 'usageMirrorStatus', 'createdAt',
  'unifiedModel', 'reportingModel',
].join(',');
const DETAIL_OCT_ROW = [
  'attempt-p-oct-0', 'op-p-oct-0', 'task-p-oct-0', alice.userId, '0001', '张三',
  'image', 'submit', 'image2-medium', '1', '1', '1',
  'terminal', 'succeeded', '', '2026-11', '1',
  '', '', '', '', 'settled',
  '999', '999', 'missing', '2026-10-20T03:00:00.000Z',
  '', 'image2-medium',
].join(',');
const DETAIL_OCT_CSV = `${BOM}${DETAIL_HEADER}\r\n${DETAIL_OCT_ROW}\r\n`;

const PROJECT_HEADER = [
  '项目日期', '项目名称', '流程', '生产类型', '片型分类', '店铺', '型号',
  '剪辑师', '负责人', '工号', '导出状态', '是否已删除',
  '导出成片条数', '项目总成本（元）', '单条成本（元）', '最近导出时间',
].join(',');
const PROJECT_NOV_ROWS = [
  '2026-11-18,新品种草项目,常规,新品种草,常规 · 新品种草,B店,PC672-A,李四,李四,0002,已导出,否,1,3.00,3.00,2026-11-18 11:00:00',
  "2026-11-15,'=2+3,常规,AI种草,常规 · AI种草,'+1,'-1,'@x,张三,0001,未导出,否,0,0.07,,",
  '2026-11-12,已删除项目,常规,,常规 · 其他,B店,PC672-A,张三,张三,0001,未导出,是,0,0.30,,',
  '2026-11-10,零成片项目,常规,AI种草,常规 · AI种草,B店,PC672-A,李四,李四,0002,未导出,否,0,0.52,,',
  '2026-11-05,一键成片项目,一键成片,AI种草,一键成片,B店,PC672-A,张三,张三,0001,已导出,否,2,1.00,0.50,2026-11-09 11:00:00',
];
const PROJECT_NOV_CSV = `${BOM}${PROJECT_HEADER}\r\n${PROJECT_NOV_ROWS.join('\r\n')}\r\n`;
const PROJECT_OCT_CSV = `${BOM}${PROJECT_HEADER}\r\n2026-10-20,十月项目,常规,AI种草,常规 · AI种草,B店,PC672-A,张三,张三,0001,未导出,否,0,9.99,,\r\n`;

const MEMBER_HEADER = [
  '负责人', '工号', '已导出项目数', '导出成片条数', '交付总成本（元）', '单条平均成本（元）',
  '未导出项目数', '未导出在途成本（元）',
  '一键成片条数', '一键成片总成本（元）', '一键成片单条成本（元）',
  '常规 · AI种草条数', '常规 · AI种草总成本（元）', '常规 · AI种草单条成本（元）',
  '常规 · 新品种草条数', '常规 · 新品种草总成本（元）', '常规 · 新品种草单条成本（元）',
  '常规 · AI主图条数', '常规 · AI主图总成本（元）', '常规 · AI主图单条成本（元）',
].join(',');
const MEMBER_NOV_ROWS = [
  '李四,0002,1,1,3.00,3.00,1,0.52,0,0.00,,0,0.00,,1,3.00,3.00,0,0.00,',
  '张三,0001,1,2,1.00,0.50,2,0.37,2,1.00,0.50,0,0.00,,0,0.00,,0,0.00,',
  // 管理员本账期没有项目，但成员表列的是团队全表：必须补一行零值，否则表格与 CSV 对不上。
  '管理员,0000,0,0,0.00,,0,0.00,0,0.00,,0,0.00,,0,0.00,,0,0.00,',
];
const MEMBER_NOV_CSV = `${BOM}${MEMBER_HEADER}\r\n${MEMBER_NOV_ROWS.join('\r\n')}\r\n`;

// ── 路由调用 ────────────────────────────────────────────────────────────────
function request(query: string, cookie: string): Request {
  const headers = new Headers();
  headers.set('Cookie', cookie);
  headers.set('Origin', 'https://studio.example.test');
  headers.set('x-csrf-token', 'csrf-test');
  headers.set('x-creative-studio-client-version', '0.7.1');
  headers.set('x-creative-studio-client-api', '1');
  return new Request(`https://studio.example.test/api/team/usage/export${query}`, { headers });
}
/** `Response.text()` 会吃掉 BOM，所以这里按字节解码并校验真正的 UTF-8 BOM。 */
async function csvOf(query: string, cookie = adminCookie): Promise<{ response: Response; body: string; bytes: Uint8Array }> {
  const response = await exportRoute.GET(request(query, cookie));
  assert.equal(response.status, 200, `${query} -> ${await response.clone().text()}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  return { response, body, bytes };
}

try {
  // ── 1. 缺省 / view=detail 逐字节等于改造前的调用明细 CSV ─────────────────────
  const legacy = await csvOf(`?${RANGE_OCT}`);
  assert.equal(legacy.body, DETAIL_OCT_CSV, '不传 view 时必须返回改造前完全一致的调用明细 CSV');
  assert.equal(legacy.response.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(legacy.response.headers.get('content-disposition'), 'attachment; filename="team-usage.csv"');
  assert.equal(legacy.response.headers.get('cache-control'), 'no-store');
  assert.equal(legacy.body.startsWith(BOM), true, 'CSV 必须以 UTF-8 BOM 开头');
  assert.deepEqual([...legacy.bytes.slice(0, 3)], [0xEF, 0xBB, 0xBF], 'CSV 首个字节必须是 UTF-8 BOM');
  assert.equal(legacy.body.includes('\r\n'), true, 'CSV 必须使用 CRLF');
  assert.equal(legacy.body.replace(BOM, '').split('\r\n').length, 3, '表头 + 1 行 + 结尾换行');

  const explicitDetail = await csvOf(`?view=detail&${RANGE_OCT}`);
  assert.equal(explicitDetail.body, legacy.body, 'view=detail 与缺省视图必须逐字节一致');
  assert.equal(explicitDetail.response.headers.get('content-disposition'), 'attachment; filename="team-usage.csv"');

  // 服务层：默认调用明细导出仍走同一函数、同一结果。
  const serviceDetail = exportTeamUsageCsv(db, adminView, { from: '2026-09-30T16:00:00.000Z', to: '2026-10-31T16:00:00.000Z' });
  assert.equal(serviceDetail, DETAIL_OCT_CSV, 'exportTeamUsageCsv 的行为不得被本次改动改变');

  // 成员管理页的既有链接 `/api/team/usage/export?period=month` 必须继续拿到调用明细。
  const monthLink = await csvOf('?period=month');
  assert.equal(monthLink.response.headers.get('content-disposition'), 'attachment; filename="team-usage.csv"');
  assert.equal(monthLink.body, `${BOM}${DETAIL_HEADER}\r\n`, '成员管理页「导出本月 CSV」仍必须是调用明细表头');

  // ── 2. 项目成片成本（16 列） ────────────────────────────────────────────────
  const project = await csvOf(`?view=project&${RANGE_NOV}`);
  assert.equal(project.response.headers.get('content-disposition'), 'attachment; filename="team-usage-project-cost.csv"');
  assert.equal(project.body, PROJECT_NOV_CSV, '项目成本 CSV 的列、行序、空单条成本与时间格式必须与设计一致');
  const projectRows = project.body.replace(BOM, '').trimEnd().split('\r\n');
  assert.equal(projectRows[0], PROJECT_HEADER);
  assert.equal(projectRows[0].split(',').length, 16, '项目成本视图必须恰好 16 列');
  assert.ok(projectRows.some((row) => /,0\.07,,$/.test(row)), '0 条成片的单条成本必须是空串');
  assert.ok(projectRows.some((row) => row.endsWith(',0.50,2026-11-09 11:00:00')), '有片项目的单条成本与最近导出时间');
  assert.ok(projectRows.every((row) => !row.includes('¥')), 'CSV 金额不得带货币符号');

  // ── 3. 成员成片成本（固定 8 + 12 = 20 列） ──────────────────────────────────
  const member = await csvOf(`?view=member&${RANGE_NOV}`);
  assert.equal(member.response.headers.get('content-disposition'), 'attachment; filename="team-usage-member-cost.csv"');
  assert.equal(member.body, MEMBER_NOV_CSV, '成员成本 CSV 必须固定四类片型 12 列');
  const memberRows = member.body.replace(BOM, '').trimEnd().split('\r\n');
  assert.equal(memberRows[0].split(',').length, 20, '成员成本视图必须恰好 20 列');
  assert.equal(memberRows[0].includes('常规 · 其他'), false, '「常规 · 其他」不得变成动态列');
  assert.equal(memberRows.length, 4, '表头 + 两位负责人 + 一位零值成员（管理员本账期无项目）');

  // ── 4. 账期 / scope / actorUserId 实际收敛，分页参数不截断 ───────────────────
  const projectOct = await csvOf(`?view=project&${RANGE_OCT}`);
  assert.equal(projectOct.body, PROJECT_OCT_CSV, '账期外的项目不得出现在导出中');

  const drilldown = await csvOf(`?view=project&scope=team&actorUserId=${bob.userId}&${RANGE_NOV}`);
  assert.equal(drilldown.body.replace(BOM, '').trimEnd().split('\r\n').length, 3, '成员下钻只导该成员的两个项目');
  assert.ok(drilldown.body.includes('新品种草项目') && drilldown.body.includes('零成片项目'));
  assert.equal(drilldown.body.includes('一键成片项目'), false, '下钻不得包含其他成员的项目');

  const memberDrilldown = await csvOf(`?view=member&scope=team&actorUserId=${bob.userId}&${RANGE_NOV}`);
  assert.equal(memberDrilldown.body, `${BOM}${MEMBER_HEADER}\r\n${MEMBER_NOV_ROWS[0]}\r\n`, '成员下钻只导该成员一行');

  const selfScope = await csvOf(`?view=project&scope=self&${RANGE_NOV}`);
  assert.equal(selfScope.body, `${BOM}${PROJECT_HEADER}\r\n`, '管理员 scope=self 时没有本人负责项目，只输出表头');

  const paginated = await csvOf(`?view=project&section=channels&page=7&pageSize=25&${RANGE_NOV}`);
  assert.equal(paginated.body, PROJECT_NOV_CSV, '分页与 section 参数不得截断导出内容');

  // ── 5. 公式注入转义（= + - @ 全部前置单引号） ───────────────────────────────
  const formulaRow = project.body.replace(BOM, '').split('\r\n')[2];
  assert.ok(formulaRow.startsWith("2026-11-15,'=2+3,常规,AI种草"), `公式注入必须以单引号转义：${formulaRow}`);
  for (const cell of ["'+1", "'-1", "'@x"]) {
    assert.ok(formulaRow.includes(cell), `以 ${cell.slice(1)} 开头的单元格必须转义为 ${cell}`);
  }

  // ── 6. 员工对任意视角一律 403（服务函数内强制，不只是路由） ─────────────────
  for (const query of ['', '?view=detail', `?view=project&${RANGE_NOV}`, `?view=member&${RANGE_NOV}`]) {
    const response = await exportRoute.GET(request(query, alice.cookie));
    assert.equal(response.status, 403, `员工请求 ${query || '(缺省)'} 必须 403`);
  }
  for (const view of ['project', 'member'] as const) {
    assert.throws(
      () => exportTeamCostCsv(db, { userId: alice.userId, role: 'employee' }, {
        from: '2026-10-31T16:00:00.000Z', to: '2026-11-30T16:00:00.000Z',
      }, view),
      (error: unknown) => (error as { status?: number }).status === 403
        && (error as { code?: string }).code === 'usage_export_forbidden',
      '员工直接调用服务层导出成本 CSV 也必须是 403（不能只靠路由）',
    );
  }

  // ── 7. 非法 view → 400 invalid_usage_view ──────────────────────────────────
  const invalid = await exportRoute.GET(request('?view=bogus', adminCookie));
  assert.equal(invalid.status, 400);
  const invalidBody = await invalid.json() as { error?: string };
  assert.equal(invalidBody.error, 'invalid_usage_view');

  console.log('PASS: team usage export views (detail compat / project cost / member cost / auth / escaping)');
} finally {
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
