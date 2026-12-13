// node scripts/team-read-turn.test.ts
// A busy read burst must leave event-loop turns for actual static/gzip I/O.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  flushTeamReadTurnDiagnostics,
  TEAM_READ_TURN_STARVATION_LIMIT,
  waitForTeamReadTurn,
} from '../lib/team-service/read-turn.ts';
import { teamRoutePolicy } from '../lib/team-service/route-policy.ts';

const require = createRequire(import.meta.url);
const compression = require('next/dist/compiled/compression');
const { serveStatic } = require('next/dist/server/serve-static');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-read-turn-'));
const file = path.join(root, 'fixture.js');
const content = Buffer.from(Array.from({ length: 20000 }, (_, i) => `export const item${i} = ${i};`).join('\n'));
fs.writeFileSync(file, content);
let active = true;
let completed = 0;
const server = http.createServer(async (request, response) => {
  if (request.url === '/api/read') {
    await waitForTeamReadTurn();
    // The production calls are synchronous SQLite projections. A fixed CPU slice
    // reproduces their event-loop occupancy without hardware-dependent SQL timing.
    const deadline = performance.now() + 10;
    while (performance.now() < deadline) { /* synchronous read work */ }
    response.end('current');
    return;
  }
  compression()(request, response, () => {
    void serveStatic(request, response, file).catch((error: Error) => response.destroy(error));
  });
});
let clients: Array<Promise<void>> = [];
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  clients = Array.from({ length: 24 }, async () => {
    while (active) {
      const response = await fetch(`${base}/api/read`);
      assert.equal(await response.text(), 'current');
      completed++;
    }
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  const start = performance.now();
  const response = await fetch(`${base}/fixture.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);
  const durationMs = performance.now() - start;
  active = false;
  await Promise.all(clients);
  assert.ok(completed >= 24, 'Real read traffic must overlap the static response');
  assert.ok(durationMs < 2500, `Busy reads starved static/gzip I/O for ${durationMs.toFixed(1)} ms`);
  console.log(`PASS: compressed script completed during 24 busy readers in ${durationMs.toFixed(1)} ms`);

  const owners = new AsyncLocalStorage<string>();
  const canceled = new AbortController();
  const order: number[] = [];
  const turns = Array.from({ length: 8 }, (_, i) => owners.run(`employee-${i}`, async () => {
    const admitted = await waitForTeamReadTurn(i === 3 ? canceled.signal : undefined);
    assert.equal(owners.getStore(), `employee-${i}`, 'Queue must preserve the awaiting request context');
    if (admitted) order.push(i);
    else assert.equal(i, 3);
    return admitted;
  }));
  canceled.abort();
  const admitted = await Promise.all(turns);
  assert.equal(admitted[3], false, 'Abort before entry must remove queued work');
  assert.deepEqual(order, [0, 1, 2, 4, 5, 6, 7], 'Live readers retain FIFO order');
  assert.equal(await waitForTeamReadTurn(canceled.signal), false);
  console.log('PASS: queued cancellation, FIFO order and independent employee contexts');

  // 异步读取已交给后台线程时，多个轻量入口可以共享一轮。
  // 真正的同步重活仍必须尽快让出事件循环，不能让静态文件和 Range 饿死。
  async function admittedBeforeIo(costMs: number) {
    let admitted = 0;
    const requests = Array.from({ length: 12 }, async () => {
      if (!await waitForTeamReadTurn()) return;
      admitted++;
      const until = performance.now() + costMs;
      while (performance.now() < until) { /* simulated foreground work */ }
    });
    const firstTurn = await new Promise<number>(resolve => setImmediate(() => resolve(admitted)));
    await Promise.all(requests);
    assert.equal(admitted, 12);
    return firstTurn;
  }
  const cheap = await admittedBeforeIo(0);
  assert.ok(cheap > 1 && cheap <= 4, `最先一轮放行了 ${cheap} 个快速请求`);
  assert.equal(await admittedBeforeIo(10), 1);

  assert.equal(
    teamRoutePolicy('/api/team/workspace-counts', 'GET').readPriority,
    'lightweight',
    'sidebar badges must use the lightweight read tier',
  );
  assert.equal(
    teamRoutePolicy('/api/images/[...path]', 'GET').readPriority,
    'lightweight',
    'preview thumbnail reads must use the lightweight read tier',
  );
  assert.equal(
    teamRoutePolicy('/api/canvas/assets/[assetId]', 'GET').readPriority,
    'lightweight',
    'canvas asset thumbnail responses must use the lightweight read tier',
  );
  assert.equal(
    teamRoutePolicy('/api/team/usage', 'GET').readPriority,
    'heavy',
    'aggregate reports must remain in the heavy read tier',
  );

  // Isolate the priority assertions from the busy-reader measurements above.
  flushTeamReadTurnDiagnostics();
  const priorityOrder: string[] = [];
  for (const route of ['/api/batch-production/readiness', '/api/final-edit/capabilities',
    '/api/batch-production/batches/[id]/outputs/[planId]/arrangement']) {
    assert.equal(teamRoutePolicy(route, 'GET').readPriority, 'lightweight',
      '检查成片的就绪标记、能力和单张成片时间线不应排在大范围统计之后');
  }
  for (const route of ['/api/team/tasks', '/api/team/console/overview', '/api/batch-production/batches/[id]/workspace']) {
    assert.equal(teamRoutePolicy(route, 'GET').readPriority, 'heavy', '聚合读取仍应排队');
  }
  const heavy = [0, 1, 2].map(index => waitForTeamReadTurn({
    category: 'resource',
    priority: 'heavy',
  }).then(admitted => {
    assert.equal(admitted, true);
    priorityOrder.push(`heavy-${index}`);
  }));
  const light = waitForTeamReadTurn({
    category: 'authenticated',
    priority: 'lightweight',
  }).then(admitted => {
    assert.equal(admitted, true);
    priorityOrder.push('light');
  });
  await Promise.all([...heavy, light]);
  assert.equal(priorityOrder[0], 'light', 'a newly queued lightweight read must pass in the next turn');
  assert.deepEqual(priorityOrder.slice(1), ['heavy-0', 'heavy-1', 'heavy-2'], 'heavy reads retain FIFO order');

  let turn = 0;
  let heavyTurn = -1;
  let stopLightPump = false;
  const starvation = waitForTeamReadTurn({
    category: 'admin',
    priority: 'heavy',
  }).then(admitted => {
    assert.equal(admitted, true);
    heavyTurn = turn;
    stopLightPump = true;
  });
  const pumpLight = (): Promise<void> => {
    if (stopLightPump) return Promise.resolve();
    return waitForTeamReadTurn({
      category: 'authenticated',
      priority: 'lightweight',
    }).then(admitted => {
      assert.equal(admitted, true);
      turn += 1;
      return pumpLight();
    });
  };
  const lightPump = pumpLight();
  await starvation;
  await lightPump;
  assert.ok(
    heavyTurn >= 0 && heavyTurn < TEAM_READ_TURN_STARVATION_LIMIT,
    `continuous lightweight reads must admit a heavy read within ${TEAM_READ_TURN_STARVATION_LIMIT} turns`,
  );

  const diagnosticLines: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => {
    diagnosticLines.push(args.map(value => String(value)).join(' '));
  };
  let diagnostics: ReturnType<typeof flushTeamReadTurnDiagnostics>;
  try {
    diagnostics = flushTeamReadTurnDiagnostics();
  } finally {
    console.info = originalInfo;
  }
  const heavyResource = diagnostics.find(entry =>
    entry.category === 'resource' && entry.priority === 'heavy');
  assert.ok(heavyResource, 'read queue diagnostics must aggregate waits by route category and priority');
  assert.ok(heavyResource.count >= 3);
  assert.ok(heavyResource.maxWaitMs >= 0);
  assert.ok(
    diagnosticLines.some(line => line.startsWith('[team-read-turn] ')
      && line.includes('"category":"resource"')
      && line.includes('"priority":"heavy"')),
    'aggregated read queue waits must be written to the existing diagnostic output',
  );
  assert.equal(
    diagnosticLines.some(line => /employee-|userId|routeId|userName/.test(line)),
    false,
    'read queue diagnostics must not include user or resource identifiers',
  );
  console.log('PASS: lightweight priority, bounded heavy starvation and sanitized queue diagnostics');
} finally {
  active = false;
  await Promise.allSettled(clients);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
}
