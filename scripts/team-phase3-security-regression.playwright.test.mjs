// Run against the final production package by default. TEAM_PHASE3_SECURITY_DEV=1
// is an explicit development tracer; it never counts as final acceptance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { createDelayProxy } from './team-batch-preview-speed-benchmark.mjs';
import { prepareSecurityFixtures, withSecurityService } from './team-server/phase3-security-fixtures.mjs';

async function newPage(browser, origin, session) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  if (session) await context.addCookies(session.cookies.map(cookie => {
    const at = cookie.indexOf('=');
    return { url: origin, name: cookie.slice(0, at), value: cookie.slice(at + 1) };
  }));
  const page = await context.newPage();
  await page.goto(origin + '/api/team/health/ready');
  return page;
}

async function read(page, url, headers = {}, options = {}) {
  return page.evaluate(async ({ url, headers, options }) => {
    const response = await fetch(url, { headers, cache: options.cache ?? 'no-store' });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
    return { status: response.status, headers: Object.fromEntries(response.headers),
      bytes: bytes.length, sha256, prefix: Array.from(bytes.slice(0, 16)),
      ...(options.json ? { json: JSON.parse(new TextDecoder().decode(bytes)) } : {}) };
  }, { url, headers, options });
}

function revalidate(response, label) {
  assert.equal(response.headers['cache-control'], 'private, no-cache', label);
  assert.match(response.headers.etag ?? '', /^"[a-f0-9]{64}"$/, label);
  assert.match(response.headers.vary ?? '', /\bcookie\b/i, label);
  return response.headers.etag;
}

function noStore(response, status, label) {
  assert.equal(response.status, status, label);
  assert.match(response.headers['cache-control'] ?? '', /(?:^|,\s*)no-store(?:,|$)/, label);
  assert.equal(response.headers.etag, undefined, label);
}

const conditionalHeaders = etag => [
  { 'If-None-Match': etag }, { Range: 'bytes=0-15', 'If-Range': etag },
  { 'If-None-Match': '"forged"' }, { Range: 'bytes=0-15', 'If-Range': '"forged"' },
];

test('phase-three real-browser security matrix', { timeout: 600_000 }, async t => {
  await withSecurityService(async service => {
    const fixture = await prepareSecurityFixtures(service);
    const proxy = await createDelayProxy(service.origin, 0);
    const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
    try {
      const pageA = await newPage(browser, proxy.origin, fixture.sessionA);
      const validators = new Map();
      for (const route of fixture.routes) await t.test(`same employee ${route.label} supports strong validators and exact ranges`, async () => {
        const first = await read(pageA, route.url);
        assert.equal(first.status, 200);
        const etag = revalidate(first, route.label);
        validators.set(route.label, etag);
        const cached = await read(pageA, route.url, { 'If-None-Match': etag });
        assert.equal(cached.status, 304);
        assert.equal(cached.bytes, 0);
        const partial = await read(pageA, route.url, { Range: 'bytes=0-15', 'If-Range': etag });
        assert.equal(partial.status, 206);
        assert.equal(partial.bytes, 16);
        assert.deepEqual(partial.prefix, first.prefix);
      });
      await t.test('B and anonymous cannot reuse A validators on any of the five routes', async () => {
        const pageB = await newPage(browser, proxy.origin, fixture.sessionB);
        const anonymous = await newPage(browser, proxy.origin);
        for (const route of fixture.routes) {
          assert.ok(validators.has(route.label), 'all five positive controls must run');
          for (const headers of conditionalHeaders(validators.get(route.label))) {
            noStore(await read(pageB, route.url, headers), 404, 'B ' + route.label);
            noStore(await read(anonymous, route.url, headers), 401, 'anonymous ' + route.label);
          }
        }
      });
      await t.test('revoking the managed original invalidates every old validator before 304/206', async () => {
        const released = fixture.db.prepare('UPDATE team_file_references SET releasedAt=? WHERE fileId=? AND releasedAt IS NULL')
          .run(new Date().toISOString(), fixture.file);
        assert.ok(released.changes > 0, 'fixture must revoke a live original-file grant');
        try {
          for (const route of fixture.routes) for (const headers of conditionalHeaders(validators.get(route.label)).slice(0, 2)) {
            noStore(await read(pageA, route.url, headers), 404, 'revoked ' + route.label);
          }
        } finally { fixture.db.prepare('UPDATE team_file_references SET releasedAt=NULL WHERE fileId=?').run(fixture.file); }
      });
      await t.test('actual pending derivatives, JSON, previewInfo, attachments and formal ZIP stay no-store', async () => {
        assert.equal(validators.size, 5, 'requires all five positive controls');
        const removePending = fixture.pendingDerivative();
        try {
          for (const route of fixture.routes.filter(route => route.video)) {
            const pending = await read(pageA, route.url, { 'If-None-Match': validators.get(route.label) });
            noStore(pending, 202, route.label + ' actual pending derivative');
            assert.ok(pending.bytes > 0);
          }
        } finally { removePending(); }
        for (const [label, url] of [
          ['JSON', '/api/projects'],
          ['previewInfo', fixture.routes[0].url + '&previewInfo=1'],
          ['formal manifest', `/api/batch-production/batches/${fixture.batchId}/downloads?projectId=${fixture.projectId}`],
          ['formal ZIP', `/api/batch-production/batches/${fixture.batchId}/downloads/zip?projectId=${fixture.projectId}`],
          ['attachment', '/api/videos/videos/security.mp4?download=1'],
        ]) {
          const response = await read(pageA, url, { 'If-None-Match': '*', 'If-Range': validators.get('videos') });
          noStore(response, 200, label);
          assert.ok(response.bytes > 0, label + ' must not be an empty test');
          if (label === 'formal ZIP' || label === 'attachment') assert.match(response.headers['content-disposition'], /attachment/i);
          if (label === 'attachment') assert.equal(response.sha256, fixture.fingerprint.slice(7), 'downloads retain full original bytes');
        }
      });
      await t.test('a ready real proxy changes the validator and stale If-Range receives full 200', async () => {
        const original = await read(pageA, fixture.routes[0].url);
        const oldEtag = revalidate(original, 'original');
        assert.equal(original.headers['x-preview-kind'], 'original');
        assert.equal(original.sha256, fixture.fingerprint.slice(7));
        const proxyMedia = fixture.readyProxy();
        assert.notEqual(proxyMedia.sha256, original.sha256, 'proxy positive control must contain different actual media');
        for (const headers of conditionalHeaders(oldEtag).slice(0, 2)) {
          const switched = await read(pageA, fixture.routes[0].url, headers);
          assert.equal(switched.status, 200);
          assert.notEqual(revalidate(switched, 'proxy'), oldEtag);
          assert.equal(switched.headers['x-preview-kind'], 'proxy');
          assert.equal(switched.headers['content-range'], undefined);
          assert.equal(switched.bytes, proxyMedia.bytes);
          assert.equal(switched.sha256, proxyMedia.sha256);
        }
        const current = await read(pageA, fixture.routes[0].url);
        validators.set('batch-preview', current.headers.etag);
        const partial = await read(pageA, fixture.routes[0].url, { Range: 'bytes=0-15', 'If-Range': current.headers.etag });
        assert.equal(partial.status, 206);
        assert.equal(partial.bytes, 16);
        fixture.db.prepare('UPDATE team_file_references SET releasedAt=? WHERE fileId=?').run(new Date().toISOString(), fixture.file);
        try {
          for (const headers of conditionalHeaders(current.headers.etag).slice(0, 2)) {
            noStore(await read(pageA, fixture.routes[0].url, headers), 404, 'proxy must retain original authorization');
          }
        } finally { fixture.db.prepare('UPDATE team_file_references SET releasedAt=NULL WHERE fileId=?').run(fixture.file); }
        const cleanup = await fixture.api.json(fixture.adminSession, `/api/batch-production/proxies/cleanup?projectId=${fixture.projectId}`, 'POST', { assetIds: [fixture.assetId] });
        assert.equal(cleanup.deletedCount, 1, 'completed full/range reads must release their proxy leases');
        assert.equal(fs.existsSync(proxyMedia.file), false);
      });
      await t.test('bodyless responses and browser cancellation release proxy leases; active readers survive cleanup', async () => {
        const cleanup = (assetId = fixture.assetId) => fixture.api.json(fixture.adminSession,
          `/api/batch-production/proxies/cleanup?projectId=${fixture.projectId}`, 'POST', { assetIds: [assetId] });
        for (const mode of ['304', '416', 'HEAD']) {
          const media = fixture.readyProxy();
          const first = await read(pageA, fixture.routes[0].url);
          const etag = revalidate(first, mode);
          const status = await pageA.evaluate(async ({ url, etag, mode }) => {
            const response = await fetch(url, { cache: 'no-store', method: mode === 'HEAD' ? 'HEAD' : 'GET',
              headers: mode === '304' ? { 'If-None-Match': etag } : mode === '416' ? { Range: 'bytes=-0' } : {} });
            await response.arrayBuffer();
            return response.status;
          }, { url: fixture.routes[0].url, etag, mode });
          assert.equal(status, mode === 'HEAD' ? 200 : Number(mode));
          assert.equal((await cleanup()).deletedCount, 1, mode + ' must release synchronously');
          assert.equal(fs.existsSync(media.file), false);
        }
        const media = fixture.leaseProxy();
        assert.ok(media.bytes > 16 * 1024 * 1024, 'stress fixture must exceed network buffering');
        const streamPage = await newPage(browser, service.origin, fixture.sessionA);
        const cdp = await streamPage.context().newCDPSession(streamPage);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 256 * 1024, uploadThroughput: -1 });
        try {
          const started = await streamPage.evaluate(async url => {
            const controller = new AbortController();
            const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
            const reader = response.body.getReader();
            const first = await reader.read();
            globalThis.phase3Stream = { controller, reader };
            return { status: response.status, bytes: first.value.length };
          }, media.url);
          assert.equal(started.status, 200);
          assert.ok(started.bytes > 0);
          const active = await cleanup(media.assetId);
          assert.equal(active.skippedCount, 1, 'a real in-flight browser reader must hold a lease');
          assert.equal(active.deletedCount, 0);
          assert.equal(fs.existsSync(media.file), true, 'cleanup cannot delete an active proxy');
          await streamPage.evaluate(async () => {
            globalThis.phase3Stream.controller.abort();
            await globalThis.phase3Stream.reader.cancel().catch(() => {});
            delete globalThis.phase3Stream;
          });
          const deadline = Date.now() + 5000;
          while (fs.existsSync(media.file) && Date.now() < deadline) await sleep(20);
          assert.equal(fs.existsSync(media.file), false, 'last browser reader cancellation must finish pending deletion without another cleanup call');
        } finally { await streamPage.context().close(); }
      });
      await t.test('logout and account swap clear a populated real browser cache, with zero A reuse', async () => {
        const swap = await newPage(browser, proxy.origin, fixture.sessionA);
        const prime = async () => {
          for (const route of fixture.routes) {
            assert.equal((await read(swap, route.url, {}, { cache: 'default' })).status, 200);
            const start = proxy.entries.length;
            assert.equal((await read(swap, route.url, {}, { cache: 'force-cache' })).status, 200);
            assert.equal(proxy.entries.slice(start).filter(row => row.url === route.url).length, 0,
              route.label + ' must have a positive browser cache control');
          }
        };
        const auth = async (operation, account) => {
          const url = '/api/team/auth/' + operation;
          const wirePromise = swap.waitForResponse(response => new URL(response.url()).pathname === url);
          const status = await swap.evaluate(async ({ url, account }) => {
            const { csrfToken } = await (await fetch('/api/team/auth/csrf', { cache: 'no-store' })).json();
            const response = await fetch(url, { method: 'POST', cache: 'no-store',
              headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken,
                'x-creative-studio-client-version': '0.7.1', 'x-creative-studio-client-api': '1' },
              body: JSON.stringify(account ?? {}) });
            await response.arrayBuffer();
            return response.status;
          }, { url, account: account && { employeeId: account.employeeId, password: account.password } });
          const wire = await wirePromise;
          assert.equal(status, 200, operation);
          assert.equal(await wire.headerValue('clear-site-data'), '"cache"', operation);
          assert.equal(await wire.headerValue('cache-control'), 'no-store', operation);
        };
        const deniedWithoutCache = async status => {
          for (const route of fixture.routes) {
            const start = proxy.entries.length;
            noStore(await read(swap, route.url, {}, { cache: 'force-cache' }), status, route.label);
            const wire = proxy.entries.slice(start).filter(row => row.url === route.url);
            assert.equal(wire.length, 1, route.label + ' must hit the server after clear-cache');
            assert.equal(wire[0].status, status);
            assert.equal(wire[0].ifNoneMatch, null, 'A validator must not survive account change');
            assert.equal(wire[0].ifRange, null, 'A partial response must not survive account change');
          }
        };
        await prime();
        await auth('login', fixture.accounts[1]); // swap without an intervening logout
        await deniedWithoutCache(404);
        await auth('login', fixture.accounts[0]);
        await prime();
        await auth('logout');
        await deniedWithoutCache(401);
        await auth('login', fixture.accounts[1]);
        await deniedWithoutCache(404);
      });
      await t.test('a separate genuinely frozen input pool automatically produces a real proxy through HTTP', async () => {
        const automatic = fixture.frozenAutoProxyPool();
        assert.equal(automatic.inputState, 'frozen');
        assert.ok(automatic.frozenAt);
        const original = await read(pageA, automatic.preview);
        assert.equal(original.status, 200);
        assert.equal(original.headers['x-preview-kind'], 'original');
        assert.equal(original.sha256, automatic.sha256);
        noStore(await read(pageA, automatic.workspace), 200, 'frozen-pool workspace');
        const deadline = Date.now() + 90_000;
        let info;
        do {
          info = await read(pageA, automatic.preview + '&previewInfo=1', {}, { json: true });
          noStore(info, 200, 'automatic previewInfo');
          if (info.json.kind === 'proxy') break;
          await sleep(100);
        } while (Date.now() < deadline);
        assert.equal(info.json.kind, 'proxy', 'the real background worker must finish; no seeded ready state');
        const ready = await read(pageA, automatic.preview, { Range: 'bytes=0-15', 'If-Range': original.headers.etag });
        assert.equal(ready.status, 200, 'auto proxy transition must return full bytes for the old original validator');
        assert.equal(ready.headers['x-preview-kind'], 'proxy');
        assert.notEqual(ready.headers.etag, original.headers.etag);
        assert.notEqual(ready.sha256, original.sha256);
        assert.ok(ready.bytes > 0);
      });
      await t.test('soft-deleting the project rejects all five old ETag and If-Range validators', async () => {
        const old = new Map();
        for (const route of fixture.routes) {
          const response = await read(pageA, route.url);
          assert.equal(response.status, 200);
          old.set(route.label, revalidate(response, route.label));
        }
        const removed = await fixture.api.json(fixture.sessionA, `/api/projects/${fixture.projectId}`, 'DELETE');
        assert.equal(removed.mode, 'soft', 'must exercise a real soft deletion');
        for (const route of fixture.routes) for (const headers of conditionalHeaders(old.get(route.label)).slice(0, 2)) {
          noStore(await read(pageA, route.url, headers), 404, 'soft-deleted ' + route.label);
        }
      });
    } finally {
      try {
        if (process.env.TEAM_PHASE3_SECURITY_EVIDENCE) {
          const target = path.resolve(process.env.TEAM_PHASE3_SECURITY_EVIDENCE);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, JSON.stringify({ buildId: service.buildId, routes: fixture.routes.map(route => route.label),
            isolatedDataRoot: true, randomLoopback: true, realPaidProviderCalls: 0, routingInterception: false,
            wire: proxy.entries }, null, 2) + '\n', { flag: 'wx' });
        }
      } finally {
        try { await browser.close(); } finally {
          try { await proxy.close(); } finally { await fixture.close(); }
        }
      }
    }
  });
});
