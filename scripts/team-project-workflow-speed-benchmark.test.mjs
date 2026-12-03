import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import * as benchmark from './team-project-workflow-speed-benchmark.mjs';

test('CLI defaults freeze both network conditions and require at least 20 samples', () => {
  const options = benchmark.benchmarkOptions([
    '--mode', 'before',
    '--out', path.join(os.tmpdir(), 'project-workflow-before.json'),
  ]);
  assert.equal(options.mode, 'before');
  assert.equal(options.samples, 20);
  assert.deepEqual(options.delayMs, [0, 200]);

  assert.throws(
    () => benchmark.benchmarkOptions([
      '--mode', 'before',
      '--out', path.join(os.tmpdir(), 'project-workflow-before.json'),
      '--samples', '19',
    ]),
    /至少 20/,
  );
  assert.deepEqual(benchmark.routeDelayValues('0,200'), [0, 200]);
  assert.throws(() => benchmark.routeDelayValues('0,abc'), /延迟/);
  const cacheOptions = benchmark.benchmarkOptions([
    '--mode', 'after', '--out', 'packaging.json', '--scenario', 'packaging-ready', '--packaging-cache',
  ]);
  assert.equal(cacheOptions.scenario, 'packaging-ready');
  assert.equal(cacheOptions.packagingCache, true);
  assert.throws(() => benchmark.benchmarkOptions([
    '--mode', 'after', '--out', 'packaging.json', '--packaging-cache',
  ]), /需要 --scenario packaging-ready/);
});

test('report summaries use nearest-rank statistics and preserve request, byte, cache and process evidence', () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    status: 'measured',
    durationMs: 101 + index,
    mediaReadyMs: 151 + index,
    requestCount: index + 1,
    transferBytes: (index + 1) * 1000,
    mediaBytes: (index + 1) * 400,
    status200: index % 2,
    status304: index % 2 ? 0 : 1,
    ffmpegCalls: index % 3,
    ffprobeCalls: index % 4,
  }));
  samples.push({ status: 'invalid', durationMs: null, reason: '空白封面' });

  const summary = benchmark.summarizeSamples(samples, 20);
  assert.equal(summary.count, 20);
  assert.equal(summary.invalid, 1);
  assert.equal(summary.complete, false);
  assert.equal(summary.p50Ms, 110);
  assert.equal(summary.p95Ms, 119);
  assert.equal(summary.maxMs, 120);
  assert.equal(summary.p50MediaReadyMs, 160);
  assert.equal(summary.p95TransferBytes, 19000);
  assert.equal(summary.totalStatus304, 10);
  assert.equal(summary.totalFfmpegCalls, 19);
  assert.equal(summary.totalFfprobeCalls, 30);
  assert.equal(benchmark.summarizeSamples([], 20).p50Ms, null);
});

test('invalid, blank, broken and HTTP-error samples cannot be counted as measured', () => {
  const valid = { status: 'measured', durationMs: 12, blankFrames: 0, responseErrors: 0, brokenMedia: 0 };
  assert.equal(benchmark.isCountableSample(valid), true);
  assert.equal(benchmark.isCountableSample({ ...valid, status: 'invalid' }), false);
  assert.equal(benchmark.isCountableSample({ ...valid, blankCover: true }), false);
  assert.equal(benchmark.isCountableSample({ ...valid, blankPage: true }), false);
  assert.equal(benchmark.isCountableSample({ ...valid, responseErrors: 1 }), false);
  assert.equal(benchmark.isCountableSample({ ...valid, brokenMedia: 1 }), false);
  assert.equal(benchmark.isCountableSample({ ...valid, durationMs: null }), false);
});

test('a return sample counts canceled requests against the zero-request requirement', () => {
  const ready = { status: 'measured', durationMs: 50, requestCount: 0, blankFrames: 0, spinnerFrames: 0 };
  assert.equal(benchmark.mixcutReturnFailure(ready), null);
  assert.match(benchmark.mixcutReturnFailure({
    ...ready, requestCount: 1, responseErrors: 0,
    requests: [{ failed: true, bodyBytes: 0, failureReason: 'net::ERR_ABORTED' }],
  }), /1 个请求/);
  assert.match(benchmark.mixcutReturnFailure({ ...ready, spinnerFrames: 1 }), /转圈/);
  assert.match(benchmark.mixcutReturnFailure({ ...ready, durationMs: 50.1 }), /50 ms/);
});

test('200 ms route delay applies to documents, RSC and API reads without delaying prefetch or static assets', () => {
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 0, url: '/api/projects/a', kind: 'fetch' }), false);
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 200, url: '/api/projects/a', kind: 'fetch' }), true);
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 200, url: '/projects/a?tab=script', kind: 'document' }), true);
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 200, url: '/projects/a?tab=video', kind: 'rsc' }), true);
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 200, url: '/_next/static/chunk.js', kind: 'script' }), false);
  assert.equal(benchmark.shouldDelayRoute({ delayMs: 200, url: '/api/projects/a', kind: 'rsc', prefetch: true }), false);
});

test('isolation guard rejects repository or non-loopback data roots and cleanup removes the temporary root', async () => {
  assert.throws(
    () => benchmark.assertIsolatedService({
      origin: 'http://127.0.0.1:3210',
      root: path.resolve('storage'),
      env: { CREATIVE_STUDIO_DATA_ROOT: path.resolve('storage'), NODE_OPTIONS: '--require=no-external-network.cjs' },
    }),
    /临时目录/,
  );
  assert.throws(
    () => benchmark.assertIsolatedService({
      origin: 'https://team.example.test',
      root: path.join(os.tmpdir(), 'team-benchmark-isolated'),
      env: { CREATIVE_STUDIO_DATA_ROOT: path.join(os.tmpdir(), 'team-benchmark-isolated'), NODE_OPTIONS: '--require=no-external-network.cjs' },
    }),
    /回环/,
  );

  let observed = '';
  const root = await benchmark.withTemporaryIsolation(async (directory) => {
    observed = fs.readFileSync(path.join(directory, 'marker.txt'), 'utf8');
    return directory;
  }, (directory) => {
    fs.writeFileSync(path.join(directory, 'marker.txt'), 'fixture-only');
  });
  assert.equal(observed, 'fixture-only');
  assert.equal(fs.existsSync(root), false);
});

test('fixture plan has no paid provider submissions and validates all frozen benchmark dimensions', () => {
  const plan = [
    ['POST', '/api/team/auth/login'],
    ['POST', '/api/team/uploads'],
    ['POST', '/api/projects'],
    ['GET', '/api/projects/project-a'],
  ];
  assert.equal(benchmark.assertNoPaidProviderCalls(plan), true);
  assert.throws(
    () => benchmark.assertNoPaidProviderCalls([...plan, ['POST', '/api/video-jobs']]),
    /付费供应商/,
  );

  const fixture = {
    projects: 2,
    shotSetsPerProject: 2,
    shotsPerSet: 6,
    videosPerProject: 6,
    historyGroupsPerProject: 5,
    timelineClips: 6,
    packaging: { a: { template: 'overlay-poster', resolved: true }, b: { template: 'overlay-journal', resolved: true } },
    employeeB: true,
    realPaidProviderCalls: 0,
  };
  assert.equal(benchmark.validateFixtureSummary(fixture), true);
  assert.throws(
    () => benchmark.validateFixtureSummary({ ...fixture, packaging: { a: { template: 'overlay-poster', resolved: false } } }),
    /包装/,
  );
  assert.throws(
    () => benchmark.validateFixtureSummary({ ...fixture, realPaidProviderCalls: 1 }),
    /付费调用/,
  );
});

test('an existing baseline report is never overwritten', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-workflow-report-test-'));
  const out = path.join(root, 'local-before.json');
  try {
    const write = benchmark.reserveReport(out);
    write({ schemaVersion: 1, status: 'complete' });
    assert.throws(() => benchmark.reserveReport(out), { code: 'EEXIST' });
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).status, 'complete');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
