/** 五个管理页的隔离生产浏览器验收。先运行 npm run build。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { buildWorkspaceNavigation } from '../lib/workspace-navigation.ts';
import { withLocalService, prepareFixtures } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const timeout = 15_000;
const providerName = '切页基准隔离供应商';
const employeeName = '切页基准员工';
const resourceName = '管理页验收模板';
const titleSelector = '[data-testid="page-toolbar"]:not([data-toolbar-mode="shell"]) [data-testid="page-toolbar-title"]';
const loading = 'main .animate-spin';
const nav = buildWorkspaceNavigation({ role: 'admin', canvasEnabled: true }).flatMap(group => group.items);
const views = [
  { title: '运行总览', marker: '[data-testid="count-running"] strong', reads: ['/api/team/console/overview'] },
  { title: '模型与名额', marker: '[data-testid="pool-row"]', reads: ['/api/team/pools', '/api/team/channel-health'] },
  { title: '供应商配置', marker: 'h3', text: providerName,
    reads: ['/api/providers', '/api/providers/script', '/api/providers/video', '/api/company-provider/health'] },
  { title: '公共资源', marker: '#resource-candidates-heading + p', text: /共 [1-9]\d* 项资源/,
    reads: ['/api/team/public-resources'] },
  { title: '成员与账号', marker: '[aria-label="成员列表"] tr', text: '切页基准管理员',
    reads: ['/api/team/members', '/api/team/concurrency-policy'] },
  { title: '团队用量', marker: '[aria-label="我的额度"]', reads: ['/api/team/usage'] },
].map(view => ({ ...view, href: nav.find(item => item.label === view.title).href }));
const [overview, pools, providers, resources, members, usage] = views;
const adminViews = views.slice(1);
const report = { cold: [], warm: [], writes: [], auth: [], local: [] };

function locator(page, view) {
  const nodes = page.locator('main ' + view.marker);
  return (view.text ? nodes.filter({ hasText: view.text }) : nodes).first();
}

async function shown(page, view) {
  await expect(page.locator(titleSelector + ':visible')).toHaveText(view.title, { timeout });
  await expect(locator(page, view)).toBeVisible({ timeout });
}

function sidebar(page, view) {
  return page.getByTestId('workspace-sidebar')
    .locator('[data-testid="workspace-nav-item"][href=' + JSON.stringify(view.href) + ']');
}

async function visit(page, origin, view) {
  await sidebar(page, view).click();
  await shown(page, view);
  await page.waitForURL(origin + view.href, { timeout });
}

async function contextFor(browser, origin, session, javaScriptEnabled = true) {
  const context = await browser.newContext({ viewport: { width: 1536, height: 864 }, javaScriptEnabled });
  await context.addCookies((session?.cookies ?? []).map(cookie => {
    const splitAt = cookie.indexOf('=');
    return { url: origin, name: cookie.slice(0, splitAt), value: cookie.slice(splitAt + 1) };
  }));
  await context.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort('blockedbyclient'));
  return context;
}

function waitFor(promise, label) {
  return Promise.race([promise, sleep(timeout, null, { ref: false }).then(() => {
    throw new Error('等待超时：' + label);
  })]);
}

function rscFor(request, view) {
  return request.headers().rsc === '1' && new URL(request.url()).pathname === view.href;
}

async function holdRead(page, matches) {
  const arrived = Promise.withResolvers();
  const released = Promise.withResolvers();
  async function handler(route) {
    if (!matches(route.request())) return route.fallback();
    try {
      const response = await route.fetch({ maxRedirects: 0 });
      const body = await response.body();
      arrived.resolve(response.status());
      await released.promise;
      await route.fulfill({ response, body }).catch(() => undefined);
    } catch (error) {
      arrived.reject(error);
    }
  }
  await page.route('**/*', handler);
  return { arrived: arrived.promise, async release() {
    released.resolve();
    await page.unroute('**/*', handler);
  } };
}

async function recordWarmSwitch(page, origin, from, target, delayMs) {
  const delayed = [];
  const delay = async route => {
    const request = route.request();
    if (!rscFor(request, target) && !(request.method() === 'GET'
      && target.reads.includes(new URL(request.url()).pathname))) return route.fallback();
    delayed.push(new URL(request.url()).pathname);
    await sleep(delayMs);
    await route.fallback();
  };
  if (delayMs) await page.route('**/*', delay);
  try {
    await page.evaluate(({ titleSelector, loading, source, target }) => {
      const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
      window.measureAdminSwitch = new Promise(resolve => {
        window.addEventListener('click', function start(event) {
          if (!event.isTrusted || event.target.closest('a')?.getAttribute('href') !== target.href) return;
          window.removeEventListener('click', start, true);
          const started = performance.now();
          let blank = 0;
          let spinning = 0;
          let wrong = 0;
          function frame() {
            const visibleTitles = [...document.querySelectorAll(titleSelector)].filter(visible);
            const titles = visibleTitles.map(node => node.textContent.trim());
            const elapsed = performance.now() - started;
            if (titles.length === 0) blank++;
            if (titles.length > 1 || titles.some(value => value !== target.title && value !== source)) wrong++;
            if ([...document.querySelectorAll(loading)].some(visible)
              || /加载中\.\.\.|正在读取名额池…|正在读取资源…|读取额度与汇总…|读取用量明细…|读取中…/.test(document.querySelector('main')?.innerText ?? '')) spinning++;
            const business = [...document.querySelectorAll('main ' + target.marker)].some(node => visible(node)
              && (!target.text || (target.regex ? new RegExp(target.text).test(node.textContent)
                : node.textContent.includes(target.text))));
            if ((titles.length === 1 && titles[0] === target.title && business) || elapsed > 1_000) {
              resolve({ elapsed, blank, spinning, wrong, ready: titles[0] === target.title && business });
            } else requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        }, true);
      });
    }, { titleSelector, loading, source: from.title, target: {
      href: target.href, title: target.title, marker: target.marker,
      text: target.text instanceof RegExp ? target.text.source : target.text, regex: target.text instanceof RegExp,
    } });
    await sidebar(page, target).click();
    const result = await page.evaluate(() => window.measureAdminSwitch);
    report.warm.push({ from: from.title, to: target.title, delayMs, ...result });
    await shown(page, target);
    await page.waitForURL(origin + target.href, { timeout });
    if (delayMs) assert.ok(delayed.length, target.title + ' 应命中真实路由或刷新延迟');
  } finally {
    if (delayMs) await page.unroute('**/*', delay);
  }
}

async function verifyCold(browser, origin, session, employeeSession) {
  const noScript = await contextFor(browser, origin, session, false);
  const hydrated = await contextFor(browser, origin, session);
  try {
    const server = await noScript.newPage();
    const client = await hydrated.newPage();
    for (const view of adminViews) {
      const started = performance.now();
      assert.equal((await server.goto(origin + view.href)).status(), 200);
      await shown(server, view);
      await expect(server.getByRole('heading', { name: view.title, exact: true, level: 1 })).toHaveCount(1);
      if (view === members) await expect(server.getByRole('row').filter({ hasText: employeeName })).toBeVisible();
      await expect(server.locator(loading + ':visible')).toHaveCount(0);
      if (view === usage) {
        await expect(server.getByRole('region', { name: '模型消耗排行与趋势' })).toBeVisible();
        await expect(server.getByTestId('usage-detail-list')).toHaveAttribute('data-section', 'tasks');
        await expect(server.getByRole('navigation', { name: '制作任务分页' })).toHaveAttribute('data-page', '1');
        await expect(server.getByRole('region', { name: '成片产出与片型成本' })).toContainText('仅本人项目');
        await expect(server.getByRole('region', { name: '团队额度' })).toHaveCount(0);
      }
      const ssrMs = performance.now() - started;
      const reads = [];
      const track = request => {
        const url = new URL(request.url());
        if (request.method() === 'GET' && view.reads.includes(url.pathname)) reads.push(url.pathname + url.search);
      };
      client.on('request', track);
      try {
        await client.goto(origin + view.href);
        await shown(client, view);
        await client.waitForLoadState('networkidle');
        report.cold.push({ view: view.title, ssrMs, repeatedRequests: reads });
        assert.deepEqual(reads, [], view.title + ' 首屏挂载重复读取');
      } finally {
        client.off('request', track);
      }
    }
  } finally {
    await hydrated.close();
    await noScript.close();
  }
  const employee = await contextFor(browser, origin, employeeSession, false);
  try {
    const page = await employee.newPage();
    await page.goto(origin + usage.href);
    const heading = page.getByRole('heading', { name: '我的用量', exact: true, level: 1 });
    await expect(heading).toHaveCount(1);
    await expect(heading).toBeVisible();
    await expect(page.getByRole('region', { name: '我的额度' })).toBeVisible();
  } finally {
    await employee.close();
  }
}

async function verifyWrites(page, origin, api, fixtures) {
  await visit(page, origin, usage);
  await page.getByRole('tab', { name: '全团队', exact: true }).click();
  await expect(page.getByRole('region', { name: '团队额度' })).toBeVisible();
  const usageRow = page.getByRole('row').filter({ hasText: employeeName });
  await expect(usageRow).toBeVisible();

  await visit(page, origin, providers);
  const providerCard = page.getByRole('heading', { name: providerName, exact: true }).locator('xpath=../../..');
  await providerCard.getByRole('button', { name: '编辑', exact: true }).click();
  const model = 'admin-accel-07-image-model';
  const updatedProvider = providerName + '（更新）';
  await page.getByPlaceholder('例如：Packy API').fill(updatedProvider);
  await page.getByPlaceholder('gpt-4o / kling-v3').fill(model);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('heading', { name: updatedProvider, exact: true }).locator('xpath=../../..')).toContainText(model, { timeout });
  providers.text = updatedProvider;

  const stalePool = await holdRead(page, request => rscFor(request, pools));
  try {
    await sidebar(page, pools).click();
    assert.equal(await waitFor(stalePool.arrived, '供应商写入后的名额池 RSC'), 200);
    await expect(page.getByTestId('pool-row').filter({ hasText: providerName })).toHaveCount(0);
  } finally {
    await stalePool.release();
  }
  await page.waitForURL(origin + pools.href, { timeout });
  await shown(page, pools);
  const pool = page.getByTestId('pool-row').filter({ hasText: updatedProvider });
  await expect(pool.first()).toBeVisible({ timeout });
  await visit(page, origin, overview);
  await recordWarmSwitch(page, origin, overview, { ...pools, text: updatedProvider }, 200);
  await visit(page, origin, members);
  const employee = page.getByRole('row').filter({ hasText: employeeName });
  await employee.getByRole('button', { name: '模型与额度' }).click();
  const dialog = page.getByRole('dialog');
  const modelPermission = dialog.getByLabel('不限模型（包含以后新增的模型）');
  if (await modelPermission.isChecked()) await modelPermission.uncheck();
  await expect(dialog.getByText(model, { exact: true })).toBeVisible({ timeout });
  await dialog.getByLabel('不限月度金额（仍受并发限制）').setChecked(false);
  await dialog.getByLabel('月度金额（元）').fill('321.09');
  await dialog.getByRole('button', { name: '保存策略' }).click();
  await expect(dialog).toHaveCount(0, { timeout });
  await visit(page, origin, usage);
  await page.getByRole('tab', { name: '全团队', exact: true }).click();
  await expect(usageRow).toContainText('321.09', { timeout });
  report.writes.push('供应商模型与成员额度联动');

  await visit(page, origin, members);
  const role = employee.getByRole('combobox', { name: employeeName + '角色' });
  const changed = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname.startsWith('/api/team/users/'), { timeout });
  await role.selectOption('admin');
  assert.equal((await changed).status(), 200);
  await expect(role).toHaveValue('admin');
  await visit(page, origin, usage);
  await page.getByRole('tab', { name: '全团队', exact: true }).click();
  await expect(usageRow).toContainText('管理员', { timeout });
  await visit(page, origin, members);
  page.once('dialog', confirm => confirm.accept());
  await employee.getByRole('button', { name: '删除', exact: true }).click();
  await expect(employee).toHaveCount(0, { timeout });
  await visit(page, origin, usage);
  await page.getByRole('tab', { name: '全团队', exact: true }).click();
  await expect(page.getByRole('region', { name: '团队额度' })).toBeVisible();
  await expect(usageRow).toHaveCount(0);
  await visit(page, origin, members);
  await page.getByRole('textbox', { name: '工号', exact: true }).fill(fixtures.employee.id);
  await page.getByRole('textbox', { name: '姓名', exact: true }).fill(employeeName);
  const restored = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/team/users', { timeout });
  await page.getByRole('button', { name: '添加成员并生成密码', exact: true }).click();
  assert.equal((await restored).status(), 201);
  const restoredAccount = await (await restored).json();
  assert.equal(restoredAccount.restored, true);
  fixtures.employeeSession = await api.activate(fixtures.employee.id, restoredAccount.credential, fixtures.employee.password);
  await page.getByRole('button', { name: '我已保存，关闭' }).click();
  await expect(employee).toBeVisible({ timeout });
  await visit(page, origin, usage);
  await page.getByRole('tab', { name: '全团队', exact: true }).click();
  await expect(usageRow).toContainText('321.09', { timeout });
  report.writes.push('成员改角色、软删除、按原工号恢复联动');

  await visit(page, origin, resources);
  const category = page.getByRole('button', { name: /^视频提示词模板/ });
  const item = page.getByRole('listitem').filter({ hasText: resourceName });
  await category.click();
  await item.getByRole('button', { name: '发布给团队' }).click();
  await expect(item.getByRole('button', { name: '撤回发布' })).toBeVisible({ timeout });
  await visit(page, origin, overview);
  await visit(page, origin, resources);
  await category.click();
  page.once('dialog', confirm => confirm.accept());
  await item.getByRole('button', { name: '撤回发布' }).click();
  await expect(item.getByRole('button', { name: '发布给团队' })).toBeVisible({ timeout });
  await visit(page, origin, overview);
  await visit(page, origin, resources);
  await category.click();
  await expect(item.getByRole('button', { name: '发布给团队' })).toBeVisible();
  await expect(item.getByRole('button', { name: '撤回发布' })).toHaveCount(0);
  report.writes.push('公共资源发布和撤回回切');
}

async function verifyPolicyConflict(page, origin, api, session) {
  await visit(page, origin, members);
  await page.waitForLoadState('networkidle');
  const endpoint = '/api/team/concurrency-policy';
  const current = await api.json(session, endpoint);
  const mode = page.getByLabel('团队并发模式', { exact: true });
  const limit = page.getByLabel('团队手动默认上限');
  await mode.selectOption('manual');
  await limit.fill('7');
  await api.json(session, endpoint, 'PATCH', {
    expectedVersion: current.version, mode: 'manual', manualDefaultConcurrency: 9,
  });
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === endpoint);
  await page.getByPlaceholder('姓名 / 工号').fill('0000');
  await refreshed;
  await page.waitForLoadState('networkidle');
  await expect(limit).toHaveValue('7');
  const save = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === endpoint);
  await page.getByRole('button', { name: '保存团队默认' }).click();
  assert.equal((await save).status(), 409);
  await expect(limit).toHaveValue('9');
  report.writes.push('并发策略草稿保留起始版本，冲突后显示服务器设置');
}

async function prime(page, origin) {
  await page.goto(origin);
  await shown(page, overview);
  for (const view of adminViews) {
    await visit(page, origin, view);
    await visit(page, origin, overview);
  }
}

async function assertEmployee(page, displayName) {
  await expect(page.locator('main h1')).toContainText(displayName, { timeout });
  for (const view of adminViews.filter(view => view !== usage)) await expect(sidebar(page, view)).toHaveCount(0);
}

async function verifyAuth(browser, origin, api, session, fixtures) {
  const admin = await api.json(session, '/api/team/auth/session');
  const adminId = admin.user.id;
  const browserSession = await api.login(fixtures.admin.id, fixtures.admin.password);
  const context = await contextFor(browser, origin, browserSession);
  try {
    const page = await context.newPage();
    await prime(page, origin);
    const delayed = await holdRead(page, request => rscFor(request, members));
    try {
      await sidebar(page, members).click();
      assert.equal(await waitFor(delayed.arrived, '登出前的成员 RSC'), 200);
      await page.getByTestId('workspace-user-button').click();
      await page.getByRole('menuitem', { name: '退出登录' }).click();
      await page.waitForURL(url => url.pathname === '/team/login', { timeout });
    } finally {
      await delayed.release();
    }
    await page.locator('input[autocomplete="username"]').fill(fixtures.employee.id);
    await page.locator('input[autocomplete="current-password"]').fill(fixtures.employee.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(origin + '/', { timeout });
    await assertEmployee(page, employeeName);
    report.auth.push('登出后切换员工，旧管理员 RSC 无法回写');

    await page.goto(origin + usage.href);
    await expect(page.getByRole('region', { name: '我的额度' })).toBeVisible({ timeout });
    const denied = await page.evaluate(async id => {
      const response = await fetch('/api/team/usage?section=tasks&actorUserId=' + encodeURIComponent(id), { cache: 'no-store' });
      return { status: response.status, cache: response.headers.get('cache-control') };
    }, adminId);
    assert.equal(denied.status, 403);
    assert.match(denied.cache ?? '', /\bno-store\b/);
    await expect(page.getByRole('region', { name: '我的额度' })).toBeVisible();
    await expect(page.getByRole('tab', { name: '全团队', exact: true })).toHaveCount(0);
    report.auth.push('员工业务 403 后仍可查看本人用量');
  } finally {
    await context.close();
  }

  const secondary = { id: 'speed-admin-secondary', displayName: '第二位验收管理员', password: fixtures.admin.password };
  const created = await api.json(session, '/api/team/users', 'POST',
    { employeeId: secondary.id, displayName: secondary.displayName, role: 'admin' }, 201);
  const secondarySession = await api.activate(secondary.id, created.credential, secondary.password);
  const secondaryId = (await api.json(secondarySession, '/api/team/auth/session')).user.id;
  for (const status of [401, 403]) {
    const principal = status === 401 ? session : secondarySession;
    const isolated = await contextFor(browser, origin, principal);
    try {
      const page = await isolated.newPage();
      await prime(page, origin);
      const delayed = await holdRead(page, request => rscFor(request, pools));
      try {
        await sidebar(page, pools).click();
        assert.equal(await waitFor(delayed.arrived, '会话变更前的名额池 RSC'), 200);
        if (status === 401) {
          await isolated.clearCookies();
        } else {
          await api.json(session, '/api/team/users/' + secondaryId, 'PATCH', { role: 'employee' });
          const unscoped = await api.raw(secondarySession, '/api/team/pools');
          assert.equal(unscoped.status, 403, '降权的会话无权读取名额池');
          await unscoped.body?.cancel();
        }
        const denied = page.waitForResponse(response => new URL(response.url()).pathname === '/api/team/pools'
          && response.status() === 401, { timeout });
        await page.evaluate(() => { void fetch('/api/team/pools', { cache: 'no-store' }); });
        const response = await denied;
        if (status === 403) assert.equal(response.headers()['x-creative-studio-view-changed'], '1');
        if (status === 401) await page.waitForURL(url => url.pathname === '/team/login', { timeout });
        else await assertEmployee(page, secondary.displayName);
      } finally {
        await delayed.release();
      }
      await expect(locator(page, pools)).toHaveCount(0);
      if (status === 403) {
        await page.goto(origin + usage.href);
        await expect(page.getByRole('region', { name: '我的额度' })).toBeVisible();
        await expect(page.getByRole('tab', { name: '全团队', exact: true })).toHaveCount(0);
      }
      report.auth.push(status === 401
        ? '会话失效 401 撤下管理画面并拒绝迟到的名额池 RSC'
        : '降权接口返回 403，带旧会话作用域的窗口收到身份变更 401 并撤下管理画面');
    } finally {
      await isolated.close();
    }
  }
}

async function verifyApiCache(api, session, employeeSession) {
  for (const endpoint of adminViews.flatMap(view => view.reads)) {
    const path = endpoint === '/api/providers/video' ? endpoint + '?all=1' : endpoint;
    const cases = [[session, 200], [null, 401]];
    if (endpoint !== '/api/team/usage' && !endpoint.startsWith('/api/providers')) cases.push([employeeSession, 403]);
    for (const [principal, status] of cases) {
      const result = await api.raw(principal, path);
      assert.equal(result.status, status, path);
      assert.match(result.headers.get('cache-control') ?? '', /(?:^|,\s*)no-store(?:,|$)/i, path);
      await result.body?.cancel();
    }
  }
}

async function verifyLocalMode(browser) {
  await withLocalService(async ({ origin }) => {
    const context = await contextFor(browser, origin);
    try {
      const page = await context.newPage();
      const providerRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/providers', { timeout });
      await page.goto(origin + providers.href);
      await expect(page.getByRole('heading', { name: '供应商配置', level: 1 })).toBeVisible();
      assert.equal((await providerRead).status(), 200);
      await expect(page.locator('main h3').first()).toBeVisible();
      const usageRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/usage', { timeout });
      await page.goto(origin + usage.href);
      await expect(page.getByRole('heading', { name: '消耗', level: 1 })).toBeVisible();
      assert.equal((await usageRead).status(), 200);
      report.local.push('个人版供应商和用量使用现有本地读取入口');
    } finally {
      await context.close();
    }
  }, { mode: 'local' });
}

try {
  await withLocalService(async service => {
    const fixtures = await prepareFixtures(service, []);
    const { origin } = service;
    const api = createUiAcceptanceApi(origin);
    const session = await api.login(fixtures.admin.id, fixtures.admin.password);
    await api.json(session, '/api/video-prompt-templates', 'POST',
      { name: resourceName, description: '隔离验收资源', prompt: '镜头缓慢推进。' }, 201);
    await verifyApiCache(api, session, fixtures.employeeSession);
    const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
    try {
      await verifyCold(browser, origin, session, fixtures.employeeSession);
      const context = await contextFor(browser, origin, session);
      try {
        const page = await context.newPage();
        await prime(page, origin);
        for (const delayMs of [0, 200]) {
          for (const view of adminViews) {
            await recordWarmSwitch(page, origin, overview, view, delayMs);
            await recordWarmSwitch(page, origin, view, overview, delayMs);
          }
        }
        await verifyWrites(page, origin, api, fixtures);
        await verifyPolicyConflict(page, origin, api, session);
      } finally {
        await context.close();
      }
      await verifyAuth(browser, origin, api, session, fixtures);
      await verifyLocalMode(browser);
    } finally {
      await browser.close();
    }
  });
  for (const sample of report.warm) {
    assert.ok(sample.ready && sample.elapsed <= 50, JSON.stringify(sample));
    assert.equal(sample.blank + sample.spinning + sample.wrong, 0, JSON.stringify(sample));
  }
  console.log('管理员五板块 Playwright 验收通过');
} finally {
  const out = process.env.TEAM_ADMIN_ACCEL_EVIDENCE_DIR;
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'navigation.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report));
}
