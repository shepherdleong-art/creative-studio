// Browser-level phase-two security regression.
// Run: node scripts/team-phase2-security-regression.playwright.test.mjs
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { prepareFixtures, withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi, makeSolidPng } from './team-server/ui-acceptance-fixtures.mjs';

const timeout = 30_000;

function cookiesFor(origin, session) {
  return session.cookies.map((cookie) => {
    const separator = cookie.indexOf('=');
    return { url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1) };
  });
}

async function contextFor(browser, origin, session) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1536, height: 864 },
  });
  await context.addCookies(cookiesFor(origin, session));
  return context;
}

async function openOrigin(page, origin) {
  const response = await page.goto(origin + '/projects', { waitUntil: 'domcontentloaded', timeout });
  assert.equal(response?.status(), 200, 'authenticated employee must open the project list');
  await page.waitForURL(origin + '/projects');
}

async function browserFetch(page, requestPath, { cache = 'default', readBody = true, readText = false } = {}) {
  return page.evaluate(async ({ requestPath, cache, readBody, readText }) => {
    const response = await fetch(requestPath, { cache });
    const headers = Object.fromEntries(response.headers.entries());
    let bytes = 0;
    let text = null;
    if (readText) {
      text = await response.text();
      bytes = new TextEncoder().encode(text).byteLength;
    } else if (readBody) {
      bytes = (await response.arrayBuffer()).byteLength;
    } else {
      await response.body?.cancel();
    }
    return { status: response.status, headers, bytes, text };
  }, { requestPath, cache, readBody, readText });
}

async function browserConditionalFetch(page, requestPath, ifNoneMatch) {
  const absolute = new URL(requestPath, page.url()).href;
  const handler = async (route) => {
    if (route.request().url() !== absolute) return route.fallback();
    const headers = await route.request().allHeaders();
    headers['if-none-match'] = ifNoneMatch;
    await route.continue({ headers });
  };
  await page.route('**/*', handler);
  try {
    return await browserFetch(page, requestPath, { cache: 'no-store', readBody: true });
  } finally {
    await page.unroute('**/*', handler);
  }
}

async function cdpFor(page) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  return session;
}

function waitForCdpResponse(session, predicate, label, { requireExtraHeaders = false } = {}) {
  return new Promise((resolve, reject) => {
    const responses = new Map();
    const extras = new Map();
    let matchedId = null;
    const cleanup = () => {
      clearTimeout(timer);
      session.off('Network.responseReceived', onResponse);
      session.off('Network.responseReceivedExtraInfo', onExtraInfo);
    };
    const settle = () => {
      if (!matchedId) return;
      const response = responses.get(matchedId);
      const extra = extras.get(matchedId);
      if (!response || (requireExtraHeaders && !extra)) return;
      cleanup();
      resolve({ ...response, extraHeaders: extra?.headers ?? {} });
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${label}`));
    }, timeout);
    const onResponse = (event) => {
      if (matchedId || !predicate(event)) return;
      matchedId = event.requestId;
      responses.set(event.requestId, event);
      settle();
    };
    const onExtraInfo = (event) => {
      extras.set(event.requestId, event);
      settle();
    };
    session.on('Network.responseReceived', onResponse);
    session.on('Network.responseReceivedExtraInfo', onExtraInfo);
  });
}

function assertPrivateNoStoreOrNoStore(result, label) {
  const cacheControl = result.headers['cache-control'] ?? '';
  assert.ok(
    cacheControl === 'no-store' || cacheControl === 'private, no-store',
    `${label} must stay no-store, got ${JSON.stringify(cacheControl)}`,
  );
  assert.equal(result.headers.etag, undefined, `${label} must not expose an ETag`);
}

test('phase-two browser security matrix', { timeout: 420_000 }, async (t) => {
  await withLocalService(async (service) => {
    const secrets = [];
    const fixtures = await prepareFixtures(service, secrets);
    const api = createUiAcceptanceApi(service.origin);
    const adminSession = await api.login(fixtures.admin.id, fixtures.admin.password);
    const employeeB = { id: 'phase2-security-employee-b', password: randomUUID() + 'Aa!9' };
    const createdB = await api.createEmployee(adminSession, {
      employeeId: employeeB.id,
      displayName: '二期安全回归员工 B',
    });
    const sessionB = await api.activate(employeeB.id, createdB.credential, employeeB.password);
    const softDeleteImage = await api.uploadProjectImage(fixtures.employeeSession, fixtures.a.id, {
      bytes: makeSolidPng(137, 179, [191, 86, 78]),
      name: '二期安全-软删.png',
    });
    const revokedImage = await api.uploadProjectImage(fixtures.employeeSession, fixtures.a.id, {
      bytes: makeSolidPng(139, 181, [64, 104, 161]),
      name: '二期安全-撤权.png',
    });
    assert.ok(softDeleteImage.imageUrl?.startsWith('/api/images/'));
    assert.ok(revokedImage.imageUrl?.startsWith('/api/images/'));

    const browser = await chromium.launch({
      headless: true,
      args: ['--disable-background-networking', '--disable-features=Translate'],
    });
    try {
      await t.test('same employee revalidates managed originals and thumbnails with 304 zero-byte bodies', async () => {
        const context = await contextFor(browser, service.origin, fixtures.employeeSession);
        try {
          const page = await context.newPage();
          await openOrigin(page, service.origin);
          const cdp = await cdpFor(page);
          for (const [label, requestPath] of [
            ['original', softDeleteImage.imageUrl + '?phase2_cache_probe=' + randomUUID()],
            ['480 thumbnail', softDeleteImage.imageUrl + '?thumbnail=480&phase2_cache_probe=' + randomUUID()],
          ]) {
            const first = await browserFetch(page, requestPath);
            assert.equal(first.status, 200, `${label} first read`);
            assert.equal(first.bytes > 0, true, `${label} first read body`);
            assert.equal(first.headers['cache-control'], 'private, no-cache', `${label} revalidate policy`);
            assert.match(first.headers.etag ?? '', /^"[a-f0-9]{64}"$/, `${label} strong ETag`);
            assert.match(first.headers.vary ?? '', /(?:^|,\s*)Cookie(?:,|$)/i, `${label} Vary: Cookie`);
            const absolute = new URL(requestPath, service.origin).href;
            const wireResponse = waitForCdpResponse(
              cdp,
              (event) => event.response.url === absolute && event.response.status === 304,
              `${label} conditional 304`,
            );
            await page.setExtraHTTPHeaders({ 'If-None-Match': first.headers.etag });
            const second = await browserFetch(page, requestPath, { cache: 'no-store' });
            await page.setExtraHTTPHeaders({});
            const observed = await wireResponse;
            assert.equal(second.status, 304, `${label} browser conditional response`);
            assert.equal(second.bytes, 0, `${label} browser conditional body must be empty`);
            assert.equal(observed.response.status, 304, `${label} wire response is 304`);
          }
        } finally {
          await context.close();
        }
      });

      await t.test('employee B cannot reuse A media or any conditional ETag', async () => {
        const contextA = await contextFor(browser, service.origin, fixtures.employeeSession);
        const contextB = await contextFor(browser, service.origin, sessionB);
        try {
          const pageA = await contextA.newPage();
          await openOrigin(pageA, service.origin);
          const first = await browserFetch(pageA, softDeleteImage.imageUrl);
          assert.equal(first.status, 200);
          const etag = first.headers.etag;
          assert.ok(etag);

          const pageB = await contextB.newPage();
          await openOrigin(pageB, service.origin);
          for (const [label, candidateEtag] of [
            ['valid A ETag', etag],
            ['forged ETag', '"phase2-forged-etag"'],
          ]) {
            const crossed = await browserConditionalFetch(pageB, softDeleteImage.imageUrl, candidateEtag);
            assert.equal(crossed.status, 404, `employee B with ${label} must be hidden`);
            assert.notEqual(crossed.status, 304);
            assert.equal(crossed.headers['cache-control'], 'no-store', `employee B ${label} error policy`);
            assert.equal(crossed.headers.etag, undefined, `employee B ${label} must not receive an ETag`);
          }
          const unconditional = await browserFetch(pageB, softDeleteImage.imageUrl, { cache: 'no-store' });
          assert.equal(unconditional.status, 404, 'employee B cannot execute A media from cache');
          assert.equal(unconditional.headers['cache-control'], 'no-store');
          const projectRead = await browserFetch(pageB, '/api/projects/' + encodeURIComponent(fixtures.a.id), {
            cache: 'no-store',
          });
          assert.ok([403, 404].includes(projectRead.status), 'employee B cannot open A project metadata');
          assertPrivateNoStoreOrNoStore(projectRead, 'employee B project metadata denial');
        } finally {
          await contextA.close();
          await contextB.close();
        }
      });

      await t.test('soft-deleted and revoked media reject the old ETag with 404', async () => {
        const context = await contextFor(browser, service.origin, fixtures.employeeSession);
        try {
          const page = await context.newPage();
          await openOrigin(page, service.origin);
          const softFirst = await browserFetch(page, softDeleteImage.imageUrl);
          const revokedFirst = await browserFetch(page, revokedImage.imageUrl);
          assert.equal(softFirst.status, 200);
          assert.equal(revokedFirst.status, 200);
          const softEtag = softFirst.headers.etag;
          const revokedEtag = revokedFirst.headers.etag;
          assert.ok(softEtag && revokedEtag);

          const softDeleted = await api.json(
            fixtures.employeeSession,
            '/api/images/' + encodeURIComponent(softDeleteImage.id),
            'DELETE',
          );
          assert.equal(softDeleted.mode, 'soft');
          const afterDelete = await browserConditionalFetch(page, softDeleteImage.imageUrl, softEtag);
          assert.equal(afterDelete.status, 404, 'soft-deleted image must not return 304');
          assert.equal(afterDelete.headers['cache-control'], 'no-store');
          assert.equal(afterDelete.headers.etag, undefined);

          const db = service.openDb();
          try {
            const active = db.prepare(`
              SELECT file.id
              FROM team_files file
              JOIN team_file_references reference ON reference.fileId = file.id
              WHERE reference.resourceType = 'image'
                AND reference.resourceId = ?
                AND reference.releasedAt IS NULL
              LIMIT 1
            `).get(revokedImage.id);
            assert.ok(active?.id, 'revoked fixture image must have an active managed-file reference');
            const released = db.prepare(`
              UPDATE team_file_references
              SET releasedAt = ?
              WHERE fileId = ? AND releasedAt IS NULL
            `).run(new Date().toISOString(), active.id);
            assert.ok(released.changes > 0);
          } finally {
            db.close();
          }
          const afterRevoke = await browserConditionalFetch(page, revokedImage.imageUrl, revokedEtag);
          assert.equal(afterRevoke.status, 404, 'revoked image must not return 304');
          assert.equal(afterRevoke.headers['cache-control'], 'no-store');
          assert.equal(afterRevoke.headers.etag, undefined);
        } finally {
          await context.close();
        }
      });

      await t.test('JSON, packaging HTML, ZIP, CSV and errors remain no-store', async () => {
        const employeeContext = await contextFor(browser, service.origin, fixtures.employeeSession);
        const adminContext = await contextFor(browser, service.origin, adminSession);
        try {
          const employeePage = await employeeContext.newPage();
          await openOrigin(employeePage, service.origin);
          const json = await browserFetch(employeePage, '/api/projects', { cache: 'no-store' });
          assert.equal(json.status, 200);
          assertPrivateNoStoreOrNoStore(json, 'JSON API');

          const packagingHtmlPath = `/api/final-edit-groups/${encodeURIComponent(fixtures.mixcut.groupId)}`
            + `/packaging-preview?variantId=${encodeURIComponent(fixtures.mixcut.variantId)}`
            + '&format=html&sync=1&edit=1';
          const packagingHtml = await browserFetch(employeePage, packagingHtmlPath, { cache: 'no-store' });
          assert.equal(packagingHtml.status, 200, packagingHtml.text ?? '');
          assert.ok(packagingHtml.bytes > 0, 'packaging preview HTML must render');
          assertPrivateNoStoreOrNoStore(packagingHtml, 'packaging HTML');

          const zip = await browserFetch(employeePage, '/api/projects/' + encodeURIComponent(fixtures.a.id) + '/download', {
            cache: 'no-store',
            readBody: false,
          });
          assert.equal(zip.status, 200);
          assertPrivateNoStoreOrNoStore(zip, 'project ZIP');

          const missing = await browserFetch(employeePage, '/api/images/inputs/phase2-does-not-exist.png', {
            cache: 'no-store',
          });
          assert.equal(missing.status, 404);
          assertPrivateNoStoreOrNoStore(missing, 'error response');

          const adminPage = await adminContext.newPage();
          await openOrigin(adminPage, service.origin);
          const csv = await browserFetch(adminPage, '/api/team/usage/export?scope=team', {
            cache: 'no-store',
            readBody: false,
          });
          assert.equal(csv.status, 200);
          assertPrivateNoStoreOrNoStore(csv, 'usage CSV');
        } finally {
          await employeeContext.close();
          await adminContext.close();
        }
      });

      await t.test('no-route cache-aware packaging assets are zero-network and media revalidates with 304', async () => {
        const context = await contextFor(browser, service.origin, fixtures.employeeSession);
        try {
          const page = await context.newPage();
          await openOrigin(page, service.origin);
          const sharedPaths = [
            ['packaging/fonts/FZY4JW.TTF', '/fonts/FZY4JW.TTF'],
            ['packaging/templates/overlay-poster/gsap.min.js', '/templates/overlay-poster/gsap.min.js'],
            ['packaging/templates/overlay-poster/assets/base.png', '/templates/overlay-poster/assets/base.png'],
            ['packaging/templates/overlay-poster/assets/frame.png', '/templates/overlay-poster/assets/frame.png'],
          ].map(([file, suffix]) => {
            const bytes = fs.readFileSync(path.resolve(file));
            return `/api/packaging/shared-assets/${createHash('sha256').update(bytes).digest('hex')}${suffix}`;
          });

          const cdp = await cdpFor(page);
          for (const sharedPath of sharedPaths) {
            const first = await browserFetch(page, sharedPath);
            assert.equal(first.status, 200, sharedPath);
            assert.match(first.headers['cache-control'] ?? '', /max-age=31536000,\s*immutable/);
          }
          await sleep(100);
          for (const sharedPath of sharedPaths) {
            const absolute = new URL(sharedPath, service.origin).href;
            const cachedResponse = waitForCdpResponse(
              cdp,
              (event) => event.response.url === absolute,
              `shared asset cache hit ${sharedPath}`,
            );
            const second = await browserFetch(page, sharedPath, { cache: 'force-cache' });
            assert.equal(second.status, 200);
            const hit = await cachedResponse;
            assert.ok(hit.response.fromMemoryCache || hit.response.fromDiskCache,
              `${sharedPath} must be served by the browser cache`);
            assert.equal(Number(hit.response.encodedDataLength ?? 0), 0,
              `${sharedPath} cache hit must not transfer an encoded body`);
          }

          const conditionalMedia = await api.uploadProjectImage(fixtures.employeeSession, fixtures.a.id, {
            bytes: makeSolidPng(149, 191, [72, 128, 96]),
            name: '二期缓存感知条件媒体.png',
          });
          const conditionalFirst = await browserFetch(page, conditionalMedia.imageUrl);
          assert.equal(conditionalFirst.status, 200);
          assert.equal(conditionalFirst.headers['cache-control'], 'private, no-cache');
          await sleep(100);
          const media304 = waitForCdpResponse(
            cdp,
            (event) => event.response.url === new URL(conditionalMedia.imageUrl, service.origin).href
              && event.response.status === 304,
            'cache-aware managed media 304',
          );
          assert.match(conditionalFirst.headers.etag ?? '', /^"[a-f0-9]{64}"$/);
          await page.setExtraHTTPHeaders({ 'If-None-Match': conditionalFirst.headers.etag });
          const conditionalSecond = await browserFetch(page, conditionalMedia.imageUrl, { cache: 'no-store' });
          await page.setExtraHTTPHeaders({});
          const mediaWire = await media304;
          assert.equal(mediaWire.response.status, 304, 'managed media must revalidate with the browser cache');
          assert.equal(conditionalSecond.bytes, 0, 'a 304 response must transfer no body');
        } finally {
          await context.close();
        }
      });

      await t.test('login/logout clear browser cache and user fonts never enter shared immutable assets', async () => {
        const context = await contextFor(browser, service.origin, fixtures.employeeSession);
        try {
          const page = await context.newPage();
          await openOrigin(page, service.origin);
          const cdp = await cdpFor(page);

          const builtInFont = fs.readFileSync(path.resolve('packaging/fonts/FZY4JW.TTF'));
          const builtInHash = createHash('sha256').update(builtInFont).digest('hex');
          const userFontProbe = await browserFetch(
            page,
            `/api/packaging/shared-assets/${builtInHash}/fonts/user/private-phase2.ttf`,
            { cache: 'no-store' },
          );
          assert.equal(userFontProbe.status, 404, 'user font path must never be served by shared assets');
          assert.equal(userFontProbe.headers['cache-control'], 'no-store');
          assert.equal(userFontProbe.headers.etag, undefined);
          assert.doesNotMatch(userFontProbe.headers['cache-control'] ?? '', /immutable|max-age/);

          const authHeaders = {
            'content-type': 'application/json',
            'x-creative-studio-client-version': '0.7.1',
            'x-creative-studio-client-api': '1',
          };
          const logoutWire = waitForCdpResponse(
            cdp,
            (event) => new URL(event.response.url).pathname === '/api/team/auth/logout',
            'logout wire response',
          );
          const logout = await page.evaluate(async ({ headers }) => {
            const csrfResponse = await fetch('/api/team/auth/csrf', { cache: 'no-store' });
            const { csrfToken } = await csrfResponse.json();
            const response = await fetch('/api/team/auth/logout', {
              method: 'POST',
              cache: 'no-store',
              headers: { ...headers, 'x-csrf-token': csrfToken },
              body: JSON.stringify({}),
            });
            return {
              status: response.status,
              clearSiteData: response.headers.get('clear-site-data'),
              cacheControl: response.headers.get('cache-control'),
            };
          }, { headers: authHeaders });
          const logoutEvent = await logoutWire;
          const logoutWireHeaders = Object.fromEntries(
            Object.entries(logoutEvent.extraHeaders).map(([key, value]) => [key.toLowerCase(), value]),
          );
          assert.equal(logout.status, 200, 'logout must succeed');
          assert.equal(logoutWireHeaders['clear-site-data'], '"cache"', 'logout must clear the site cache');
          assert.equal(logout.cacheControl, 'no-store', 'logout must stay no-store');

          const loginWire = waitForCdpResponse(
            cdp,
            (event) => new URL(event.response.url).pathname === '/api/team/auth/login',
            'login wire response',
          );
          const login = await page.evaluate(async ({ headers, employeeId, password }) => {
            const csrfResponse = await fetch('/api/team/auth/csrf', { cache: 'no-store' });
            const { csrfToken } = await csrfResponse.json();
            const response = await fetch('/api/team/auth/login', {
              method: 'POST',
              cache: 'no-store',
              headers: { ...headers, 'x-csrf-token': csrfToken },
              body: JSON.stringify({ employeeId, password }),
            });
            return {
              status: response.status,
              clearSiteData: response.headers.get('clear-site-data'),
              cacheControl: response.headers.get('cache-control'),
            };
          }, { headers: authHeaders, employeeId: fixtures.employee.id, password: fixtures.employee.password });
          const loginEvent = await loginWire;
          const loginWireHeaders = Object.fromEntries(
            Object.entries(loginEvent.extraHeaders).map(([key, value]) => [key.toLowerCase(), value]),
          );
          assert.equal(login.status, 200, 'login must succeed');
          assert.equal(loginWireHeaders['clear-site-data'], '"cache"', 'login must clear the site cache');
          assert.equal(login.cacheControl, 'no-store', 'login must stay no-store');
        } finally {
          await context.close();
        }
      });

    } finally {
      await browser.close();
    }
  });
});
