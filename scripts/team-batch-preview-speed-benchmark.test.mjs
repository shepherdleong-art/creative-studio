import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import * as benchmark from './team-batch-preview-speed-benchmark.mjs';

test('CLI freezes both RTTs, requires twenty valid samples and rejects malformed inputs', () => {
  assert.deepEqual(benchmark.benchmarkOptions(['--mode', 'before', '--out', 'before.json']), {
    mode: 'before', out: path.resolve('before.json'), delayMs: [0, 200], samples: 20,
  });
  for (const args of [['--samples', '19'], ['--delay-ms', '200,no'], ['--mode', 'other']]) {
    assert.throws(() => benchmark.benchmarkOptions(['--mode', 'before', '--out', 'x.json', ...args]));
  }
  const rows = Array.from({ length: 20 }, (_, index) => ({ status: 'measured', durationMs: index + 1, bodyBytes: 100, requests: 2, status304: 1 }));
  rows.push({ status: 'invalid', durationMs: 1, reason: 'blank' });
  const summary = benchmark.summarizeSamples(rows, 20);
  assert.equal(summary.count, 20);
  assert.equal(summary.invalid, 1);
  assert.equal(summary.p50Ms, 10);
  assert.equal(summary.p95Ms, 19);
  assert.equal(summary.maxMs, 20);
  assert.equal(summary.totalBodyBytes, 2000);
  assert.equal(summary.totalRequests, 40);
  assert.equal(summary.totalStatus304, 20);
  assert.equal(benchmark.isCountableSample({ status: 'measured', durationMs: 2, blankFrame: true }), false);
  assert.equal(benchmark.isCountableSample({ status: 'measured', durationMs: 2, responseErrors: 1 }), false);
});

test('probe counts streaming and fd full SHA reads but excludes bounded first/last witnesses', async () => {
  await benchmark.withTemporaryIsolation(async root => {
    const probe = benchmark.writeServerProbe(root);
    fs.mkdirSync(path.join(root, 'source-videos'));
    const file = path.join(root, 'source-videos/test.mp4');
    fs.writeFileSync(file, Buffer.alloc(400000, 7));
    const program = `
      const fs = require('node:fs'); const crypto = require('node:crypto');
      (async () => {
        const file = ${JSON.stringify(file)};
        const a = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) a.update(chunk);
        a.digest('hex');
        const { open } = await import('node:fs/promises');
        const fd = await open(file, 'r');
        const b = crypto.createHash('sha256'); const buffer = Buffer.alloc(65536);
        for (let position = 0; position < 400000;) {
          const { bytesRead } = await fd.read(buffer, 0, buffer.length, position);
          b.update(buffer.subarray(0, bytesRead)); position += bytesRead;
        }
        b.digest('hex');
        const c = crypto.createHash('sha256');
        for (const position of [0, 400000 - 1024]) {
          const { bytesRead } = await fd.read(buffer, 0, 1024, position);
          c.update(buffer.subarray(0, bytesRead));
        }
        c.digest('hex'); await fd.close();
      })().catch(e => { console.error(e); process.exitCode = 1; });`;
    const result = spawnSync(process.execPath, ['--require', probe.preload, '-e', program], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const rows = fs.readFileSync(probe.log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.filter(r => r.event === 'full-sha256').length, 2);
    assert.deepEqual(rows.filter(r => r.event === 'full-sha256').map(r => r.bytes), [400000, 400000]);
  });
});

test('card requests exclude central player and keep shared URLs explicitly ambiguous', () => {
  const entries = [
    { url: '/api/batch-production/preview/card', destination: 'video', status: 206, bodyBytes: 10 },
    { url: '/api/batch-production/preview/central', destination: 'video', status: 206, bodyBytes: 20 },
    { url: '/api/batch-production/preview/shared', destination: 'video', status: 206, bodyBytes: 30 },
  ];
  const result = benchmark.networkEvidence(entries, { cards: [entries[0].url, entries[2].url], player: [entries[1].url, entries[2].url] });
  assert.equal(result.videoRequests, 3);
  assert.equal(result.cardVideoRequests, 1);
  assert.equal(result.ambiguousCardOrPlayerVideoRequests, 1);
});

test('freeze gate requires all five scenarios, both RTTs and twenty valid samples', () => {
  const options = { samples: 20, delayMs: [0, 200] };
  const report = { scenarios: {} };
  for (const id of benchmark.scenarioIds) {
    report.scenarios[id] = { delays: {} };
    for (const delay of [0, 200]) report.scenarios[id].delays[delay] = {
      samples: Array.from({ length: 20 }, () => ({ status: 'measured', durationMs: 10 })),
    };
  }
  assert.equal(benchmark.hasCompleteCoverage(report, options), true);
  report.scenarios['review-return'].delays[200].samples[19] = { status: 'invalid', durationMs: null, reason: 'Timeout' };
  assert.equal(benchmark.hasCompleteCoverage(report, options), false);
  assert.equal(benchmark.hasCompleteCoverage(report, { ...options, delayMs: [0] }), false);
});

test('CLI rejects an existing baseline before launching fixtures or browsers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-cli-'));
  try {
    const out = path.join(root, 'before.json');
    fs.writeFileSync(out, 'original');
    const result = spawnSync(process.execPath, ['scripts/team-batch-preview-speed-benchmark.mjs', '--mode', 'before', '--out', out], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /已存在/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'original');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reports refuse overwrite, isolation cleans on failure and provider/network calls fail closed', async () => {
  let directory;
  await assert.rejects(benchmark.withTemporaryIsolation(async root => {
    directory = root;
    const out = path.join(root, 'before.json');
    benchmark.writeReportOnce(out, { evidence: 42 });
    assert.throws(() => benchmark.writeReportOnce(out, { evidence: 0 }), { code: 'EEXIST' });
    assert.equal(JSON.parse(fs.readFileSync(out)).evidence, 42);
    assert.throws(() => benchmark.assertOfflineRequest('POST', '/api/video-jobs'), /付费/);
    assert.throws(() => benchmark.assertOfflineRequest('POST', '/api/batch-production/batches/x/start'), /付费/);
    assert.throws(() => benchmark.assertOfflineRequest('GET', 'https://example.com'), /回环/);
    assert.equal(benchmark.assertOfflineRequest('GET', '/api/batch-production/preview/x'), true);
    throw new Error('intentional failure');
  }), /intentional failure/);
  assert.equal(fs.existsSync(directory), false);
});

test('loopback RTT proxy preserves real Chromium fresh-cache, revalidation and Range semantics', async t => {
  const upstream = createServer((req, res) => {
    if (req.url === '/') return res.end('<title>cache probe</title>');
    if (req.url === '/cancel') {
      res.writeHead(200); res.write('0123');
      const timer = setInterval(() => res.write('4567'), 30);
      res.once('close', () => clearInterval(timer));
      return;
    }
    res.setHeader('Cache-Control', req.url === '/immutable' ? 'private, max-age=3600' : 'private, no-cache');
    res.setHeader('ETag', '"fixture-v1"');
    res.setHeader('Vary', 'Cookie');
    if (req.headers['if-none-match'] === '"fixture-v1"') return res.writeHead(304).end();
    if (req.headers.range === 'bytes=0-3' && req.headers['if-range'] === '"fixture-v1"') {
      return res.writeHead(206, { 'Content-Range': 'bytes 0-3/10' }).end('0123');
    }
    res.end('0123456789');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  const proxy = await benchmark.createDelayProxy(`http://127.0.0.1:${upstream.address().port}`, 200);
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(proxy.origin);
    for (const url of ['/immutable', '/immutable', '/conditional', '/conditional']) {
      await page.evaluate(async url => (await fetch(url)).text(), url);
    }
    assert.equal(proxy.entries.filter(r => r.url === '/immutable').length, 1, 'fresh HTTP cache must stay enabled');
    const conditional = proxy.entries.filter(r => r.url === '/conditional');
    assert.deepEqual(conditional.map(r => r.status), [200, 304]);
    assert.equal(conditional[1].bodyBytes, 0);
    assert.equal(conditional[1].ifNoneMatch, '"fixture-v1"');
    assert.ok(conditional[1].headersAt - conditional[1].upstreamAt >= 190, 'RTT is one response delay, not per chunk');
    const ranged = await page.evaluate(async () => {
      const r = await fetch('/range', { headers: { Range: 'bytes=0-3', 'If-Range': '"fixture-v1"' } });
      return [r.status, await r.text()];
    });
    assert.deepEqual(ranged, [206, '0123']);
    assert.equal((await fetch(proxy.origin + '/api/video-jobs', { method: 'POST' })).status, 403);
    const controller = new AbortController();
    const cancel = await fetch(proxy.origin + '/cancel', { signal: controller.signal });
    await cancel.body.getReader().read(); controller.abort();
    await new Promise(resolve => setTimeout(resolve, 100));
    const canceled = benchmark.networkEvidence(proxy.entries.filter(row => row.url === '/cancel'));
    assert.equal(canceled.canceledRequests, 1);
    assert.equal(canceled.responseErrors, 0, 'client aborted seek remains a counted request, not a server error');
    assert.equal((await fetch(proxy.origin + '//example.com')).status, 400);
  } finally {
    await browser.close(); await proxy.close();
  }
});

test('pointer response uses browser event-to-frame time and excludes protocol/readback waits', async () => {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await benchmark.installBrowserProbe(context);
    const page = await context.newPage();
    await page.goto('data:text/html;charset=utf-8,<section aria-label="素材池"><article style="width:100px;height:100px">card</article></section>');
    await page.evaluate(() => { window.__batchPointerToken = 'one'; });
    await page.mouse.move(50, 50);
    await page.waitForTimeout(250);
    const frame = await page.evaluate(() => window.__batchPointerFrames.find(row => row.token === 'one'));
    assert.ok(frame && frame.durationMs >= 0 && frame.durationMs < 150, JSON.stringify(frame));
  } finally { await browser.close(); }
});
