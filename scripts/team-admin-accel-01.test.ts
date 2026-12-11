// 01 号票：执行域 v14 索引底座、单请求会话去重、侧栏角标轻量化与暖切公共入口的回归。
//
// 覆盖：
// - v14 只在末尾追加 9 个索引，全新库与旧库都能升到 v14 并校验索引存在；
// - 重复启动幂等，不重放迁移；
// - 会话解析在同一次请求作用域内只查一次会话表，不同作用域之间绝不串用；
// - 角标计数与任务列表全范围记录总数一致（管理员全员 / 管理员按成员 / 员工本人）；
// - 暖切缓存的管理员投影写后精确失效、身份变更整仓清空、迟到响应拒写。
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
  registerHooks: (hooks: {
    resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule;
  }) => void;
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-admin-accel-01-'));
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-admin-accel-01',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-admin-accel-01',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-admin-accel-01', trustedOrigin: 'https://studio.example.test',
});
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { EXECUTION_MIGRATIONS, EXECUTION_READ_PATH_INDEXES, EXECUTION_ACTIVE_READ_INDEXES,
  EXECUTION_MEMBER_READ_INDEXES } = await import('../lib/media-core/execution/schema.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { runWithTeamSessionRequest, resolveTeamSession } = await import('../lib/team-service/auth/session-request.ts');
const { countTeamTasks, countTeamTaskRecords, listTeamTasks } = await import('../lib/team-service/tasks.ts');
const { readWorkspaceBadgeCounts, readWorkspaceBadgeCount } = await import('../lib/team-service/workspace-counts.ts');
const {
  adminInvalidationTargets, ADMIN_VIEW_PROJECTION_KEYS, TeamViewCache,
} = await import('../lib/team-view-cache.ts');

const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);

// ── 1. v14 迁移只追加，索引全部存在 ─────────────────────────────────────────
const versions = EXECUTION_MIGRATIONS.map((migration) => migration.version);
assert.deepEqual(versions, [...versions].sort((left, right) => left - right), 'migration versions must be ascending');
assert.ok(versions.at(-1)! >= 14, 'admin read-path migrations must include v14');
assert.equal(versions.filter((version) => version === 14).length, 1, 'v14 must exist exactly once');
const v14 = EXECUTION_MIGRATIONS.find((migration) => migration.version === 14)!;
assert.equal(v14.sql.includes('ALTER TABLE'), false, 'v14 must not alter existing tables');
assert.equal(EXECUTION_READ_PATH_INDEXES.length, 11, 'v14 must deliver exactly 11 indexes');
for (const indexName of EXECUTION_READ_PATH_INDEXES) {
  assert.ok(v14.sql.includes(indexName), 'v14 must create ' + indexName);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName),
    'missing index ' + indexName);
}
for (const indexName of ['idx_execution_reservations_active_concurrency',
  'idx_execution_reservations_concurrency_operation', 'idx_execution_reservations_concurrency_attempt',
  'idx_execution_reservations_unknown_cost', ...EXECUTION_ACTIVE_READ_INDEXES]) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").pluck().get(indexName);
  assert.match(String(sql), /WHERE/i, indexName + ' must be a partial index');
}
// 幂等：二次启动不重放迁移。
const migrationCount = db.prepare('SELECT COUNT(*) FROM execution_schema_migrations').pluck().get();
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal(db.prepare('SELECT COUNT(*) FROM execution_schema_migrations').pluck().get(), migrationCount,
  'restart must not replay migrations');

// 模拟 v13 旧库，验证所有后续读路径索引都由升级闸门重建。
const upgradeIndexes = [...EXECUTION_READ_PATH_INDEXES, ...EXECUTION_ACTIVE_READ_INDEXES, ...EXECUTION_MEMBER_READ_INDEXES];
db.exec('DROP TABLE IF EXISTS execution_operation_payloads');
if ((db.prepare('PRAGMA table_info(execution_operations)').all() as Array<{ name: string }>)
  .some(column => column.name === 'inputSnapshotSha256')) {
  db.exec('ALTER TABLE execution_operations DROP COLUMN inputSnapshotSha256');
}
db.prepare('DELETE FROM execution_schema_migrations WHERE version >= 14').run();
for (const indexName of upgradeIndexes) db.prepare(`DROP INDEX IF EXISTS ${indexName}`).run();
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
for (const indexName of upgradeIndexes) {
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName),
    'upgrade path missing ' + indexName);
}

// ── 2. 单请求会话去重 ───────────────────────────────────────────────────────
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: 'bench-admin', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const login = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(login.principal, initialized.credential, '{{SECRET_2mv74fwd}}');
const adminSession = await service.login({ employeeId: '0000', password: '{{SECRET_2mv74fwd}}' });
const admin = adminSession.principal;
const employeeCreated = await service.createUser(admin, { employeeId: '0001', displayName: 'emp-one', role: 'employee' });
const employeeLogin = await service.login({ employeeId: '0001', password: employeeCreated.credential });
await service.changeOwnPassword(employeeLogin.principal, employeeCreated.credential, '{{SECRET_aerxwf3v}}');
const employeeSession = await service.login({ employeeId: '0001', password: '{{SECRET_aerxwf3v}}' });
const employee = employeeSession.principal;

const originalResolve = service.resolveSession;
let resolveCalls = 0;
service.resolveSession = (token) => { resolveCalls += 1; return originalResolve(token); };

await runWithTeamSessionRequest(async () => {
  const first = resolveTeamSession(adminSession.token);
  const second = resolveTeamSession(adminSession.token);
  const third = resolveTeamSession(adminSession.token);
  assert.equal(first?.userId, admin.userId);
  assert.equal(second, first, 'same request must reuse the same principal');
  assert.equal(third, first);
  assert.equal(resolveCalls, 1, 'same request must query the session store only once');
});
resolveCalls = 0;
const otherScope = await runWithTeamSessionRequest(async () => resolveTeamSession(employeeSession.token));
assert.equal(otherScope?.userId, employee.userId);
assert.equal(resolveCalls, 1, 'different requests must resolve independently');
assert.equal(resolveTeamSession(undefined), null, 'no token must not hit the store');
assert.equal(resolveTeamSession('invalid-token-sentinel'), null);

// ── 3. 角标轻量计数与列表口径一致 ───────────────────────────────────────────
db.prepare(`INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
  VALUES ('bench-provider', 'bench', 'https://bench.invalid', '', 'bench-key', 'bench-model', 'openai-compatible', 1, 8)`).run();
db.prepare(`INSERT INTO projects (id, name, createdAt, providerId, model, prompt, workflowType, productionType, storeCode, productCode, productSubmodel, editorName)
  VALUES ('bench-project', 'bench', '2026-12-01T00:00:00.000Z', 'bench-provider', 'bench-model', '', 'complex_product', 'ai-seed', 'B', 'SPD', 'X1', 'editor')`).run();
db.prepare(`INSERT INTO execution_media_tasks (id, taskKey, actorId, scopeType, scopeId, module, taskId, unifiedModel,
  ruleVersion, inputHash, inputSnapshotJson, outputContractJson, sourceType, sourceMetaJson, status, createdAt, updatedAt)
  VALUES ('bench-media', 'bench-media-key', ?, 'project', 'bench-project', 'image', 'task-shared', 'image2',
  'v1', 'hash', '{}', '{}', 'manual', '{}', 'succeeded', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')`)
  .run(admin.userId);
const insertOperation = db.prepare(`INSERT INTO execution_operations (id, operationKey, actorId, scopeType, scopeId, module, taskId, step,
  inputRevision, businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey, providerSnapshotJson,
  requiredPoolsJson, quoteJson, status, readySeq, createdAt, updatedAt, mediaTaskId)
  VALUES (?, ?, ?, 'project', 'bench-project', 'image', ?, 'submit', 'r1', ?, 1, 'hash', '{}', 'image.submit', '{}', '[]', '{}', ?, ?, ?, ?, ?)`);
const createdAt = '2026-12-02T00:00:00.000Z';
db.transaction(() => {
  for (let index = 0; index < 120; index++) {
    const actor = index % 3 === 0 ? admin.userId : employee.userId;
    // 前 30 条共享同一个统一制作任务，用来区分「制作任务数」与「执行记录数」。
    const mediaTaskId = index < 30 ? 'bench-media' : null;
    insertOperation.run(`op-${index}`, `key-${index}`, actor, `task-${index % 40}`,
      `attempt-${index}`, 'succeeded', index + 1, createdAt, createdAt, mediaTaskId);
  }
})();

const adminView = { userId: admin.userId, role: 'admin' as const };
const employeeView = { userId: employee.userId, role: 'employee' as const };
const adminTotals = countTeamTasks(db, adminView);
const adminRecords = countTeamTaskRecords(db, adminView);
assert.equal(adminRecords, adminTotals.records, 'badge record count must equal full-range record count');
assert.ok(adminTotals.records > adminTotals.tasks, 'fixture must distinguish groups from records');
assert.equal(listTeamTasks(db, adminView, {}, { pageSize: 25 }).totalRecords, adminTotals.records);
assert.equal(readWorkspaceBadgeCounts(db, adminView).tasks, adminRecords);
assert.equal(readWorkspaceBadgeCount(db, adminView, 'tasks'), adminRecords);
const byMember = countTeamTaskRecords(db, adminView, { actorUserId: employee.userId });
assert.equal(byMember, countTeamTasks(db, adminView, { actorUserId: employee.userId }).records,
  'admin member filter badge must match the list scope');
assert.equal(readWorkspaceBadgeCounts(db, adminView, { actorUserId: employee.userId }).tasks, byMember);
const employeeTotals = countTeamTasks(db, employeeView);
assert.equal(countTeamTaskRecords(db, employeeView), employeeTotals.records, 'employee badge must match own list');
assert.equal(listTeamTasks(db, employeeView, {}, { pageSize: 25 }).totalRecords, employeeTotals.records);
assert.throws(() => countTeamTaskRecords(db, employeeView, { actorUserId: admin.userId }),
  (error) => (error as { status?: number }).status === 403, 'employee asking for another actor must 403');
assert.equal(readWorkspaceBadgeCounts(db, employeeView, { actorUserId: admin.userId }).tasks, null,
  'forbidden badge reads must render nothing');

// ── 4. 暖切公共入口：管理员投影写后精确失效 + 迟到响应拒写 ──────────────────
const cache = new TeamViewCache('admin/session-1');
cache.seed(ADMIN_VIEW_PROJECTION_KEYS.pools, { pools: 1 });
cache.seed(ADMIN_VIEW_PROJECTION_KEYS.members, { members: 1 });
cache.seed(ADMIN_VIEW_PROJECTION_KEYS.resources, { candidates: 1 });
cache.navigate();
const memberRead = cache.beginRead(ADMIN_VIEW_PROJECTION_KEYS.members);
const adminTargets = adminInvalidationTargets('/api/team/users/abc', 'POST');
assert.ok(adminTargets.includes(ADMIN_VIEW_PROJECTION_KEYS.members), 'account writes must drop the members view');
assert.ok(adminTargets.includes(ADMIN_VIEW_PROJECTION_KEYS.usageSummary), 'member writes must also drop usage');
cache.invalidateAdminViews(adminTargets);
assert.equal(cache.peek(ADMIN_VIEW_PROJECTION_KEYS.members), undefined, 'affected warm view must be dropped');
assert.ok(cache.peek(ADMIN_VIEW_PROJECTION_KEYS.pools), 'unaffected warm view must stay warm');
assert.equal(cache.write(memberRead, { members: 99 }), false, 'stale in-flight reads must not write back');
assert.equal(adminInvalidationTargets('/api/team/members', 'GET').length, 0, 'GET must not invalidate');
assert.ok(adminInvalidationTargets('/api/providers/abc', 'PUT').includes(ADMIN_VIEW_PROJECTION_KEYS.modelOptions),
  'provider writes must drop member model options');
assert.ok(adminInvalidationTargets('/api/team/pools', 'POST').includes(ADMIN_VIEW_PROJECTION_KEYS.channelHealth),
  'pool writes must also drop channel health');
assert.ok(adminInvalidationTargets('/api/team/public-resources', 'POST').includes(ADMIN_VIEW_PROJECTION_KEYS.resources),
  'resource publication must drop the resources view');
assert.equal(adminInvalidationTargets('/api/final-edit/title-presets/abc', 'DELETE')
  .includes(ADMIN_VIEW_PROJECTION_KEYS.resources), true, 'title preset deletes must drop the resources view');
cache.bind(null);
assert.equal(cache.isBound(), false);
assert.equal(cache.peek(ADMIN_VIEW_PROJECTION_KEYS.pools), undefined, 'identity changes must clear the whole cache');

closeDb();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
console.log('admin accel 01: indexes / session dedupe / badge counts / warm cache passed');
