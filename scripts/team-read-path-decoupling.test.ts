import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mock } from 'node:test';
import { setImmediate as nextTurn, setTimeout as wait } from 'node:timers/promises';
import type { NextRequest } from 'next/server';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-read-path-'));
const previousEnv = { ...process.env };
const personal = process.argv.includes('--personal');
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: personal ? 'local' : 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-read-path',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-routes',
  CREATIVE_STUDIO_INSTANCE_ID: 'active-instance',
});
const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const provider = { id: 'company-gateway-image2-medium', name: '公司 Image 2', type: 'gateway-task-image', model: 'image2-medium' };

async function seedProjectWithUsageGap(db: ReturnType<typeof getDb>): Promise<string> {
  const { buildImageJobUsageSnapshot } = await import('../lib/usage-async-jobs.ts');
  db.prepare('INSERT OR IGNORE INTO providers (id, name, type, model, baseUrl) VALUES (?, ?, ?, ?, ?)').run(
    provider.id, provider.name, provider.type, provider.model, 'http://127.0.0.1:4000',
  );
  db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES ('project-a', '产品项目', ?, ?, '')").run(provider.id, provider.model);
  db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('input', 'project-a', 'input', 'input.png', 'storage/input.png')").run();
  const snapshot = buildImageJobUsageSnapshot(db, {
    jobId: 'image-a', projectId: 'project-a', requestModel: provider.model, provider,
  });
  assert.ok(snapshot);
  db.prepare(`INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, status, attempt, estimatedCost, usageSnapshotJson)
    VALUES ('image-a', 'project-a', 'input', ?, ?, '', 'succeeded', 1, 0.1234, ?)`).run(provider.id, provider.model, snapshot);
  return snapshot;
}

async function verifyPersonalProjectRead() {
  const db = getDb();
  const { GET } = await import('../app/api/projects/route.ts');
  await seedProjectWithUsageGap(db);
  db.exec("CREATE TRIGGER fail_ledger_write BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
  const read = () => GET(new Request('http://127.0.0.1:3300/api/projects') as NextRequest);
  const failed = await read();
  assert.equal(failed.status, 200);
  assert.equal((await failed.json())[0].totalUsageCostMicros, 123_400);
  db.exec("DROP TRIGGER fail_ledger_write");
  const resumed = await read();
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json())[0].totalUsageCostMicros, 1_580_000);
  console.log('PASS: 个人项目列表在账本暂时写入失败时仍可读，再次打开会补录');
}

async function verifyTeamReadPaths() {
  const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
  const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
  const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
  const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
  const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
  const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
  const { sessionCookie } = await import('../lib/team-service/auth/request.ts');

  ensureServerDeploymentMarker({ mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300, deploymentId: 'deployment-read-path', trustedOrigin: 'https://studio.example.test' });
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

  const projectsRoute = await import('../app/api/projects/route.ts');
  const usageRoute = await import('../app/api/usage/route.ts');
  const recordsRoute = await import('../app/api/usage/records/route.ts');
  const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
  const { createTeamAccessContext, registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
  const { startTeamServiceRuntime, drainTeamRuntime, releaseTeamRuntimeOwner } = await import('../lib/team-service/runtime/index.ts');
  const { runTeamUsageSweep, startTeamUsageSweep, stopTeamUsageSweep } = await import('../lib/team-service/runtime/usage-sweep.ts');
  const { beginUsageCall, recordUsage } = await import('../lib/usage-ledger.ts');
  const { beginLlmUsageCall, finishLlmUsageCall } = await import('../lib/usage-llm.ts');
  const { beginDoubaoTtsUsage, markDoubaoTtsUsageBillable } = await import('../lib/usage-tts.ts');
  const { listUsageRecords } = await import('../lib/usage-query.ts');
  const { buildImageJobUsageSnapshot } = await import('../lib/usage-async-jobs.ts');

  function request(apiPath: string, cookie = alice.cookie, headers: Record<string, string> = {}): NextRequest {
    return new Request('https://studio.example.test' + apiPath, { headers: {
      Cookie: cookie,
      'x-creative-studio-client-version': '0.7.1',
      'x-creative-studio-client-api': '1',
      ...headers,
    } }) as NextRequest;
  }

  try {
    assert.equal(beginUsageCall(db, {
      eventKey: 'old-interrupted', ownerInstanceId: 'previous-instance', snapshot: {},
    }).status, 'started');
    const legacySnapshot = await seedProjectWithUsageGap(db);
    db.prepare("UPDATE jobs SET id = 'legacy-image', usageSnapshotJson = NULL WHERE id = 'image-a'").run();
    registerRootScope(db, { resourceType: 'project', resourceId: 'project-a', ownerUserId: alice.principal.userId });
    if (process.argv.includes('--recovery-write-failure')) {
      db.exec("CREATE TRIGGER deny_recovery BEFORE UPDATE ON usage_call_events BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
      const failed = await startTeamServiceRuntime();
      assert.equal(failed.ready, false);
      assert.equal(failed.code, 'usage_recovery_write_failed');
      console.log('PASS: 持续无法恢复上次实例的调用会停止生产启动');
      return;
    }
    if (process.argv.includes('--recovery-unavailable')) {
      const { markUsageSchemaUnavailable } = await import('../lib/usage-schema.ts');
      markUsageSchemaUnavailable(db, new Error('test unavailable schema'));
      const degraded = await startTeamServiceRuntime();
      assert.equal(degraded.ready, true);
      assert.equal((await projectsRoute.GET(request('/api/projects'))).status, 200);
      assert.equal((await usageRoute.GET(request('/api/usage'))).status, 503);
      console.log('PASS: 用量表结构不可用时保留业务读取，报表明确降级');
      return;
    }
    let recoveryAttempts = 0;
    db.function('test_recovery_blocked', () => Number(++recoveryAttempts === 1));
    db.exec("CREATE TRIGGER deny_recovery_once BEFORE UPDATE ON usage_call_events WHEN test_recovery_blocked() = 1 BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
    assert.equal((await startTeamServiceRuntime()).ready, true);
    assert.equal(recoveryAttempts, 2);
    db.exec('DROP TRIGGER deny_recovery_once');
    const legacyBill = db.prepare("SELECT costMicros FROM usage_ledger WHERE eventKey = 'image-job:legacy-image:succeeded'").pluck();
    assert.equal(legacyBill.get(), 123_400, '启动补录历史无快照且有原始金额的项目');
    db.exec("DELETE FROM usage_ledger WHERE eventKey = 'image-job:legacy-image:succeeded'; DELETE FROM jobs WHERE id = 'legacy-image'");
    const recovered = db.prepare('SELECT status FROM usage_call_events WHERE eventKey = ?').pluck();
    assert.equal(recovered.get('old-interrupted'), 'uncertain', '只有持独占权的启动才能关闭上一实例遗留事件');
    await runTeamUsageSweep(db);
    const access = createTeamAccessContext({ db, principal: alice.principal });
    const llm = runWithAccessContext(access, () => beginLlmUsageCall({
      id: 'gpt', name: '公司 GPT', apiStyle: 'openai-compatible', model: 'GPT-5-6-Luna-Standard',
      baseUrl: 'http://127.0.0.1:4000', executionScope: 'company',
    }, 'GPT-5-6-Luna-Standard', { enabled: true }));
    const tts = runWithAccessContext(access, () => beginDoubaoTtsUsage({
      model: 'seed-tts-2.0', providerId: 'doubao-seed-tts-2', providerName: '豆包 Seed TTS 2.0',
      providerType: 'doubao-http-chunked', configuredModel: 'seed-tts-2.0', requestModel: 'seed-tts-2.0',
    }, undefined));
    assert.ok(llm && tts.enabled);
    const otherModule = await import(new URL('../lib/usage-ledger.ts?duplicate', import.meta.url).href) as typeof import('../lib/usage-ledger.ts');
    assert.equal(otherModule.beginUsageCall(db, { eventKey: 'module-copy', snapshot: {} }).status, 'started');
    const persistedOwner = db.prepare('SELECT ownerInstanceId FROM usage_call_events WHERE eventKey = ?').pluck();
    assert.equal(persistedOwner.get('module-copy'), 'active-instance');
    assert.equal(persistedOwner.get(llm.eventKey), 'active-instance');
    assert.equal(persistedOwner.get(tts.eventKey), 'active-instance');
    const readStatuses = db.prepare("SELECT status FROM usage_call_events WHERE eventKey LIKE 'llm-call:%' OR eventKey LIKE 'tts-call:%' ORDER BY eventKey").pluck();
    const snapshot = legacySnapshot;
    db.prepare(`INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, status, attempt, estimatedCost, usageSnapshotJson)
      VALUES ('image-a', 'project-a', 'input', ?, ?, '', 'succeeded', 1, 0.1234, ?)`).run(provider.id, provider.model, snapshot);
    const before = await projectsRoute.GET(request('/api/projects'));
    assert.equal(before.status, 200, await before.clone().text());
    const [project] = await before.json();
    assert.equal(project.totalUsageCostMicros, 123_400, '团队项目列表只读费用并沿用旧字段回退');
    assert.deepEqual(readStatuses.all(), ['started', 'started']);

    for (const [route, apiPath] of [[usageRoute, '/api/usage'], [recordsRoute, '/api/usage/records']] as const) {
      const response = await route.GET(request(apiPath, bob.cookie));
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(readStatuses.all(), ['started', 'started'], '其他员工读取用量时，两笔活跃调用仍可结算');
    }
    finishLlmUsageCall(llm, { usage: { prompt_tokens: 10, completion_tokens: 7 }, serializedPrompt: 'prompt', rawOutput: 'ok', hasImages: false });
    markDoubaoTtsUsageBillable(tts, '你好🙂', undefined);
    assert.equal(listUsageRecords(db, { actorUserId: alice.principal.userId }).items.some((row) => row.category === 'image'), false,
      '团队用量请求不会写入后台补录证据');
    assert.equal((await runTeamUsageSweep(db)).recorded, 1);
    const visible = listUsageRecords(db, { actorUserId: alice.principal.userId });
    assert.deepEqual(visible.items.filter((row) => row.category !== 'image').map((row) => row.costMicros).sort((a, b) => a - b), [840, 20_000]);
    assert.equal(listUsageRecords(db, { actorUserId: bob.principal.userId }).items.length, 0, '补录与回包不会记到读取者名下');
    const recordedImage = visible.items.find((row) => row.category === 'image');
    assert.equal(recordedImage?.costMicros, 1_580_000);
    assert.equal((await runTeamUsageSweep(db)).recorded, 0);
    assert.equal((await runTeamUsageSweep(db)).recorded, 0);
    assert.deepEqual(readStatuses.all(), ['recorded', 'recorded']);
    assert.equal(recordUsage(db, { snapshot, eventKey: 'zero-cost', projectId: 'project-zero', quantity: 0 }).ok, true);
    db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES ('project-zero', '零元项目', ?, ?, '')").run(provider.id, provider.model);
    registerRootScope(db, { resourceType: 'project', resourceId: 'project-zero', ownerUserId: alice.principal.userId });
    db.prepare(`INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, status, estimatedCost)
      VALUES ('old-zero', 'project-zero', 'input', ?, ?, '', 'succeeded', 0.25)`).run(provider.id, provider.model);
    const costs = (await (await projectsRoute.GET(request('/api/projects'))).json()) as Array<{ id: string; totalUsageCostMicros: number }>;
    assert.equal(costs.find((row) => row.id === 'project-zero')?.totalUsageCostMicros, 0);
    assert.equal(costs.find((row) => row.id === 'project-a')?.totalUsageCostMicros, 1_580_000);
    console.log('PASS: 团队项目列表只读费用，活跃 LLM / TTS 跨用量读取正常结算');

    const { markUsageSchemaUnavailable, initUsageSchema } = await import('../lib/usage-schema.ts');
    markUsageSchemaUnavailable(db, new Error('模拟账本不可用'));
    const unavailable = await projectsRoute.GET(request('/api/projects'));
    assert.equal(unavailable.status, 200);
    const fallback = (await unavailable.json()) as Array<{ id: string; totalUsageCostMicros: number }>;
    assert.equal(fallback.find((row) => row.id === 'project-a')?.totalUsageCostMicros, 123_400);
    // Reinitialization is allowed once the table is available again.
    assert.equal(initUsageSchema(db).available, true);

    const insertReplay = db.prepare(`
      INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, status, attempt, usageSnapshotJson)
      VALUES (?, 'project-a', 'input', ?, ?, '', 'succeeded', 5, ?)
    `);
    const channelSnapshot = buildImageJobUsageSnapshot(db, {
      jobId: 'channel-image', projectId: 'project-a', requestModel: provider.model, provider,
      refType: 'channel_attempt', refId: 'channel-image:tencent:r1',
    });
    assert.ok(channelSnapshot);
    const channelId = 'image-job:channel-image:succeeded';
    const chargeFor = db.prepare('SELECT costMicros FROM usage_ledger WHERE eventKey = ?').pluck();

    await stopTeamUsageSweep(db);
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      startTeamUsageSweep(db);
      await runTeamUsageSweep(db);
      insertReplay.run('channel-image', provider.id, provider.model, channelSnapshot);
      mock.timers.tick(299_999);
      await nextTurn();
      assert.equal(chargeFor.get(channelId), undefined);
      mock.timers.tick(1);
      const deadline = Date.now() + 2_000;
      while (chargeFor.get(channelId) === undefined && Date.now() < deadline) await wait(5);
      assert.equal(chargeFor.get(channelId), 1_580_000, '计划触发的回放采用统一模型实时路径单张价格');
      insertReplay.run('after-drain', provider.id, provider.model, snapshot);
      mock.timers.tick(300_000);
      const stopped = stopTeamUsageSweep(db);
      await stopped;
      mock.timers.tick(900_000);
      await nextTurn();
      assert.equal(chargeFor.get('image-job:after-drain:succeeded'), undefined);
      assert.equal((await runTeamUsageSweep(db)).recorded, 0);
    } finally {
      await stopTeamUsageSweep(db);
      mock.timers.reset();
    }
    console.log('PASS: 五分钟巡检可重放冻结快照，排空后停止领取');

    // This probe calls the actual authenticated project and Range route handlers and reads
    // the first filesystem-stream byte. It leaves network/browser testing to 06.
    const { registerReadyTeamFile } = await import('../lib/team-service/files/registry.ts');
    const movies = await import('../app/api/videos/[...path]/route.ts');
    const storageRoot = path.join(root, 'storage');
    const videoPath = path.join(storageRoot, 'sample.mp4');
    fs.writeFileSync(videoPath, Buffer.alloc(1024 * 1024, 4));
    registerReadyTeamFile(db, {
      storageRoot, absolutePath: videoPath, mimeType: 'video/mp4', ownerUserId: alice.principal.userId,
      references: [{ resourceType: 'project', resourceId: 'project-a' }],
    });

    async function sampleOverlap(sweepActive: () => boolean) {
      const started = performance.now();
      const [project, media] = await Promise.all([
        projectsRoute.GET(request('/api/projects')).then(async (response) => {
          const projects = await response.json();
          assert.equal(response.status, 200);
          assert.ok(projects.some((item: { id: string }) => item.id === 'project-a'));
          return { ms: performance.now() - started, whileActive: sweepActive() };
        }),
        movies.GET(request('/api/videos/sample.mp4', alice.cookie, { Range: 'bytes=0-1023' }), {
          params: Promise.resolve({ path: ['sample.mp4'] }),
        }).then(async (response) => {
          assert.equal(response.status, 206);
          // ADR 0002 第三期：受管预览视频流的分段响应走 private, no-cache + 逐次鉴权。
          assert.equal(response.headers.get('Cache-Control'), 'private, no-cache');
          const reader = response.body!.getReader();
          const first = await reader.read();
          const ms = performance.now() - started;
          const whileActive = sweepActive();
          assert.equal(first.value?.[0], 4);
          await reader.cancel();
          return { ms, whileActive };
        }),
      ]);
      return { project, media };
    }

    const backlogSize = 640;
    db.transaction(() => {
      for (let i = 0; i < backlogSize; i += 1) insertReplay.run('perf-' + i, provider.id, provider.model, snapshot);
    })();
    const resetPerfLedger = db.prepare("DELETE FROM usage_ledger WHERE eventKey LIKE 'image-job:perf-%'");
    startTeamUsageSweep(db);
    await runTeamUsageSweep(db);
    const idle: Array<Awaited<ReturnType<typeof sampleOverlap>>> = [];
    const active: typeof idle = [];
    for (let i = 0; i < 23; i += 1) {
      resetPerfLedger.run();
      const idleSample = await sampleOverlap(() => false);
      let sweeping = true;
      const sweep = runTeamUsageSweep(db);
      assert.equal(runTeamUsageSweep(db), sweep, '重叠触发共享同一轮巡检');
      const replay = sweep.finally(() => { sweeping = false; });
      while (sweeping && chargeFor.get('image-job:perf-0:succeeded') === undefined) await nextTurn();
      const activeSample = await sampleOverlap(() => sweeping);
      if (i === 3) {
        const reports = await Promise.all([
          usageRoute.GET(request('/api/usage')),
          recordsRoute.GET(request('/api/usage/records')),
        ]);
        assert.ok(reports.every((response) => response.ok));
        assert.equal(sweeping, true, '用量和明细均读取已入账数据，无需等待全历史巡检');
      }
      assert.equal((await replay).recorded, backlogSize);
      if (i >= 3) {
        idle.push(idleSample);
        active.push(activeSample);
      }
    }
    assert.ok(active.some((sample) => sample.project.whileActive));
    assert.ok(active.some((sample) => sample.media.whileActive));
    const p95 = (samples: number[]) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
    const compareP95 = (kind: 'project' | 'media') => {
      const idleP95 = p95(idle.map((sample) => sample[kind].ms));
      const activeP95 = p95(active.map((sample) => sample[kind].ms));
      return { idleP95, activeP95, ratio: activeP95 / idleP95 };
    };
    const summary = { project: compareP95('project'), media: compareP95('media') };
    const evidence = { backlogSize, discardedWarmupPairs: 3, summary, idle, active };
    if (process.env.TEAM_READ_PATH_EVIDENCE) {
      fs.writeFileSync(process.env.TEAM_READ_PATH_EVIDENCE, JSON.stringify(evidence, null, 2));
    }
    console.log('项目列表 / 媒体 Range 首字节 p95', JSON.stringify(summary));
    if (process.env.TEAM_READ_PATH_EVIDENCE) {
      assert.ok(summary.project.ratio <= 1.1, '巡检时项目列表 p95 不超过空闲时的 110%');
      assert.ok(summary.media.ratio <= 1.1, '巡检时媒体 Range 首字节 p95 不超过空闲时的 110%');
    }
  } finally {
    await drainTeamRuntime(2_000);
    releaseTeamRuntimeOwner();
    setTeamAuthServiceForTests(null);
  }
}

try {
  if (personal) await verifyPersonalProjectRead();
  else await verifyTeamReadPaths();
} finally {
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
