import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ClientDiagnosticQueue, sanitizeClientDiagnostic } = require('../dist-desktop/client/client-diagnostics.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-diagnostics-'));
const filePath = path.join(root, 'accounts', 'account-a', 'diagnostics.json');
try {
  const queue = new ClientDiagnosticQueue(filePath, { maxEvents: 2 });
  const input = {
    clientEventId: 'ui-event-a', stage: 'client_ui', phase: 'unhandledrejection',
    code: 'unhandled_rejection', clientVersion: '0.7.1',
    message: 'Cookie=secret Authorization: Bearer secret https://example.test/?signature=secret C:\\private\\original.png',
    stack: 'sensitive source text', requestBody: 'must not persist', cookies: 'must not persist',
  };
  const first = queue.capture(input);
  assert.equal(queue.capture(input).clientEventId, first.clientEventId);
  assert.equal(queue.pending().length, 1, '同一异常只能进入队列一次');
  assert.equal(queue.capture({ ...input, clientEventId: 'transfer-event-b', stage: 'download', transferId: 'transfer-b' }).kind, 'pending');
  assert.equal(queue.capture({ ...input, clientEventId: 'update-event-c', stage: 'client_update', phase: 'verification' }).kind, 'pending');
  assert.deepEqual(queue.pending().map((event) => event.clientEventId), ['transfer-event-b', 'update-event-c'], '容量满时保留最新且严格有界');
  const persisted = fs.readFileSync(filePath, 'utf8');
  for (const forbidden of ['secret', 'sensitive', 'requestBody', 'cookies', 'signature', 'private']) assert.equal(persisted.includes(forbidden), false, forbidden);

  const signatureFile = path.join(root, 'diagnostic-signatures.json');
  const signatures = new ClientDiagnosticQueue(signatureFile, { maxEvents: 20 });
  const signatureInput = {
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    route: '/team/errors?private=secret',
    message: 'render exploded at https://example.test/?signature=secret C:\\private\\source.png',
  };
  assert.equal(signatures.capture({ ...signatureInput, clientEventId: 'signature-a' }).kind, 'pending');
  assert.equal(signatures.capture({
    ...signatureInput, clientEventId: 'signature-a-repeat',
    message: 'render exploded at https://other.example.test/?signature=secret2 D:\\other\\source.png',
  }).kind, 'pending', '相同指纹的独立上报必须保留独立事件编号');
  assert.equal(signatures.capture({
    ...signatureInput, clientEventId: 'signature-message-b', message: 'timeline reference is missing',
  }).kind, 'pending', '不同 message 不得合并');
  assert.equal(signatures.capture({
    ...signatureInput, clientEventId: 'signature-route-b', route: '/team/tasks',
  }).kind, 'pending', '不同 route 不得合并');
  assert.equal(signatures.pending().length, 4);
  assert.equal(new Set(signatures.pending().map((event) => event.clientEventId)).size, 4);
  assert.equal(signatures.pending().filter((event) => event.messageFingerprint
    === signatures.pending()[0].messageFingerprint).length, 3,
  '相同指纹的独立事件都必须保留，不能按签名折叠');
  const signaturePersisted = fs.readFileSync(signatureFile, 'utf8');
  for (const forbidden of ['secret', 'source.png', 'other.example', 'private=secret']) {
    assert.equal(signaturePersisted.includes(forbidden), false, `诊断签名不得持久化 ${forbidden}`);
  }
  assert.ok(signatures.pending().every((event) => event.route && !event.route.includes('?')));
  assert.ok(signatures.pending().every((event) => Object.hasOwn(event, 'message') === false));

  queue.capture({ ...input, clientEventId: 'expired-event', capturedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() });
  assert.equal(queue.pending().some((event) => event.clientEventId === 'expired-event'), false, '过期事件不得继续占用离线队列');
  const restarted = new ClientDiagnosticQueue(filePath, { maxEvents: 2 });
  assert.deepEqual(restarted.pending().map((event) => event.clientEventId), ['transfer-event-b', 'update-event-c'], '重开后保留待报事件');
  assert.equal(restarted.acknowledge('missing-event'), false);
  assert.equal(restarted.acknowledge('transfer-event-b'), true, '仅服务端成功才确认');
  assert.deepEqual(restarted.pending().map((event) => event.clientEventId), ['update-event-c']);
  assert.deepEqual(new ClientDiagnosticQueue(filePath).pending().map((event) => event.clientEventId), ['update-event-c']);

  const legacyFile = path.join(root, 'legacy', 'diagnostics.json');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacyCapturedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(legacyFile, JSON.stringify({
    schemaVersion: 1,
    events: [
      {
        clientEventId: 'legacy-missing-time', stage: 'client_ui', phase: 'error',
        code: 'ui_runtime_error', route: 'https://studio.example.test/projects/11111111-1111-4111-8111-111111111111?secret=1',
        message: 'legacy raw secret must be removed', stack: 'legacy raw stack',
        messageFingerprint: '1111222233334444', fingerprintVersion: 'client-ui-v1',
      },
      {
        clientEventId: 'legacy-independent-a', capturedAt: legacyCapturedAt,
        stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
        route: '/team/errors', messageFingerprint: 'aaaabbbbccccdddd',
        fingerprintVersion: 'client-ui-v1',
      },
      {
        clientEventId: 'legacy-independent-b', capturedAt: legacyCapturedAt,
        stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
        route: '/team/errors', messageFingerprint: 'aaaabbbbccccdddd',
        fingerprintVersion: 'client-ui-v1',
      },
    ],
  }));
  const legacy = new ClientDiagnosticQueue(legacyFile);
  const legacyEvents = legacy.pending();
  assert.equal(legacyEvents.length, 3, '旧队列合法基础事件必须可读');
  assert.equal(Object.hasOwn(legacyEvents.find((event) => event.clientEventId === 'legacy-missing-time'), 'capturedAt'),
    false, '缺捕获时间的旧事件不得伪造成当前时间');
  assert.equal(legacyEvents.find((event) => event.clientEventId === 'legacy-missing-time').route, '/projects/<id>');
  assert.deepEqual(legacyEvents.filter((event) => event.clientEventId.startsWith('legacy-independent'))
    .map((event) => event.clientEventId), ['legacy-independent-a', 'legacy-independent-b'],
  '相同指纹的独立旧事件必须各自保留');
  const legacyPersisted = fs.readFileSync(legacyFile, 'utf8');
  assert.equal(legacyPersisted.includes('legacy raw secret'), false, '旧队列重读后必须清除原文');
  assert.equal(legacyPersisted.includes('legacy raw stack'), false, '旧队列重读后必须清除堆栈');

  const observedQueueFile = path.join(root, 'observed-new', 'diagnostics.json');
  const observedQueue = new ClientDiagnosticQueue(observedQueueFile);
  observedQueue.capture({
    clientEventId: 'new-without-capture', stage: 'download', phase: 'transport', code: 'offline',
  });
  const observedNew = observedQueue.pending()[0];
  assert.equal(Object.hasOwn(observedNew, 'capturedAt'), false, '新事件缺捕获时间时不得伪造 capturedAt');
  assert.match(observedNew.queuedAt, /^\d{4}-\d{2}-\d{2}T/, '新事件必须获得内部排队观察时间');

  const legacyObservedAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
  const legacyYoungFile = path.join(root, 'legacy-young', 'diagnostics.json');
  fs.mkdirSync(path.dirname(legacyYoungFile), { recursive: true });
  fs.writeFileSync(legacyYoungFile, JSON.stringify({
    schemaVersion: 1,
    events: [{
      clientEventId: 'legacy-young-missing-time', stage: 'client_ui', phase: 'error',
      code: 'ui_runtime_error', route: '/team/errors',
    }],
  }));
  const legacyObservedDate = new Date(legacyObservedAt);
  fs.utimesSync(legacyYoungFile, legacyObservedDate, legacyObservedDate);
  const legacyYoung = new ClientDiagnosticQueue(legacyYoungFile);
  const youngEvent = legacyYoung.pending()[0];
  assert.ok(youngEvent, '缺捕获时间但年轻于 7 天的旧事件必须仍可读');
  assert.equal(Object.hasOwn(youngEvent, 'capturedAt'), false);
  assert.ok(Math.abs(Date.parse(youngEvent.queuedAt) - legacyObservedAt) < 5,
    '首次读取旧文件必须使用文件 mtime 作为内部观察时间');
  assert.equal(
    new ClientDiagnosticQueue(legacyYoungFile).pending()[0]?.queuedAt,
    youngEvent.queuedAt,
    '重读旧队列必须保留首次观察时间，不能刷新为当前时间',
  );

  const legacyOldFile = path.join(root, 'legacy-old', 'diagnostics.json');
  fs.mkdirSync(path.dirname(legacyOldFile), { recursive: true });
  fs.writeFileSync(legacyOldFile, JSON.stringify({
    schemaVersion: 1,
    events: [{
      clientEventId: 'legacy-old-missing-time', stage: 'client_ui', phase: 'error',
      code: 'ui_runtime_error', route: '/team/errors',
    }],
  }));
  const legacyOldDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(legacyOldFile, legacyOldDate, legacyOldDate);
  assert.deepEqual(new ClientDiagnosticQueue(legacyOldFile).pending(), [],
    '缺捕获时间且文件 mtime 超过 7 天的旧事件必须丢弃');
  console.log('PASS client diagnostic stable identity, bounded persistence and acknowledgement');
  const { ClientDiagnosticReporter } = require('../dist-desktop/client/client-diagnostic-reporter.js');
  let userId = 'alice';
  let csrf = 0;
  const sent = [];
  let offline = true;
  let csrfCookie = null;
  const reportCookies = [];
  const session = {
    cookies: { async get() { return [{ name: '__Host-team_session', value: 'do-not-report' },
      ...(csrfCookie ? [{ name: '__Host-team_csrf', value: csrfCookie }] : [])]; } },
    async fetch(url, options) {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/team/auth/csrf') { csrf += 1; csrfCookie = 'csrf-token'; return Response.json({ csrfToken: csrfCookie }); }
      assert.equal(pathname, '/api/team/errors/report');
      reportCookies.push(options.headers.cookie);
      if (options.headers['x-creative-studio-diagnostic-owner'] !== userId) return new Response(null, { status: 403 });
      if (offline) throw new Error('network_offline');
      sent.push(JSON.parse(options.body));
      return Response.json({ errorId: `server-${sent.length}` }, { status: 201 });
    },
  };
  const reporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: root, clientDeviceId: '11111111-1111-4111-8111-111111111111',
    clientVersion: '0.7.1', session,
  });
  reporter.capture({ stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', clientEventId: 'logged-out-event' });
  assert.equal(reporter.pending().length, 0, '未登录事件不能绑定到之后的账号');
  reporter.setIdentity(userId);
  const event = { stage: 'download', phase: 'transport', code: 'network_offline', transferId: '22222222-2222-4222-8222-222222222222', clientEventId: 'transfer-alice' };
  reporter.capture(event);
  reporter.capture(event);
  await reporter.flush();
  assert.ok(reportCookies[0].includes(`__Host-team_csrf=${csrfCookie}`), '首个诊断写入必须携带刚签发的 CSRF Cookie');
  assert.equal(sent.length, 0);
  assert.equal(reporter.pending().length, 1, '离线失败和重复通知只保留一个事件');
  offline = false;
  userId = 'bob'; // Cookie 已变，身份轮询仍是 Alice。
  await reporter.flush();
  assert.equal(sent.length, 0);
  assert.equal(reporter.pending().length, 1, '会话切换不得确认旧账号事件');
  userId = 'alice';
  await reporter.flush();
  await reporter.flush();
  assert.equal(sent.length, 1, '重试不得生成重复上报请求');
  assert.equal(sent[0].clientEventId, 'transfer-alice');
  assert.equal(sent[0].transferId, event.transferId);
  assert.equal(reporter.pending().length, 0);
  assert.equal(JSON.stringify(sent).includes('do-not-report'), false, 'Cookie 不得进入诊断正文');
  reporter.setIdentity('bob');
  assert.equal(reporter.pending().length, 0);
  reporter.capture({ ...event, clientEventId: 'transfer-bob' });
  reporter.setIdentity('alice');
  assert.equal(reporter.pending().length, 0, '切回原账号不得读到其他账号事件');
  reporter.setIdentity('bob');
  reporter.capture({ ...event, actorUserId: 'alice', clientEventId: 'delayed-alice' });
  assert.equal(reporter.pending().some((event) => event.clientEventId === 'delayed-alice'), false, '延迟事件不得出现在当前 B 账号');
  reporter.setIdentity('alice');
  assert.equal(reporter.pending().some((event) => event.clientEventId === 'delayed-alice'), true, '延迟事件仍归原账号持久化');
  reporter.setIdentity('bob');
  reporter.setIdentity('bob');
  assert.equal(reporter.pending().length, 1);
  assert.ok(csrf >= 1);

  const transportRoot = path.join(root, 'transport-fields');
  const fullBodies = [];
  const fullReporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: transportRoot,
    clientDeviceId: '66666666-6666-4666-8666-666666666666', clientVersion: '0.7.1',
    session: {
      cookies: { async get() { return []; } },
      async fetch(url, options) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
        fullBodies.push(JSON.parse(options.body));
        return Response.json({ errorId: 'old-server-accepted' }, { status: 201 });
      },
    },
  });
  fullReporter.setIdentity('alice');
  const capturedAt = new Date(Date.now() - 60_000).toISOString();
  fullReporter.capture({
    clientEventId: 'full-ui-event', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'thin_client', capturedAt,
    route: 'https://studio.example.test/projects/11111111-1111-4111-8111-111111111111?signature=secret',
    operation: 'switch_step', exceptionType: 'type_error', summaryCode: 'nullish_property_access',
    messageFingerprint: '0011223344556677', fingerprintVersion: 'client-ui-v1',
    sourceFile: 'static/chunks/app/project.js', sourceLine: 17, sourceColumn: 9,
    message: 'full synthetic secret Authorization: Bearer secret C:\\private\\storyboard.png',
    stack: 'synthetic full stack https://studio.example.test/private?signature=secret',
    cookies: 'must-not-persist', requestBody: 'must-not-persist',
  });
  await fullReporter.flush();
  assert.equal(fullBodies.length, 1);
  assert.deepEqual(fullBodies[0], {
    clientEventId: 'full-ui-event', capturedAt, stage: 'client_ui', phase: 'error',
    code: 'ui_runtime_error', clientEntry: 'thin_client', route: '/projects/<id>',
    operation: 'switch_step', exceptionType: 'type_error', summaryCode: 'nullish_property_access',
    messageFingerprint: '0011223344556677', fingerprintVersion: 'client-ui-v1',
    sourceFile: 'static/chunks/app/project.js', sourceLine: 17, sourceColumn: 9,
  }, '实际 POST 必须携带完整白名单契约字段');
  const forgedSource = sanitizeClientDiagnostic({
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    sourceFile: 'components/team/TeamErrorsPanel.tsx', sourceLine: 88, sourceColumn: 5,
  });
  assert.equal(Object.hasOwn(forgedSource, 'sourceFile'), false,
    '桌面队列只接受 canonical 构建产物代码位置');
  const canonicalSource = sanitizeClientDiagnostic({
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    sourceFile: 'static/chunks/app/settings/page-safe.js', sourceLine: 8, sourceColumn: 3,
  });
  assert.equal(canonicalSource.sourceFile, 'static/chunks/app/settings/page-safe.js');
  assert.equal(JSON.stringify(fullBodies[0]).includes('secret'), false);
  const transportFiles = fs.readdirSync(transportRoot, { recursive: true })
    .filter((entry) => String(entry).endsWith('.json'))
    .map((entry) => fs.readFileSync(path.join(transportRoot, String(entry)), 'utf8'))
    .join('\n');
  assert.equal(transportFiles.includes('synthetic full stack'), false, '离线文件不得保留堆栈');
  assert.equal(transportFiles.includes('storyboard.png'), false, '离线文件不得保留本机路径');
  assert.equal(transportFiles.includes('must-not-persist'), false, '离线文件不得保留任意扩展字段');
  await fullReporter.flush();
  assert.equal(fullBodies.length, 1, '旧服务端成功确认后不得重发');
  fullReporter.capture({
    clientEventId: 'full-without-capture', stage: 'download', phase: 'transport', code: 'offline',
  });
  await fullReporter.flush();
  assert.equal(fullBodies.length, 2);
  assert.equal(Object.hasOwn(fullBodies[1], 'capturedAt'), false);
  assert.equal(Object.hasOwn(fullBodies[1], 'queuedAt'), false,
    '内部 queuedAt 绝不得进入桌面 POST 正文');

  const raceRoot = path.join(root, 'account-race');
  let activeUser = 'alice';
  let releaseFirstReport;
  const raceCalls = [];
  const raceReporter = new ClientDiagnosticReporter({
    origin: 'https://studio.example.test', stateRoot: raceRoot,
    clientDeviceId: '77777777-7777-4777-8777-777777777777', clientVersion: '0.7.1',
    session: {
      cookies: { async get() { return [{ name: 'session', value: activeUser }]; } },
      async fetch(url, options) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: `csrf-${activeUser}` });
        raceCalls.push({ cookie: options.headers.cookie, body: JSON.parse(options.body) });
        if (raceCalls.length === 1) {
          await new Promise((resolve) => { releaseFirstReport = resolve; });
        }
        return Response.json({ errorId: 'race-event' }, { status: 201 });
      },
    },
  });
  raceReporter.setIdentity('alice');
  raceReporter.capture({
    clientEventId: 'alice-in-flight', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'thin_client', capturedAt, route: '/team/errors',
    exceptionType: 'error', summaryCode: 'render_failed',
    messageFingerprint: '1234567890abcdef', fingerprintVersion: 'client-ui-v1',
  });
  raceReporter.capture({
    clientEventId: 'alice-after-switch', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'thin_client', capturedAt, route: '/team/tasks',
    exceptionType: 'error', summaryCode: 'render_failed',
    messageFingerprint: 'fedcba0987654321', fingerprintVersion: 'client-ui-v1',
  });
  const inFlight = raceReporter.flush();
  for (let attempt = 0; attempt < 100 && raceCalls.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(raceCalls.length, 1, '账号切换测试必须先建立一条在途上报');
  activeUser = 'bob';
  raceReporter.setIdentity('bob');
  raceReporter.capture({
    clientEventId: 'bob-new-account', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'thin_client', capturedAt, route: '/team/downloads',
    exceptionType: 'error', summaryCode: 'render_failed',
    messageFingerprint: 'abcdef1234567890', fingerprintVersion: 'client-ui-v1',
  });
  releaseFirstReport();
  await inFlight;
  await raceReporter.flush();
  assert.deepEqual(raceCalls.map((call) => call.body.clientEventId), ['alice-in-flight', 'bob-new-account'],
    '旧账号后续事件不得在新账号会话下发送');
  assert.equal(raceCalls[0].cookie, 'session=alice');
  assert.equal(raceCalls[1].cookie, 'session=bob');
  assert.notEqual(raceCalls[1].body.route, '/team/tasks');
  console.log('PASS client reporter offline retry, account isolation and safe transport');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
