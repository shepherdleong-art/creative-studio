import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ExecutionJournal } from '../lib/media-core/execution/context.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-diagnostics-'));
const previousEnv = { ...process.env };
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { createExecutionFacade } = await import('../lib/media-core/execution/operations.ts');
const { registerExecutionInstance } = await import('../lib/media-core/execution/schema.ts');
const { updateActorPolicy, upsertExecutionPool } = await import('../lib/media-core/execution/pools.ts');
const { registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
const { registerTaskPrincipal } = await import('../lib/team-service/task-principals.ts');
const {
  getTeamErrorDiagnostic,
  getTeamErrorTask,
  listTeamErrors,
  parseTeamErrorStatsSnapshot,
  recordTeamError,
  resolveTeamError,
  recordTeamExecutionError,
  reportClientError,
} = await import('../lib/team-service/diagnostics.ts');

fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const db = new Database(path.join(root, 'data', 'workbench.db'));
db.pragma('foreign_keys = ON');
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
const now = new Date('2026-11-02T03:00:00.000Z');
for (const [id, employeeId, displayName, role] of [
  ['admin', '0000', '管理员', 'admin'], ['alice', '0001', '张三', 'employee'], ['bob', '0002', '李四', 'employee'],
] as const) {
  db.prepare(`INSERT INTO team_users (id, employeeId, displayName, role, status, passwordHash, mustChangePassword, sessionVersion, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, 'active', 'not-used', 0, 1, ?, ?)`).run(id, employeeId, displayName, role, now.toISOString(), now.toISOString());
  registerRootScope(db, { resourceType: 'test_resource', resourceId: `${id}-project`, ownerUserId: id });
}
const identity = { instanceId: 'instance-diagnostics', fence: 1 };
registerExecutionInstance(db, { ...identity, deploymentId: 'deployment-diagnostics' });
const journalRecords: Array<Record<string, unknown>> = [];
const journal = {
  verify: () => ({ valid: true, records: journalRecords }), scan: () => journalRecords,
  appendIntent: (input: Record<string, unknown>) => {
    const record = { ...input, schemaVersion: 1, deploymentId: 'deployment-diagnostics', eventType: 'submit_intent', seq: journalRecords.length + 1, prevHash: null, hash: `i-${journalRecords.length}`, at: now.toISOString() };
    journalRecords.push(record); return record;
  },
  appendReceipt: (input: Record<string, unknown>) => {
    const record = { ...input, schemaVersion: 1, deploymentId: 'deployment-diagnostics', eventType: 'receipt', seq: journalRecords.length + 1, prevHash: null, hash: `r-${journalRecords.length}`, at: now.toISOString() };
    journalRecords.push(record); return record;
  },
} as unknown as ExecutionJournal;
upsertExecutionPool(db, { poolKey: 'shared', kind: 'remote', capacity: 2, enabled: true, mappingSnapshot: { providerId: 'p' }, expectedVersion: 0 });
updateActorPolicy(db, { actorId: 'alice', monthlyLimitMinor: null, personalConcurrency: 1, paused: false, expectedVersion: 0 });
const runtime = createExecutionFacade({
  db, deploymentId: 'deployment-diagnostics', serverReleaseId: 'server-release-13', journal, now: () => now,
  actorAllowed: () => true, scopeAllowed: () => true, maintenance: () => false,
  recordError: (error) => { recordTeamExecutionError(db, { ...error, serverReleaseId: 'server-release-13' }); },
});
await runtime.lifecycle.start({ ...identity, deploymentId: 'deployment-diagnostics', signal: new AbortController().signal });

try {
  registerTaskPrincipal(db, {
    module: 'images', taskId: 'task-alice', actorUserId: 'alice',
    scope: { resourceType: 'test_resource', resourceId: 'alice-project' }, creationSnapshot: {},
  });
  const enqueued = runtime.facade.enqueue({
    operationKey: 'images/task-alice/submit/r1', actor: { userId: 'alice' },
    scope: { resourceType: 'test_resource', resourceId: 'alice-project' }, module: 'images', taskId: 'task-alice', step: 'submit', inputRevision: 'r1',
    businessAttempt: { id: 'business-alice', number: 1 }, inputSnapshot: { prompt: '原始提示词绝不能进诊断' }, inputHash: 'hash-a', continuationKey: 'images.submit',
    providerSnapshot: { providerId: 'p', requestModel: 'image2-medium' }, configVersion: 'config-v9', clientVersion: '0.7.1', requiredPools: ['shared'],
    quote: { kind: 'priced', reserve: { currency: 'CNY', minor: 100 }, pricingSnapshot: { pricingVersion: 'price-v1' } },
  });
  const admitted = runtime.facade.admit({ ...identity, operationId: enqueued.operation.id });
  assert.equal(admitted.kind, 'admitted');
  if (admitted.kind !== 'admitted') throw new Error('grant expected');
  const intent = await runtime.facade.markSubmitting({ grant: admitted.grant, requestSnapshot: { prompt: '请求正文也不能进诊断' } });
  await runtime.facade.transmit(intent, async () => ({ terminalState: 'failed', actualCost: null, errorCode: 'upstream_rejected' }));
  await runtime.facade.settle({ attemptId: intent.attemptId, outcome: 'failed', actualCost: null, remoteTerminal: true, errorCode: 'upstream_rejected' });

  const aliceView = { userId: 'alice', role: 'employee' as const };
  const bobView = { userId: 'bob', role: 'employee' as const };
  const adminView = { userId: 'admin', role: 'admin' as const };
  const ownErrors = listTeamErrors(db, aliceView);
  assert.equal(ownErrors.items.length, 1, '服务端执行错误必须在打开 UI 前已记录');
  const executionError = ownErrors.items[0];
  assert.equal(executionError.taskId, 'task-alice');
  assert.equal(executionError.operationId, enqueued.operation.id);
  assert.equal(executionError.attemptId, intent.attemptId);
  assert.equal(executionError.stage, 'remote_submit');
  assert.equal(executionError.code, 'upstream_rejected');
  assert.equal(executionError.scope?.resourceId, 'alice-project');
  assert.equal(executionError.configVersion, 'config-v9');
  assert.equal(executionError.clientVersion, '0.7.1');
  assert.equal(executionError.serverReleaseId, 'server-release-13');
  assert.equal(listTeamErrors(db, bobView).items.length, 0);
  assert.equal(listTeamErrors(db, adminView, { errorId: executionError.errorId }).items[0].actorUserId, 'alice');

  const uploaded = reportClientError(db, aliceView, {
    clientEventId: 'client-upload-1', taskId: 'task-alice', stage: 'upload', code: 'disk_full', statusCode: 507,
    transferId: '11111111-1111-4111-8111-111111111111', phase: 'parts',
    actorUserId: 'bob', operationId: 'forged-operation', attemptId: 'forged-attempt',
    message: '上传失败 https://cos.example.test/file?q-signature=SECRET Authorization: Bearer SECRET C:\\private\\source.png 原始素材文字',
  }, { clientVersion: '0.7.1', serverReleaseId: 'server-release-13' });
  assert.equal(uploaded.actorUserId, 'alice', '客户端不能冒充其他成员');
  assert.equal(uploaded.operationId, enqueued.operation.id, '任务关联由服务端重新解析');
  assert.equal(uploaded.attemptId, intent.attemptId);
  assert.equal(uploaded.stage, 'upload');
  assert.notEqual(uploaded.stage, 'remote_submit');
  assert.equal(uploaded.clientVersion, '0.7.1');
  assert.equal(uploaded.transferId, '11111111-1111-4111-8111-111111111111');
  assert.equal(uploaded.phase, 'parts');
  assert.equal(uploaded.safeMessage.includes('SECRET'), false);
  assert.equal(uploaded.safeMessage.includes('原始素材文字'), false);
  assert.throws(() => reportClientError(db, aliceView, {
    clientEventId: 'client-forged-task', taskId: 'task-bob', stage: 'download', code: 'offline',
  }, { clientVersion: '0.7.1', serverReleaseId: 'server-release-13' }), (error: unknown) => (error as { status?: number }).status === 403);
  for (const [clientEventId, taskId] of [
    ['client-whitespace-task', '   '],
    ['client-invalid-task', 'not a task id'],
  ] as const) {
    const unassociated = reportClientError(db, aliceView, {
      clientEventId, taskId, stage: 'download', code: 'offline',
    }, { clientVersion: '0.7.1', serverReleaseId: 'server-release-13' });
    assert.equal(unassociated.taskId, null, `伪造/空白任务编号 ${JSON.stringify(taskId)} 不得持久化`);
    assert.equal(unassociated.taskAssociation, 'unknown');
    assert.equal(unassociated.impactLabel, '生产影响未知');
    assert.equal(unassociated.taskHref, null);
  }
  assert.throws(() => reportClientError(db, aliceView, {
    clientEventId: 'client-forged-resource', resourceType: 'test_resource', resourceId: 'bob-project', stage: 'upload', code: 'offline',
  }, { clientVersion: '0.7.1' }), (error: unknown) => (error as { status?: number }).status === 403);
  const associatedUpload = reportClientError(db, aliceView, {
    clientEventId: 'client-resource-alice', resourceType: 'test_resource', resourceId: 'alice-project', stage: 'upload', code: 'offline',
  }, { clientVersion: '0.7.1' });
  assert.equal(associatedUpload.taskId, 'task-alice', '上传资源必须由服务器解析为真实任务');
  const repeated = reportClientError(db, aliceView, {
    clientEventId: 'client-upload-1', taskId: 'task-alice', stage: 'upload', code: 'disk_full',
  }, { clientVersion: '0.7.1', serverReleaseId: 'server-release-13' });
  assert.equal(repeated.errorId, uploaded.errorId, 'clientEventId 必须幂等');
  const uiEvent = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-1', resourceType: 'test_resource', resourceId: 'alice-project', stage: 'client_ui', phase: 'unhandledrejection', code: 'unhandled_rejection',
  }, { clientVersion: '0.7.1' });
  assert.equal(uiEvent.stage, 'client_ui');
  assert.equal(uiEvent.taskAssociation, 'unknown', '只有项目编号时不能将界面错误关联到最近任务');
  assert.equal(uiEvent.taskHref, null);
  assert.equal(uiEvent.operationId, null);
  assert.equal(uiEvent.phase, 'unhandledrejection');
  const associatedUiEvent = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-associated', taskId: 'task-alice',
    stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    route: '/projects/8d0af2d2-dc42-4a32-9266-6f071ed40871',
    exceptionType: 'reference_error', messageFingerprint: '8899aabbccddeeff',
    fingerprintVersion: 'client-ui-v1',
  }, { clientVersion: '0.7.1' });
  assert.equal(associatedUiEvent.taskId, 'task-alice');
  assert.equal(associatedUiEvent.taskAssociation, 'verified');
  assert.equal(associatedUiEvent.impactLabel, '已关联生产任务');
  assert.ok(associatedUiEvent.taskHref);
  assert.match(associatedUiEvent.actionHint, /查看关联任务/);
  assert.doesNotMatch(associatedUiEvent.actionHint, /重试当前任务/);
  const capturedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const detailedUiEvent = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-detailed', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'browser', capturedAt,
    route: 'https://studio.example.test/projects/8d0af2d2-dc42-4a32-9266-6f071ed40871?tab=scripts&token=SECRET#detail',
    operation: 'open_preview',
    exceptionType: 'type_error', summaryCode: 'nullish_property_access',
    messageFingerprint: '0123456789abcdef', fingerprintVersion: 'client-ui-v1',
    sourceFile: 'static/chunks/app/projects/page-abc123.js', sourceLine: 41, sourceColumn: 17,
    message: '读取空值属性失败 C:\\private\\source.png Authorization: Bearer SECRET',
  }, { clientVersion: '0.7.1' });
  assert.equal(detailedUiEvent.clientEntry, 'browser');
  assert.equal(detailedUiEvent.capturedAt, capturedAt);
  assert.equal(detailedUiEvent.route, '/projects/<id>');
  assert.equal(detailedUiEvent.pageLabel, '项目工作台');
  assert.equal(detailedUiEvent.operation, 'open_preview');
  assert.equal(detailedUiEvent.operationLabel, '打开预览');
  assert.equal(detailedUiEvent.exceptionType, 'type_error');
  assert.equal(detailedUiEvent.exceptionTypeLabel, '类型错误');
  assert.equal(detailedUiEvent.summaryCode, 'nullish_property_access');
  assert.equal(detailedUiEvent.summary, '类型错误，读取了空值的属性');
  assert.equal(detailedUiEvent.messageFingerprint, '0123456789abcdef');
  assert.equal(detailedUiEvent.fingerprintVersion, 'client-ui-v1');
  assert.deepEqual(detailedUiEvent.sourceLocation, {
    file: 'static/chunks/app/projects/page-abc123.js', line: 41, column: 17,
  });
  assert.equal(detailedUiEvent.taskAssociation, 'unknown');
  assert.equal(detailedUiEvent.impactLabel, '生产影响未知');
  assert.equal(detailedUiEvent.classification, 'classified');
  assert.match(detailedUiEvent.actionHint, /生产影响未知/);
  assert.doesNotMatch(detailedUiEvent.actionHint, /重试当前任务/);
  assert.equal(detailedUiEvent.taskHref, null);
  const detailedUiSerialized = JSON.stringify(detailedUiEvent);
  for (const forbidden of ['SECRET', 'C:\\private', 'Authorization']) {
    assert.equal(detailedUiSerialized.includes(forbidden), false, `客户端界面安全视图不得泄露 ${forbidden}`);
  }
  const detailedDownload = getTeamErrorDiagnostic(db, adminView, detailedUiEvent.errorId);
  assert.equal(detailedDownload.route, detailedUiEvent.route);
  assert.equal(detailedDownload.pageLabel, detailedUiEvent.pageLabel);
  assert.equal(detailedDownload.exceptionTypeLabel, detailedUiEvent.exceptionTypeLabel);
  assert.deepEqual(detailedDownload.sourceLocation, detailedUiEvent.sourceLocation);
  assert.equal(detailedDownload.similarStats?.status, 'classified');
  assert.equal(getTeamErrorDiagnostic(db, aliceView, detailedUiEvent.errorId).similarStats, null);
  assert.doesNotMatch(JSON.stringify(detailedDownload), /SECRET|C:\\\\private|Authorization/);

  const invalidUi = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-invalid-fields', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    clientEntry: 'desktop',
    capturedAt: '2026-12-15 12:00:00 +08:00',
    route: 'https://studio.example.test/private/C:/secret?token=SECRET',
    operation: 'click_anything',
    exceptionType: 'CustomSecretError',
    summaryCode: 'raw diagnostic sentence',
    messageFingerprint: 'NOT-A-FINGERPRINT',
    fingerprintVersion: 'client-ui-v99',
    sourceFile: 'C:\\private\\source.ts?signature=SECRET',
    sourceLine: 0,
    sourceColumn: -1,
    message: 'CustomSecretError with Authorization: Bearer SECRET at C:\\private\\source.ts',
  }, { clientVersion: '0.7.1' });
  assert.equal(invalidUi.clientEntry, null);
  assert.equal(invalidUi.capturedAt, null);
  assert.equal(invalidUi.route, null);
  assert.equal(invalidUi.operation, null);
  assert.equal(invalidUi.exceptionType, null);
  assert.equal(invalidUi.summaryCode, null);
  assert.equal(invalidUi.messageFingerprint, null);
  assert.equal(invalidUi.fingerprintVersion, null);
  assert.equal(invalidUi.sourceLocation, null);
  assert.equal(invalidUi.classification, 'insufficient_info');
  const invalidStored = db.prepare(`SELECT clientEntry, capturedAt, clientRoute, clientOperation, exceptionType,
    summaryCode, messageFingerprint, fingerprintVersion, sourceFile, sourceLine, sourceColumn
    FROM team_error_records WHERE id = ?`).get(invalidUi.errorId);
  assert.ok(Object.values(invalidStored as Record<string, unknown>).every((value) => value === null));
  assert.doesNotMatch(JSON.stringify(getTeamErrorDiagnostic(db, aliceView, invalidUi.errorId)), /SECRET|C:\\\\private/);
  for (const [index, sourceFile] of [
    'components/team/TeamErrorsPanel.tsx',
    'static/project.js',
    'static/chunks/app/project.tsx',
    'static/chunks/app/project.js?token=SECRET',
    'static//chunks/app/project.js',
    'static/chunks/../project.js',
  ].entries()) {
    const sourceProbe = reportClientError(db, aliceView, {
      clientEventId: `client-ui-source-probe-${index}`, stage: 'client_ui', phase: 'error',
      code: 'ui_runtime_error', route: '/settings', exceptionType: 'error',
      summaryCode: 'render_failed', messageFingerprint: '0123456789abcdef',
      fingerprintVersion: 'client-ui-v1', sourceFile, sourceLine: 12, sourceColumn: 4,
    }, { clientVersion: '0.7.1' });
    assert.equal(sourceProbe.sourceLocation, null, `非法代码位置 ${sourceFile} 只能被单项丢弃`);
    assert.equal(sourceProbe.classification, 'classified', '丢弃非法代码位置后基础报告仍必须有效');
  }
  for (const [phase, code] of [
    ['error', 'async_rejection'],
    ['unhandledrejection', 'ui_runtime_error'],
    ['legacy_phase', 'ui_runtime_error'],
  ] as const) {
    assert.throws(() => reportClientError(db, aliceView, {
      clientEventId: `client-ui-invalid-pair-${phase}-${code}`, stage: 'client_ui', phase, code,
    }, {}), (error: unknown) => (error as { status?: number }).status === 400,
    `client_ui 只接受固定的 phase/code 组合：${phase}/${code}`);
  }
  assert.throws(() => recordTeamError(db, {
    actorUserId: 'alice', module: 'client', stage: 'client_ui',
    phase: 'unhandledrejection', code: 'ui_runtime_error',
  }), (error: unknown) => (error as { status?: number }).status === 400,
  '直接写服务层也必须执行相同的 phase/code 约束');
  const legacyPair = recordTeamError(db, {
    actorUserId: 'alice', module: 'client', stage: 'server_api', code: 'legacy_pair_placeholder',
  });
  db.prepare(`UPDATE team_error_records SET stage = 'client_ui', phase = 'legacy_phase',
    code = 'legacy_ui_code' WHERE id = ?`).run(legacyPair.errorId);
  const legacyPairView = listTeamErrors(db, aliceView, { errorId: legacyPair.errorId }).items[0];
  assert.equal(legacyPairView.phase, 'legacy_phase');
  assert.equal(legacyPairView.code, 'legacy_ui_code');
  assert.equal(legacyPairView.classification, 'insufficient_info', '旧 phase/code 组合仍必须可读');
  assert.throws(() => reportClientError(db, aliceView, {
    clientEventId: 'client-ui-forged-task', taskId: 'task-bob', stage: 'client_ui', phase: 'error',
    code: 'ui_runtime_error', route: '/projects/project-bob', exceptionType: 'type_error',
    messageFingerprint: '0011223344556677', fingerprintVersion: 'client-ui-v1',
  }, {}), (error: unknown) => (error as { status?: number }).status === 403);
  const forgedButUnlinked = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-forged-ids', stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
    operationId: 'forged-operation', attemptId: 'forged-attempt', actorUserId: 'bob',
  }, {});
  assert.equal(forgedButUnlinked.actorUserId, 'alice');
  assert.equal(forgedButUnlinked.operationId, null);
  assert.equal(forgedButUnlinked.attemptId, null);
  const sameCause = {
    stage: 'client_ui' as const,
    phase: 'error',
    code: 'ui_runtime_error',
    route: '/canvas/5b58ea37-76a8-4a27-b976-9c20b3191eb5',
    operation: 'open_preview' as const,
    exceptionType: 'range_error' as const,
    summaryCode: 'invalid_index_access' as const,
    messageFingerprint: 'fedcba9876543210',
    fingerprintVersion: 'client-ui-v1' as const,
  };
  const firstSameCause = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-same-1', ...sameCause, clientEntry: 'browser',
  }, { clientVersion: '0.7.1' });
  reportClientError(db, aliceView, {
    clientEventId: 'client-ui-same-2', ...sameCause, clientEntry: 'thin_client',
  }, { clientVersion: '0.8.0' });
  const thirdSameCause = reportClientError(db, bobView, {
    clientEventId: 'client-ui-same-3', ...sameCause, clientEntry: 'browser',
  }, { clientVersion: '0.7.1' });
  const replayedSameCause = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-same-1', ...sameCause, clientEntry: 'browser',
  }, { clientVersion: '0.7.1' });
  assert.equal(replayedSameCause.errorId, firstSameCause.errorId, '同一投递事件重放必须返回原编号');
  const employeeSameCause = listTeamErrors(db, aliceView, { errorId: firstSameCause.errorId }).items[0];
  assert.equal(employeeSameCause.similarStats, null, '员工响应不得包含团队同类统计');
  const adminSameCause = listTeamErrors(db, adminView, { errorId: firstSameCause.errorId }).items[0];
  assert.equal(adminSameCause.similarStats?.status, 'classified');
  assert.equal(adminSameCause.similarStats?.reportCount, 3, '重放不得增加同类计数');
  assert.equal(adminSameCause.similarStats?.accountCount, 2, '同类账号必须去重');
  assert.ok(adminSameCause.similarStats?.latestReceivedAt);
  assert.ok(adminSameCause.similarStats?.windowEnd);
  assert.ok(adminSameCause.similarStats?.windowStart);
  const resolvedSameCause = resolveTeamError(db, adminView, thirdSameCause.errorId);
  assert.ok(resolvedSameCause.resolvedAt);
  const statsAfterResolution = listTeamErrors(db, adminView, { errorId: firstSameCause.errorId }).items[0].similarStats;
  assert.equal(statsAfterResolution?.reportCount, 3, '处理记录不得改变历史同类计数');
  assert.equal(statsAfterResolution?.accountCount, 2);
  const adminDiagnostic = getTeamErrorDiagnostic(db, adminView, firstSameCause.errorId);
  assert.equal(adminDiagnostic.similarStats?.reportCount, 3);
  assert.equal(adminDiagnostic.similarStats?.accountCount, 2);
  assert.equal(getTeamErrorDiagnostic(db, aliceView, firstSameCause.errorId).similarStats, null);
  assert.throws(() => listTeamErrors(db, bobView, { actorUserId: 'alice' }), (error: unknown) =>
    (error as { status?: number }).status === 403, '员工不得扩大同类统计的可见范围');

  const differentPage = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-different-page', ...sameCause, route: '/team/tasks',
  }, {});
  assert.equal(listTeamErrors(db, adminView, { errorId: differentPage.errorId }).items[0].similarStats?.reportCount, 1);
  const differentCategory = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-different-category', ...sameCause, exceptionType: 'type_error',
  }, {});
  assert.equal(listTeamErrors(db, adminView, { errorId: differentCategory.errorId }).items[0].similarStats?.reportCount, 1);
  const differentFingerprint = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-different-fingerprint', ...sameCause, messageFingerprint: '0011223344556677',
  }, {});
  assert.equal(listTeamErrors(db, adminView, { errorId: differentFingerprint.errorId }).items[0].similarStats?.reportCount, 1);
  const differentPhase = reportClientError(db, aliceView, {
    clientEventId: 'client-ui-different-phase', ...sameCause,
    phase: 'unhandledrejection', code: 'unhandled_rejection',
  }, {});
  assert.equal(listTeamErrors(db, adminView, { errorId: differentPhase.errorId }).items[0].similarStats?.reportCount, 1);
  assert.equal(uiEvent.classification, 'insufficient_info');
  const insufficient = listTeamErrors(db, adminView, { errorId: uiEvent.errorId }).items[0];
  assert.equal(insufficient.classification, 'insufficient_info');
  assert.equal(insufficient.similarStats?.status, 'insufficient_info');
  assert.equal(insufficient.similarStats?.reportCount, null);
  assert.equal(insufficient.similarStats?.accountCount, null);
  assert.match(insufficient.actionHint, /生产影响未知/);
  assert.doesNotMatch(insufficient.actionHint, /重试当前任务/);

  const updateError = recordTeamError(db, {
    actorUserId: 'alice', module: 'client', stage: 'client_update', code: 'bad_signature',
    safeMessage: '签名验证失败', clientVersion: '0.7.0', serverReleaseId: 'server-release-13',
  });
  assert.equal(updateError.stage, 'client_update');
  assert.equal(updateError.actionHint, '按当前任务提供的重试入口操作；若仍失败，请凭错误编号联系管理员。',
    '非客户端界面阶段保留原有处理建议');

  const diagnostic = getTeamErrorDiagnostic(db, aliceView, uploaded.errorId);
  const serialized = JSON.stringify(diagnostic);
  for (const forbidden of ['SECRET', '原始素材文字', '原始提示词', '请求正文', 'C:\\private', 'q-signature', 'Authorization']) {
    assert.equal(serialized.includes(forbidden), false, `诊断包不得包含 ${forbidden}`);
  }
  assert.deepEqual(Object.keys(diagnostic).sort(), [
    'action', 'actionHint', 'actorUserId', 'attemptId', 'capturedAt', 'classification', 'clientEntry',
    'clientEntryLabel', 'clientVersion', 'code', 'configVersion', 'createdAt', 'errorId',
    'eventKey', 'exceptionType', 'exceptionTypeLabel', 'fingerprintVersion', 'impactLabel',
    'message', 'messageFingerprint', 'model', 'module', 'operation', 'operationId', 'operationLabel',
    'origin', 'outcome', 'pageLabel', 'phase', 'receivedAt', 'resolvedAt', 'resolvedByUserId',
    'route', 'safeMessage', 'schemaVersion', 'scope', 'serverReleaseId', 'similarStats',
    'sourceLocation', 'stage', 'statusCode', 'summary', 'summaryCode', 'taskAssociation',
    'taskHref', 'taskId', 'transferId',
  ].sort());
  assert.equal(diagnostic.schemaVersion, 1);
  assert.equal(diagnostic.message, diagnostic.safeMessage, '旧复制字段 message 必须保留并指向安全文案');
  assert.equal(diagnostic.action, diagnostic.actionHint, '旧复制字段 action 必须保留并指向安全处理建议');
  assert.throws(() => getTeamErrorDiagnostic(db, bobView, uploaded.errorId), (error: unknown) => (error as { status?: number }).status === 404);
  assert.equal(getTeamErrorDiagnostic(db, adminView, uploaded.errorId).errorId, uploaded.errorId);
  assert.equal(listTeamErrors(db, adminView).items.length, 25);

  // Exercise real execution receipts and read the corresponding diagnostics.
  async function acceptVideo(taskId: string, revision: number, mediaTaskId?: string, channelKey?: string) {
    const operation = runtime.facade.enqueue({
      operationKey: `video/${taskId}/submit/r${revision}`, actor: { userId: 'alice' },
      scope: { resourceType: 'test_resource', resourceId: 'alice-project' },
      module: 'video', taskId, step: 'submit', inputRevision: `r${revision}`,
      businessAttempt: { id: `${taskId}-${revision}`, number: revision + 1 },
      inputSnapshot: {}, inputHash: `${taskId}-${revision}`,
      continuationKey: 'video.submit', providerSnapshot: { requestModel: 'kling-2.5' },
      requiredPools: ['shared'], quote: { kind: 'unpriced' }, mediaTaskId, channelKey,
    });
    const admitted = runtime.facade.admit({ ...identity, operationId: operation.operation.id });
    assert.equal(admitted.kind, 'admitted');
    if (admitted.kind !== 'admitted') throw new Error('grant expected');
    const attempt = await runtime.facade.markSubmitting({ grant: admitted.grant, requestSnapshot: {} });
    await runtime.facade.transmit(attempt, async () => ({ remoteId: `fixture-${taskId}-${revision}` }));
    return { attemptId: attempt.attemptId, operationId: operation.operation.id };
  }

  function videoDiagnostic(attemptId: string, code: string) {
    const item = listTeamErrors(db, aliceView).items.find(item => item.attemptId === attemptId && item.code === code);
    assert.ok(item);
    const detail = getTeamErrorDiagnostic(db, aliceView, item.errorId);
    assert.equal(detail.message, item.safeMessage);
    assert.equal(detail.action, item.actionHint);
    assert.equal(detail.outcome, item.outcome);
    return detail;
  }

  const videoAttempt = await acceptVideo('terminal-video', 0);
  await runtime.facade.captureError({
    attemptId: videoAttempt.attemptId, stage: 'remote_poll', errorCode: 'provider_poll_failed', outcome: 'failed',
  });
  assert.equal(videoDiagnostic(videoAttempt.attemptId, 'provider_poll_failed').videoPollStatus, 'checking');
  await runtime.facade.settle({
    attemptId: videoAttempt.attemptId, outcome: 'failed', actualCost: null,
    remoteTerminal: true, errorStage: 'remote_poll', errorCode: 'provider_failed',
  });
  const terminalVideo = videoDiagnostic(videoAttempt.attemptId, 'provider_failed');
  assert.equal(terminalVideo.safeMessage, '上游已判定视频生成失败。');
  assert.equal(terminalVideo.videoPollStatus, 'failed');
  assert.match(terminalVideo.actionHint, /单条重做/);
  assert.equal(videoDiagnostic(videoAttempt.attemptId, 'provider_poll_failed').videoPollStatus, 'failed',
    '同一次尝试已有终态时，早期查询故障应显示生成失败');

  const rejectedReference = await acceptVideo('terminal-reference-rejected', 0);
  await runtime.facade.settle({
    attemptId: rejectedReference.attemptId, outcome: 'failed', actualCost: null,
    remoteTerminal: true, errorStage: 'remote_poll', errorCode: 'provider_reference_image_content_rejected',
  });
  const rejectedDiagnostic = videoDiagnostic(rejectedReference.attemptId, 'provider_reference_image_content_rejected');
  assert.equal(rejectedDiagnostic.videoPollStatus, 'failed');
  assert.match(rejectedDiagnostic.actionHint, /参考图/);

  const pollAttempt = await acceptVideo('interrupted-video', 0);
  await runtime.facade.captureError({
    attemptId: pollAttempt.attemptId, stage: 'remote_poll', errorCode: 'provider_poll_failed', outcome: 'failed',
  });
  const interrupted = videoDiagnostic(pollAttempt.attemptId, 'provider_poll_failed');
  const oldFailureCode = recordTeamError(db, {
    actorUserId: 'alice', module: 'video', attemptId: pollAttempt.attemptId, stage: 'remote_poll', code: 'provider_failed',
  });
  assert.equal(oldFailureCode.videoPollStatus, 'checking', '已受理但无终态时，关联的旧错误码仍不足以确认失败');
  assert.equal(interrupted.videoPollStatus, 'checking');
  assert.match(interrupted.actionHint, /继续核查/);
  await runtime.facade.settle({ attemptId: pollAttempt.attemptId, outcome: 'succeeded', actualCost: null, remoteTerminal: true });
  assert.equal(videoDiagnostic(pollAttempt.attemptId, 'provider_poll_failed').outcome, 'recovered');
  assert.equal(videoDiagnostic(pollAttempt.attemptId, 'provider_failed').outcome, 'recovered');
  assert.equal(listTeamErrors(db, aliceView, { actionableOnly: true, errorId: interrupted.errorId }).items.length, 0);

  // An old or inconsistent record sharing a successful attempt cannot inherit its recovery.
  const changePollAssociation = db.prepare('UPDATE team_error_records SET actorUserId = ?, taskId = ?, operationId = ? WHERE id = ?');
  for (const [actorId, taskId, operationId] of [
    ['bob', 'interrupted-video', pollAttempt.operationId],
    ['alice', 'different-video', pollAttempt.operationId],
    ['alice', 'interrupted-video', videoAttempt.operationId],
  ]) {
    changePollAssociation.run(actorId, taskId, operationId, interrupted.errorId);
    const inconsistent = getTeamErrorDiagnostic(db, adminView, interrupted.errorId);
    assert.equal(inconsistent.videoPollStatus, 'checking');
    assert.equal(inconsistent.outcome, 'final');
  }
  changePollAssociation.run('alice', 'interrupted-video', pollAttempt.operationId, interrupted.errorId);

  const otherVideoFailure = recordTeamError(db, {
    actorUserId: 'alice', module: 'video', attemptId: videoAttempt.attemptId,
    stage: 'remote_poll', code: 'provider_reference_image_content_rejected',
  });
  assert.equal(otherVideoFailure.videoPollStatus, undefined, '已分类的专用视频诊断保留原有状态标签');

  const unlinked = recordTeamError(db, {
    actorUserId: 'alice', module: 'video', taskId: 'terminal-video', stage: 'remote_poll', code: 'provider_failed',
  });
  assert.equal(unlinked.videoPollStatus, 'checking', '历史错误码本身不足以确认生成失败');
  assert.match(unlinked.actionHint, /继续核查/);
  assert.deepEqual(getTeamErrorTask(db, aliceView, unlinked.errorId), []);

  // Persist two unified generation rounds for the same business job.
  function videoRound(id: string) {
    db.prepare(`INSERT INTO execution_media_tasks (id, taskKey, actorId, scopeType, scopeId, module, taskId,
      unifiedModel, ruleVersion, inputHash, inputSnapshotJson, outputContractJson, sourceType, sourceMetaJson,
      status, createdAt, updatedAt)
      VALUES (?, ?, 'alice', 'test_resource', 'alice-project', 'video', 'unified-video',
      'kling-3.0', 'fixture-v1', 'hash', '{}', '{}', 'fixture', '{}', 'running', ?, ?)`)
      .run(id, `video:unified-video:${id}`, now.toISOString(), now.toISOString());
  }
  const roundStatus = db.prepare('UPDATE execution_media_tasks SET status = ? WHERE id = ?');
  videoRound('old-round');
  const oldChannel = await acceptVideo('unified-video', 0, 'old-round', 'primary');
  await runtime.facade.settle({
    attemptId: oldChannel.attemptId, outcome: 'failed', actualCost: null,
    remoteTerminal: true, errorStage: 'remote_poll', errorCode: 'provider_failed',
  });
  const backupChannel = await acceptVideo('unified-video', 1, 'old-round', 'backup');
  for (const status of ['running', 'waiting', 'needs_check']) {
    roundStatus.run(status, 'old-round');
    const checking = videoDiagnostic(oldChannel.attemptId, 'provider_failed');
    assert.equal(checking.videoPollStatus, 'checking');
    assert.match(checking.actionHint, /继续核查/);
  }
  await runtime.facade.settle({ attemptId: backupChannel.attemptId, outcome: 'failed', actualCost: null, remoteTerminal: true });
  roundStatus.run('failed', 'old-round');
  const oldFailure = videoDiagnostic(oldChannel.attemptId, 'provider_failed');
  assert.equal(oldFailure.videoPollStatus, 'failed');

  videoRound('new-round');
  const manualRun = await acceptVideo('unified-video', 2, 'new-round', 'primary');
  await runtime.facade.settle({ attemptId: manualRun.attemptId, outcome: 'succeeded', actualCost: null, remoteTerminal: true });
  roundStatus.run('succeeded', 'new-round');
  assert.equal(videoDiagnostic(oldChannel.attemptId, 'provider_failed').videoPollStatus, 'failed',
    '同一业务任务的下一次人工生成成功不能覆盖旧轮次');
  assert.deepEqual(getTeamErrorTask(db, aliceView, oldFailure.errorId).map(item => item.attemptId), [oldChannel.attemptId]);
  assert.throws(() => getTeamErrorTask(db, bobView, oldFailure.errorId), (error: unknown) =>
    (error as { status?: number }).status === 404);

  const maliciousMetadata = {
    clientVersion: 'Bearer SECRET',
    serverReleaseId: 'https://cos.example.test/file?q-signature=SECRET',
    configVersion: 'C:\\private\\source.png',
  };
  const malicious = recordTeamError(db, {
    actorUserId: 'alice', module: 'client', stage: 'server_config', code: 'invalid_metadata', ...maliciousMetadata,
  });
  assert.equal(malicious.clientVersion, null);
  assert.equal(malicious.serverReleaseId, null);
  assert.equal(malicious.configVersion, null);
  const maliciousDiagnostic = getTeamErrorDiagnostic(db, aliceView, malicious.errorId);
  const maliciousSerialized = JSON.stringify(maliciousDiagnostic);
  for (const forbidden of ['Bearer', 'SECRET', 'q-signature', 'cos.example.test', 'C:\\private']) {
    assert.equal(maliciousSerialized.includes(forbidden), false, `异常版本元数据不得泄露 ${forbidden}`);
  }

  db.prepare('UPDATE execution_operations SET clientVersion = ?, serverReleaseId = ?, configVersion = ? WHERE id = ?')
    .run(maliciousMetadata.clientVersion, maliciousMetadata.serverReleaseId, maliciousMetadata.configVersion, enqueued.operation.id);
  const associatedMalicious = recordTeamError(db, {
    actorUserId: 'alice', module: 'images', attemptId: intent.attemptId, stage: 'remote_poll', code: 'provider_poll_failed',
  });
  assert.equal(associatedMalicious.outcome, 'final', '原 attempt 已失败时不能把查询诊断当作恢复');
  assert.equal(listTeamErrors(db, aliceView, { actionableOnly: true, errorId: associatedMalicious.errorId }).items.length, 1);
  assert.equal(associatedMalicious.clientVersion, null, '执行关联中的异常客户端版本也必须在出口清洗');
  assert.equal(associatedMalicious.serverReleaseId, null);
  assert.equal(associatedMalicious.configVersion, null);
  assert.equal(JSON.stringify(getTeamErrorDiagnostic(db, adminView, associatedMalicious.errorId)).includes('SECRET'), false);

  const resolvable = recordTeamError(db, {
    actorUserId: 'alice', module: 'projects', stage: 'server_api', code: 'thumbnail_failed', eventKey: 'resolve-thumbnail',
  });
  assert.throws(() => resolveTeamError(db, bobView, resolvable.errorId), (error: unknown) => (error as { status?: number }).status === 404);
  assert.throws(() => resolveTeamError(db, adminView, 'missing'), (error: unknown) => (error as { status?: number }).status === 404);
  const resolved = resolveTeamError(db, aliceView, resolvable.errorId);
  assert.ok(resolved.resolvedAt);
  assert.equal(resolved.resolvedByUserId, 'alice');
  assert.equal(resolveTeamError(db, adminView, resolvable.errorId).resolvedAt, resolved.resolvedAt, '重复处理不改时间');
  assert.equal(resolveTeamError(db, adminView, resolvable.errorId).resolvedByUserId, 'alice');
  assert.equal(listTeamErrors(db, aliceView, { actionableOnly: true }).items.some(item => item.errorId === resolved.errorId), false);
  assert.equal(listTeamErrors(db, aliceView, { errorId: resolved.errorId }).items.length, 1, '错误中心保留记录');
  assert.equal(getTeamErrorDiagnostic(db, aliceView, resolved.errorId).code, 'thumbnail_failed', '诊断包仍可读取');
  const replayed = recordTeamError(db, { actorUserId: 'alice', module: 'projects', stage: 'server_api', code: 'thumbnail_failed', eventKey: 'resolve-thumbnail' });
  assert.equal(replayed.resolvedAt, resolved.resolvedAt, '同一接口事件复发不得把已处理记录重新置为未处理');
  assert.equal(listTeamErrors(db, aliceView, { actionableOnly: true, errorId: resolved.errorId }).items.length, 0,
    '已处理的瞬时接口故障不得重新进入待处理列表');
  const recovered = recordTeamError(db, { actorUserId: 'alice', module: 'images', stage: 'download', code: 'recovered_download', outcome: 'recovered' });
  assert.equal(listTeamErrors(db, aliceView, { actionableOnly: true, errorId: recovered.errorId }).items.length, 0);
  assert.equal(listTeamErrors(db, aliceView, { errorId: recovered.errorId }).items.length, 1);
  assert.equal(resolveTeamError(db, adminView, recovered.errorId).resolvedByUserId, 'admin');

  const statsAnchor = new Date(Date.now() + 60_000);
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const boundaryGroup = {
    module: 'client', stage: 'client_ui' as const, phase: 'error', code: 'ui_runtime_error',
    route: '/settings', exceptionType: 'type_error' as const, summaryCode: 'nullish_property_access' as const,
    messageFingerprint: 'aaaabbbbccccdddd', fingerprintVersion: 'client-ui-v1' as const,
  };
  const leftClosed = recordTeamError(db, {
    actorUserId: 'alice', ...boundaryGroup, clientEventId: 'boundary-left-closed',
  }, { now: new Date(statsAnchor.getTime() - sevenDays) });
  recordTeamError(db, {
    actorUserId: 'bob', ...boundaryGroup, clientEventId: 'boundary-too-old',
  }, { now: new Date(statsAnchor.getTime() - sevenDays - 1) });
  recordTeamError(db, {
    actorUserId: 'bob', ...boundaryGroup, clientEventId: 'boundary-before-end',
  }, { now: new Date(statsAnchor.getTime() - 1) });
  recordTeamError(db, {
    actorUserId: 'alice', ...boundaryGroup, clientEventId: 'boundary-right-open',
  }, { now: statsAnchor });
  const boundaryStats = listTeamErrors(
    db, adminView, { errorId: leftClosed.errorId }, { now: statsAnchor },
  ).items[0].similarStats;
  assert.equal(boundaryStats?.reportCount, 2, '7 日窗口必须左闭右开');
  assert.equal(boundaryStats?.accountCount, 2);
  assert.equal(boundaryStats?.latestReceivedAt, new Date(statsAnchor.getTime() - 1).toISOString());
  assert.equal(boundaryStats?.windowStart, new Date(statsAnchor.getTime() - sevenDays).toISOString());
  assert.equal(boundaryStats?.windowEnd, statsAnchor.toISOString());
  const boundaryDiagnostic = getTeamErrorDiagnostic(
    db, adminView, leftClosed.errorId, { now: statsAnchor },
  );
  assert.equal(boundaryDiagnostic.similarStats?.reportCount, 2);
  assert.equal(boundaryDiagnostic.similarStats?.windowStart, boundaryStats?.windowStart);
  assert.equal(boundaryDiagnostic.similarStats?.windowEnd, boundaryStats?.windowEnd);
  assert.equal(
    parseTeamErrorStatsSnapshot(statsAnchor.toISOString(), statsAnchor).toISOString(),
    statsAnchor.toISOString(),
  );
  for (const invalidSnapshot of [
    '', 'not-a-time', '2026-12-15 12:00:00 +08:00',
    new Date(statsAnchor.getTime() + 1).toISOString(),
  ]) {
    assert.throws(
      () => parseTeamErrorStatsSnapshot(invalidSnapshot, statsAnchor),
      (error: unknown) => (error as { status?: number }).status === 400,
      `非法统计时点必须拒绝：${invalidSnapshot}`,
    );
  }

  const emptyWindowRecord = recordTeamError(db, {
    actorUserId: 'alice',
    module: 'client',
    stage: 'client_ui',
    phase: 'error',
    code: 'ui_runtime_error',
    route: '/usage',
    exceptionType: 'type_error',
    messageFingerprint: 'ccccddddeeeeffff',
    fingerprintVersion: 'client-ui-v1',
    clientEventId: 'empty-window-old',
  }, { now: new Date(statsAnchor.getTime() - sevenDays - 1) });
  const emptyWindowStats = listTeamErrors(
    db, adminView, { errorId: emptyWindowRecord.errorId }, { now: statsAnchor },
  ).items[0].similarStats;
  assert.equal(emptyWindowStats?.status, 'classified');
  assert.equal(emptyWindowStats?.reportCount, 0);
  assert.equal(emptyWindowStats?.accountCount, 0);
  assert.equal(emptyWindowStats?.latestReceivedAt, null);
  assert.match(emptyWindowStats?.summary ?? '', /0 次.*0 人/);

  const receivedTimeRecord = recordTeamError(db, {
    actorUserId: 'alice',
    module: 'client',
    stage: 'client_ui',
    phase: 'error',
    code: 'ui_runtime_error',
    route: '/team/downloads',
    exceptionType: 'type_error',
    messageFingerprint: 'ddddeeeeffff0000',
    fingerprintVersion: 'client-ui-v1',
    capturedAt: new Date(statsAnchor.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    clientEventId: 'received-time-window',
  }, { now: new Date(statsAnchor.getTime() - 60 * 60 * 1000) });
  const receivedTimeStats = listTeamErrors(
    db, adminView, { errorId: receivedTimeRecord.errorId }, { now: statsAnchor },
  ).items[0].similarStats;
  assert.equal(receivedTimeStats?.reportCount, 1, '统计必须使用服务端接收时间，而不是客户端捕获时间');

  const bulkGroup = {
    ...boundaryGroup,
    route: '/team/tasks',
    messageFingerprint: 'bbbbccccddddeeee',
  };
  const bulkIds: string[] = [];
  for (let index = 0; index < 501; index += 1) {
    const receivedAt = new Date(statsAnchor.getTime() - 3_600_000 + index);
    const item = recordTeamError(db, {
      actorUserId: index % 2 === 0 ? 'alice' : 'bob',
      ...bulkGroup,
      clientEventId: `bulk-ui-${index}`,
    }, { now: receivedAt });
    bulkIds.push(item.errorId);
  }
  const defaultBulkList = listTeamErrors(db, adminView, {}, { now: statsAnchor }).items;
  assert.equal(defaultBulkList.length, 500, '列表仍保持 500 条上限');
  assert.equal(defaultBulkList.some((item) => item.errorId === bulkIds[0]), false);
  const exactBulk = listTeamErrors(
    db, adminView, { errorId: bulkIds[0] }, { now: statsAnchor },
  ).items;
  assert.equal(exactBulk.length, 1, '按完整编号必须能定位 500 条之外的记录');
  assert.equal(exactBulk[0].errorId, bulkIds[0]);
  assert.equal(exactBulk[0].similarStats?.reportCount, 501, '同类统计不得受列表 500 条上限影响');
  assert.equal(exactBulk[0].similarStats?.accountCount, 2);

  console.log('PASS: correlated error ids, client ownership, safe diagnostics, resolution and stage fidelity');
} finally {
  runtime.closeNewWork();
  db.close();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
