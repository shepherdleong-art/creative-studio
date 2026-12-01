import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as benchmark from './team-page-speed.benchmark.mjs';

const script = new URL('./team-page-speed.benchmark.mjs', import.meta.url);

test('the command requires an explicit mode before starting a benchmark', () => {
  const run = spawnSync(process.execPath, [fileURLToPath(script)], { encoding: 'utf8' });
  if (run.error) throw run.error;
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--mode=local.*--mode=remote-readonly/);
});

test('unverified versions and missing credentials never contact a deployment', async () => {
  assert.equal((await benchmark.runRemoteObservation({ BENCH_DEPLOYED_REVISION: 'unknown' })).status, 'skipped');
  assert.match((await benchmark.runRemoteObservation({
    BENCH_DEPLOYED_REVISION: 'b2419bf931d88db4fbc23a7e8f0d902ea1659001',
  })).reason, /凭据/);
});

test('prohibited requests and redirect destinations never reach the receiving server', async () => {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push(request.method + ' ' + request.url);
    response.writeHead(302, { Location: 'http://localhost:' + server.address().port + '/api/team/auth/session' }).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = benchmark.remoteRequest(origin);
  try {
    await assert.rejects(request('/api/projects'), /护栏/);
    await assert.rejects(request('/api/team/auth/session?unknown=1'), /护栏/);
    await assert.rejects(request('/api/team/auth/session?'), /护栏/);
    await assert.rejects(request('/api/team/auth/foo/../session'), /护栏/);
    await assert.rejects(request('/api/team/auth/session', { method: 'POST' }), /护栏/);
    await assert.rejects(request('http://localhost:' + server.address().port + '/api/team/auth/session'), /护栏/);
    assert.deepEqual(hits, []);
    await assert.rejects(request('/api/team/health/live'), /重定向/);
    assert.deepEqual(hits, ['GET /api/team/health/live']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('the report uses nearest-rank percentiles, keeps slow samples, and leaves absent timings null', () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({ status: 'measured', durationMs: index + 31 }));
  samples.push({ status: 'invalid', reason: 'missing business marker' });
  assert.deepEqual(benchmark.summarizeSamples(samples, 20), {
    count: 20, invalid: 1, complete: false, p50Ms: 40, p95Ms: 49, maxMs: 50,
    p50TransferBytes: null, p95TransferBytes: null, maxTransferBytes: null,
  });
  assert.equal(benchmark.summarizeSamples([], 20).p50Ms, null);
});

test('report creation strips authentication data and deployment addresses and never overwrites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-speed-report-test-'));
  try {
    const out = path.join(dir, 'report.json');
    const redactions = ['https://team.example.internal:443', 'employee-007', 'fake-password'];
    const commit = benchmark.reserveReport(out);
    commit({ note: 'https://team.example.internal:443 / employee-007 / fake-password',
      cookie: 'cookie-bits', raw: 'creative_studio_team_csrf_local=csrf-bits' }, redactions);
    assert.throws(() => benchmark.reserveReport(out), { code: 'EEXIST' });
    assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /example\.internal|employee-007|fake-password|cookie-bits|csrf-bits/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
