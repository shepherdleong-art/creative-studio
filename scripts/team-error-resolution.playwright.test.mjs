// 隔离服务 + 正式 API：验证首页/错误中心的处理按钮、持久化和诊断保留，同时运行尺寸验收。
// Windows 运行前按 docs/reference/界面尺寸验收.md 设置仓库外的 TEMP/TMP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { SCREENS } from './team-server/ui-acceptance-screens.mjs';
import { FIXTURE_HOOKS } from './team-server/ui-acceptance-fixtures.mjs';

process.env.TEAM_ACCEPTANCE_UI_SCREENS = 'home,errors,errors-admin';
process.env.TEAM_ACCEPTANCE_BROWSER_EVIDENCE_DIR ??= 'outputs/team-error-resolution-ui';

const SECOND_EMPLOYEE_ID = 'ui-accept-second';
const SENSITIVE_FIXTURE = 'TICKET03_SECRET_Authorization_C:\\private\\raw-stack';
const LONG_ERROR_ID = `ticket03-long-${'a'.repeat(84)}`;
const LONG_OPERATION_ID = `operation-${'b'.repeat(108)}`;
const LONG_ATTEMPT_ID = `attempt-${'c'.repeat(112)}`;
const LONG_TRANSFER_ID = `transfer-${'d'.repeat(112)}`;
const LONG_SOURCE_FILE = `components/team/${'deeply-nested-diagnostic-'.repeat(3)}panel.tsx`;
const LONG_FINGERPRINT = 'deadbeef'.repeat(4);
const LINKED_TASK_ID = 'ticket03-linked-task';
const records = new WeakMap();
let ticketFixtures = null;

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

FIXTURE_HOOKS.clientUiTicket03 = async (ctx) => {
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
  const capturedAt = new Date(Date.now() - 15 * 60_000).toISOString();
  const projectRoute = `/projects/${ctx.project.id}`;
  const shared = uiDiagnostic('ticket03-shared', {
    clientEntry: 'thin_client',
    capturedAt,
    route: `${projectRoute}?ticket03=${encodeURIComponent(SENSITIVE_FIXTURE)}`,
    operation: 'open_preview',
    exceptionType: 'type_error',
    summaryCode: 'nullish_property_access',
    messageFingerprint: '0123456789abcdef',
    sourceFile: 'components/team/TeamErrorsPanel.tsx',
    sourceLine: 42,
    sourceColumn: 7,
    message: SENSITIVE_FIXTURE,
  });
  const target = await report(ctx.employeeSession, shared);
  await report(ctx.employeeSession, {
    ...shared,
    clientEventId: 'ticket03-shared-second',
    clientEntry: 'browser',
    operation: 'switch_step',
    sourceFile: 'static/chunks/app/projects/page-def456.js',
  });
  const secondTarget = await report(secondSession, {
    ...shared,
    clientEventId: 'ticket03-shared-second-account',
    clientEntry: 'browser',
  });
  const replayed = await report(ctx.employeeSession, {
    ...shared,
    message: `${SENSITIVE_FIXTURE}:replay`,
  });
  assert.equal(replayed.errorId, target.errorId, '同一 clientEventId 重放必须保持原编号');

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
    sourceFile: 'components/team/TeamErrorsPanel.tsx',
    sourceLine: 88,
    sourceColumn: 5,
  }));
  await report(ctx.employeeSession, uiDiagnostic('ticket03-unsafe', {
    clientEntry: 'desktop',
    capturedAt: '2026-12-15 12:00:00 +08:00',
    route: `https://studio.example.test/private/C:/secret?token=${encodeURIComponent(SENSITIVE_FIXTURE)}`,
    operation: 'click_anything',
    exceptionType: 'CustomSecretError',
    summaryCode: 'raw diagnostic sentence',
    messageFingerprint: 'NOT-A-FINGERPRINT',
    fingerprintVersion: 'client-ui-v99',
    sourceFile: SENSITIVE_FIXTURE,
    sourceLine: 0,
    sourceColumn: -1,
    message: SENSITIVE_FIXTURE,
  }));
  await insertLongDiagnostic(ctx, employeeUserId);
  await insertLinkedTaskPrincipal(ctx, employeeUserId);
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

  ticketFixtures = {
    target,
    otherClass,
    legacy,
    resolution,
    linked,
    long: { errorId: LONG_ERROR_ID },
    second: { errorId: secondTarget.errorId },
    longExpected: {
      operationId: LONG_OPERATION_ID,
      attemptId: LONG_ATTEMPT_ID,
      transferId: LONG_TRANSFER_ID,
      sourceFile: LONG_SOURCE_FILE,
      fingerprint: LONG_FINGERPRINT,
    },
  };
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
        code: 'resolution_browser_fixture',
      }),
    });
    if (!response.ok) throw new Error(`fixture report: ${response.status}`);
    return response.json();
  }, eventId);
}

function assertSensitiveAbsent(value, label) {
  for (const forbidden of ['TICKET03_SECRET', 'Authorization', 'C:\\private', 'raw-stack']) {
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

function normalizeDiagnosticWindow(value) {
  if (!value?.similarStats) return value;
  return {
    ...value,
    similarStats: {
      ...value.similarStats,
      windowStart: '[window-start]',
      windowEnd: '[window-end]',
    },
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
      WHERE type = 'table' AND name IN ('execution_operations', 'execution_attempts', 'jobs', 'video_jobs')`)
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
    screen.skipUnless = 'clientUiTicket03';
    screen.actions = [async (page, { fixture }) => {
      const before = await taskAndBillingSnapshot(fixture);
      const { resolution } = ticketFixtures;
      const resolveButton = page.getByRole('button', { name: '全部标记已处理', exact: true });
      if (await resolveButton.count()) {
        const [counts] = await Promise.all([
          page.waitForResponse(response => new URL(response.url()).pathname === '/api/team/workspace-counts'),
          resolveButton.click(),
        ]);
        assert.equal(counts.status(), 200, '全部标记已处理后立即重新读取侧栏角标');
        assert.equal(await counts.finished(), null);
      }
      await page.reload();
      await page.waitForLoadState('networkidle');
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
    }];
  }
}

const errorsScreen = SCREENS.find(({ id }) => id === 'errors');
const adminErrors = {
  ...errorsScreen,
  id: 'errors-admin',
  title: '出错的任务 · 管理员诊断',
  audience: 'admin',
  href: () => `/team/errors?errorId=${encodeURIComponent(ticketFixtures?.target.errorId ?? '')}`,
  skipUnless: 'clientUiTicket03',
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
      assert.match(statsText, /统计窗口/);
      assert.match(statsText, /查询时点/);
      assert.equal(await page.getByText('已处理', { exact: true }).count(), 1,
        '按编号必须能打开已处理记录');
      assert.equal((await page.getByTestId('error-impact').innerText()).trim(), '生产影响未知');
      assert.equal(await page.getByRole('link', { name: '查看关联任务', exact: true }).count(), 0,
        '无服务端确权任务时不得显示任务入口');
      assert.equal(await page.getByRole('button', { name: /重试/ }).count(), 0);
      assert.equal(await page.getByRole('link', { name: /重试/ }).count(), 0);
      assert.match(await page.locator('body').innerText(), /轻客户端/);
      assert.match(await page.locator('body').innerText(), /项目工作台/);
      assert.match(await page.locator('body').innerText(), /打开预览/);
      assert.match(await page.locator('body').innerText(), /类型错误，读取了空值的属性/);
      assertSensitiveAbsent(await page.locator('body').innerText(), '管理员页面');

      await page.getByText('技术详情与版本', { exact: true }).click();
      const technical = page.getByTestId('error-technical-details');
      const technicalText = await technical.innerText();
      for (const expected of [
        '捕获时间', '服务端收到时间', '错误指纹', '指纹规则版本',
        '0123456789abcdef', 'client-ui-v1', 'components/team/TeamErrorsPanel.tsx:42:7',
        '可归类', '旧版未采集', '未知',
      ]) {
        assert.ok(technicalText.includes(expected), `技术详情缺少 ${expected}`);
      }
      assert.notEqual(target.capturedAt, target.receivedAt, '捕获时间与服务端收到时间必须独立');
      assert.ok(technicalText.includes(formatTimestamp(target.capturedAt)), '技术详情必须显示捕获时间');
      assert.ok(technicalText.includes(formatTimestamp(target.receivedAt)), '技术详情必须显示服务端收到时间');
      assertSensitiveAbsent(technicalText, '技术详情');

      const serverDiagnostic = await page.evaluate(async (errorId) => {
        const response = await fetch(`/api/team/errors/${encodeURIComponent(errorId)}/diagnostics`);
        if (!response.ok) throw new Error(`diagnostic ${response.status}`);
        return response.json();
      }, target.errorId);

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
      assert.deepEqual(normalizeDiagnosticWindow(copied), normalizeDiagnosticWindow(downloaded),
        '复制与下载必须使用同一服务端脱敏投影');
      assert.deepEqual(
        normalizeDiagnosticWindow(copied),
        normalizeDiagnosticWindow(serverDiagnostic),
        '复制内容必须直接来自授权诊断接口',
      );
      assert.equal(copied.similarStats.reportCount, 3);
      assert.equal(copied.similarStats.accountCount, 2);
      assert.equal(downloaded.similarStats.reportCount, 3);
      assert.equal(downloaded.similarStats.accountCount, 2);
      assertSevenDayWindow(copied.similarStats);
      assertSevenDayWindow(downloaded.similarStats);
      assertSensitiveAbsent(copiedText, '复制 JSON');
      assertSensitiveAbsent(JSON.stringify(downloaded), '下载包');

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
      assert.deepEqual(
        normalizeDiagnosticWindow(JSON.parse(fallbackText)),
        normalizeDiagnosticWindow(copied),
        '剪贴板失败后的全文必须包含同一脱敏投影',
      );
      const selected = await fallback.evaluate((element) => {
        element.focus();
        element.select();
        return [element.selectionStart, element.selectionEnd, element.value.length];
      });
      assert.deepEqual(selected.slice(0, 2), [0, selected[2]], '回退全文必须可全选');
      await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
      assert.deepEqual(await taskAndBillingSnapshot(fixture), before,
        '查看、复制和下载不得改变任务或计费状态');
    },
    async (page) => {
      await gotoError(page, ticketFixtures.otherClass.errorId);
      assert.match(await page.locator('body').innerText(), /创作画布/);
      assert.match(await page.locator('body').innerText(), /范围错误，访问了不存在的索引/);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /近 7 天同类上报 1 次，涉及 1 人/);
    },
    async (page) => {
      await gotoError(page, ticketFixtures.legacy.errorId);
      const statsText = await page.getByTestId('error-similar-stats').innerText();
      assert.match(statsText, /信息不足，无法归类/);
      assert.match(statsText, /—/);
      await page.getByText('技术详情与版本', { exact: true }).click();
      const technicalText = await page.getByTestId('error-technical-details').innerText();
      assert.match(technicalText, /旧版未采集/);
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
    async (page) => {
      await gotoError(page, ticketFixtures.linked.errorId);
      assert.equal((await page.getByTestId('error-impact').innerText()).trim(), '已关联生产任务');
      const taskLink = page.getByRole('link', { name: '查看关联任务', exact: true });
      await taskLink.waitFor();
      assert.match(await taskLink.getAttribute('href'), /\/task$/);
      await taskLink.click();
      await page.getByRole('heading', { name: '关联制作任务', exact: true }).last().waitFor();
      assert.match(await page.locator('body').innerText(), /关联制作任务/);
    },
  ],
};
SCREENS.push(adminErrors);

await import('./ui-acceptance.playwright.test.mjs');
