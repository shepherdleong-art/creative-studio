// Local comparison uses an existing production build and always collects 20
// samples per timing series. BENCH_SMOKE=1 or panels is diagnostic only.
// For a separate build, set TEAM_ACCEPTANCE_STANDALONE_DIR and BENCH_SOURCE_COMMIT.
// Remote-readonly requires the operator-verified BENCH_DEPLOYED_REVISION,
// BENCH_ORIGIN, BENCH_ADMIN_EMPLOYEE_ID and BENCH_ADMIN_PASSWORD.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { percentile, redactEvidence } from './team-server/acceptance-lib.mjs';
import { runRemoteObservation } from './team-server/page-speed-remote.mjs';

export { remoteRequest, runRemoteObservation } from './team-server/page-speed-remote.mjs';

const modes = ['local', 'remote-readonly'];
export const minimumSamples = 20;
export const criteria = {
  warmMaxMs: 50,
  routeDelayMs: 200,
  coldP50MsRatio: 0.9,
  coldTransferBytesRatio: 0.9,
  coldP95MsRatio: 1.1,
  coldImprovementPages: ['employee-home', 'projects'],
};

export function benchmarkOptions(args) {
  const { values } = parseArgs({ args, options: {
    mode: { type: 'string' },
    out: { type: 'string' },
  } });
  if (!modes.includes(values.mode)) throw new Error('显式指定 --mode=local 或 --mode=remote-readonly');
  if (!values.out) throw new Error('指定 --out <独立报告路径>');
  return { mode: values.mode, out: path.resolve(values.out) };
}

export function summarizeSamples(samples, min = minimumSamples) {
  const measured = samples.filter(sample => sample.status === 'measured' && Number.isFinite(sample.durationMs));
  const durations = measured.map(sample => sample.durationMs);
  const bytes = measured.map(sample => sample.transferBytes).filter(Number.isFinite);
  return {
    count: measured.length,
    invalid: samples.length - measured.length,
    complete: measured.length >= min && measured.length === samples.length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    maxMs: percentile(durations, 1),
    p50TransferBytes: percentile(bytes, 0.5),
    p95TransferBytes: percentile(bytes, 0.95),
    maxTransferBytes: percentile(bytes, 1),
  };
}

export function reserveReport(out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'wx', 0o600);
  return (report, secrets = []) => {
    const redact = (value) => {
      if (typeof value === 'string') return [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)
        .reduce((current, secret) => current.replaceAll(secret, '[redacted]'), value)
        .replace(/(?:__Host-team_(?:session|csrf)|creative_studio_team_(?:session|csrf)_local|x-csrf-token)[=:]\s*[^\s;]+/gi, '[redacted-cookie]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]');
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
      return value;
    };
    try {
      fs.writeFileSync(fd, JSON.stringify(redact(redactEvidence(report)), null, 2) + '\n');
    } finally { fs.closeSync(fd); }
  };
}

function businessSnapshot(openDb) {
  const db = openDb();
  try {
    return db.transaction(() => {
      const categories = {
        projects: /^(projects|image_assets|shot_sets|shots|scene_references|team_resource_scopes|team_files)$/,
        models: /^(providers|video_providers|script_providers|final_edit_tts_providers|team_model.*)$/,
        usage: /^(usage_ledger|execution_attempts|execution_permits)$/,
        tasks: /^(jobs|video_jobs|script_studio_tasks|execution_operations|batch_tasks|batch_task_attempts|.*queue.*)$/,
        mixcut: /^final_edit_.*/,
      };
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
      return Object.fromEntries(Object.entries(categories).map(([category, pattern]) => {
        const state = Object.fromEntries(tables.filter(table => pattern.test(table)).map(table => [
          table, db.prepare('SELECT * FROM "' + table.replaceAll('"', '""') + '" ORDER BY rowid').all(),
        ]));
        return [category, { tables: Object.keys(state),
          digest: createHash('sha256').update(JSON.stringify(state, (_key, value) => typeof value === 'bigint' ? String(value) : value)).digest('hex') }];
      }));
    })();
  } finally { db.close(); }
}

async function rehearseRemote(report, service, admin, sourceCommit) {
  const before = businessSnapshot(service.openDb);
  const observed = await runRemoteObservation({
    BENCH_DEPLOYED_REVISION: sourceCommit,
    BENCH_ORIGIN: service.origin,
    BENCH_ADMIN_EMPLOYEE_ID: admin.id,
    BENCH_ADMIN_PASSWORD: admin.password,
  });
  const after = businessSnapshot(service.openDb);
  const unchanged = JSON.stringify(before) === JSON.stringify(after);
  report.readOnlyRehearsal = { ...observed, before, after, unchanged,
    authSessionAndAuditMayChange: true };
  if (!unchanged || observed.status === 'incomplete') {
    throw new Error('只读演练未完成或业务状态发生变更');
  }
}

async function localBenchmark(report, secrets) {
  const { withLocalService, prepareFixtures, fixtureSeed } = await import('./team-server/page-speed-fixtures.mjs');
  const { createUiAcceptanceApi } = await import('./team-server/ui-acceptance-fixtures.mjs');
  const { seedActiveFixtures } = await import('./team-server/page-speed-active-fixtures.mjs');
  const { measureLocal, viewport } = await import('./team-server/page-speed-browser.mjs');
  const { chromium } = await import('@playwright/test');
  const smoke = process.env.BENCH_SMOKE;
  const sampleCount = ['1', 'panels'].includes(smoke) ? 1 : minimumSamples;
  const sourceCommit = process.env.BENCH_SOURCE_COMMIT ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('BENCH_SOURCE_COMMIT 须提供完整的 Git 提交 SHA');
  if (process.env.TEAM_ACCEPTANCE_STANDALONE_DIR && !process.env.BENCH_SOURCE_COMMIT) {
    throw new Error('指定独立生产目录时须提供该构建对应的 BENCH_SOURCE_COMMIT');
  }
  Object.assign(report, { sampleCount, sourceCommit, seed: fixtureSeed, viewport,
    platform: { os: os.platform(), arch: os.arch(), release: os.release(), node: process.version },
    network: { routeDelaysMs: [0, criteria.routeDelayMs], offline: true, browserHttpCache: 'disabled-by-request-routing' },
    isolatedDataRoot: true, realPaidProviderCalls: 0,
  });
  await withLocalService(async service => {
    report.buildId = service.buildId;
    console.log('隔离生产服务已就绪，正在造固定样本');
    const fixtures = await prepareFixtures(service, secrets);
    report.fixture = { projects: fixtures.projectCount, historyJobs: fixtures.historyCount, media: fixtures.media, imagePreprocessEnabled: false };
    await rehearseRemote(report, service, fixtures.admin, sourceCommit);
    console.log('只读隔离演练结束，正在验证活跃任务夹具');
    fixtures.active = await seedActiveFixtures({
      api: createUiAcceptanceApi(service.origin), employeeSession: fixtures.employeeSession, employeeId: fixtures.employee.id,
      openDatabase: service.openDb, projectA: fixtures.a, projectB: fixtures.b, mixcut: fixtures.mixcut,
      provider: fixtures.provider, env: service.env, root: service.root,
    });
    console.log('活跃任务夹具已验证，启动 Chromium');
    const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
    try {
      report.browser = { engine: 'chromium', version: browser.version(), headless: true, deviceScaleFactor: 1, colorScheme: 'light' };
      const add = (kind, id, sample) => {
        const series = (report.scenarios[kind] ??= {})[id] ??= { samples: [] };
        series.samples.push(sample);
        const expected = kind === 'panels' || kind === 'routing' ? 1 : sampleCount;
        if (series.samples.length === expected) console.log(kind + ' ' + id + ' ' + series.samples.filter(item => item.status === 'measured' || item.status === 'verified').length + '/' + expected);
      };
      await measureLocal({ browser, service, fixtures, sampleCount, add, delayMs: criteria.routeDelayMs, panelsOnly: smoke === 'panels' });
    } finally { await browser.close(); }
  });
  report.cleanup = { isolatedServiceStopped: true, temporaryDataRootRemoved: true };
  for (const kind of ['cold', 'warm', 'warm-200ms']) {
    for (const scenario of Object.values(report.scenarios[kind] ?? {})) {
      scenario.summary = summarizeSamples(scenario.samples);
      if (kind !== 'cold') {
        scenario.observedUnder50Ms = scenario.summary.complete && scenario.samples.every(sample => sample.durationMs <= 50
          && sample.blankFrames === 0 && sample.spinnerFrames === 0 && sample.wrongProjectFrames === 0);
      }
    }
  }
  const realLinks = ['home-to-projects', 'list-to-b', 'b-to-a-via-list', 'list-to-a', 'a-to-home', 'return-overview'];
  const delayed = realLinks.flatMap(id => report.scenarios['warm-200ms']?.[id]?.samples ?? []);
  report.delayedRouteVerified = delayed.some(sample => sample.routeRequests > 0 && sample.routeDelays?.some(delay => delay.responseHeld
    && (delay.kind === 'rsc' || delay.kind === 'document')));
  report.status = sampleCount === minimumSamples && report.delayedRouteVerified
    && Object.entries({ cold: 4, warm: 16, 'warm-200ms': 16 }).every(([kind, count]) => {
      const rows = Object.values(report.scenarios[kind] ?? {});
      return rows.length === count && rows.every(series => series.summary.complete);
    })
    && Object.entries({ routing: 2, panels: 11 }).every(([kind, count]) => {
      const rows = Object.values(report.scenarios[kind] ?? {});
      return rows.length === count && rows.every(series => series.samples.every(sample => sample.status === 'verified'));
    })
    ? 'complete' : 'incomplete';
}

async function main() {
  const { mode, out } = benchmarkOptions(process.argv.slice(2));
  const write = reserveReport(out);
  const report = { schemaVersion: 1, mode, startedAt: new Date().toISOString(), criteria, scenarios: {}, status: 'incomplete' };
  const secrets = [];
  try {
    if (mode === 'local') await localBenchmark(report, secrets);
    else {
      secrets.push(process.env.BENCH_ORIGIN, process.env.BENCH_ADMIN_EMPLOYEE_ID, process.env.BENCH_ADMIN_PASSWORD);
      Object.assign(report, await runRemoteObservation(process.env));
    }
  } catch (error) {
    report.error = String(error?.message ?? error).slice(0, 3500);
    console.error('基准运行中断，错误已写入脱敏报告');
  } finally {
    report.finishedAt = new Date().toISOString();
    write(report, secrets);
  }
  console.log('报告 ' + path.basename(out) + ' ' + report.status);
  if (report.status === 'incomplete' && (report.error || !['1', 'panels'].includes(process.env.BENCH_SMOKE))) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => {
    console.error(error.code === 'EEXIST' ? '目标报告已存在' : error.message);
    process.exitCode = 1;
  });
}
