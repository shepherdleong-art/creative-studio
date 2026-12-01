/** 用生产构建、隔离账号及真实工具栏导航验收窗口快照。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';
import { withLocalService, prepareFixtures } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const timeout = 12_000;
const evidence = [];
const selectors = {
  sidebar: '[data-testid="workspace-sidebar"]',
  title: '[data-testid="page-toolbar-title"]',
};
const projectPath = (project) => '/projects/' + project.id;
const link = (page, href) => page.locator('a[href=' + JSON.stringify(href) + ']').first();
const sidebar = (page, href) => page.locator(selectors.sidebar).locator('[data-testid="workspace-nav-item"][href=' + JSON.stringify(href) + ']');
const title = (page, value) => {
  const container = value === '项目空间' ? page.locator('main section') : page.locator('main');
  return expect(container.getByRole('heading', { level: 1 }).filter({ hasText: value })).toBeVisible({ timeout });
};
const project = (page, { name, asset }) => Promise.all([
  title(page, name), expect(page.getByRole('img', { name: asset, exact: true }).first()).toBeVisible({ timeout }),
]);

async function contextFor(browser, origin, session, javaScriptEnabled = true) {
  const context = await browser.newContext({ viewport: { width: 1536, height: 864 }, javaScriptEnabled });
  await context.addCookies(session.cookies.map((cookie) => {
    const separator = cookie.indexOf('=');
    return { url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1) };
  }));
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort('blockedbyclient'));
  return context;
}

async function verifyServerHome(browser, origin, session, heading, businessMarker) {
  const context = await contextFor(browser, origin, session, false);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await title(page, heading);
    await expect(page.locator(businessMarker)).toBeVisible({ timeout });
    await expect(page.locator('main .animate-spin')).toHaveCount(0);
  } finally {
    await context.close();
  }
}

function holdResponse(page, match, label = "请求") {
  let seen;
  let release;
  const arrived = new Promise(resolve => { seen = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const handler = async (route) => {
    if (!match(route.request())) return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const body = await response.body();
    seen(response);
    await gate;
    await route.fulfill({ response, body }).catch(() => undefined);
  };
  return page.route('**/*', handler).then(() => ({
    arrived: Promise.race([arrived, sleep(timeout, null, { ref: false }).then(() => {
      throw new Error(`等待拦截的${label}未发送`);
    })]),
    release: async () => {
      release();
      await page.unroute('**/*', handler);
    },
  }));
}

function trackBrowserErrors(page) {
  page.on('pageerror', (error) => console.error(error.stack ?? error.message));
}

function clickStamp(page) {
  return page.evaluate(() => {
    window.addEventListener('click', (event) => {
      if (event.isTrusted) window.__teamClick = performance.now();
    }, { capture: true, once: true });
  });
}

async function browserPersistence(page) {
  return page.evaluate(async () => ({
    localStorage: Object.keys(localStorage).sort(),
    sessionStorage: Object.keys(sessionStorage).sort(),
    indexedDB: (await indexedDB.databases()).map(database => database.name).sort(),
    caches: (await caches.keys()).sort(),
  }));
}

async function verifyProjectCache(browser, origin, api, { a, b, regularProjects, employeeSession, mixcut }) {
  const bytes = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#52787a' } }).png().toBuffer();
  const additional = [];
  for (const candidate of regularProjects.slice(-8, -1)) {
    const asset = `窗口缓存-${additional.length + 3}-场景图.png`;
    await api.uploadProjectImage(employeeSession, candidate.id, { bytes, name: asset });
    additional.push({ ...candidate, asset });
  }

  const context = await contextFor(browser, origin, employeeSession);
  try {
    await context.addInitScript(() => {
      const activeUrls = new Set();
      window.__projectCacheActiveUrls = activeUrls;
      const create = URL.createObjectURL;
      const revoke = URL.revokeObjectURL;
      URL.createObjectURL = (object) => {
        const url = create(object);
        activeUrls.add(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        revoke(url);
        activeUrls.delete(url);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const open = (target) => link(page, projectPath(target)).click();
    const returnedFromProject = async () => {
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await page.waitForURL(origin + '/projects');
      await title(page, '项目空间');
    };
    const openProject = async (target) => {
      await open(target);
      await page.waitForURL(origin + projectPath(target));
      await project(page, target);
    };
    const visit = async (target) => {
      await openProject(target);
      await returnedFromProject();
    };
    const revisit = async (target, cached) => {
      const flight = await holdResponse(page, request => request.headers().rsc === '1'
        && new URL(request.url()).pathname === projectPath(target));
      try {
        await open(target);
        assert.equal((await flight.arrived).status(), 200);
        assert.equal(new URL(page.url()).pathname, '/projects', '真实项目 RSC 应仍未提交');
        if (cached) await project(page, target);
        else {
          await sleep(250);
          assert.equal(await page.getByRole('heading', { name: target.name, exact: true }).count(), 0,
            '淘汰的项目在真实 RSC 返回前不能呈现项目名称');
          assert.equal(await page.locator(`img[alt=${JSON.stringify(target.asset)}]`).count(), 0,
            '淘汰的项目在真实 RSC 返回前不能呈现场景图');
        }
      } finally {
        await flight.release();
      }
      await page.waitForURL(origin + projectPath(target));
      await project(page, target);
      await returnedFromProject();
    };

    await page.goto(origin + '/projects');
    await title(page, '项目空间');
    const before = await browserPersistence(page);
    await openProject(a);
    const image = page.locator(`img[alt=${JSON.stringify(a.asset)}]`);
    await expect.poll(() => image.first().evaluate(element => element.naturalWidth), { timeout }).toBeGreaterThan(0);
    await page.getByRole('tab', { name: '视频', exact: true }).click();
    await page.locator(`[data-testid="video-result-card"][data-job-id=${JSON.stringify(mixcut.videosA[0])}] .result-thumb`).click({ timeout });
    const video = page.locator('.video-stage video');
    await expect.poll(() => video.evaluate(element => element.videoWidth), { timeout }).toBeGreaterThan(0);
    await page.getByRole('tab', { name: '混剪', exact: true }).click();
    await page.getByRole('button', { name: /预览调整/ }).click({ timeout });
    const canvas = page.locator('main[aria-label="成片预览"] canvas[aria-label="封面预览"]');
    await expect(canvas).toBeAttached({ timeout });
    await expect(video).toBeAttached({ timeout });
    await expect(image.first()).toBeAttached({ timeout });
    await returnedFromProject();
    await expect(video).toHaveCount(0);
    await expect(canvas).toHaveCount(0);
    await expect(image).toHaveCount(0);

    await revisit(a, true);
    await openProject(b);
    await expect(video).toHaveCount(0);
    await expect(canvas).toHaveCount(0);
    await expect(image).toHaveCount(0);
    await returnedFromProject();

    const ninth = additional.at(-1);
    const third = additional[0];
    await visit(third);
    await revisit(third, true);
    for (const target of additional.slice(1, -1)) await visit(target);
    await revisit(b, true);
    await visit(ninth);
    await revisit(a, false);
    await revisit(b, true);
    await revisit(third, false);

    const after = await browserPersistence(page);
    // 真实播放器与混剪面板会自动写入这些既有界面偏好。
    const knownPreferences = new Set([
      `creative-studio:video-shot-set:${a.id}`, 'mixcut-layout-v2',
      'creative-studio-font-favorites-v1', 'packaging-font-favorites-v1', 'packaging-font-recent-v1',
    ]);
    const withoutPreferences = ({ localStorage, ...otherStores }) => ({
      ...otherStores, localStorage: localStorage.filter(key => !knownPreferences.has(key)),
    });
    assert.deepEqual(withoutPreferences(after), withoutPreferences(before), '项目缓存不写入新的浏览器持久化键');
    assert.equal(await page.evaluate(() => window.__projectCacheActiveUrls.size), 0, '离开项目后不保留媒体对象 URL');
    assert.deepEqual(errors, [], '缓存验收期间不出现未捕获的浏览器错误');
  } finally {
    await context.close();
  }
}

await withLocalService(async ({ origin, ...service }) => {
  const fixtures = await prepareFixtures({ origin, ...service }, []);
  const { a, b, employeeSession, admin } = fixtures;
  const api = createUiAcceptanceApi(origin);
  const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
  try {
    const adminSession = await api.login(admin.id, admin.password);
    await verifyServerHome(browser, origin, employeeSession, '切页基准员工',
      `[data-testid="dashboard-project"][href^=${JSON.stringify(projectPath(a))}] img`);
    await verifyServerHome(browser, origin, adminSession, '运行总览', '[data-testid="count-running"] strong');
    evidence.push('员工首页和管理员运行总览首屏直接呈现已授权的业务内容，无需客户端脚本');

    await verifyProjectCache(browser, origin, api, fixtures);
    evidence.push('同一窗口访问 9 个常规项目。挂起真实 RSC 时，最近访问项目命中，第 1 个和下一最久未访问项目淘汰。切走后视频、画布、大图 DOM 已卸载，浏览器持久化键无新增，媒体对象 URL 无残留');

    const context = await contextFor(browser, origin, employeeSession);
    const page = await context.newPage();
    trackBrowserErrors(page);
    const counts = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/team/workspace-counts') counts.push(request);
    });
    await page.goto(origin);
    await title(page, '切页基准员工');
    await expect(page.locator(selectors.sidebar)).toHaveAttribute('data-badges-ready', 'true');
    await sidebar(page, '/projects').click();
    await title(page, '项目空间');
    await link(page, projectPath(a)).click();
    await project(page, a);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await title(page, '项目空间');
    await link(page, projectPath(b)).click();
    await project(page, b);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await title(page, '项目空间');

    const flight = await holdResponse(page, request => request.headers().rsc === '1'
      && new URL(request.url()).pathname === projectPath(a));
    try {
      await clickStamp(page);
      await link(page, projectPath(a)).click();
      await project(page, a);
      const received = await flight.arrived;
      assert.equal(received.status(), 200);
      assert.equal(await page.locator(`img[alt=${JSON.stringify(b.asset)}]`).count(), 0);
      evidence.push('已有项目 A 的业务内容在 RSC 释放前呈现，项目 B 的图片 DOM 已卸载');
    } finally {
      await flight.release();
    }
    await page.waitForURL(origin + projectPath(a));

    await clickStamp(page);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await title(page, '项目空间');
    assert.equal(await page.evaluate(() => window.__teamClick !== undefined), true, '项目工具栏返回须在同窗口');
    assert.equal(counts.length, 1, '15 秒内切页只读取一次角标');
    evidence.push('工具栏返回保留窗口，15 秒内普通切换复用角标');

    await sidebar(page, '/').click();
    await title(page, '切页基准员工');
    // Successful RSC seeds and compatibility GET fallbacks serve the same
    // aggregate. Hold whichever actually carries the stale data for this visit.
    const aggregateRead = (request, routePath, apiPath) => {
      if (request.method() !== 'GET') return false;
      const { pathname } = new URL(request.url());
      return pathname === apiPath || (pathname === routePath && request.headers().rsc === '1');
    };
    const delayedHome = await holdResponse(page, request => aggregateRead(request, '/', '/api/team/dashboard'), '首页聚合请求');
    const delayedList = await holdResponse(page, request => aggregateRead(request, '/projects', '/api/projects'), '项目空间聚合请求');
    let staleProjectFlight;
    try {
      await sidebar(page, '/projects').click();
      await title(page, '项目空间');
      assert.equal((await delayedList.arrived).status(), 200);
      await sidebar(page, '/').click();
      await title(page, '切页基准员工');
      assert.equal((await delayedHome.arrived).status(), 200);
      await sidebar(page, '/projects').click();
      await title(page, '项目空间');
      staleProjectFlight = await holdResponse(page, (request) => request.headers().rsc === '1'
        && new URL(request.url()).pathname === projectPath(a));
      await link(page, projectPath(a)).click();
      await project(page, a);
      assert.equal((await staleProjectFlight.arrived).status(), 200);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await title(page, '项目空间');
      const card = link(page, projectPath(a));
      await card.locator('..').getByRole('button', { name: /删除/ }).click();
      await page.getByRole('button', { name: '确认删除', exact: true }).click();
      await expect(link(page, projectPath(a))).toHaveCount(0, { timeout });
    } finally {
      await staleProjectFlight?.release();
      await delayedList.release();
      await delayedHome.release();
    }
    await sidebar(page, '/').click();
    await title(page, '切页基准员工');
    await expect(page.locator(`[data-testid="dashboard-project"][href^=${JSON.stringify(projectPath(a))}]`)).toHaveCount(0);
    await page.goto(origin + projectPath(a));
    await page.waitForURL(origin + '/');
    await title(page, '切页基准员工');
    evidence.push('删除同时从项目空间、接着做和详情守卫生效，释放旧聚合结果和旧项目 RSC 后仍保持删除');

    await sidebar(page, '/projects').click();
    await title(page, '项目空间');
    await link(page, projectPath(b)).click();
    await project(page, b);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await title(page, '项目空间');

    await sidebar(page, '/').click();
    await title(page, '切页基准员工');
    const recentB = page.locator(`[data-testid="dashboard-project"][href^=${JSON.stringify(projectPath(b))}]`);
    await expect(recentB).toBeVisible({ timeout });

    const beforeRevoke = await holdResponse(page, request => new URL(request.url()).pathname === '/api' + projectPath(b)
      && new URL(request.url()).searchParams.get('include') === 'workbench');
    let authorizeFlight;
    const canAuthorize = new Promise((resolve) => { authorizeFlight = resolve; });
    const guardResponse = Promise.withResolvers();
    const heldRsc = async (route) => {
      const request = route.request();
      if (request.headers().rsc !== '1' || new URL(request.url()).pathname !== projectPath(b)) return route.fallback();
      await canAuthorize;
      const response = await route.fetch({ maxRedirects: 0 });
      const body = await response.body();
      guardResponse.resolve({
        status: response.status(),
        stamp: request.headers()['x-creative-studio-route-read'],
        streamedRedirect: body.includes('NEXT_REDIRECT;'),
      });
      await route.fulfill({ response, body }).catch(() => undefined);
    };
    await page.route('**/*', heldRsc);
    try {
      await recentB.click();
      await project(page, b);
      assert.equal((await beforeRevoke.arrived).status(), 200);
      await api.json(adminSession, '/api' + projectPath(b), 'DELETE');
      const deniedExit = page.waitForResponse(response => response.request().resourceType() === 'document'
        && new URL(response.url()).pathname === '/', { timeout });
      authorizeFlight();
      const guard = await Promise.race([guardResponse.promise, sleep(timeout, null, { ref: false })]);
      assert.equal(guard?.status, 200);
      assert.ok(guard.stamp, '浏览器发出的路由请求带有当前窗口请求戳');
      assert.equal(guard.streamedRedirect, false, '拒绝结果由工作台处理，不在 RSC 内触发路由器重定向');
      assert.equal((await deniedExit).status(), 200, '撤回访问后由新文档重新校验身份和展示主页');
      await page.waitForLoadState('domcontentloaded');
      await title(page, '切页基准员工');
      await page.waitForURL(origin + '/');
    } finally {
      authorizeFlight();
      await beforeRevoke.release();
      await page.unroute('**/*', heldRsc);
    }
    await sidebar(page, '/projects').click();
    await title(page, '项目空间');
    await expect(link(page, projectPath(b))).toHaveCount(0);
    evidence.push('他人软删后，带请求戳的路由响应撤下旧项目并由新文档打开主页，迟到的成功工作台 GET 无法回写，随后立即打开项目空间');

    await page.getByTestId('workspace-user-button').click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    await page.waitForURL(url => url.pathname === '/team/login');
    await page.locator('input[autocomplete="username"]').fill(admin.id);
    await page.locator('input[autocomplete="current-password"]').fill(admin.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await title(page, '运行总览');
    await expect(page.locator(selectors.title).filter({ hasText: '切页基准员工' })).toHaveCount(0);
    evidence.push('同窗口登出员工再登录管理员，首屏显示管理员真实业务数据');

    const managerContext = await contextFor(browser, origin, adminSession);
    const manager = await managerContext.newPage();
    trackBrowserErrors(manager);
    try {
      await manager.goto(origin);
      await title(manager, '运行总览');
      await sidebar(manager, '/projects').click();
      await title(manager, '项目空间');
      await sidebar(manager, '/').click();
      await title(manager, '运行总览');
      const refresh = manager.getByRole('button', { name: /^刷新(?:状态)?$/ });
      await Promise.all([
        manager.waitForRequest(request => new URL(request.url()).pathname === '/api/team/workspace-counts'),
        refresh.click(),
      ]);
      evidence.push('管理员回到运行总览，手动刷新主动读取角标');

      await managerContext.clearCookies();
      await Promise.all([
        manager.waitForResponse(response => response.status() === 401),
        refresh.click(),
      ]);
      await manager.waitForURL(url => url.pathname === '/team/login');
      await expect(manager.locator(selectors.title).filter({ hasText: '运行总览' })).toHaveCount(0);
      evidence.push('会话失效后清空画面和窗口数据并退出到登录页');
    } finally {
      await managerContext.close();
    }
    await context.close();
  } finally {
    await browser.close();
  }
});

const out = process.env.TEAM_PAGE_SWITCH_EVIDENCE_DIR;
if (out) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'navigation.json'), JSON.stringify({ evidence }, null, 2) + '\n');
}
console.log(evidence.join('\n'));
