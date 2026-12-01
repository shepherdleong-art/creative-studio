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

test('team warm views preserve role boundaries and click history against standalone', async t => {
  await withLocalService(async service => {
    const fixtures = await prepareFixtures(service, []);
    const api = createUiAcceptanceApi(service.origin);
    const browser = await chromium.launch({ headless: true });
    try {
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
          clientEventId: randomUUID(), stage: 'client_ui', code: 'speed_badge_fixture',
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
