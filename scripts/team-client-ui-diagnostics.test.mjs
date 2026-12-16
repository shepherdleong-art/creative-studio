import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ClientDiagnosticReporter } = require('../dist-desktop/client/client-diagnostic-reporter.js');
const { sanitizeClientDiagnostic } = require('../dist-desktop/client/client-diagnostics.js');
const { CLIENT_UI_DIAGNOSTICS_SCRIPT } = require('../dist-desktop/client/ui-diagnostics.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-ui-diagnostics-'));
const syntheticSecret = 'synthetic-client-ui-secret-02';
try {
  const reports = [];
  const reportHeaders = [];
  const reporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: root, clientDeviceId: '11111111-1111-4111-8111-111111111111',
    clientVersion: '0.7.1', session: {
      cookies: { async get() { return []; } },
      async fetch(url, options) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
        reports.push(JSON.parse(options.body));
        reportHeaders.push({
          clientVersion: options.headers['x-creative-studio-client-version'],
          clientApi: options.headers['x-creative-studio-client-api'],
        });
        return Response.json({ errorId: 'diagnostic-1' }, { status: 201 });
      },
    },
  });
  reporter.setIdentity('alice');
  reporter.capture({ actorUserId: 'bob', stage: 'download', phase: 'content', code: 'offline', clientEventId: 'only-bob' });
  assert.equal(reporter.pending().length, 0, '归属不匹配的事件不得写入当前账号');
  reporter.capture({ actorUserId: 'alice', stage: 'download', phase: 'content', code: 'offline', clientEventId: 'original-alice' });
  await reporter.flush();
  assert.equal(reports.length, 1);
  assert.deepEqual(reportHeaders[0], { clientVersion: '0.7.1', clientApi: '1' },
    '真实发送器必须把配置版本写入兼容头，而不是“unknown”');
  assert.equal(Object.hasOwn(reports[0], 'actorUserId'), false, '归属由服务端会话重新确认，不发送可伪造 actor');

  const listeners = new Map();
  const target = {
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const errors = [];
  const detach = require('../dist-desktop/client/ui-diagnostics.js').installClientUiDiagnostics(target, {
    report: (event) => errors.push(event),
  }, '/team/errors?ignored=secret');
  assert.equal(listeners.has('error'), true);
  assert.equal(listeners.has('unhandledrejection'), true);
  const prevented = { reason: new Error('private source URL=https://example.test/?signature=secret'), preventDefault() { this.defaultPrevented = true; } };
  listeners.get('unhandledrejection')(prevented);
  listeners.get('unhandledrejection')(prevented);
  listeners.get('error')({ error: prevented.reason, message: prevented.reason.message });
  assert.equal(errors.length, 1, '同一未处理异常重复通知只上报一次');
  assert.equal(errors[0].stage, 'client_ui');
  assert.equal(errors[0].code, 'unhandled_rejection');
  assert.match(errors[0].clientEventId, /^[a-f0-9-]{36}$/);
  assert.equal(JSON.stringify(errors).includes('secret'), false);
  assert.equal(errors[0].route, '/team/errors');
  assert.match(errors[0].messageFingerprint, /^[a-f0-9]+$/);
  listeners.get('unhandledrejection')({ reason: new Error('another render failure') });
  assert.equal(errors.length, 2, '不同 message 必须形成不同离线诊断');
  const otherListeners = new Map();
  const detachAnotherRoute = require('../dist-desktop/client/ui-diagnostics.js').installClientUiDiagnostics({
    addEventListener(name, listener) { otherListeners.set(name, listener); },
    removeEventListener(name) { otherListeners.delete(name); },
  }, {
    report: (event) => errors.push(event),
  }, '/team/tasks');
  otherListeners.get('unhandledrejection')({ reason: new Error('render exploded at https://example.test/?signature=secret') });
  assert.equal(errors.length, 3, '相同 message 在不同 route 不得合并');
  detachAnotherRoute();
  const beforeExpectedFailures = errors.length;
  const cancel = new DOMException('Aborted', 'AbortError');
  listeners.get('unhandledrejection')({ reason: cancel });
  listeners.get('unhandledrejection')({ reason: { response: { status: 400 } } });
  listeners.get('unhandledrejection')({ reason: { response: { status: 409 } } });
  listeners.get('unhandledrejection')({ reason: { response: { status: 422 } } });
  assert.equal(errors.length, beforeExpectedFailures, '主动取消和普通表单校验不得误报');
  listeners.get('unhandledrejection')({ reason: 'plain rejection' });
  assert.equal(errors.length, beforeExpectedFailures + 1);
  detach();
  assert.equal(listeners.size, 0);

  const posted = [];
  const scriptReporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: path.join(root, 'script-reporter'),
    clientDeviceId: '33333333-3333-4333-8333-333333333333', clientVersion: '0.7.1',
    session: {
      cookies: { async get() { return []; } },
      async fetch(url, options) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
        posted.push(JSON.parse(options.body));
        return Response.json({ errorId: 'script-event' }, { status: 201 });
      },
    },
  });
  scriptReporter.setIdentity('alice');
  const scriptListeners = new Map();
  const bridgePayloads = [];
  const fakeLocation = {
    pathname: '/projects/11111111-1111-4111-8111-111111111111',
    origin: 'https://studio.example.test',
  };
  const fakeWindow = {
    addEventListener(name, listener) {
      const listenersForName = scriptListeners.get(name) ?? [];
      listenersForName.push(listener);
      scriptListeners.set(name, listenersForName);
    },
    removeEventListener() {},
    location: fakeLocation,
    desktopBridge: {
      reportClientError(input) { bridgePayloads.push(structuredClone(input)); },
    },
  };
  let scriptEventSequence = 0;
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(fakeWindow, {
    randomUUID: () => `44444444-4444-4444-8444-${String(++scriptEventSequence).padStart(12, '0')}`,
  });
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(fakeWindow, {
    randomUUID: () => '55555555-5555-4555-8555-555555555555',
  });
  assert.equal(scriptListeners.get('error')?.length, 1, '实际注入脚本重复执行不得重复监听');
  assert.equal(scriptListeners.get('unhandledrejection')?.length, 1, '实际注入脚本重复执行不得重复监听');
  const renderFailure = new TypeError(`Cannot read properties of null (reading 'timeline') ${syntheticSecret}`);
  renderFailure.stack = [
    `TypeError: Cannot read properties of null (reading 'timeline') ${syntheticSecret}`,
    `    at renderProject (https://studio.example.test/_next/static/chunks/app/projects/page-a1b2c3.js:42:7?signature=${syntheticSecret})`,
    `    at https://studio.example.test/private/${syntheticSecret}.tsx:9:3`,
  ].join('\n');
  scriptListeners.get('error')[0]({ error: renderFailure, message: renderFailure.message });
  scriptListeners.get('error')[0]({ error: renderFailure, message: renderFailure.message });
  assert.equal(bridgePayloads.length, 1, '同一个异常对象重复通知只跨桥一次');
  const bridgeEvent = bridgePayloads[0];
  assert.equal(bridgeEvent.clientEntry, 'thin_client');
  assert.match(bridgeEvent.capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(bridgeEvent.route, '/projects/<id>', '桥接正文只能携带受控页面模板');
  assert.equal(bridgeEvent.exceptionType, 'type_error');
  assert.equal(bridgeEvent.summaryCode, 'nullish_property_access');
  assert.equal(bridgeEvent.fingerprintVersion, 'client-ui-v1');
  assert.match(bridgeEvent.messageFingerprint, /^[a-f0-9]{16}$/);
  assert.deepEqual({
    file: bridgeEvent.sourceFile,
    line: bridgeEvent.sourceLine,
    column: bridgeEvent.sourceColumn,
  }, {
    file: 'static/chunks/app/projects/page-a1b2c3.js', line: 42, column: 7,
  });
  const safeBridgeEvent = sanitizeClientDiagnostic(bridgeEvent);
  scriptReporter.capture(safeBridgeEvent);
  fakeLocation.pathname = '/team/tasks';
  await scriptReporter.flush();
  assert.equal(posted.length, 1);
  const reportBody = posted[0];
  assert.equal(reportBody.route, '/projects/<id>', '发送时不得按当前页面重算路由');
  assert.equal(reportBody.capturedAt, bridgeEvent.capturedAt, '捕获时间必须原样经过队列与发送器');
  assert.equal(reportBody.clientEntry, 'thin_client');
  assert.equal(reportBody.exceptionType, 'type_error');
  assert.equal(reportBody.summaryCode, 'nullish_property_access');
  assert.equal(reportBody.messageFingerprint, bridgeEvent.messageFingerprint);
  assert.equal(reportBody.fingerprintVersion, 'client-ui-v1');
  assert.equal(reportBody.sourceFile, 'static/chunks/app/projects/page-a1b2c3.js');
  assert.equal(reportBody.sourceLine, 42);
  assert.equal(reportBody.sourceColumn, 7);
  assert.equal(JSON.stringify({ bridgePayloads, posted }).includes(syntheticSecret), false,
    '桥接与上报正文不得包含异常原文或签名');
  const persistedDiagnostics = fs.readdirSync(path.join(root, 'script-reporter'), { recursive: true })
    .filter((entry) => String(entry).endsWith('.json'))
    .map((entry) => fs.readFileSync(path.join(root, 'script-reporter', String(entry)), 'utf8'))
    .join('\n');
  assert.equal(persistedDiagnostics.includes(syntheticSecret), false, '离线文件不得包含合成秘密');
  await scriptReporter.flush();
  assert.equal(posted.length, 1, '成功确认后不得重发');

  const operationListener = scriptListeners.get('creative-studio:client-ui-operation')[0];
  operationListener({
    detail: { version: 1, action: 'begin', operation: 'switch_step', transitionId: 'transition-one' },
  });
  const operationFailure = new RangeError('Invalid array length while opening storyboard');
  scriptListeners.get('error')[0]({ error: operationFailure, message: operationFailure.message });
  assert.equal(bridgePayloads.length, 2);
  assert.equal(bridgePayloads[1].operation, 'switch_step');
  assert.equal(bridgePayloads[1].exceptionType, 'range_error');
  operationListener({
    detail: { version: 1, action: 'end', operation: 'switch_step', transitionId: 'transition-one' },
  });
  const unrelatedFailure = new Error('later unrelated render failure');
  scriptListeners.get('error')[0]({ error: unrelatedFailure, message: unrelatedFailure.message });
  assert.equal(bridgePayloads.length, 3);
  assert.equal(Object.hasOwn(bridgePayloads[2], 'operation'), false, '步骤提交后无关事件不得继承操作');

  scriptListeners.get('error')[0]({
    message: 'Uncaught TypeError: Cannot read properties of undefined (reading "scene")',
  });
  assert.equal(bridgePayloads.length, 4, '缺少 error 对象时必须使用事件消息完成安全分类');
  assert.equal(bridgePayloads[3].exceptionType, 'type_error');
  assert.equal(bridgePayloads[3].summaryCode, 'nullish_property_access');
  assert.match(bridgePayloads[3].messageFingerprint, /^[a-f0-9]{16}$/);
  scriptListeners.get('unhandledrejection')[0]({ reason: 'plain string rejection' });
  assert.equal(bridgePayloads.length, 5, '普通字符串拒绝不得丢失');
  assert.equal(bridgePayloads[4].exceptionType, 'error');
  const circular = {};
  Object.defineProperties(circular, {
    name: { get() { throw new Error('hostile name getter'); } },
    message: { get() { throw new Error('hostile message getter'); } },
    cause: { get() { return circular; } },
  });
  assert.doesNotThrow(() => scriptListeners.get('unhandledrejection')[0]({ reason: circular }));
  assert.equal(bridgePayloads.length, 6, '循环或恶意 getter 仍须产生一个基础报告且不得递归');
  assert.equal(Object.hasOwn(bridgePayloads[5], 'messageFingerprint'), false);
  const beforeFormFailures = bridgePayloads.length;
  for (const status of [400, 409, 422]) {
    scriptListeners.get('unhandledrejection')[0]({ reason: { response: { status } } });
  }
  assert.equal(bridgePayloads.length, beforeFormFailures, '实际注入脚本必须过滤既有预期表单失败');
  const firstSameFingerprint = new Error('same fingerprint independent A');
  const secondSameFingerprint = new Error('same fingerprint independent A');
  scriptListeners.get('error')[0]({ error: firstSameFingerprint, message: firstSameFingerprint.message });
  scriptListeners.get('error')[0]({ error: secondSameFingerprint, message: secondSameFingerprint.message });
  assert.notEqual(bridgePayloads.at(-2).clientEventId, bridgePayloads.at(-1).clientEventId,
    '相同指纹的独立异常对象必须保留不同事件编号');

  const primitiveListeners = new Map();
  const primitivePayloads = [];
  const primitiveWindow = {
    addEventListener(name, listener) { primitiveListeners.set(name, listener); },
    removeEventListener() {},
    location: { pathname: '/team/errors', origin: 'https://studio.example.test' },
    desktopBridge: {
      reportClientError(input) { primitivePayloads.push(structuredClone(input)); },
    },
  };
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(primitiveWindow, {
    randomUUID: () => crypto.randomUUID(),
  });
  const realDateNow = Date.now;
  let primitiveNow = realDateNow();
  try {
    Date.now = () => primitiveNow;
    primitiveListeners.get('unhandledrejection')({ reason: 'identical primitive reason' });
    primitiveListeners.get('unhandledrejection')({ reason: 'identical primitive reason' });
    assert.equal(primitivePayloads.length, 1, '同一短窗口内的原始值重复通知仍须抑制');
    primitiveNow += 1_100;
    primitiveListeners.get('unhandledrejection')({ reason: 'identical primitive reason' });
    assert.equal(primitivePayloads.length, 2, '相同字符串原因在防风暴窗口后必须能作为独立事件上报');
    assert.notEqual(primitivePayloads[0].clientEventId, primitivePayloads[1].clientEventId);
  } finally {
    Date.now = realDateNow;
  }

  const ttlListeners = new Map();
  const ttlReports = [];
  const ttlTarget = {
    addEventListener(name, listener) { ttlListeners.set(name, listener); },
    removeEventListener(name) { ttlListeners.delete(name); },
    location: { pathname: '/team/errors', origin: 'https://studio.example.test' },
  };
  const detachTtl = require('../dist-desktop/client/ui-diagnostics.js').installClientUiDiagnostics(
    ttlTarget,
    { report: (event) => ttlReports.push(event) },
    undefined,
    { operationTtlMs: 20 },
  );
  ttlListeners.get('creative-studio:client-ui-operation')({
    detail: { version: 1, action: 'begin', operation: 'switch_step', transitionId: 'ttl-transition' },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  ttlListeners.get('error')({ error: new Error('after ttl'), message: 'after ttl' });
  assert.equal(ttlReports.length, 1);
  assert.equal(Object.hasOwn(ttlReports[0], 'operation'), false, '操作上下文必须在 TTL 后清除');
  detachTtl();
  const projectDetailSource = fs.readFileSync(path.resolve('components/workbench/ProjectDetailPage.tsx'), 'utf8');
  const goTabStart = projectDetailSource.indexOf('const goTab =');
  const goTabEnd = projectDetailSource.indexOf('const onMixcutTargetChange', goTabStart);
  const goTabSource = projectDetailSource.slice(goTabStart, goTabEnd);
  assert.equal((projectDetailSource.match(/beginClientUiStepSwitch\(/g) ?? []).length, 1,
    '切换步骤操作只能从 ProjectDetailPage.goTab 开始');
  assert.match(goTabSource, /beginClientUiStepSwitch\(/, 'goTab 必须在导航前建立操作上下文');
  assert.match(goTabSource, /targetSearch/, 'goTab 必须记录待提交的目标搜索参数');
  const stepNavSource = fs.readFileSync(path.resolve('components/workbench/WorkbenchStepNav.tsx'), 'utf8');
  assert.doesNotMatch(stepNavSource, /beginClientUiStepSwitch|CLIENT_UI_OPERATION/, '悬停/聚焦预取不得建立操作上下文');

  const brokenRoot = path.join(root, 'state-root-is-a-file');
  fs.writeFileSync(brokenRoot, 'not a directory');
  const brokenReporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: brokenRoot,
    clientDeviceId: '88888888-8888-4888-8888-888888888888', clientVersion: '0.7.1',
    session: {
      cookies: { async get() { return []; } },
      async fetch() { throw new Error('unavailable'); },
    },
  });
  brokenReporter.setIdentity('alice');
  assert.doesNotThrow(() => brokenReporter.report({
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'thin_client', capturedAt: new Date().toISOString(), route: '/team/errors',
    exceptionType: 'error', summaryCode: 'render_failed',
  }), '诊断磁盘不可用不得打断界面');

  const unhandledRejections = [];
  const onUnhandled = (reason) => { unhandledRejections.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const failingBridgeListeners = new Map();
  const failingBridgeWindow = {
    addEventListener(name, listener) { failingBridgeListeners.set(name, listener); },
    removeEventListener() {},
    location: { pathname: '/team/errors', origin: 'https://studio.example.test' },
    desktopBridge: {
      reportClientError() { return Promise.reject(new Error('diagnostic bridge unavailable')); },
    },
  };
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(failingBridgeWindow, {
    randomUUID: () => '99999999-9999-4999-8999-999999999999',
  });
  failingBridgeListeners.get('error')({ error: new Error('bridge rejection'), message: 'bridge rejection' });
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandledRejections.length, 0,
    `桥接上报失败不得形成新的未处理拒绝 ${String(unhandledRejections[0] ?? '')}`);
  console.log('PASS client UI/unhandled rejection capture, dedupe and account ownership');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
