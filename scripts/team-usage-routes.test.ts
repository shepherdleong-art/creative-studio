import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-usage-routes-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-usage-routes',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-routes',
});
const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');

ensureServerDeploymentMarker({ mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300, deploymentId: 'deployment-usage-routes', trustedOrigin: 'https://studio.example.test' });
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({ db, employeeId: '0000', displayName: '管理员', kdf, passwordParams });
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-usage-routes-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-usage-routes-password' });
const admin = adminSession.principal;
async function account(employeeId: string) {
  const created = await service.createUser(admin, { employeeId, displayName: employeeId, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-usage-routes-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-usage-routes-password` });
  return { principal: authenticated.principal, cookie: sessionCookie(authenticated.token).split(';', 1)[0] };
}
const alice = await account('0001');
const bob = await account('0002');
const adminCookie = sessionCookie(adminSession.token).split(';', 1)[0];

const usageRoute = await import('../app/api/team/usage/route.ts');
const exportRoute = await import('../app/api/team/usage/export/route.ts');
const membersRoute = await import('../app/api/team/members/route.ts');
const policyRoute = await import('../app/api/team/members/[id]/policy/route.ts');
const concurrencyRoute = await import('../app/api/team/concurrency-policy/route.ts');
const tasksRoute = await import('../app/api/team/tasks/route.ts');
const reportRoute = await import('../app/api/team/errors/report/route.ts');
const errorsRoute = await import('../app/api/team/errors/route.ts');
const diagnosticRoute = await import('../app/api/team/errors/[id]/diagnostics/route.ts');

function request(url: string, cookie: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('Cookie', `${cookie}; __Host-team_csrf=csrf-test`);
  headers.set('Origin', 'https://studio.example.test');
  headers.set('x-csrf-token', 'csrf-test');
  if (!headers.has('x-creative-studio-client-version')) headers.set('x-creative-studio-client-version', '0.7.1');
  headers.set('x-creative-studio-client-api', '1');
  return new Request(url, { ...init, headers });
}
const json = (value: unknown) => ({ body: JSON.stringify(value), headers: { 'content-type': 'application/json' } }) satisfies RequestInit;
async function countPreparedSql(run: () => Promise<unknown>, predicate: (sql: string) => boolean): Promise<number> {
  const original = db.prepare.bind(db);
  let count = 0;
  db.prepare = ((sql: string) => {
    if (predicate(sql)) count += 1;
    return original(sql);
  }) as typeof db.prepare;
  try {
    await run();
  } finally {
    db.prepare = original;
  }
  return count;
}

try {
  const ownPolicy = await policyRoute.GET(request(`https://studio.example.test/api/team/members/${alice.principal.userId}/policy`, alice.cookie), { params: Promise.resolve({ id: alice.principal.userId }) });
  assert.equal(ownPolicy.status, 200, await ownPolicy.clone().text());
  assert.equal((await ownPolicy.json()).version, 1);
  const crossPolicy = await policyRoute.GET(request(`https://studio.example.test/api/team/members/${bob.principal.userId}/policy`, alice.cookie), { params: Promise.resolve({ id: bob.principal.userId }) });
  assert.equal(crossPolicy.status, 403);
  const employeePatch = await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${alice.principal.userId}/policy`, alice.cookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: null, personalConcurrency: 9, paused: false, expectedVersion: 1 }),
  }), { params: Promise.resolve({ id: alice.principal.userId }) });
  assert.equal(employeePatch.status, 403, '员工直接 PATCH 自己策略也必须被拒绝');

  const adminPatch = await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${alice.principal.userId}/policy`, adminCookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: 12345, personalConcurrency: 3, paused: true, expectedVersion: 1 }),
  }), { params: Promise.resolve({ id: alice.principal.userId }) });
  assert.equal(adminPatch.status, 200, await adminPatch.clone().text());
  assert.equal((await adminPatch.json()).monthlyLimitMinor, 12345);
  const teamConcurrencyUrl = 'https://studio.example.test/api/team/concurrency-policy';
  const members = await membersRoute.GET(request('https://studio.example.test/api/team/members?search=0001', adminCookie));
  assert.equal(members.status, 200);
  const memberBody = await members.json();
  assert.equal(memberBody.items.length, 1);
  assert.equal(memberBody.items[0].monthlyLimitMinor, 12345);
  assert.equal(memberBody.items[0].paused, true);

  const employeeTeamPolicy = await concurrencyRoute.PATCH(request(teamConcurrencyUrl, alice.cookie, {
    method: 'PATCH', ...json({ mode: 'manual', manualDefaultConcurrency: 3, expectedVersion: 1 }),
  }));
  assert.equal(employeeTeamPolicy.status, 403, '员工不得保存团队默认并发');
  const employeeTeamPolicyRead = await concurrencyRoute.GET(request(teamConcurrencyUrl, alice.cookie));
  assert.equal(employeeTeamPolicyRead.status, 403);
  const invalidTeamPolicy = await concurrencyRoute.PATCH(request(teamConcurrencyUrl, adminCookie, {
    method: 'PATCH', ...json({ manualDefaultConcurrency: -1, expectedVersion: 0 }),
  }));
  assert.equal(invalidTeamPolicy.status, 400);
  const unavailableAutoPolicy = await concurrencyRoute.PATCH(request(teamConcurrencyUrl, adminCookie, {
    method: 'PATCH', ...json({ mode: 'auto', manualDefaultConcurrency: 3, expectedVersion: 0 }),
  }));
  assert.equal(unavailableAutoPolicy.status, 200, await unavailableAutoPolicy.clone().text());
  assert.deepEqual(await unavailableAutoPolicy.json(), { mode: 'auto', manualDefaultConcurrency: 3, version: 1 });
  const autoInherited = await policyRoute.GET(request(`https://studio.example.test/api/team/members/${alice.principal.userId}/policy`, adminCookie), { params: Promise.resolve({ id: alice.principal.userId }) });
  assert.equal((await autoInherited.json()).effectiveConcurrency, null, '自动继承没有永久承诺的个人固定配额');
  const teamPolicy = await concurrencyRoute.PATCH(request(teamConcurrencyUrl, adminCookie, {
    method: 'PATCH', ...json({ mode: 'manual', manualDefaultConcurrency: 3, expectedVersion: 1 }),
  }));
  assert.equal(teamPolicy.status, 200, await teamPolicy.clone().text());
  assert.deepEqual(await teamPolicy.json(), { mode: 'manual', manualDefaultConcurrency: 3, version: 2 });
  const staleTeamPolicy = await concurrencyRoute.PATCH(request(teamConcurrencyUrl, adminCookie, {
    method: 'PATCH', ...json({ manualDefaultConcurrency: 9, expectedVersion: 0 }),
  }));
  assert.equal(staleTeamPolicy.status, 409, '另一管理员先保存后必须拒绝旧版本覆盖');
  const usersRoute = await import('../app/api/team/users/route.ts');
  const created = await usersRoute.POST(request('https://studio.example.test/api/team/users', adminCookie, {
    method: 'POST', ...json({ employeeId: '0003', displayName: '新继承成员', role: 'employee' }),
  }));
  assert.equal(created.status, 201, await created.clone().text());
  const createdUser = (await created.json()).user;
  const inherited = await policyRoute.GET(request(`https://studio.example.test/api/team/members/${createdUser.id}/policy`, adminCookie), { params: Promise.resolve({ id: createdUser.id }) });
  const inheritedBody = await inherited.json();
  assert.equal(inheritedBody.concurrencyMode, 'inherit', '建号事务必须明确标记继承');
  assert.equal(inheritedBody.concurrencySource, 'team_default');
  assert.equal(inheritedBody.effectiveConcurrency, 3);
  assert.equal(inheritedBody.personalConcurrency, 0);
  assert.equal(inheritedBody.monthlyLimitMinor, 0, '团队并发默认不得放宽费用');
  const inheritedPatch = await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${createdUser.id}/policy`, adminCookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: 5000, personalConcurrency: 0, concurrencyMode: 'fixed', paused: false, expectedVersion: 1 }),
  }), { params: Promise.resolve({ id: createdUser.id }) });
  assert.equal(inheritedPatch.status, 200);
  const inheritedPatchBody = await inheritedPatch.json();
  assert.equal(inheritedPatchBody.effectiveConcurrency, 0, '显式零上限不等于暂停');
  const restoreInheritance = await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${createdUser.id}/policy`, adminCookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: 5000, personalConcurrency: 0, concurrencyMode: 'inherit', paused: false, expectedVersion: 2 }),
  }), { params: Promise.resolve({ id: createdUser.id }) });
  assert.equal(restoreInheritance.status, 200);
  const restoreInheritanceBody = await restoreInheritance.json();
  assert.equal(restoreInheritanceBody.effectiveConcurrency, 3);
  assert.equal(restoreInheritanceBody.monthlyLimitMinor, 5000, '恢复继承不能改动费用');
  assert.equal(restoreInheritanceBody.paused, false);
  const inheritedFixed = await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${createdUser.id}/policy`, adminCookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: 5000, personalConcurrency: 1, concurrencyMode: 'fixed', paused: true, expectedVersion: 3, allowedModels: ['model-only'] }),
  }), { params: Promise.resolve({ id: createdUser.id }) });
  const inheritedFixedBody = await inheritedFixed.json();
  assert.equal(inheritedFixedBody.concurrencySource, 'personal_fixed');
  assert.equal(inheritedFixedBody.paused, true, '个人并发 1 与显式暂停分别保存');
  assert.deepEqual(inheritedFixedBody.allowedModels, ['model-only'], '覆盖保存不得改动模型权限');
  await policyRoute.PATCH(request(`https://studio.example.test/api/team/members/${createdUser.id}/policy`, adminCookie, {
    method: 'PATCH', ...json({ monthlyLimitMinor: 5000, personalConcurrency: 0, concurrencyMode: 'inherit', paused: false, expectedVersion: 4, allowedModels: ['model-only'] }),
  }), { params: Promise.resolve({ id: createdUser.id }) });
  const inheritedMembers = await membersRoute.GET(request('https://studio.example.test/api/team/members?search=0003', adminCookie));
  const inheritedMember = (await inheritedMembers.json()).items[0];
  assert.equal(inheritedMember.concurrencyLimit, 3, '成员列表必须展示生效团队默认而不是内部存储的 0');
  assert.equal(inheritedMember.concurrencySource, 'team_default');
  assert.equal(inheritedMember.concurrencyMode, 'inherit');
  assert.equal(inheritedMember.paused, false, '恢复继承不得静默解除暂停');
  assert.deepEqual(inheritedMember.allowedModels, ['model-only']);
  assert.deepEqual((await concurrencyRoute.GET(request(teamConcurrencyUrl, adminCookie)).then(response => response.json())), { mode: 'manual', manualDefaultConcurrency: 3, version: 2 });

  const policyUrl = `https://studio.example.test/api/team/members/${alice.principal.userId}/policy`;
  const policyContext = { params: Promise.resolve({ id: alice.principal.userId }) };
  const modelPolicy = { monthlyLimitMinor: 12345, personalConcurrency: 2, paused: false, expectedVersion: 2, allowedModels: ['image2-medium'] };
  const forbiddenModels = await policyRoute.PATCH(request(policyUrl, alice.cookie, { method: 'PATCH', ...json(modelPolicy) }), policyContext);
  assert.equal(forbiddenModels.status, 403);
  const invalidModels = await policyRoute.PATCH(request(policyUrl, adminCookie, { method: 'PATCH', ...json({ ...modelPolicy, allowedModels: [1] }) }), policyContext);
  assert.equal(invalidModels.status, 400);
  const modelPatch = await policyRoute.PATCH(request(policyUrl, adminCookie, { method: 'PATCH', ...json(modelPolicy) }), policyContext);
  assert.equal(modelPatch.status, 200, await modelPatch.clone().text());
  assert.deepEqual((await modelPatch.json()).allowedModels, ['image2-medium']);
  const modelRead = await policyRoute.GET(request(policyUrl, adminCookie), policyContext);
  assert.deepEqual((await modelRead.json()).allowedModels, ['image2-medium']);
  const stalePatch = await policyRoute.PATCH(request(policyUrl, adminCookie, { method: 'PATCH', ...json({ ...modelPolicy, allowedModels: null }) }), policyContext);
  assert.equal(stalePatch.status, 409);
  assert.ok(memberBody.modelOptions.every((option: Record<string, unknown>) => Object.keys(option).every(key => ['model', 'label', 'category'].includes(key))));

  // One actual admission by another member reproduces the old admin zero-vs-team mismatch.
  const { createExecutionFacade } = await import('../lib/media-core/execution/operations.ts');
  const { registerExecutionInstance } = await import('../lib/media-core/execution/schema.ts');
  const { upsertExecutionPool, updateActorPolicy } = await import('../lib/media-core/execution/pools.ts');
  const identity = { instanceId: 'usage-scope-test', fence: 1 };
  registerExecutionInstance(db, { ...identity, deploymentId: 'deployment-usage-routes' });
  upsertExecutionPool(db, { poolKey: 'scope-test', kind: 'remote', capacity: 2, enabled: true, mappingSnapshot: { test: true }, expectedVersion: 0 });
  updateActorPolicy(db, { actorId: bob.principal.userId, monthlyLimitMinor: null, personalConcurrency: 2, paused: false, expectedVersion: 1 });
  const runtime = createExecutionFacade({ db, deploymentId: 'deployment-usage-routes', actorAllowed: () => true, scopeAllowed: () => true, maintenance: () => false,
    journal: { verify: () => ({ valid: true, records: [] }), scan: () => [], appendIntent: () => { throw new Error('no transport'); }, appendReceipt: () => { throw new Error('no transport'); } } });
  await runtime.lifecycle.start({ ...identity, deploymentId: 'deployment-usage-routes', signal: new AbortController().signal });
  const operation = runtime.facade.enqueue({ operationKey: 'image/scope-task/submit/1', actor: { userId: bob.principal.userId }, scope: { resourceType: 'project', resourceId: 'scope-fixture' }, module: 'image', taskId: 'scope-task', step: 'submit', inputRevision: '1', businessAttempt: { id: 'scope-business', number: 1 }, inputSnapshot: {}, inputHash: 'scope-hash', continuationKey: 'test', providerSnapshot: { model: 'image-test' }, requiredPools: ['scope-test'], quote: { kind: 'priced', reserve: { currency: 'CNY', minor: 25 }, pricingSnapshot: {} } });
  assert.equal(runtime.facade.admit({ ...identity, operationId: operation.operation.id }).kind, 'admitted');
  runtime.closeNewWork();

  const adminTeam = await usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=team', adminCookie));
  const teamBody = await adminTeam.json();
  let adminFullMemberListQueries = 0;
  const adminOwn = await usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=self', adminCookie));
  const adminOwnBody = await adminOwn.json();
  adminFullMemberListQueries = await countPreparedSql(
    () => usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=self', adminCookie)),
    (sql) => sql.includes('status AS accountStatus, mustChangePassword FROM team_users')
      && sql.includes('WHERE deletedAt IS NULL')
      && sql.includes('ORDER BY employeeId'),
  );
  assert.equal(adminOwnBody.section, 'summary', '省略 section 时默认返回摘要');
  assert.equal(adminOwnBody.scope, 'self');
  assert.equal(adminOwnBody.totals.estimatedMinor, 0);
  assert.equal(adminOwnBody.canViewTeam, true);
  assert.equal(adminOwnBody.member.userId, admin.userId);
  assert.equal(adminFullMemberListQueries, 0, '管理员仅看自己时不得再执行全员 listTeamMembers 查询');
  assert.deepEqual(adminOwnBody.teamQuota, teamBody.teamQuota, '仅看自己仍返回同一团队额度数字');
  assert.deepEqual(adminOwnBody.member, teamBody.member, '仅看自己仍返回当前管理员同一额度详情');
  assert.equal('items' in adminOwnBody, false, '摘要不再携带全量尝试数组');
  assert.equal('tasks' in adminOwnBody, false, '摘要不再携带全量制作任务数组');
  assert.equal(teamBody.scope, 'team');
  assert.equal(teamBody.totals.estimatedMinor, 25);
  assert.equal(teamBody.teamQuota.chargedMinor, 25);
  assert.equal(teamBody.teamQuota.heldMinor, 25);
  const currentMonth = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  }).format(new Date());
  assert.equal(teamBody.teamQuota.accountingPeriod, currentMonth);
  assert.equal(teamBody.models[0].model, 'image-test');
  assert.equal(teamBody.models[0].chargedMinor, 25);
  assert.deepEqual(teamBody.counts, {
    generationTasks: 0, channelCalls: 0, legacyAttempts: 1, unmappedAttempts: 0,
  });
  const teamTasks = await usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=team&section=tasks', adminCookie));
  const teamTasksBody = await teamTasks.json();
  assert.deepEqual(teamTasksBody.items, [], '统一制作任务列表为空');
  assert.deepEqual(teamTasksBody.pagination, { page: 1, pageSize: 25, total: 0, totalPages: 1 });
  const teamChannels = await usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=team&section=channels', adminCookie));
  assert.equal((await teamChannels.json()).pagination.total, 0, '没有统一父任务的调用不进入通道调用列表');
  assert.equal(teamBody.trend.reduce((sum: number, point: { chargedMinor: number }) => sum + point.chargedMinor, 0), 25);
  assert.equal(teamBody.members.find((member: { userId: string }) => member.userId === bob.principal.userId).rangeChargedMinor, 25);
  const drilldown = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?period=month&scope=team&actorUserId=${bob.principal.userId}&section=legacy`, adminCookie));
  const drilldownBody = await drilldown.json();
  assert.equal(drilldownBody.items.length, 1);
  assert.equal(drilldownBody.pagination.total, 1);
  const drilldownSummary = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?period=month&scope=team&actorUserId=${bob.principal.userId}`, adminCookie));
  const drilldownSummaryBody = await drilldownSummary.json();
  assert.equal(drilldownSummaryBody.member.userId, bob.principal.userId);
  assert.equal(drilldownSummaryBody.models[0].callCount, 1);
  const teamToday = await usageRoute.GET(request('https://studio.example.test/api/team/usage?period=today&scope=team', adminCookie));
  assert.equal((await teamToday.json()).teamQuota.chargedMinor, 25, '团队额度不随分析日期筛选变化');
  const employeeTeam = await usageRoute.GET(request('https://studio.example.test/api/team/usage?scope=team', alice.cookie));
  const employeeTeamBody = await employeeTeam.json();
  assert.equal(employeeTeamBody.scope, 'self', '员工传 scope=team 仍按本人');
  assert.equal(employeeTeamBody.teamQuota, null);
  assert.deepEqual(employeeTeamBody.members, []);
  assert.equal('items' in employeeTeamBody, false);

  const ownUsage = await usageRoute.GET(request('https://studio.example.test/api/team/usage', alice.cookie));
  assert.equal(ownUsage.status, 200, await ownUsage.clone().text());
  assert.equal((await ownUsage.json()).localAgentIncluded, false);
  const crossUsage = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?actorUserId=${bob.principal.userId}`, alice.cookie));
  assert.equal(crossUsage.status, 403);
  await runtime.lifecycle.start({ ...identity, deploymentId: 'deployment-usage-routes', signal: new AbortController().signal });
  const unifiedOperation = runtime.facade.enqueue({
    operationKey: 'image/unified-visible/submit/r1',
    actor: { userId: alice.principal.userId },
    scope: { resourceType: 'project', resourceId: 'scope-fixture' },
    module: 'image', taskId: 'unified-visible', step: 'submit', inputRevision: 'r1',
    businessAttempt: { id: 'unified-visible:r1', number: 1 },
    inputSnapshot: {}, inputHash: 'unified-visible', continuationKey: 'image.submit',
    providerSnapshot: {
      providerId: 'company-gateway-image2-medium', model: 'image2-medium', unifiedModel: 'image2',
    },
    requiredPools: ['scope-test'],
    quote: { kind: 'priced', reserve: { currency: 'CNY', minor: 25 }, pricingSnapshot: { coreModelKey: 'image2-medium' } },
    mediaTaskId: 'unmapped-unified-parent', channelKey: 'tencent',
  }).operation;
  assert.equal(runtime.facade.admit({ ...identity, operationId: unifiedOperation.id }).kind, 'admitted');
  runtime.closeNewWork();
  const employeeFiltered = await usageRoute.GET(request('https://studio.example.test/api/team/usage?period=month', alice.cookie));
  const employeeFilteredBody = await employeeFiltered.json();
  assert.equal('items' in employeeFilteredBody, false, '员工摘要不返回统一通道尝试明细');
  assert.equal(employeeFilteredBody.counts.unmappedAttempts, 1, '摘要只保留本人未映射计数，不返回执行明细');
  for (const section of ['channels', 'unmapped']) {
    const forbidden = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?period=month&section=${section}`, alice.cookie));
    assert.equal(forbidden.status, 403, `员工请求 section=${section} 必须 403`);
  }
  const adminChannels = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?period=month&scope=team&actorUserId=${alice.principal.userId}&section=channels`, adminCookie));
  assert.equal((await adminChannels.json()).items.length, 0, '父任务身份缺失的记录不算已关联通道调用');
  const adminUnmapped = await usageRoute.GET(request(`https://studio.example.test/api/team/usage?period=month&scope=team&actorUserId=${alice.principal.userId}&section=unmapped`, adminCookie));
  const adminUnmappedBody = await adminUnmapped.json();
  assert.equal(adminUnmappedBody.items.length, 1, 'admins retain attempt-level unmapped details');
  assert.equal(adminUnmappedBody.items[0].mediaTaskId, 'unmapped-unified-parent');
  const employeeCsv = await exportRoute.GET(request('https://studio.example.test/api/team/usage/export', alice.cookie));
  assert.equal(employeeCsv.status, 403);
  const adminCsv = await exportRoute.GET(request('https://studio.example.test/api/team/usage/export', adminCookie));
  assert.equal(adminCsv.status, 200);
  assert.match(adminCsv.headers.get('content-type') ?? '', /text\/csv/);
  assert.equal(adminCsv.headers.get('cache-control'), 'no-store');

  const report = await reportRoute.POST(request('https://studio.example.test/api/team/errors/report', alice.cookie, {
    method: 'POST', ...json({ clientEventId: 'route-client-1', stage: 'client_update', code: 'bad_signature', actorUserId: bob.principal.userId, message: 'https://example.test/?q-signature=SECRET' }),
  }));
  assert.equal(report.status, 201, await report.clone().text());
  const reported = await report.json();
  assert.equal(reported.actorUserId, alice.principal.userId);
  assert.equal(reported.clientVersion, '0.7.1');
  assert.equal(reported.serverReleaseId, 'server-release-routes');
  assert.equal(reported.stage, 'client_update');
  const ownErrors = await errorsRoute.GET(request('https://studio.example.test/api/team/errors', alice.cookie));
  assert.equal((await ownErrors.json()).items.length, 1);
  const otherErrors = await errorsRoute.GET(request('https://studio.example.test/api/team/errors', bob.cookie));
  assert.equal((await otherErrors.json()).items.length, 0);
  const diagnostic = await diagnosticRoute.GET(request(`https://studio.example.test/api/team/errors/${reported.errorId}/diagnostics`, alice.cookie), { params: Promise.resolve({ id: reported.errorId }) });
  assert.equal(diagnostic.status, 200);
  assert.match(diagnostic.headers.get('content-disposition') ?? '', /diagnostic-/);
  assert.equal((await diagnostic.clone().text()).includes('SECRET'), false);
  const crossDiagnostic = await diagnosticRoute.GET(request(`https://studio.example.test/api/team/errors/${reported.errorId}/diagnostics`, bob.cookie), { params: Promise.resolve({ id: reported.errorId }) });
  assert.equal(crossDiagnostic.status, 404);
  const adminErrors = await errorsRoute.GET(request(`https://studio.example.test/api/team/errors?errorId=${reported.errorId}`, adminCookie));
  assert.equal((await adminErrors.json()).items[0].actorUserId, alice.principal.userId);

  const maliciousReport = await reportRoute.POST(request('https://studio.example.test/api/team/errors/report', alice.cookie, {
    method: 'POST',
    ...json({ clientEventId: 'route-client-malicious', stage: 'client_update', code: 'bad_signature' }),
    headers: { 'content-type': 'application/json', 'x-creative-studio-client-version': 'Bearer SECRET' },
  }));
  assert.equal(maliciousReport.status, 426, '异常客户端版本应在兼容门禁被拒绝');
  const maliciousReportText = await maliciousReport.text();
  assert.equal(maliciousReportText.includes('Bearer'), false);
  assert.equal(maliciousReportText.includes('SECRET'), false);
  const errorsAfterMaliciousReport = await errorsRoute.GET(request('https://studio.example.test/api/team/errors', alice.cookie));
  assert.equal((await errorsAfterMaliciousReport.json()).items.length, 1, '被拒绝的异常版本不得写入诊断记录');

  // 离线报告通过当前客户端的兼容校验，诊断中仍展示采集版本。
  for (const capturedClientVersion of [null, '0.6.1']) {
    const replay = await reportRoute.POST(request('https://studio.example.test/api/team/errors/report', alice.cookie, {
      method: 'POST',
      ...json({
        clientEventId: capturedClientVersion ? 'replay-old' : 'replay-unknown',
        stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', capturedClientVersion,
      }),
      headers: { 'content-type': 'application/json', 'x-creative-studio-diagnostic-owner': alice.principal.userId },
    }));
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).clientVersion, capturedClientVersion);
  }

  const tasks = await tasksRoute.GET(request('https://studio.example.test/api/team/tasks', alice.cookie));
  assert.equal(tasks.status, 200);
  const taskItems = (await tasks.json()).items;
  assert.equal(taskItems.length, 1);
  assert.equal(taskItems[0].taskId, 'unified-visible');

  // Exercise the published GET with a real report worker and an isolated SQLite database.
  // Interrupt the request at the worker boundary so dispatch is observable without a timer.
  const { stopTeamReportWorkers } = await import('../lib/team-service/report-reader.ts');
  const usageUrl = 'https://studio.example.test/api/team/usage';
  async function usageFailures() {
    const response = await errorsRoute.GET(request('https://studio.example.test/api/team/errors', bob.cookie));
    assert.equal(response.status, 200);
    const { items } = await response.json();
    return items.filter((item: { stage: string }) => item.stage === 'server_api');
  }

  async function assertCanceled(response: Response, phase: string) {
    assert.equal(response.status, 499, phase);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-creative-studio-error-id'), null);
  }

  async function atSql(pattern: RegExp, interrupt: () => void, run: () => Promise<Response>) {
    const prepare = db.prepare;
    let reached = false;
    db.prepare = ((sql: string) => {
      if (!reached && pattern.test(sql)) {
        reached = true;
        interrupt();
      }
      return prepare.call(db, sql);
    }) as typeof db.prepare;
    try {
      const response = await run();
      assert.ok(reached, '必须命中真实 SQL 边界');
      return response;
    } finally {
      db.prepare = prepare;
    }
  }

  const priorMode = process.env.NODE_ENV;
  const priorRelease = process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID;
  const postMessage = Worker.prototype.postMessage;
  try {
    Object.assign(process.env, { NODE_ENV: 'production', CREATIVE_STUDIO_SERVER_RELEASE_ID: 'usage-cancel-in-flight' });
    const before = await usageFailures();
    const controller = new AbortController();
    let dispatched = false;
    Worker.prototype.postMessage = function (this: Worker, message, transferList) {
      postMessage.call(this, message, transferList);
      if (message?.kind === 'usageTasks' && !dispatched) {
        dispatched = true;
        controller.abort();
      }
    };
    const canceled = await usageRoute.GET(request(`${usageUrl}?section=tasks`, bob.cookie, { signal: controller.signal }));
    const after = await usageFailures();
    assert.ok(dispatched, '取消发生在真实用量工作线程接收查询之后');
    assert.equal(after.length, before.length, `执行中取消不应记故障，实际 HTTP ${canceled.status}，诊断 ${before.length} → ${after.length}`);
    await assertCanceled(canceled, '工作线程执行中取消');
    const next = await usageRoute.GET(request(usageUrl, bob.cookie));
    assert.equal(next.status, 200);
    assert.equal((await next.json()).section, 'summary', '旧任务回包不得落到下一请求');

    process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID = 'usage-cancel-before-queue';
    const early = new AbortController();
    early.abort();
    await assertCanceled(await usageRoute.GET(request(usageUrl, bob.cookie, { signal: early.signal })), '入前台读队列前取消');
    const authorizing = new AbortController();
    const sessionSql = /FROM team_sessions WHERE tokenHash/;
    await assertCanceled(await atSql(sessionSql, () => authorizing.abort(),
      () => usageRoute.GET(request(usageUrl, bob.cookie, { signal: authorizing.signal }))), '已通过读队列，进入报表队列前取消');
    assert.equal((await usageFailures()).length, after.length);
    assert.equal((await usageRoute.GET(request(usageUrl, bob.cookie))).status, 200);

    process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID = 'usage-cancel-queued';
    const dispatchedFirst = Promise.withResolvers<() => void>();
    let dispatchCount = 0;
    Worker.prototype.postMessage = function (this: Worker, message, transferList) {
      dispatchCount += 1;
      if (dispatchCount === 1) dispatchedFirst.resolve(() => postMessage.call(this, message, transferList));
      else postMessage.call(this, message, transferList);
    };
    const first = usageRoute.GET(request(usageUrl, bob.cookie));
    const release = await Promise.race([
      dispatchedFirst.promise,
      first.then((response) => { throw new Error(`首个查询在投递前返回 HTTP ${response.status}`); }),
    ]);
    try {
      const queued = new AbortController();
      const pending = request(`${usageUrl}?section=tasks`, bob.cookie, { signal: queued.signal });
      const waiting = usageRoute.GET(pending);
      const [foregroundListener] = getEventListeners(pending.signal, 'abort');
      await nextTurn();
      const listeners = getEventListeners(pending.signal, 'abort');
      assert.equal(listeners.length, 1);
      assert.notEqual(listeners[0], foregroundListener, '请求已进入报表队列');
      queued.abort();
      await assertCanceled(await waiting, '报表队列中取消');
      assert.equal(getEventListeners(pending.signal, 'abort').length, 0);
      assert.equal(dispatchCount, 1, '被取消的排队请求不投递');
      assert.equal((await usageFailures()).length, after.length);
    } finally {
      release();
    }
    assert.equal((await first).status, 200);
    const nextTasks = await usageRoute.GET(request(`${usageUrl}?section=tasks`, bob.cookie));
    assert.equal((await nextTasks.json()).section, 'tasks');
    assert.equal(dispatchCount, 2, '恢复后只投递了仍有效的两项报表');

    // If the worker dies after accepting the slot, a coincident abort must not
    // erase that failure. The next request should recreate the worker.
    process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID = 'usage-worker-unavailable';
    const disconnect = new AbortController();
    Worker.prototype.postMessage = function (this: Worker) {
      void this.terminate();
      disconnect.abort();
    };
    const unavailable = await usageRoute.GET(request(usageUrl, bob.cookie, { signal: disconnect.signal }));
    assert.equal(unavailable.status, 503, '断连同时只读线程退出，仍应记录真实故障');
    assert.equal((await unavailable.json()).error, 'report_unavailable');
    assert.equal(unavailable.headers.get('cache-control'), 'no-store');
    assert.ok(unavailable.headers.get('x-creative-studio-error-id'));
    assert.equal((await usageFailures()).length, after.length + 1);
    Worker.prototype.postMessage = postMessage;
    const recovered = await usageRoute.GET(request(usageUrl, bob.cookie));
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).section, 'summary');

    const denied = new AbortController();
    Worker.prototype.postMessage = function (this: Worker, message, transferList) {
      postMessage.call(this, message, transferList);
      denied.abort();
    };
    const forbidden = await usageRoute.GET(request(`${usageUrl}?section=channels`, bob.cookie, { signal: denied.signal }));
    Worker.prototype.postMessage = postMessage;
    assert.ok(denied.signal.aborted);
    assert.equal(forbidden.status, 403, '工作线程已确认无权时须保留权限分类');
    assert.equal((await forbidden.json()).error, 'usage_section_forbidden');
    assert.equal(forbidden.headers.get('cache-control'), 'no-store');
    assert.equal(forbidden.headers.get('x-creative-studio-error-id'), null);

    // The fallback queries SQLite on the calling thread. Abort at its storage
    // boundary, once report work has started and before a response is built.
    Object.assign(process.env, { NODE_ENV: 'test' });
    process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID = 'usage-cancel-before-return';
    const inline = new AbortController();
    const reportSql = /^SELECT status FROM team_users WHERE id = \?$/;
    await assertCanceled(await atSql(reportSql, () => inline.abort(new Error('private-fixture-cancellation')),
      () => usageRoute.GET(request(usageUrl, bob.cookie, { signal: inline.signal }))), '主线程报表回包前取消');
    assert.equal((await usageFailures()).length, after.length + 1);
    assert.equal((await usageRoute.GET(request(usageUrl, bob.cookie))).status, 200);

    const beforeResponse = new AbortController();
    await assertCanceled(await atSql(reportSql,
      () => queueMicrotask(() => queueMicrotask(() => beforeResponse.abort())),
      () => usageRoute.GET(request(usageUrl, bob.cookie, { signal: beforeResponse.signal }))),
    '读取器末检后、路由构建成功响应前取消');
    assert.equal((await usageFailures()).length, after.length + 1);

    for (const abort of [false, true]) {
      process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID = `usage-real-sql-fault-${abort}`;
      const fault = new AbortController();
      const oldFailures = (await usageFailures()).length;
      const failed = await atSql(reportSql, () => {
        if (abort) {
          fault.abort();
          db.exec('SELECT * FROM private_fixture_missing_table');
        }
        throw new DOMException('private-fixture-sql-error', 'AbortError');
      }, () => usageRoute.GET(request(usageUrl, bob.cookie, { signal: fault.signal })));
      const errorId = failed.headers.get('x-creative-studio-error-id');
      assert.ok(errorId, '同名异常和真实取消拥有不同来源，仍须给故障编号');
      assert.equal(failed.status, 500);
      assert.equal(failed.headers.get('cache-control'), 'no-store');
      const body = await failed.text();
      assert.equal(JSON.parse(body).error, 'internal_error');
      assert.doesNotMatch(body, /private[-_]fixture/);
      assert.equal((await usageFailures()).length, oldFailures + 1, '每种故障使用独立去重键');
      const diagnosticPath = `https://studio.example.test/api/team/errors/${errorId}/diagnostics`;
      const params = { params: Promise.resolve({ id: errorId }) };
      const owned = await diagnosticRoute.GET(request(diagnosticPath, bob.cookie), params);
      assert.equal(owned.status, 200);
      const download = await owned.text();
      assert.match(download, /internal_error/);
      assert.doesNotMatch(download, /private[-_]fixture/);
      assert.equal((await diagnosticRoute.GET(request(diagnosticPath, alice.cookie), params)).status, 404);
    }

    const rejected = new AbortController();
    const invalid = await atSql(sessionSql, () => rejected.abort(),
      () => usageRoute.GET(request(`${usageUrl}?period=invalid`, bob.cookie, { signal: rejected.signal })));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, 'invalid_usage_query');
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
    assert.equal(invalid.headers.get('x-creative-studio-error-id'), null);
    assert.equal((await usageFailures()).length, after.length + 3);
  } finally {
    Worker.prototype.postMessage = postMessage;
    if (priorMode === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
    else Object.assign(process.env, { NODE_ENV: priorMode });
    Object.assign(process.env, { CREATIVE_STUDIO_SERVER_RELEASE_ID: priorRelease });
    await stopTeamReportWorkers();
  }

  console.log('PASS: authenticated team usage, admin policy/CSV, task center and diagnostic routes');
} finally {
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
