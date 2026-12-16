// Real browser React effects, localStorage and fetch bodies; no app service, user DB or paid provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const syntheticSecret = 'synthetic-client-ui-secret-02';
const storageKey = 'creative-studio-client-diagnostics-v1';
const modules = new Map();
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(filename, entry);
  entry.source = /\.tsx?$/.test(filename) ? ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText : fs.readFileSync(filename, 'utf8');
  const localRequire = createRequire(filename);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const local = request.startsWith('.') ? path.resolve(path.dirname(filename), request) : null;
    const resolved = local && ['', '.ts', '.tsx', '.js'].map((extension) => local + extension)
      .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    entry.deps[request] = bundle(resolved || localRequire.resolve(request));
  }
  return entry.id;
}
const componentId = bundle(path.resolve('components/team/ClientDiagnostics.tsx'));
const operationId = bundle(path.resolve('lib/team-service/client-ui-operation-context.ts'));
const reactId = bundle(require.resolve('react'));
const domId = bundle(require.resolve('react-dom/client'));
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map((m) => `${m.id}:[function(require,module,exports){${m.source}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};const [fn,deps]=modules[id];fn(r=>load(deps[r]),m,m.exports);return m.exports;}
const React=load(${reactId}), Diagnostics=load(${componentId}).default;
const Operations=load(${operationId});
window.beginStepSwitch=Operations.beginClientUiStepSwitch;
load(${domId}).createRoot(document.getElementById('root')).render(
  React.createElement(React.Fragment, null,
    React.createElement(Diagnostics),
    React.createElement(Diagnostics),
  ),
);
window.fixtureLoaded = true;
`;
const server = http.createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  if (request.url === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.end(script);
  } else {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<html data-deployment-mode="server" data-client-version="0.7.1"><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => {
    if (!error.message.includes(syntheticSecret)) pageErrors.push(error.message);
  });
  await page.addInitScript(({ secret, key }) => {
    window.userId = 'alice';
    window.offline = true;
    window.sessionReads = 0;
    window.sent = [];
    window.reportAttempts = [];
    window.reportHeaders = [];
    window.listenerCounts = {};
    const nativeAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = function (type, listener, options) {
      window.listenerCounts[type] = (window.listenerCounts[type] || 0) + 1;
      return nativeAddEventListener(type, listener, options);
    };
    const uuid = '11111111-1111-4111-8111-111111111111';
    window.history.pushState({}, '', `/projects/${uuid}?signature=${secret}`);
    window.operationFailure = new TypeError(`Cannot read properties of null (reading 'timeline') ${secret}`);
    window.operationFailure.stack = [
      `TypeError: Cannot read properties of null (reading 'timeline') ${secret}`,
      `    at renderProject (${location.origin}/_next/static/chunks/app/projects/page-c0ffee.js:31:12?signature=${secret})`,
      `    at ${location.origin}/private/${secret}.tsx:4:5`,
    ].join('\n');
    window.sameFingerprintA = new Error('same fingerprint independent report');
    window.sameFingerprintB = new Error('same fingerprint independent report');
    window.routeFailure = new Error('timeline route changed before send');
    window.ttlFailure = new Error('after operation ttl');
    window.transients = [
      new TypeError('Failed to fetch'),
      Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' }),
      new SyntaxError("Unexpected token '<', \"<!DOCTYPE html>\" is not valid JSON"),
    ];
    window.fetch = async (url, options) => {
      if (url === '/api/team/auth/session') {
        window.sessionReads += 1;
        window.lastSessionUser = window.userId;
        return Response.json({ authenticated: true, user: { id: window.userId } });
      }
      if (url === '/api/team/errors/report') {
        const body = JSON.parse(options.body);
        window.reportAttempts.push({ body, userAtRequest: window.userId, offline: window.offline });
        window.reportHeaders.push({
          clientVersion: options.headers['x-creative-studio-client-version'] ?? null,
          clientApi: options.headers['x-creative-studio-client-api'] ?? null,
        });
        if (window.offline) throw new Error('network_offline');
        window.sent.push({ body, userAtRequest: window.userId });
        return Response.json({ errorId: 'server-event' }, { status: 201 });
      }
      throw new Error('unexpected network request');
    };
    try { localStorage.removeItem(key); } catch { /* optional */ }
  }, { secret: syntheticSecret, key: storageKey });
  await page.goto(origin);
  await page.waitForFunction(() => window.fixtureLoaded && window.sessionReads > 0);
  await page.waitForTimeout(50);
  await page.evaluate(() => {
    const rejection = (reason) => {
      const event = new PromiseRejectionEvent('unhandledrejection', { reason, promise: Promise.resolve() });
      event.preventDefault();
      window.dispatchEvent(event);
    };
    const operationTransition = window.beginStepSwitch();
    window.dispatchEvent(new ErrorEvent('error', {
      error: window.operationFailure,
      message: window.operationFailure.message,
    }));
    window.dispatchEvent(new ErrorEvent('error', {
      error: window.operationFailure,
      message: window.operationFailure.message,
    }));
    operationTransition.complete();
    window.history.pushState({}, '', '/team/errors?signature=hidden');
    window.dispatchEvent(new ErrorEvent('error', {
      error: window.sameFingerprintA,
      message: window.sameFingerprintA.message,
    }));
    window.dispatchEvent(new Event('creative-studio:client-operation-ignore'));
    rejection(window.sameFingerprintB);
    window.dispatchEvent(new ErrorEvent('error', {
      message: 'Uncaught TypeError: Cannot read properties of undefined (reading "scene")',
    }));
    rejection('plain string rejection');
    rejection('plain string rejection');
    const circular = {};
    Object.defineProperties(circular, {
      name: { get() { throw new Error('hostile getter'); } },
      message: { get() { throw new Error('hostile getter'); } },
      cause: { get() { return circular; } },
    });
    rejection(circular);
    rejection(new DOMException('Aborted', 'AbortError'));
    for (const status of [400, 409, 422]) rejection({ response: { status } });
    for (const reason of window.transients) rejection(reason);
    window.history.pushState({}, '', '/team/tasks');
    window.dispatchEvent(new ErrorEvent('error', {
      error: window.routeFailure,
      message: window.routeFailure.message,
    }));
    window.beginStepSwitch();
  });
  await page.waitForFunction((key) => localStorage.getItem(key) !== null, storageKey);
  await page.waitForTimeout(4_150);
  await page.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      error: window.ttlFailure,
      message: window.ttlFailure.message,
    }));
    const primitive = new PromiseRejectionEvent('unhandledrejection', {
      reason: 'plain string rejection',
      promise: Promise.resolve(),
    });
    primitive.preventDefault();
    window.dispatchEvent(primitive);
    window.history.pushState({}, '', '/team/downloads?signature=hidden');
  });
  await page.waitForTimeout(50);
  const rawStored = await page.evaluate((key) => localStorage.getItem(key), storageKey);
  const state = JSON.parse(rawStored);
  assert.equal(state.accounts.length, 1);
  assert.equal(state.accounts[0].userId, 'alice');
  const events = state.accounts[0].events;
  assert.equal(events.length, 9, '过滤、短窗防风暴与独立同指纹事件必须得到精确队列');
  assert.ok(events.every((event) => event.clientEntry === 'browser'));
  assert.ok(events.every((event) => /^\d{4}-\d{2}-\d{2}T/.test(event.capturedAt)));
  const reportHeaders = await page.evaluate(() => window.reportHeaders);
  assert.ok(reportHeaders.length > 0);
  assert.ok(reportHeaders.every((headers) => headers.clientApi === '1'),
    '浏览器诊断 POST 必须始终携带 API 兼容版本');
  assert.ok(reportHeaders.every((headers) => headers.clientVersion === null
    || headers.clientVersion === '0.7.1'), '新事件保留客户端版本，旧事件不伪造版本');
  assert.ok(reportHeaders.some((headers) => headers.clientVersion === '0.7.1'));
  assert.equal(events[0].route, '/projects/<id>');
  assert.equal(events[0].operation, 'switch_step');
  assert.equal(events[0].exceptionType, 'type_error');
  assert.equal(events[0].summaryCode, 'nullish_property_access');
  assert.equal(events[0].fingerprintVersion, 'client-ui-v1');
  assert.equal(events[0].sourceFile, 'static/chunks/app/projects/page-c0ffee.js');
  assert.equal(events[0].sourceLine, 31);
  assert.equal(events[0].sourceColumn, 12);
  assert.equal(events.slice(1).every((event) => !Object.hasOwn(event, 'operation')),
    true, '提交或 TTL 后无关事件不得继承操作');
  assert.equal(events[1].messageFingerprint, events[2].messageFingerprint);
  assert.notEqual(events[1].clientEventId, events[2].clientEventId);
  assert.equal(events[3].exceptionType, 'type_error');
  assert.equal(events[4].exceptionType, 'error');
  assert.equal(events[4].messageFingerprint, events[4].messageFingerprint.toLowerCase());
  assert.equal(events[5].summaryCode, 'unknown_ui_error');
  assert.equal(Object.hasOwn(events[5], 'messageFingerprint'), false);
  assert.equal(events[6].route, '/team/tasks');
  assert.equal(events[7].route, '/team/tasks');
  assert.equal(events[8].messageFingerprint, events[4].messageFingerprint,
    '防风暴窗口失效后相同字符串原因必须能再次上报');
  assert.notEqual(events[8].clientEventId, events[4].clientEventId);
  assert.ok(events.every((event) => Object.hasOwn(event, 'message') === false));
  assert.ok(events.every((event) => Object.hasOwn(event, 'stack') === false));
  assert.ok(events.every((event) => event.route && !event.route.includes('?')));
  assert.equal(rawStored.includes(syntheticSecret), false);
  const listenerCounts = await page.evaluate(() => window.listenerCounts);
  assert.equal(listenerCounts.error, 1, '重复挂载不得安装第二套 error 监听');
  assert.equal(listenerCounts.unhandledrejection, 1, '重复挂载不得安装第二套 rejection 监听');
  assert.equal(listenerCounts['creative-studio:client-ui-operation'], 1, '重复挂载不得安装第二套操作监听');
  assert.deepEqual(pageErrors, []);
  await page.close();

  const reopened = await context.newPage();
  const reopenedErrors = [];
  reopened.on('pageerror', (error) => {
    if (!error.message.includes(syntheticSecret)) reopenedErrors.push(error.message);
  });
  await reopened.addInitScript(({ key }) => {
    window.userId = 'alice';
    window.offline = true;
    window.sessionReads = 0;
    window.sent = [];
    window.reportAttempts = [];
    window.holdNextReport = false;
    const stored = JSON.parse(localStorage.getItem(key));
    const account = stored.accounts.find((candidate) => candidate.userId === 'alice');
    account.updatedAt = Date.now();
    account.events.unshift(
      {
        clientEventId: 'legacy-missing-time', stage: 'client_ui', phase: 'error',
        code: 'ui_runtime_error', route: '/projects/11111111-1111-4111-8111-111111111111?secret=1',
        message: 'legacy raw browser secret', stack: 'legacy raw browser stack',
        messageFingerprint: '1111222233334444', fingerprintVersion: 'client-ui-v1',
      },
      {
        clientEventId: 'legacy-independent-a', stage: 'client_ui', phase: 'error',
        code: 'ui_runtime_error', route: '/team/errors',
        messageFingerprint: 'aaaabbbbccccdddd', fingerprintVersion: 'client-ui-v1',
        sourceFile: 'components/team/TeamErrorsPanel.tsx', sourceLine: 88, sourceColumn: 5,
      },
      {
        clientEventId: 'legacy-independent-b', stage: 'client_ui', phase: 'error',
        code: 'ui_runtime_error', route: '/team/errors',
        messageFingerprint: 'aaaabbbbccccdddd', fingerprintVersion: 'client-ui-v1',
      },
    );
    localStorage.setItem(key, JSON.stringify(stored));
    window.fetch = async (url, options) => {
      if (url === '/api/team/auth/session') {
        window.sessionReads += 1;
        window.lastSessionUser = window.userId;
        return Response.json({ authenticated: true, user: { id: window.userId } });
      }
      if (url === '/api/team/errors/report') {
        const body = JSON.parse(options.body);
        const userAtRequest = window.userId;
        if (options.headers['x-creative-studio-diagnostic-owner'] !== userAtRequest) return new Response(null, { status: 403 });
        if (options.headers['x-creative-studio-client-api'] !== '1'
          || options.headers['x-creative-studio-client-version'] !== '0.7.1') return new Response(null, { status: 426 });
        window.reportAttempts.push({ body, userAtRequest, offline: window.offline });
        if (window.offline) throw new Error('network_offline');
        if (window.holdNextReport) {
          window.holdNextReport = false;
          await new Promise((resolve) => { window.releaseReport = resolve; });
        }
        window.sent.push({ body, userAtRequest });
        return Response.json({ errorId: 'legacy-server-event' }, { status: 201 });
      }
      throw new Error('unexpected network request');
    };
  }, { key: storageKey });
  await reopened.goto(origin);
  await reopened.waitForFunction(() => window.fixtureLoaded && window.sessionReads > 0);
  await reopened.waitForTimeout(100);
  const offlineStored = await reopened.evaluate((key) => localStorage.getItem(key), storageKey);
  const offlineState = JSON.parse(offlineStored);
  const offlineEvents = offlineState.accounts.find((candidate) => candidate.userId === 'alice').events;
  assert.equal(offlineEvents.length, 12, '旧队列三个合法事件与本次九个事件都必须保留');
  const legacyMissing = offlineEvents.find((event) => event.clientEventId === 'legacy-missing-time');
  assert.equal(Object.hasOwn(legacyMissing, 'capturedAt'), false, '旧队列缺捕获时间不得伪造成当前时间');
  assert.equal(legacyMissing.queuedAt,
    new Date(offlineState.accounts.find((candidate) => candidate.userId === 'alice').updatedAt).toISOString(),
    '浏览器旧事件必须使用账号 updatedAt 作为内部排队观察时间');
  assert.equal(legacyMissing.route, '/projects/<id>');
  assert.deepEqual(offlineEvents.filter((event) => event.clientEventId.startsWith('legacy-independent'))
    .map((event) => event.clientEventId), ['legacy-independent-a', 'legacy-independent-b']);
  assert.equal(Object.hasOwn(offlineEvents.find((event) => event.clientEventId === 'legacy-independent-a'),
    'sourceFile'), false, '浏览器旧队列只接受 canonical 构建产物代码位置');
  assert.equal(offlineStored.includes('legacy raw browser'), false, '旧浏览器队列重读后必须清除原文');
  assert.equal(offlineStored.includes(syntheticSecret), false);
  await reopened.evaluate(() => { window.offline = false; window.dispatchEvent(new Event('online')); });
  await reopened.waitForFunction(() => window.sent.length === 12);
  const sent = await reopened.evaluate(() => window.sent);
  assert.ok(sent.every((entry) => entry.userAtRequest === 'alice'));
  assert.ok(sent.every((entry) => !JSON.stringify(entry.body).includes(syntheticSecret)));
  const sentLegacy = sent.filter((entry) => entry.body.clientEventId.startsWith('legacy-'));
  assert.equal(sentLegacy.length, 3);
  assert.ok(sentLegacy.every(({ body }) => body.capturedClientVersion === null), '旧事件不得冒用发送器版本');
  assert.equal(Object.hasOwn(sentLegacy.find((entry) => entry.body.clientEventId === 'legacy-missing-time').body,
    'capturedAt'), false);
  assert.equal(Object.hasOwn(sentLegacy.find((entry) => entry.body.clientEventId === 'legacy-missing-time').body,
    'queuedAt'), false, '浏览器 POST 不得携带内部 queuedAt');
  assert.equal(sentLegacy.find((entry) => entry.body.clientEventId === 'legacy-independent-a').body.route,
    '/team/errors');
  assert.notEqual(sentLegacy.find((entry) => entry.body.clientEventId === 'legacy-independent-a').body.clientEventId,
    sentLegacy.find((entry) => entry.body.clientEventId === 'legacy-independent-b').body.clientEventId);
  const eventBodies = sent.map((entry) => entry.body);
  assert.ok(eventBodies.some((body) => body.route === '/team/tasks'));
  assert.equal(eventBodies.find((body) => body.clientEventId === 'legacy-independent-a').route, '/team/errors',
    '发送时不得用当前下载页重算旧事件路由');
  await reopened.waitForFunction((key) => localStorage.getItem(key) === null, storageKey);
  await reopened.evaluate(() => window.dispatchEvent(new Event('online')));
  await reopened.waitForTimeout(100);
  assert.equal(await reopened.evaluate(() => window.sent.length), 12, '成功确认后不得重发');

  await reopened.evaluate(() => {
    window.history.pushState({}, '', '/team/errors');
    window.holdNextReport = true;
  });
  const attemptsBeforeRace = await reopened.evaluate(() => window.reportAttempts.length);
  await reopened.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      error: new Error('alice held report'), message: 'alice held report',
    }));
    window.dispatchEvent(new ErrorEvent('error', {
      error: new Error('alice must stay in old account'), message: 'alice must stay in old account',
    }));
  });
  await reopened.waitForFunction((baseline) => window.reportAttempts.length > baseline, attemptsBeforeRace);
  const sessionReadsBeforeSwitch = await reopened.evaluate(() => window.sessionReads);
  await reopened.evaluate(() => {
    window.userId = 'bob';
    window.history.pushState({}, '', '/team/tasks');
    window.dispatchEvent(new Event('online'));
  });
  await reopened.waitForFunction((previous) => window.sessionReads > previous, sessionReadsBeforeSwitch);
  await reopened.waitForTimeout(100);
  await reopened.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      error: new Error('bob new account'), message: 'bob new account',
    }));
  });
  await reopened.waitForFunction((key) => {
    try {
      const state = JSON.parse(localStorage.getItem(key));
      return Boolean(state?.accounts?.some((account) => account.userId === 'bob' && account.events.length));
    } catch { return false; }
  }, storageKey);
  const beforeRelease = await reopened.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  assert.equal(beforeRelease.accounts.find((account) => account.userId === 'alice').events.length, 2);
  assert.deepEqual(beforeRelease.accounts.find((account) => account.userId === 'alice').events.map((event) => event.route),
    ['/team/errors', '/team/errors']);
  assert.equal(beforeRelease.accounts.find((account) => account.userId === 'bob').events[0].route, '/team/tasks');
  await reopened.evaluate(() => window.releaseReport());
  await reopened.waitForFunction(() => window.sent.some((entry) => entry.body.clientEventId
    && entry.userAtRequest === 'bob'));
  const switchedSent = await reopened.evaluate(() => window.sent.slice(12));
  const bobSent = switchedSent.filter((entry) => entry.userAtRequest === 'bob');
  assert.ok(bobSent.some((entry) => entry.body.code === 'ui_runtime_error'));
  assert.equal(bobSent.some((entry) => entry.body.route === '/team/errors'), false,
    `旧账号第二条事件不得在新账号会话下发送 ${JSON.stringify({ bobSent, beforeRelease })}`);
  const sentBeforeReturn = await reopened.evaluate(() => window.sent.length);
  await reopened.evaluate(() => {
    window.userId = 'alice';
    window.dispatchEvent(new Event('online'));
  });
  await reopened.waitForFunction((key) => localStorage.getItem(key) === null, storageKey);
  await reopened.waitForFunction((previous) => window.sent.length > previous, sentBeforeReturn);
  const returnedToAlice = await reopened.evaluate(() => window.sent.slice(-1)[0]);
  assert.equal(returnedToAlice.userAtRequest, 'alice');
  assert.equal(returnedToAlice.body.route, '/team/errors');
  assert.deepEqual(reopenedErrors, []);
  await reopened.close();

  const bounded = await context.newPage();
  const boundedErrors = [];
  bounded.on('pageerror', (error) => boundedErrors.push(error.message));
  await bounded.addInitScript(({ key }) => {
    window.userId = 'alice';
    window.offline = true;
    window.fetch = async (url) => {
      if (url === '/api/team/auth/session') return Response.json({ authenticated: true, user: { id: 'alice' } });
      if (url === '/api/team/errors/report') throw new Error('network_offline');
      throw new Error('unexpected network request');
    };
    const now = Date.now();
    const events = Array.from({ length: 105 }, (_, index) => ({
      clientEventId: `bounded-${String(index).padStart(4, '0')}`,
      capturedAt: new Date(now - 1_000).toISOString(),
      stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
      clientEntry: 'browser', route: '/team/errors',
      exceptionType: 'error', summaryCode: 'render_failed',
      messageFingerprint: 'aaaabbbbccccdddd', fingerprintVersion: 'client-ui-v1',
    }));
    events.push({
      clientEventId: 'bounded-missing-capture-recent', stage: 'client_ui', phase: 'error',
      code: 'ui_runtime_error', route: '/team/errors',
    });
    events.push({
      clientEventId: 'bounded-missing-capture-old', queuedAt: new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString(),
      stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', route: '/team/errors',
    });
    events.push({
      clientEventId: 'bounded-expired', capturedAt: new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString(),
      stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', route: '/team/errors',
    });
    localStorage.setItem(key, JSON.stringify({
      schemaVersion: 1,
      accounts: [{ userId: 'alice', updatedAt: now, events }],
    }));
  }, { key: storageKey });
  await bounded.goto(origin);
  await bounded.waitForFunction(() => window.fixtureLoaded);
  await bounded.waitForTimeout(100);
  const boundedState = await bounded.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const boundedEvents = boundedState.accounts.find((account) => account.userId === 'alice').events;
  assert.equal(boundedEvents.length, 100, '浏览器账号队列必须严格有界');
  assert.equal(boundedEvents.some((event) => event.clientEventId === 'bounded-expired'), false,
    '浏览器必须丢弃超过七天的有效捕获时间事件');
  assert.equal(boundedEvents.some((event) => event.clientEventId === 'bounded-missing-capture-old'), false,
    '浏览器必须丢弃超过七天的 queuedAt 旧事件');
  const boundedRecent = boundedEvents.find((event) => event.clientEventId === 'bounded-missing-capture-recent');
  assert.ok(boundedRecent, '缺捕获时间但年轻于 7 天的浏览器旧事件必须仍可读');
  assert.equal(Object.hasOwn(boundedRecent, 'capturedAt'), false);
  assert.match(boundedRecent.queuedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(new Set(boundedEvents.map((event) => event.clientEventId)).size, 100,
    '同指纹的独立事件不得被合并');
  assert.deepEqual(boundedErrors, []);
  await bounded.close();

  const fragile = await context.newPage();
  const fragileErrors = [];
  fragile.on('pageerror', (error) => fragileErrors.push(error.message));
  await fragile.addInitScript(({ key }) => {
    window.userId = 'alice';
    try { localStorage.removeItem(key); } catch { /* optional */ }
    Storage.prototype.setItem = function () { throw new Error('diagnostic_storage_unavailable'); };
    window.fetch = async (url) => {
      if (url === '/api/team/auth/session') return Response.json({ authenticated: true, user: { id: 'alice' } });
      if (url === '/api/team/errors/report') throw new Error('diagnostic_report_unavailable');
      throw new Error('unexpected network request');
    };
  }, { key: storageKey });
  await fragile.goto(origin);
  await fragile.waitForFunction(() => window.fixtureLoaded);
  await fragile.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      error: new Error('storage and report are unavailable'), message: 'storage and report are unavailable',
    }));
    window.workbenchContinued = true;
  });
  await fragile.waitForTimeout(100);
  assert.equal(await fragile.evaluate(() => window.workbenchContinued), true);
  assert.deepEqual(fragileErrors, [], '本地存储或上报失败不得形成新的未处理异常');
  await fragile.close();

  const bridged = await context.newPage();
  await bridged.addInitScript(({ key }) => {
    window.desktopBridge = { reportClientError() { window.desktopCalls = (window.desktopCalls || 0) + 1; } };
    window.browserReports = 0;
    window.fetch = async (url) => {
      if (url === '/api/team/auth/session') return Response.json({ authenticated: true, user: { id: 'alice' } });
      if (url === '/api/team/errors/report') {
        window.browserReports += 1;
        return Response.json({ errorId: 'browser-should-not-report' }, { status: 201 });
      }
      throw new Error('unexpected network request');
    };
    try { localStorage.removeItem(key); } catch { /* optional */ }
  }, { key: storageKey });
  await bridged.goto(origin);
  await bridged.waitForFunction(() => window.fixtureLoaded);
  await bridged.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', {
      error: new Error('bridge owns this capture'), message: 'bridge owns this capture',
    }));
  });
  await bridged.waitForTimeout(100);
  assert.equal(await bridged.evaluate(() => window.browserReports), 0, '桌面桥存在时浏览器收集器不得双采');
  assert.equal(await bridged.evaluate((key) => localStorage.getItem(key), storageKey), null);
  await bridged.close();
  console.log('PASS real browser contract capture, operation TTL, offline replay, old queue and account isolation');
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
