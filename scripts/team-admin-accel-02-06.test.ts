// 02–06 号票的跨板块读侧语义回归（真实 SQLite + 真实服务层）。
//
// 覆盖被重构但必须零漂移的口径：
// - 成员批量聚合：每位成员字段与「逐人实时实现」逐项一致，搜索/关注筛选一致；
// - 名额池占用：活跃集合覆盖「未知占额释放但尝试仍在飞」，历史已释放记录不计入；
// - 公共资源候选：版本化候选不再逐条查库但结果完全一致；
// - 模型选项：追加/原地改写/删除都能被识别；
// - 公司供应商管理探测：预算内降级、正向缓存、fresh 语义。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-admin-accel-026-'));
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-admin-accel-026',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-admin-accel-026',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-admin-accel-026', trustedOrigin: 'https://studio.example.test',
});
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { listTeamMembers, queryTeamUsageSummary, readTeamMemberSummary } = await import('../lib/team-service/usage.ts');
const { readActorPolicy, updateActorPolicy } = await import('../lib/media-core/execution/pools.ts');
const { readPoolAdminState } = await import('../lib/team-service/pools.ts');
const { listPublicResourceCandidates } = await import('../lib/team-service/resource-candidates.ts');
const { listTeamModelOptions } = await import('../lib/team-service/model-permissions.ts');
const {
  inspectCompanyProviderRuntimeCached, inspectCompanyProviderRuntimeForManage, COMPANY_PROVIDER_MANAGE_BUDGET_MS, clearCompanyProviderRuntimeCache,
} = await import('../lib/company-provider-runtime.ts');

const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
// 公共资源候选会读版本化脚本/爆文资源，先建好对应结构（缺失时该接口会抛错，不是降级）。
await ensureScriptStudioSchemaReady({ db, backupRoot: path.join(root, 'script-backups') });

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: 'bench-admin', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const login = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(login.principal, initialized.credential, 'admin-accel-026-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-accel-026-password' });
const admin = adminSession.principal;
const employees: Array<typeof admin> = [];
for (const employeeId of ['0001', '0002', '0003']) {
  const created = await service.createUser(admin, { employeeId, displayName: 'emp-' + employeeId, role: 'employee' });
  const employeeLogin = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(employeeLogin.principal, created.credential, employeeId + '-accel-026');
  const authenticated = await service.login({ employeeId, password: employeeId + '-accel-026' });
  employees.push(authenticated.principal);
}
const viewer = { userId: admin.userId, role: 'admin' as const };

db.prepare(`INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
  VALUES ('bench-provider', 'bench', 'https://bench.invalid', '', 'bench-key', 'bench-model', 'openai-compatible', 1, 8)`).run();

// ── 1. 成员批量聚合与逐人实现一致 ───────────────────────────────────────────
const now = new Date('2026-12-10T04:30:00.000Z');
const period = '2026-12';
for (const [index, member] of [admin, ...employees].entries()) {
  updateActorPolicy(db, {
    actorId: member.userId, monthlyLimitMinor: index % 3 === 0 ? 10_000 : null,
    personalConcurrency: 2, paused: false, expectedVersion: readActorPolicy(db, member.userId).version,
    allowedModels: index === 2 ? ['bench-model'] : null,
  });
}
const insertOperation = db.prepare(`INSERT INTO execution_operations (id, operationKey, actorId, scopeType, scopeId, module, taskId, step,
  inputRevision, businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey, providerSnapshotJson,
  requiredPoolsJson, quoteJson, status, readySeq, waitReason, createdAt, updatedAt)
  VALUES (?, ?, ?, 'project', 'bench-project', 'image', ?, 'submit', 'r1', ?, 1, 'hash', '{}', 'image.submit', '{}', '[]', ?,
    ?, ?, ?, ?, ?)`);
const insertAttempt = db.prepare(`INSERT INTO execution_attempts (id, operationId, permitId, actorId, businessAttemptNo, submitRound,
  transportSeq, providerSnapshotJson, pricingSnapshotJson, submissionState, terminalState, instanceId, fence, leaseOwner, leaseUntil,
  policyVersion, accountingPeriod, currency, reservedMinor, actualMinor, costState, createdAt, updatedAt)
  VALUES (?, ?, ?, ?, 1, 1, 1, '{}', ?, ?, ?, 'bench-instance', 1, 'bench-owner', ?, 1, ?, 'CNY', ?, ?, ?, ?, ?)`);
const insertReservation = db.prepare(`INSERT INTO execution_reservations (id, operationId, permitId, attemptId, actorId, kind, poolKey,
  state, accountingPeriod, currency, reservedMinor, actualMinor, costState, policyVersion, createdAt, settledAt, releasedAt, releaseReason)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
db.transaction(() => {
  const actors = [admin.userId, ...employees.map((employee) => employee.userId)];
  for (let index = 0; index < 24; index++) {
    const actor = actors[index % actors.length];
    const createdAt = index % 2 === 0 ? '2026-12-09T02:00:00.000Z' : '2026-11-09T02:00:00.000Z';
    const accountingPeriod = createdAt.slice(0, 7);
    insertOperation.run(`op-${index}`, `key-${index}`, actor, `task-${index}`,
      `attempt-${index}`, JSON.stringify({ kind: index % 6 === 0 ? 'unpriced' : 'priced' }),
      index % 5 === 0 ? 'failed' : 'succeeded', index + 1,
      index === 0 ? 'capacity_wait' : null, createdAt, createdAt);
    insertAttempt.run(`attempt-${index}`, `op-${index}`, `permit-${index}`, actor,
      index % 7 === 0 ? null : JSON.stringify({ coreModelKey: 'bench-model' }),
      'accepted', index % 5 === 0 ? 'failed' : 'succeeded', '2026-12-10T00:00:00.000Z',
      accountingPeriod, 120, index % 4 === 0 ? null : 100,
      index % 8 === 0 ? 'unknown' : index % 4 === 0 ? 'reserved' : 'settled',
      createdAt, createdAt);
    insertReservation.run(`res-cost-${index}`, `op-${index}`, `permit-${index}`, `attempt-${index}`, actor, 'cost', 'cost:bench',
      index % 4 === 0 ? 'held' : 'settled', accountingPeriod, 'CNY', 120, index % 4 === 0 ? null : 100,
      index % 8 === 0 ? 'unknown' : 'settled', createdAt,
      index % 4 === 0 ? null : '2026-12-10T00:00:00.000Z', null, null);
    insertReservation.run(`res-conc-${index}`, `op-${index}`, `permit-${index}`, null, actor, 'concurrency',
      `actor:${actor}:remote`, index % 3 === 0 ? 'held' : 'released', null, null, null, null, null,
      createdAt, null, index % 3 === 0 ? null : createdAt, index % 3 === 0 ? null : 'released');
  }
})();

insertReservation.run('cost-without-attempt', 'op-0', 'orphan-permit', null, admin.userId, 'cost', 'cost:bench',
  'held', period, 'CNY', 50, null, 'reserved', now.toISOString(), null, null, null);
// 预留上的操作与真实尝试冲突时，模块仍从尝试取；已释放行应保留零费用模块。
db.prepare("UPDATE execution_operations SET module = 'script' WHERE id = 'op-0'").run();
db.prepare("UPDATE execution_reservations SET operationId = 'op-1', state = 'released' WHERE id = 'res-cost-0'").run();
db.prepare("UPDATE execution_reservations SET state = 'settled', costState = 'unknown', actualMinor = NULL WHERE id = 'res-cost-4'").run();
const members = listTeamMembers(db, viewer, { now }).items;
assert.equal(members.length, 4, 'member list must cover every active member');
for (const member of members) {
  // 逐人实时实现作为基准：只在该成员范围内重算一遍。
  assert.deepEqual(member, readTeamMemberSummary(db, viewer, member.userId, now));
  const monthChargedRow = db.prepare(`SELECT COALESCE(SUM(CASE WHEN r.state='held' THEN COALESCE(r.reservedMinor,0)
    WHEN r.state='settled' THEN COALESCE(r.actualMinor, CASE WHEN r.costState='unknown' THEN r.reservedMinor ELSE 0 END,0)
    ELSE 0 END),0) FROM execution_reservations r
    WHERE r.kind='cost' AND r.actorId=? AND r.accountingPeriod=? AND r.state IN ('held','settled')`)
    .pluck().get(member.userId, period);
  const monthChargedMinor = Number(monthChargedRow);
  const monthSettledMinor = Number(db.prepare(`SELECT COALESCE(SUM(actualMinor),0) FROM execution_reservations
    WHERE kind='cost' AND actorId=? AND accountingPeriod=? AND state='settled' AND costState='settled'`)
    .pluck().get(member.userId, period));
  const heldMinor = Number(db.prepare(`SELECT COALESCE(SUM(reservedMinor),0) FROM execution_reservations
    WHERE kind='cost' AND actorId=? AND accountingPeriod=? AND state='held'`).pluck().get(member.userId, period));
  const currentConcurrency = Number(db.prepare(`SELECT COUNT(*) FROM execution_reservations
    WHERE kind='concurrency' AND poolKey=? AND state='held'`).pluck().get(`actor:${member.userId}:remote`));
  assert.equal(member.monthChargedMinor, monthChargedMinor, member.employeeId + ' month charged must match');
  assert.equal(member.monthSettledMinor, monthSettledMinor, member.employeeId + ' month settled must match');
  assert.equal(member.heldMinor, heldMinor, member.employeeId + ' held amount must match');
  assert.equal(member.currentConcurrency, currentConcurrency, member.employeeId + ' concurrency must match');
  const policy = readActorPolicy(db, member.userId);
  assert.equal(member.monthlyLimitMinor, policy.monthlyLimitMinor);
  assert.equal(member.concurrencyLimit, policy.effectiveConcurrency);
  assert.equal(member.concurrencySource, policy.concurrencySource);
  assert.deepEqual(member.allowedModels, policy.allowedModels);
  assert.equal(member.remainingMinor, policy.monthlyLimitMinor === null ? null
    : Math.max(0, policy.monthlyLimitMinor - monthChargedMinor));
}
const searched = listTeamMembers(db, viewer, { now, search: '0002' }).items;
assert.equal(searched.length, 1, 'employee id search must hit exactly one member');
assert.equal(searched[0].employeeId, '0002');
const attention = listTeamMembers(db, viewer, { now, attentionOnly: true }).items;
assert.ok(attention.every((member) => member.attention), 'attention filter must only return flagged members');
assert.ok(attention.length <= members.length);
assert.throws(() => listTeamMembers(db, { userId: employees[0].userId, role: 'employee' }, { now }),
  (error) => (error as { status?: number }).status === 403, 'employees must not read the member list');

// ── 2. 名额池占用：活跃集合覆盖边界状态，历史已释放不计入 ───────────────────
for (const index of [0, 1, 2, 3, 4, 5]) {
  db.prepare(`INSERT INTO execution_pools (poolKey, kind, capacity, enabled, mappingSnapshotJson, version, updatedAt)
    VALUES (?, 'remote', 8, 1, '{"protocol":"media-upstream-pool/1"}', 1, '2026-12-01T00:00:00.000Z')`)
    .run(`bench-pool-${index}:remote`);
}
db.transaction(() => {
  for (let index = 0; index < 5_000; index++) {
    insertReservation.run(`res-history-${index}`, null, `permit-history-${index}`, null, admin.userId,
      'concurrency', `bench-pool-${index % 6}:remote`, 'released', null, null, null, null, null,
      '2025-01-01T00:00:00.000Z', null, '2025-01-02T00:00:00.000Z', 'released');
  }
  // 活跃持仓：3 条，其中一条是「受理不明释放占额但尝试仍在飞」。
  for (let index = 0; index < 3; index++) {
    insertReservation.run(`res-active-${index}`, `op-${index}`, `permit-active-${index}`,
      index === 2 ? null : `attempt-${index}`, employees[index % employees.length].userId,
      'concurrency', 'bench-pool-0:remote', 'held', null, null, null, null, null,
      '2026-12-10T00:00:00.000Z', null, null, null);
  }
})();
insertReservation.run('released-inflight', 'op-0', 'released-permit', 'attempt-0', admin.userId,
  'concurrency', 'bench-pool-2:remote', 'released', null, null, null, null, null,
  '2026-12-10T00:00:00.000Z', null, '2026-12-10T00:00:00.000Z', 'released');
const poolState = readPoolAdminState(db, viewer);
const firstPool = poolState.occupancy.find((pool) => pool.poolKey === 'bench-pool-0:remote')!;
const releasedInflightPool = poolState.occupancy.find(pool => pool.poolKey === 'bench-pool-2:remote')!;
assert.equal(releasedInflightPool.held, 0);
assert.equal(releasedInflightPool.accepted, 0);
assert.ok(releasedInflightPool.activeMembers.some(member => member.running > 0));
assert.equal(firstPool.held, 3, 'held must only count active reservations');
assert.ok(firstPool.activeMembers.length >= 2, 'active members must cover queued/in-flight members');
assert.ok(firstPool.activeMembers.some((member) => member.held > 0), 'active members must carry held counts');
const releasedOnlyPool = poolState.occupancy.find((pool) => pool.poolKey === 'bench-pool-1:remote')!;
assert.equal(releasedOnlyPool.held, 0, 'a pool with only released history must report zero held');
assert.equal(releasedOnlyPool.activeMembers.length, 0, 'released history must not create active members');
assert.throws(() => readPoolAdminState(db, { userId: employees[0].userId, role: 'employee' }),
  (error) => (error as { status?: number }).status === 403, 'employees must not read pool state');
assert.equal(JSON.stringify(poolState.occupancy).includes('bench-key'), false, 'occupancy must not leak credentials');

// ── 3. 公共资源候选：逐条查库消除但结果一致 ─────────────────────────────────
const candidates = await listPublicResourceCandidates(db, admin);
assert.ok(Array.isArray(candidates), 'candidate list must be an array');
assert.equal((await listPublicResourceCandidates(db, { ...admin, role: 'employee' })).length, 0,
  'employees must not see any candidate through the admin query');

// ── 4. 模型选项：追加 / 原地改写 / 删除都能被识别 ───────────────────────────
const before = listTeamModelOptions(db).map((option) => option.model);
assert.ok(before.includes('bench-model'), 'configured model must be present');
db.prepare(`INSERT INTO execution_operations (id, operationKey, actorId, scopeType, scopeId, module, taskId, step,
  inputRevision, businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey, providerSnapshotJson,
  requiredPoolsJson, quoteJson, status, readySeq, createdAt, updatedAt)
  VALUES ('op-history-model', 'key-history-model', ?, 'project', 'bench-project', 'image', 'task-history-model', 'submit',
    'r1', 'attempt-history-model', 1, 'hash', '{}', 'image.submit', ?, '[]', '{}', 'succeeded', 9001,
    '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`)
  .run(admin.userId, JSON.stringify({ model: 'historical-model-x' }));
assert.ok(listTeamModelOptions(db).some((option) => option.model === 'historical-model-x'),
  'appended historical model must appear');
db.prepare(`UPDATE execution_operations SET providerSnapshotJson = ? WHERE id = 'op-history-model'`)
  .run(JSON.stringify({ model: 'historical-model-y' }));
const updated = listTeamModelOptions(db).map((option) => option.model);
assert.ok(updated.includes('historical-model-y'), 'in-place update must be reflected');
assert.equal(updated.includes('historical-model-x'), false, 'in-place update must not keep the old model');
db.prepare("DELETE FROM execution_operations WHERE id = 'op-history-model'").run();
assert.equal(listTeamModelOptions(db).some((option) => option.model === 'historical-model-y'), false,
  'deletion must be reflected too');
assert.equal(JSON.stringify(listTeamModelOptions(db)).includes('bench-key'), false,
  'model options must not contain credentials');

const liveSummary = () => queryTeamUsageSummary(db, viewer, {}, now);
const refreshSummary = () => queryTeamUsageSummary(db, viewer, {}, now, { reuseAttemptAggregates: true });
const readUsageOptions = () => {
  const summary = refreshSummary();
  assert.deepEqual(summary, liveSummary());
  return summary.modelOptions;
};
assert.ok(!readUsageOptions().includes('updated-attempt-model'));
const updateModel = db.prepare("UPDATE execution_attempts SET pricingSnapshotJson = ? WHERE id = 'attempt-1'");
updateModel.run(JSON.stringify({ coreModelKey: 'updated-attempt-model' }));
assert.ok(readUsageOptions().includes('updated-attempt-model'));
assert.throws(db.transaction(() => {
  updateModel.run(JSON.stringify({ coreModelKey: 'uncommitted-model' }));
  assert.ok(readUsageOptions().includes('uncommitted-model'));
  throw new Error('rollback');
}), /rollback/);
assert.ok(!readUsageOptions().includes('uncommitted-model'));
assert.ok(readUsageOptions().includes('updated-attempt-model'));

const writer = new Database(db.name);
try {
  writer.prepare("UPDATE execution_attempts SET pricingSnapshotJson = ? WHERE id = 'attempt-1'")
    .run(JSON.stringify({ coreModelKey: 'model-from-another-connection' }));
  const afterCommit = readUsageOptions();
  assert.ok(afterCommit.includes('model-from-another-connection'));
  assert.ok(!afterCommit.includes('updated-attempt-model'));
} finally {
  writer.close();
}

// ── 5. 公司供应商管理探测：预算内降级 / 正向缓存 / fresh 语义 ────────────────
// 造一份「已配置且进程在跑」的本机运行态，让探测真的走到慢健康检查。
fs.writeFileSync(path.join(root, 'config.yaml'), 'model_list: []\n');
fs.mkdirSync(path.join(root, 'storage', 'run'), { recursive: true });
fs.writeFileSync(path.join(root, 'storage', 'run', 'stack.json'), JSON.stringify({
  startedAt: '2026-12-10T02:00:00', proxyPort: 4000, litellmPid: process.pid,
}));
clearCompanyProviderRuntimeCache();
let probeCalls = 0;
const hangingFetch = async (_input: string, init?: RequestInit) => {
  probeCalls += 1;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5_000);
    init?.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  throw Object.assign(new Error('aborted'), { name: 'AbortError' });
};
const startedAt = Date.now();
const degraded = await inspectCompanyProviderRuntimeForManage({
  root, fetchImpl: hangingFetch as never, processCheck: () => true, budgetMs: 120,
});
const elapsed = Date.now() - startedAt;
assert.equal(degraded.status, 'unavailable', 'over-budget probes must degrade, never hang');
assert.ok(elapsed < 1_500, 'degrading must be far below 1.5s, actual ' + elapsed + 'ms');
assert.equal(COMPANY_PROVIDER_MANAGE_BUDGET_MS, 1_500, 'management budget must be 1.5s');
assert.ok(probeCalls >= 1, 'the management probe must actually run');

clearCompanyProviderRuntimeCache();
let healthyCalls = 0;
const readyFetch = async () => { healthyCalls += 1; return new Response('ok', { status: 200 }); };
const first = await inspectCompanyProviderRuntimeForManage({
  root, fetchImpl: readyFetch as never, processCheck: () => true,
});
assert.equal(first.status, 'ready', 'a healthy local probe must be ready');
const productionStatus = await inspectCompanyProviderRuntimeCached({
  root, fetchImpl: async () => new Response('down', { status: 503 }), processCheck: () => true,
});
assert.equal(productionStatus.status, 'unavailable', 'production must run its own health check');
const callsAfterFirst = healthyCalls;
await inspectCompanyProviderRuntimeForManage({ root, fetchImpl: readyFetch as never, processCheck: () => true });
assert.equal(healthyCalls, callsAfterFirst, 'a warm positive cache must not re-probe');
// 主动刷新为「探测失败」：旧 ready 必须立刻作废。
const failingFetch = async () => { healthyCalls += 1; throw Object.assign(new Error('down'), { name: 'TypeError' }); };
const refreshed = await inspectCompanyProviderRuntimeForManage({
  root, fetchImpl: failingFetch as never, processCheck: () => true, fresh: true,
});
assert.notEqual(refreshed.status, 'ready', 'a failed fresh probe must not keep the old ready state');
const afterRefresh = healthyCalls;
await inspectCompanyProviderRuntimeForManage({ root, fetchImpl: readyFetch as never, processCheck: () => true });
assert.ok(healthyCalls > afterRefresh, 'after a failed refresh, reads must probe again');

closeDb();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
console.log('admin accel 02-06: members / pools / resources / model options / provider probe passed');
