// 隔离服务 + 正式 API：验证首页/错误中心的处理按钮、持久化和诊断保留，同时运行尺寸验收。
// Windows 运行前按 docs/reference/界面尺寸验收.md 设置仓库外的 TEMP/TMP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { SCREENS } from './team-server/ui-acceptance-screens.mjs';
import { FIXTURE_HOOKS } from './team-server/ui-acceptance-fixtures.mjs';

process.env.TEAM_ACCEPTANCE_UI_SCREENS = 'home,errors,errors-admin';
process.env.TEAM_ACCEPTANCE_BROWSER_EVIDENCE_DIR ??= 'outputs/team-client-ui-diagnostics';

const require = createRequire(import.meta.url);
const CJSModule = require('node:module');
const { CLIENT_UI_DIAGNOSTICS_SCRIPT } = require('../dist-desktop/client/ui-diagnostics.js');

const SECOND_EMPLOYEE_ID = 'ui-accept-second';
const SENSITIVE_FIXTURE = 'TICKET04_SECRET Authorization=Bearer-synthetic C:\\private\\raw-stack 机密素材-林视产品主图.png';
const SENSITIVE_HEADER = 'Bearer ticket04-synthetic-signature';
const SENSITIVE_MARKERS = [
  'TICKET04_SECRET', 'Authorization=Bearer-synthetic', 'Bearer-synthetic', 'C:\\private',
  'raw-stack', '机密素材-林视产品主图', 'signature=synthetic', 'ticket04-synthetic-signature',
];
const LONG_ERROR_ID = `ticket04-long-${'a'.repeat(84)}`;
const LONG_OPERATION_ID = `operation-${'b'.repeat(108)}`;
const LONG_ATTEMPT_ID = `attempt-${'c'.repeat(112)}`;
const LONG_TRANSFER_ID = `transfer-${'d'.repeat(112)}`;
const LONG_SOURCE_FILE = `static/chunks/team/${'deeply-nested-diagnostic-'.repeat(3)}panel.js`;
const LONG_FINGERPRINT = 'deadbeef'.repeat(4);
const LINKED_TASK_ID = 'ticket04-linked-task';
const records = new WeakMap();
const closedLoop = { A: {}, B: {}, C: {}, D: {}, E: {}, F: {}, G: {} };
let ticketFixtures = null;

function closedLoopDebug(message, details = undefined) {
  if (process.env.TEAM_ACCEPTANCE_CLOSED_LOOP_DEBUG !== '1') return;
  console.error(`[closed-loop] ${message}${details === undefined ? '' : ` ${JSON.stringify(details)}`}`);
}

function loadCompiledRemoteHost() {
  const originalLoad = CJSModule._load;
  CJSModule._load = function loadWithElectronStub(request, parent, isMain) {
    if (request === 'electron') return {
      app: { getVersion: () => '0.7.1' },
      dialog: {},
      shell: { showItemInFolder() {} },
      session: {},
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../dist-desktop/client/remote-host.js');
  } finally {
    CJSModule._load = originalLoad;
  }
}

function createDesktopSessionHarness(initialSession, origin) {
  const cookieJar = new Map();
  const postedBodies = [];
  const postedHeaders = [];
  let offlineReports = false;
  const replaceSession = (next) => {
    cookieJar.clear();
    for (const pair of next?.cookies ?? []) {
      const separator = pair.indexOf('=');
      if (separator > 0) cookieJar.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  };
  replaceSession(initialSession);
  const session = {
    cookies: {
      async get() {
        return [...cookieJar].map(([name, value]) => ({ name, value }));
      },
      on() {},
    },
    async clearCache() {},
    async clearStorageData() {},
    async fetch(url, options = {}) {
      const requestUrl = new URL(String(url));
      const headers = new Headers(options.headers);
      if (!headers.has('cookie')) {
        headers.set('cookie', [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; '));
      }
      if (!headers.has('x-creative-studio-client-version')) {
        headers.set('x-creative-studio-client-version', '0.7.1');
      }
      if (!headers.has('x-creative-studio-client-api')) {
        headers.set('x-creative-studio-client-api', '1');
      }
      if (requestUrl.pathname === '/api/team/errors/report') {
        if (offlineReports) throw new TypeError('synthetic desktop network offline');
        postedBodies.push(JSON.parse(options.body));
        postedHeaders.push({
          clientVersion: headers.get('x-creative-studio-client-version'),
          clientApi: headers.get('x-creative-studio-client-api'),
          contentType: headers.get('content-type'),
          accept: headers.get('accept'),
        });
      }
      const response = await fetch(requestUrl, { ...options, headers });
      for (const cookie of response.headers.getSetCookie?.() ?? []) {
        const pair = cookie.split(';', 1)[0];
        const separator = pair.indexOf('=');
        if (separator <= 0) continue;
        const name = pair.slice(0, separator);
        const value = pair.slice(separator + 1);
        if (value) cookieJar.set(name, value);
        else cookieJar.delete(name);
      }
      return response;
    },
  };
  return {
    origin,
    session,
    postedBodies,
    postedHeaders,
    replaceSession,
    setOffline(value) { offlineReports = value; },
  };
}

async function startCompiledDesktopStack(harness, stateRoot) {
  const { RemoteClientController } = loadCompiledRemoteHost();
  const remote = new RemoteClientController({
    origin: harness.origin,
    stateRoot,
    isQuitRequested: () => false,
    setIpcHandlerRemover() {},
    clearIpcHandlers() {},
    onWindowClosed() {},
    shutdown: async () => {},
  }, harness.session);
  await remote.start();
  return remote;
}

async function waitForErrorByClientEvent(ctx, clientEventId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const db = await ctx.openIsolatedDatabase();
    try {
      const row = db.prepare(`SELECT id, clientEventId, actorUserId, createdAt, capturedAt,
        clientEntry, clientVersion, clientRoute, clientOperation, exceptionType, summaryCode,
        messageFingerprint, fingerprintVersion, sourceFile, sourceLine, sourceColumn
        FROM team_error_records WHERE clientEventId = ?`).get(clientEventId);
      if (row) return row;
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`未等到桌面真实链路写入记录：${clientEventId}`);
}

async function findUserIdByEmployeeId(ctx, employeeId) {
  const db = await ctx.openIsolatedDatabase();
  try {
    return db.prepare('SELECT id FROM team_users WHERE employeeId = ?').pluck().get(employeeId);
  } finally {
    db.close();
  }
}

function triggerProductionDesktopError(remote, {
  origin,
  pathname,
  error,
  operation = undefined,
}) {
  const listeners = new Map();
  let bridgePayload = null;
  const fakeWindow = {
    addEventListener(name, listener) {
      const entries = listeners.get(name) ?? [];
      entries.push(listener);
      listeners.set(name, entries);
    },
    removeEventListener() {},
    location: { pathname, origin },
    desktopBridge: {
      reportClientError(input) {
        bridgePayload = structuredClone(input);
        remote.reportUiError(input);
      },
    },
  };
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(fakeWindow, { randomUUID });
  if (operation) {
    listeners.get('creative-studio:client-ui-operation')[0]({
      detail: {
        version: 1,
        action: 'begin',
        operation,
        transitionId: `ticket04-${randomUUID()}`,
      },
    });
  }
  listeners.get('error')[0]({ error, message: error.message });
  assert.ok(bridgePayload, '生产注入脚本必须产生桥接正文');
  return bridgePayload;
}

function ticketProjectFailure(ctx) {
  const failure = new TypeError(
    `项目时间线无法读取 Authorization=${SENSITIVE_FIXTURE} 机密素材-林视产品主图.png`,
  );
  failure.stack = [
    `TypeError: ${failure.message}`,
    `    at renderProject (${ctx.api.baseUrl}/_next/static/chunks/app/projects/page-ticket04.js:44:9?signature=${encodeURIComponent(SENSITIVE_FIXTURE)})`,
  ].join('\n');
  return failure;
}

async function captureDesktopUiFailure(ctx, session, label, failure, pathname, operation) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lins-desktop-${label}-`));
  const harness = createDesktopSessionHarness(session, ctx.api.baseUrl);
  const remote = await startCompiledDesktopStack(harness, stateRoot);
  try {
    const bridgePayload = triggerProductionDesktopError(remote, {
      origin: ctx.api.baseUrl,
      pathname,
      error: failure,
      operation,
    });
    const row = await waitForErrorByClientEvent(ctx, bridgePayload.clientEventId);
    for (let attempt = 0; attempt < 100 && !harness.postedBodies.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(harness.postedBodies.length, 1, '真实发送器必须完成一次 POST');
    assert.equal(harness.postedHeaders[0].clientVersion, '0.7.1',
      '真实桥接必须保留客户端版本以通过兼容闸门');
    assert.equal(bridgePayload.clientEntry, 'thin_client');
    assert.equal(row.clientEntry, 'thin_client');
    assert.equal(row.clientOperation, operation ?? null);
    assert.equal(row.exceptionType, 'type_error');
    assertSensitiveAbsent(JSON.stringify({ bridgePayload, postedBody: harness.postedBodies[0], row }),
      '桌面桥接/队列/正文/记录');
    const localState = fs.readdirSync(stateRoot, { recursive: true })
      .filter((entry) => String(entry).endsWith('.json'))
      .map((entry) => fs.readFileSync(path.join(stateRoot, String(entry)), 'utf8'))
      .join('\n');
    assertSensitiveAbsent(localState, '桌面本地诊断文件');
    return {
      errorId: row.id,
      receivedAt: row.createdAt,
      bridgePayload,
      postedBody: harness.postedBodies[0],
      row,
    };
  } finally {
    await remote.stop();
    fs.rmSync(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function captureDesktopProjectError(ctx) {
  const captured = await captureDesktopUiFailure(
    ctx,
    ctx.employeeSession,
    'bridge',
    ticketProjectFailure(ctx),
    `/projects/${ctx.project.id}?signature=${encodeURIComponent(SENSITIVE_FIXTURE)}`,
    'switch_step',
  );
  const { bridgePayload, row } = captured;
  assert.equal(bridgePayload.route, '/projects/<id>');
  assert.equal(bridgePayload.operation, 'switch_step');
  assert.equal(bridgePayload.exceptionType, 'type_error');
  assert.equal(bridgePayload.sourceFile, 'static/chunks/app/projects/page-ticket04.js');
  assert.deepEqual([bridgePayload.sourceLine, bridgePayload.sourceColumn], [44, 9]);
  assert.equal(row.sourceFile, 'static/chunks/app/projects/page-ticket04.js');
  closedLoop.A.desktop = {
    passed: true,
    errorId: row.id,
    route: row.clientRoute,
    operation: row.clientOperation,
    exceptionType: row.exceptionType,
    source: `${row.sourceFile}:${row.sourceLine}:${row.sourceColumn}`,
    clientVersion: row.clientVersion,
    capturedAt: row.capturedAt,
    receivedAt: row.createdAt,
  };
  return captured;
}

async function waitForDiagnosticPending(remote, clientEventId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (remote.diagnostics?.pending().some((event) => event.clientEventId === clientEventId)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`诊断未进入真实桌面队列：${clientEventId}`);
}

async function exerciseDesktopOfflineRestartAndAccountSwitch(ctx, secondSession) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lins-desktop-recovery-'));
  const harness = createDesktopSessionHarness(ctx.employeeSession, ctx.api.baseUrl);
  let remote = await startCompiledDesktopStack(harness, stateRoot);
  try {
    harness.setOffline(true);
    const offlineFailure = new TypeError('offline queue keeps this project failure');
    const offlinePayload = triggerProductionDesktopError(remote, {
      origin: ctx.api.baseUrl,
      pathname: `/projects/${ctx.project.id}`,
      error: offlineFailure,
    });
    await waitForDiagnosticPending(remote, offlinePayload.clientEventId);
    const queuedBeforeRestart = remote.diagnostics.pending()
      .find((event) => event.clientEventId === offlinePayload.clientEventId);
    assert.equal(queuedBeforeRestart.capturedAt, offlinePayload.capturedAt);

    await remote.stop();
    harness.setOffline(false);
    remote = await startCompiledDesktopStack(harness, stateRoot);
    const restartedRow = await waitForErrorByClientEvent(ctx, offlinePayload.clientEventId);
    assert.equal(restartedRow.capturedAt, offlinePayload.capturedAt,
      '重启后必须保留捕获时间');
    assert.ok(Date.parse(restartedRow.createdAt) > Date.parse(offlinePayload.capturedAt),
      '服务端收到时间必须独立于客户端捕获时间');

    harness.setOffline(true);
    const heldFailure = new TypeError('account switch keeps this employee event');
    const heldPayload = triggerProductionDesktopError(remote, {
      origin: ctx.api.baseUrl,
      pathname: '/team/downloads',
      error: heldFailure,
    });
    await waitForDiagnosticPending(remote, heldPayload.clientEventId);
    harness.replaceSession(secondSession);
    await remote.transfers.synchronizeIdentity();
    harness.setOffline(false);
    const secondFailure = new TypeError('second employee new independent event');
    const secondPayload = triggerProductionDesktopError(remote, {
      origin: ctx.api.baseUrl,
      pathname: '/settings',
      error: secondFailure,
    });
    const secondRow = await waitForErrorByClientEvent(ctx, secondPayload.clientEventId);
    const secondUserId = await findUserIdByEmployeeId(ctx, SECOND_EMPLOYEE_ID);
    assert.equal(secondRow.actorUserId, secondUserId, '切号后的新事件必须归新账号');

    harness.replaceSession(ctx.employeeSession);
    await remote.transfers.synchronizeIdentity();
    const heldRow = await waitForErrorByClientEvent(ctx, heldPayload.clientEventId);
    assert.equal(heldRow.actorUserId, restartedRow.actorUserId,
      '切回原账号后旧队列只能归原账号');
    assert.equal(heldRow.capturedAt, heldPayload.capturedAt);
    closedLoop.C = {
      passed: true,
      offlineClientEventId: offlinePayload.clientEventId,
      restartedReceivedAt: restartedRow.createdAt,
      preservedCapturedAt: restartedRow.capturedAt,
      heldEmployeeActor: heldRow.actorUserId,
      switchedActor: secondRow.actorUserId,
      switchedFromEmployee:
        heldRow.actorUserId !== secondRow.actorUserId,
    };
  } finally {
    await remote.stop();
    fs.rmSync(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function captureBrowserCanvasError(page, ctx) {
  if (ticketFixtures?.browserCapture) return ticketFixtures.browserCapture;
  closedLoopDebug('browser:wait-installed');
  await page.waitForFunction(() => window.__creativeStudioBrowserDiagnosticsInstalled === true);
  const canvasRoute = `/canvas/${randomUUID()}?signature=${encodeURIComponent(SENSITIVE_FIXTURE)}`;
  let captured = null;
  for (let attempt = 0; attempt < 3 && !captured; attempt += 1) {
    const responsePromise = page.waitForResponse((response) => {
      if (response.request().method() !== 'POST'
        || new URL(response.url()).pathname !== '/api/team/errors/report') return false;
      try {
        const body = response.request().postDataJSON();
        return body?.exceptionType === 'range_error' && body?.route === '/canvas/<id>';
      } catch {
        return false;
      }
    }, { timeout: 20_000 }).catch(() => null);
    await page.evaluate((route) => {
      window.history.pushState({}, '', route);
      const failure = new RangeError('Invalid array length');
      failure.stack = 'RangeError: Invalid array length';
      failure.cause = new Error(
        'Authorization=Bearer-synthetic C:\\private\\raw-stack '
        + '机密素材-林视产品主图.png?signature=synthetic',
      );
      window.dispatchEvent(new ErrorEvent('error', { error: failure, message: failure.message }));
      window.history.pushState({}, '', '/team/errors');
    }, canvasRoute);
    const response = await responsePromise;
    if (!response) {
      closedLoopDebug('browser:response-timeout', { attempt });
      await page.waitForTimeout(150);
      continue;
    }
    const body = response.request().postDataJSON();
    closedLoopDebug('browser:response', {
      attempt, status: response.status(), clientVersion: body.clientVersion,
    });
    if (!response.ok()) {
      throw new Error('浏览器诊断 POST 失败，状态码 ' + response.status());
    }
    const row = await waitForErrorByClientEvent(ctx, body.clientEventId);
    closedLoopDebug('browser:record-db');
    captured = { row, postedBody: body, routeAfterError: new URL(page.url()).pathname };
  }
  assert.ok(captured, '真实浏览器 ClientDiagnostics 必须把画布错误发送到隔离服务');
  assert.equal(captured.postedBody.clientEntry, 'browser');
  assert.equal(captured.postedBody.route, '/canvas/<id>', 'SPA 切页后发送时必须保留出错瞬间的页面');
  assert.equal(captured.routeAfterError, '/team/errors');
  assert.equal(Object.hasOwn(captured.postedBody, 'operation'), false, '无显式操作上下文时必须未知');
  assert.equal(captured.postedBody.exceptionType, 'range_error');
  assert.equal(captured.postedBody.summaryCode, 'unknown_ui_error', '数组长度错误不代表访问了不存在的索引');
  assert.equal(Object.hasOwn(captured.postedBody, 'sourceFile'), false, '无同源可用位置时不得编造位置');
  assert.equal(captured.row.clientRoute, '/canvas/<id>');
  assert.equal(captured.row.clientOperation, null);
  assert.equal(captured.row.sourceFile, null);
  assert.equal(captured.row.clientVersion, '0.7.1');
  assertSensitiveAbsent(JSON.stringify(captured), '浏览器采集/正文/记录');
  assertSensitiveAbsent(await page.locator('body').innerText(), '浏览器错误页面');
  closedLoopDebug('browser:verified');
  closedLoop.A.browser = {
    passed: true,
    errorId: captured.row.id,
    route: captured.row.clientRoute,
    routeAfterSend: captured.routeAfterError,
    operation: captured.row.clientOperation,
    exceptionType: captured.row.exceptionType,
    source: null,
    clientVersion: captured.row.clientVersion,
    capturedAt: captured.row.capturedAt,
    receivedAt: captured.row.createdAt,
  };
  return captured;
}

function uiDiagnostic(key, overrides = {}) {
  return {
    clientEventId: key,
    stage: 'client_ui',
    phase: 'error',
    code: 'ui_runtime_error',
    clientEntry: 'browser',
    route: '/settings',
    operation: 'switch_step',
    exceptionType: 'error',
    summaryCode: 'render_failed',
    messageFingerprint: '1111222233334444',
    fingerprintVersion: 'client-ui-v1',
    sourceFile: 'static/chunks/app/settings/page-abc123.js',
    sourceLine: 28,
    sourceColumn: 9,
    ...overrides,
  };
}

async function insertLongDiagnostic(ctx, employeeUserId) {
  const db = await ctx.openIsolatedDatabase();
  try {
    db.prepare(`INSERT INTO team_error_records (
      id, actorUserId, module, taskId, operationId, attemptId, scopeType, scopeId,
      stage, code, statusCode, safeMessage, clientVersion, serverReleaseId, configVersion,
      clientEventId, transferId, phase, eventKey, origin, outcome, createdAt,
      clientEntry, capturedAt, clientRoute, clientOperation, exceptionType, summaryCode,
      messageFingerprint, fingerprintVersion, sourceFile, sourceLine, sourceColumn
    ) VALUES (
      ?, ?, 'client', NULL, ?, ?, NULL, NULL,
      'client_ui', 'ui_runtime_error', NULL, '客户端界面运行失败', ?, ?, ?,
      'ticket03-long-event', ?, 'error', NULL, 'client', 'final', ?,
      'browser', ?, '/team/errors', 'open_preview', 'range_error', 'invalid_index_access',
      ?, 'client-ui-v1', ?, 314159, 27
    )`).run(
      LONG_ERROR_ID,
      employeeUserId,
      LONG_OPERATION_ID,
      LONG_ATTEMPT_ID,
      `7.7.7-${'e'.repeat(50)}`,
      `release-${'f'.repeat(50)}`,
      `config-${'g'.repeat(50)}`,
      LONG_TRANSFER_ID,
      new Date().toISOString(),
      new Date(Date.now() - 20 * 60_000).toISOString(),
      LONG_FINGERPRINT,
      LONG_SOURCE_FILE,
    );
  } finally {
    db.close();
  }
}

async function insertLinkedTaskPrincipal(ctx, employeeUserId) {
  const db = await ctx.openIsolatedDatabase();
  try {
    db.prepare(`INSERT INTO team_task_principals (
      module, taskId, actorUserId, scopeType, scopeId, creationSnapshot, roleAtAcceptance, createdAt
    ) VALUES ('images', ?, ?, 'project', ?, '{}', 'employee', ?)`).run(
      LINKED_TASK_ID,
      employeeUserId,
      ctx.project.id,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}

FIXTURE_HOOKS.clientUiTicket04 = async (ctx) => {
  if (ticketFixtures) return ctx;
  const second = await ctx.api.createEmployee(ctx.adminSession, {
    employeeId: SECOND_EMPLOYEE_ID,
    displayName: '界面验收第二员工',
  });
  const secondSession = await ctx.api.activate(
    SECOND_EMPLOYEE_ID,
    second.credential,
    `ticket03-${randomUUID()}`,
  );
  const db = await ctx.openIsolatedDatabase();
  let employeeUserId;
  try {
    employeeUserId = db.prepare('SELECT id FROM team_users WHERE employeeId = ?')
      .pluck().get(ctx.employee.employeeId);
  } finally {
    db.close();
  }
  assert.ok(employeeUserId, '诊断夹具必须拿到员工的用户编号');

  const report = (session, body) => ctx.api.json(
    session,
    '/api/team/errors/report',
    'POST',
    body,
    201,
  );
  const staleReport = await ctx.api.raw(secondSession, '/api/team/errors/report', {
    method: 'POST',
    headers: { 'x-creative-studio-diagnostic-owner': employeeUserId },
    json: uiDiagnostic('ticket04-stale-account'),
  });
  assert.equal(staleReport.status, 403, 'Cookie 先于身份轮询切换时必须拒绝错投');
  const checkDb = await ctx.openIsolatedDatabase();
  try {
    assert.equal(checkDb.prepare('SELECT COUNT(*) FROM team_error_records WHERE clientEventId = ?')
      .pluck().get('ticket04-stale-account'), 0);
  } finally {
    checkDb.close();
  }
  const desktopCapture = await captureDesktopProjectError(ctx);
  const targetLookup = await ctx.api.json(
    ctx.employeeSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  );
  const target = targetLookup.items[0];
  assert.equal(target?.errorId, desktopCapture.errorId, '按编号必须能读回真实桌面采集记录');
  const projectRoute = `/projects/${ctx.project.id}`;
  const projectPath = `/projects/${ctx.project.id}?signature=${encodeURIComponent(SENSITIVE_FIXTURE)}`;
  const aliceSecondCapture = await captureDesktopUiFailure(
    ctx,
    ctx.employeeSession,
    'b-alice-second',
    ticketProjectFailure(ctx),
    projectPath,
    'switch_step',
  );
  const bobCapture = await captureDesktopUiFailure(
    ctx,
    secondSession,
    'b-bob',
    ticketProjectFailure(ctx),
    projectPath,
    'switch_step',
  );
  const sameClassCaptures = [desktopCapture, aliceSecondCapture, bobCapture];
  assert.equal(new Set(sameClassCaptures.map((capture) => capture.postedBody.clientEventId)).size, 3,
    'B 的三条独立报告必须来自三次真实采集，而不是手工复制最终正文');
  for (const capture of sameClassCaptures) {
    assert.equal(capture.postedBody.route, '/projects/<id>');
    assert.equal(capture.postedBody.exceptionType, 'type_error');
    assert.equal(capture.postedBody.summaryCode, desktopCapture.postedBody.summaryCode,
      'B 的三条报告必须属于同一摘要分类');
    assert.equal(capture.postedBody.messageFingerprint,
      desktopCapture.postedBody.messageFingerprint, 'B 的三条报告必须属于同一指纹组');
    assert.equal(capture.row.messageFingerprint, capture.postedBody.messageFingerprint);
  }
  const aliceUserId = await findUserIdByEmployeeId(ctx, ctx.employee.employeeId);
  const bobUserId = await findUserIdByEmployeeId(ctx, SECOND_EMPLOYEE_ID);
  assert.deepEqual(sameClassCaptures.map((capture) => capture.row.actorUserId),
    [aliceUserId, aliceUserId, bobUserId], 'B 必须来自 Alice/Alice/Bob 三次真实桌面上报');

  const shared = uiDiagnostic('ticket04-shared-probe', {
    clientEntry: desktopCapture.postedBody.clientEntry,
    capturedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    route: desktopCapture.postedBody.route,
    operation: desktopCapture.postedBody.operation,
    exceptionType: desktopCapture.postedBody.exceptionType,
    summaryCode: desktopCapture.postedBody.summaryCode,
    messageFingerprint: desktopCapture.postedBody.messageFingerprint,
    fingerprintVersion: desktopCapture.postedBody.fingerprintVersion,
    sourceFile: desktopCapture.postedBody.sourceFile,
    sourceLine: desktopCapture.postedBody.sourceLine,
    sourceColumn: desktopCapture.postedBody.sourceColumn,
  });
  const statsBeforeReplay = (await ctx.api.json(
    ctx.adminSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  )).items[0].similarStats;
  const replayed = await report(ctx.employeeSession, {
    ...desktopCapture.postedBody,
  });
  assert.equal(replayed.errorId, target.errorId, '同一 clientEventId 网络重放必须保持原编号');
  const statsAfterReplay = (await ctx.api.json(
    ctx.adminSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  )).items[0].similarStats;
  assert.deepEqual(
    normalizeSimilarStats(statsAfterReplay),
    normalizeSimilarStats(statsBeforeReplay),
    '网络重放不得增加统计',
  );
  assert.equal(statsAfterReplay.reportCount, 3);
  assert.equal(statsAfterReplay.accountCount, 2);

  const variants = {
    page: await report(ctx.employeeSession, {
      ...shared,
      clientEventId: 'ticket04-variant-page',
      route: '/settings',
    }),
    category: await report(ctx.employeeSession, {
      ...shared,
      clientEventId: 'ticket04-variant-category',
      exceptionType: 'range_error',
      summaryCode: 'invalid_index_access',
    }),
    fingerprint: await report(ctx.employeeSession, {
      ...shared,
      clientEventId: 'ticket04-variant-fingerprint',
      messageFingerprint: 'abcdef0123456789',
    }),
    missingFingerprint: await report(ctx.employeeSession, {
      ...shared,
      clientEventId: 'ticket04-variant-missing-fingerprint',
      messageFingerprint: undefined,
      fingerprintVersion: undefined,
    }),
  };
  const variantStats = {};
  for (const [key, record] of Object.entries(variants)) {
    variantStats[key] = (await ctx.api.json(
      ctx.adminSession,
      `/api/team/errors?errorId=${encodeURIComponent(record.errorId)}`,
    )).items[0].similarStats;
  }
  assert.equal(variantStats.page.reportCount, 1);
  assert.equal(variantStats.category.reportCount, 1);
  assert.equal(variantStats.fingerprint.reportCount, 1);
  assert.equal(variantStats.missingFingerprint.status, 'insufficient_info');

  const otherClass = await report(ctx.employeeSession, uiDiagnostic('ticket03-other-class', {
    clientEntry: 'browser',
    route: `/canvas/${randomUUID()}`,
    operation: 'open_preview',
    exceptionType: 'range_error',
    summaryCode: 'invalid_index_access',
    messageFingerprint: '89abcdef01234567',
    sourceFile: 'static/chunks/app/canvas/page-ghi789.js',
    sourceLine: 57,
    sourceColumn: 11,
  }));
  const legacy = await report(ctx.employeeSession, {
    clientEventId: 'ticket03-legacy',
    stage: 'client_ui',
    phase: 'error',
    code: 'ui_runtime_error',
  });
  const resolution = await report(ctx.employeeSession, uiDiagnostic('ticket03-resolution', {
    clientEntry: 'thin_client',
    route: projectRoute,
    operation: 'open_preview',
    exceptionType: 'type_error',
    summaryCode: 'nullish_property_access',
    messageFingerprint: 'fedcba9876543210',
    sourceFile: 'static/chunks/app/team/errors-panel-abc123.js',
    sourceLine: 88,
    sourceColumn: 5,
  }));
  const unsafe = await report(ctx.employeeSession, uiDiagnostic('ticket04-malicious-extensions', {
    clientEntry: 'thin_client',
    capturedAt: '2026-12-15 12:00:00 +08:00',
    route: `https://studio.example.test/private/${encodeURIComponent(SENSITIVE_FIXTURE)}?token=${encodeURIComponent(
      SENSITIVE_FIXTURE,
    )}`,
    operation: 'click_anything',
    exceptionType: 'CustomSecretError',
    summaryCode: 'raw diagnostic sentence',
    messageFingerprint: 'NOT-A-FINGERPRINT',
    fingerprintVersion: 'client-ui-v99',
    sourceFile: SENSITIVE_FIXTURE,
    sourceLine: 0,
    sourceColumn: -1,
    message: SENSITIVE_FIXTURE,
    stack: `Authorization: Bearer-synthetic\nC:\\private\\raw-stack\n${SENSITIVE_FIXTURE}`,
    headers: { authorization: `Bearer ${SENSITIVE_FIXTURE}` },
    materialName: '机密素材-林视产品主图.png',
    materialPath: 'C:\\private\\raw-stack\\机密素材-林视产品主图.png',
    query: `?signature=${encodeURIComponent(SENSITIVE_FIXTURE)}`,
    queuedAt: new Date().toISOString(),
  }));
  {
    const db = await ctx.openIsolatedDatabase();
    try {
      const stored = db.prepare('SELECT * FROM team_error_records WHERE id = ?').get(unsafe.errorId);
      assert.ok(stored, '恶意扩展字段的基础报告仍须按白名单接收');
      assertSensitiveAbsent(JSON.stringify(stored), '隔离数据库记录');
      assert.equal(Object.hasOwn(stored, 'queuedAt'), false, '内部 queuedAt 不得进入数据库记录');
      assert.equal(stored.clientRoute, null);
      assert.equal(stored.exceptionType, null);
      assert.equal(stored.messageFingerprint, null);
      assert.equal(stored.sourceFile, null);
      closedLoop.D = {
        database: true,
        acceptedBaseEvent: true,
      };
    } finally {
      db.close();
    }
  }
  const whitespaceTask = await report(ctx.employeeSession, {
    ...shared,
    clientEventId: 'ticket04-whitespace-task',
    taskId: '   ',
    messageFingerprint: '0f0e0d0c0b0a0908',
  });
  assert.equal(whitespaceTask.taskId, null, '空白 taskId 不得持久化为任务关联');
  assert.equal(whitespaceTask.taskAssociation, 'unknown');
  assert.equal(whitespaceTask.impactLabel, '生产影响未知');
  assert.equal(whitespaceTask.taskHref, null);
  closedLoop.D.whitespaceTaskRejected = true;
  const forgedSource = await report(ctx.employeeSession, {
    ...shared,
    clientEventId: 'ticket04-forged-source-location',
    messageFingerprint: 'f0e1d2c3b4a59687',
    sourceFile: 'components/team/TeamErrorsPanel.tsx',
    sourceLine: 88,
    sourceColumn: 5,
  });
  assert.equal(forgedSource.sourceLocation, null, '任意相对源码名不得作为代码位置保存');
  assert.equal(forgedSource.classification, 'classified', '丢弃伪造代码位置后基础报告仍须有效');
  closedLoop.D.forgedSourceDropped = true;
  const invalidPair = await ctx.api.raw(ctx.employeeSession, '/api/team/errors/report', {
    method: 'POST',
    json: {
      ...shared,
      clientEventId: 'ticket04-invalid-phase-code',
      phase: 'error',
      code: 'unhandled_rejection',
    },
  });
  assert.equal(invalidPair.status, 400, 'API 必须拒绝不符合固定组合的 client_ui phase/code');
  closedLoop.D.invalidPairRejected = invalidPair.status;
  const forgedAssociation = await ctx.api.raw(ctx.employeeSession, '/api/team/errors/report', {
    method: 'POST',
    headers: {
      authorization: SENSITIVE_HEADER,
      'x-synthetic-signature': SENSITIVE_HEADER,
    },
    json: {
      ...shared,
      clientEventId: 'ticket04-forged-association',
      taskId: 'forged-task-outside-principal',
      resourceType: 'project',
      resourceId: ctx.project.id,
      message: SENSITIVE_FIXTURE,
    },
  });
  assert.equal(forgedAssociation.status, 403, '伪造任务或资源关联必须拒绝');
  closedLoop.D.rejectedForgedAssociation = forgedAssociation.status;
  await insertLongDiagnostic(ctx, employeeUserId);
  await insertLinkedTaskPrincipal(ctx, employeeUserId);
  const crossAccountTask = await ctx.api.raw(secondSession, '/api/team/errors/report', {
    method: 'POST',
    json: {
      ...shared,
      clientEventId: 'ticket04-cross-account-task',
      taskId: LINKED_TASK_ID,
    },
  });
  assert.equal(crossAccountTask.status, 403, '不能借已确权任务替其他账号上报');
  closedLoop.D.crossAccountTaskAssociation = crossAccountTask.status;
  const linked = await report(ctx.employeeSession, uiDiagnostic('ticket03-linked', {
    taskId: LINKED_TASK_ID,
    route: '/team/tasks',
    exceptionType: 'reference_error',
    summaryCode: 'undefined_reference',
    messageFingerprint: 'cafebabecafebabe',
  }));
  await ctx.api.json(
    ctx.adminSession,
    `/api/team/errors/${encodeURIComponent(target.errorId)}/resolve`,
    'POST',
    {},
  );
  const statsAfterProcessing = (await ctx.api.json(
    ctx.adminSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  )).items[0].similarStats;
  assert.deepEqual(
    normalizeSimilarStats(statsAfterProcessing),
    normalizeSimilarStats(statsAfterReplay),
    '标记已处理不得改变历史统计',
  );
  const targetWithStats = (await ctx.api.json(
    ctx.adminSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  )).items[0];
  const resolvedExact = await ctx.api.json(
    ctx.employeeSession,
    `/api/team/errors?errorId=${encodeURIComponent(desktopCapture.errorId)}`,
  );
  assert.equal(resolvedExact.items.length, 1);
  assert.ok(resolvedExact.items[0].resolvedAt, '按编号必须能找到已处理记录');
  closedLoop.E = {
    passed: true,
    legacyBaseRowAccepted: true,
    resolvedExactLookup: true,
  };
  closedLoop.F.linkedTaskProbe = 'synthetic API fixture; authorization probe only, not a production capture path';
  await exerciseDesktopOfflineRestartAndAccountSwitch(ctx, secondSession);
  closedLoop.B = {
    passed: true,
    capturePath: 'compiled desktop injection -> remote-host reporter -> account queue -> HTTP -> isolated service',
    actualCaptureCount: sameClassCaptures.length,
    actualActors: ['Alice', 'Alice', 'Bob'],
    actualClientEventIds: sameClassCaptures.map((capture) => capture.postedBody.clientEventId),
    networkReplay: 'already-captured posted body for Alice event 1',
    reportCount: statsAfterProcessing.reportCount,
    accountCount: statsAfterProcessing.accountCount,
    replayStable: true,
    processingStable: true,
    variants: Object.keys(variants),
    variantStats,
  };

  ticketFixtures = {
    target: targetWithStats,
    desktopCapture,
    variants,
    statsStable: {
      beforeReplay: statsBeforeReplay,
      afterReplay: statsAfterReplay,
      afterProcessing: statsAfterProcessing,
    },
    unsafe,
    forgedAssociation: { status: forgedAssociation.status },
    otherClass,
    legacy,
    resolution,
    linked,
    long: { errorId: LONG_ERROR_ID },
    second: { errorId: bobCapture.errorId },
    longExpected: {
      operationId: LONG_OPERATION_ID,
      attemptId: LONG_ATTEMPT_ID,
      transferId: LONG_TRANSFER_ID,
      sourceFile: LONG_SOURCE_FILE,
      fingerprint: LONG_FINGERPRINT,
    },
  };
  assert.ok(ticketFixtures.desktopCapture.errorId,
    '闭环夹具必须通过实际编译的桌面注入脚本、桥接、队列和发送器产生记录');
  return ctx;
};

async function reportError(page) {
  const eventId = randomUUID();
  return page.evaluate(async (clientEventId) => {
    const csrf = await (await fetch('/api/team/auth/csrf')).json();
    const response = await fetch('/api/team/errors/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf.csrfToken },
      body: JSON.stringify({
        clientEventId,
        stage: 'client_ui',
        phase: 'error',
        code: 'ui_runtime_error',
      }),
    });
    if (!response.ok) throw new Error(`fixture report: ${response.status}`);
    return response.json();
  }, eventId);
}

function assertSensitiveAbsent(value, label) {
  for (const forbidden of SENSITIVE_MARKERS) {
    assert.equal(String(value).includes(forbidden), false, `${label} 不得包含 ${forbidden}`);
  }
}

function assertSevenDayWindow(stats) {
  assert.ok(stats?.windowStart);
  assert.ok(stats?.windowEnd);
  assert.equal(Date.parse(stats.windowEnd) - Date.parse(stats.windowStart), 7 * 24 * 60 * 60 * 1000);
}

function formatTimestamp(value) {
  return new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
}

function normalizeSimilarStats(stats) {
  if (!stats) return stats;
  return {
    ...stats,
    windowStart: '[window-start]',
    windowEnd: '[window-end]',
  };
}

async function gotoError(page, errorId) {
  await page.goto(new URL(`/team/errors?errorId=${encodeURIComponent(errorId)}`, page.url()).href);
  await page.getByTestId('team-error-card').waitFor({ timeout: 60_000 });
}

async function readDownload(download) {
  const filePath = await download.path();
  assert.ok(filePath, '下载必须落成可读取文件');
  return fs.readFileSync(filePath, 'utf8');
}

async function taskAndBillingSnapshot(fixture) {
  const db = await fixture.openIsolatedDatabase();
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN (
        'execution_operations', 'execution_attempts', 'jobs', 'video_jobs', 'team_task_principals'
      )`)
      .pluck().all();
    const snapshot = {};
    for (const table of tables) {
      snapshot[table] = db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
    }
    if (tables.includes('execution_operations')) {
      snapshot.operations = db.prepare(`SELECT id, status, currentAttemptId, updatedAt
        FROM execution_operations ORDER BY id`).all();
    }
    if (tables.includes('execution_attempts')) {
      snapshot.attempts = db.prepare(`SELECT id, submissionState, terminalState, costState, actualMinor
        FROM execution_attempts ORDER BY id`).all();
    }
    return snapshot;
  } finally {
    db.close();
  }
}

for (const screen of SCREENS.filter(({ id }) => ['home', 'errors'].includes(id))) {
  const originalReady = screen.ready;
  screen.ready = async (page) => {
    await originalReady(page);
    await page.waitForLoadState('networkidle');
    if (screen.id === 'home') {
      const record = await reportError(page);
      records.set(page, record);
      await page.reload();
      const main = page.locator('main[data-workspace-shell="team"]');
      await page.getByText('接着做', { exact: true }).first().waitFor();
      assert.equal(await main.getByText('出错的任务', { exact: true }).count(), 0, '首页不得再显示错误区块');
      const headings = await main.locator('.group-heading span').allTextContents();
      assert.equal(headings[0]?.trim(), '接着做', '「接着做」必须是首页第一主区块');
      const sidebar = page.getByTestId('workspace-sidebar');
      await page.waitForFunction(() => {
        const element = document.querySelector('[data-testid="workspace-sidebar"]');
        return element?.getAttribute('data-badges-ready') === 'true';
      });
      const errorsBadge = page.getByTestId('workspace-badge-errors');
      await errorsBadge.waitFor({ state: 'attached' });
      assert.ok((await errorsBadge.textContent())?.trim(), '有未处理错误时左侧导航必须显示角标');
      if ((await sidebar.getAttribute('data-narrow')) !== 'rail') {
        await errorsBadge.waitFor({ state: 'visible' });
      }
    } else {
      await page.getByTestId('team-error-card').first().waitFor({ timeout: 60_000 });
      assert.equal(await page.getByTestId('error-similar-stats').count(), 0,
        '员工页面不得渲染团队同类统计');
    }
  };
  if (screen.id === 'errors') {
    screen.skipUnless = 'clientUiTicket04';
    screen.actions = [async (page, { fixture }) => {
      const before = await taskAndBillingSnapshot(fixture);
      const { resolution } = ticketFixtures;
      const resolutionStatsBefore = (await fixture.api.json(
        fixture.adminSession,
        `/api/team/errors?errorId=${encodeURIComponent(resolution.errorId)}`,
      )).items[0].similarStats;
      const resolveButton = page.getByRole('button', { name: '全部标记已处理', exact: true });
      if (await resolveButton.count()) {
        const [counts] = await Promise.all([
          page.waitForResponse(response => new URL(response.url()).pathname === '/api/team/workspace-counts'),
          resolveButton.click(),
        ]);
        assert.equal(counts.status(), 200, '全部标记已处理后立即重新读取侧栏角标');
        assert.equal(await counts.finished(), null);
      }
      const resolutionStatsAfter = (await fixture.api.json(
        fixture.adminSession,
        `/api/team/errors?errorId=${encodeURIComponent(resolution.errorId)}`,
      )).items[0].similarStats;
      assert.deepEqual(normalizeSimilarStats(resolutionStatsAfter), normalizeSimilarStats(resolutionStatsBefore),
        '处理界面记录不得改变同类历史统计');
      closedLoop.B.processingUiStable = true;
      await page.reload();
      await page.waitForLoadState('networkidle');
      if (!ticketFixtures.browserCapture) {
        ticketFixtures.browserCapture = await captureBrowserCanvasError(page, fixture);
      }
      assert.equal(await page.getByRole('button', { name: '全部标记已处理', exact: true }).count(), 0,
        '没有未处理项时不得继续显示批量处理按钮');

      const history = await (await page.request.get(new URL(
        `/api/team/errors?errorId=${encodeURIComponent(resolution.errorId)}`,
        page.url(),
      ).href)).json();
      assert.equal(history.items.length, 1);
      assert.ok(history.items[0].resolvedAt, '已处理记录必须仍可按编号定位');
      const diagnostic = await page.request.get(new URL(
        `/api/team/errors/${resolution.errorId}/diagnostics`,
        page.url(),
      ).href);
      assert.equal(diagnostic.status(), 200);
      const resolutionDiagnostic = await diagnostic.json();
      assert.equal(resolutionDiagnostic.code, 'ui_runtime_error');
      assert.equal(resolutionDiagnostic.similarStats, null, '员工诊断包不得包含团队统计');
      assertSensitiveAbsent(JSON.stringify(resolutionDiagnostic), '员工诊断包');
      const dashboard = await (await page.request.get(new URL('/api/team/dashboard', page.url()).href)).json();
      assert.equal(dashboard.errors.some((item) => item.errorId === resolution.errorId), false);

      await gotoError(page, ticketFixtures.target.errorId);
      await page.getByText('已处理', { exact: true }).waitFor();
      assert.equal(await page.getByTestId('error-similar-stats').count(), 0,
        '员工查看本人记录也不得收到团队统计');
      const employeeDownloadHref = await page.getByRole('link', { name: '下载诊断包', exact: true })
        .getAttribute('href');
      assert.equal(new URL(employeeDownloadHref, page.url()).searchParams.has('at'), false,
        '员工无团队统计时不得附加快照时点');
      await page.evaluate(() => {
        window.__ticketCopiedEmployee = '';
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { window.__ticketCopiedEmployee = text; } },
        });
      });
      await page.getByRole('button', { name: '复制排查信息', exact: true }).click();
      await page.waitForFunction(() => window.__ticketCopiedEmployee?.length > 0);
      const employeeCopy = await page.evaluate(() => window.__ticketCopiedEmployee);
      assert.equal(JSON.parse(employeeCopy).similarStats, null, '员工复制内容不得包含团队统计');
      assertSensitiveAbsent(employeeCopy, '员工剪贴板');
      closedLoop.G.employeeScope = true;

      const otherLookup = await (await page.request.get(new URL(
        `/api/team/errors?errorId=${encodeURIComponent(ticketFixtures.second.errorId)}`,
        page.url(),
      ).href)).json();
      assert.deepEqual(otherLookup.items, [], '员工不得按编号读取其他员工记录');
      const otherDiagnostic = await page.request.get(new URL(
        `/api/team/errors/${ticketFixtures.second.errorId}/diagnostics`,
        page.url(),
      ).href);
      assert.equal(otherDiagnostic.status(), 404, '员工不得下载其他员工诊断包');
      await page.goto(new URL(
        `/team/errors?errorId=${encodeURIComponent(ticketFixtures.second.errorId)}`,
        page.url(),
      ).href);
      await page.getByText('当前没有符合条件的错误记录', { exact: true }).waitFor();
      assert.equal(await page.getByTestId('team-error-card').count(), 0);
      assert.equal((await page.locator('body').innerText()).includes(ticketFixtures.second.errorId), false);
      assertSensitiveAbsent(await page.locator('body').innerText(), '员工页面');

      assert.deepEqual(await taskAndBillingSnapshot(fixture), before,
        '查看、处理、复制和下载不得改变任务或计费状态');
      closedLoop.F.passiveAdminActions = true;
    }];
  }
}

const adminErrors = SCREENS.find(({ id }) => id === 'errors-admin');
Object.assign(adminErrors, {
  href: () => `/team/errors?errorId=${encodeURIComponent(ticketFixtures?.target.errorId ?? '')}`,
  skipUnless: 'clientUiTicket04',
  ready: async (page) => {
    await page.locator('[data-testid="page-toolbar"]:not([data-toolbar-mode="shell"])')
      .getByTestId('page-toolbar-title')
      .waitFor({ timeout: 60_000 });
    await page.getByTestId('team-error-card').waitFor({ timeout: 60_000 });
    await page.getByTestId('error-similar-stats').waitFor({ timeout: 60_000 });
  },
  actions: [
    async (page, { fixture }) => {
      const before = await taskAndBillingSnapshot(fixture);
      const target = ticketFixtures.target;
      const stats = page.getByTestId('error-similar-stats');
      const statsText = await stats.innerText();
      assert.match(statsText, /近 7 天同类上报 3 次，涉及 2 人/);
      assert.equal(await page.getByTestId('error-similar-window').isVisible(), false);
      assert.equal(await page.getByText('已处理', { exact: true }).count(), 1,
        '按编号必须能打开已处理记录');
      assert.equal((await page.getByTestId('error-impact').innerText()).trim(), '生产影响未知');
      assert.equal(await page.getByRole('link', { name: '查看关联任务', exact: true }).count(), 0,
        '无服务端确权任务时不得显示任务入口');
      assert.equal(await page.getByRole('button', { name: /重试/ }).count(), 0);
      assert.equal(await page.getByRole('link', { name: /重试/ }).count(), 0);
      assert.match(await page.locator('body').innerText(), /轻客户端/);
      assert.match(await page.locator('body').innerText(), /项目工作台/);
      assert.match(await page.locator('body').innerText(), /切换步骤/);
      assert.match(await page.locator('body').innerText(), /无法明确分类的界面异常/);
      assertSensitiveAbsent(await page.locator('body').innerText(), '管理员页面');

      await page.getByText('技术详情与版本', { exact: true }).click();
      const technical = page.getByTestId('error-technical-details');
      const windowText = await page.getByTestId('error-similar-window').innerText();
      assert.match(windowText, /统计窗口/);
      assert.match(windowText, /查询时点/);
      const technicalText = await technical.innerText();
      for (const expected of [
        '捕获时间', '服务端收到时间', '错误指纹', '指纹规则版本',
        ticketFixtures.desktopCapture.postedBody.messageFingerprint, 'client-ui-v1',
        'static/chunks/app/projects/page-ticket04.js:44:9',
        '可归类', '未采集', '未知', '0.7.1',
      ]) {
        assert.ok(technicalText.includes(expected), `技术详情缺少 ${expected}`);
      }
      assert.notEqual(target.capturedAt, target.receivedAt, '捕获时间与服务端收到时间必须独立');
      assert.ok(technicalText.includes(formatTimestamp(target.capturedAt)), '技术详情必须显示捕获时间');
      assert.ok(technicalText.includes(formatTimestamp(target.receivedAt)), '技术详情必须显示服务端收到时间');
      assertSensitiveAbsent(technicalText, '技术详情');

      const downloadHref = await page.getByRole('link', { name: '下载诊断包', exact: true })
        .getAttribute('href');
      const snapshotAt = new URL(downloadHref, page.url()).searchParams.get('at');
      assert.ok(snapshotAt, '管理员下载链接必须携带当前列表统计快照');
      const serverDiagnostic = await page.evaluate(async ({ errorId, at }) => {
        const response = await fetch(
          `/api/team/errors/${encodeURIComponent(errorId)}/diagnostics?at=${encodeURIComponent(at)}`,
        );
        if (!response.ok) throw new Error(`diagnostic ${response.status}`);
        return response.json();
      }, { errorId: target.errorId, at: snapshotAt });

      await page.evaluate(() => {
        window.__ticketCopiedAdmin = '';
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { window.__ticketCopiedAdmin = text; } },
        });
      });
      await page.getByRole('button', { name: '复制排查信息', exact: true }).click();
      await page.waitForFunction(() => window.__ticketCopiedAdmin?.length > 0);
      const copiedText = await page.evaluate(() => window.__ticketCopiedAdmin);
      const copied = JSON.parse(copiedText);

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', { name: '下载诊断包', exact: true }).click(),
      ]);
      const downloaded = JSON.parse(await readDownload(download));

      for (const include of ['message', 'action', 'safeMessage', 'actionHint', 'similarStats',
        'capturedAt', 'receivedAt', 'route', 'pageLabel', 'operation', 'operationLabel',
        'exceptionType', 'exceptionTypeLabel', 'summary', 'messageFingerprint',
        'fingerprintVersion', 'sourceLocation', 'classification', 'taskAssociation',
        'impactLabel', 'clientVersion', 'serverReleaseId', 'configVersion']) {
        assert.ok(Object.hasOwn(copied, include), `复制 JSON 缺少字段 ${include}`);
        assert.ok(Object.hasOwn(downloaded, include), `下载包缺少字段 ${include}`);
      }
      assert.equal(copied.message, copied.safeMessage, '旧复制字段 message 必须保留');
      assert.equal(copied.action, copied.actionHint, '旧复制字段 action 必须保留');
      assert.deepEqual(copied, downloaded,
        '复制与下载必须在同一列表快照下逐字段相等，包括统计窗口起止');
      assert.deepEqual(copied, serverDiagnostic,
        '复制内容必须直接来自同一 at 快照的授权诊断接口');
      assert.equal(copied.similarStats.windowEnd, snapshotAt);
      assert.equal(copied.similarStats.reportCount, 3);
      assert.equal(copied.similarStats.accountCount, 2);
      assert.equal(downloaded.similarStats.reportCount, 3);
      assert.equal(downloaded.similarStats.accountCount, 2);
      assertSevenDayWindow(copied.similarStats);
      assertSevenDayWindow(downloaded.similarStats);
      assertSensitiveAbsent(copiedText, '复制 JSON');
      assertSensitiveAbsent(JSON.stringify(downloaded), '下载包');
      closedLoop.D.clipboard = true;
      closedLoop.D.download = true;
      closedLoop.G.copyDownloadEquivalent = true;

      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async () => {
              throw new DOMException('clipboard denied', 'NotAllowedError');
            },
          },
        });
      });
      await page.getByRole('button', { name: '复制排查信息', exact: true }).click();
      const fallback = page.getByRole('dialog').getByLabel('可手动复制的排查信息');
      await fallback.waitFor({ timeout: 30_000 });
      const fallbackText = await fallback.inputValue();
      assert.deepEqual(JSON.parse(fallbackText), copied,
        '剪贴板失败后的全文必须与同一快照的复制/下载内容完全一致');
      const selected = await fallback.evaluate((element) => {
        element.focus();
        element.select();
        return [element.selectionStart, element.selectionEnd, element.value.length];
      });
      assert.deepEqual(selected.slice(0, 2), [0, selected[2]], '回退全文必须可全选');
      assert.deepEqual(await taskAndBillingSnapshot(fixture), before,
        '查看、复制和下载不得改变任务或计费状态');
    },
    async (page) => {
      await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
      const browser = ticketFixtures.browserCapture;
      await gotoError(page, browser.row.id);
      const bodyText = await page.locator('body').innerText();
      assert.match(bodyText, /浏览器/);
      assert.match(bodyText, /创作画布/);
      assert.match(bodyText, /无法明确分类的界面异常/);
      assert.equal(await page.getByRole('link', { name: '查看关联任务', exact: true }).count(), 0);
      assert.equal((await page.getByTestId('error-impact').innerText()).trim(), '生产影响未知');
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
      await page.getByText('技术详情与版本', { exact: true }).click();
      const technicalText = await page.getByTestId('error-technical-details').innerText();
      assert.match(technicalText, /操作\s*未知/);
      assert.match(technicalText, /页面路径\s*\/canvas\/<id>/);
      assert.match(technicalText, /代码位置\s*未采集/);
      assert.ok(technicalText.includes(browser.postedBody.messageFingerprint));
      assert.ok(technicalText.includes('0.7.1'));
      assert.notEqual(browser.row.capturedAt, browser.row.createdAt);
      assertSensitiveAbsent(bodyText, '浏览器错误管理员页面');
    },
    async (page) => {
      await gotoError(page, ticketFixtures.variants.page.errorId);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.variants.category.errorId);
      assert.match(await page.locator('body').innerText(), /范围错误，访问了不存在的索引/);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.variants.fingerprint.errorId);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.variants.missingFingerprint.errorId);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /信息不足，无法归类/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.unsafe.errorId);
      const bodyText = await page.locator('body').innerText();
      assertSensitiveAbsent(bodyText, '恶意扩展字段管理员页面');
      assert.match(await page.getByTestId('error-similar-stats').innerText(), /信息不足，无法归类/);
      await page.evaluate(() => {
        window.__ticketCopiedUnsafe = '';
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { window.__ticketCopiedUnsafe = text; } },
        });
      });
      await page.getByRole('button', { name: '复制排查信息', exact: true }).click();
      await page.waitForFunction(() => window.__ticketCopiedUnsafe?.length > 0);
      const copiedUnsafe = await page.evaluate(() => window.__ticketCopiedUnsafe);
      assertSensitiveAbsent(copiedUnsafe, '恶意扩展字段剪贴板');
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', { name: '下载诊断包', exact: true }).click(),
      ]);
      assertSensitiveAbsent(await readDownload(download), '恶意扩展字段下载包');
      closedLoop.D.dom = true;
      closedLoop.D.clipboard = true;
      closedLoop.D.download = true;
    },
    async (page) => {
      await gotoError(page, ticketFixtures.otherClass.errorId);
      assert.match(await page.locator('body').innerText(), /创作画布/);
      assert.match(await page.locator('body').innerText(), /范围错误，访问了不存在的索引/);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
      await page.getByText('技术详情与版本', { exact: true }).click();
      const technicalText = await page.getByTestId('error-technical-details').innerText();
      assert.match(technicalText, /捕获时间\s*未采集（仅显示服务端收到时间）/,
        '新记录缺捕获时间必须显示未采集而不是旧版未采集或裸 —');
      assert.doesNotMatch(technicalText, /旧版未采集/, '有采集时代字段的新记录不得标为旧版');
    },
    async (page) => {
      await gotoError(page, ticketFixtures.legacy.errorId);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /信息不足，无法归类/);
      await page.getByText('技术详情与版本', { exact: true }).click();
      const technicalText = await page.getByTestId('error-technical-details').innerText();
      assert.match(technicalText, /旧版未采集/);
      assert.match(technicalText, /捕获时间\s*旧版未采集（仅显示服务端收到时间）/);
      assert.match(technicalText, /未知/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.long.errorId);
      await page.getByText('技术详情与版本', { exact: true }).click();
      const technicalText = await page.getByTestId('error-technical-details').innerText();
      for (const value of [
        ticketFixtures.long.errorId,
        ticketFixtures.longExpected.fingerprint,
        ticketFixtures.longExpected.sourceFile,
        ticketFixtures.longExpected.operationId,
        ticketFixtures.longExpected.attemptId,
        ticketFixtures.longExpected.transferId,
      ]) {
        assert.ok(technicalText.includes(value), '长技术字段必须完整显示');
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(overflow <= 1, `长标识不得造成横向溢出：${overflow}px`);
      await page.getByRole('button', { name: '复制排查信息', exact: true }).waitFor();
      await page.getByRole('link', { name: '下载诊断包', exact: true }).waitFor();
    },
    async (page, { fixture }) => {
      const before = await taskAndBillingSnapshot(fixture);
      await gotoError(page, ticketFixtures.linked.errorId);
      assert.equal((await page.getByTestId('error-impact').innerText()).trim(), '已关联生产任务');
      const taskLink = page.getByRole('link', { name: '查看关联任务', exact: true });
      await taskLink.waitFor();
      assert.match(await taskLink.getAttribute('href'), /\/task$/);
      await taskLink.click();
      await page.getByRole('heading', { name: '关联制作任务', exact: true }).last().waitFor();
      assert.match(await page.locator('body').innerText(), /关联制作任务/);
      assert.deepEqual(await taskAndBillingSnapshot(fixture), before,
        '查看已确权任务不得创建任务或改变计费状态');
      closedLoop.F.verifiedTaskAccess = true;
    },
  ],
});

const evidenceDirectory = path.resolve(
  process.env.TEAM_ACCEPTANCE_BROWSER_EVIDENCE_DIR ?? 'outputs/team-client-ui-diagnostics',
);
fs.rmSync(path.join(evidenceDirectory, 'live-server.log'), { force: true });
await import('./ui-acceptance.playwright.test.mjs');

const acceptancePath = process.env.TEAM_ACCEPTANCE_UI_RESULT_PATH
  ? path.resolve(process.env.TEAM_ACCEPTANCE_UI_RESULT_PATH)
  : path.join(evidenceDirectory, 'ui-acceptance.json');
const acceptance = JSON.parse(fs.readFileSync(acceptancePath, 'utf8'));
const minimumRuns = Number(process.env.TEAM_ACCEPTANCE_CLOSED_LOOP_MIN_RUNS ?? 36);
assert.equal(acceptance.result, 'passed', '隔离界面矩阵必须整体通过');
assert.ok(acceptance.runs.length >= minimumRuns,
  `闭环验收至少需要 ${minimumRuns} 次测量，实际 ${acceptance.runs.length}`);
assert.equal(acceptance.failures.length, 0);
assert.equal(acceptance.blocked.length, 0);
assert.equal(acceptance.realPaidProviderCalls, 0);
const matrixRows = acceptance.runs.map((run) => ({
  engine: run.engine,
  viewport: run.viewport,
  theme: run.theme,
  screen: run.screen,
}));
if (minimumRuns >= 36) {
  for (const engine of ['chromium', 'webkit']) {
    for (const viewport of ['1536x864', '1280x720', '1024x720']) {
      for (const theme of ['light', 'dark']) {
        assert.ok(matrixRows.some((row) => row.engine === engine
          && row.viewport === viewport && row.theme === theme),
        `缺少 ${engine} ${viewport} ${theme} 的界面执行`);
      }
    }
  }
}

for (const file of ['server.log', 'live-server.log', 'ui-acceptance.json']) {
  const filePath = path.join(evidenceDirectory, file);
  if (fs.existsSync(filePath)) assertSensitiveAbsent(fs.readFileSync(filePath, 'utf8'), file);
}
closedLoop.D.postLogs = true;
closedLoop.D.surfaces = {
  database: Boolean(closedLoop.D.database),
  postLogs: true,
  dom: Boolean(closedLoop.D.dom),
  clipboard: Boolean(closedLoop.D.clipboard),
  download: Boolean(closedLoop.D.download),
};
closedLoop.D.passed = Object.values(closedLoop.D.surfaces).every(Boolean)
  && closedLoop.D.rejectedForgedAssociation === 403
  && closedLoop.D.crossAccountTaskAssociation === 403;
closedLoop.A.passed = Boolean(closedLoop.A.desktop?.passed && closedLoop.A.browser?.passed);
closedLoop.B.passed = closedLoop.B.reportCount === 3
  && closedLoop.B.accountCount === 2
  && closedLoop.B.actualCaptureCount === 3
  && closedLoop.B.replayStable === true
  && closedLoop.B.processingStable === true
  && closedLoop.B.processingUiStable === true;
closedLoop.E.passed = Boolean(closedLoop.E.legacyBaseRowAccepted && closedLoop.E.resolvedExactLookup);
closedLoop.F.passed = Boolean(closedLoop.F.passiveAdminActions && closedLoop.F.verifiedTaskAccess);
closedLoop.G.passed = Boolean(closedLoop.G.copyDownloadEquivalent && closedLoop.G.employeeScope)
  && matrixRows.length >= minimumRuns;
closedLoop.nativeSimulation = {
  actual: [
    'dist-desktop/client/ui-diagnostics.js CLIENT_UI_DIAGNOSTICS_SCRIPT',
    'dist-desktop/client/remote-host.js RemoteClientController.reportUiError',
    'dist-desktop/client/client-diagnostic-reporter.js queue, retry and HTTP POST',
    'isolated Next team service, browser ClientDiagnostics and team SQLite',
  ],
  synthetic: [
    'the verified linked-task record used for F is a direct API authorization probe, not a capture path',
    'the four page/category/fingerprint/missing-fingerprint variant records are API grouping/authorization probes',
  ],
  simulated: [
    'Electron BrowserWindow and renderer process',
    'preload/contextBridge and ipcRenderer/main IPC sender-frame validation',
    'Electron Session cookie jar and webRequest header injection',
  ],
};
assert.deepEqual(Object.keys(closedLoop), ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'nativeSimulation']);
for (const key of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) {
  assert.equal(closedLoop[key].passed, true, `${key} 验收项必须通过`);
}
const redactionComparison = {
  desktop: {
    syntheticInput: ['credential marker', 'Chinese material name', 'local path', 'query signature'],
    retained: closedLoop.A.desktop,
    rawMarkerFound: false,
  },
  browser: {
    syntheticInput: ['credential marker', 'Chinese material name', 'local path', 'query signature'],
    retained: closedLoop.A.browser,
    rawMarkerFound: false,
  },
  surfacesChecked: ['local desktop state', 'POST bodies', 'team database', 'server logs', 'DOM', 'clipboard', 'download'],
};
const matrix = {
  schemaVersion: 1,
  result: 'passed',
  generatedAt: new Date().toISOString(),
  isolatedService: {
    engines: [...new Set(matrixRows.map((row) => row.engine))],
    viewports: [...new Set(matrixRows.map((row) => row.viewport))],
    themes: [...new Set(matrixRows.map((row) => row.theme))],
    runs: matrixRows.length,
    realPaidProviderCalls: acceptance.realPaidProviderCalls,
  },
  versions: {
    client: '0.7.1',
    serverRelease: process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID || 'unknown',
    fingerprintRule: 'client-ui-v1',
    schema: 'current ticket 01-03 integration',
  },
  closedLoop,
};
fs.mkdirSync(evidenceDirectory, { recursive: true });
fs.writeFileSync(path.join(evidenceDirectory, 'closed-loop.json'), `${JSON.stringify(matrix, null, 2)}\n`);
fs.writeFileSync(path.join(evidenceDirectory, 'redaction-comparison.json'),
  `${JSON.stringify(redactionComparison, null, 2)}\n`);
const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((key) => {
  const detail = {
    A: 'desktop project TypeError + browser canvas RangeError through real capture paths',
    B: '3 actual desktop-capture reports (Alice/Alice/Bob) / 2 accounts, real network replay, API grouping probes do not merge',
    C: 'offline queue, restart, captured time and account switch isolation',
    D: 'forged extension fields and associations redacted/rejected across all surfaces',
    E: 'legacy missing fields and resolved exact lookup',
    F: 'unlinked impact unknown; synthetic verified-task authorization probe with stable task/billing snapshot',
    G: 'copy/download equivalence, employee isolation, full responsive/theme matrix',
  }[key];
  return `| ${key} | passed | ${detail} |`;
}).join('\n');
fs.writeFileSync(path.join(evidenceDirectory, 'closed-loop.md'),
  `# Ticket 04 A–G closed-loop evidence\n\n`
  + `Generated by \`scripts/team-error-resolution.playwright.test.mjs\`.\n\n`
  + `| Item | Result | Evidence |\n| --- | --- | --- |\n${rows}\n\n`
  + `Native Electron shell pieces were simulated: BrowserWindow/renderer, preload/IPC sender validation, `
  + `and the Electron Session cookie/header layer. The compiled desktop diagnostic script, remote-host reporter, `
  + `queue, sanitizer, HTTP client and isolated server were executed.\n`);
console.log(`PASS ticket04 A-G closed loop (${matrixRows.length} UI runs)`);
