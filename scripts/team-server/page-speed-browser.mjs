import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const viewport = { width: 1536, height: 864 };
const timeout = 12_000;
const light = { viewport, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'light', serviceWorkers: 'block' };
const steps = [['scene', '场景图'], ['storyboard', '分镜'], ['script', '脚本'], ['video', '视频'], ['final-edit', '混剪']];
const marker = (selector, text, match) => ({ selector, text, match });

// Runs in the browser. A single animation frame must satisfy all target markers.
function installObserver(initial) {
  if (window.top !== window) return;
  const handoff = '__teamSpeedClick';
  const loadingText = /^(?:加载(?:中|项目|视频功能)|正在读取工作台|读取运行总览|正在读取真实分镜组和视频)[.。…]*$/;
  function visible(el, inViewport = true) {
    if (!el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const { top, right, bottom, left, width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && (!inViewport || right > 0 && bottom > 0 && left < innerWidth && top < innerHeight);
  }
  function found({ selector, text, match }) {
    return [...document.querySelectorAll(selector)].some(el => {
      if (!visible(el)) return false;
      if (text === undefined) return true;
      const value = el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text : el.innerText?.trim();
      if (match === 'contains') return value?.includes(text);
      if (match === 'number') return /^\d+$/.test(value ?? '');
      return value === text;
    });
  }
  function watch(config, start) {
    const end = start + config.timeout;
    const counts = { blankFrames: 0, spinnerFrames: 0, wrongProjectFrames: 0 };
    const startedClick = sessionStorage.getItem(handoff);
    let durationMs = null;
    function frame() {
      const now = performance.now();
      if (sessionStorage.getItem(handoff) !== startedClick) return;
      const matches = config.markers.every(found);
      const spinning = [...document.querySelectorAll('main .animate-spin, main p, [aria-busy=true]')]
        .some(el => (el.classList.contains('animate-spin') || el.getAttribute('aria-busy') === 'true' || loadingText.test(el.innerText?.trim())) && visible(el));
      const toolbar = document.querySelector('[data-testid="page-toolbar"] h1');
      const blank = !document.querySelector('main')?.innerText?.trim();
      if (blank) counts.blankFrames++;
      if (spinning) counts.spinnerFrames++;
      if (config.otherProject && location.pathname === config.path && visible(toolbar)
        && toolbar.innerText.trim() === config.otherProject) counts.wrongProjectFrames++;
      const refreshed = !config.refresh || performance.getEntriesByType('resource').some(entry => {
        const path = new URL(entry.name).pathname;
        return path.startsWith('/api/team/console/overview') && entry.startTime >= start && entry.responseStatus === 200;
      });
      if (matches && refreshed && durationMs === null) durationMs = Math.max(0, now - start);
      const images = config.cold && durationMs !== null
        ? [...document.images].filter(el => visible(el) && (el.currentSrc || el.getAttribute('src')))
        : [];
      const broken = images.some(image => image.complete && image.naturalWidth === 0);
      if (durationMs !== null && (broken || images.every(image => image.complete && image.naturalWidth > 0))) {
        sessionStorage.removeItem(handoff);
        window.__teamSpeedSample = { status: broken ? 'invalid' : 'measured', durationMs: broken ? null : durationMs,
          ...(broken ? { reason: '首屏视口可见图片加载失败' } : {}),
          imagePlacements: images.flatMap(image => {
            const url = new URL(image.currentSrc || image.src);
            if (url.origin !== location.origin) return [];
            const preview = /^(?:原始场景图|原图|候选结果|结果)$/.test(image.alt);
            const card = Boolean(image.closest('a[href^="/projects/"], tr:has(a[href^="/projects/"])'));
            return [{ path: url.pathname, thumbnail: url.searchParams.get('thumbnail'),
              placement: preview ? 'main-preview' : card ? 'project-card' : image.closest('button') ? 'thumbnail-strip' : 'other' }];
          }),
          imageCount: images.length, startEpoch: performance.timeOrigin + start,
          endEpoch: performance.timeOrigin + now, ...counts };
      } else if (now >= end) {
        sessionStorage.removeItem(handoff);
        window.__teamSpeedSample = { status: 'invalid', durationMs: null,
          reason: durationMs === null ? '目标业务标志未同帧可见' : '首屏视口内图片未全部完成',
          missing: config.markers.filter(target => !found(target)),
          location: location.pathname,
          startEpoch: performance.timeOrigin + start, endEpoch: performance.timeOrigin + now, ...counts };
      } else requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
  let clickListener;
  window.__teamSpeedFind = (markers) => markers.every(found);
  window.__teamSpeedPrepare = (config) => {
    window.__teamSpeedSample = null;
    if (clickListener) window.removeEventListener('click', clickListener, true);
    clickListener = (event) => {
      if (!event.isTrusted) return;
      if (config.refresh) performance.clearResourceTimings();
      sessionStorage.setItem(handoff, JSON.stringify({ config, startEpoch: performance.timeOrigin + event.timeStamp }));
      watch(config, event.timeStamp);
    };
    window.addEventListener('click', clickListener, { capture: true, once: true });
  };
  if (initial) watch(initial, 0);
  else if (location.protocol === 'http:') {
    const saved = JSON.parse(sessionStorage.getItem(handoff) ?? 'null');
    if (saved) watch(saved.config, saved.startEpoch - performance.timeOrigin);
  }
}

function identifyRequest(raw, kind, headers = {}) {
  const url = new URL(raw);
  const rsc = Object.entries(headers).some(([key, value]) => key.toLowerCase() === 'rsc' && value === '1');
  const prefetch = Object.entries(headers).some(([key, value]) => /prefetch/i.test(key) && value);
  const thumbnail = url.searchParams.get('thumbnail');
  const imageRole = thumbnail ? 'thumbnail' : kind === 'Image' ? 'original' : undefined;
  const parameters = {};
  for (const key of ['include', 'kind', 'limit', 'thumbnail', 'tab', 'view']) {
    if (url.searchParams.has(key)) parameters[key] = url.searchParams.get(key);
  }
  return { path: url.pathname, ...(Object.keys(parameters).length ? { parameters } : {}),
    kind: rsc || url.searchParams.has('_rsc') ? 'rsc' : kind.toLowerCase(),
    ...(imageRole ? { imageRole } : {}), ...(prefetch ? { prefetch: true } : {}) };
}

function requestPanel(request) {
  const path = request.path;
  if (/\/final-edit-groups\/[^/]+\/rework\//.test(path)) return 'rework';
  if (/\/(?:final-edit(?:-jobs|-groups)?)(?:\/|$)/.test(path)) return 'single-mixcut';
  if (path.includes('/batch-production/')) return 'batch';
  if (path.includes('/script-studio/')) return 'script';
  if (/\/video(?:-jobs|-run|s)(?:\/|$)/.test(path) || request.parameters?.view === 'video') return 'video';
  if (/\/shot-sets(?:\/|$)/.test(path)) return 'storyboard';
  if (/\/projects\/[^/]+(?:\/(?:run|workbench-progress|scene-references))?$/.test(path) && path.startsWith('/api/')) return 'project-shell';
  return undefined;
}

async function networkLog(context, page) {
  const cdp = await context.newCDPSession(page);
  const inFlight = new Map();
  const entries = [];
  cdp.on('Network.requestWillBeSent', event => {
    const previous = inFlight.get(event.requestId);
    if (previous && event.redirectResponse) {
      previous.status = event.redirectResponse.status;
      previous.transferBytes = event.redirectResponse.encodedDataLength;
      previous.endEpoch = previous.startEpoch + (event.timestamp - previous.startTimestamp) * 1000;
    }
    if (!/^https?:/i.test(event.request.url)) return;
    const entry = { ...identifyRequest(event.request.url, event.type ?? 'Other', event.request.headers),
      method: event.request.method, startEpoch: event.wallTime * 1000, startTimestamp: event.timestamp,
      chunks: [], transferBytes: null, endEpoch: null };
    inFlight.set(event.requestId, entry);
    entries.push(entry);
  });
  cdp.on('Network.responseReceived', event => {
    const entry = inFlight.get(event.requestId);
    if (entry) {
      entry.status = event.response.status;
      entry.chunks.push([entry.startEpoch + (event.timestamp - entry.startTimestamp) * 1000, event.response.encodedDataLength]);
    }
  });
  cdp.on('Network.dataReceived', event => {
    const entry = inFlight.get(event.requestId);
    if (entry) entry.chunks.push([entry.startEpoch + (event.timestamp - entry.startTimestamp) * 1000, event.encodedDataLength]);
  });
  const finish = (event, failure = false) => {
    const entry = inFlight.get(event.requestId);
    if (!entry) return;
    entry.endEpoch = entry.startEpoch + (event.timestamp - entry.startTimestamp) * 1000;
    if (failure) entry.failed = true;
    else entry.transferBytes = event.encodedDataLength;
    inFlight.delete(event.requestId);
  };
  cdp.on('Network.loadingFinished', event => finish(event));
  cdp.on('Network.loadingFailed', event => finish(event, true));
  await cdp.send('Network.enable');
  return entries;
}

function evidence(sample, entries) {
  if (sample.startEpoch === undefined) return sample;
  const started = entries.filter(entry => entry.startEpoch >= sample.startEpoch - 1 && entry.startEpoch <= sample.endEpoch);
  const requests = started.map(entry => {
    const finished = entry.endEpoch !== null && entry.endEpoch <= sample.endEpoch;
    const received = entry.chunks.reduce((total, [at, bytes]) => total + (at <= sample.endEpoch ? Math.max(0, bytes) : 0), 0);
    return { path: entry.path, kind: entry.kind, method: entry.method, status: entry.status,
      parameters: entry.parameters, prefetch: entry.prefetch, imageRole: entry.imageRole,
      failed: entry.failed, panel: requestPanel(entry), startMs: entry.startEpoch - sample.startEpoch,
      transferBytes: finished ? entry.transferBytes ?? received : received,
      ...(finished ? { endMs: entry.endEpoch - sample.startEpoch } : {}),
    };
  });
  const transferBytes = requests.reduce((total, request) => total + (request.transferBytes ?? 0), 0);
  const failedImage = sample.imageCount > 0 && requests.some(request => request.kind === 'image'
    && request.status >= 400 && sample.imagePlacements?.some(placement => placement.path === request.path));
  return { ...sample, ...(failedImage ? { status: 'invalid', durationMs: null, reason: '首屏受管图片响应失败' } : {}),
    requests, requestCount: requests.length, transferBytes,
    imageBytes: requests.filter(request => request.kind === 'image').reduce((total, request) => total + (request.transferBytes ?? 0), 0),
    routeRequests: requests.filter(request => isNavigation(request.kind) && !request.prefetch).length,
    unfinishedRequests: requests.filter(request => request.endMs === undefined).length,
  };
}

function isNavigation(kind) {
  return kind === 'rsc' || kind === 'document';
}

async function confirmDelayedRoutes(delays, target, sample) {
  const pathname = target.url.split('?', 1)[0];
  const deadline = Date.now() + 250;
  const matching = () => delays.filter(delay => delay.startedAt >= sample.startEpoch - 1 && delay.startedAt <= deadline
    && (target.refresh ? delay.path.startsWith('/api/team/console/overview') : isNavigation(delay.kind) && delay.path === pathname));
  let routes = matching();
  while (!routes.length && Date.now() < deadline) {
    await sleep(15);
    routes = matching();
  }
  // The browser has already captured the business frame and the bytes at its
  // cutoff. This bounded wait only collects proof of the deliberate hold.
  await Promise.race([Promise.all(routes.map(delay => delay.settled)), sleep(3_000, null, { ref: false })]);
  return matching().map(delay => ({
    path: delay.path, kind: delay.kind, milliseconds: delay.milliseconds, responseHeld: delay.responseHeld,
    startMs: delay.startedAt - sample.startEpoch,
    inFlightAtBusinessFrame: delay.startedAt <= sample.endEpoch && (delay.deliveredAt === null || delay.deliveredAt > sample.endEpoch),
  }));
}

async function newContext(browser, origin, state, delayMs = 0) {
  const context = await browser.newContext({ ...light, storageState: state });
  const delays = [];
  let delayDocumentAfter = 0;
  // Match the origin before sending even images, fonts and browser prefetches.
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      await route.abort('blockedbyclient');
      return;
    }
    const info = identifyRequest(request.url(), request.resourceType(), request.headers());
    const overview = url.pathname.startsWith('/api/team/console/overview');
    const document = request.isNavigationRequest() && Date.now() < delayDocumentAfter;
    if (delayMs === 0 || (info.kind !== 'rsc' && !overview && !document) || info.prefetch) {
      await route.continue();
      return;
    }
    let settle;
    const settled = new Promise(resolve => { settle = resolve; });
    const delayed = { path: info.path, kind: info.kind, startedAt: Date.now(), milliseconds: null,
      responseHeld: false, deliveredAt: null, settled };
    delays.push(delayed);
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout });
      const body = await response.body();
      const started = performance.now();
      await sleep(delayMs);
      const remaining = delayMs - (performance.now() - started);
      if (remaining > 0) await sleep(Math.ceil(remaining));
      delayed.milliseconds = performance.now() - started;
      await route.fulfill({ response, body });
      delayed.deliveredAt = Date.now();
      delayed.responseHeld = delayed.milliseconds >= delayMs;
    } catch {
      await route.abort().catch(() => undefined);
    } finally {
      settle();
    }
  });
  await context.routeWebSocket('**/*', route => route.close());
  return { context, delays, delayMs, armDocument: () => { delayDocumentAfter = Date.now() + timeout; },
    disarmDocument: () => { delayDocumentAfter = 0; } };
}

async function login(browser, origin, credentials) {
  const { context } = await newContext(browser, origin);
  try {
    const page = await context.newPage();
    await page.goto(origin + '/team/login', { waitUntil: 'networkidle', timeout });
    await page.locator('input[autocomplete="username"]').fill(credentials.id);
    await page.locator('input[autocomplete="current-password"]').fill(credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/', { timeout });
    return await context.storageState();
  } finally {
    await context.close();
  }
}

function scenes(fixtures) {
  const { a, b, oneClick } = fixtures;
  const name = (text) => marker('[data-testid="page-toolbar"] h1, h1', text);
  const href = project => '/projects/' + project.id;
  const asset = project => marker('img[alt=' + JSON.stringify(project.asset) + ']');
  const selected = (label) => marker('[aria-label="项目工作台分区"] [aria-selected=true]', label, 'contains');
  const projectMark = project => [name(project.name), asset(project)];
  const home = { id: 'employee-home', url: '/', markers: [
    marker('[data-testid="page-toolbar"] h1', '切页基准员工', 'contains'),
    marker('[data-testid="dashboard-project"] strong[title=' + JSON.stringify(a.name) + ']', a.name),
    marker('[data-testid="dashboard-project"][href^=' + JSON.stringify(href(a)) + '] img'),
  ] };
  const projects = { id: 'projects', url: '/projects', markers: [
    name('项目空间'), marker('a[href=' + JSON.stringify(href(a)) + '] [title=' + JSON.stringify(a.name) + '], a[href=' + JSON.stringify(href(a)) + '][title]', a.name),
    marker('a[href=' + JSON.stringify(href(a)) + '] img, tr:has(a[href=' + JSON.stringify(href(a)) + ']) img'),
  ] };
  const detail = { id: 'project-detail', url: href(a), path: href(a), otherProject: b.name, markers: projectMark(a) };
  const detailB = { id: 'project-b', url: href(b), path: href(b), otherProject: a.name, markers: projectMark(b) };
  const overview = { id: 'admin-overview', url: '/', markers: [
    name('运行总览'), marker('[data-testid="count-running"] strong', '', 'number'),
    marker('[data-testid="count-queued"] strong', '', 'number'),
  ] };
  const panel = {
    scene: asset(a),
    storyboard: marker('button, span, b', '真实分镜组 A'),
    script: fixtures.active
      ? marker('p', '本次模型：' + fixtures.active.script.model)
      : marker('h2, h3, label, button', '上传详情页图片'),
    video: marker('select[aria-label="选择分镜组"]', '真实分镜组 A', 'contains'),
    'final-edit': marker('[data-mixcut-shot-set-id=' + JSON.stringify(fixtures.mixcut.shotSetA) + '] #mixcut-material-heading'),
  };
  const tabs = steps.map(([id, label]) => ({ id: 'step-' + id, tab: id, label,
    url: href(a) + '?tab=' + id, path: href(a), otherProject: b.name, markers: [name(a.name), selected(label), panel[id]] }));
  const film = { id: 'one-click-redirect', url: href(oneClick), markers: [
    name('一键成片'), marker('[data-testid="page-toolbar"] small', oneClick.name),
    marker('h2', '产品素材'),
  ] };
  return { home, projects, detail, detailB, overview, tabs, film };
}

async function waitSample(page) {
  const handle = await page.waitForFunction(() => window.__teamSpeedSample, undefined, { timeout: timeout + 3_000 });
  const sample = await handle.jsonValue();
  await handle.dispose();
  return sample;
}

async function navigate(page, origin, target) {
  await page.goto(origin + target.url, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForFunction(() => window.__teamSpeedPrepare, undefined, { timeout });
  await page.waitForLoadState('load', { timeout });
  await page.waitForFunction((markers) => window.__teamSpeedFind(markers), target.markers, { timeout });
}

export async function openWarmBenchmarkWindow(browser, origin, state, delayMs, target) {
  const window = await newContext(browser, origin, state, delayMs);
  try {
    await window.context.addInitScript(installObserver, null);
    const page = await window.context.newPage();
    const entries = await networkLog(window.context, page);
    await navigate(page, origin, target);
    return { ...window, page, entries };
  } catch (error) {
    await window.context.close();
    throw error;
  }
}

export async function measureWarmClick({ page, entries, delays, delayMs, armDocument, disarmDocument }, click, target) {
  await page.evaluate((config) => window.__teamSpeedPrepare(config), { ...target, timeout });
  armDocument();
  try {
    await click.click({ timeout });
    const sample = await waitSample(page);
    assert.notEqual(sample.startEpoch, undefined);
    const measured = evidence(sample, entries);
    const routeDelays = delayMs ? await confirmDelayedRoutes(delays, target, sample) : [];
    return { ...measured, routeDelays };
  } finally {
    disarmDocument();
  }
}

function link(page, url) {
  return page.locator('a[href=' + JSON.stringify(url) + ']').first();
}

function sidebar(page, href) {
  return page.getByTestId('workspace-sidebar').locator('a[href=' + JSON.stringify(href) + ']').first();
}

function tab(page, label) {
  return page.getByRole('tablist', { name: '项目工作台分区' }).getByRole('tab', { name: label, exact: true });
}

async function attempt(action) {
  try {
    return await action();
  } catch (error) {
    return { status: 'invalid', durationMs: null, reason: String(error?.message ?? error).slice(0, 900) };
  }
}

const countStarted = (entries, paths, since) => Object.fromEntries(paths.map(path => [
  path, entries.filter(entry => entry.path === path && entry.method === 'GET' && entry.startEpoch >= since).length,
]));

async function waitPolls(entries, { paths, intervalMs }, since) {
  const deadline = Date.now() + 3 * intervalMs + 3_000;
  while (Date.now() < deadline) {
    const polled = paths.every(path => {
      const hits = entries.filter(entry => entry.path === path && entry.startEpoch >= since
        && entry.method === 'GET' && entry.status === 200 && entry.endEpoch !== null);
      return hits.length >= 2 && hits.at(-1).startEpoch - hits[0].startEpoch >= intervalMs * 0.75;
    });
    if (polled) return countStarted(entries, paths, since);
    await sleep(50);
  }
  const actual = countStarted(entries, paths, since);
  throw new Error('活跃面板未观察到两轮真实成功轮询 ' + JSON.stringify(actual));
}

async function measurePanels(browser, origin, user, fixtures, targets, add) {
  const active = fixtures.active;
  const delayWindow = async (page, entries, descriptor, visibleTab, hiddenTab, draftFor) => {
    const { paths, intervalMs } = descriptor;
    const draft = '基准未提交草稿';
    if (draftFor) await draftFor(page).fill(draft);
    const visible = await waitPolls(entries, descriptor, Date.now());
    await tab(page, hiddenTab).click({ timeout });
    await tab(page, hiddenTab).and(page.locator('[aria-selected=true]')).waitFor({ timeout });
    const hiddenAt = Date.now();
    await sleep(2 * intervalMs + 150);
    const hidden = countStarted(entries, paths, hiddenAt);
    await tab(page, visibleTab).click({ timeout });
    await tab(page, visibleTab).and(page.locator('[aria-selected=true]')).waitFor({ timeout });
    const draftAfter = draftFor ? await draftFor(page).inputValue({ timeout }) : null;
    const resumed = await waitPolls(entries, descriptor, Date.now());
    return { status: 'verified', intervalMs, hiddenWindowMs: 2 * intervalMs + 150,
      visible, hidden, resumed, ...(draftFor ? { draftBefore: draft, draftAfter, draftPreserved: draft === draftAfter } : {}) };
  };
  const open = async (id, target, action) => {
    add('panels', id, await attempt(async () => {
      const { context } = await newContext(browser, origin, user);
      try {
        await context.addInitScript(installObserver, null);
        const page = await context.newPage();
        const entries = await networkLog(context, page);
        await navigate(page, origin, target);
        return await action(page, entries);
      } finally { await context.close(); }
    }));
  };
  const getTab = id => targets.tabs.find(target => target.tab === id);
  const byPlaceholder = text => page => page.getByPlaceholder(text, { exact: true }).filter({ visible: true }).first();
  const reworkDraft = page => page.getByLabel('返工提示词', { exact: true }).filter({ visible: true }).first();
  await open('scene-shell', targets.detailB, async (page, entries) => ({
    ...await delayWindow(page, entries, active.scene, '场景图', '脚本'), requester: 'project-shell',
  }));
  await open('storyboard', getTab('storyboard'), (page, entries) =>
    delayWindow(page, entries, active.storyboard, '分镜', '场景图'));
  await open('script', getTab('script'), (page, entries) => delayWindow(page, entries, active.script, '脚本', '场景图'));
  await open('direction-keys', targets.detail, async page => {
    const compare = '[data-testid="workbench-scene"] img[alt="候选结果"]';
    const sceneImage = () => page.locator(compare).first().getAttribute('src', { timeout });
    const arrow = async () => {
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        window.__teamSpeedKey = null;
        window.addEventListener('keydown', event => { window.__teamSpeedKey = event.defaultPrevented; }, { once: true });
      });
      await page.keyboard.press('ArrowRight');
      return page.evaluate(() => window.__teamSpeedKey);
    };
    const original = await sceneImage();
    const sceneConsumes = await arrow();
    await page.waitForFunction(({ compare, original }) => document.querySelector(compare)?.getAttribute('src') !== original,
      { compare, original }, { timeout });
    const switched = await sceneImage();
    assert.equal(sceneConsumes, true, '场景候选必须真的处理方向键');
    assert.notEqual(switched, original, '场景候选必须确实前进');
    await tab(page, '脚本').click({ timeout });
    await page.getByText('本次模型：' + active.script.model, { exact: true }).waitFor({ timeout });
    const hiddenConsumes = await arrow();
    await tab(page, '场景图').click({ timeout });
    const returned = await sceneImage();
    return { status: 'verified', sceneConsumes, hiddenConsumes, selectionRetained: switched === returned };
  });
  await open('video', getTab('video'), (page, entries) =>
    delayWindow(page, entries, active.video, '视频', '场景图', byPlaceholder('运镜描述（提示词）')));
  for (const [step, url] of Object.entries(active.rework.urls)) {
    const label = steps.find(([id]) => id === step)[1];
    await open('rework-' + step, { url, markers: [marker('[data-testid="page-toolbar"] h1', fixtures.b.name),
      marker('textarea[aria-label="返工提示词"]')] }, (page, entries) =>
      delayWindow(page, entries, active.rework, label, '场景图', reworkDraft));
  }
  await open('batch', getTab('final-edit'), async (page, entries) => {
    const enter = () => page.getByRole('tab', { name: '批量生产', exact: true }).click({ timeout });
    await enter();
    await page.getByText(active.batch.name, { exact: true }).filter({ visible: true }).first().waitFor({ timeout });
    const { paths, intervalMs } = active.batch;
    const visible = await waitPolls(entries, active.batch, Date.now());
    await tab(page, '场景图').click({ timeout });
    await tab(page, '场景图').and(page.locator('[aria-selected=true]')).waitFor({ timeout });
    const hiddenAt = Date.now();
    await sleep(2 * intervalMs + 150);
    const hidden = countStarted(entries, paths, hiddenAt);
    await tab(page, '混剪').click({ timeout });
    const modeRetained = await page.getByRole('tab', { name: '批量生产', exact: true, selected: true }).count() > 0;
    if (!modeRetained) await enter();
    const resumed = await waitPolls(entries, active.batch, Date.now());
    return { status: 'verified', intervalMs, hiddenWindowMs: 2 * intervalMs + 150,
      visible, hidden, resumed, modeRetained };
  });
  const play = async (page, { media, control, playhead, switchTo, returnTo, intervalMs, start }) => {
    if (start) await start();
    else await page.locator(control).first().click({ timeout });
    try {
      await page.waitForFunction(({ media, playhead }) => {
        const el = document.querySelector(media);
        const time = playhead ? Number(document.querySelector(playhead)?.value) : el?.currentTime;
        const decodedAudio = el instanceof HTMLVideoElement ? el.webkitAudioDecodedByteCount > 0 : true;
        return Boolean(el && !el.paused && !el.muted && decodedAudio && el.volume > 0 && time > 0.3 && el.currentTime > 0.1);
      }, { media, playhead }, { timeout });
    } catch {
      const state = await page.evaluate(selector => {
        const el = document.querySelector(selector);
        return el && { path: el.currentSrc ? new URL(el.currentSrc).pathname : null, currentTime: el.currentTime,
          readyState: el.readyState, errorCode: el.error?.code, paused: el.paused, muted: el.muted,
          audioDecodedBytes: el.webkitAudioDecodedByteCount, videoDecodedBytes: el.webkitVideoDecodedByteCount };
      }, media);
      throw new Error('未观察到真实媒体播放前进 ' + JSON.stringify(state));
    }
    await page.evaluate(({ media, playhead }) => {
      window.__teamSpeedMedia = new WeakRef(document.querySelector(media));
      if (playhead) window.__teamSpeedPlayhead = new WeakRef(document.querySelector(playhead));
    }, { media, playhead });
    const playback = () => page.evaluate(() => {
      const media = window.__teamSpeedMedia?.deref();
      const head = window.__teamSpeedPlayhead?.deref();
      return { mounted: media?.isConnected ?? false, timeSec: media?.currentTime ?? null,
        playheadSec: head ? Number(head.value) : media?.currentTime ?? null,
        playing: Boolean(media && !media.paused && !media.ended),
        audible: Boolean(media && !media.paused && !media.ended && !media.muted && media.volume > 0) };
    });
    const before = await playback();
    await tab(page, switchTo).click({ timeout });
    await tab(page, switchTo).and(page.locator('[aria-selected=true]')).waitFor({ timeout });
    const immediatelyHidden = await playback();
    const hiddenWindowMs = 2 * intervalMs + 150;
    await sleep(hiddenWindowMs);
    const afterHidden = await playback();
    await tab(page, returnTo).click({ timeout });
    await tab(page, returnTo).and(page.locator('[aria-selected=true]')).waitFor({ timeout });
    await page.locator(media).first().waitFor({ state: 'attached', timeout: 1000 }).catch(() => undefined);
    const afterReturn = await page.evaluate(({ media, playhead }) => {
      const el = document.querySelector(media);
      const head = playhead && document.querySelector(playhead);
      return { mounted: Boolean(el), timeSec: el?.currentTime ?? null,
        playheadSec: head ? Number(head.value) : el?.currentTime ?? null,
        playing: Boolean(el && !el.paused && !el.ended),
        audible: Boolean(el && !el.paused && !el.ended && !el.muted && el.volume > 0) };
    }, { media, playhead });
    return { status: 'verified', hiddenWindowMs, before, immediatelyHidden, afterHidden, afterReturn };
  };
  await open('video-playback', getTab('video'), (page) =>
    play(page, { media: '.video-stage video',
      start: async () => {
        const result = page.locator('[data-testid="video-result-card"][data-job-id=' + JSON.stringify(fixtures.mixcut.videosA[0]) + '] .result-thumb');
        await result.click({ timeout });
        await page.locator('.video-stage video').waitFor({ timeout });
        const playback = await page.locator('.video-stage video').evaluate(video => ({ paused: video.paused, ended: video.ended }));
        if (playback.paused || playback.ended) await page.locator('.video-preview-shell button[title="播放"]').click({ timeout });
      },
      switchTo: '场景图', returnTo: '视频', intervalMs: active.video.intervalMs }));
  await open('mixcut-playback', { ...getTab('final-edit'), url: active.single.url }, async (page) => {
    await page.getByRole('button', { name: /预览调整/ }).click({ timeout });
    return await play(page, { media: 'main[aria-label="成片预览"] audio[src]', control: '[data-mixcut-toggle-play]',
      playhead: 'input[aria-label="播放位置"]', switchTo: '场景图', returnTo: '混剪', intervalMs: active.single.intervalMs });
  });
  try {
    await active.activateSingle();
    await open('single', { url: active.single.url, markers: [marker('[data-mixcut-shot-set-id=' + JSON.stringify(active.single.shotSetId) + ']')] }, (page, entries) =>
      delayWindow(page, entries, active.single, '混剪', '场景图'));
  } catch (error) {
    add('panels', 'single', { status: 'invalid', reason: String(error?.message ?? error).slice(0, 900) });
  }
}

export async function measureLocal({ browser, service, fixtures, sampleCount, add, delayMs, panelsOnly }) {
  const origin = service.origin;
  const targets = scenes(fixtures);
  const { home, projects, detail, detailB, overview, tabs, film } = targets;
  const employee = await login(browser, origin, fixtures.employee);
  if (panelsOnly) {
    await measurePanels(browser, origin, employee, fixtures, targets, add);
    return;
  }
  const admin = await login(browser, origin, fixtures.admin);
  const cold = async (target, state) => {
    const { context } = await newContext(browser, origin, state);
    try {
      await context.addInitScript(installObserver, { ...target, cold: true, timeout });
      const page = await context.newPage();
      const entries = await networkLog(context, page);
      const response = await page.goto(origin + target.url, { waitUntil: 'commit', timeout });
      assert.ok(response?.ok(), '首屏文档响应失败');
      const sample = await waitSample(page);
      return evidence(sample, entries);
    } finally {
      await context.close();
    }
  };
  for (const [target, state] of [[home, employee], [projects, employee], [detail, employee], [overview, admin]]) {
    // A disposable signed-in context warms the exact page before the cold-context loop.
    const warmUp = await cold(target, state);
    assert.equal(warmUp.status, 'measured', '冷首屏预热未呈现真实业务内容：' + target.id + ' ' + (warmUp.reason ?? ''));
    for (let index = 0; index < sampleCount; index++) add('cold', target.id, await attempt(() => cold(target, state)));
  }
  for (const delay of [0, delayMs]) {
    let emp;
    let mgr;
    try {
      emp = await openWarmBenchmarkWindow(browser, origin, employee, delay, home);
      mgr = await openWarmBenchmarkWindow(browser, origin, admin, delay, overview);
      const run = (window, click, target) => measureWarmClick(window, click(window.page), target);
      const toProjects = page => sidebar(page, '/projects');
      const toHome = page => sidebar(page, '/');
      const toA = page => link(page, detail.url);
      const toB = page => link(page, detailB.url);
      const toARow = page => page.getByRole('row').filter({ hasText: fixtures.a.name });
      const back = page => page.getByRole('button', { name: '返回', exact: true }).or(page.getByRole('link', { name: '返回', exact: true })).first();
      const refresh = page => page.getByRole('button', { name: /^刷新(?:状态)?$/ });
      const switchTab = target => page => tab(page, target.label);
      const warm = [
        [emp, toProjects, projects, 'home-to-projects'],
        [emp, toB, detailB, 'list-to-b'],
        [emp, back, projects, 'b-to-list'],
        [emp, toA, detail, 'b-to-a-via-list'],
        ...tabs.slice(1).concat(tabs[0]).map(target => [emp, switchTab(target), target, target.id]),
        [emp, back, projects, 'a-to-list'],
        [emp, toA, detail, 'list-to-a'],
        [emp, toHome, home, 'a-to-home'],
        [mgr, toProjects, projects, 'admin-to-projects'],
        [mgr, toHome, overview, 'return-overview'],
        [mgr, refresh, { ...overview, refresh: true }, 'refresh-overview'],
      ];
      const key = delay === 0 ? 'warm' : 'warm-200ms';
      for (const [window, click, target, id] of warm) {
        const warmed = await run(window, click, target);
        assert.equal(warmed.status, 'measured', '暖路径的目标尚未成功访问：' + id + ' ' + (warmed.reason ?? ''));
      }
      for (let index = 0; index < sampleCount; index++) {
        for (const [window, click, target, id] of warm) {
          add(key, id, await attempt(() => run(window, click, target)));
        }
        add(key, 'table-row-to-a', await attempt(async () => {
          await run(emp, toProjects, projects);
          await emp.page.getByRole('button', { name: '表格', exact: true }).click({ timeout });
          const sample = await run(emp, toARow, detail);
          await run(emp, back, projects);
          await emp.page.getByRole('button', { name: '卡片', exact: true }).click({ timeout });
          await run(emp, toHome, home);
          return sample;
        }));
        // Keep the network observers bounded across the fixed iteration loop.
        emp.entries.splice(0);
        mgr.entries.splice(0);
      }
      const redirect = await attempt(async () => {
        await run(emp, toProjects, projects);
        await link(emp.page, film.url).click({ timeout });
        await emp.page.waitForURL(url => url.pathname === '/one-click-film/' + fixtures.oneClick.id, { timeout });
        await emp.page.getByRole('heading', { name: '产品素材', exact: true }).waitFor({ timeout });
        return { status: 'verified', redirected: true };
      });
      add('routing', key + '-one-click-film', redirect);
    } finally {
      await mgr?.context.close();
      await emp?.context.close();
    }
  }
  await measurePanels(browser, origin, employee, fixtures, targets, add);
}
