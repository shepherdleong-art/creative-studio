// Real standalone + real Mixcut fixture.
// Run: node scripts/project-step-prefetch-and-mixcut-keepalive.playwright.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { prepareFixtures, withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const timeout = 18_000;
const projectPath = (id) => '/projects/' + encodeURIComponent(id);
const apiPath = (project, suffix = '') => '/api' + projectPath(project) + suffix;

function contextFor(browser, origin, session, javaScriptEnabled = true) {
  return browser.newContext({
    javaScriptEnabled,
    serviceWorkers: 'block',
    viewport: { width: 1536, height: 864 },
  }).then(async (context) => {
    await context.addCookies(session.cookies.map((cookie) => {
      const separator = cookie.indexOf('=');
      return { url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1) };
    }));
    await context.route('**/*', (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort('blockedbyclient'));
    return context;
  });
}

function trackPageErrors(page) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function instrumentPage(page, { accelerateMixcutRefresh = false, holdIdle = false } = {}) {
  await page.addInitScript(({ accelerateMixcutRefresh: accelerate, holdIdle: hold }) => {
    const nativePlay = HTMLMediaElement.prototype.play;
    window.__mediaPlayCalls = 0;
    HTMLMediaElement.prototype.play = function patchedPlay(...args) {
      window.__mediaPlayCalls += 1;
      return nativePlay.apply(this, args);
    };

    window.__preloadStages = [];
    window.__resourceTimings = [];
    window.__setIntervalDelays = [];
    const recordStages = () => {
      for (const video of document.querySelectorAll('video[data-preload-stage]')) {
        const stage = video.getAttribute('data-preload-stage');
        if (window.__preloadStages.at(-1) !== stage) window.__preloadStages.push(stage);
      }
    };
    const observeStages = () => {
      if (!document.documentElement) {
        window.setTimeout(observeStages, 0);
        return;
      }
      recordStages();
      new MutationObserver(recordStages).observe(document.documentElement, {
        attributeFilter: ['data-preload-stage'],
        childList: true,
        subtree: true,
      });
    };
    observeStages();
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'resource') continue;
        window.__resourceTimings.push({
          name: entry.name,
          initiatorType: entry.initiatorType,
          responseEnd: entry.responseEnd,
          startTime: entry.startTime,
        });
      }
    }).observe({ type: 'resource', buffered: true });

    if (hold) {
      window.__heldIdleCallbacks = [];
      window.requestIdleCallback = (callback) => {
        window.__heldIdleCallbacks.push(callback);
        return window.__heldIdleCallbacks.length;
      };
      window.cancelIdleCallback = () => undefined;
    }
    if (accelerate) {
      const nativeSetInterval = window.setInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => {
        window.__setIntervalDelays.push(delay);
        return nativeSetInterval(callback, delay === 10_000 ? 250 : delay, ...args);
      };
    }
  }, { accelerateMixcutRefresh, holdIdle });
}

function holdResponse(page, match, label) {
  const arrived = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const inFlight = new Set();
  let released = false;
  const handler = (route) => {
    if (!match(route.request())) return route.fallback();
    const request = (async () => {
      const response = await route.fetch({ maxRedirects: 0 });
      const body = await response.body();
      arrived.resolve(response);
      await gate.promise;
      await route.fulfill({ response, body }).catch(() => undefined);
    })();
    inFlight.add(request);
    return request.finally(() => inFlight.delete(request));
  };
  return page.route('**/*', handler).then(() => ({
    arrived: Promise.race([
      arrived.promise,
      sleep(timeout, null, { ref: false }).then(() => {
        throw new Error(`等待拦截的${label}未发送`);
      }),
    ]),
    release: async () => {
      if (released) return;
      released = true;
      gate.resolve();
      await page.unroute('**/*', handler);
      await Promise.allSettled(inFlight);
    },
  }));
}

function warmupKind(url) {
  const { pathname, searchParams } = new URL(url);
  if (pathname.endsWith('/shot-sets') && searchParams.get('include') === 'first-detail') return 'storyboard';
  if (pathname.endsWith('/shot-sets') && searchParams.get('include') === 'video-initial') return 'video';
  if (pathname.endsWith('/script-studio/workspace')) return 'script';
  if (pathname.endsWith('/final-edit/context') && searchParams.get('prefetch') === '1') return 'mixcut-context';
  if (pathname.endsWith('/final-edit/groups') && searchParams.get('summary') === '1'
    && searchParams.get('prefetch') === '1') return 'mixcut-summary';
  return null;
}

function trackWarmup(page) {
  const state = { active: 0, entries: [], maxActive: 0, methods: [] };
  const pending = new Map();
  page.on('request', (request) => {
    const kind = warmupKind(request.url());
    if (!kind) return;
    const entry = { kind, method: request.method(), url: request.url(), at: Date.now(), finishedAt: null };
    state.entries.push(entry);
    state.methods.push(request.method());
    pending.set(request, entry);
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
  });
  const finish = (request) => {
    const entry = pending.get(request);
    if (!entry || !pending.delete(request)) return;
    entry.finishedAt = Date.now();
    state.active -= 1;
  };
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
  return state;
}

async function openMixcutPreview(page, origin, projectId, shotSetId) {
  await page.goto(`${origin}${projectPath(projectId)}?tab=final-edit&filmShotSet=${encodeURIComponent(shotSetId)}`);
  const nav = page.getByRole('navigation', { name: '智能混剪步骤' });
  await expect(nav).toBeVisible({ timeout });
  await nav.getByRole('button', { name: /预览调整/ }).click();
  const preview = page.locator('[data-mixcut-preview-keepalive]');
  await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'true', { timeout });
  await expect(preview.locator('canvas[aria-label="封面预览"]')).toBeAttached({ timeout });
  return { nav, preview };
}

test('project step prefetch and Mixcut keepalive', { timeout: 240_000 }, async (t) => {
  await withLocalService(async (service) => {
    const fixtures = await prepareFixtures(service, []);
    const api = createUiAcceptanceApi(service.origin);
    const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
    const { a, mixcut, employeeSession, admin, provider } = fixtures;
    const groupPath = `/api/final-edit-groups/${encodeURIComponent(mixcut.groupId)}`;

    try {
      await t.test('leaving script while its workspace is in flight does not emit AbortError', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const errors = trackPageErrors(page);
          const workspaceSeen = Promise.withResolvers();
          await page.route('**/api/projects/*/script-studio/workspace', async (route) => {
            const response = await route.fetch();
            const body = await response.body();
            workspaceSeen.resolve();
            await sleep(500);
            await route.fulfill({ response, body }).catch(() => undefined);
          });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          await page.getByRole('tab', { name: '脚本', exact: true }).click();
          await Promise.race([
            workspaceSeen.promise,
            sleep(5_000, null, { ref: false }).then(() => {
              throw new Error('script workspace request was not observed');
            }),
          ]);
          await page.getByRole('tab', { name: '视频', exact: true }).click();
          await page.getByTestId('video-result-card').first().waitFor({ timeout });
          await sleep(300);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });

      await t.test('default warmup starts within 300 ms and completes before the 1.5 s click window', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          await page.route('**/api/**', async (route) => {
            const url = new URL(route.request().url());
            if (url.pathname.startsWith('/api/images/') || url.pathname.startsWith('/api/videos/')
              || url.pathname.startsWith('/api/system-fonts/')) return route.fallback();
            try {
              const response = await route.fetch();
              const body = await response.body();
              await sleep(200);
              await route.fulfill({ response, body });
            } catch {
              await route.abort().catch(() => undefined);
            }
          });
          const warmup = trackWarmup(page);
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          await page.getByTestId('workbench-scene').waitFor({ timeout });
          const sceneReadyAt = Date.now();
          await sleep(1_500);
          assert.ok(warmup.entries.length >= 5, `expected all core warmup reads: ${JSON.stringify(warmup.entries)}`);
          assert.ok(Math.min(...warmup.entries.map((entry) => entry.at)) - sceneReadyAt <= 300,
            `warmup must start within 300 ms of scene ready: ${JSON.stringify(warmup.entries)}`);
          assert.ok(warmup.maxActive <= 2, `warmup must stay within two concurrent reads: ${warmup.maxActive}`);
          const byKind = new Map(warmup.entries.map((entry) => [entry.kind, entry]));
          for (const kind of ['storyboard', 'script', 'video', 'mixcut-context', 'mixcut-summary']) {
            const entry = byKind.get(kind);
            assert.ok(entry?.finishedAt, `warmup ${kind} must finish before the click window: ${JSON.stringify(warmup.entries)}`);
            assert.ok(entry.finishedAt <= sceneReadyAt + 1_500,
              `warmup ${kind} finished too late: ${entry.finishedAt - sceneReadyAt}ms`);
          }
          assert.deepEqual([...new Set(warmup.methods)], ['GET']);
        } finally {
          await context.close();
        }
      });

      await t.test('cold storyboard, script and video each use one aggregate business read', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          await instrumentPage(page, { holdIdle: true });
          const setsPath = apiPath(a.id, '/shot-sets');
          const scriptPath = apiPath(a.id, '/script-studio');
          const reads = [];
          page.on('request', (request) => {
            const url = new URL(request.url());
            if (request.method() === 'GET' && (url.pathname === setsPath || url.pathname.startsWith('/api/shot-sets/')
              || ['/workspace', '/scripts', '/tasks', '/library'].some((resource) => url.pathname === `${scriptPath}${resource}`))) {
              reads.push(url.pathname + url.search);
            }
          });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          await expect(page.getByTestId('workbench-scene')).toBeVisible({ timeout });
          for (const [tab, expectedRead, ready] of [
            ['分镜', `${setsPath}?include=first-detail`, page.locator('[data-testid="workbench-storyboard"] figure figcaption').first()],
            ['脚本', `${scriptPath}/workspace`, page.getByRole('heading', { name: '详情页智能脚本生成', exact: true })],
            ['视频', `${setsPath}?include=video-initial`, page.getByTestId('video-result-card').first()],
          ]) {
            const loaded = page.waitForResponse((response) => {
              const url = new URL(response.url());
              return url.pathname + url.search === expectedRead && response.ok();
            }, { timeout });
            // Use the same click handler without hover or focus warming the target.
            await page.getByRole('tab', { name: tab, exact: true }).evaluate((button) => button.click());
            await (await loaded).finished();
            await expect(ready).toBeVisible({ timeout });
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          }
          assert.deepEqual(reads, [
            `${setsPath}?include=first-detail`, `${scriptPath}/workspace`, `${setsPath}?include=video-initial`,
          ]);
        } finally {
          await context.close();
        }
      });

      await t.test('PreviewStep stays mounted and goes fully quiet while hidden', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page, { accelerateMixcutRefresh: true });
          let groupReads = 0;
          const groupReadUrls = [];
          let coverReads = 0;
          let packagingMetadataReads = 0;
          let writes = 0;
          page.on('request', (request) => {
            const url = new URL(request.url());
            if (request.method() === 'GET' && url.pathname === groupPath) {
              groupReads += 1;
              groupReadUrls.push(request.url());
            }
            if (request.method() === 'GET' && url.pathname.endsWith('/cover-frame')
              && url.searchParams.get('preview') === '1') coverReads += 1;
            if (request.method() === 'GET' && url.pathname.endsWith('/packaging-preview')
              && url.searchParams.get('metadata') === '1') packagingMetadataReads += 1;
            if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && url.pathname.startsWith('/api/final-edit')) {
              writes += 1;
            }
          });

          const { nav, preview } = await openMixcutPreview(page, service.origin, a.id, mixcut.shotSetA);
          const cover = preview.locator('canvas[aria-label="封面预览"]');
          const iframe = preview.locator('iframe[data-packaging-overlay]');
          await expect(cover).toBeVisible();
          await expect(iframe).toBeAttached();
          const previewGrid = await preview.evaluate((root) => {
            const main = root.querySelector(':scope > main');
            const right = root.querySelector(':scope > aside:last-of-type');
            const stage = root.querySelector('[data-output-preset]');
            const mainBox = main?.getBoundingClientRect();
            const rightBox = right?.getBoundingClientRect();
            const stageBox = stage?.getBoundingClientRect();
            return {
              display: getComputedStyle(root).display,
              main: mainBox ? { height: mainBox.height, width: mainBox.width } : null,
              right: rightBox ? { height: rightBox.height, width: rightBox.width } : null,
              stage: stageBox ? { height: stageBox.height, width: stageBox.width } : null,
            };
          });
          assert.equal(previewGrid.display, 'contents', 'the keepalive wrapper must not create a grid item');
          assert.ok(previewGrid.main && previewGrid.main.width > 300, JSON.stringify(previewGrid));
          assert.ok(previewGrid.right && previewGrid.right.width > 200, JSON.stringify(previewGrid));
          assert.ok(previewGrid.stage && previewGrid.stage.width > 100 && previewGrid.stage.height > 100,
            JSON.stringify(previewGrid));
          await cover.evaluate((element) => { element.dataset.keepaliveMarker = 'cover'; });
          await iframe.evaluate((element) => { element.dataset.keepaliveMarker = 'packaging'; });
          const coverReadsWhenReady = coverReads;
          assert.equal(coverReadsWhenReady, 1, 'the cover image should load once');

          await sleep(700);
          const activeReads = groupReads;
          assert.ok(activeReads > 0, `the accelerated 10s asset check should run while visible; intervals=${JSON.stringify(await page.evaluate(() => window.__setIntervalDelays))} reads=${JSON.stringify(groupReadUrls)}`);

          await page.getByRole('button', { name: '播放成片' }).click();
          await page.getByRole('button', { name: '暂停' }).waitFor({ timeout });
          await sleep(1_050);
          const metadataReadsWhenReady = packagingMetadataReads;
          await nav.getByRole('button', { name: /导入素材/ }).click();
          await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'false');
          const hiddenReads = groupReads;
          const playheadBefore = await preview.locator('input[aria-label="播放位置"]').inputValue();
          await sleep(900);
          assert.equal(groupReads, hiddenReads, 'hidden preview must stop the 10s asset polling');
          assert.equal(await preview.locator('input[aria-label="播放位置"]').inputValue(), playheadBefore,
            'hidden preview must stop the playback clock');
          assert.equal(await preview.getByRole('button', { name: '暂停' }).count(), 0,
            'hidden preview must expose the paused state');
          assert.equal(await preview.locator('video, audio').evaluateAll((media) => media.every((item) => item.paused)), true,
            'hidden preview must pause every audio/video element');

          const writesBeforeShortcut = writes;
          await page.keyboard.press('Space');
          await page.keyboard.press('Delete');
          await sleep(150);
          assert.equal(writes, writesBeforeShortcut, 'hidden preview shortcuts must be unbound');

          assert.equal(await cover.getAttribute('data-keepalive-marker'), 'cover');
          assert.equal(await iframe.getAttribute('data-keepalive-marker'), 'packaging');
          assert.equal(coverReads, coverReadsWhenReady, 'hidden/reopened preview must not reload the cover image');
          assert.equal(await iframe.count(), 1, 'packaging iframe must remain mounted');

          await page.evaluate(() => {
            const root = document.querySelector('[data-mixcut-preview-keepalive]');
            window.__previewReenterMs = null;
            window.addEventListener('click', (event) => {
              const button = event.target instanceof Element ? event.target.closest('button') : null;
              if (!button || !button.textContent?.includes('预览调整') || !root) return;
              const started = performance.now();
              const observer = new MutationObserver(() => {
                if (root.getAttribute('data-mixcut-preview-active') !== 'true') return;
                window.__previewReenterMs = performance.now() - started;
                observer.disconnect();
              });
              observer.observe(root, { attributes: true, attributeFilter: ['data-mixcut-preview-active'] });
            }, { capture: true, once: true });
          });
          await nav.getByRole('button', { name: /预览调整/ }).click();
          await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'true');
          const reenterMs = await page.waitForFunction(() => window.__previewReenterMs !== null)
            .then((handle) => handle.jsonValue());
          assert.ok(reenterMs <= 50, `returning to preview must render in <=50ms (actual ${reenterMs}ms)`);
          assert.equal(await cover.getAttribute('data-keepalive-marker'), 'cover',
            'returning to preview must reuse the same cover canvas');
          assert.equal(await iframe.getAttribute('data-keepalive-marker'), 'packaging',
            'returning to preview must reuse the same packaging iframe');
          assert.equal(coverReads, coverReadsWhenReady, 'returning to preview must not reload cover media');
          assert.equal(packagingMetadataReads, metadataReadsWhenReady,
            'returning to preview must reuse loaded packaging metadata');

          await page.setViewportSize({ width: 1024, height: 720 });
          await expect(preview).toBeVisible();
          const compactGrid = await preview.evaluate((root) => {
            const main = root.querySelector(':scope > main')?.getBoundingClientRect();
            const right = root.querySelector(':scope > aside:last-of-type')?.getBoundingClientRect();
            const stage = root.querySelector('[data-output-preset]')?.getBoundingClientRect();
            return {
              mainWidth: main?.width ?? 0,
              rightWidth: right?.width ?? 0,
              stageWidth: stage?.width ?? 0,
            };
          });
          assert.ok(compactGrid.mainWidth > 150 && compactGrid.rightWidth > 150 && compactGrid.stageWidth > 120,
            `compact preview grid must keep all three columns visible: ${JSON.stringify(compactGrid)}`);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true,
            'the kept-alive preview must not overflow at 1024x720');
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });

      await t.test('video step starts static and FinalEditPreview lets cover/packaging load first', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page);
          let mediaRequests = 0;
          page.on('request', (request) => {
            if (request.resourceType() === 'media') mediaRequests += 1;
          });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=video`);
          const resultCard = page.getByTestId('video-result-card').first();
          await expect(resultCard).toBeVisible({ timeout });
          const stageVideo = page.locator('.video-stage video');
          await expect(stageVideo).toBeAttached();
          assert.equal(await stageVideo.getAttribute('preload'), 'none');
          assert.equal(await stageVideo.evaluate((video) => video.paused), true);
          const poster = await stageVideo.getAttribute('poster');
          assert.match(poster ?? '', /thumbnail=480/, 'the initial video poster must use the 480 thumbnail');
          await sleep(600);
          assert.equal(mediaRequests, 0, 'entering the video step must not start the video stream');
          assert.equal(await page.evaluate(() => window.__mediaPlayCalls), 0, 'entering the video step must not call play()');

          await resultCard.locator('.result-info').click();
          await expect.poll(() => page.evaluate(() => window.__mediaPlayCalls), { timeout }).toBeGreaterThan(0);
          await expect.poll(() => stageVideo.evaluate((video) => !video.paused), { timeout }).toBe(true);
          assert.equal(await stageVideo.getAttribute('preload'), 'auto');

          await page.goto(`${service.origin}${projectPath(a.id)}?tab=final-edit&filmShotSet=${encodeURIComponent(mixcut.shotSetA)}`);
          const nav = page.getByRole('navigation', { name: '智能混剪步骤' });
          await nav.getByRole('button', { name: /预览调整/ }).click();
          const preview = page.locator('[data-mixcut-preview-keepalive]');
          await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'true', { timeout });
          await expect.poll(() => page.evaluate(() => window.__preloadStages.includes('metadata')), { timeout }).toBe(true);
          const preloadState = await page.evaluate(() => ({
            resources: window.__resourceTimings,
            stages: window.__preloadStages,
          }));
          assert.equal(preloadState.stages[0], 'none', 'paused cover preview must start with preload=none');
          const cover = preloadState.resources.find((entry) => entry.name.includes('/cover-frame?')
            && entry.name.includes('preview=1'));
          assert.ok(cover, 'cover image resource should be observed');
          const firstVideo = preloadState.resources.find((entry) => entry.initiatorType === 'video'
            || (entry.name.includes('preview=1') && !entry.name.includes('/cover-frame?')));
          if (firstVideo) {
            assert.ok(firstVideo.startTime + 50 >= cover.responseEnd,
              'video streaming should begin only after the cover image has loaded');
          }
          await preview.getByRole('button', { name: '播放成片' }).click();
          await expect(preview.locator('video').first()).toHaveAttribute('data-preload-stage', 'auto');
          await expect.poll(() => preview.locator('video, audio').evaluateAll((media) => media.some((item) => !item.paused)), { timeout }).toBe(true);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });

      await t.test('mixcut mounts step bodies on first visit and then keeps them alive', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const errors = trackPageErrors(page);
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=final-edit&filmShotSet=${encodeURIComponent(mixcut.shotSetA)}`);
          await expect(page.locator('#mixcut-material-heading')).toBeVisible({ timeout });
          assert.equal(await page.locator('#mixcut-export-heading').count(), 0,
            'unvisited mixcut steps must not render their full bodies during first paint');

          const nav = page.getByRole('navigation', { name: '智能混剪步骤' });
          const exportButton = nav.getByRole('button', { name: /导出渲染/ });
          await expect(exportButton).toBeEnabled({ timeout });
          await exportButton.click();
          await expect(page.locator('#mixcut-export-heading')).toBeVisible({ timeout });

          await nav.getByRole('button', { name: /预览调整/ }).click();
          await expect(page.locator('[data-mixcut-preview-keepalive]'))
            .toHaveAttribute('data-mixcut-preview-active', 'true', { timeout });
          assert.equal(await page.locator('#mixcut-export-heading').count(), 1,
            'a previously visited mixcut step must stay mounted');
          await expect(page.locator('#mixcut-export-heading')).not.toBeVisible();
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });

      await t.test('mixcut context loads in parallel with the selected group detail', async () => {
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const heldDetail = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return request.method() === 'GET' && url.pathname === groupPath;
          }, '混剪成片组详情');
          try {
            const companionReads = Promise.all([
              '/final-edit/context',
              '/final-edit/groups',
              `/final-edit/shot-sets/${encodeURIComponent(mixcut.shotSetA)}/external-assets`,
            ].map((path) => page.waitForRequest((request) => request.method() === 'GET'
              && new URL(request.url()).pathname === apiPath(a.id, path), { timeout: 5_000 })));
            await page.goto(`${service.origin}${projectPath(a.id)}?tab=final-edit&filmShotSet=${encodeURIComponent(mixcut.shotSetA)}&filmGroup=${encodeURIComponent(mixcut.groupId)}`);
            assert.equal((await heldDetail.arrived).status(), 200);
            assert.equal((await companionReads).length, 3, 'the selected shot-set reads must start before group detail returns');
          } finally {
            await heldDetail.release();
          }
        } finally {
          await context.close();
        }
      });

      await t.test('idle and hover warmups are read-only, bounded, and cache-first', async () => {
        const idleContext = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await idleContext.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page);
          const detailRequests = [];
          page.on('request', (request) => {
            if (request.method() === 'GET'
              && new URL(request.url()).pathname === `/api/final-edit-groups/${encodeURIComponent(mixcut.groupId)}`) {
              detailRequests.push(request.url());
            }
          });
          const warmup = trackWarmup(page);
          const summaryResponse = page.waitForResponse((response) => warmupKind(response.url()) === 'mixcut-summary',
            { timeout: timeout + 5_000 });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          await expect(page.getByRole('tab', { name: '分镜', exact: true })).toBeVisible({ timeout });
          const response = await summaryResponse;
          assert.equal(response.status(), 200);
          await expect.poll(() => warmup.entries.length, { timeout }).toBeGreaterThanOrEqual(5);
          assert.deepEqual(warmup.entries.map((entry) => entry.kind).slice(0, 5), [
            'storyboard', 'script', 'video', 'mixcut-context', 'mixcut-summary',
          ]);
          assert.equal(warmup.maxActive, 1, 'idle warmup must use one bounded request slot');
          assert.ok(warmup.methods.every((method) => method === 'GET'), 'warmup must never send a write');
          assert.ok(warmup.entries.every((entry) => !entry.url.includes('use-mixcut')));

          const held = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return request.method() === 'GET'
              && url.pathname === apiPath(a.id, '/shot-sets')
              && url.searchParams.get('include') === 'first-detail';
          }, '分镜静默校对');
          try {
            const storyboardTab = page.getByRole('tab', { name: '分镜', exact: true });
            await page.evaluate(() => {
              window.__storyboardReadyMs = null;
              window.addEventListener('click', (event) => {
                const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
                if (!tab?.textContent?.includes('分镜')) return;
                const clickedAt = event.timeStamp;
                const observer = new MutationObserver(() => {
                  const storyboard = document.querySelector('[data-testid="workbench-storyboard"] figure figcaption');
                  if (!storyboard?.getClientRects().length) return;
                  window.__storyboardReadyMs = performance.now() - clickedAt;
                  observer.disconnect();
                });
                observer.observe(document.documentElement, { childList: true, subtree: true });
              }, { capture: true, once: true });
            });
            await storyboardTab.click();
            assert.equal((await held.arrived).status(), 200);
            const cachedStoryboardMs = await page.waitForFunction(
              () => Number.isFinite(window.__storyboardReadyMs),
            ).then((handle) => handle.jsonValue());
            assert.ok(cachedStoryboardMs <= 40,
              `cached storyboard content must paint within 40ms, actual ${cachedStoryboardMs}ms`);
            await sleep(300);
            const cachedStoryboard = await page.evaluate(() => ({
              images: [...document.querySelectorAll('main img')].map((image) => image.getAttribute('alt')),
              text: document.querySelector('main')?.textContent?.slice(0, 800) ?? '',
            }));
            assert.ok(cachedStoryboard.images.includes('原图') && cachedStoryboard.text.includes('真实分镜组 A'),
              `cached storyboard should render before revalidation completes: ${JSON.stringify(cachedStoryboard)}`);
            await expect(
              page.locator('[data-testid="workbench-storyboard"]:visible')
                .getByText('真实分镜组 A', { exact: true }).first(),
            ).toBeVisible({ timeout: 2_000 });
          } finally {
            await held.release();
          }

          const videoRevalidation = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return request.method() === 'GET'
              && url.pathname === apiPath(a.id, '/shot-sets')
              && url.searchParams.get('include') === 'video-initial';
          }, '视频聚合静默校对');
          try {
            await page.getByRole('tab', { name: '视频', exact: true }).click();
            assert.equal((await videoRevalidation.arrived).status(), 200);
            await sleep(250);
            const videoSnapshot = await page.evaluate(() => ({
              cards: document.querySelectorAll('[data-testid="video-result-card"]').length,
              text: document.querySelector('main')?.innerText?.slice(0, 1200) ?? '',
            }));
            assert.ok(videoSnapshot.cards > 0,
              `cached video aggregate must render before revalidation releases: ${JSON.stringify(videoSnapshot)}`);
            await expect(page.locator('.video-motion-card')).toHaveCount(1);
            const selector = page.getByRole('combobox', { name: '选择分镜组' });
            await selector.selectOption(mixcut.shotSetB);
            const card = page.getByTestId('video-result-card');
            await expect(card).toHaveCount(1);
            await expect(card).toHaveAttribute('data-job-id', mixcut.videoB);
            const bootstrapFinished = page.waitForResponse((result) => warmupKind(result.url()) === 'video');
            await videoRevalidation.release();
            await (await bootstrapFinished).finished();
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await expect(selector).toHaveValue(mixcut.shotSetB);
            await expect(card).toHaveAttribute('data-job-id', mixcut.videoB);
          } finally {
            await videoRevalidation.release();
          }

          const heldGroups = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return request.method() === 'GET'
              && url.pathname === apiPath(a.id, '/final-edit/groups')
              && url.searchParams.get('prefetch') !== '1';
          }, '混剪会话列表');
          try {
            const finalEditTab = page.getByRole('tab', { name: /混剪/ });
            await page.evaluate(() => {
              window.__finalEditCachedReadyMs = null;
              window.addEventListener('click', (event) => {
                const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
                if (!tab?.textContent?.includes('混剪')) return;
                const clickedAt = event.timeStamp;
                const observer = new MutationObserver(() => {
                  const heading = document.getElementById('mixcut-material-heading');
                  if (!heading?.getClientRects().length || !document.getElementById('mixcut-import-help')) return;
                  window.__finalEditCachedReadyMs = performance.now() - clickedAt;
                  observer.disconnect();
                });
                observer.observe(document.documentElement, {
                  childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'],
                });
              }, { capture: true, once: true });
            });
            await finalEditTab.click();
            assert.equal((await heldGroups.arrived).status(), 200);
            await expect(page.locator('#mixcut-material-heading')).toBeVisible({ timeout: 2_000 });
            await expect(page.getByRole('button', { name: /下一步：AI 智能创作/ })).toBeEnabled({ timeout: 2_000 });
            const cachedInteractiveMs = await page.waitForFunction(
              () => Number.isFinite(window.__finalEditCachedReadyMs),
            ).then((handle) => handle.jsonValue());
            assert.ok(cachedInteractiveMs <= 50,
              `cached final-edit material step must paint within 50ms, actual ${cachedInteractiveMs}ms`);
            const cachedSession = page.getByRole('button', { name: /切换到会话 真实组 A 脚本/ });
            await expect(cachedSession).toBeVisible({ timeout: 2_000 });
            await expect(cachedSession).toContainText('真实分镜组 A');
            const sessionLabels = await page.getByRole('button', { name: /^切换到会话 / }).evaluateAll(
              (buttons) => buttons.map((button) => button.getAttribute('aria-label')),
            );
            assert.deepEqual(sessionLabels.map((label) => Number(label.match(/版本 (\d+)$/)?.[1])),
              sessionLabels.map((_, index) => sessionLabels.length - index));
            assert.equal(detailRequests.length, 0,
              'prefetched summaries must render sessions without eagerly loading group detail');
            await cachedSession.click();
            await expect.poll(() => detailRequests.length, { timeout }).toBe(1);
          } finally {
            await heldGroups.release();
          }
          assert.deepEqual(errors, []);
        } finally {
          await idleContext.close();
        }

        const hoverContext = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await hoverContext.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page, { holdIdle: true });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          const storyboard = page.getByRole('tab', { name: '分镜', exact: true });
          await expect(storyboard).toBeVisible({ timeout });
          const hovered = page.waitForRequest((request) => {
            const url = new URL(request.url());
            return url.pathname === apiPath(a.id, '/shot-sets')
              && url.searchParams.get('include') === 'first-detail';
          }, { timeout });
          await storyboard.hover();
          const hoverRequest = await hovered;
          assert.equal(hoverRequest.method(), 'GET');
          await page.waitForResponse((response) => response.url() === hoverRequest.url() && response.ok());

          const held = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return request.method() === 'GET'
              && url.pathname === apiPath(a.id, '/shot-sets')
              && url.searchParams.get('include') === 'first-detail';
          }, '悬停预热后的分镜校对');
          try {
            await storyboard.click();
            assert.equal((await held.arrived).status(), 200);
            await sleep(300);
            const cachedStoryboard = await page.evaluate(() => ({
              images: [...document.querySelectorAll('main img')].map((image) => image.getAttribute('alt')),
              text: document.querySelector('main')?.textContent?.slice(0, 800) ?? '',
            }));
            assert.ok(cachedStoryboard.images.includes('原图') && cachedStoryboard.text.includes('真实分镜组 A'),
              `hover-warmed storyboard should render before revalidation completes: ${JSON.stringify(cachedStoryboard)}`);
            await expect(
              page.locator('[data-testid="workbench-storyboard"]:visible')
                .getByText('真实分镜组 A', { exact: true }).first(),
            ).toBeVisible({ timeout: 2_000 });
          } finally {
            await held.release();
          }

          assert.deepEqual(errors, []);
        } finally {
          await hoverContext.close();
        }
      });

      await t.test('leaving, deleting, or expiring the session aborts warmup and discards late bytes', async () => {
        const leavingContext = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await leavingContext.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page, { holdIdle: true });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          const storyboard = page.getByRole('tab', { name: '分镜', exact: true });
          await expect(storyboard).toBeVisible({ timeout });
          const held = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return url.pathname === apiPath(a.id, '/shot-sets')
              && url.searchParams.get('include') === 'first-detail';
          }, '离开项目前的分镜预热');
          await storyboard.hover();
          assert.equal((await held.arrived).status(), 200);
          await page.getByRole('button', { name: '返回', exact: true }).click();
          await page.waitForURL(service.origin + '/projects');
          await held.release();
          await sleep(300);
          assert.equal(await page.getByRole('heading', { name: a.name, exact: true }).count(), 0,
            'a late warm response must not reopen the project');
          assert.deepEqual(errors, []);
        } finally {
          await leavingContext.close();
        }

        const disposable = await api.createProject(employeeSession, {
          editorName: '预热取消员工',
          productCode: 'PREFETCH-DELETE',
          providerId: provider.id,
        });
        const deletingContext = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await deletingContext.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page, { holdIdle: true });
          await page.goto(`${service.origin}${projectPath(disposable.id)}?tab=scene`);
          const storyboard = page.getByRole('tab', { name: '分镜', exact: true });
          await expect(storyboard).toBeVisible({ timeout });
          const held = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return url.pathname === apiPath(disposable.id, '/shot-sets')
              && url.searchParams.get('include') === 'first-detail';
          }, '软删项目前的分镜预热');
          await storyboard.hover();
          assert.equal((await held.arrived).status(), 200);
          await api.json(employeeSession, '/api' + projectPath(disposable.id), 'DELETE');
          await held.release();
          await page.waitForURL(service.origin + '/', { timeout });
          assert.deepEqual(errors, []);
        } finally {
          await deletingContext.close();
        }

        const sessionContext = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await sessionContext.newPage();
          const errors = trackPageErrors(page);
          await instrumentPage(page, { holdIdle: true });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          const script = page.getByRole('tab', { name: '脚本', exact: true });
          await expect(script).toBeVisible({ timeout });
          await sessionContext.clearCookies();
          const denied = page.waitForResponse((response) => new URL(response.url()).pathname
            === apiPath(a.id, '/script-studio/workspace') && response.status() === 401, { timeout });
          await script.hover();
          assert.equal((await denied).status(), 401);
          await page.waitForURL((url) => url.pathname === '/team/login');
          assert.deepEqual(errors, []);
        } finally {
          await sessionContext.close();
        }
      });

      await t.test('returning to the same paused preview never starts passive audio requests', async () => {
        const audio = await readFile(path.join(service.root, 'storage', 'fixtures', 'mixcut-real', 'narration.wav'));
        const form = new FormData();
        form.append('files', new Blob([audio], { type: 'audio/wav' }), 'keepalive-bgm.wav');
        const imported = await api.raw(employeeSession, '/api/final-edit-bgm', { method: 'POST', body: form });
        assert.equal(imported.status, 201);
        const { firstSuccessfulTrackId: trackId } = await imported.json();
        const group = await api.json(employeeSession, groupPath);
        const variant = group.variants.find(({ id }) => id === mixcut.variantId);
        assert.ok(variant && trackId);
        await api.json(employeeSession, `/api/final-edit-variants/${variant.id}`, 'PATCH', {
          expectedRevision: variant.revision, type: 'set_bgm', trackId,
        });

        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const bgmPath = `/api/final-edit-bgm/${trackId}/file`;
          const audioReads = [];
          await page.addInitScript(() => {
            window.__previewAudioStarts = [];
            document.addEventListener('loadstart', (event) => {
              const audio = event.target;
              if (!(audio instanceof HTMLAudioElement) || !audio.currentSrc) return;
              window.__previewAudioStarts.push({ playback: audio.loop, preload: audio.preload, time: performance.now() });
            }, true);
          });
          page.on('request', (request) => {
            const { pathname } = new URL(request.url());
            if (pathname === bgmPath || pathname === `${groupPath}/narration`) audioReads.push(pathname);
          });
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=final-edit&filmShotSet=${encodeURIComponent(mixcut.shotSetA)}`);
          const nav = page.getByRole('navigation', { name: '智能混剪步骤' });
          const previewTab = nav.getByRole('button', { name: /预览调整/ });
          await expect(previewTab).toBeEnabled({ timeout });
          // Hold both readiness paths until the preview has already been hidden.
          await page.evaluate(() => {
            const nativeSetTimeout = window.setTimeout;
            window.setTimeout = (callback, delay, ...args) => {
              if (delay !== 400) return nativeSetTimeout(callback, delay, ...args);
              window.setTimeout = nativeSetTimeout;
              const timer = nativeSetTimeout(callback, 10_000, ...args);
              window.__finishPreviewPreloadDelay = () => { window.clearTimeout(timer); callback(...args); };
              return timer;
            };
          });
          const cover = await holdResponse(page, (request) => new URL(request.url()).pathname === `${groupPath}/cover-frame`, '封面预热');
          try {
            await previewTab.click();
            const preview = page.locator('[data-mixcut-preview-keepalive]');
            const bgm = preview.locator('audio[loop]');
            await expect(bgm).toHaveAttribute('preload', 'none');
            assert.equal((await cover.arrived).status(), 200);
            await page.waitForFunction(() => typeof window.__finishPreviewPreloadDelay === 'function');
            // An old build's music-card audition element also preloads on first mount.
            const musicCard = preview.getByTestId('mixcut-bgm-card');
            const audition = musicCard.locator('audio');
            if (await audition.getAttribute('preload') === 'metadata') {
              await expect.poll(() => audition.evaluate((element) => element.readyState), { timeout }).toBeGreaterThan(0);
            }
            const readsOnFirstOpen = [...audioReads];
            await nav.getByRole('button', { name: /导入素材/ }).click();
            await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'false');
            await cover.release();
            await page.evaluate(() => window.__finishPreviewPreloadDelay());
            await sleep(300);
            const readsWhileHidden = audioReads.slice(readsOnFirstOpen.length);
            const returns = [];
            for (const step of ['导入素材', '导出渲染']) {
              if (step === '导出渲染') {
                await nav.getByRole('button', { name: /导出渲染/ }).click();
                await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'false');
              }
              const readsBeforeReturn = audioReads.length;
              await previewTab.click();
              await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'true');
              await sleep(400);
              returns.push({ step, requests: audioReads.slice(readsBeforeReturn), preload: await bgm.getAttribute('preload') });
            }
            const starts = await page.evaluate(() => window.__previewAudioStarts);
            assert.ok(returns.every(({ requests }) => requests.length === 0), `returning started audio: ${JSON.stringify({ returns, readsWhileHidden, starts })}`);
            assert.deepEqual(readsWhileHidden, [], 'hiding a paused preview must not start audio');
            assert.deepEqual(readsOnFirstOpen, [], 'the audition card must wait for the user to start audio');

            const response = page.waitForResponse((item) => new URL(item.url()).pathname === bgmPath && item.ok(), { timeout });
            await preview.getByRole('button', { name: '播放成片' }).click();
            await response;
            await expect.poll(() => bgm.evaluate((element) => element.currentTime), { timeout }).toBeGreaterThan(0);
            await musicCard.getByRole('button', { name: '试听', exact: true }).click();
            await expect.poll(() => audition.evaluate((element) => element.currentTime), { timeout }).toBeGreaterThan(0);
            await expect.poll(() => bgm.evaluate((element) => element.paused), { timeout }).toBe(true);

            await nav.getByRole('button', { name: /导出渲染/ }).click();
            await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'false');
            await expect.poll(() => audition.evaluate((element) => element.paused), { timeout }).toBe(true);
            const readsAfterAudition = audioReads.length;
            await previewTab.click();
            await expect(preview).toHaveAttribute('data-mixcut-preview-active', 'true');
            await sleep(400);
            assert.equal(audioReads.length, readsAfterAudition, 'returning must not resume any interrupted audio');

            await preview.getByRole('slider', { name: '播放位置' }).press('End');
            await expect(preview.locator('video').first()).toHaveAttribute('preload', 'auto');
          } finally {
            await cover.release();
          }
        } finally {
          await context.close();
        }
      });

      await t.test('a warm free-only project shows storyboard onboarding without reading the free set', async () => {
        const projectId = fixtures.b.id;
        const free = await api.json(employeeSession, apiPath(projectId, '/free-shot-set'), 'POST');
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const reads = [];
          page.on('request', (request) => {
            if (new URL(request.url()).pathname === `/api/shot-sets/${free.id}`) reads.push(request.url());
          });
          const warm = page.waitForResponse((result) => warmupKind(result.url()) === 'storyboard');
          const nextRead = page.waitForRequest((request) => warmupKind(request.url()) === 'script');
          await page.goto(`${service.origin}${projectPath(projectId)}?tab=scene`);
          const payload = await (await warm).json();
          assert.deepEqual(payload.sets.map((set) => set.id), [free.id]);
          // Wait for the next queued step so the storyboard projection has been published.
          await nextRead;
          const held = await holdResponse(page, (request) => warmupKind(request.url()) === 'storyboard', '分镜空状态校对');
          try {
            await page.getByRole('tab', { name: '分镜', exact: true }).click();
            await held.arrived;
            await expect(page.getByTestId('workbench-storyboard')).toHaveAttribute('data-empty', 'true');
            await expect(page.getByTestId('workbench-storyboard').getByText('2. 分镜组')).toBeVisible();
            assert.deepEqual(reads, []);
          } finally {
            await held.release();
          }
        } finally {
          await context.close();
        }
      });

      await t.test('a material exclusion made on the cached first paint survives reconciliation and autosave', async () => {
        // Start with a writable manual draft alongside the fixture's ready film.
        // Its last material is already excluded and must stay that way.
        const selected = mixcut.videosA.slice(0, -1).map((id) => `module4:${id}`);
        const draft = await api.json(employeeSession, apiPath(a.id, '/final-edit/draft'), 'POST', {
          shotSetId: mixcut.shotSetA, selectedMaterialKeys: selected, editedNarrationText: '测试素材选择',
          providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1,
        }, 201);
        const context = await contextFor(browser, service.origin, employeeSession);
        try {
          const page = await context.newPage();
          const summary = page.waitForResponse((result) => warmupKind(result.url()) === 'mixcut-summary');
          await page.goto(`${service.origin}${projectPath(a.id)}?tab=scene`);
          await (await summary).finished();
          const held = await holdResponse(page, (request) => {
            const url = new URL(request.url());
            return url.pathname === apiPath(a.id, '/final-edit/groups') && !url.searchParams.has('prefetch');
          }, '混剪初始组');
          try {
            await page.getByRole('tab', { name: /混剪/ }).click();
            await held.arrived;
            const card = page.locator('[role="button"][aria-pressed]').filter({ hasText: '真实组A-素材1.mp4' });
            await expect(card).toHaveAttribute('aria-pressed', 'true');
            await card.press('Enter');
            await expect(card).toHaveAttribute('aria-pressed', 'false');
            const draftPath = `/api/final-edit-groups/${encodeURIComponent(draft.id)}`;
            const save = page.waitForResponse((result) => result.request().method() === 'PATCH'
              && new URL(result.url()).pathname === draftPath, { timeout });
            await held.release();
            const saved = await save;
            assert.ok(saved.ok(), await saved.text());
            const { view } = await saved.json();
            assert.deepEqual(view.script.selectedMaterialKeys, selected.slice(1));
            assert.equal(view.script.editedNarrationText, '测试素材选择');
            await page.reload();
            const nav = page.getByRole('navigation', { name: '智能混剪步骤' });
            await expect(nav.getByRole('button', { name: /预览调整/ })).toBeEnabled({ timeout });
            await nav.getByRole('button', { name: /导入素材/ }).click();
            await expect(card).toHaveAttribute('aria-pressed', 'false');
          } finally {
            await held.release();
          }
        } finally {
          await context.close();
        }
      });

      assert.ok(admin.password, 'fixture administrator remains available for isolation cleanup');
    } finally {
      await browser.close();
    }
  });
});
