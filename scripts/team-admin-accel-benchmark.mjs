#!/usr/bin/env node
// 管理员控制台「资源」与「团队」板块提速的隔离大规模基准（01 / 07 号票）。
//
// 用法：
//   node scripts/team-admin-accel-benchmark.mjs              # 采样并输出报告
//   node scripts/team-admin-accel-benchmark.mjs --plans      # 额外输出关键查询的 EXPLAIN QUERY PLAN
//   node scripts/team-admin-accel-benchmark.mjs --breakdown  # 额外输出摘要内部分项耗时
//   node scripts/team-admin-accel-benchmark.mjs --json       # 只输出机器可读 JSON
// 设置 BENCH_RESULT_PATH 可保存原始样本和查询计划。
//
// 红线：
// - 只写 os.tmpdir() 下的独立数据根，**绝不**触碰仓库的 data/、storage/；
// - 运行结束（含异常）自动删除临时目录；
// - 不连接任何外部服务；供应商探测一律走降级路径。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
const { registerHooks } = module;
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
      if (error?.code === 'ERR_MODULE_NOT_FOUND') {
        if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
        if (!specifier.startsWith('/')) return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const args = new Set(process.argv.slice(2));
const wantPlans = args.has('--plans');
const wantBreakdown = args.has('--breakdown');
const jsonOnly = args.has('--json');
const seedOnly = args.has('--seed-only');
const wantIndexImpact = args.has('--index-impact');

const MEMBERS = Number(process.env.BENCH_MEMBERS ?? 35);
const PROJECTS = Number(process.env.BENCH_PROJECTS ?? 600);
const ATTEMPTS = Number(process.env.BENCH_ATTEMPTS ?? 50_000);
const RELEASED_CONCURRENCY = Number(process.env.BENCH_RELEASED ?? 100_000);
const FILM_SHARE = Number(process.env.BENCH_FILM_EVERY ?? 10);
const POOLS = 6;
const BGM_TRACKS = Number(process.env.BENCH_BGM ?? 120);
const WARMUP = Number(process.env.BENCH_WARMUP ?? 3);
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 30);

const root = seedOnly
  ? process.env.CREATIVE_STUDIO_DATA_ROOT
  : fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-admin-accel-'));
if (seedOnly) {
  if (!root || !path.basename(root).startsWith('team-page-speed-')
    || path.dirname(fs.realpathSync(root)) !== fs.realpathSync(os.tmpdir())
    || !process.env.TEAM_ADMIN_ACCEL_FIXTURE_PASSWORD) {
    throw new Error('并发基准只接受隔离服务的临时目录和临时密码');
  }
} else {
  process.on('exit', () => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); } catch { /* ignore */ }
  });
}

if (!seedOnly) Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3310',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-admin-accel-benchmark',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-release-admin-accel',
  NODE_ENV: 'test',
});

const { ensureServerDeploymentMarker, readRuntimeConfig } = await import('../lib/team-service/config.ts');
const config = readRuntimeConfig();
if (config.mode !== 'server' || config.dataRoot !== root) throw new Error('基准数据根配置无效');
ensureServerDeploymentMarker(config);

const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { EXECUTION_ACTIVE_READ_INDEXES, EXECUTION_MEMBER_READ_INDEXES } = await import('../lib/media-core/execution/schema.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const {
  listTeamMembers, queryTeamUsageSummary, listTeamUsageTasks,
  queryTeamUsageTotals, queryTeamUsageCounts, queryTeamUsageAnalytics,
} = await import('../lib/team-service/usage.ts');
const { queryTeamFilmCost } = await import('../lib/team-service/film-cost.ts');
const { readPoolAdminState } = await import('../lib/team-service/pools.ts');
const { listPublicResourceCandidates } = await import('../lib/team-service/resource-candidates.ts');
const { checkTeamReadCacheHealth } = await import('../lib/team-service/model-option-cache.ts');
const { readWorkspaceBadgeCounts } = await import('../lib/team-service/workspace-counts.ts');
const { listTeamModelOptions } = await import('../lib/team-service/model-permissions.ts');
const { getShanghaiUsagePeriods } = await import('../lib/usage-query.ts');


const db = getDb();
if (!(await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available) {
  throw new Error('team schema not ready');
}
if (!(await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available) {
  throw new Error('execution schema not ready');
}
if ((await ensureScriptStudioSchemaReady({ db, backupRoot: path.join(root, 'script-backups') })).state
  === 'compatibility_only') {
  throw new Error('script studio schema not ready');
}
if (seedOnly && (db.prepare('SELECT 1 FROM team_users LIMIT 1').get()
  || db.prepare('SELECT 1 FROM execution_attempts LIMIT 1').get())) {
  throw new Error('并发夹具只可写入尚无账号和执行记录的隔离库');
}

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: 'bench-admin', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const login = await service.login({ employeeId: '0000', password: initialized.credential });
const adminPassword = seedOnly ? process.env.TEAM_ADMIN_ACCEL_FIXTURE_PASSWORD : randomUUID() + 'Aa!9';
await service.changeOwnPassword(login.principal, initialized.credential, adminPassword);
const admin = (await service.login({
  employeeId: '0000', password: adminPassword,
})).principal;

// ── 夹具 ────────────────────────────────────────────────────────────────────
const now = new Date('2026-12-10T04:30:00.000Z');
const periods = getShanghaiUsagePeriods(now);
const monthStart = Date.parse(periods.month.from);
const monthEnd = Date.parse(periods.month.to);
const monthSpan = monthEnd - monthStart;
const HISTORY_MONTHS = 12;
let seed = 0x20261210;
const random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 0x1_0000_0000;
};
const iso = (ms) => new Date(ms).toISOString();

const members = [admin];
for (let index = 1; index < MEMBERS; index++) {
  const employeeId = String(index).padStart(4, '0');
  const created = await service.createUser(admin, {
    employeeId, displayName: 'bench-member-' + index, role: 'employee',
  });
  const memberLogin = await service.login({ employeeId, password: created.credential });
  const memberPassword = employeeId + '-accel-password';
  await service.changeOwnPassword(memberLogin.principal, created.credential, memberPassword);
  members.push((await service.login({ employeeId, password: memberPassword })).principal);
}
const viewer = { userId: admin.userId, role: 'admin' };
const memberIds = members.map((member) => member.userId);
const adminId = admin.userId;
const poolKeys = Array.from({ length: POOLS }, (_, index) => `bench-pool-${index}:remote`);

const insertProvider = db.prepare(`INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
  VALUES (?, ?, 'https://bench.invalid', '', ?, ?, 'openai-compatible', 1, 8)`);
const insertProject = db.prepare(`INSERT INTO projects (id, name, createdAt, namingDate, workflowType, productionType,
  storeCode, productCode, productSubmodel, editorName, providerId, model, prompt)
  VALUES (?, ?, ?, ?, ?, 'ai-seed', 'B', ?, 'X1', 'bench-editor', 'bench-provider-0', 'bench-model-0', '')`);
const insertScope = db.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, visibility,
  parentType, parentId, rootType, rootId, createdAt, updatedAt)
  VALUES (?, ?, ?, 'private', ?, ?, ?, ?, ?, ?)`);
const insertOperation = db.prepare(`INSERT INTO execution_operations (id, operationKey, actorId, scopeType, scopeId,
  module, taskId, mediaTaskId, step, inputRevision, businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson,
  continuationKey, providerSnapshotJson, requiredPoolsJson, quoteJson, status, readySeq, waitReason, createdAt, updatedAt)
  VALUES (?, ?, ?, 'project', ?, ?, ?, ?, 'submit', 'r1', ?, 1, 'hash', '{}', 'image.submit', ?, ?, ?, ?, ?, ?, ?, ?)`);
const insertAttempt = db.prepare(`INSERT INTO execution_attempts (id, operationId, permitId, actorId, businessAttemptNo,
  submitRound, transportSeq, providerSnapshotJson, pricingSnapshotJson, submissionState, terminalState, instanceId,
  fence, leaseOwner, leaseUntil, policyVersion, accountingPeriod, currency, reservedMinor, actualMinor, costState,
  createdAt, updatedAt)
  VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?, 'bench-instance', 1, 'bench-owner', ?, 1, ?, 'CNY', ?, ?, ?, ?, ?)`);
const insertReservation = db.prepare(`INSERT INTO execution_reservations (id, operationId, permitId, attemptId, actorId,
  kind, poolKey, state, accountingPeriod, currency, reservedMinor, actualMinor, costState, policyVersion,
  createdAt, settledAt, releasedAt, releaseReason)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`);

const MODEL_KEYS = ['image2', 'kling3', 'gpt-image-2', 'doubao-seed-tts-2', 'deepseek-chat', null];
const MODULES = ['image', 'video', 'script', 'tts', 'canvas'];

const projectIds = [];
const projectOwners = [];
db.transaction(() => {
  db.prepare(`INSERT INTO execution_team_concurrency_policy (id, mode, manualDefaultConcurrency, version, updatedAt)
    VALUES (1, 'auto', 2, 1, ?) ON CONFLICT(id) DO UPDATE SET mode = 'auto'`).run(iso(monthStart));
  for (let index = 0; index < MEMBERS; index++) {
    db.prepare(`INSERT INTO execution_actor_policies (actorId, monthlyLimitMinor, currency, personalConcurrency,
      paused, timezone, version, concurrencyMode, updatedAt, allowedModelsJson)
      VALUES (?, ?, 'CNY', 3, 0, 'Asia/Shanghai', 1, 'inherit', ?, ?)
      ON CONFLICT(actorId) DO UPDATE SET monthlyLimitMinor = excluded.monthlyLimitMinor,
        personalConcurrency = excluded.personalConcurrency, allowedModelsJson = excluded.allowedModelsJson`)
      .run(memberIds[index], index % 5 === 0 ? 20_000 : null, iso(monthStart),
        index % 7 === 0 ? JSON.stringify(['gpt-image-2']) : null);
  }
  for (const poolKey of poolKeys) {
    db.prepare(`INSERT INTO execution_pools (poolKey, kind, capacity, enabled, mappingSnapshotJson, version, updatedAt)
      VALUES (?, 'remote', 8, 1, '{"protocol":"media-upstream-pool/1"}', 1, ?)`).run(poolKey, iso(monthStart));
  }
  for (let index = 0; index < 5; index++) {
    insertProvider.run(`bench-provider-${index}`, `bench-provider-${index}`, `bench-key-${index}`, `bench-model-${index}`);
  }
  fs.mkdirSync(path.join(root, 'storage', 'bgm'), { recursive: true });
  for (let index = 0; index < BGM_TRACKS; index++) {
    db.prepare(`INSERT INTO final_edit_bgm_tracks (id, relativePath, fileFingerprint, durationUs, format, status, scannedAt)
      VALUES (?, ?, ?, 120000000, 'mp3', 'ready', ?) ON CONFLICT(id) DO NOTHING`)
      .run(`bench-bgm-${index}`, `bgm/bench-${index}.mp3`, `bench-fingerprint-${index}`, iso(monthStart));
    insertScope.run('bgm', `bench-bgm-${index}`, adminId, null, null, 'bgm', `bench-bgm-${index}`, iso(monthStart), iso(monthStart));
    fs.writeFileSync(path.join(root, 'storage', 'bgm', `bench-${index}.mp3`), '');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS creative_canvas_tasks (
    id TEXT PRIMARY KEY,
    providerSnapshot TEXT NOT NULL,
    providerIdentity TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cct_provider_identity
    ON creative_canvas_tasks(providerIdentity) WHERE providerIdentity IS NOT NULL`);
  const insertCanvasTask = db.prepare(
    'INSERT INTO creative_canvas_tasks (id, providerSnapshot, providerIdentity) VALUES (?, ?, ?)',
  );
  for (let index = 0; index < 19; index += 1) {
    const providerIdentity = `bench-canvas-provider-${index}`;
    insertCanvasTask.run(`bench-canvas-${index}`, JSON.stringify({
      providerIdentity: `bench-canvas-provider-${index}`,
      padding: 'x'.repeat(64 * 1024),
    }), providerIdentity);
  }
  for (let index = 0; index < PROJECTS; index++) {
    const id = `bench-project-${String(index).padStart(4, '0')}`;
    const owner = memberIds[index % memberIds.length];
    const createdAt = iso(monthStart - Math.floor(random() * monthSpan * 0.9)
      + (index % 10 === 0 ? monthSpan : 0));
    const namingDate = createdAt.slice(0, 10).replaceAll('-', '');
    // 10% 一键成片项目，覆盖独立制作/成片成本两条读路径。
    insertProject.run(id, `bench-project-${index}`, createdAt, namingDate,
      index % FILM_SHARE === 0 ? 'one_click_film' : 'complex_product', `SPD-${index}`);
    insertScope.run('project', id, owner, null, null, 'project', id, createdAt, createdAt);
    projectIds.push(id);
    projectOwners.push(owner);
  }
})();

// 统一制作任务：真实库里绝大多数尝试都挂在 `execution_media_tasks` 下（`mediaTaskId` 非空），
// 只有一键成片 / 画布这类独立制作才没有统一任务身份。夹具必须还原这个比例，否则
// 「独立制作」分支会被放大成全表相关子查询，量出与真实负载无关的数字。
// 一键成片项目（`index % FILM_SHARE === 0`）刻意不建统一任务，用于覆盖独立制作分支。
const mediaTaskIds = new Map();
db.transaction(() => {
  for (let index = 0; index < PROJECTS; index++) {
    if (index % FILM_SHARE === 0) continue;
    const id = `bench-media-${index}`;
    const createdAt = iso(monthStart + Math.floor(random() * monthSpan * 0.5));
    db.prepare(`INSERT INTO execution_media_tasks (id, taskKey, actorId, scopeType, scopeId, module, taskId,
      unifiedModel, ruleVersion, inputHash, inputSnapshotJson, outputContractJson, sourceType, sourceMetaJson,
      status, createdAt, updatedAt)
      VALUES (?, ?, ?, 'project', ?, 'image', ?, 'image2', 'v1', 'hash', '{}', '{}', 'manual', '{}',
        'succeeded', ?, ?)`)
      .run(id, `bench-media-key-${index}`, projectOwners[index], projectIds[index], `bench-task-${index}`,
        createdAt, createdAt);
    mediaTaskIds.set(index, id);
  }
})();

// 尝试分布（与规格「性能验收口径」一致）：
// - 沿用改前夹具的实际分布：80% 落在本月，其余分散在过去 12 个月；
// - 终结态尝试 `submissionState = 'terminal'`（真实写路径如此），只有少数仍在飞。
const ATTEMPT_BATCH = 1_000;
process.stderr.write('[bench] seeding attempts\n');
for (let start = 0; start < ATTEMPTS; start += ATTEMPT_BATCH) {
  db.transaction(() => {
    for (let index = start; index < Math.min(start + ATTEMPT_BATCH, ATTEMPTS); index++) {
      const projectIndex = index % projectIds.length;
      const projectId = projectIds[projectIndex];
      const actor = index % 3 === 0 ? adminId : projectOwners[projectIndex];
      const moduleKey = MODULES[index % MODULES.length];
      const unifiedModel = MODEL_KEYS[index % MODEL_KEYS.length];
      const inMonth = index % 5 !== 0;
      const createdAtMs = inMonth
        ? monthStart + Math.floor(random() * (monthEnd - monthStart - 60_000)) + 60_000
        : monthStart - Math.floor(random() * monthSpan * HISTORY_MONTHS) - 86_400_000;
      const createdAt = iso(createdAtMs);
      const period = iso(createdAtMs + 8 * 60 * 60 * 1_000).slice(0, 7);
      const operationId = `bench-op-${index}`;
      const attemptId = `bench-attempt-${index}`;
      // 1/11 仍在排队，其余已终结。
      const pending = index % 11 === 0;
      const operationStatus = pending ? 'pending' : index % 17 === 0 ? 'failed' : 'succeeded';
      const submissionState = pending ? 'not_sent' : 'terminal';
      const terminalState = pending ? null : operationStatus === 'failed' ? 'failed' : 'succeeded';
      const costState = index % 29 === 0 ? 'unknown' : 'settled';
      const reservedMinor = 40 + (index % 400);
      const actualMinor = costState === 'settled' ? reservedMinor + (index % 37) : null;
      const providerSnapshot = JSON.stringify({
        model: `bench-model-${index % 6}`, requestModel: `bench-model-${index % 6}`, unifiedModel,
      });
      const pricingSnapshot = index % 13 === 0 ? null
        : JSON.stringify({ coreModelKey: `bench-model-${index % 9}`, currency: 'CNY' });
      // 多数尝试挂在统一制作任务下；只有少数是独立制作（一键成片 / 画布 / 旧记录）。
      const mediaTaskId = mediaTaskIds.get(projectIndex) ?? null;
      insertOperation.run(
        operationId, `key-${index}`, actor, projectId, moduleKey, `task-${index}`, mediaTaskId, attemptId,
        providerSnapshot, JSON.stringify(['bench-pool-0:remote']),
        JSON.stringify({ kind: 'priced', minor: reservedMinor }),
        operationStatus, index + 1, pending ? 'capacity_wait' : null, createdAt, createdAt,
      );
      insertAttempt.run(
        attemptId, operationId, `permit-${index}`, actor, providerSnapshot, pricingSnapshot,
        submissionState, terminalState, iso(createdAtMs + 60_000),
        period, reservedMinor, actualMinor, costState, createdAt, iso(createdAtMs + 120_000),
      );
      if (inMonth) {
        insertReservation.run(
          `bench-res-cost-${index}`, operationId, `permit-${index}`, attemptId, actor, 'cost', 'cost:bench',
          actualMinor === null ? 'held' : 'settled', period, 'CNY', reservedMinor, actualMinor,
          costState, createdAt, actualMinor === null ? null : iso(createdAtMs + 120_000), null, null,
        );
      }
    }
  })();
}

// 并发预留：100,000 条历史已释放（必须一条都不进管理读路径）+ 少量活跃持仓，
// 其中一条是「未知占额已释放但尝试仍在飞」的边界状态。
const ACTIVE_CONCURRENCY = 240;
db.transaction(() => {
  for (let index = 0; index < RELEASED_CONCURRENCY; index++) {
    const releasedAt = iso(Date.parse('2025-06-01T00:00:00.000Z') + index * 1_000);
    insertReservation.run(
      `bench-res-rel-${index}`, null, `bench-permit-rel-${index}`, null, memberIds[index % memberIds.length],
      'concurrency', poolKeys[index % poolKeys.length], 'released', null, null, 1, null, null,
      releasedAt, null, releasedAt, 'released',
    );
  }
  for (let index = 0; index < ACTIVE_CONCURRENCY; index++) {
    const operationIndex = index * 7;
    insertReservation.run(
      `bench-res-active-${index}`, `bench-op-${operationIndex}`, `bench-permit-active-${index}`,
      index % 5 === 0 ? null : `bench-attempt-${operationIndex}`,
      memberIds[index % memberIds.length], 'concurrency', poolKeys[index % poolKeys.length], 'held',
      null, null, null, null, null, iso(monthStart + index * 1_000), null, null, null,
    );
  }
})();

// ── 采样 ────────────────────────────────────────────────────────────────────
const currentPeriod = iso(monthStart + 8 * 60 * 60 * 1_000).slice(0, 7);
assert.equal(db.prepare("SELECT COUNT(*) FROM execution_reservations WHERE kind = 'cost' AND accountingPeriod = ?")
  .pluck().get(currentPeriod), ATTEMPTS - Math.ceil(ATTEMPTS / 5));
process.stderr.write('[bench] fixture ready\n');
if (seedOnly) {
  closeDb();
  process.stdout.write(JSON.stringify({
    members: MEMBERS, projects: PROJECTS, attempts: ATTEMPTS,
    monthAttempts: ATTEMPTS - Math.ceil(ATTEMPTS / 5), monthRange: periods.month,
    releasedConcurrency: RELEASED_CONCURRENCY, activeConcurrency: ACTIVE_CONCURRENCY,
  }) + '\n');
  process.exit(0);
}
function sample(label, run, limitMs) {
  process.stderr.write(`[bench] start ${label}\n`);
  for (let index = 0; index < WARMUP; index++) run();
  const samples = [];
  for (let index = 0; index < SAMPLES; index++) {
    const startedAt = performance.now();
    run();
    samples.push(performance.now() - startedAt);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    label,
    medianMs: Number(median.toFixed(2)),
    p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
    limitMs,
    pass: median <= limitMs,
    samples: samples.map((value) => Number(value.toFixed(2))),
  };
}
async function sampleAsync(label, run, limitMs) {
  process.stderr.write(`[bench] start ${label}\n`);
  for (let index = 0; index < WARMUP; index++) await run();
  const samples = [];
  for (let index = 0; index < SAMPLES; index++) {
    const startedAt = performance.now();
    await run();
    samples.push(performance.now() - startedAt);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    label,
    medianMs: Number(median.toFixed(2)),
    p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
    limitMs,
    pass: median <= limitMs,
    samples: samples.map((value) => Number(value.toFixed(2))),
  };
}

const monthFilters = { from: periods.month.from, to: periods.month.to };


const results = [];
function countPrepared(run, predicate) {
  const original = db.prepare.bind(db);
  let count = 0;
  db.prepare = ((sql) => {
    if (predicate(sql)) count += 1;
    return original(sql);
  });
  try { run(); } finally { db.prepare = original; }
  return count;
}
const selfFilters = { ...monthFilters, actorUserId: adminId };
const selfViewer = { userId: adminId, role: 'admin' };
// Keep the first isolated pool read independent of the larger usage scans.
results.push(sample('readPoolAdminState', () => {
  readPoolAdminState(db, viewer);
}, 9));
results.push(sample('month-team-summary', () => {
  queryTeamUsageSummary(db, viewer, monthFilters, now);
}, 192));
results.push(sample('month-self-summary', () => {
  queryTeamUsageSummary(db, selfViewer, selfFilters, now);
}, 192));
results.push(await sampleAsync('public-resource-candidates', () => listPublicResourceCandidates(db, admin), 50));
results.push(sample('production-tasks-page-1', () => {
  listTeamUsageTasks(db, viewer, monthFilters, { page: 1, pageSize: 25 });
}, 29));
results.push(sample('listTeamMembers', () => {
  listTeamMembers(db, viewer, { now });
}, 47));
results.push(sample('readWorkspaceBadgeCounts', () => {
  readWorkspaceBadgeCounts(db, viewer);
}, 6.8));

let firstModelOptionMs;
{
  const startedAt = performance.now();
  listTeamModelOptions(db);
  firstModelOptionMs = Number((performance.now() - startedAt).toFixed(2));
}
const selfSummaryMemberListCalls = countPrepared(
  () => queryTeamUsageSummary(db, selfViewer, selfFilters, now),
  (sql) => sql.includes('FROM team_users') && sql.includes('WHERE deletedAt IS NULL')
    && sql.includes('mustChangePassword') && sql.includes('ORDER BY employeeId'),
);
checkTeamReadCacheHealth(db, () => {});
const productionSelectionCallsPerViewSwitch = countPrepared(
  () => {
    queryTeamUsageSummary(db, selfViewer, selfFilters, now);
    listTeamUsageTasks(db, selfViewer, selfFilters, { page: 1, pageSize: 25 });
  },
  (sql) => sql.includes('FROM execution_media_tasks t')
    && sql.includes('UNION ALL')
    && sql.includes('execution_attempts a'),
);
results.push(sample('team-model-options-cached', () => {
  listTeamModelOptions(db);
}, 100));
results.push(sample('members-http-get', () => {
  listTeamMembers(db, viewer, { now });
  listTeamModelOptions(db);
}, 100));
results.push(sample('members-ssr-seed', () => {
  listTeamMembers(db, viewer, { now });
  listTeamModelOptions(db);
  db.prepare('SELECT mode, manualDefaultConcurrency, version FROM execution_team_concurrency_policy WHERE id = 1').get();
}, 100));

let breakdown = null;
if (wantBreakdown) {
  breakdown = [
    sample('summary part: totals', () => queryTeamUsageTotals(db, viewer, monthFilters), 192),
    sample('summary part: counts', () => queryTeamUsageCounts(db, viewer, monthFilters), 192),
    sample('summary part: analytics', () => queryTeamUsageAnalytics(db, viewer, monthFilters, now), 192),
    sample('summary part: film cost', () => queryTeamFilmCost(db, viewer, {
      from: monthFilters.from, to: monthFilters.to,
    }), 192),
  ];
}

let plans = null;
if (wantPlans) {
  const plan = (sql, values = []) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((row) => row.detail);
  function profileReads(run) {
    const prepare = db.prepare;
    const statements = [];
    db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      const record = (start, values) => {
        const elapsedMs = performance.now() - start;
        if (elapsedMs < 2) return;
        const details = prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...values).map(row => row.detail);
        statements.push({ elapsedMs: Number(elapsedMs.toFixed(2)), details });
      };
      for (const name of ['get', 'all']) {
        const execute = statement[name];
        statement[name] = function (...values) {
          const started = performance.now();
          const value = execute.apply(this, values);
          record(started, values);
          return value;
        };
      }
      const iterate = statement.iterate;
      statement.iterate = function* (...values) {
        const started = performance.now();
        yield* iterate.apply(this, values);
        record(started, values);
      };
      return statement;
    };
    try { run(); } finally { db.prepare = prepare; }
    return statements;
  }
  plans = {
    attemptsByRange: plan('SELECT COUNT(*) FROM execution_attempts a WHERE a.createdAt >= ? AND a.createdAt < ?',
      [periods.month.from, periods.month.to]),
    attemptsByActorRange: plan('SELECT COUNT(*) FROM execution_attempts a WHERE a.actorId = ? AND a.createdAt >= ? AND a.createdAt < ?',
      [adminId, periods.month.from, periods.month.to]),
    mediaTasksByRange: plan('SELECT COUNT(*) FROM execution_media_tasks t WHERE t.createdAt >= ? AND t.createdAt < ?',
      [periods.month.from, periods.month.to]),
    operationsByScope: plan("SELECT COUNT(*) FROM execution_operations o WHERE o.scopeType = 'project' AND o.scopeId = ?",
      [projectIds[0]]),
    activeConcurrency: plan("SELECT poolKey, COUNT(*) FROM execution_reservations WHERE kind = 'concurrency' AND state = 'held' GROUP BY poolKey"),
    releasedConcurrencyIgnored: plan("SELECT COUNT(*) FROM execution_reservations WHERE kind = 'concurrency' AND state = 'released'"),
    canvasProviderIdentities: plan('SELECT DISTINCT providerIdentity FROM creative_canvas_tasks WHERE providerIdentity IS NOT NULL'),
    memberCostByPeriod: plan("SELECT actorId, SUM(reservedMinor) FROM execution_reservations WHERE kind = 'cost' AND accountingPeriod = ? AND state IN ('held','settled') GROUP BY actorId",
      [currentPeriod]),
    poolRead: profileReads(() => readPoolAdminState(db, viewer)),
    usageSummary: profileReads(() => queryTeamUsageSummary(db, viewer, monthFilters, now)),
    selfSummary: profileReads(() => queryTeamUsageSummary(db, selfViewer, selfFilters, now)),
    taskPage: profileReads(() => listTeamUsageTasks(db, viewer, monthFilters, { page: 1, pageSize: 25 })),
  };
}

const versionRows = {
  execution: db.prepare('SELECT MAX(version) AS version FROM execution_schema_migrations').pluck().get(),
  team: db.prepare('SELECT MAX(version) AS version FROM team_schema_migrations').pluck().get(),
  sqlite: db.prepare('SELECT sqlite_version() AS version').pluck().get(),
};

function measureIndexImpact() {
  const measured = [...EXECUTION_ACTIVE_READ_INDEXES, ...EXECUTION_MEMBER_READ_INDEXES];
  const indexes = db.prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat
    WHERE name IN (${measured.map(() => '?').join(', ')})
    GROUP BY name ORDER BY name`).all(...measured);
  // 触达真实索引维护路径。每轮回滚，保留相同记录与状态分布。
  const operationIds = db.prepare("SELECT id FROM execution_operations WHERE status = 'pending' LIMIT 1000").pluck().all();
  const attemptIds = db.prepare("SELECT id FROM execution_attempts WHERE submissionState = 'not_sent' LIMIT 1000").pluck().all();
  const transition = () => {
    const operation = db.prepare("UPDATE execution_operations SET status = 'succeeded' WHERE id = ?");
    const attempt = db.prepare("UPDATE execution_attempts SET submissionState = 'terminal' WHERE id = ?");
    const started = performance.now();
    db.exec('SAVEPOINT benchmark_transitions');
    try {
      for (const id of operationIds) operation.run(id);
      for (const id of attemptIds) attempt.run(id);
      return performance.now() - started;
    } finally {
      db.exec('ROLLBACK TO benchmark_transitions; RELEASE benchmark_transitions');
    }
  };
  const withIndexesMs = Array.from({ length: 5 }, transition);
  for (const name of measured) db.exec(`DROP INDEX ${name}`);
  return {
    indexes, operationTransitions: operationIds.length, attemptTransitions: attemptIds.length,
    withIndexesMs, withoutIndexesMs: Array.from({ length: 5 }, transition),
  };
}

const report = {
  generatedAt: new Date().toISOString(),
  fixture: {
    members: MEMBERS, projects: PROJECTS, attempts: ATTEMPTS,
    releasedConcurrency: RELEASED_CONCURRENCY, activeConcurrency: ACTIVE_CONCURRENCY,
    pools: POOLS, bgm: BGM_TRACKS,
    monthRange: periods.month, monthAttempts: ATTEMPTS - Math.ceil(ATTEMPTS / 5), inFlightShare: '1/11 queued',
  },
  environment: {
    node: process.versions.node, sqlite: versionRows.sqlite,
    executionSchema: versionRows.execution, teamSchema: versionRows.team,
  },
  warmup: WARMUP, samples: SAMPLES,
  firstModelOptionMs,
  selfSummaryMemberListCalls,
  productionSelectionCallsPerViewSwitch,
  results,
  ...(breakdown ? { breakdown } : {}),
  ...(plans ? { plans } : {}),
  ...(wantIndexImpact ? { indexImpact: measureIndexImpact() } : {}),
};

closeDb();
if (process.env.BENCH_RESULT_PATH) {
  const resultPath = path.resolve(process.env.BENCH_RESULT_PATH);
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify(report, null, 2) + '\n');
}
if (jsonOnly) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  const lines = [
    '# admin console acceleration baseline',
    '',
    `fixture: ${MEMBERS} members / ${PROJECTS} projects / ${ATTEMPTS} attempts / `
      + `${RELEASED_CONCURRENCY} released concurrency reservations / ${ACTIVE_CONCURRENCY} active / `
      + `${POOLS} pools / ${BGM_TRACKS} bgm tracks`,
    `env: Node ${report.environment.node} / SQLite ${report.environment.sqlite} / `
      + `execution v${report.environment.executionSchema} / team v${report.environment.teamSchema}`,
    `sampling: ${WARMUP} warmups then ${SAMPLES} samples, median reported`,
    '',
    '| measure | median ms | p95 ms | limit ms | pass |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((row) => `| ${row.label} | ${row.medianMs} | ${row.p95Ms} | ${row.limitMs} | ${row.pass ? 'yes' : 'no'} |`),
    '',
    `first model options build: ${firstModelOptionMs} ms (cache miss)`,
    `self summary full-member list queries: ${selfSummaryMemberListCalls}`,
    `production selection executions per self view switch: ${productionSelectionCallsPerViewSwitch}`,
  ];
  if (breakdown) {
    lines.push('', '## summary breakdown');
    for (const row of breakdown) lines.push(`- ${row.label}: ${row.medianMs} ms (p95 ${row.p95Ms})`);
  }
  if (plans) {
    lines.push('', '## query plans');
    for (const [name, details] of Object.entries(plans)) {
      lines.push(`- ${name}: ${typeof details[0] === 'string' ? details.join(' | ') : JSON.stringify(details)}`);
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
}
if (results.some(row => !row.pass)) process.exitCode = 1;
