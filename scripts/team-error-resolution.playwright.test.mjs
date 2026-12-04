// 隔离服务 + 正式 API：验证首页/错误中心的处理按钮、持久化和诊断保留，同时运行尺寸验收。
// Windows 运行前按 docs/reference/界面尺寸验收.md 设置仓库外的 TEMP/TMP。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SCREENS } from './team-server/ui-acceptance-screens.mjs';

process.env.TEAM_ACCEPTANCE_UI_SCREENS = 'home,errors';
process.env.TEAM_ACCEPTANCE_BROWSER_EVIDENCE_DIR ??= 'outputs/team-error-resolution-ui';
const records = new WeakMap();

async function reportError(page) {
  const eventId = randomUUID();
  return page.evaluate(async (clientEventId) => {
    const csrf = await (await fetch('/api/team/auth/csrf')).json();
    const response = await fetch('/api/team/errors/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf.csrfToken },
      body: JSON.stringify({ clientEventId, stage: 'client_ui', code: 'resolution_browser_fixture' }),
    });
    if (!response.ok) throw new Error(`fixture report: ${response.status}`);
    return response.json();
  }, eventId);
}

for (const screen of SCREENS.filter(({ id }) => ['home', 'errors'].includes(id))) {
  const originalReady = screen.ready;
  screen.ready = async (page) => {
    await originalReady(page);
    // Complete the initial document's reads before inserting the fixture and reopening the page.
    await page.waitForLoadState('networkidle');
    const record = await reportError(page);
    records.set(page, record);
    if (screen.id === 'errors') {
      await page.goto(new URL(`/team/errors?errorId=${record.errorId}`, page.url()).href);
      await page.getByRole('button', { name: '全部标记已处理', exact: true }).waitFor();
    } else {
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
    }
  };
  screen.actions = screen.id === 'errors' ? [async (page) => {
    const { errorId } = records.get(page);
    await page.locator('[data-testid="workspace-sidebar"][data-badges-ready="true"]').waitFor();
    const [counts] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/team/workspace-counts'),
      page.getByRole('button', { name: '全部标记已处理', exact: true }).click(),
    ]);
    await page.getByText('已处理', { exact: true }).waitFor();
    assert.equal(counts.status(), 200, '全部标记已处理后立即重新读取侧栏角标');
    assert.equal(await counts.finished(), null);
    await page.reload();
    await page.getByText('已处理', { exact: true }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByRole('button', { name: '全部标记已处理', exact: true }).count(), 0,
      '没有未处理项时不得继续显示批量处理按钮');
    const history = await (await page.request.get(new URL(`/api/team/errors?errorId=${errorId}`, page.url()).href)).json();
    assert.equal(history.items.length, 1);
    assert.ok(history.items[0].resolvedAt);
    const diagnostic = await page.request.get(new URL(`/api/team/errors/${errorId}/diagnostics`, page.url()).href);
    assert.equal(diagnostic.status(), 200);
    assert.equal((await diagnostic.json()).code, 'resolution_browser_fixture');
    const dashboard = await (await page.request.get(new URL('/api/team/dashboard', page.url()).href)).json();
    assert.equal(dashboard.errors.some((item) => item.errorId === errorId), false);
  }] : [];
}

await import('./ui-acceptance.playwright.test.mjs');
