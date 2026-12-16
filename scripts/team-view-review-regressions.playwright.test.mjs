// Uses an already-built standalone and a real, isolated team session in Chromium.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { prepareFixtures, withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const timeout = 12_000;
const projectsHeading = '项目空间';
const overviewHeading = '运行总览';
const countsPath = '/api/team/workspace-counts';

function observeCounts(page) {
  return page.waitForResponse(response => new URL(response.url()).pathname === countsPath, { timeout }).then(async response => {
    assert.equal(response.status(), 200);
    return response.json();
  });
}

async function expectBadge(page, key, count) {
  const badge = page.getByTestId('workspace-badge-' + key);
  if (count > 0) await expect(badge).toHaveText(String(count));
  else await expect(badge).toHaveCount(0);
}

async function withPage(browser, origin, session, action) {
  const context = await browser.newContext({ viewport: { width: 1536, height: 864 }, serviceWorkers: 'block' });
  try {
    await context.addCookies(session.cookies.map(cookie => {
      const separator = cookie.indexOf('=');
      return { url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1) };
    }));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort('blockedbyclient'));
    await context.routeWebSocket('**/*', route => route.close());
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    await action(page);
  } finally {
    await context.close();
  }
}

async function holdAdminPage(page, pathname) {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const handler = async route => {
    const request = route.request();
    if (request.headers().rsc !== '1' || new URL(request.url()).pathname !== pathname) return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const body = await response.body();
    arrived.resolve(response.status());
    await release.promise;
    await route.fulfill({ response, body }).catch(() => undefined);
  };
  await page.route('**/*', handler);
  return {
    arrived: arrived.promise,
    async release() {
      release.resolve();
      await page.unroute('**/*', handler);
    },
  };
}

test('team warm views preserve role boundaries and click history against standalone', async t => {
  await withLocalService(async service => {
    const fixtures = await prepareFixtures(service, []);
    const api = createUiAcceptanceApi(service.origin);
    const browser = await chromium.launch({ headless: true });
    try {
      await t.test('starting the video queue cancels an outdated progress read without reporting an error', async () => {
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const project = '/projects/' + fixtures.b.id;
          const progressPath = '/api' + project + '/workbench-progress';
          const runPath = '/api' + project + '/video-run';
          await page.route(url => url.pathname === runPath, route => route.fulfill({ json: { queueStatus: 'running' } }));
          await page.goto(service.origin + project);
          await expect(page.getByRole('tab', { name: '场景图', exact: true })).toBeVisible();
          // Settle the initial model configuration check before holding the progress read.
          await Promise.all([
            page.waitForResponse(response => new URL(response.url()).pathname === '/api/team/auth/session'),
            page.evaluate(() => window.dispatchEvent(new Event('focus'))),
          ]);
          const errors = [];
          page.on('console', message => {
            if (message.type() === 'error') errors.push(message.text());
          });
          page.on('pageerror', error => errors.push(String(error)));

          const release = Promise.withResolvers();
          const matchesProgress = request => new URL(request.url()).pathname === progressPath;
          const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
          await page.route(url => url.pathname === progressPath, async route => {
            await release.promise;
            await route.continue().catch(() => undefined);
          }, { times: 1 });
          try {
            const [pending] = await Promise.all([page.waitForRequest(matchesProgress), refresh()]);
            const [, status] = await Promise.all([
              page.waitForEvent('requestfailed', { predicate: request => request === pending }),
              page.evaluate(async path => (await fetch(path, { method: 'POST' })).status, runPath),
            ]);
            assert.equal(status, 200);
          } finally {
            release.resolve();
          }
          const [fresh] = await Promise.all([
            page.waitForResponse(response => matchesProgress(response.request())), refresh(),
          ]);
          assert.equal(fresh.status(), 200);
          assert.deepEqual(errors.filter(message => /AbortError|signal is aborted/i.test(message)), []);
        });
      });

      await t.test('an administrator demoted in another session cannot retain the privileged overview', async () => {
        const owner = await api.login(fixtures.admin.id, fixtures.admin.password);
        const account = await api.createEmployee(owner, {
          employeeId: 'speed-demote-fixture', displayName: '降权验收账号', role: 'admin',
        });
        const session = await api.activate('speed-demote-fixture', account.credential, randomUUID() + 'Aa!9');
        await withPage(browser, service.origin, session, async page => {
          await page.goto(service.origin);
          const overview = page.getByRole('heading', { name: overviewHeading, exact: true });
          await expect(overview).toBeVisible();
          await expect(page.getByTestId('count-running')).toBeVisible();
          await expect(page.getByTestId('workspace-sidebar')).toHaveAttribute('data-badges-ready', 'true');
          const current = await api.json(session, '/api/team/auth/session');
          assert.equal(current.user.role, 'admin');
          await api.json(owner, '/api/team/users/' + current.user.id, 'PATCH', { role: 'employee' });

          const refresh = page.getByRole('button', { name: /^刷新(?:状态)?$/ });
          await Promise.all([
            page.waitForResponse(response => [countsPath, '/api/team/console/overview'].includes(new URL(response.url()).pathname)
              && [401, 403].includes(response.status()), { timeout }),
            refresh.click(),
          ]);
          await expect(overview).toHaveCount(0, { timeout });
          await expect(page.getByRole('link', { name: '工作台', exact: true })).toBeVisible({ timeout });
          await expect(page.getByTestId('count-running')).toHaveCount(0);
        });
      });

      await t.test('admin navigation paints the target skeleton immediately, then warms and revalidates without duplicates', async () => {
        const admin = await api.login(fixtures.admin.id, fixtures.admin.password);
        await withPage(browser, service.origin, admin, async page => {
          const sidebar = page.getByTestId('workspace-sidebar');
          const skeleton = page.getByTestId('team-view-skeleton');
          const memberRow = page.locator('[aria-label="成员列表"] tr').filter({ hasText: '切页基准管理员' });
          await page.goto(service.origin);
          await expect(page.getByRole('heading', { name: overviewHeading, exact: true })).toBeVisible();
          await expect(sidebar).toHaveAttribute('data-badges-ready', 'true');

          const cold = await holdAdminPage(page, '/team/admin/users');
          try {
            await sidebar.locator('a[href="/team/admin/users"]').click();
            await expect(skeleton).toBeVisible({ timeout: 100 });
            await expect(skeleton).toHaveAttribute('data-view', 'members');
            await expect(skeleton.getByTestId('page-toolbar-title')).toHaveText('成员与账号');
            assert.equal(await page.getByRole('heading', { name: overviewHeading, exact: true }).count(), 0);
            assert.equal(await cold.arrived, 200);
          } finally {
            await cold.release();
          }
          await page.waitForURL(service.origin + '/team/admin/users');
          await expect(memberRow).toBeVisible();
          await expect(skeleton).toHaveCount(0);

          await sidebar.getByRole('link', { name: '运行总览', exact: true }).click();
          await expect(page.getByRole('heading', { name: overviewHeading, exact: true })).toBeVisible();
          let memberReads = 0;
          const countMemberReads = request => {
            if (new URL(request.url()).pathname === '/api/team/members') memberReads++;
          };
          page.on('request', countMemberReads);
          const warm = await holdAdminPage(page, '/team/admin/users');
          try {
            await sidebar.locator('a[href="/team/admin/users"]').click();
            await expect(memberRow).toBeVisible({ timeout: 100 });
            await expect(skeleton).toHaveCount(0);
            assert.equal(await warm.arrived, 200);
          } finally {
            await warm.release();
            page.off('request', countMemberReads);
          }
          await page.waitForURL(service.origin + '/team/admin/users');
          await sleep(300);
          assert.equal(memberReads, 0, 'a cached view confirmed by the current RSC must not repeat member reads');

          await api.createEmployee(admin, {
            employeeId: 'speed-cache-writeback', displayName: '缓存回写成员', role: 'employee',
          });
          const search = page.getByPlaceholder('姓名 / 工号');
          await search.fill('缓存回写成员');
          const fullRefresh = page.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === '/api/team/members' && !url.searchParams.has('search');
          });
          await search.fill('');
          assert.equal((await fullRefresh).status(), 200);
          const writtenMember = page.getByRole('row').filter({ hasText: '缓存回写成员' });
          await expect(writtenMember).toBeVisible();
          await sidebar.getByRole('link', { name: '运行总览', exact: true }).click();
          await expect(page.getByRole('heading', { name: overviewHeading, exact: true })).toBeVisible();

          const cachedWriteback = await holdAdminPage(page, '/team/admin/users');
          try {
            await sidebar.locator('a[href="/team/admin/users"]').click();
            await expect(writtenMember).toBeVisible({ timeout: 100 });
            await expect(skeleton).toHaveCount(0);
            assert.equal(await cachedWriteback.arrived, 200);
          } finally {
            await cachedWriteback.release();
          }
          await page.waitForURL(service.origin + '/team/admin/users');

          await page.addInitScript(() => {
            window.__teamAdminSkeletonSeen = false;
            const mark = () => {
              if (document.querySelector('[data-testid="team-view-skeleton"]')) window.__teamAdminSkeletonSeen = true;
            };
            new MutationObserver(mark).observe(document, { subtree: true, childList: true });
            mark();
          });
          await page.goto(service.origin + '/team/admin/users');
          await expect(memberRow).toBeVisible();
          assert.equal(await page.evaluate(() => window.__teamAdminSkeletonSeen), false,
            'cold server-rendered admin first paint must never flash a client skeleton');

          const usageSkeleton = await holdAdminPage(page, '/usage');
          try {
            await sidebar.locator('a[href="/usage"]').click();
            await expect(skeleton).toBeVisible({ timeout: 100 });
            await expect(skeleton).toHaveAttribute('data-view', 'usage');
            await expect(skeleton.getByTestId('page-toolbar-title')).toHaveText('团队用量');
            assert.equal(await usageSkeleton.arrived, 200);
          } finally {
            await usageSkeleton.release();
          }
          await page.waitForURL(service.origin + '/usage');
          await expect(page.locator('[aria-label="我的额度"]')).toBeVisible();
        });
      });

      await t.test('switching an already visited step before the warm RSC commits preserves browser Back', async () => {
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const project = '/projects/' + fixtures.a.id;
          const space = page.locator('main section').getByRole('heading', { name: projectsHeading, exact: true });
          const projectLink = page.locator('a[href=' + JSON.stringify(project) + ']').first();
          const panel = (name) => page.getByRole('tab', { name, exact: true });
          const title = page.getByRole('heading', { name: fixtures.a.name, exact: true });
          await page.goto(service.origin + '/projects');
          await projectLink.click();
          await expect(title).toBeVisible();
          await panel('分镜').click();
          await expect(panel('分镜')).toHaveAttribute('aria-selected', 'true');
          await panel('场景图').click();
          await expect(panel('场景图')).toHaveAttribute('aria-selected', 'true');
          await page.getByRole('button', { name: '返回', exact: true }).click();
          await page.waitForURL(service.origin + '/projects');
          await expect(space).toBeVisible();

          const responseHeld = Promise.withResolvers();
          const release = Promise.withResolvers();
          const matcher = url => url.pathname === project;
          const hold = async route => {
            const request = route.request();
            if (request.headers().rsc !== '1') return route.fallback();
            const response = await route.fetch({ maxRedirects: 0 });
            const body = await response.body();
            responseHeld.resolve(response.status());
            await release.promise;
            await route.fulfill({ response, body }).catch(() => undefined);
          };
          await page.route(matcher, hold);
          try {
            await projectLink.click();
            await expect(title).toBeVisible();
            assert.equal(await Promise.race([responseHeld.promise, sleep(timeout, null, { ref: false })]), 200);
            assert.equal(new URL(page.url()).pathname, '/projects');
            await panel('分镜').click();
            await expect(panel('分镜')).toHaveAttribute('aria-selected', 'true');
          } finally {
            release.resolve();
            await page.unroute(matcher, hold);
          }
          await page.waitForURL(url => url.pathname === project && url.searchParams.get('tab') === 'storyboard');
          await page.goBack();
          await page.waitForURL(service.origin + project);
          await expect(panel('场景图')).toHaveAttribute('aria-selected', 'true');
          await page.goBack();
          await page.waitForURL(service.origin + '/projects');
          await expect(space).toBeVisible();
          await page.goForward();
          await page.waitForURL(service.origin + project);
          await expect(panel('场景图')).toHaveAttribute('aria-selected', 'true');
          await page.goForward();
          await page.waitForURL(url => url.pathname === project && url.searchParams.get('tab') === 'storyboard');
          await expect(panel('分镜')).toHaveAttribute('aria-selected', 'true');
        });
      });

      await t.test('a slow warm bundle on a paused project updates progress before light polling resumes', async () => {
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const project = '/projects/' + fixtures.a.id;
          let bundles = 0;
          let polls = 0;
          await page.route(url => url.pathname === '/api' + project, async route => {
            if (new URL(route.request().url()).searchParams.get('include') !== 'workbench') {
              polls++;
              return route.fallback();
            }
            const sequence = ++bundles;
            const response = await route.fetch();
            const json = await response.json();
            json.queueStatus = 'paused';
            json.workbenchProgress.shotSets = sequence === 1 ? 1 : 7;
            if (sequence === 2) await sleep(3200);
            await route.fulfill({ response, json });
          });
          await page.route(url => url.pathname === '/api' + project + '/run',
            route => route.fulfill({ json: { queueStatus: 'paused' } }));
          await page.goto(service.origin + '/projects');
          const card = page.locator('a[href=' + JSON.stringify(project) + ']').first();
          const step = page.getByRole('tab', { name: /分镜/ });
          await card.click();
          await expect(step).toContainText('1');
          await page.getByRole('button', { name: '返回', exact: true }).click();
          await page.waitForURL(service.origin + '/projects');
          await card.click();
          await expect(step).toContainText('7', { timeout });
          const before = polls;
          await expect.poll(() => polls, { timeout }).toBeGreaterThan(before);
          assert.equal(bundles, 2);
        });
      });

      await t.test('reactivating storyboard drops a project removed by another session', async () => {
        const admin = await api.login(fixtures.admin.id, fixtures.admin.password);
        const project = await api.createProject(fixtures.employeeSession, {
          providerId: fixtures.provider.id, productCode: 'SPEED-REVOKED', editorName: '切页基准员工',
        });
        const path = '/projects/' + project.id;
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          await page.goto(service.origin + path);
          const shots = page.getByRole('tab', { name: '分镜', exact: true });
          const readsShots = res => new URL(res.url()).pathname === '/api' + path + '/shot-sets';
          await Promise.all([page.waitForResponse(res => readsShots(res) && res.ok()), shots.click()]);
          await page.getByRole('tab', { name: '场景图', exact: true }).click();
          await api.json(admin, '/api' + path, 'DELETE');
          await Promise.all([page.waitForResponse(res => readsShots(res) && [403, 404].includes(res.status())), shots.click()]);
          await page.waitForURL(service.origin + '/');
          await expect(shots).toHaveCount(0);
        });
      });

      await t.test('warm navigation shows a project restored by an administrator', async () => {
        const admin = await api.login(fixtures.admin.id, fixtures.admin.password);
        const project = await api.createProject(fixtures.employeeSession, {
          providerId: fixtures.provider.id, productCode: 'SPEED-RESTORED', editorName: '切页基准员工',
        });
        const path = '/projects/' + project.id;
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const sidebar = page.getByTestId('workspace-sidebar');
          const card = page.locator('a[href=' + JSON.stringify(path) + ']').first();
          await page.goto(service.origin + '/projects');
          await expect(sidebar).toHaveAttribute('data-badges-ready', 'true');
          await expect(card).toBeVisible();
          assert.equal(await page.evaluate(async path => (await fetch('/api' + path, { method: 'DELETE' })).status, path), 200);
          await expect(card).toHaveCount(0);
          await api.json(admin, '/api/team/recycle-bin/restore', 'POST', { resourceType: 'project', resourceId: project.id });
          await sidebar.getByRole('link', { name: '工作台', exact: true }).click();
          await page.waitForURL(service.origin + '/');
          await sidebar.locator('a[href="/projects"]').click();
          await page.waitForURL(service.origin + '/projects');
          await expect(card).toBeVisible();
        });
      });

      await t.test('hidden batch panels pause polling and resume the same asset proxy task', async () => {
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const task = 'asset-proxy-review';
          let submissions = 0;
          let polls = 0;
          await page.route('**/api/batch-production/assets/*/proxies?*', route => {
            submissions++;
            return route.fulfill({ json: { requested: [{ taskId: task + submissions, requestId: 'asset-proxy-request-' + submissions }] } });
          });
          const release = Promise.withResolvers();
          let slowPolls = 0;
          await page.route(url => url.pathname === '/api/batch-production/tasks/' + task + '1', async route => {
            slowPolls++;
            await release.promise;
            await route.fulfill({ json: { status: 'running' } }).catch(() => undefined);
          });
          await page.route(url => url.pathname === '/api/batch-production/tasks/' + task + '2', route => {
            polls++;
            return route.fulfill({ json: { status: 'running' } });
          });
          await page.goto(service.origin + '/projects/' + fixtures.a.id + '?tab=final-edit');
          await page.getByRole('tab', { name: '批量生产', exact: true }).click();
          const generate = page.getByRole('button', { name: '生成低清代理', exact: true });
          try {
            await generate.first().click();
            await expect.poll(() => slowPolls).toBe(1);
            await generate.first().click();
            await expect.poll(() => polls, { timeout }).toBeGreaterThan(1);
            assert.equal(slowPolls, 1, 'never poll a running request twice');
            await page.getByRole('tab', { name: '场景图', exact: true }).click();
          } finally {
            release.resolve();
          }
          const hiddenPolls = polls;
          await sleep(2600);
          assert.equal(polls, hiddenPolls);
          assert.equal(slowPolls, 1);
          await page.getByRole('tab', { name: '混剪', exact: true }).click();
          await expect.poll(() => polls).toBeGreaterThan(hiddenPolls);
          assert.equal(submissions, 2);
        });
      });

      await t.test('explicit mixcut groups retain their address across a failed lookup and retry', async () => {
        const { groupId, shotSetA } = fixtures.mixcut;
        assert.ok(groupId && shotSetA);
        await withPage(browser, service.origin, fixtures.employeeSession, async page => {
          const project = '/projects/' + fixtures.a.id;
          let groupRead = 0;
          const contexts = [];
          page.on('request', req => {
            const url = new URL(req.url());
            if (url.pathname === '/api' + project + '/final-edit/context'
              && url.searchParams.get('prefetch') !== '1') {
              contexts.push(url.searchParams.get('shotSetId'));
            }
          });
          await page.route(url => url.pathname === '/api' + project + '/final-edit/groups', route => {
            if (new URL(route.request().url()).searchParams.get('prefetch') === '1') return route.fallback();
            groupRead++;
            if (groupRead === 1) return route.fulfill({ status: 503, json: { error: '成片组暂不可用' } });
            if (groupRead === 2) return route.fulfill({ json: { groups: [] } });
            return route.fallback();
          });
          await page.goto(service.origin + project + '?tab=final-edit&filmGroup=' + groupId);
          const retry = page.getByRole('button', { name: '重新读取分镜组' });
          await expect(retry).toBeVisible();
          assert.ok(contexts.every(id => id === shotSetA),
            `only the explicitly addressed shot set may be read before a failed group lookup resolves: ${JSON.stringify(contexts)}`);
          assert.equal(new URL(page.url()).searchParams.get('filmGroup'), groupId);
          await retry.click();
          await expect(page.locator('[data-mixcut-shot-set-id=' + JSON.stringify(shotSetA) + ']').first()).toBeVisible();
          assert.ok(contexts.length && contexts.every(id => id === shotSetA));
          assert.equal(new URL(page.url()).searchParams.get('filmGroup'), groupId);
          const shotSetB = fixtures.mixcut.shotSetB;
          await page.getByLabel('切换图片与视频分组').selectOption(shotSetB);
          await expect(page.locator('[data-mixcut-shot-set-id=' + JSON.stringify(shotSetB) + ']').first()).toBeVisible();
          // The previous group stays the committed address until a different target is verified.
          groupRead = 0;
          await page.evaluate(group => window.history.pushState(null, '', '?tab=final-edit&filmGroup=' + group), groupId);
          await expect(retry).toBeVisible();
          assert.equal(new URL(page.url()).searchParams.get('filmShotSet'), shotSetB);
          const beforeReturn = contexts.length;
          await page.getByRole('button', { name: '继续编辑原分镜组' }).click();
          await expect(retry).toHaveCount(0);
          assert.equal(groupRead, 1);
          assert.equal(contexts.length, beforeReturn);
          groupRead = 0;
          await page.evaluate(group => window.history.pushState(null, '', '?tab=final-edit&filmGroup=' + group), groupId);
          await expect(retry).toBeVisible();
          await retry.click();
          await expect(page.locator('[data-mixcut-shot-set-id=' + JSON.stringify(shotSetA) + ']').first()).toBeVisible();
          assert.equal(new URL(page.url()).searchParams.get('filmGroup'), groupId);
        });
      });

      await t.test('a task submission refreshes badges and leaves a warm project list available during its new RSC', async () => {
        const employee = fixtures.employeeSession;
        const project = '/projects/' + fixtures.a.id;
        const source = await api.json(employee, '/api' + project);
        const seed = source.images.find(image => image.usage === 'scene_seed');
        assert.ok(seed);
        await withPage(browser, service.origin, employee, async page => {
          const sidebar = page.getByTestId('workspace-sidebar');
          const projects = sidebar.locator('a[href="/projects"]');
          const home = sidebar.getByRole('link', { name: '工作台', exact: true });
          const originalCard = page.locator('a[href=' + JSON.stringify(project) + ']').first();
          await page.goto(service.origin + '/projects');
          await expect(originalCard).toBeVisible();
          await expect(sidebar).toHaveAttribute('data-badges-ready', 'true');
          const start = performance.now();
          await home.click();
          await page.waitForURL(service.origin + '/');
          const created = await api.createProject(employee, {
            providerId: fixtures.provider.id, productCode: 'SPEED-AFTER-WRITE', editorName: '切页基准员工',
          });

          const [counts, submission] = await Promise.all([
            observeCounts(page),
            page.evaluate(async ({ project, id }) => {
              const response = await fetch('/api' + project + '/scene-jobs', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sceneSeedImageId: id, scenePrompt: '隔离角标验收', generationCount: 1 }),
              });
              return { status: response.status, body: await response.json() };
            }, { project, id: seed.id }),
          ]);
          assert.equal(submission.status, 200, JSON.stringify(submission.body));
          assert.equal(submission.body.jobCount, 1);
          assert.ok(performance.now() - start < 15_000);
          assert.deepEqual(counts, await api.json(employee, countsPath));
          await expectBadge(page, 'tasks', counts.tasks);

          const held = Promise.withResolvers();
          const release = Promise.withResolvers();
          const matchList = url => url.pathname === '/projects';
          const hold = async route => {
            if (route.request().headers().rsc !== '1') return route.fallback();
            const response = await route.fetch({ maxRedirects: 0 });
            const body = await response.body();
            held.resolve({ status: response.status(), stamp: route.request().headers()['x-creative-studio-route-read'] });
            await release.promise;
            await route.fulfill({ response, body }).catch(() => undefined);
          };
          await page.route(matchList, hold);
          const newCard = page.locator('a[href=' + JSON.stringify('/projects/' + created.id) + ']');
          try {
            await projects.click();
            const flight = await Promise.race([held.promise, sleep(timeout, null, { ref: false })]);
            assert.equal(flight?.status, 200);
            assert.ok(flight.stamp);
            await expect(originalCard).toBeVisible();
            await expect(newCard).toHaveCount(0);
            assert.equal(new URL(page.url()).pathname, '/');
          } finally {
            release.resolve();
            await page.unroute(matchList, hold);
          }
          await page.waitForURL(service.origin + '/projects');
          await expect(newCard).toBeVisible();
        });
      });

      await t.test('resolving an error and refreshing the administrator overview immediately change badge values', async () => {
        const admin = await api.login(fixtures.admin.id, fixtures.admin.password);
        const reportError = session => api.json(session, '/api/team/errors/report', 'POST', {
          clientEventId: randomUUID(), stage: 'client_ui', phase: 'error', code: 'ui_runtime_error',
        }, 201);
        const error = await reportError(admin);
        await withPage(browser, service.origin, admin, async page => {
          const initialRead = observeCounts(page);
          await page.goto(service.origin + '/team/errors?errorId=' + encodeURIComponent(error.errorId));
          const before = await initialRead;
          assert.ok(before.errors > 0);
          await expectBadge(page, 'errors', before.errors);
          const start = performance.now();
          const [resolved] = await Promise.all([
            observeCounts(page),
            page.getByRole('button', { name: '标记已处理', exact: true }).click(),
          ]);
          assert.equal(resolved.errors, before.errors - 1);
          await expectBadge(page, 'errors', resolved.errors);

          await page.getByTestId('workspace-sidebar').getByRole('link', { name: overviewHeading, exact: true }).click();
          await expect(page.getByRole('heading', { name: overviewHeading, exact: true })).toBeVisible();
          await reportError(fixtures.employeeSession);
          await expectBadge(page, 'errors', resolved.errors);
          const [refreshed] = await Promise.all([
            observeCounts(page),
            page.getByRole('button', { name: /^刷新(?:状态)?$/ }).click(),
          ]);
          assert.equal(refreshed.errors, resolved.errors + 1);
          await expectBadge(page, 'errors', refreshed.errors);
          assert.ok(performance.now() - start < 15_000);
        });
      });
    } finally {
      await browser.close();
    }
  });
});
