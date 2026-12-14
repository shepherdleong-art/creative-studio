/**
 * 票 01：团队版场景图 / 分镜对照的轻量预览回归。
 *
 *   npm run build && node scripts/workbench-light-preview.playwright.test.mjs
 *
 * 使用隔离数据根、真实团队登录态和受控页面 API/图片响应，覆盖：
 * - 场景图、场景候选、分镜原图、分镜结果始终请求 480，浏览阶段零 1280；
 * - 放大先显示已加载的 480，再按需读取原尺寸 JPG 或旧 PNG；
 * - 冷缓存、失败重试、关闭后切素材、迟到响应、Esc 焦点回位；
 * - 图片请求继续携带团队会话 Cookie，匿名请求仍被登录页拦下。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { chromium, expect } from '@playwright/test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-light-preview-'));
const probe = net.createServer();
const port = await new Promise((resolve) => {
  probe.listen(0, '127.0.0.1', () => {
    const value = probe.address().port;
    probe.close(() => resolve(value));
  });
});
const baseUrl = `http://127.0.0.1:${port}`;
const entry = path.resolve(process.env.WORKBENCH_STANDALONE ?? '.next/standalone', 'server.js');
assert.ok(fs.existsSync(entry), '请先在当前 cwd 完成 npm run build，再运行本测试');

const env = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: '1',
  PORT: String(port),
  HOSTNAME: '127.0.0.1',
  NODE_ENV: 'production',
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: String(port),
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'workbench-light-preview-test',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: baseUrl,
  CREATIVE_STUDIO_TEAM_LOCAL_HTTP: '1',
  CREATIVE_STUDIO_CANVAS_EXECUTOR: 'disabled',
  CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0',
};

function cookiePair(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')];
  const value = values.find(Boolean);
  assert.ok(value, '认证响应必须设置 Cookie');
  return value.split(';', 1)[0];
}

async function request(session, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (session) {
    headers.set('Cookie', session.cookies.join('; '));
    headers.set('Origin', baseUrl);
    if (options.method && options.method !== 'GET') headers.set('x-csrf-token', session.csrf);
  }
  if (!headers.has('x-creative-studio-client-version')) headers.set('x-creative-studio-client-version', '0.7.1');
  if (!headers.has('x-creative-studio-client-api')) headers.set('x-creative-studio-client-api', '1');
  const { json, ...init } = options;
  if (json !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(120_000),
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
}

async function jsonRequest(session, pathname, options = {}, expected = 200) {
  const response = await request(session, pathname, options);
  const text = await response.text();
  assert.equal(response.status, expected, `${options.method ?? 'GET'} ${pathname}: ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : null;
}

async function login(employeeId, password) {
  const csrfResponse = await request(null, '/api/team/auth/csrf');
  assert.equal(csrfResponse.status, 200);
  const csrfCookie = cookiePair(csrfResponse);
  const csrf = (await csrfResponse.json()).csrfToken;
  const loginResponse = await fetch(`${baseUrl}/api/team/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: csrfCookie,
      Origin: baseUrl,
      'x-csrf-token': csrf,
    },
    body: JSON.stringify({ employeeId, password }),
  });
  assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
  return { employeeId, csrf, cookies: [csrfCookie, cookiePair(loginResponse)] };
}

async function activate(employeeId, credential, password) {
  const initial = await login(employeeId, credential);
  await jsonRequest(initial, '/api/team/auth/change-password', {
    method: 'POST',
    json: { currentPassword: credential, newPassword: password },
  });
  return login(employeeId, password);
}

async function addSessionCookies(context, session) {
  await context.addCookies(session.cookies.map((pair) => {
    const split = pair.indexOf('=');
    return { name: pair.slice(0, split), value: pair.slice(split + 1), url: baseUrl };
  }));
}

function rgbFor(value) {
  let hash = 0;
  for (const char of value) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return { r: 40 + (hash & 127), g: 40 + ((hash >>> 8) & 127), b: 40 + ((hash >>> 16) & 127) };
}

const imageCache = new Map();
async function imageBytes(pathname, tier) {
  const key = `${pathname}:${tier}`;
  if (imageCache.has(key)) return imageCache.get(key);
  const color = rgbFor(key);
  const pipeline = sharp({
    create: { width: tier === 'original' ? 72 : tier === '1280' ? 64 : 36, height: 48, channels: 3, background: color },
  });
  const result = tier === 'original' && pathname.endsWith('.png')
    ? { contentType: 'image/png', body: await pipeline.png().toBuffer() }
    : tier === 'original'
      ? { contentType: 'image/jpeg', body: await pipeline.jpeg({ quality: 82 }).toBuffer() }
      : { contentType: 'image/webp', body: await pipeline.webp({ quality: 80 }).toBuffer() };
  imageCache.set(key, result);
  return result;
}

const IMAGE_PATHS = {
  sceneSeed: '/api/images/uploads/seed-source.png',
  sceneV1: '/api/images/outputs/scene-v1.jpg',
  sceneV2: '/api/images/outputs/scene-v2.jpg',
  shot1Source: '/api/images/uploads/shot-source-1.png',
  shot1V1: '/api/images/outputs/shot-1-v1.jpg',
  shot1V2: '/api/images/outputs/shot-1-v2.jpg',
  shot2Source: '/api/images/uploads/shot-source-2.png',
  shot2V1: '/api/images/outputs/shot-2-v1.jpg',
  set2Source: '/api/images/uploads/shot-source-3.png',
};

function thumbnail(url, tier = 480) {
  return `${url}?thumbnail=${tier}`;
}

let browser;
let server;
let serverOutput = '';
try {
  const initialized = spawnSync(process.execPath, [
    path.join(process.cwd(), 'scripts', 'team-server', 'init-admin.mjs'),
    '--employee-id', '8100', '--name', '轻量预览管理员',
  ], { cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout);
  const credential = /一次性凭据.*?：\s*(\S+)/.exec(initialized.stdout)?.[1];
  assert.ok(credential, `init-admin 必须输出一次性凭据：${initialized.stdout.slice(0, 300)}`);

  server = spawn(process.execPath, [entry], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on('data', (chunk) => { serverOutput = (serverOutput + chunk).slice(-8_000); });
  }
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`隔离团队服务提前退出：${serverOutput}`);
    try {
      ready = (await fetch(`${baseUrl}/api/team/health/ready`, { signal: AbortSignal.timeout(1_000) })).ok;
    } catch { /* starting */ }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(ready, `隔离团队服务未就绪：${serverOutput}`);

  const adminPassword = 'light-preview-admin-password';
  const admin = await activate('8100', credential, adminPassword);

  const employeeCredential = await jsonRequest(admin, '/api/team/users', {
    method: 'POST',
    json: { employeeId: '8101', displayName: '轻量预览员工', role: 'employee' },
  }, 201);
  const employeePassword = 'light-preview-employee-password';
  const employee = await activate('8101', employeeCredential.credential, employeePassword);
  const provider = await jsonRequest(admin, '/api/providers', {
    method: 'POST',
    json: {
      name: '轻量预览 fixture 供应商',
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'fixture-not-a-real-key',
      model: 'gpt-image-2',
      type: 'openai-compatible',
    },
  });
  const project = await jsonRequest(employee, '/api/projects', {
    method: 'POST',
    json: {
      storeCode: 'B店', productCode: 'LIGHT-PREVIEW', productionType: 'AI种草',
      editorName: '轻量预览员工', providerId: provider.id, model: 'gpt-image-2', size: '1024x1024',
    },
  });

  const asset = (id, filename, imageUrl, role = 'output', usage = '') => ({ id, filename, imageUrl, role, usage });
  const sceneSeed = asset('light-seed', 'seed-source.png', IMAGE_PATHS.sceneSeed, 'input', 'scene_seed');
  const sceneV1 = asset('scene-v1', 'scene-v1.jpg', IMAGE_PATHS.sceneV1);
  const sceneV2 = asset('scene-v2', 'scene-v2.jpg', IMAGE_PATHS.sceneV2);
  const shot1Source = asset('shot-source-1', 'shot-source-1.png', IMAGE_PATHS.shot1Source, 'input', 'shot_source');
  const shot1V1 = asset('shot-1-v1', 'shot-1-v1.jpg', IMAGE_PATHS.shot1V1);
  const shot1V2 = asset('shot-1-v2', 'shot-1-v2.jpg', IMAGE_PATHS.shot1V2);
  const shot2Source = asset('shot-source-2', 'shot-source-2.png', IMAGE_PATHS.shot2Source, 'input', 'shot_source');
  const shot2V1 = asset('shot-2-v1', 'shot-2-v1.jpg', IMAGE_PATHS.shot2V1);
  const set2Source = asset('shot-source-3', 'shot-source-3.png', IMAGE_PATHS.set2Source, 'input', 'shot_source');

  let shot1Current = 'shot-1-v2';
  const sceneRef = { id: 'light-ref', name: '参考客厅', imageAssetId: sceneV2.id, imageFilename: sceneV2.filename };
  const projectFixture = {
    id: project.id,
    name: '轻量预览验收项目',
    productCode: 'LIGHT-PREVIEW',
    storeCode: 'B店',
    productionType: 'AI种草',
    editorName: '轻量预览员工',
    providerId: provider.id,
    model: 'gpt-image-2',
    size: '1024x1024',
    prompt: '',
    scenePrompt: '保持产品不变，替换客厅场景',
    shotPrompt: '保留产品与镜头构图',
    status: 'draft',
    concurrency: 3,
    maxAttempts: 2,
    workflowType: 'standard',
    queueStatus: 'idle',
    workbenchProgress: { sceneRefs: 1, shotSets: 2, scripts: 0, videos: 0, mixcuts: 0 },
    sceneReferences: [sceneRef],
    images: [sceneSeed, sceneV1, sceneV2, shot1Source, shot1V1, shot1V2, shot2Source, shot2V1, set2Source],
    jobs: [
      {
        id: 'scene-job-v1', inputFilename: 'seed-source.png', outputFilename: 'scene-v1.jpg',
        status: 'succeeded', inputImageId: sceneSeed.id, outputImageId: sceneV1.id,
        reviewMark: '', prompt: '客厅 A', providerId: provider.id, model: 'gpt-image-2', size: '1024x1024',
      },
      {
        id: 'scene-job-v2', inputFilename: 'seed-source.png', outputFilename: 'scene-v2.jpg',
        status: 'succeeded', inputImageId: sceneSeed.id, outputImageId: sceneV2.id,
        reviewMark: '', prompt: '客厅 B', providerId: provider.id, model: 'gpt-image-2', size: '1024x1024',
      },
    ],
    provider: { id: provider.id, name: '轻量预览 fixture 供应商', model: 'gpt-image-2' },
  };

  const sets = [
    {
      id: 'set-light-1', name: '主分镜组', shotCount: 2, generatedCount: 2, approvedCount: 0,
      sceneReferenceId: sceneRef.id,
      status: 'draft', createdAt: '2026-12-11T00:00:00Z',
    },
    {
      id: 'set-light-2', name: '第二分镜组', shotCount: 1, generatedCount: 0, approvedCount: 0,
      status: 'draft', createdAt: '2026-12-11T00:01:00Z',
    },
  ];
  const candidate = (assetValue, createdAt) => ({
    shotId: 'shot-light-1', jobId: `job-${assetValue.id}`, imageAssetId: assetValue.id,
    createdAt, filename: assetValue.filename, imageUrl: assetValue.imageUrl, jobStatus: 'succeeded',
    jobPrompt: assetValue.id, providerId: provider.id, model: 'gpt-image-2', size: '1024x1024',
  });
  function shotDetail(setId) {
    if (setId === 'set-light-2') {
      return {
        id: setId,
        status: 'draft',
        shots: [{
          id: 'shot-light-3', indexNum: 1, sourceImageId: set2Source.id,
          sourceFilename: set2Source.filename, sourceImageUrl: set2Source.imageUrl,
        }],
      };
    }
    return {
      id: 'set-light-1',
      sceneRefName: sceneRef.name, sceneRefImageUrl: sceneV2.imageUrl,
      status: 'draft',
      shots: [
        {
          id: 'shot-light-1', indexNum: 1, sourceImageId: shot1Source.id,
          sourceFilename: shot1Source.filename, sourceImageUrl: shot1Source.imageUrl,
          latestGeneratedImageId: shot1Current,
          generatedImageUrl: shot1Current === 'shot-1-v2' ? shot1V2.imageUrl : shot1V1.imageUrl,
          latestJobId: 'job-shot-light-1', jobStatus: 'succeeded', jobPrompt: '主镜头',
          referenceImageIds: JSON.stringify([sceneV1.id]),
          resultCandidates: [
            candidate(shot1V1, '2026-12-11T00:00:01Z'),
            candidate(shot1V2, '2026-12-11T00:00:02Z'),
          ],
        },
        {
          id: 'shot-light-2', indexNum: 2, sourceImageId: shot2Source.id,
          sourceFilename: shot2Source.filename, sourceImageUrl: shot2Source.imageUrl,
          latestGeneratedImageId: shot2V1.id, generatedImageUrl: shot2V1.imageUrl,
          latestJobId: 'job-shot-light-2', jobStatus: 'succeeded', jobPrompt: '第二镜头',
          resultCandidates: [{
            ...candidate(shot2V1, '2026-12-11T00:00:03Z'), shotId: 'shot-light-2', jobId: 'job-shot-light-2',
          }],
        },
      ],
    };
  }

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1536, height: 900 } });
  await addSessionCookies(context, employee);
  const page = await context.newPage();
  const pageErrors = [];
  const nativeDialogs = [];
  const imageRequests = [];
  let seedThumbRelease;
  let seedOriginalRelease;
  let sceneV2OriginalRelease;
  const seedThumbGate = new Promise((resolve) => { seedThumbRelease = resolve; });
  const seedOriginalGate = new Promise((resolve) => { seedOriginalRelease = resolve; });
  const sceneV2OriginalGate = new Promise((resolve) => { sceneV2OriginalRelease = resolve; });
  let seedThumbBlocked = true;
  let seedOriginalBlocked = true;
  let sceneV2ThumbGated = true;
  let failSceneV1Thumb = false;
  let delayRestoredOriginal = false;
  let releaseRestoredOriginal;
  const restoredOriginalGate = new Promise((resolve) => { releaseRestoredOriginal = resolve; });
  let sceneV2ThumbRelease;
  const sceneV2ThumbGate = new Promise((resolve) => { sceneV2ThumbRelease = resolve; });
  const sceneV1OriginalFailures = [
    { status: 403, contentType: 'text/plain', body: 'fixture original 403' },
    { status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>团队登录</title><p>请登录后继续</p>' },
    { status: 404, contentType: 'text/plain', body: 'fixture original 404' },
    { status: 429, contentType: 'text/plain', body: 'fixture original 429' },
    { status: 503, contentType: 'text/html', body: '<title>服务暂不可用</title><a href="/team/login">返回登录</a>' },
  ];
  let sceneV2OriginalBlocked = true;

  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('dialog', async (dialog) => {
    nativeDialogs.push(dialog.message());
    await dialog.dismiss();
  });

  await page.route('**/api/**', async (route) => {
    const requestValue = route.request();
    const url = new URL(requestValue.url());
    const pathname = url.pathname;
    const method = requestValue.method();
    const headers = await requestValue.allHeaders();
    const json = (value, status = 200) => route.fulfill({
      status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(value),
    });

    if (pathname.startsWith('/api/images/')) {
      const tier = url.searchParams.get('thumbnail') === '480'
        ? '480'
        : url.searchParams.get('thumbnail') === '1280' ? '1280' : 'original';
      imageRequests.push({ pathname, tier, cookie: headers.cookie ?? '' });
      if (tier === '480' && pathname === IMAGE_PATHS.sceneV1 && failSceneV1Thumb) {
        return route.fulfill({ status: 503, contentType: 'text/plain', body: 'fixture thumbnail 503' });
      }
      if (tier === 'original' && pathname === IMAGE_PATHS.shot1Source && delayRestoredOriginal) {
        delayRestoredOriginal = false;
        await restoredOriginalGate;
      }
      if (tier === '480' && pathname === IMAGE_PATHS.sceneSeed && seedThumbBlocked) {
        seedThumbBlocked = false;
        await seedThumbGate;
      }
      if (tier === '480' && pathname === IMAGE_PATHS.sceneV2 && sceneV2ThumbGated) {
        await sceneV2ThumbGate;
        return route.fulfill({ status: 503, contentType: 'text/plain', body: 'fixture thumbnail 503' });
      }
      if (tier === 'original' && pathname === IMAGE_PATHS.sceneSeed && seedOriginalBlocked) {
        seedOriginalBlocked = false;
        await seedOriginalGate;
      }
      if (tier === 'original' && pathname === IMAGE_PATHS.sceneV1 && sceneV1OriginalFailures.length > 0) {
        const failure = sceneV1OriginalFailures.shift();
        return route.fulfill(failure);
      }
      if (tier === 'original' && pathname === IMAGE_PATHS.sceneV2 && sceneV2OriginalBlocked) {
        sceneV2OriginalBlocked = false;
        await sceneV2OriginalGate;
      }
      const image = await imageBytes(pathname, tier);
      return route.fulfill({
        status: 200,
        contentType: image.contentType,
        headers: { 'Cache-Control': 'no-store' },
        body: image.body,
      });
    }

    if (pathname === `/api/projects/${project.id}`) return json(projectFixture);
    if (pathname === `/api/projects/${project.id}/run`) return json({ queueStatus: 'idle' });
    if (pathname === `/api/projects/${project.id}/workbench-progress`) return json(projectFixture.workbenchProgress);
    if (pathname === `/api/projects/${project.id}/scene-references`) return json(projectFixture.sceneReferences);
    if (pathname === '/api/team/models') {
      return json([{
        id: provider.id, name: provider.name, model: 'gpt-image-2', type: 'openai-compatible',
        enabled: 1, hasApiKey: true,
      }]);
    }
    if (pathname === '/api/team/auth/session') {
      return json({ authenticated: true, role: 'employee', displayName: '轻量预览员工' });
    }
    if (pathname === '/api/team/workspace-counts') return json({ tasks: 0, errors: 0 });
    if (pathname === `/api/projects/${project.id}/shot-sets`) {
      if (url.searchParams.get('include') === 'first-detail') {
        if (!sets.length) return json({ sets, initialSetId: null, initialDetail: null });
        return json({ sets, initialSetId: sets[0].id, initialDetail: shotDetail(sets[0].id) });
      }
      return json(sets);
    }
    if (pathname === '/api/shot-sets/set-light-1') {
      if (method === 'PATCH') {
        const body = requestValue.postDataJSON();
        if (body?.selectedImageAssetId === 'shot-1-v1') shot1Current = 'shot-1-v1';
        if (body?.selectedImageAssetId === 'shot-1-v2') shot1Current = 'shot-1-v2';
      }
      return json(shotDetail('set-light-1'));
    }
    if (pathname === '/api/shot-sets/set-light-2') return json(shotDetail('set-light-2'));
    return json({});
  });

  const sceneThumb = (url) => thumbnail(url, 480);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('light-preview-decode-gated') === '1') return;
    sessionStorage.setItem('light-preview-decode-gated', '1');
    const originalDecode = HTMLImageElement.prototype.decode;
    window.__decodeBlobStarted = false;
    window.__releaseDecodeBlob = null;
    window.__decodeBlobGate = new Promise((resolve) => {
      window.__releaseDecodeBlob = resolve;
    });
    HTMLImageElement.prototype.decode = function decodeWithBlobGate() {
      if (this.src.startsWith('blob:')) {
        window.__decodeBlobStarted = true;
        return window.__decodeBlobGate.then(() => originalDecode.call(this));
      }
      return originalDecode.call(this);
    };
  });

  await page.goto(`${baseUrl}/projects/${project.id}?tab=scene`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  const scenePanel = page.getByTestId('workbench-scene');
  await scenePanel.waitFor({ timeout: 90_000 });
  const seedTrigger = scenePanel.getByRole('button', { name: '放大预览：原始场景图', exact: true });
  const resultTrigger = scenePanel.getByRole('button', { name: '放大预览：候选结果', exact: true });
  await seedTrigger.waitFor({ timeout: 60_000 });
  await resultTrigger.waitFor({ timeout: 60_000 });

  // 冷缓存：缩略图响应被挡住时，主预览仍在 480 档且明确处于加载状态。
  await expect(seedTrigger).toHaveAttribute('aria-busy', 'true');
  await expect(seedTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneSeed));
  seedThumbRelease();
  await expect(seedTrigger).toHaveAttribute('aria-busy', 'false');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await page.waitForTimeout(450);
  assert.equal(
    imageRequests.filter((item) => item.tier === '1280').length,
    0,
    '团队版对照主预览浏览阶段不得请求 1280',
  );

  // 缩略图失败后，切走再切回必须恢复为成功状态，旧失败遮罩不能压过新加载。
  await page.keyboard.press('ArrowRight');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV2));
  await expect(seedTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneSeed));
  sceneV2ThumbGated = false;
  sceneV2ThumbRelease();
  await expect(resultTrigger).toHaveAttribute('data-preview-status', 'error');
  await expect(resultTrigger.getByRole('alert')).toContainText('预览加载失败');
  // A 成功、B 失败、A 再次请求失败，不能沿用首次 A 的成功状态。
  // Chromium 仍会复用同页已解码的 A。清空本次独立浏览器的缓存，保证第二次命中 503。
  const devtools = await context.newCDPSession(page);
  await devtools.send('Network.clearBrowserCache');
  await devtools.detach();
  failSceneV1Thumb = true;
  await page.keyboard.press('ArrowLeft');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await expect(resultTrigger).toHaveAttribute('data-preview-status', 'error');
  assert.equal(await resultTrigger.locator('img').evaluate((image) => image.naturalWidth), 0);
  await expect(resultTrigger.getByRole('alert')).toContainText('预览加载失败');
  failSceneV1Thumb = false;
  await page.keyboard.press('ArrowRight');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV2));
  await expect(resultTrigger).toHaveAttribute('data-preview-status', 'loaded');
  assert.equal(await resultTrigger.getByRole('alert').count(), 0, '缩略图成功恢复后失败遮罩必须消失');
  await page.keyboard.press('ArrowLeft');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await expect(resultTrigger).toHaveAttribute('data-preview-status', 'loaded');
  assert.equal(await resultTrigger.getByRole('alert').count(), 0);

  // 放大先显示已加载的 480；原图请求由打开弹窗触发。
  let seedOriginalRequests = 0;
  const countSeedOriginal = (requestValue) => {
    if (new URL(requestValue.url()).pathname === IMAGE_PATHS.sceneSeed
      && !new URL(requestValue.url()).searchParams.has('thumbnail')) seedOriginalRequests += 1;
  };
  page.on('request', countSeedOriginal);
  await seedTrigger.click();
  const seedDialog = page.getByRole('dialog', { name: '原始场景图', exact: true });
  await seedDialog.waitFor();
  const seedModalImage = seedDialog.locator('img');
  await expect(seedModalImage).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneSeed));
  assert.equal(seedOriginalRequests, 1, '弹窗打开后才请求原尺寸文件');
  seedOriginalRelease();
  await expect.poll(() => page.evaluate(() => window.__decodeBlobStarted)).toBe(true);
  await expect(seedModalImage).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneSeed));
  assert.equal(
    await seedDialog.getByRole('status').filter({ hasText: '正在读取原图' }).count(),
    1,
    '原图字节到达后仍须等待真实 decode 完成',
  );
  await page.evaluate(() => window.__releaseDecodeBlob());
  await expect(seedModalImage).toHaveAttribute('src', /^blob:/);
  await seedModalImage.evaluate((image) => image.decode());
  await page.keyboard.press('Escape');
  await seedDialog.waitFor({ state: 'detached' });
  assert.equal(await seedTrigger.evaluate((element) => element === document.activeElement), true, 'Esc 关闭后焦点回到图片');
  page.off('request', countSeedOriginal);

  // 权限失败：保留缩略图，显示权限反馈，不提供误导性的网络重试。
  await resultTrigger.click();
  const permissionDialog = page.getByRole('dialog', { name: '候选结果', exact: true });
  await permissionDialog.waitFor();
  const permissionModalImage = permissionDialog.locator('img');
  await expect(permissionModalImage).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await permissionDialog.getByRole('alert').filter({ hasText: '无权读取原图' }).waitFor({ timeout: 15_000 });
  assert.equal(await permissionDialog.getByRole('button', { name: '重试', exact: true }).count(), 0,
    '401/403 不得显示网络重试');
  await page.keyboard.press('Escape');
  await permissionDialog.waitFor({ state: 'detached' });

  // 登录 HTML 也是权限反馈，不显示误导性的网络重试。
  await resultTrigger.click();
  const loginDialog = page.getByRole('dialog', { name: '候选结果', exact: true });
  await loginDialog.waitFor();
  await loginDialog.getByRole('alert').filter({ hasText: '无权读取原图' }).waitFor({ timeout: 15_000 });
  assert.equal(await loginDialog.getByRole('button', { name: '重试', exact: true }).count(), 0,
    '登录 HTML 不得显示网络重试');
  await page.keyboard.press('Escape');
  await loginDialog.waitFor({ state: 'detached' });

  // 404/429 等非权限失败都提供弹窗内重试；重试成功后显示原图。
  await resultTrigger.click();
  const failedDialog = page.getByRole('dialog', { name: '候选结果', exact: true });
  await failedDialog.waitFor();
  const failedModalImage = failedDialog.locator('img');
  await expect(failedModalImage).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await failedDialog.getByRole('alert').filter({ hasText: '原图无法读取' }).waitFor({ timeout: 15_000 });
  const retryOriginal = failedDialog.getByRole('button', { name: '重试', exact: true });
  await retryOriginal.waitFor();
  await retryOriginal.click();
  await expect.poll(() => sceneV1OriginalFailures.length).toBe(1);
  await failedDialog.getByRole('alert').filter({ hasText: '原图加载失败' }).waitFor();
  await retryOriginal.click();
  await expect.poll(() => sceneV1OriginalFailures.length).toBe(0);
  await failedDialog.getByRole('alert').filter({ hasText: '原图加载失败' }).waitFor({ timeout: 15_000 });
  await retryOriginal.click();
  await expect(failedModalImage).toHaveAttribute('src', /^blob:/);
  await failedModalImage.evaluate((image) => image.decode());
  await page.keyboard.press('Escape');
  await failedDialog.waitFor({ state: 'detached' });

  // 关闭后切素材，再让旧请求迟到：弹窗只认当前素材。
  await page.keyboard.press('ArrowRight');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV2));
  await resultTrigger.click();
  const staleDialog = page.getByRole('dialog', { name: '候选结果', exact: true });
  await staleDialog.waitFor();
  await expect(staleDialog.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV2));
  await expect.poll(() => imageRequests.some(
    (item) => item.pathname === IMAGE_PATHS.sceneV2 && item.tier === 'original',
  )).toBe(true);
  await page.keyboard.press('Escape');
  await staleDialog.waitFor({ state: 'detached' });
  await page.keyboard.press('ArrowLeft');
  await expect(resultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.sceneV1));
  await resultTrigger.click();
  const currentDialog = page.getByRole('dialog', { name: '候选结果', exact: true });
  await currentDialog.waitFor();
  await expect(currentDialog.locator('img')).toHaveAttribute('src', /^blob:/);
  const currentOriginal = await currentDialog.locator('img').getAttribute('src');
  sceneV2OriginalRelease();
  await page.waitForTimeout(300);
  await expect(currentDialog.locator('img')).toHaveAttribute('src', currentOriginal);
  await page.keyboard.press('Escape');
  await currentDialog.waitFor({ state: 'detached' });

  // 分镜：原图与结果的两侧都固定 480，历史版本、分镜组和预取也不越档。
  const beforeStoryboard = imageRequests.length;
  await page.getByRole('tab', { name: '分镜', exact: true }).click();
  const storyboard = page.getByTestId('workbench-storyboard');
  await storyboard.waitFor({ timeout: 60_000 });
  const sourceTrigger = storyboard.getByRole('button', { name: '放大预览：原图', exact: true });
  const shotResultTrigger = storyboard.getByRole('button', { name: '放大预览：结果', exact: true });
  await sourceTrigger.waitFor({ timeout: 60_000 });
  await shotResultTrigger.waitFor({ timeout: 60_000 });
  await expect(sourceTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1Source));
  await expect(shotResultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1V2));
  await expect.poll(() => imageRequests.some(
    (item) => item.pathname === IMAGE_PATHS.shot2Source && item.tier === '480',
  )).toBe(true);

  // 底栏只导航，右侧重做仍能悬停查看底图和参考图，三处均不取原图。
  const strip = storyboard.locator('[aria-label="分镜缩略图"]');
  const secondThumb = strip.getByAltText('分镜 2', { exact: true });
  const popover = page.locator('.theme-preview-popover');
  await expect(secondThumb).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot2V1));
  await secondThumb.hover();
  await expect(popover).toHaveCount(0);
  await secondThumb.click();
  await expect(shotResultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot2V1));
  await strip.getByAltText('分镜 1', { exact: true }).click();
  await expect(shotResultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1V2));
  async function expectHover480(tile, url) {
    await expect(tile).toHaveAttribute('src', sceneThumb(url));
    await tile.hover();
    await expect(popover.locator('img')).toHaveAttribute('src', sceneThumb(url));
    await popover.locator('img').evaluate((image) => image.decode());
    await page.mouse.move(0, 0);
    await expect(popover).toHaveCount(0);
  }
  await expectHover480(storyboard.getByAltText('图1 底图', { exact: true }), IMAGE_PATHS.shot1Source);
  await expectHover480(storyboard.getByAltText(`图2 ${sceneV1.filename}`, { exact: true }), IMAGE_PATHS.sceneV1);
  await expectHover480(storyboard.getByAltText(sceneRef.name, { exact: true }), sceneV2.imageUrl);

  async function checkShotPicker(container) {
    await expectHover480(container.getByTestId('shot-pick').first().locator('img'), shot1Source.imageUrl);
    await expectHover480(container.getByAltText(sceneRef.name, { exact: true }), sceneV2.imageUrl);
  }
  await storyboard.getByRole('button', { name: '新建分镜组', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: '新建分镜组' });
  await checkShotPicker(createDialog);
  await createDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  assert.ok(imageRequests.slice(beforeStoryboard).every(({ tier }) => tier === '480'),
    '点击放大前，分镜切换、重做区及新建分镜组悬停只允许请求 480 预览');

  // 旧 PNG 原图放大仍读取实际 PNG。
  await sourceTrigger.click();
  const pngDialog = page.getByRole('dialog', { name: '原图', exact: true });
  await pngDialog.waitFor();
  await expect(pngDialog.locator('img')).toHaveAttribute('src', /^blob:/);
  await pngDialog.locator('img').evaluate((image) => image.decode());
  // 保持弹窗打开，浏览器后退隐藏分镜步骤，前进时要重新读取原图。
  const previousBlob = await pngDialog.locator('img').getAttribute('src');
  await page.goBack();
  await seedTrigger.waitFor();
  await pngDialog.waitFor({ state: 'hidden' });
  delayRestoredOriginal = true;
  await page.goForward();
  await pngDialog.waitFor();
  await expect.poll(() => delayRestoredOriginal).toBe(false);
  await expect(pngDialog.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1Source));
  await expect(pngDialog.locator('img')).toHaveAttribute('data-zoom-state', 'preview');
  releaseRestoredOriginal();
  await expect(pngDialog.locator('img')).toHaveAttribute('src', /^blob:/);
  assert.notEqual(await pngDialog.locator('img').getAttribute('src'), previousBlob);
  await pngDialog.locator('img').evaluate((image) => image.decode());
  await page.keyboard.press('Escape');
  await pngDialog.waitFor({ state: 'detached' });

  // 切分镜后继续使用两侧 480。
  await page.keyboard.press('ArrowRight');
  await expect(sourceTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot2Source));
  await expect(shotResultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot2V1));
  await page.keyboard.press('ArrowLeft');
  await expect(sourceTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1Source));

  // 切分镜组。
  await storyboard.getByRole('button', { name: /^第二分镜组/ }).first().click();
  await expect(sourceTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.set2Source));
  await storyboard.getByRole('button', { name: /^主分镜组/ }).first().click();
  await expect(sourceTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1Source));

  // 历史版本仍然只换 480；切版交互本身由既有 workbench scene/shot 回归覆盖。
  shot1Current = 'shot-1-v1';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await storyboard.waitFor({ timeout: 60_000 });
  await sourceTrigger.waitFor({ timeout: 60_000 });
  await shotResultTrigger.waitFor({ timeout: 60_000 });
  await expect(shotResultTrigger.locator('img')).toHaveAttribute('src', sceneThumb(IMAGE_PATHS.shot1V1));
  await shotResultTrigger.click();
  const jpgDialog = page.getByRole('dialog', { name: '结果', exact: true });
  await jpgDialog.waitFor();
  await expect(jpgDialog.locator('img')).toHaveAttribute('src', /^blob:/);
  await jpgDialog.locator('img').evaluate((image) => image.decode());
  await page.keyboard.press('Escape');
  await jpgDialog.waitFor({ state: 'detached' });

  // 首次建组与已有分镜组的弹窗使用不同的选图入口。
  sets.length = 0;
  projectFixture.workbenchProgress.shotSets = 0;
  const beforeOnboarding = imageRequests.length;
  await page.reload({ waitUntil: 'domcontentloaded' });
  const builder = storyboard.getByTestId('storyboard-inline-builder');
  await builder.waitFor();
  await expectHover480(storyboard.getByAltText(shot1Source.filename, { exact: true }).first(), shot1Source.imageUrl);
  await checkShotPicker(builder);
  assert.ok(imageRequests.slice(beforeOnboarding).every(({ tier }) => tier === '480'),
    '首次建组的原始分镜、镜头排序和场景参考图悬停只允许请求 480 预览');

  assert.equal(
    imageRequests.filter((item) => item.tier === '1280').length,
    0,
    '场景图、分镜、切换和历史版本都不产生 1280 派生请求',
  );
  const sessionCookieName = employee.cookies.at(-1)?.split('=', 1)[0];
  assert.ok(sessionCookieName, '团队会话必须有 Cookie');
  assert.equal(
    imageRequests.every((item) => item.cookie.includes(`${sessionCookieName}=`)),
    true,
    '所有缩略图和原图请求都必须携带团队会话',
  );
  assert.deepEqual(pageErrors, [], '页面不应出现运行时异常');
  assert.deepEqual(nativeDialogs, [], '不应出现原生对话框');

  // 没有团队会话的同源请求必须仍回到登录页。
  const anonymous = await browser.newContext({ locale: 'zh-CN' });
  try {
    const anonymousPage = await anonymous.newPage();
    await anonymousPage.goto(`${baseUrl}/projects/${project.id}?tab=scene`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await expect.poll(() => new URL(anonymousPage.url()).pathname).toBe('/team/login');
  } finally {
    await anonymous.close();
  }

  await context.close();
  console.log('team workbench light preview browser tests passed');
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    } else {
      server.kill('SIGTERM');
    }
    await exited;
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 交给系统清理 */ }
}
