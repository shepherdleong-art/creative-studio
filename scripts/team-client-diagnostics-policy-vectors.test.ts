import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./typescript-extension-loader.mjs', import.meta.url);

const {
  diagnosticFeatures: browserFeatures,
  diagnosticRoute: browserRoute,
  isExpectedClientFormFailure: browserFormFailure,
  isTransientClientDiagnostic: browserTransient,
} = await import('../lib/team-service/client-diagnostics-policy.ts');
const {
  diagnosticFeatures: desktopFeatures,
  diagnosticRoute: desktopRoute,
  isExpectedClientFormFailure: desktopFormFailure,
  isTransientClientDiagnostic: desktopTransient,
} = await import('../desktop/client/diagnostic-policy.ts');
const { sanitizeClientUiDiagnostic } = await import('../lib/team-service/client-ui-diagnostic-contract.ts');
const { CLIENT_UI_OPERATION_TTL_MS } = await import('../lib/team-service/client-ui-operation-context.ts');
const { CLIENT_UI_DIAGNOSTICS_SCRIPT } = await import('../desktop/client/ui-diagnostics.ts');

const origin = 'https://studio.example.test';
const routeVectors = [
  ['/projects/11111111-1111-4111-8111-111111111111?token=secret', '/projects/<id>'],
  ['/canvas/11111111-1111-4111-8111-111111111111#node', '/canvas/<id>'],
  ['/team/errors?errorId=secret', '/team/errors'],
  ['/private/employee-name?token=secret', ''],
] as const;
for (const [input, expected] of routeVectors) {
  assert.equal(browserRoute(input), expected, `浏览器页面模板失配：${input}`);
  assert.equal(desktopRoute(input), expected, `桌面页面模板失配：${input}`);
}

const transientReasons: unknown[] = [
  new TypeError('Failed to fetch'),
  Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' }),
  new DOMException('The operation was aborted.', 'AbortError'),
  new SyntaxError('Unexpected token \'<\', "<!DOCTYPE html>" is not valid JSON'),
];
for (const reason of transientReasons) {
  assert.equal(browserTransient(reason), true);
  assert.equal(desktopTransient(reason), true);
}
for (const status of [400, 409, 422]) {
  const reason = { response: { status } };
  assert.equal(browserFormFailure(reason), true);
  assert.equal(desktopFormFailure(reason), true);
}

const failure = new TypeError("Cannot read properties of null (reading 'timeline')");
failure.stack = [
  `TypeError: ${failure.message}`,
  `    at renderProject (${origin}/_next/static/chunks/app/projects/page-vector.js:37:11?token=secret)`,
  `    at ${origin}/components/team/TeamErrorsPanel.tsx:88:5`,
].join('\n');
const browser = browserFeatures(failure, 'error', origin);
const desktop = desktopFeatures(failure, 'error', origin);
assert.deepEqual(desktop, browser, '浏览器与桌面策略必须产生完全相同的诊断特征');
assert.equal(browser.exceptionType, 'type_error');
assert.equal(browser.summaryCode, 'nullish_property_access');
assert.match(browser.messageFingerprint, /^[a-f0-9]{16}$/);
assert.equal(browser.fingerprintVersion, 'client-ui-v1');
assert.deepEqual(
  {
    sourceFile: browser.sourceFile,
    sourceLine: browser.sourceLine,
    sourceColumn: browser.sourceColumn,
  },
  {
    sourceFile: 'static/chunks/app/projects/page-vector.js',
    sourceLine: 37,
    sourceColumn: 11,
  },
);

const server = sanitizeClientUiDiagnostic({
  clientEntry: 'browser',
  capturedAt: new Date().toISOString(),
  route: `/projects/11111111-1111-4111-8111-111111111111?token=secret`,
  operation: 'switch_step',
  exceptionType: browser.exceptionType,
  summaryCode: browser.summaryCode,
  messageFingerprint: browser.messageFingerprint,
  fingerprintVersion: browser.fingerprintVersion,
  sourceFile: browser.sourceFile,
  sourceLine: browser.sourceLine,
  sourceColumn: browser.sourceColumn,
}, new Date());
assert.equal(server.route, '/projects/<id>');
assert.equal(server.exceptionType, browser.exceptionType);
assert.equal(server.summaryCode, browser.summaryCode);
assert.equal(server.messageFingerprint, browser.messageFingerprint);
assert.deepEqual(server.sourceLocation, {
  file: 'static/chunks/app/projects/page-vector.js',
  line: 37,
  column: 11,
});

function installInjected(pathname: string) {
  const listeners = new Map<string, (event: unknown) => void>();
  const reports: Array<Record<string, unknown>> = [];
  const fakeWindow = {
    addEventListener(name: string, listener: (event: unknown) => void) {
      listeners.set(name, listener);
    },
    removeEventListener(name: string) {
      listeners.delete(name);
    },
    location: { pathname, origin },
    desktopBridge: {
      reportClientError(input: unknown) {
        reports.push(input as Record<string, unknown>);
      },
    },
  };
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(fakeWindow, {
    randomUUID: () => crypto.randomUUID(),
  });
  return { listeners, reports };
}

for (const reason of transientReasons) {
  const injected = installInjected('/projects/11111111-1111-4111-8111-111111111111');
  injected.listeners.get('unhandledrejection')?.({ reason });
  assert.equal(injected.reports.length, 0, '实际注入脚本必须采用相同的瞬态过滤规则');
}
for (const status of [400, 409, 422]) {
  const injected = installInjected('/projects/11111111-1111-4111-8111-111111111111');
  injected.listeners.get('unhandledrejection')?.({ reason: { response: { status } } });
  assert.equal(injected.reports.length, 0, '实际注入脚本必须采用相同的表单失败过滤规则');
}

for (const reason of [new Error(), 'Script error.', new TypeError('x is not a function'),
  new RangeError('Invalid array length'), { name: 'constructor', message: 'unexpected failure' }]) {
  const projection = browserFeatures(reason, 'error', origin);
  assert.equal(projection.summaryCode, 'unknown_ui_error');
  assert.deepEqual(desktopFeatures(reason, 'error', origin), projection);
  if (reason === 'Script error.' || (reason instanceof Error && !reason.message)) {
    assert.equal(projection.messageFingerprint, '', '占位错误不能产生共同指纹');
  }
  if (typeof reason === 'object' && reason.name === 'constructor') assert.equal(projection.exceptionType, 'error');
  const runtime = installInjected('/projects/new');
  runtime.listeners.get('error')?.({ error: reason });
  assert.equal(runtime.reports[0].summaryCode, projection.summaryCode);
  assert.equal(runtime.reports[0].messageFingerprint ?? '', projection.messageFingerprint);
}

const injected = installInjected('/projects/11111111-1111-4111-8111-111111111111?token=secret');
injected.listeners.get('error')?.({ error: failure, message: failure.message });
assert.equal(injected.reports.length, 1);
const captured = injected.reports[0];
assert.equal(captured.clientEntry, 'thin_client');
assert.equal(captured.route, '/projects/<id>');
assert.equal(captured.phase, 'error');
assert.equal(captured.code, 'ui_runtime_error');
assert.equal(captured.exceptionType, browser.exceptionType);
assert.equal(captured.summaryCode, browser.summaryCode);
assert.equal(captured.messageFingerprint, browser.messageFingerprint);
assert.equal(captured.fingerprintVersion, browser.fingerprintVersion);
assert.equal(captured.sourceFile, browser.sourceFile);
assert.equal(captured.sourceLine, browser.sourceLine);
assert.equal(captured.sourceColumn, browser.sourceColumn);

for (const forgedSource of [
  'components/team/TeamErrorsPanel.tsx',
  'static/project.js',
  'static/chunks/app/project.tsx',
  'static/chunks/app/project.js?token=secret',
  'static/../project.js',
]) {
  assert.equal(sanitizeClientUiDiagnostic({
    sourceFile: forgedSource,
    sourceLine: 12,
    sourceColumn: 4,
  }, new Date()).sourceLocation, null, `服务端必须拒绝非构建产物位置：${forgedSource}`);
}
const forgedStack = new TypeError('render failed');
forgedStack.stack = 'render failed at components/team/TeamErrorsPanel.tsx:88:5';
assert.equal(browserFeatures(forgedStack, 'error', origin).sourceFile, undefined);
assert.equal(desktopFeatures(forgedStack, 'error', origin).sourceFile, undefined);

assert.equal(CLIENT_UI_OPERATION_TTL_MS, 4_000, '浏览器操作上下文 TTL 必须为 4 秒');
assert.match(CLIENT_UI_DIAGNOSTICS_SCRIPT, /operationTtlMs = 4_000/,
  '实际注入脚本默认 TTL 必须与浏览器 4 秒策略一致');

console.log('PASS shared browser/server/desktop/injected diagnostic policy vectors');
