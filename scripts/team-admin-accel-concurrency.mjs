/** 07 号票生产并发验收。先运行 npm run build。 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const exec = promisify(execFile);
const intervalMs = 20;
const summaryCount = 30;
const lightEndpoint = '/api/team/auth/session';
const password = randomUUID() + 'Aa!9';

function lightWindow(read) {
  const started = performance.now();
  const pending = [];
  function issue() {
    const startMs = performance.now() - started;
    pending.push(read().then(() => {
      const endMs = performance.now() - started;
      return { startMs, endMs, elapsedMs: endMs - startMs };
    }, error => ({ startMs, error })));
  }
  issue();
  let deadline = started + intervalMs;
  let timer;
  // Anchor each request to its own deadline. Windows timer rounding otherwise
  // drifts across the window even when all light requests run independently.
  function schedule() {
    timer = setTimeout(() => {
      issue();
      deadline += intervalMs;
      schedule();
    }, Math.max(0, deadline - performance.now()));
  }
  schedule();
  return {
    elapsed: () => performance.now() - started,
    async stop() {
      clearTimeout(timer);
      const windowMs = performance.now() - started;
      const samples = await Promise.all(pending);
      for (const sample of samples) if (sample.error) throw sample.error;
      return { windowMs, samples };
    },
  };
}

function p95(durations) {
  assert.ok(durations.length);
  return [...durations].sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
}

const result = await withLocalService(async ({ origin, root, env, eventLoop, openDb }) => {
  // 服务先完成启动恢复，再写入用于读侧压测的合成执行记录。
  const { stdout } = await exec(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    'scripts/team-admin-accel-benchmark.mjs', '--seed-only'], {
    env: { ...env, TEMP: path.dirname(root), TMP: path.dirname(root), TEAM_ADMIN_ACCEL_FIXTURE_PASSWORD: password },
    timeout: 600_000, windowsHide: true,
  });
  const fixture = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  console.log('并发夹具已就绪', fixture);
  const api = createUiAcceptanceApi(origin);
  const admin = await api.login('0000', password);
  const employee = await api.login('0001', '0001-accel-password');
  const db = openDb();
  const sqlite = db.prepare('SELECT sqlite_version()').pluck().get();
  db.close();

  async function readLight() {
    const response = await api.raw(employee, lightEndpoint);
    assert.equal(response.status, 200, '轻接口应全程保持已鉴权');
    assert.equal((await response.json()).authenticated, true);
  }
  const params = new URLSearchParams({
    period: 'month', scope: 'team', section: 'summary', from: fixture.monthRange.from, to: fixture.monthRange.to,
  });
  async function readSummary() {
    const summary = await api.json(admin, '/api/team/usage?' + params);
    assert.equal(summary.scope, 'team');
    assert.equal(summary.section, 'summary');
    assert.equal(summary.attemptCount, fixture.monthAttempts, '摘要刷新必须覆盖完整账期夹具');
  }

  async function readMembers() {
    const started = performance.now();
    const members = await api.json(admin, '/api/team/members');
    assert.equal(members.items.length, fixture.members);
    assert.ok(members.modelOptions.length);
    return performance.now() - started;
  }
  const coldMembersMs = await readMembers();
  for (let index = 1; index < 3; index++) await readMembers();
  const memberGetSamples = [];
  for (let index = 0; index < summaryCount; index++) memberGetSamples.push(await readMembers());
  const sortedMemberGet = [...memberGetSamples].sort((a, b) => a - b);
  const middle = sortedMemberGet.length / 2;
  const membersGetMedianMs = (sortedMemberGet[middle - 1] + sortedMemberGet[middle]) / 2;

  await readLight();
  const warmups = [];
  for (let index = 0; index < 3; index++) {
    const start = performance.now();
    await readSummary();
    warmups.push(performance.now() - start);
  }
  // 先采空载。按预热耗时留足窗口，分析时裁到与实际负载相同的时长。
  await eventLoop('start');
  const idle = lightWindow(readLight);
  await sleep(Math.max(2_000, Math.ceil(Math.max(...warmups) * summaryCount * 1.5)));
  const idleWindow = await idle.stop();
  const idleEventLoop = await eventLoop('stop');

  await eventLoop('start');
  // 确保服务端 10 ms 计时器在首个摘要到达前完成初始化。
  await sleep(30);
  const load = lightWindow(readLight);
  const summaries = [];
  let loadWindow;
  try {
    for (let index = 0; index < summaryCount; index++) {
      const startMs = load.elapsed();
      await readSummary();
      summaries.push({ startMs, endMs: load.elapsed() });
    }
  } finally {
    loadWindow = await load.stop();
  }
  // 允许跨过最后一个摘要的计时器回调写入直方图。
  await sleep(20);
  const loadEventLoop = await eventLoop('stop');
  assert.ok(idleWindow.windowMs >= loadWindow.windowMs, '空载窗口未覆盖负载时长');
  assert.ok(loadEventLoop.samples > 0, '须从服务进程读取事件循环样本');
  const idleSamples = idleWindow.samples.filter(sample => sample.startMs < loadWindow.windowMs);
  const overlapped = loadWindow.samples.filter(sample => summaries.some(summary =>
    sample.startMs < summary.endMs && sample.endMs > summary.startMs)).length;
  assert.ok(overlapped > 0, '轻接口与摘要请求必须重叠');
  const idleP95Ms = p95(idleSamples.map(sample => sample.elapsedMs));
  const loadP95Ms = p95(loadWindow.samples.map(sample => sample.elapsedMs));
  return {
    fixture, environment: { node: process.versions.node, sqlite, platform: process.platform, cpu: os.cpus()[0]?.model },
    lightEndpoint, intervalMs, eventLoopResolutionMs: 10,
    idle: { windowMs: loadWindow.windowMs, collectedWindowMs: idleWindow.windowMs,
      samples: idleSamples, p95Ms: idleP95Ms, eventLoop: idleEventLoop },
    load: { ...loadWindow, summaries, overlapped, p95Ms: loadP95Ms, eventLoop: loadEventLoop },
    p95DeltaMs: loadP95Ms - idleP95Ms,
    membersGet: { coldMs: coldMembersMs, medianMs: membersGetMedianMs, p95Ms: p95(memberGetSamples), samples: memberGetSamples },
  };
}, { monitorEventLoop: true });

const out = process.env.TEAM_ADMIN_ACCEL_EVIDENCE_DIR;
if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'concurrency.json'), JSON.stringify(result, null, 2) + '\n');
}
console.log(JSON.stringify({
  idle: { count: result.idle.samples.length, p95Ms: result.idle.p95Ms },
  load: { count: result.load.samples.length, p95Ms: result.load.p95Ms, overlapped: result.load.overlapped },
  p95DeltaMs: result.p95DeltaMs, eventLoopMaxMs: result.load.eventLoop.maxMs,
  membersGetMedianMs: result.membersGet.medianMs,
}));
assert.ok(result.membersGet.medianMs <= 100, '完整成员 GET 中位数超过 100 ms');
assert.ok(result.p95DeltaMs <= 200, `轻接口 p95 增量 ${result.p95DeltaMs.toFixed(2)} ms > 200 ms`);
assert.ok(result.load.eventLoop.maxMs <= 250, `服务事件循环最大延迟 ${result.load.eventLoop.maxMs.toFixed(2)} ms > 250 ms`);
