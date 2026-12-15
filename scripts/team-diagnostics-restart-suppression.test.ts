import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dirname, '..');
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
interface ResolvedModule { url: string; format?: string | null; shortCircuit?: boolean }
type NextResolve = (specifier: string, context?: unknown) => ResolvedModule;
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule;
  }) => void;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base
        : extensions.map((extension) => `${base}${extension}`).find((file) => fs.existsSync(file));
      if (candidate) return nextResolve(pathToFileURL(candidate).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') {
        if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
        if (!specifier.startsWith('/')) return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-restart-suppression-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-restart-suppression',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_SERVER_RELEASE_ID: 'server-restart-suppression-v1',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const {
  ROUTE_FAILURE_BUCKET_MS,
  teamRouteFailureEventKey,
  withTeamRoute,
} = await import('../lib/team-service/route-wrapper.ts');
const {
  getTeamErrorDiagnostic,
  listTeamErrors,
  recordTeamError,
  resolveTeamError,
} = await import('../lib/team-service/diagnostics.ts');
const {
  resetTeamRuntimeStateForTests,
  setTeamRuntimePhase,
} = await import('../lib/team-service/runtime/state.ts');
const {
  diagnosticFeatures,
  diagnosticMessageFingerprint,
  diagnosticRoute,
  diagnosticEventSignature,
  isExpectedClientFormFailure,
  isTransientClientDiagnostic,
} = await import('../lib/team-service/client-diagnostics-policy.ts');
const {
  diagnosticFeatures: desktopDiagnosticFeatures,
  diagnosticMessageFingerprint: desktopMessageFingerprint,
  diagnosticRoute: desktopRoute,
  isExpectedClientFormFailure: isExpectedDesktopFormFailure,
  isTransientClientDiagnostic: isTransientDesktopDiagnostic,
} = await import('../desktop/client/diagnostic-policy.ts');
const { ClientDiagnosticQueue } = await import('../desktop/client/client-diagnostics.ts');
const {
  CLIENT_UI_DIAGNOSTICS_SCRIPT,
  installClientUiDiagnostics,
} = await import('../desktop/client/ui-diagnostics.ts');
const resolveAllRoute = await import('../app/api/team/errors/resolve-all/route.ts');
const reportErrorsRoute = await import('../app/api/team/errors/report/route.ts');
const errorsRoute = await import('../app/api/team/errors/route.ts');
const errorDiagnosticsRoute = await import('../app/api/team/errors/[id]/diagnostics/route.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-restart-suppression', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal(
  (await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available,
  true,
);
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-restart-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-restart-password' });

async function account(employeeId: string) {
  const created = await service.createUser(adminSession.principal, {
    employeeId, displayName: `成员${employeeId}`, role: 'employee',
  });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-restart-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-restart-password` });
  return {
    principal: authenticated.principal,
    cookie: sessionCookie(authenticated.token).split(';', 1)[0],
  };
}

const alice = await account('0001');
const bob = await account('0002');
const request = (pathname: string) => new Request(`https://studio.example.test${pathname}`, {
  headers: { Cookie: alice.cookie, 'x-creative-studio-client-version': '0.8.0' },
});
const aliceErrors = () => listTeamErrors(db, { userId: alice.principal.userId, role: 'employee' }).items;

try {
  setTeamRuntimePhase('ready', { ready: true, maintenance: false });

  const polling503 = withTeamRoute('/api/team/dashboard', 'GET', async () => Response.json(
    { error: 'restarting', message: '服务正在重启。' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  ));
  const pollingResponse = await polling503(request('/api/team/dashboard'));
  assert.equal(pollingResponse.status, 503);
  assert.deepEqual(aliceErrors(), [], '只读轮询接口在重启时返回 503，不得写入系统错误');

  const foreground503 = withTeamRoute('/api/team/usage', 'GET', async () => Response.json(
    { error: 'usage_failed', message: '用量读取失败。' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  ));
  const foregroundResponse = await foreground503(request('/api/team/usage'));
  assert.equal(foregroundResponse.status, 503);
  assert.equal(aliceErrors().length, 1, '前台接口的真实 503 仍必须进入错误中心');

  setTeamRuntimePhase('draining', { ready: false, maintenance: true });
  const drainingFailure = withTeamRoute('/api/team/usage', 'GET', async () => {
    throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  });
  const drainingResponse = await drainingFailure(request('/api/team/usage'));
  assert.equal(drainingResponse.status, 500);
  assert.equal(aliceErrors().length, 1, '受控停机排空期间的瞬时连接中断不得新增错误');
  const drainingBusinessFailure = withTeamRoute('/api/team/usage', 'GET', async () => {
    throw new Error('usage projection failed');
  });
  const drainingBusinessResponse = await drainingBusinessFailure(request('/api/team/usage'));
  assert.equal(drainingBusinessResponse.status, 500);
  assert.equal(aliceErrors().length, 2, '停机排空期间的真实 500 业务故障仍必须记录');
  assert.match(
    aliceErrors().find((item) => item.code === 'route_handler_failed')?.eventKey ?? '',
    /^server-api:.+:server-restart-suppression-v1:/,
    '路由异常 eventKey 必须包含 release 与时间桶',
  );

  setTeamRuntimePhase('ready', { ready: true, maintenance: false });
  const repeated = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'dashboard',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: 'server-api:repeat:alice',
  });
  const resolved = resolveTeamError(db, alice.principal, repeated.errorId);
  assert.ok(resolved.resolvedAt);
  const replayed = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'dashboard',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: 'server-api:repeat:alice',
  });
  assert.equal(replayed.errorId, repeated.errorId);
  assert.equal(replayed.resolvedAt, resolved.resolvedAt, '已处理的 server_api 记录不得被同事件自动置回未处理');

  const bucketAnchor = Date.parse('2026-12-04T03:00:00.000Z');
  const failureKeyInput = {
    route: '/api/team/usage',
    method: 'GET',
    actorUserId: alice.principal.userId,
    scope: null,
    taskId: null,
    code: 'route_handler_failed',
    serverReleaseId: 'server-restart-suppression-v1',
  };
  const sameBucketKey = teamRouteFailureEventKey({ ...failureKeyInput, nowMs: bucketAnchor });
  const sameBucketLaterKey = teamRouteFailureEventKey({
    ...failureKeyInput,
    nowMs: bucketAnchor + ROUTE_FAILURE_BUCKET_MS - 1,
  });
  const nextBucketKey = teamRouteFailureEventKey({
    ...failureKeyInput,
    nowMs: bucketAnchor + ROUTE_FAILURE_BUCKET_MS,
  });
  const newReleaseKey = teamRouteFailureEventKey({
    ...failureKeyInput,
    serverReleaseId: 'server-restart-suppression-v2',
    nowMs: bucketAnchor,
  });
  assert.equal(sameBucketLaterKey, sameBucketKey, '同一时间桶内聚合为同一事件');
  assert.notEqual(nextBucketKey, sameBucketKey, '下一时间桶必须建立新事件');
  assert.notEqual(newReleaseKey, sameBucketKey, '新 release 必须建立新事件');
  const bucketed = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'team',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: sameBucketKey,
    serverReleaseId: failureKeyInput.serverReleaseId,
  });
  const bucketedResolved = resolveTeamError(db, alice.principal, bucketed.errorId);
  const sameBucketReplay = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'team',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: sameBucketLaterKey,
    serverReleaseId: failureKeyInput.serverReleaseId,
  });
  assert.equal(sameBucketReplay.errorId, bucketed.errorId);
  assert.equal(sameBucketReplay.resolvedAt, bucketedResolved.resolvedAt, '同桶重放不得复活已处理记录');
  const nextBucketRecord = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'team',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: nextBucketKey,
    serverReleaseId: failureKeyInput.serverReleaseId,
  });
  assert.notEqual(nextBucketRecord.errorId, bucketed.errorId, '下一时间桶必须新建未处理记录');
  assert.equal(nextBucketRecord.resolvedAt, null);
  const newReleaseRecord = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'team',
    stage: 'server_api',
    origin: 'server_api',
    code: 'route_handler_failed',
    eventKey: newReleaseKey,
    serverReleaseId: 'server-restart-suppression-v2',
  });
  assert.notEqual(newReleaseRecord.errorId, bucketed.errorId, '新 release 必须新建未处理记录');
  assert.equal(listTeamErrors(db, { userId: alice.principal.userId, role: 'employee' }, { errorId: bucketed.errorId })
    .items[0]?.resolvedAt, bucketedResolved.resolvedAt, '旧已处理记录保持原状态');

  const transientReasons: unknown[] = [
    new TypeError('Failed to fetch'),
    new TypeError('Load failed'),
    new Error('NetworkError when attempting to fetch resource.'),
    new DOMException('The operation was aborted.', 'AbortError'),
    Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' }),
    new Error('error loading dynamically imported module'),
    new SyntaxError('Unexpected token \'<\', "<!DOCTYPE html>" is not valid JSON'),
  ];
  for (const reason of transientReasons) {
    assert.equal(isTransientClientDiagnostic(reason), true, `浏览器应过滤：${String(reason)}`);
    assert.equal(isTransientDesktopDiagnostic(reason), true, `桌面壳应过滤：${String(reason)}`);
  }
  for (const status of [400, 409, 422]) {
    const formFailure = { response: { status } };
    assert.equal(isExpectedClientFormFailure(formFailure), true);
    assert.equal(isExpectedDesktopFormFailure(formFailure), true);
  }
  assert.equal(isExpectedClientFormFailure({ response: { status: 500 } }), false);
  assert.equal(isExpectedDesktopFormFailure({ response: { status: 500 } }), false);
  const realFailure = new Error('render exploded while reading the timeline');
  assert.equal(isTransientClientDiagnostic(realFailure), false);
  assert.equal(isTransientDesktopDiagnostic(realFailure), false);
  assert.equal(
    diagnosticEventSignature({ stage: 'client_ui', phase: 'error', code: 'ui_runtime_error' }),
    diagnosticEventSignature({ stage: 'client_ui', phase: 'error', code: 'ui_runtime_error' }),
  );
  assert.notEqual(
    diagnosticEventSignature({ stage: 'client_ui', phase: 'error', code: 'ui_runtime_error' }),
    diagnosticEventSignature({ stage: 'client_ui', phase: 'unhandledrejection', code: 'unhandled_rejection' }),
  );
  for (const message of [
    'render exploded at https://example.test/?signature=secret',
    'render exploded at https://other.example.test/?signature=secret2 C:\\private\\source.png',
    'timeline reference is missing',
  ]) {
    assert.equal(diagnosticMessageFingerprint(message), desktopMessageFingerprint(message),
      '浏览器与桌面壳必须生成相同错误指纹');
  }
  assert.equal(
    diagnosticRoute('https://studio.example.test/team/errors?token=secret#detail'),
    '/team/errors',
  );
  assert.equal(desktopRoute('https://studio.example.test/team/errors?token=secret#detail'), '/team/errors');
  assert.equal(
    diagnosticRoute('/projects/11111111-1111-4111-8111-111111111111?token=secret'),
    '/projects/<id>',
  );
  assert.equal(desktopRoute('/projects/11111111-1111-4111-8111-111111111111?token=secret'), '/projects/<id>');
  assert.equal(diagnosticRoute('/private/employee-name?token=secret'), '');
  assert.equal(desktopRoute('/private/employee-name?token=secret'), '');
  const stackFailure = new TypeError('Cannot read properties of null (reading \'timeline\')');
  stackFailure.stack = [
    "TypeError: Cannot read properties of null (reading 'timeline')",
    '    at render (https://studio.example.test/_next/static/chunks/app/projects/page-safe.js:17:9?secret=1)',
    '    at https://studio.example.test/private/employee.tsx:2:3',
  ].join('\n');
  assert.deepEqual(
    diagnosticFeatures(stackFailure, 'error', 'https://studio.example.test'),
    desktopDiagnosticFeatures(stackFailure, 'error', 'https://studio.example.test'),
    '浏览器与桌面壳必须生成相同的类别、摘要、指纹版本和受控位置',
  );
  const stackFeatures = diagnosticFeatures(stackFailure, 'error', 'https://studio.example.test');
  assert.equal(stackFeatures.exceptionType, 'type_error');
  assert.equal(stackFeatures.summaryCode, 'nullish_property_access');
  assert.match(stackFeatures.messageFingerprint, /^[a-f0-9]{16}$/);
  assert.equal(stackFeatures.fingerprintVersion, 'client-ui-v1');
  assert.equal(stackFeatures.sourceFile, 'static/chunks/app/projects/page-safe.js');
  assert.equal(stackFeatures.sourceLine, 17);
  assert.equal(stackFeatures.sourceColumn, 9);
  const browserSignature = (message: string, route: string) => diagnosticEventSignature({
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    messageFingerprint: diagnosticMessageFingerprint(message), route,
  });
  assert.equal(
    browserSignature('render exploded at https://example.test/?signature=secret', '/team/errors'),
    browserSignature('render exploded at https://other.example.test/?signature=secret2', '/team/errors?token=secret'),
    '相同 kind、规范化 message、route 必须同签名',
  );
  assert.notEqual(
    browserSignature('render exploded', '/team/errors'),
    browserSignature('timeline missing', '/team/errors'),
    '不同 message 不得合并',
  );
  assert.notEqual(
    browserSignature('render exploded', '/team/errors'),
    browserSignature('render exploded', '/team/tasks'),
    '不同 route 不得合并',
  );

  const listeners = new Map<string, (event: { reason?: unknown }) => void>();
  const desktopReports: unknown[] = [];
  const detach = installClientUiDiagnostics({
    addEventListener(name, listener) { listeners.set(name, listener as (event: { reason?: unknown }) => void); },
    removeEventListener(name) { listeners.delete(name); },
  }, { report(input) { desktopReports.push(input); } });
  for (const reason of transientReasons) listeners.get('unhandledrejection')?.({ reason });
  assert.equal(desktopReports.length, 0, '桌面壳不得上报重启/发版瞬态异常');
  listeners.get('unhandledrejection')?.({ reason: realFailure });
  assert.equal(desktopReports.length, 1, '真实渲染异常仍必须上报');
  detach();

  const scriptListeners = new Map<string, (event: { reason?: unknown }) => void>();
  const scriptReports: unknown[] = [];
  const fakeWindow = {
    addEventListener(name: string, listener: (event: { reason?: unknown }) => void) { scriptListeners.set(name, listener); },
    location: { pathname: '/projects/11111111-1111-4111-8111-111111111111?token=secret', origin: 'https://studio.example.test' },
    desktopBridge: { reportClientError(input: unknown) { scriptReports.push(input); } },
  };
  new Function('window', 'crypto', CLIENT_UI_DIAGNOSTICS_SCRIPT)(fakeWindow, {
    randomUUID: () => '00000000-0000-4000-8000-000000000000',
  });
  for (const reason of transientReasons) scriptListeners.get('unhandledrejection')?.({ reason });
  assert.equal(scriptReports.length, 0, '注入脚本必须采用相同的瞬态过滤规则');
  scriptListeners.get('unhandledrejection')?.({ reason: realFailure });
  assert.equal(scriptReports.length, 1);
  assert.equal(
    (scriptReports[0] as { messageFingerprint?: string }).messageFingerprint,
    desktopMessageFingerprint(realFailure),
    '注入脚本与桌面策略必须生成相同的安全错误指纹',
  );
  assert.equal((scriptReports[0] as { route?: string }).route, '/projects/<id>');
  assert.equal((scriptReports[0] as { clientEntry?: string }).clientEntry, 'thin_client');
  assert.equal((scriptReports[0] as { exceptionType?: string }).exceptionType, 'error');
  assert.equal((scriptReports[0] as { summaryCode?: string }).summaryCode, 'async_rejection');
  assert.equal((scriptReports[0] as { fingerprintVersion?: string }).fingerprintVersion, 'client-ui-v1');

  const queueFile = path.join(root, 'diagnostic-queue.json');
  const queue = new ClientDiagnosticQueue(queueFile);
  assert.equal(queue.capture({
    clientEventId: 'event-a', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
  }).kind, 'pending');
  const duplicate = queue.capture({
    clientEventId: 'event-b', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
  });
  assert.equal(duplicate.kind, 'pending', '相同指纹的独立离线事件必须保留');
  assert.equal(duplicate.clientEventId, 'event-b');
  assert.equal(queue.pending().length, 2);
  assert.equal(queue.capture({
    clientEventId: 'event-a', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
  }).kind, 'duplicate', '同一 clientEventId 的重放仍须去重');
  queue.capture({
    clientEventId: 'event-c', stage: 'client_ui', phase: 'unhandledrejection', code: 'unhandled_rejection',
  });
  assert.equal(queue.pending().length, 3, '不同阶段或错误码不是同类错误');

  const aliceExtra = recordTeamError(db, {
    actorUserId: alice.principal.userId,
    module: 'image',
    stage: 'download',
    code: 'alice_batch_extra',
    eventKey: 'alice-batch-extra',
  });
  const bobError = recordTeamError(db, {
    actorUserId: bob.principal.userId,
    module: 'video',
    stage: 'download',
    code: 'bob_batch_pending',
    eventKey: 'bob-batch-pending',
  });
  const write = (body: unknown, cookie = alice.cookie) => new Request(
    'https://studio.example.test/api/team/errors/resolve-all',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${cookie}; __Host-team_csrf=restart-csrf`,
        Origin: 'https://studio.example.test',
        'x-csrf-token': 'restart-csrf',
      },
      body: JSON.stringify(body),
    },
  );

  const crossUser = await resolveAllRoute.POST(write({ actorUserId: bob.principal.userId }));
  assert.equal(crossUser.status, 403, '员工不得借批量处理影响他人记录');
  const malformedBatch = await resolveAllRoute.POST(new Request(
    'https://studio.example.test/api/team/errors/resolve-all',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${alice.cookie}; __Host-team_csrf=restart-csrf`,
        Origin: 'https://studio.example.test',
        'x-csrf-token': 'restart-csrf',
      },
      body: '{"actorUserId":',
    },
  ));
  assert.equal(malformedBatch.status, 400, '坏 JSON 必须拒绝而不是按空对象全清');
  const unresolvedBefore = aliceErrors().filter((item) => !item.resolvedAt).length;
  const employeeBatch = await resolveAllRoute.POST(write({}));
  assert.equal(employeeBatch.status, 200, await employeeBatch.clone().text());
  assert.deepEqual(await employeeBatch.json(), { resolved: unresolvedBefore });
  assert.ok(aliceErrors().every((item) => item.resolvedAt), '员工批量处理应清空本人所有未处理记录');
  assert.equal(listTeamErrors(db, { userId: bob.principal.userId, role: 'employee' })
    .items.find((item) => item.errorId === bobError.errorId)?.resolvedAt, null);
  assert.ok(listTeamErrors(db, { userId: alice.principal.userId, role: 'employee' }, { errorId: aliceExtra.errorId })
    .items[0]?.resolvedAt);

  const adminCookie = sessionCookie(adminSession.token).split(';', 1)[0];
  const bobSecond = recordTeamError(db, {
    actorUserId: bob.principal.userId,
    module: 'video',
    stage: 'download',
    code: 'bob_batch_second',
    eventKey: 'bob-batch-second',
  });
  const adminBatch = await resolveAllRoute.POST(write({ actorUserId: bob.principal.userId }, adminCookie));
  assert.equal(adminBatch.status, 200, await adminBatch.clone().text());
  assert.deepEqual(await adminBatch.json(), { resolved: 2 });
  const bobAfterAdmin = listTeamErrors(db, { userId: bob.principal.userId, role: 'employee' }).items;
  assert.ok(bobAfterAdmin.filter((item) => item.errorId === bobError.errorId || item.errorId === bobSecond.errorId)
    .every((item) => item.resolvedAt));

  const bobThird = recordTeamError(db, {
    actorUserId: bob.principal.userId,
    module: 'video',
    stage: 'download',
    code: 'bob_batch_third',
    eventKey: 'bob-batch-third',
  });
  recordTeamError(db, {
    actorUserId: bob.principal.userId,
    module: 'video',
    stage: 'download',
    code: 'bob_batch_fourth',
    eventKey: 'bob-batch-fourth',
  });
  const filteredBatch = await resolveAllRoute.POST(write({ errorId: bobThird.errorId }, adminCookie));
  assert.equal(filteredBatch.status, 200, await filteredBatch.clone().text());
  assert.deepEqual(await filteredBatch.json(), { resolved: 1 }, '管理员按当前错误编号筛选批量处理');

  const capturedAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const apiUiBody = {
    clientEventId: 'api-ui-diagnostic-1',
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'browser', capturedAt,
    route: 'https://studio.example.test/canvas/1d4ec160-0916-4691-bd90-6b62f5079e45?token=SECRET#node',
    operation: 'switch_step',
    exceptionType: 'range_error', summaryCode: 'invalid_index_access',
    messageFingerprint: '1122334455667788', fingerprintVersion: 'client-ui-v1',
    sourceFile: 'static/chunks/app/canvas/page-def456.js', sourceLine: 12, sourceColumn: 7,
    actorUserId: bob.principal.userId, operationId: 'forged-operation', attemptId: 'forged-attempt',
    message: '合成秘密 C:\\private\\storyboard.png Authorization: Bearer SECRET',
  };
  const reportRequest = (body: unknown) => new Request('https://studio.example.test/api/team/errors/report', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `${alice.cookie}; __Host-team_csrf=restart-csrf`,
      Origin: 'https://studio.example.test',
      'x-csrf-token': 'restart-csrf',
      'x-creative-studio-client-version': '0.7.1',
      'x-creative-studio-client-api': '1',
    },
    body: JSON.stringify(body),
  });
  const apiReportResponse = await reportErrorsRoute.POST(reportRequest(apiUiBody));
  assert.equal(apiReportResponse.status, 201, await apiReportResponse.clone().text());
  const apiReport = await apiReportResponse.json() as {
    errorId: string;
    actorUserId: string;
    operationId: string | null;
    attemptId: string | null;
    route: string | null;
    pageLabel: string | null;
    capturedAt: string | null;
    actionHint: string;
    classification: string;
  };
  assert.equal(apiReport.actorUserId, alice.principal.userId);
  assert.equal(apiReport.operationId, null);
  assert.equal(apiReport.attemptId, null);
  assert.equal(apiReport.route, '/canvas/<id>');
  assert.equal(apiReport.pageLabel, '创作画布');
  assert.equal(apiReport.capturedAt, capturedAt);
  assert.equal(apiReport.classification, 'classified');
  assert.match(apiReport.actionHint, /生产影响未知/);
  assert.doesNotMatch(apiReport.actionHint, /重试当前任务/);
  assert.doesNotMatch(JSON.stringify(apiReport), /SECRET|C:\\\\private|Authorization/);
  const apiReplayResponse = await reportErrorsRoute.POST(reportRequest(apiUiBody));
  assert.equal(apiReplayResponse.status, 201);
  assert.equal((await apiReplayResponse.json() as { errorId: string }).errorId, apiReport.errorId,
    'HTTP 重放必须返回原错误编号');

  const employeeListResponse = await errorsRoute.GET(new Request(
    `https://studio.example.test/api/team/errors?errorId=${encodeURIComponent(apiReport.errorId)}`,
    { headers: { Cookie: alice.cookie } },
  ));
  assert.equal(employeeListResponse.status, 200, await employeeListResponse.clone().text());
  assert.equal(employeeListResponse.headers.get('cache-control'), 'no-store');
  const employeeList = await employeeListResponse.json() as {
    items: Array<{ similarStats: unknown; route: string | null; exceptionTypeLabel: string | null }>;
  };
  assert.equal(employeeList.items.length, 1);
  assert.equal(employeeList.items[0].similarStats, null, '员工列表不得包含团队统计');
  assert.equal(employeeList.items[0].route, '/canvas/<id>');
  assert.equal(employeeList.items[0].exceptionTypeLabel, '范围错误');

  const adminListResponse = await errorsRoute.GET(new Request(
    `https://studio.example.test/api/team/errors?errorId=${encodeURIComponent(apiReport.errorId)}`,
    { headers: { Cookie: adminCookie } },
  ));
  const adminList = await adminListResponse.json() as {
    items: Array<{
      similarStats: {
        reportCount: number;
        accountCount: number;
        windowStart: string;
        windowEnd: string;
      } | null;
    }>;
  };
  assert.equal(adminList.items[0].similarStats?.reportCount, 1);
  assert.equal(adminList.items[0].similarStats?.accountCount, 1);
  const adminSnapshotAt = adminList.items[0].similarStats!.windowEnd;
  getTeamErrorDiagnostic(db, { userId: alice.principal.userId, role: 'employee' }, apiReport.errorId);

  const employeeDownloadResponse = await errorDiagnosticsRoute.GET(
    new Request(`https://studio.example.test/api/team/errors/${apiReport.errorId}/diagnostics`, {
      headers: { Cookie: alice.cookie },
    }),
    { params: Promise.resolve({ id: apiReport.errorId }) },
  );
  assert.equal(employeeDownloadResponse.status, 200, await employeeDownloadResponse.clone().text());
  assert.equal(employeeDownloadResponse.headers.get('cache-control'), 'no-store');
  assert.match(employeeDownloadResponse.headers.get('content-disposition') ?? '', /attachment/);
  const employeeDownload = await employeeDownloadResponse.json() as {
    route: string | null;
    capturedAt: string | null;
    similarStats: unknown;
    sourceLocation: { line: number; column: number } | null;
  };
  assert.equal(employeeDownload.route, '/canvas/<id>');
  assert.equal(employeeDownload.capturedAt, capturedAt);
  assert.equal(employeeDownload.similarStats, null);
  assert.deepEqual(employeeDownload.sourceLocation, {
    file: 'static/chunks/app/canvas/page-def456.js', line: 12, column: 7,
  });
  assert.doesNotMatch(JSON.stringify(employeeDownload), /SECRET|C:\\\\private|Authorization/);
  const adminDownloadResponse = await errorDiagnosticsRoute.GET(
    new Request(`https://studio.example.test/api/team/errors/${apiReport.errorId}/diagnostics?at=${encodeURIComponent(adminSnapshotAt)}`, {
      headers: { Cookie: adminCookie },
    }),
    { params: Promise.resolve({ id: apiReport.errorId }) },
  );
  assert.equal(adminDownloadResponse.status, 200, await adminDownloadResponse.clone().text());
  const adminDownload = await adminDownloadResponse.json() as {
    route: string | null;
    capturedAt: string | null;
    sourceLocation: unknown;
    similarStats: { reportCount: number; accountCount: number; windowStart: string; windowEnd: string } | null;
  };
  assert.equal(adminDownload.route, employeeDownload.route);
  assert.equal(adminDownload.capturedAt, employeeDownload.capturedAt);
  assert.deepEqual(adminDownload.sourceLocation, employeeDownload.sourceLocation);
  assert.deepEqual(adminDownload.similarStats, adminList.items[0].similarStats,
    '诊断下载必须使用列表快照 at 生成完全相同的统计窗口');
  assert.doesNotMatch(JSON.stringify(adminDownload), /SECRET|C:\\\\private|Authorization/);
  for (const invalidAt of ['not-a-time', new Date(Date.now() + 60_000).toISOString()]) {
    const invalidSnapshotResponse = await errorDiagnosticsRoute.GET(
      new Request(`https://studio.example.test/api/team/errors/${apiReport.errorId}/diagnostics?at=${encodeURIComponent(invalidAt)}`, {
        headers: { Cookie: adminCookie },
      }),
      { params: Promise.resolve({ id: apiReport.errorId }) },
    );
    assert.equal(invalidSnapshotResponse.status, 400, `非法/未来统计时点必须拒绝：${invalidAt}`);
  }
  const bobDownloadResponse = await errorDiagnosticsRoute.GET(
    new Request(`https://studio.example.test/api/team/errors/${apiReport.errorId}/diagnostics`, {
      headers: { Cookie: bob.cookie },
    }),
    { params: Promise.resolve({ id: apiReport.errorId }) },
  );
  assert.equal(bobDownloadResponse.status, 404, '跨账号诊断下载必须拒绝');
  const forgedAssociationResponse = await reportErrorsRoute.POST(reportRequest({
    clientEventId: 'api-ui-forged-task',
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', taskId: 'task-bob',
    route: '/projects/project-bob', exceptionType: 'type_error',
    messageFingerprint: '1122334455667788', fingerprintVersion: 'client-ui-v1',
  }));
  assert.equal(forgedAssociationResponse.status, 403, '伪造任务关联必须拒绝');
  const whitespaceTaskResponse = await reportErrorsRoute.POST(reportRequest({
    clientEventId: 'api-ui-whitespace-task',
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', taskId: '   ',
  }));
  assert.equal(whitespaceTaskResponse.status, 201);
  const whitespaceTask = await whitespaceTaskResponse.json() as {
    taskId: string | null;
    taskAssociation: string;
    impactLabel: string;
    taskHref: string | null;
  };
  assert.equal(whitespaceTask.taskId, null);
  assert.equal(whitespaceTask.taskAssociation, 'unknown');
  assert.equal(whitespaceTask.impactLabel, '生产影响未知');
  assert.equal(whitespaceTask.taskHref, null);
  const forgedSourceResponse = await reportErrorsRoute.POST(reportRequest({
    clientEventId: 'api-ui-forged-source',
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    route: '/settings', exceptionType: 'error', summaryCode: 'render_failed',
    messageFingerprint: '1122334455667788', fingerprintVersion: 'client-ui-v1',
    sourceFile: 'components/team/TeamErrorsPanel.tsx', sourceLine: 88, sourceColumn: 5,
  }));
  assert.equal(forgedSourceResponse.status, 201, '非法代码位置只能单项丢弃，基础报告仍须有效');
  const forgedSource = await forgedSourceResponse.json() as {
    sourceLocation: unknown;
    classification: string;
  };
  assert.equal(forgedSource.sourceLocation, null);
  assert.equal(forgedSource.classification, 'classified');
  const invalidPairResponse = await reportErrorsRoute.POST(reportRequest({
    clientEventId: 'api-ui-invalid-pair',
    stage: 'client_ui', phase: 'error', code: 'unhandled_rejection',
  }));
  assert.equal(invalidPairResponse.status, 400, 'API 必须拒绝任意 client_ui phase/code 组合');

  assert.equal(bob.principal.userId.length > 0, true);
  console.log('PASS restart diagnostics suppression, client filtering, resolved stability and scoped batch resolution');
} finally {
  resetTeamRuntimeStateForTests();
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
