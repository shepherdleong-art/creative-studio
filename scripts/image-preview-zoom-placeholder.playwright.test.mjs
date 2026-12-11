/**
 * 08 号票：分镜放大先显示已有预览。
 *
 *   npm run build
 *   node scripts/image-preview-zoom-placeholder.playwright.test.mjs
 *
 * 用真实生产构建 + 受控慢原图，验证：
 * - 弹窗打开时立即显示当前 1280 预览，原图解码后替换；
 * - 左右两栏、首次和再次打开；
 * - 快速切镜或关闭后旧响应不能盖到新图；
 * - 原图失败仍有预览和明确状态。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { chromium, expect } from '@playwright/test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-preview-zoom-'));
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

const server = spawn(process.execPath, [entry], {
  env: {
    ...process.env,
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    NODE_ENV: 'production',
    CREATIVE_STUDIO_DATA_ROOT: root,
    CREATIVE_STUDIO_DEPLOYMENT_MODE: 'local',
    CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOutput = '';
for (const stream of [server.stdout, server.stderr]) {
  stream.on('data', (chunk) => { serverOutput = (serverOutput + chunk).slice(-4_000); });
}

/** 96×128 纯色 PNG（夹具用；不联网、不依赖 sharp）。 */
function solidPng(rgb, width = 96, height = 128) {
  const table = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (buffer) => {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = solidPng([210, 210, 214]);
const LANDSCAPE_PNG = solidPng([80, 150, 130], 192, 96);
const PROJECT_ID = 'zoom-placeholder-project';
const SOURCE = {
  1: '/api/images/uploads/zoom-shot-1.png',
  2: '/api/images/uploads/zoom-shot-2.png',
  3: '/api/images/uploads/zoom-shot-3.png',
};
const RESULT = {
  1: '/api/images/outputs/zoom-result-1.png',
  3: '/api/images/outputs/zoom-result-3.png',
};

const project = {
  id: PROJECT_ID,
  name: '放大预览占位验收',
  productCode: 'XQ9A',
  storeCode: 'B店',
  productionType: 'AI种草',
  editorName: '验收',
  providerId: 'provider-1',
  model: 'gpt-image-2',
  size: '1024x1024',
  prompt: '',
  scenePrompt: '保持图中床的一致性不变，更换其他家具和软装布置，让卧室温馨舒适，全景图',
  shotPrompt: '保留沙发产品与镜头构图，参考图2替换客厅布置。',
  status: 'draft',
  concurrency: 3,
  maxAttempts: 2,
  images: [
    { id: 'shot-1', role: 'input', filename: 'zoom-shot-1.png', imageUrl: SOURCE[1], usage: 'shot_source' },
    { id: 'shot-2', role: 'input', filename: 'zoom-shot-2.png', imageUrl: SOURCE[2], usage: 'shot_source' },
    { id: 'shot-3', role: 'input', filename: 'zoom-shot-3.png', imageUrl: SOURCE[3], usage: 'shot_source' },
  ],
  jobs: [],
  provider: { id: 'provider-1', name: '验收供应商', model: 'gpt-image-2' },
  queueStatus: 'idle',
  workbenchProgress: { sceneRefs: 0, shotSets: 1, scripts: 0, videos: 0, mixcuts: 0 },
  sceneReferences: [],
};

const shotDetail = {
  status: 'draft',
  sceneRefName: '验收场景',
  sceneRefImageUrl: '/api/images/scene-reference.png',
  shots: [
    {
      id: 'shot-1',
      indexNum: 1,
      sourceImageId: 'shot-1',
      sourceFilename: 'zoom-shot-1.png',
      sourceImageUrl: SOURCE[1],
      latestGeneratedImageId: 'result-1',
      generatedImageUrl: RESULT[1],
      latestJobId: 'job-1',
      jobStatus: 'succeeded',
      jobPrompt: '第 1 镜：产品全景',
      resultCandidates: [{
        shotId: 'shot-1',
        jobId: 'job-1',
        imageAssetId: 'result-1',
        createdAt: '2026-12-10T00:00:00Z',
        imageUrl: RESULT[1],
        jobStatus: 'succeeded',
      }],
    },
    {
      id: 'shot-2',
      indexNum: 2,
      sourceImageId: 'shot-2',
      sourceFilename: 'zoom-shot-2.png',
      sourceImageUrl: SOURCE[2],
      latestJobId: 'job-2',
      jobStatus: 'failed',
      jobPrompt: '第 2 镜：细节',
      resultCandidates: [],
    },
    {
      id: 'shot-3',
      indexNum: 3,
      sourceImageId: 'shot-3',
      sourceFilename: 'zoom-shot-3.png',
      sourceImageUrl: SOURCE[3],
      latestGeneratedImageId: 'result-3',
      generatedImageUrl: RESULT[3],
      latestJobId: 'job-3',
      jobStatus: 'succeeded',
      jobPrompt: '第 3 镜：细节',
      resultCandidates: [{
        shotId: 'shot-3',
        jobId: 'job-3',
        imageAssetId: 'result-3',
        createdAt: '2026-12-10T00:00:00Z',
        imageUrl: RESULT[3],
        jobStatus: 'succeeded',
      }],
    },
  ],
};

const sets = [{
  id: 'set-1',
  name: '放大预览验收',
  shotCount: 3,
  generatedCount: 2,
  approvedCount: 0,
  status: 'draft',
  createdAt: '2026-12-10T00:00:00Z',
}];

let browser;
const pageErrors = [];
try {
  let ready = false;
  const readyDeadline = Date.now() + 40_000;
  while (Date.now() < readyDeadline) {
    if (server.exitCode !== null) throw new Error(`夹具服务提前退出：${serverOutput}`);
    try {
      ready = (await fetch(baseUrl, { signal: AbortSignal.timeout(1_000) })).ok;
    } catch {
      // 启动中
    }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.ok(ready, `夹具服务必须可访问：${serverOutput}`);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1536, height: 900 } });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const gates = new Map();
  const gate = (url, status = 200) => {
    const deferred = Promise.withResolvers();
    const seen = Promise.withResolvers();
    gates.set(url, { ...deferred, status, seen });
    return { ...deferred, seen: seen.promise };
  };
  const imageRequests = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const json = (value, status = 200) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(value),
    });
    if (pathname === `/api/projects/${PROJECT_ID}`) return json(project);
    if (pathname === `/api/projects/${PROJECT_ID}/run`) return json({ queueStatus: 'idle' });
    if (pathname === `/api/projects/${PROJECT_ID}/workbench-progress`) {
      return json({ sceneRefs: 0, shotSets: 1, scripts: 0, videos: 0, mixcuts: 0 });
    }
    if (pathname === `/api/projects/${PROJECT_ID}/shot-sets`) {
      if (url.searchParams.get('include') === 'first-detail') {
        return json({ sets, initialSetId: 'set-1', initialDetail: shotDetail });
      }
      return json(sets);
    }
    if (pathname === '/api/shot-sets/set-1') return json(shotDetail);
    if (pathname === '/api/team/models') {
      return json([{ id: 'provider-1', name: '验收供应商', model: 'gpt-image-2', type: 'openai', enabled: 1, hasApiKey: true }]);
    }
    if (pathname === '/api/team/auth/session') {
      return json({ authenticated: true, role: 'employee', displayName: '验收员工' });
    }
    if (pathname.startsWith('/api/images/')) {
      imageRequests.push(pathname + url.search);
      const gateEntry = url.searchParams.has('thumbnail') ? undefined : gates.get(pathname);
      if (gateEntry) {
        gates.delete(pathname);
        gateEntry.seen.resolve();
        await gateEntry.promise;
        if (gateEntry.status !== 200) {
          return route.fulfill({ status: gateEntry.status, contentType: 'text/plain', body: 'not found' });
        }
      }
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: pathname.includes('/uploads/') ? LANDSCAPE_PNG : PNG,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    return json({});
  });

  await page.goto(`${baseUrl}/projects/${PROJECT_ID}?tab=storyboard`, { waitUntil: 'domcontentloaded' });
  const storyboard = page.getByTestId('workbench-storyboard');
  await storyboard.waitFor({ timeout: 60_000 });
  await storyboard.getByAltText('原图', { exact: true }).first().waitFor({ timeout: 30_000 });
  await storyboard.getByAltText('结果', { exact: true }).first().waitFor({ timeout: 30_000 });

  const openZoom = async (alt) => {
    const trigger = storyboard.getByRole('button', { name: `放大预览：${alt}`, exact: true });
    await trigger.waitFor({ timeout: 30_000 });
    await expect(trigger.locator('img')).toHaveAttribute('src', /[?&]thumbnail=1280(?:&|$)/);
    const mainSrc = await trigger.locator('img').getAttribute('src');
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: alt, exact: true });
    await dialog.waitFor({ timeout: 10_000 });
    return { trigger, dialog, img: dialog.locator('img'), mainSrc };
  };
  const closeZoom = async (dialog) => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  };

  // 左栏首次打开：慢原图期间必须显示当前 1280 预览。
  await storyboard.getByRole('button', { name: /^分镜 2，/ }).first().click();
  await page.getByText('这张没生成出来', { exact: false }).first().waitFor({ timeout: 10_000 });
  const slowLeft = gate(SOURCE[2]);
  const left = await openZoom('原图');
  await slowLeft.seen;
  await expect(left.img).toHaveAttribute('src', left.mainSrc);
  const leftStage = left.dialog.getByTestId('image-preview-stage');
  assert.match(await leftStage.evaluate((element) => getComputedStyle(element).backgroundImage), /zoom-shot-2\.png/);
  await expect.poll(() => left.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  await expect(left.dialog.getByRole('status').filter({ hasText: '正在加载原图' })).toBeVisible();
  slowLeft.resolve();
  await expect(left.img).toHaveAttribute('src', SOURCE[2]);
  await expect(left.img).toHaveAttribute('data-zoom-tier', 'original');
  await expect.poll(() => left.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  await closeZoom(left.dialog);
  assert.ok(await left.trigger.evaluate((element) => element === document.activeElement), '关闭后焦点回到触发图');

  // 左栏再次打开：原图已解码，直接显示原图。
  const reopenedLeft = await openZoom('原图');
  await expect(reopenedLeft.img).toHaveAttribute('data-zoom-tier', 'original');
  await expect(reopenedLeft.img).toHaveAttribute('src', SOURCE[2]);
  await closeZoom(reopenedLeft.dialog);

  // 右栏首次打开：同样先显示当前预览。
  await storyboard.getByRole('button', { name: /^分镜 1，/ }).first().click();
  await storyboard.getByAltText('结果', { exact: true }).first().waitFor({ timeout: 30_000 });
  const slowRight = gate(RESULT[1]);
  const right = await openZoom('结果');
  await slowRight.seen;
  await expect(right.img).toHaveAttribute('src', right.mainSrc);
  const rightStage = right.dialog.getByTestId('image-preview-stage');
  assert.match(await rightStage.evaluate((element) => getComputedStyle(element).backgroundImage), /zoom-result-1\.png/);
  await expect.poll(() => right.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  slowRight.resolve();
  await expect(right.img).toHaveAttribute('src', RESULT[1]);
  await expect(right.img).toHaveAttribute('data-zoom-tier', 'original');
  await expect.poll(() => right.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  await closeZoom(right.dialog);
  assert.ok(await right.trigger.evaluate((element) => element === document.activeElement), '关闭后焦点回到触发图');

  // 右栏再次打开：直接显示原图。
  const reopenedRight = await openZoom('结果');
  await expect(reopenedRight.img).toHaveAttribute('data-zoom-tier', 'original');
  await expect(reopenedRight.img).toHaveAttribute('src', RESULT[1]);
  await closeZoom(reopenedRight.dialog);

  // 快速切镜：旧原图响应不能盖到新分镜的预览。
  await storyboard.getByRole('button', { name: /^分镜 2，/ }).first().click();
  await page.getByText('这张没生成出来', { exact: false }).first().waitFor({ timeout: 10_000 });
  const staleGate = gate(SOURCE[2]);
  const stale = await openZoom('原图');
  await staleGate.seen;
  await closeZoom(stale.dialog);
  await storyboard.getByRole('button', { name: /^分镜 3，/ }).first().click();
  await storyboard.getByAltText('原图', { exact: true }).first().waitFor({ timeout: 30_000 });
  const freshGate = gate(SOURCE[3]);
  const fresh = await openZoom('原图');
  await freshGate.seen;
  const freshSrc = fresh.mainSrc;
  const freshStage = fresh.dialog.getByTestId('image-preview-stage');
  assert.match(await freshStage.evaluate((element) => getComputedStyle(element).backgroundImage), /zoom-shot-3\.png/);
  staleGate.resolve();
  await page.waitForTimeout(250);
  await expect(fresh.img).toHaveAttribute('src', freshSrc);
  await expect(fresh.img).toHaveAttribute('data-zoom-tier', 'preview');
  freshGate.resolve();
  await expect(fresh.img).toHaveAttribute('src', SOURCE[3]);
  await expect(fresh.img).toHaveAttribute('data-zoom-tier', 'original');
  await expect.poll(() => fresh.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  await closeZoom(fresh.dialog);

  // 原图失败：仍显示预览和明确状态。
  await storyboard.getByRole('button', { name: /^分镜 3，/ }).first().click();
  await storyboard.getByAltText('结果', { exact: true }).first().waitFor({ timeout: 30_000 });
  const failedGate = gate(RESULT[3], 404);
  const failed = await openZoom('结果');
  await failedGate.seen;
  await expect(failed.img).toHaveAttribute('src', failed.mainSrc);
  const failedStage = failed.dialog.getByTestId('image-preview-stage');
  assert.match(await failedStage.evaluate((element) => getComputedStyle(element).backgroundImage), /zoom-result-3\.png/);
  await expect.poll(() => failed.img.evaluate((img) => img.naturalWidth), { timeout: 1_000 }).toBeGreaterThan(0);
  failedGate.resolve();
  await expect(failed.dialog.getByRole('status').filter({ hasText: '原图加载失败' })).toBeVisible();
  await expect(failed.img).toHaveAttribute('src', failed.mainSrc);
  await expect(failed.img).toHaveAttribute('data-zoom-tier', 'preview');
  await closeZoom(failed.dialog);

  assert.ok(imageRequests.some((url) => url.includes('thumbnail=1280')), '主预览必须请求 1280 预览');
  assert.deepEqual(pageErrors, [], '页面不应出现运行时异常');
  console.log('image preview zoom placeholder tests passed');
} finally {
  await browser?.close();
  const exited = new Promise((resolve) => server.once('exit', resolve));
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    } else {
      server.kill('SIGTERM');
    }
    await exited;
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // 锁文件可能仍被系统占用，交给系统清理
  }
}
