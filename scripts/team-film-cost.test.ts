// 02 号票：成片产出归集与四类片型单条成本汇总的合同。
//
// 覆盖规格验收：
// - 跨月归属：按项目创建日期（北京时间、优先冻结 namingDate）归集，全生命周期成本完整归入；
// - 去重：一键成片按 entryId、常规项目按 COALESCE(final_edit_jobs.variantId, project_artifacts.id)；
// - 未导出项目不参与单条均价分子分母，0 条时均价返回 null（前端显示 `—`）；
// - 软删除项目留账并标记；创作画布（scopeType=canvas）不计入；
// - 可选模块表缺失时降级为零值，绝不抛错；
// - 权限隔离：员工只看本人项目、请求他人 403；管理员全团队/自己/成员下钻。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// `@/…` 别名（路由文件用）与无扩展名相对导入都在这里解析，与其他团队路由测试同一套钩子。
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

// ── 1. 零依赖纯契约：片型分类 / 均价取整 / 已导出判定 ────────────────────────────
const {
  FILM_CATEGORIES,
  FILM_CATEGORY_LABELS,
  PRIMARY_FILM_CATEGORIES,
  TEAM_FILM_COST_NOTICE,
  averageFilmCostMinor,
  filmCategoryOf,
  hasExportedFilm,
} = await import('../lib/team-film-cost.ts');
const { PRODUCTION_TYPES } = await import('../lib/project-production-identity.ts');

assert.deepEqual(
  [...FILM_CATEGORIES],
  [
    'one_click_film',
    'regular_ai_seeding',
    'regular_new_variety',
    'regular_ai_key_visual',
    'regular_other',
  ],
  '片型分类顺序即看板并排顺序，历史兜底排最后',
);
assert.deepEqual(
  [...PRIMARY_FILM_CATEGORIES],
  ['one_click_film', 'regular_ai_seeding', 'regular_new_variety', 'regular_ai_key_visual'],
  '固定输出 4 类主分类',
);
assert.deepEqual(FILM_CATEGORY_LABELS, {
  one_click_film: '一键成片',
  regular_ai_seeding: '常规 · AI种草',
  regular_new_variety: '常规 · 新品种草',
  regular_ai_key_visual: '常规 · AI主图',
  regular_other: '常规 · 其他',
});
assert.equal(TEAM_FILM_COST_NOTICE.includes('按项目创建日期'), true);
assert.equal(TEAM_FILM_COST_NOTICE.includes('不参与单条均价'), true);

// 一键成片工作流优先于 productionType。
assert.equal(filmCategoryOf({ workflowType: 'one_click_film', productionType: 'AI种草' }), 'one_click_film');
assert.equal(filmCategoryOf({ workflowType: 'one_click_film', productionType: '' }), 'one_click_film');
assert.equal(filmCategoryOf({ workflowType: 'complex_product', productionType: 'AI种草' }), 'regular_ai_seeding');
assert.equal(filmCategoryOf({ workflowType: 'complex_product', productionType: '新品种草' }), 'regular_new_variety');
assert.equal(filmCategoryOf({ workflowType: 'complex_product', productionType: 'AI主图' }), 'regular_ai_key_visual');
// 历史空串与未知值必须落「常规 · 其他」，不能反推成 AI主图。
assert.equal(filmCategoryOf({ workflowType: 'complex_product', productionType: '' }), 'regular_other');
assert.equal(filmCategoryOf({ workflowType: 'complex_product', productionType: '已废弃类型' }), 'regular_other');
assert.equal(filmCategoryOf({ workflowType: '', productionType: 'AI主图' }), 'regular_ai_key_visual');

// 生产类型白名单里每个值都必须有独立分类（防止白名单加枚举而分类表漏改）。
const mapped = PRODUCTION_TYPES.map((type) => filmCategoryOf({ workflowType: 'complex_product', productionType: type }));
assert.equal(new Set(mapped).size, PRODUCTION_TYPES.length,
  `生产类型分类不可重复：${PRODUCTION_TYPES.join('/')} → ${mapped.join('/')}`);
assert.equal(mapped.includes('regular_other'), false, '白名单内类型不得落兜底分类');

assert.equal(averageFilmCostMinor(101, 3), 34, '101 分 / 3 条四舍五入为 34');
assert.equal(averageFilmCostMinor(0, 0), null, '0 条时均价为 null，不得为 0');
assert.equal(averageFilmCostMinor(100, 0), null, '未导出项目的成本不能摊到 0 条上');
assert.equal(averageFilmCostMinor(0, 5), 0, '有成本为零的成片时均价是 0');
assert.equal(averageFilmCostMinor(1, 2), 1, '0.5 向上取整');
assert.equal(averageFilmCostMinor(Number.NaN, 3), null);
assert.equal(averageFilmCostMinor(10, -1), null);

assert.equal(hasExportedFilm(0), false);
assert.equal(hasExportedFilm(1), true);
assert.equal(hasExportedFilm(Number.NaN), false);

console.log('team-film-cost: 纯契约断言通过');

// ── 2. 读侧聚合：真实 SQLite 迁移 + 临时数据根 ──────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-film-cost-'));
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-film-cost',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-film-cost',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { ONE_CLICK_FILM_MIGRATIONS } = await import('../lib/one-click-film/schema.ts');
const { registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
const { queryTeamFilmCost } = await import('../lib/team-service/film-cost.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const { queryTeamUsageSummary } = await import('../lib/team-service/usage.ts');
const usageRoute = await import('../app/api/team/usage/route.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-film-cost', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
// 一键成片表不属于 getDb() 的启动建表范围，必须显式建（库缺失时要靠读侧探测降级）。
for (const migration of ONE_CLICK_FILM_MIGRATIONS) db.exec(migration.sql);

const NOW = '2026-11-01T00:00:00.000Z';
function insertUser(id: string, employeeId: string, displayName: string, role: 'employee' | 'admin'): void {
  db.prepare(`INSERT INTO team_users (
    id, employeeId, displayName, role, status, passwordHash, mustChangePassword,
    sessionVersion, createdAt, updatedAt
  ) VALUES (?, ?, ?, ?, 'active', 'not-used', 0, 1, ?, ?)`).run(id, employeeId, displayName, role, NOW, NOW);
}

interface ProjectFixture {
  id: string;
  /** `null` = 没有归属登记（无 `team_resource_scopes` 行）。 */
  ownerUserId: string | null;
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
  ) VALUES (?, ?, 'provider-film-cost', 'image2-medium', '', 'draft', ?,
    ?, ?, ?, ?, ?, '', ?)`)
    .run(
      input.id, `项目-${input.id}`, input.createdAt ?? NOW,
      input.workflowType ?? 'complex_product', input.productionType ?? 'AI种草',
      input.namingDate ?? '', input.storeCode ?? 'B店', input.productCode ?? 'PC672-A',
      input.editorName ?? '张三',
    );
  if (input.ownerUserId) {
    registerRootScope(db, { resourceType: 'project', resourceId: input.id, ownerUserId: input.ownerUserId });
  }
}

let readySeq = 0;
function insertOperation(input: {
  id: string; actorUserId: string; taskId: string; createdAt: string;
  scopeType?: 'project' | 'canvas' | 'shot_set'; scopeId: string;
  module?: string; status?: string; step?: string; quoteJson?: string;
}): void {
  readySeq += 1;
  db.prepare(`INSERT INTO execution_operations (
    id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision,
    businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey,
    providerSnapshotJson, requiredPoolsJson, quoteJson, status, waitReason, readySeq,
    createdAt, updatedAt, mediaTaskId, channelKey
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'r1', ?, 1, ?, '{}', 'image.submit', ?, '[]', ?,
    ?, NULL, ?, ?, ?, NULL, NULL)`)
    .run(
      input.id, `key-${input.id}`, input.actorUserId, input.scopeType ?? 'project', input.scopeId,
      input.module ?? 'image', input.taskId, input.step ?? 'submit', `business-${input.id}`,
      `hash-${input.id}`, JSON.stringify({ model: 'image2-medium' }),
      input.quoteJson ?? '{"kind":"priced"}', input.status ?? 'succeeded', readySeq,
      input.createdAt, input.createdAt,
    );
}

let transportSeq = 0;
function insertAttempt(input: {
  id: string; operationId: string; actorUserId: string; createdAt: string;
  costState: 'reserved' | 'unknown' | 'settled' | 'released';
  reservedMinor: number; actualMinor: number | null;
  terminalState?: string | null; accountingPeriod?: string;
}): void {
  transportSeq += 1;
  db.prepare(`INSERT INTO execution_attempts (
    id, operationId, permitId, actorId, businessAttemptNo, submitRound, transportSeq,
    providerSnapshotJson, pricingSnapshotJson, submissionState, terminalState,
    instanceId, fence, leaseOwner, leaseUntil, remoteId, receiptJson,
    intentJournalSeq, receiptJournalSeq, errorCode, policyVersion, accountingPeriod,
    currency, reservedMinor, actualMinor, costState, createdAt, updatedAt
  ) VALUES (?, ?, ?, ?, 1, 1, ?, '{"model":"image2-medium"}', NULL, 'terminal', ?,
    'film-cost', 1, 'test', '2099-01-01T00:00:00.000Z', NULL, NULL, 1, NULL, NULL, 1, ?,
    'CNY', ?, ?, ?, ?, ?)`)
    .run(
      input.id, input.operationId, `permit-${input.id}`, input.actorUserId, transportSeq,
      input.terminalState ?? 'succeeded', input.accountingPeriod ?? '2026-11',
      input.reservedMinor, input.actualMinor, input.costState, input.createdAt, input.createdAt,
    );
}

interface CostEntry {
  chargedMinor: number;
  createdAt: string;
  settled?: boolean;
  /** `unknown` + 已终态 → 待核账（charged = reserved）。 */
  uncertain?: boolean;
  unpriced?: boolean;
}
/** 一个项目的若干条尝试：已结算取 actual、估算/待核账取 reserved、未定价记 0。 */
function projectCost(projectId: string, actorUserId: string, entries: readonly CostEntry[]): void {
  for (const [index, entry] of entries.entries()) {
    const operationId = `op-${projectId}-${index}`;
    insertOperation({
      id: operationId, actorUserId, taskId: `task-${projectId}-${index}`,
      createdAt: entry.createdAt, scopeId: projectId,
      quoteJson: entry.unpriced ? '{"kind":"unpriced"}' : '{"kind":"priced"}',
    });
    insertAttempt({
      id: `attempt-${projectId}-${index}`, operationId, actorUserId, createdAt: entry.createdAt,
      costState: entry.settled ? 'settled' : entry.uncertain ? 'unknown' : 'reserved',
      reservedMinor: entry.chargedMinor,
      actualMinor: entry.settled ? entry.chargedMinor : null,
    });
  }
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
function insertFinalEditJob(input: {
  id: string; projectId: string; groupId: string | null; variantId: string | null; status?: string;
  finishedAt?: string | null;
}): void {
  db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase,
    requestKey, inputSnapshotJson, createdAt, finishedAt) VALUES (?, ?, ?, ?, 'render', ?, 'done', ?, '{}', ?, ?)`)
    .run(input.id, input.projectId, input.groupId, input.variantId, input.status ?? 'succeeded',
      `req-${input.id}`, NOW, input.finishedAt ?? null);
}
function insertArtifact(input: {
  id: string; projectId: string; kind: 'final_video' | 'packaged_video' | 'final_cover';
  sourceJobId: string | null; createdAt?: string; mimeType?: string;
}): void {
  db.prepare(`INSERT INTO project_artifacts (id, projectId, kind, displayName, relativePath,
    mimeType, sourceJobId, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.projectId, input.kind, `${input.id}.mp4`,
      `projects/${input.projectId}/${input.id}`,
      input.mimeType ?? (input.kind === 'final_cover' ? 'image/jpeg' : 'video/mp4'),
      input.sourceJobId, input.createdAt ?? NOW);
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
  requestKey: string; createdAt?: string;
}): void {
  db.prepare(`INSERT INTO one_click_film_exports (id, runId, projectId, entryId, entryCode,
    requestKey, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.runId, input.projectId, input.entryId, input.entryCode,
      input.requestKey, input.createdAt ?? NOW);
}

// ── 固定账期（上海时区，与团队用量页同一套半开 UTC 区间） ──────────────────────
const RANGE_NOV = { from: '2026-10-31T16:00:00.000Z', to: '2026-11-30T16:00:00.000Z' };
const RANGE_OCT = { from: '2026-09-30T16:00:00.000Z', to: '2026-10-31T16:00:00.000Z' };
const RANGE_DEC = { from: '2026-11-30T16:00:00.000Z', to: '2026-12-31T16:00:00.000Z' };
// 2027 年 1 月：无归属归集、双表重复计数、重复发布与谓词收敛都用这个干净的月份，
// 避免往 11 月的既有期望值里塞噪声。
const RANGE_JAN = { from: '2026-12-31T16:00:00.000Z', to: '2027-01-31T16:00:00.000Z' };

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-film-cost-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-film-cost-password' });
const admin = adminSession.principal;
const adminCookie = sessionCookie(adminSession.token).split(';', 1)[0];
insertUser('alice', '0001', '张三', 'employee');
insertUser('bob', '0002', '李四', 'employee');

const adminView = { userId: admin.userId, role: 'admin' as const };
const aliceView = { userId: 'alice', role: 'employee' as const };
const bobView = { userId: 'bob', role: 'employee' as const };

db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider-film-cost', '成片成本供应商', 'http://127.0.0.1:9', 'fixture', 'image2-medium')").run();

// 固定数据（跨月 / 四类片型 / 兜底分类 / 未导出 / 软删 / 画布 / 去重）：
// p-ocf     alice 一键成片    11-05  成本 100  2 条（entry-A 重导 2 次 + entry-B 1 次）
// p-seed    alice AI种草      11-10  成本  52  1 条（同变体两次渲染去重）＋失败任务不计
// p-derived alice AI种草      派生   11-01  成本  30  0 条（软删，留未导出在途成本）
// p-other   alice 兜底类型    11-20  成本   7  0 条
// p-variety bob   新品种草    11-30  成本 300  0 条（11 月与 12 月各一笔，跨月完整归属 11 月）
// p-kv      bob   AI主图      11-25  成本   0  2 条（无任务的历史产物按产物 id 兜底去重；软删留账）
// p-cross   alice AI种草      10-20  成本 1049 0 条（不属于 11 月）
// p-dec     bob   AI种草      12-02  成本 888  0 条（不属于 11 月）
insertProject({ id: 'p-ocf', ownerUserId: 'alice', workflowType: 'one_click_film', productionType: 'AI种草', namingDate: '20261105', createdAt: '2026-11-05T02:00:00.000Z' });
insertProject({ id: 'p-seed', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20261110', createdAt: '2026-11-10T02:00:00.000Z' });
insertProject({ id: 'p-derived', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '', createdAt: '2026-10-31T17:00:00.000Z' });
insertProject({ id: 'p-other', ownerUserId: 'alice', productionType: '', namingDate: '20261120', createdAt: '2026-11-20T02:00:00.000Z' });
insertProject({ id: 'p-variety', ownerUserId: 'bob', productionType: '新品种草', namingDate: '20261130', createdAt: '2026-11-30T02:00:00.000Z' });
insertProject({ id: 'p-kv', ownerUserId: 'bob', productionType: 'AI主图', namingDate: '20261125', createdAt: '2026-11-25T02:00:00.000Z' });
insertProject({ id: 'p-cross', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20261020', createdAt: '2026-10-20T02:00:00.000Z' });
insertProject({ id: 'p-dec', ownerUserId: 'bob', productionType: 'AI种草', namingDate: '20261202', createdAt: '2026-12-02T02:00:00.000Z' });

projectCost('p-ocf', 'alice', [
  { chargedMinor: 60, createdAt: '2026-11-05T03:00:00.000Z' },
  { chargedMinor: 40, createdAt: '2026-11-06T03:00:00.000Z', settled: true },
]);
projectCost('p-seed', 'alice', [{ chargedMinor: 52, createdAt: '2026-11-10T03:00:00.000Z' }]);
projectCost('p-derived', 'alice', [{ chargedMinor: 30, createdAt: '2026-11-01T03:00:00.000Z' }]);
projectCost('p-other', 'alice', [{ chargedMinor: 7, createdAt: '2026-11-20T03:00:00.000Z' }]);
// 跨月：11 月创建，12 月追加返工；查 11 月要完整含两笔，查 12 月不出现。
projectCost('p-variety', 'bob', [
  { chargedMinor: 120, createdAt: '2026-11-30T03:00:00.000Z' },
  { chargedMinor: 180, createdAt: '2026-12-01T03:00:00.000Z' },
]);
// 10 月项目：一笔已结算 + 一笔待核账 + 一笔未定价，用来验证三类金额口径都接进来了。
projectCost('p-cross', 'alice', [
  { chargedMinor: 999, createdAt: '2026-10-20T03:00:00.000Z', settled: true },
  { chargedMinor: 50, createdAt: '2026-10-21T03:00:00.000Z', uncertain: true },
  { chargedMinor: 0, createdAt: '2026-10-22T03:00:00.000Z', unpriced: true },
]);
projectCost('p-dec', 'bob', [{ chargedMinor: 888, createdAt: '2026-12-02T03:00:00.000Z' }]);

// 画布：没有 projectId，scopeType='canvas'，绝不计入任何项目成本。
insertOperation({ id: 'op-canvas', actorUserId: 'alice', taskId: 'canvas-task', createdAt: '2026-11-15T04:00:00.000Z', scopeType: 'canvas', scopeId: 'canvas-1', module: 'canvas' });
insertAttempt({ id: 'attempt-canvas', operationId: 'op-canvas', actorUserId: 'alice', createdAt: '2026-11-15T04:00:00.000Z', costState: 'settled', reservedMinor: 777, actualMinor: 777 });

// 一键成片：同一 entryId 改包装重导两次只算 1 条；entry-B 另算 1 条。
const ocfRun = insertOneClickRun('p-ocf');
insertOneClickEntry(ocfRun, 'p-ocf', 'entry-A', 1);
insertOneClickEntry(ocfRun, 'p-ocf', 'entry-B', 2);
insertOneClickExport({ id: 'ocf-export-1', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-A', entryCode: 'F01', requestKey: 'A:v1', createdAt: '2026-11-07T03:00:00.000Z' });
insertOneClickExport({ id: 'ocf-export-2', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-A', entryCode: 'F01', requestKey: 'A:v2', createdAt: '2026-11-09T03:00:00.000Z' });
insertOneClickExport({ id: 'ocf-export-3', runId: ocfRun, projectId: 'p-ocf', entryId: 'entry-B', entryCode: 'F02', requestKey: 'B:v1', createdAt: '2026-11-08T03:00:00.000Z' });

// 常规项目：同一 variantId 两次渲染只算 1 条；失败任务与封面不计。
insertFinalEditGroup('g-seed', 'p-seed');
insertFinalEditVariant('v-seed-ok', 'g-seed', 1);
insertFinalEditVariant('v-seed-failed', 'g-seed', 2);
insertFinalEditJob({ id: 'j-seed-1', projectId: 'p-seed', groupId: 'g-seed', variantId: 'v-seed-ok' });
insertFinalEditJob({ id: 'j-seed-2', projectId: 'p-seed', groupId: 'g-seed', variantId: 'v-seed-ok' });
insertFinalEditJob({ id: 'j-seed-3', projectId: 'p-seed', groupId: 'g-seed', variantId: 'v-seed-failed', status: 'failed' });
insertArtifact({ id: 'a-seed-1', projectId: 'p-seed', kind: 'final_video', sourceJobId: 'j-seed-1' });
insertArtifact({ id: 'a-seed-2', projectId: 'p-seed', kind: 'final_video', sourceJobId: 'j-seed-2' });
insertArtifact({ id: 'a-seed-3', projectId: 'p-seed', kind: 'final_video', sourceJobId: 'j-seed-3' });
insertArtifact({ id: 'a-seed-cover', projectId: 'p-seed', kind: 'final_cover', sourceJobId: 'j-seed-1' });

// 无任务关联的历史已登记产物：按产物 id 逐条去重（两条 = 2 条成片）。
insertArtifact({ id: 'a-kv-1', projectId: 'p-kv', kind: 'packaged_video', sourceJobId: 'import:binding-1', createdAt: '2026-11-26T03:00:00.000Z' });
insertArtifact({ id: 'a-kv-2', projectId: 'p-kv', kind: 'final_video', sourceJobId: 'import:binding-2', createdAt: '2026-11-27T03:00:00.000Z' });

// 软删除只写 team_resource_scopes.deletedAt，不删费用：导出项目与未导出项目各一例。
db.prepare("UPDATE team_resource_scopes SET deletedAt = ?, deletedBy = ? WHERE resourceType = 'project' AND resourceId IN ('p-kv', 'p-derived')")
  .run('2026-11-28T03:00:00.000Z', admin.userId);

// ── 1 月夹具：无归属项目（无 scope 行）按剪辑师分桶，不得合并成一行 ──────────────
insertProject({ id: 'p-own-wang', ownerUserId: null, productionType: 'AI种草', namingDate: '20270105', editorName: '王五' });
insertProject({ id: 'p-own-zhao', ownerUserId: null, productionType: 'AI种草', namingDate: '20270106', editorName: '赵六' });
insertProject({ id: 'p-own-blank', ownerUserId: null, productionType: 'AI种草', namingDate: '20270107', editorName: '' });

// ── 1 月夹具：同一变体发布两次（重新发布不刷新产物 createdAt，只刷新任务 finishedAt） ──
insertProject({ id: 'p-republish', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20270110', editorName: '张三' });
insertFinalEditGroup('g-republish', 'p-republish');
insertFinalEditVariant('v-republish', 'g-republish', 1);
insertFinalEditJob({ id: 'j-republish-1', projectId: 'p-republish', groupId: 'g-republish', variantId: 'v-republish', finishedAt: '2027-01-11T03:00:00.000Z' });
insertFinalEditJob({ id: 'j-republish-2', projectId: 'p-republish', groupId: 'g-republish', variantId: 'v-republish', finishedAt: '2027-01-15T09:00:00.000Z' });
// 两次发布的产物 createdAt 都停在首次登记时间（`registerPublishedArtifacts` 重发不刷新它）。
insertArtifact({ id: 'a-republish-1', projectId: 'p-republish', kind: 'final_video', sourceJobId: 'j-republish-1', createdAt: '2027-01-11T03:00:00.000Z' });
insertArtifact({ id: 'a-republish-2', projectId: 'p-republish', kind: 'final_video', sourceJobId: 'j-republish-2', createdAt: '2027-01-11T03:00:00.000Z' });

// ── 1 月夹具：同项目在两张成片表里都有行，只能按 workflowType 计一次 ────────────
// 一键成片项目：1 条一键成片导出 + 1 条常规产物；常规项目：2 条一键成片导出 + 1 条常规产物。
insertProject({ id: 'p-both-ocf', ownerUserId: 'alice', workflowType: 'one_click_film', productionType: 'AI种草', namingDate: '20270120', editorName: '张三' });
const bothOcfRun = insertOneClickRun('p-both-ocf');
insertOneClickEntry(bothOcfRun, 'p-both-ocf', 'entry-both-ocf', 1);
insertOneClickExport({ id: 'ocf-both-1', runId: bothOcfRun, projectId: 'p-both-ocf', entryId: 'entry-both-ocf', entryCode: 'F01', requestKey: 'both:v1', createdAt: '2027-01-20T03:00:00.000Z' });
insertFinalEditGroup('g-both-ocf', 'p-both-ocf');
insertFinalEditVariant('v-both-ocf', 'g-both-ocf', 1);
insertFinalEditJob({ id: 'j-both-ocf', projectId: 'p-both-ocf', groupId: 'g-both-ocf', variantId: 'v-both-ocf', finishedAt: '2027-01-21T03:00:00.000Z' });
insertArtifact({ id: 'a-both-ocf', projectId: 'p-both-ocf', kind: 'final_video', sourceJobId: 'j-both-ocf', createdAt: '2027-01-21T03:00:00.000Z' });

insertProject({ id: 'p-both-rg', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20270122', editorName: '张三' });
const bothRgRun = insertOneClickRun('p-both-rg');
insertOneClickEntry(bothRgRun, 'p-both-rg', 'entry-both-rg-1', 1);
insertOneClickEntry(bothRgRun, 'p-both-rg', 'entry-both-rg-2', 2);
insertOneClickExport({ id: 'ocf-both-2', runId: bothRgRun, projectId: 'p-both-rg', entryId: 'entry-both-rg-1', entryCode: 'F01', requestKey: 'rg1:v1', createdAt: '2027-01-22T03:00:00.000Z' });
insertOneClickExport({ id: 'ocf-both-3', runId: bothRgRun, projectId: 'p-both-rg', entryId: 'entry-both-rg-2', entryCode: 'F02', requestKey: 'rg2:v1', createdAt: '2027-01-22T04:00:00.000Z' });
insertFinalEditGroup('g-both-rg', 'p-both-rg');
insertFinalEditVariant('v-both-rg', 'g-both-rg', 1);
insertFinalEditJob({ id: 'j-both-rg', projectId: 'p-both-rg', groupId: 'g-both-rg', variantId: 'v-both-rg', finishedAt: '2027-01-23T03:00:00.000Z' });
insertArtifact({ id: 'a-both-rg', projectId: 'p-both-rg', kind: 'final_video', sourceJobId: 'j-both-rg', createdAt: '2027-01-23T03:00:00.000Z' });

// ── 1 月夹具：谓词收敛的反向证据 ──────────────────────────────────────────────
// (1) 属于项目的操作即使 `module='canvas'` 也必须计入（排除画布靠 `scopeType='canvas'`）；
// (2) 视频产物的 mimeType 不是 mp4 也仍然是成片（靠 `kind` 收敛，不靠 mimeType）。
insertProject({ id: 'p-canvasmod', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20270125', editorName: '张三' });
insertOperation({ id: 'op-canvasmod', actorUserId: 'alice', taskId: 'task-canvasmod', createdAt: '2027-01-25T03:00:00.000Z', scopeId: 'p-canvasmod', module: 'canvas' });
insertAttempt({ id: 'attempt-canvasmod', operationId: 'op-canvasmod', actorUserId: 'alice', createdAt: '2027-01-25T03:00:00.000Z', costState: 'settled', reservedMinor: 1000, actualMinor: 1000 });
insertProject({ id: 'p-webm', ownerUserId: 'alice', productionType: 'AI种草', namingDate: '20270126', editorName: '张三' });
insertArtifact({ id: 'a-webm', projectId: 'p-webm', kind: 'final_video', sourceJobId: 'import:webm-1', createdAt: '2027-01-26T03:00:00.000Z', mimeType: 'video/webm' });

// ── 2a. 账期回显与项目归属（按项目创建日期，北京时间） ─────────────────────────
const novAdmin = queryTeamFilmCost(db, adminView, RANGE_NOV);
assert.deepEqual(novAdmin.range, {
  from: RANGE_NOV.from, to: RANGE_NOV.to, fromDay: '2026-11-01', toDay: '2026-11-30',
});
assert.deepEqual(
  novAdmin.projects.map((project) => project.projectId),
  ['p-variety', 'p-kv', 'p-other', 'p-seed', 'p-ocf', 'p-derived'],
  '11 月项目按归属日倒序；跨月项目与其它月份项目不出现',
);
assert.deepEqual(
  novAdmin.projects.map((project) => [project.projectId, project.projectDate, project.category, project.categoryLabel]),
  [
    ['p-variety', '2026-11-30', 'regular_new_variety', '常规 · 新品种草'],
    ['p-kv', '2026-11-25', 'regular_ai_key_visual', '常规 · AI主图'],
    ['p-other', '2026-11-20', 'regular_other', '常规 · 其他'],
    ['p-seed', '2026-11-10', 'regular_ai_seeding', '常规 · AI种草'],
    ['p-ocf', '2026-11-05', 'one_click_film', '一键成片'],
    // namingDate 为空 → 回退 createdAt + 8h（上海 11-01 01:00）。
    ['p-derived', '2026-11-01', 'regular_ai_seeding', '常规 · AI种草'],
  ],
);
assert.deepEqual(
  novAdmin.projects.map((project) => [project.projectId, project.ownerUserId, project.ownerEmployeeId, project.ownerDisplayName, project.deleted]),
  [
    ['p-variety', 'bob', '0002', '李四', false],
    ['p-kv', 'bob', '0002', '李四', true],
    ['p-other', 'alice', '0001', '张三', false],
    ['p-seed', 'alice', '0001', '张三', false],
    ['p-ocf', 'alice', '0001', '张三', false],
    ['p-derived', 'alice', '0001', '张三', true],
  ],
  '软删除项目保留在统计中并标记',
);
assert.deepEqual(
  novAdmin.projects.map((project) => [project.projectId, project.workflowType, project.productionType, project.storeCode, project.productCode]),
  [
    ['p-variety', 'complex_product', '新品种草', 'B店', 'PC672-A'],
    ['p-kv', 'complex_product', 'AI主图', 'B店', 'PC672-A'],
    ['p-other', 'complex_product', '', 'B店', 'PC672-A'],
    ['p-seed', 'complex_product', 'AI种草', 'B店', 'PC672-A'],
    ['p-ocf', 'one_click_film', 'AI种草', 'B店', 'PC672-A'],
    ['p-derived', 'complex_product', 'AI种草', 'B店', 'PC672-A'],
  ],
);

// 半开区间边界：10-31 上海 = 10 月账期，11-01 上海落在 11 月账期。
const octAdmin = queryTeamFilmCost(db, adminView, RANGE_OCT);
assert.equal(octAdmin.range.fromDay, '2026-10-01');
assert.equal(octAdmin.range.toDay, '2026-10-31');
assert.deepEqual(octAdmin.projects.map((project) => project.projectId), ['p-cross']);

// 跨月项目在 12 月账期完全不出现（它的归属日仍是 11-30）。
const decAdmin = queryTeamFilmCost(db, adminView, RANGE_DEC);
assert.deepEqual(decAdmin.projects.map((project) => project.projectId), ['p-dec']);

// ── 2b. 权限作用域（服务端强制） ──────────────────────────────────────────────
const novAlice = queryTeamFilmCost(db, aliceView, RANGE_NOV);
assert.deepEqual(
  novAlice.projects.map((project) => project.projectId),
  ['p-other', 'p-seed', 'p-ocf', 'p-derived'],
  '员工只看到本人负责的项目',
);
assert.equal(novAlice.projects.every((project) => project.ownerUserId === 'alice'), true);
assert.deepEqual(novAlice.members.map((member) => member.userId), ['alice']);

assert.throws(
  () => queryTeamFilmCost(db, aliceView, { ...RANGE_NOV, actorUserId: 'bob' }),
  (error: unknown) => (error as { status?: number }).status === 403
    && (error as { code?: string }).code === 'usage_query_forbidden',
  '员工请求他人数据必须在服务端被拒绝',
);

// 管理员「仅看自己」：没有任何本人负责的项目时项目集为空，但形状完整，
// 成员行仍按「范围内每位成员」补一行零值（否则成员成本 CSV 会缺人）。
const novAdminSelf = queryTeamFilmCost(db, adminView, { ...RANGE_NOV, actorUserId: admin.userId });
assert.deepEqual(novAdminSelf.projects, []);
assert.deepEqual(
  novAdminSelf.members.map((member) => [member.userId, member.employeeId, member.displayName,
    member.exportedProjectCount, member.exportedFilmCount, member.chargedMinor, member.averageFilmCostMinor]),
  [[admin.userId, '0000', '管理员', 0, 0, 0, null]],
);
assert.equal(novAdminSelf.categories.length, 4);
assert.equal(novAdminSelf.totals.averageFilmCostMinor, null);
assert.equal(novAdminSelf.totals.projectCount, 0);

// 管理员成员下钻。
const novBob = queryTeamFilmCost(db, adminView, { ...RANGE_NOV, actorUserId: 'bob' });
assert.deepEqual(novBob.projects.map((project) => project.projectId), ['p-variety', 'p-kv']);
assert.deepEqual(
  queryTeamFilmCost(db, bobView, RANGE_NOV).projects.map((project) => project.projectId),
  ['p-variety', 'p-kv'],
);

console.log('team-film-cost: 归属与权限断言通过');

// ── 3. 项目全生命周期成本（不受尝试时间/模型/结果筛选截断） ─────────────────────
assert.deepEqual(
  novAdmin.projects.map((project) => [project.projectId, project.chargedMinor]),
  [
    // 11 月创建的项目完整包含 12 月返工那一笔。
    ['p-variety', 300],
    ['p-kv', 0],
    ['p-other', 7],
    ['p-seed', 52],
    ['p-ocf', 100],
    ['p-derived', 30],
  ],
  '项目成本是全生命周期已计成本，不按尝试发生时间截断',
);
assert.deepEqual(
  novAdmin.projects.find((project) => project.projectId === 'p-ocf')!
    .settledMinor,
  40,
  '已结算金额单独可见',
);
// 画布操作（777 分）不属于任何项目。
assert.equal(novAdmin.projects.reduce((sum, project) => sum + project.chargedMinor, 0), 489);
assert.equal(novAdmin.projects.some((project) => project.projectId === 'canvas-1'), false);
// 模型/结果/模块筛选不参与本聚合（规格 §2）。
for (const filter of [{ model: 'Image 2' }, { outcome: 'failed' as const }, { module: 'llm' }]) {
  assert.deepEqual(
    queryTeamFilmCost(db, adminView, { ...RANGE_NOV, ...filter }).projects.map((project) => project.projectId),
    novAdmin.projects.map((project) => project.projectId),
    `明细筛选 ${JSON.stringify(filter)} 不得裁切成片汇总`,
  );
}
// 10 月项目的三类金额口径都要接到。
assert.deepEqual(
  [octAdmin.projects[0].chargedMinor, octAdmin.projects[0].settledMinor,
    octAdmin.projects[0].estimatedMinor, octAdmin.projects[0].uncertainCount,
    octAdmin.projects[0].unpricedCount],
  [1049, 999, 0, 1, 1],
  '已结算/待核账/未定价三种口径都从共享金额表达式来',
);

console.log('team-film-cost: 成本断言通过');

// ── 4. 去重成片条数 ───────────────────────────────────────────────────────────
assert.deepEqual(
  novAdmin.projects.map((project) => [project.projectId, project.exportedFilmCount]),
  [
    ['p-variety', 0],
    ['p-kv', 2],
    ['p-other', 0],
    ['p-seed', 1],
    ['p-ocf', 2],
    ['p-derived', 0],
  ],
);
assert.equal(novAdmin.projects.find((project) => project.projectId === 'p-ocf')!.lastExportedAt, '2026-11-09T03:00:00.000Z');
assert.equal(novAdmin.projects.find((project) => project.projectId === 'p-kv')!.lastExportedAt, '2026-11-27T03:00:00.000Z');
assert.equal(novAdmin.projects.find((project) => project.projectId === 'p-variety')!.lastExportedAt, null);

console.log('team-film-cost: 去重断言通过');

// ── 5. 分类/成员汇总与未导出隔离 ───────────────────────────────────────────────
assert.deepEqual(novAdmin.totals, {
  projectCount: 6,
  exportedProjectCount: 3,
  unexportedProjectCount: 3,
  exportedFilmCount: 5,
  chargedMinor: 152,
  averageFilmCostMinor: 30,
  unexportedChargedMinor: 337,
  deletedProjectCount: 2,
  uncertainCount: 0,
  unpricedCount: 0,
});
assert.deepEqual(
  novAdmin.categories.map((category) => [category.category, category.label]),
  [
    ['one_click_film', '一键成片'],
    ['regular_ai_seeding', '常规 · AI种草'],
    ['regular_new_variety', '常规 · 新品种草'],
    ['regular_ai_key_visual', '常规 · AI主图'],
    ['regular_other', '常规 · 其他'],
  ],
  '范围内存在历史缺省类型项目时才追加第 5 张卡',
);
assert.deepEqual(
  novAdmin.categories.map((category) => [
    category.category, category.exportedProjectCount, category.exportedFilmCount,
    category.chargedMinor, category.averageFilmCostMinor,
    category.unexportedProjectCount, category.unexportedChargedMinor,
  ]),
  [
    ['one_click_film', 1, 2, 100, 50, 0, 0],
    ['regular_ai_seeding', 1, 1, 52, 52, 1, 30],
    ['regular_new_variety', 0, 0, 0, null, 1, 300],
    ['regular_ai_key_visual', 1, 2, 0, 0, 0, 0],
    ['regular_other', 0, 0, 0, null, 1, 7],
  ],
  '未导出项目只进「未导出在途成本」，不参与单条均价；0 条时均价为 null',
);
// bob 的范围里没有兜底类型项目 → 固定 4 张卡。
assert.deepEqual(
  queryTeamFilmCost(db, bobView, RANGE_NOV).categories.map((category) => category.category),
  ['one_click_film', 'regular_ai_seeding', 'regular_new_variety', 'regular_ai_key_visual'],
);

const novMembers = new Map(novAdmin.members.map((member) => [member.userId, member]));
// 管理员（0000）本账期没有项目，仍必须占一行零值；有无归属的剪辑师桶这次范围内没有。
assert.deepEqual([...novMembers.keys()], ['alice', 'bob', admin.userId]);
assert.deepEqual(
  [...novMembers.values()].map((member) => [
    member.userId, member.employeeId, member.displayName,
    member.exportedProjectCount, member.exportedFilmCount, member.chargedMinor,
    member.averageFilmCostMinor, member.unexportedProjectCount, member.unexportedChargedMinor,
  ]),
  [
    ['alice', '0001', '张三', 2, 3, 152, 51, 2, 37],
    ['bob', '0002', '李四', 1, 2, 0, 0, 1, 300],
    [admin.userId, '0000', '管理员', 0, 0, 0, null, 0, 0],
  ],
);
assert.deepEqual(novMembers.get('alice')!.byCategory, {
  one_click_film: { filmCount: 2, chargedMinor: 100, averageFilmCostMinor: 50 },
  regular_ai_seeding: { filmCount: 1, chargedMinor: 52, averageFilmCostMinor: 52 },
  regular_new_variety: { filmCount: 0, chargedMinor: 0, averageFilmCostMinor: null },
  regular_ai_key_visual: { filmCount: 0, chargedMinor: 0, averageFilmCostMinor: null },
  regular_other: { filmCount: 0, chargedMinor: 0, averageFilmCostMinor: null },
});
assert.equal(novAdmin.costNotice, TEAM_FILM_COST_NOTICE);

// 员工范围的汇总必须等于「该成员那一行」，不得泄漏他人成本。
assert.deepEqual(novAlice.totals, {
  projectCount: 4,
  exportedProjectCount: 2,
  unexportedProjectCount: 2,
  exportedFilmCount: 3,
  chargedMinor: 152,
  averageFilmCostMinor: 51,
  unexportedChargedMinor: 37,
  deletedProjectCount: 1,
  uncertainCount: 0,
  unpricedCount: 0,
});
assert.deepEqual(novAlice.members, [{
  userId: 'alice',
  employeeId: '0001',
  displayName: '张三',
  exportedProjectCount: 2,
  exportedFilmCount: 3,
  chargedMinor: 152,
  averageFilmCostMinor: 51,
  unexportedProjectCount: 2,
  unexportedChargedMinor: 37,
  byCategory: novMembers.get('alice')!.byCategory,
}]);

console.log('team-film-cost: 分类与成员汇总断言通过');

// ── 5b. 无归属项目：按剪辑师分桶，只有真正空白才归「未分配」 ────────────────────
// 规格 §2 归属回退链：归属用户显示名 → 项目剪辑师字段 → 未分配。
// 旧实现把所有无归属项目塞进同一个 `__unassigned__` 桶并借用第一个项目的剪辑师名，
// 五位不同剪辑师的无归属项目会变成一行以其中一人命名的假成员。
const janAdmin = queryTeamFilmCost(db, adminView, RANGE_JAN);
const ownerless = janAdmin.members.filter((member) => member.userId === null);
const ownerlessRows = new Map(ownerless.map((member) => [
  member.displayName,
  {
    employeeId: member.employeeId,
    projectCount: member.exportedProjectCount + member.unexportedProjectCount,
    exportedFilmCount: member.exportedFilmCount,
  },
]));
assert.deepEqual(
  [...ownerlessRows.keys()].sort(),
  ['王五', '赵六', '未分配'].sort(),
  '无归属项目必须按剪辑师分桶；三个不同剪辑师不得塌缩成一行',
);
for (const [label, row] of ownerlessRows) {
  assert.deepEqual(row, { employeeId: null, projectCount: 1, exportedFilmCount: 0 },
    `无归属桶「${label}」只能包含本人的项目，且不带工号`);
}
assert.equal(ownerless.some((member) => member.displayName === '王五' && member.exportedProjectCount + member.unexportedProjectCount > 1), false,
  '王五的桶不得吞并赵六/空剪辑师的项目');

console.log('team-film-cost: 无归属项目分桶断言通过');

// ── 5c. 成员行覆盖范围内每一位成员（零值补齐；员工只有本人一行） ────────────────
// 「成员用量」表列的是 `team_users` 全表；成片成本若只返回有项目的成员，
// 成员成本 CSV 会缺行，与表格对不上。
const janSeeded = janAdmin.members.filter((member) => member.userId !== null);
assert.deepEqual(
  janSeeded.map((member) => member.userId).sort(),
  [admin.userId, 'alice', 'bob'].sort(),
  '管理员范围必须为每位团队成员产出一行，即使该成员在本账期没有项目',
);
const janBobRow = janAdmin.members.find((member) => member.userId === 'bob')!;
assert.deepEqual(
  [janBobRow.employeeId, janBobRow.displayName, janBobRow.exportedProjectCount,
    janBobRow.exportedFilmCount, janBobRow.chargedMinor, janBobRow.averageFilmCostMinor,
    janBobRow.unexportedProjectCount, janBobRow.unexportedChargedMinor],
  ['0002', '李四', 0, 0, 0, null, 0, 0],
  '本账期没有项目的成员必须补一行零值，而不是从表与 CSV 里消失',
);
assert.equal(janBobRow.byCategory.one_click_film.filmCount, 0);
assert.equal(janBobRow.byCategory.one_click_film.averageFilmCostMinor, null);
// 零值行必须排在有无归属的剪辑师桶之前。
const firstOwnerlessIndex = janAdmin.members.findIndex((member) => member.userId === null);
assert.equal(firstOwnerlessIndex >= janSeeded.length, true, '零值成员行必须排在前，剪辑师桶排在后面');
// 员工范围只返回本人一行（哪怕本人在本账期没有任何项目）。
const janBob = queryTeamFilmCost(db, bobView, RANGE_JAN);
assert.deepEqual(
  janBob.members.map((member) => [member.userId, member.employeeId, member.displayName,
    member.exportedProjectCount, member.unexportedProjectCount, member.chargedMinor]),
  [['bob', '0002', '李四', 0, 0, 0]],
  '员工只能拿到本人一行，且同样零值补齐',
);
// 管理员下钻到某位成员：只补该成员一行。
const janAdminBob = queryTeamFilmCost(db, adminView, { ...RANGE_JAN, actorUserId: 'bob' });
assert.deepEqual(janAdminBob.members.map((member) => member.userId), ['bob']);

console.log('team-film-cost: 成员零值补齐断言通过');

// ── 5d. 最近导出时间 = 最近一次成功发布 ────────────────────────────────────────
// `registerPublishedArtifacts` 重发时只 upsert path，不刷新 `createdAt`；
// 真正的时间前进在 `final_edit_jobs.finishedAt`。只用产物 createdAt 会永远停在首次发布。
const republish = janAdmin.projects.find((project) => project.projectId === 'p-republish')!;
assert.equal(republish.exportedFilmCount, 1, '同一变体发布两次仍然只算 1 条');
assert.equal(republish.lastExportedAt, '2027-01-15T09:00:00.000Z', '最近导出时间必须取最近一次成功发布');

console.log('team-film-cost: 最近导出时间断言通过');

// ── 5e. 一键成片与常规产物不得双计：按项目 workflowType 只认一边 ────────────────
const janProjects = new Map(janAdmin.projects.map((project) => [project.projectId, project]));
assert.deepEqual(
  [janProjects.get('p-both-ocf')!.exportedFilmCount, janProjects.get('p-both-ocf')!.lastExportedAt],
  [1, '2027-01-20T03:00:00.000Z'],
  '一键成片项目只数一键成片导出，忽略常规产物行',
);
assert.deepEqual(
  [janProjects.get('p-both-rg')!.exportedFilmCount, janProjects.get('p-both-rg')!.lastExportedAt],
  [1, '2027-01-23T03:00:00.000Z'],
  '常规项目只数常规产物，忽略一键成片导出行',
);

console.log('team-film-cost: 双表去重断言通过');

// ── 5f. 只保留必要的排除谓词（画布靠 scopeType，成片靠 kind） ────────────────
// 反向证据：项目内 `module='canvas'` 的操作属于该项目，必须计入；
// 非 mp4 的视频产物仍然是成片。旧实现多出的两个谓词会把这两笔静默丢掉。
const canvasMod = janAdmin.projects.find((project) => project.projectId === 'p-canvasmod')!;
assert.equal(canvasMod.chargedMinor, 1000, '项目内 module=canvas 的操作必须计入项目成本（画布排除靠 scopeType）');
const webm = janAdmin.projects.find((project) => project.projectId === 'p-webm')!;
assert.equal(webm.exportedFilmCount, 1, 'kind 已是视频产物的唯一收敛条件，不得再按 mimeType 二次过滤');
// 画布仍然被排除（`scopeType='canvas'`）：11 月 777 分的画布操作不计入任何项目。
assert.equal(novAdmin.projects.reduce((sum, project) => sum + project.chargedMinor, 0), 489,
  '画布操作仍必须因 scopeType=canvas 被排除');

console.log('team-film-cost: 谓词收敛断言通过');

// ── 6. 挂到现有摘要响应：同一次请求、同一个延迟读事务 ──────────────────────────
const summaryNov = queryTeamUsageSummary(db, adminView, RANGE_NOV, new Date('2026-11-11T04:00:00.000Z'));
assert.deepEqual(summaryNov.filmCost, novAdmin, '摘要里的成片汇总与服务层直连一致');
for (const key of ['totals', 'counts', 'models', 'trend', 'members', 'teamQuota', 'modelOptions',
  'taskCount', 'attemptCount', 'localAgentIncluded', 'costNotice']) {
  assert.equal(key in summaryNov, true, `既有摘要字段 ${key} 必须保留`);
}

function request(url: string, cookie: string): Request {
  const headers = new Headers();
  headers.set('Cookie', cookie);
  headers.set('Origin', 'https://studio.example.test');
  headers.set('x-csrf-token', 'csrf-test');
  headers.set('x-creative-studio-client-version', '0.7.1');
  headers.set('x-creative-studio-client-api', '1');
  return new Request(url, { headers });
}
const monthParams = `from=${encodeURIComponent(RANGE_NOV.from)}&to=${encodeURIComponent(RANGE_NOV.to)}`;
const summaryResponse = await usageRoute.GET(request(
  `https://studio.example.test/api/team/usage?section=summary&scope=team&${monthParams}`, adminCookie,
));
assert.equal(summaryResponse.status, 200);
const summaryBody = await summaryResponse.json() as Record<string, unknown>;
const filmCostBody = summaryBody.filmCost as {
  range: { fromDay: string; toDay: string };
  totals: { projectCount: number; exportedFilmCount: number; averageFilmCostMinor: number | null };
  categories: unknown[];
  projects: unknown[];
};
assert.deepEqual(filmCostBody.range, { ...novAdmin.range });
assert.equal(filmCostBody.totals.projectCount, 6);
assert.equal(filmCostBody.totals.exportedFilmCount, 5);
assert.equal(filmCostBody.categories.length, 5);
assert.equal(filmCostBody.projects.length, 6);

// 明细分页响应不得携带成片汇总（保持「摘要 + 当前页签明细」两次请求的边界）。
const tasksResponse = await usageRoute.GET(request(
  `https://studio.example.test/api/team/usage?section=tasks&scope=team&${monthParams}`, adminCookie,
));
assert.equal(tasksResponse.status, 200);
const tasksBody = await tasksResponse.json() as Record<string, unknown>;
assert.equal('filmCost' in tasksBody, false, '明细分区不得携带成片汇总');

console.log('team-film-cost: 摘要与路由接线断言通过');

// ── 7. 老库/最小库降级：缺可选模块表时返回零值，不抛错 ─────────────────────────
const BetterSqlite3 = (await import('better-sqlite3')).default;
const minimalDb = new BetterSqlite3(path.join(root, 'minimal-workbench.db'));
minimalDb.exec(`CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  createdAt TEXT NOT NULL DEFAULT (datetime('now'))
)`);
minimalDb.prepare("INSERT INTO projects (id, name, createdAt) VALUES (?, ?, ?)")
  .run('m-minimal', '最小库项目', '2026-11-05T02:00:00.000Z');
const minimalSummary = queryTeamFilmCost(minimalDb, adminView, RANGE_NOV);
assert.equal(minimalSummary.totals.projectCount, 1);
assert.equal(minimalSummary.totals.chargedMinor, 0);
assert.equal(minimalSummary.totals.exportedFilmCount, 0);
assert.equal(minimalSummary.totals.averageFilmCostMinor, null);
// 最小库没有 productionType 列 → 项目全部落兜底分类，因此出现第 5 张卡。
assert.deepEqual(minimalSummary.categories.map((category) => category.category), [
  'one_click_film', 'regular_ai_seeding', 'regular_new_variety', 'regular_ai_key_visual', 'regular_other',
]);
assert.deepEqual(minimalSummary.members.map((member) => [member.userId, member.displayName]), [[null, '未分配']]);
assert.deepEqual(minimalSummary.projects.map((project) => [
  project.projectId, project.workflowType, project.productionType, project.projectDate,
  project.category, project.exportedFilmCount, project.chargedMinor, project.averageFilmCostMinor, project.deleted,
]), [['m-minimal', 'complex_product', '', '2026-11-05', 'regular_other', 0, 0, null, false]]);
// 员工在缺 team_resource_scopes 时必须 fail closed（看不到任何项目）。
assert.deepEqual(queryTeamFilmCost(minimalDb, aliceView, RANGE_NOV).projects, []);
// 没有 projects 表也不许抛错。
// v7 有执行账本和分镜组，但尚无统一制作任务表。
const { EXECUTION_MIGRATIONS } = await import('../lib/media-core/execution/schema.ts');
for (const migration of EXECUTION_MIGRATIONS.filter(item => item.version <= 7)) minimalDb.exec(migration.sql);
minimalDb.exec(`CREATE TABLE team_users (id TEXT, employeeId TEXT, displayName TEXT, deletedAt TEXT);
  CREATE TABLE shot_sets (id TEXT PRIMARY KEY, projectId TEXT);
  CREATE TABLE project_artifacts (id TEXT, projectId TEXT, sourceJobId TEXT, kind TEXT, createdAt TEXT);
  CREATE TABLE final_edit_jobs (id TEXT, variantId TEXT, status TEXT, finishedAt TEXT);
  CREATE TABLE final_edit_film_bindings (id TEXT PRIMARY KEY, projectId TEXT, variantId TEXT);
  INSERT INTO final_edit_film_bindings VALUES ('binding','m-minimal','variant');
  INSERT INTO final_edit_jobs VALUES ('render','variant','succeeded','2026-11-05T01:00:00Z');
  INSERT INTO project_artifacts VALUES
    ('imported','m-minimal','import:binding','final_video','2026-11-05T00:00:00Z'),
    ('delivered','m-minimal','render','final_video','2026-11-06T02:00:00Z')`);
const { exportTeamCostCsv } = await import('../lib/team-service/usage.ts');
const partialDay = { from: '2026-11-04T16:00:00Z', to: '2026-11-05T04:00:00Z' };
const legacy = queryTeamFilmCost(minimalDb, adminView, partialDay);
assert.equal(legacy.range.toDay, '2026-11-05');
assert.equal(legacy.projects[0].exportedFilmCount, 1);
assert.equal(legacy.projects[0].lastExportedAt, '2026-11-06T02:00:00Z');
assert.ok(exportTeamCostCsv(minimalDb, adminView, partialDay, 'project').includes(legacy.projects[0].projectName));

// 真实分析调用记在分镜组名下，不能把分镜组 ID 当项目 ID。
insertProject({ id: 'p-analysis', ownerUserId: 'alice', namingDate: '20270210' });
db.prepare("INSERT INTO shot_sets (id,projectId,name) VALUES ('set-analysis','p-analysis','素材分析')").run();
insertOperation({ id: 'op-vision', actorUserId: 'alice', taskId: 'video-a', scopeType: 'shot_set',
  scopeId: 'set-analysis', createdAt: NOW, module: 'vision' });
insertAttempt({ id: 'attempt-vision', operationId: 'op-vision', actorUserId: 'alice', createdAt: NOW,
  costState: 'settled', reservedMinor: 210, actualMinor: 210 });
assert.equal(queryTeamFilmCost(db, aliceView, {
  from: '2027-02-09T16:00:00Z', to: '2027-02-10T16:00:00Z',
}).projects[0].chargedMinor, 210);
minimalDb.exec('DROP TABLE projects');
assert.deepEqual(queryTeamFilmCost(minimalDb, adminView, RANGE_NOV).totals, {
  projectCount: 0, exportedProjectCount: 0, unexportedProjectCount: 0, exportedFilmCount: 0,
  chargedMinor: 0, averageFilmCostMinor: null, unexportedChargedMinor: 0,
  deletedProjectCount: 0, uncertainCount: 0, unpricedCount: 0,
});
minimalDb.close();

// 主库也做一次：去掉成片产物表与一键成片导出表后，条数归零、均价 null、成本仍在。
db.exec('DROP TABLE project_artifacts');
db.exec('DROP TABLE one_click_film_exports');
const degraded = queryTeamFilmCost(db, adminView, RANGE_NOV);
assert.deepEqual(
  degraded.projects.map((project) => [project.projectId, project.exportedFilmCount, project.lastExportedAt]),
  [
    ['p-variety', 0, null],
    ['p-kv', 0, null],
    ['p-other', 0, null],
    ['p-seed', 0, null],
    ['p-ocf', 0, null],
    ['p-derived', 0, null],
  ],
);
assert.equal(degraded.totals.exportedFilmCount, 0);
assert.equal(degraded.totals.averageFilmCostMinor, null);
assert.equal(degraded.totals.unexportedChargedMinor, 489);
assert.equal(degraded.categories.length, 5);
assert.equal(degraded.categories.every((category) => category.averageFilmCostMinor === null), true);

console.log('team-film-cost: 可选表降级断言通过');

closeDb();
console.log('team-film-cost: 全部通过');
