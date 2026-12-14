/**
 * 08 号票：第 4 步视频页的页面级行为验收（V12）。
 *
 *   npm run build && node scripts/video-step-settings.playwright.test.mjs
 *
 * 真实生产前端 + 受控 API 夹具（临时数据根、断外网、不调用真实模型），验尺寸检查量不到的：
 *
 *   1. 点不同视频，右栏换成各自保存的设置（提示词、模型、秒数、首尾帧、智能分镜）；
 *   2. 修改秒数后直接显示新值，重新点选视频可载入保存的设置；
 *   3. 批量检查窗口：统一供应商/统一秒数在顶部，统一秒数是**所选模型都支持的秒数交集**；
 *      换统一供应商后秒数选项跟着更新；交集为空时给出说明；
 *   4. 每个分镜的提示词能直接改且打字不丢焦点；一键填充只填空着的；逐条秒数仍可改；
 *   5. 视频页没有任何并发设置；
 *   6. 默认分镜组、刷新恢复、分镜状态、无组引导、自由工位的确认与失败提示、跳转混剪。
 *
 * 排版与「两内核 × 三窗口 × 浅深两色」的尺寸检查归 04 的验收工具
 * （TEAM_ACCEPTANCE_UI_SCREENS=project-video）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';
import ffmpeg from 'ffmpeg-static';

const imageFixture = await sharp({ create: { width: 480, height: 640, channels: 3, background: '#b7a68e' } }).png().toBuffer();
const posterFixture = await sharp(imageFixture).webp().toBuffer();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-step-settings-'));
const clipPath = path.join(root, 'preview.mp4');
execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=tan:s=360x480:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', clipPath], { windowsHide: true, stdio: 'ignore' });
const videoFixture = fs.readFileSync(clipPath);
const socket = net.createServer();
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [
  '--require', path.resolve('scripts/team-server/no-external-network.cjs'),
  path.resolve(process.env.VIDEO_STEP_STANDALONE ?? '.next/standalone', 'server.js'),
], {
  env: {
    ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1', NODE_ENV: 'production',
    CREATIVE_STUDIO_DATA_ROOT: root, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'local',
    CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0',
  },
  stdio: 'ignore',
});

let browser;
try {
  let ready = false;
  for (let i = 0; i < 200; i += 1) {
    if (server.exitCode !== null) throw new Error('fixture server exited');
    try { ready = (await fetch(baseUrl)).ok; } catch { /* starting */ }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'fixture server ready');

  // ── 夹具：两个分镜、两条已生成素材、三家秒数表不同的供应商 ──────────────
  // Kling 2.5（公司网关别名）只给 5/10 秒；Seedance 2.5 给 4–30；Kling 3.0 给 3–15。
  const providers = [
    {
      id: 'prov-kling25', name: '公司可灵 2.5 · 1080p', category: 'video', type: 'openai-video',
      defaultModel: 'kling-2.5', enabled: 1, configured: true, hasApiKey: true,
      capabilities: {
        durations: [5, 10],
        tailFrame: { supported: true, protocol: 'kling-tail' },
        multiShot: { supported: true, defaultEnabled: true },
        reference: { supported: false, reason: 'unsupported_model' },
      },
      missing: [],
    },
    {
      id: 'prov-seedance25', name: '公司即梦 Seedance 2.5', category: 'video', type: 'openai-video',
      defaultModel: 'doubao-seedance-2-5', enabled: 1, configured: true, hasApiKey: true,
      capabilities: {
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
        tailFrame: { supported: true, protocol: 'seedance-tail' },
        multiShot: { supported: false, defaultEnabled: false },
        reference: { supported: false, reason: 'unsupported_model' },
      },
      missing: [],
    },
    {
      id: 'prov-kling3', name: '公司可灵 3.0', category: 'video', type: 'openai-video',
      defaultModel: 'kling-3.0', enabled: 1, configured: true, hasApiKey: true,
      capabilities: {
        durations: Array.from({ length: 13 }, (_, index) => index + 3), // 3–15
        tailFrame: { supported: true, protocol: 'kling-tail' },
        multiShot: { supported: true, defaultEnabled: true },
        reference: { supported: false, reason: 'unsupported_model' },
      },
      missing: [],
    },
  ];

  providers.push(...['minimax-h3', 'wan-3.0'].map((model) => ({
    id: model, name: model, category: 'video', type: 'openai-video', defaultModel: model,
    enabled: 1, configured: true, hasApiKey: true, missing: [],
    capabilities: {
      durations: [5, 10], tailFrame: { supported: true, protocol: 'company-gateway-tencent-fileinfos' },
      multiShot: { supported: false, defaultEnabled: false }, reference: { supported: true },
    },
  })));

  providers.push({
    ...providers[0],
    id: 'prov-unconfigured', name: '未配置测试供应商', configured: false, hasApiKey: false,
  });

  const shots = [
    { id: 'shot-1', indexNum: 1, sourceImageId: 'img-1', sourceImageUrl: '/api/images/uploads/shot-1.png' },
    { id: 'shot-2', indexNum: 2, sourceImageId: 'img-2', sourceImageUrl: '/api/images/uploads/shot-2.png' },
  ];

  const storyboardSet = { id: 'set-1', name: '验收分镜组', shotCount: 2, kind: 'storyboard' };
  const freeSet = { id: 'free-set', name: '自由素材工位', shotCount: 0, kind: 'free' };
  const freeShot = { ...shots[0], id: 'free-shot' };
  let shotSets = [freeSet, storyboardSet];
  let freeShots = [];
  let freeSetOpenAttempts = 0;
  const deleteRequests = [];

  const templates = [
    { id: 'tpl-push', name: '推进', description: '镜头推进', prompt: '以当前图片为首帧，镜头推进，向主体缓慢靠近，运动平稳自然。', isBuiltin: 1, inRandomPool: 1 },
    { id: 'tpl-fixed', name: '固定镜头', description: '机位不动', prompt: '以当前图片为首帧，固定镜头，机位与镜头全程不动，光线保持恒定。', isBuiltin: 1, inRandomPool: 1 },
  ];

  /** 两条素材各自保存的设置不同——点哪条右栏就该是哪条。 */
  const videoJobs = [
    {
      id: 'job-a', shotId: 'shot-1', providerId: 'prov-kling25', model: 'kling-2.5',
      templateId: 'tpl-push', prompt: '镜头推进，向主体缓慢靠近，运动平稳自然。', durationSec: 5,
      status: 'succeeded', filename: 'a.mp4', displayName: '素材 A.mp4',
      videoUrl: '/api/videos/outputs/a.mp4', posterImageUrl: '/api/images/uploads/shot-1.png',
      generationMode: 'image-to-video', multiShot: 1, tailImageId: 'tail-a', rejectedAt: null, rejectReason: null,
    },
    {
      id: 'job-b', shotId: 'shot-2', providerId: 'prov-seedance25', model: 'doubao-seedance-2-5',
      templateId: null, prompt: '一只手掀开沙发坐垫，露出下面的实木排骨架。', durationSec: 12,
      status: 'succeeded', filename: 'b.mp4', displayName: '素材 B.mp4',
      videoUrl: '/api/videos/outputs/b.mp4', posterImageUrl: '/api/images/uploads/shot-2.png',
      generationMode: 'image-to-video', multiShot: 0, tailImageId: null, rejectedAt: null, rejectReason: null,
    },
  ];

  const submittedBatches = [];
  const projectPatches = [];
  const rejectedReasons = [];
  const unrejectedJobIds = [];
  const imageRequests = [];
  let heldVideoJobsResponse;
  let videoJobReads = 0;
  let reworkReads = 0;
  const reworkPath = '/api/final-edit-groups/rework-group/rework/clip-1';

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1536, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();
    let status = 200;
    let body = {};
    if (pathname === '/api/projects/p1') {
      if (method === 'PATCH') {
        projectPatches.push(route.request().postDataJSON());
        body = { success: true };
      } else {
        body = {
          id: 'p1', name: '视频设置测试', images: shots.map(shot => ({ id: shot.sourceImageId, role: 'input', usage: 'shot_source', filename: `${shot.id}.png`, imageUrl: shot.sourceImageUrl })), jobs: [], provider: null, model: 'fixture',
          status: 'draft', concurrency: 2, maxAttempts: 1, prompt: '',
        };
      }
    } else if (pathname === '/api/projects/p1/shot-sets') {
      const sets = shotSets.map((set) => set.id === freeSet.id ? { ...set, shotCount: freeShots.length } : set);
      if (url.searchParams.get('include') === 'video-initial') {
        const preferredSetId = url.searchParams.get('preferredSetId');
        const initialSet = sets.find((set) => set.id === preferredSetId)
          ?? sets.find((set) => set.kind !== 'free')
          ?? sets[0]
          ?? null;
        const initialShots = initialSet?.id === freeSet.id
          ? freeShots.map((shot) => ({ ...shot, imageUrl: shot.sourceImageUrl }))
          : initialSet?.id === 'set-1'
            ? shots.map((shot) => ({ ...shot, imageUrl: shot.sourceImageUrl }))
            : [];
        body = {
          sets,
          initialSetId: initialSet?.id ?? null,
          initialShots,
          initialVideoJobs: initialSet?.id === 'set-1' ? videoJobs : [],
        };
      } else {
        body = sets;
      }
    } else if (pathname === '/api/projects/p1/free-shot-set' && method === 'POST') {
      freeSetOpenAttempts += 1;
      if (freeSetOpenAttempts === 1) {
        status = 409;
        body = { error: '工位暂时不可用' };
      } else {
        shotSets.push(freeSet);
        body = { id: freeSet.id, created: true };
      }
    } else if (pathname === '/api/shot-sets/free-set') {
      if (method === 'DELETE') {
        deleteRequests.push('free-set');
        shotSets = shotSets.filter((set) => set.id !== freeSet.id);
        freeShots = [];
      } else {
        body = { shots: freeShots.map(shot => ({ ...shot, imageUrl: shot.sourceImageUrl })) };
      }
    } else if (pathname === '/api/shot-sets/free-set/video-jobs') {
      body = { jobs: [] };
    } else if (pathname === '/api/shot-sets/free-set/shots' && method === 'POST') {
      freeShots.push(freeShot);
      body = { shotId: freeShot.id };
    } else if (pathname === '/api/shot-sets/free-set/shots/free-shot' && method === 'DELETE') {
      deleteRequests.push('free-shot');
      freeShots = [];
    } else if (pathname === '/api/shot-sets/set-1') {
      body = { shots: shots.map(shot => ({ ...shot, imageUrl: shot.sourceImageUrl })) };
    } else if (pathname === '/api/shot-sets/set-1/video-jobs') {
      videoJobReads++;
      if (heldVideoJobsResponse) await heldVideoJobsResponse;
      body = { jobs: videoJobs };
    } else if (pathname === reworkPath && method === 'GET') {
      reworkReads++;
      body = {
        projectId: 'p1', shotSetId: 'set-1', revision: 3,
        sourceImageId: 'rework-image', currentImageId: 'rework-image', importedImageId: 'rework-image',
        images: [{ id: 'rework-image', name: '返工原图', url: '/api/images/uploads/shot-1.png' }],
        imageJobs: [{ id: 'rework-image-job', status: 'running', prompt: '返工图片', model: 'fixture' }],
        videoJobs: [
          { id: 'rework-job-succeeded', status: 'succeeded', prompt: '返工视频候选', previewUrl: '/api/videos/outputs/a.mp4', durationSec: 10 },
          { id: 'rework-job-running', status: 'running', prompt: '生成中的候选' },
        ],
        history: [], registeredVideoIds: [],
        provenance: { provenance: { imageProvider: 'fixture', imageModel: 'fixture', imagePrompt: '分镜原提示词' }, providerId: 'prov-kling25', model: 'fixture', prompt: '视频原提示词' },
      };
    } else if (pathname === '/api/shot-sets/set-1/video-jobs/batch') {
      submittedBatches.push(route.request().postDataJSON());
      body = { videoJobIds: ['job-new'] };
    } else if (pathname === '/api/projects/p1/video-run') {
      body = { success: true };
    } else if (pathname === '/api/video-jobs/job-a') {
      const payload = route.request().postDataJSON();
      if (payload.action === 'reject') {
        rejectedReasons.push({ jobId: 'job-a', reason: payload.reason });
        videoJobs[0].rejectedAt = new Date().toISOString();
        videoJobs[0].rejectReason = payload.reason ?? null;
      } else if (payload.action === 'unreject') {
        unrejectedJobIds.push('job-a');
        videoJobs[0].rejectedAt = null;
        videoJobs[0].rejectReason = null;
      }
      body = { success: true };
    } else if (pathname === '/api/team/models' && url.searchParams.get('kind') === 'video') {
      body = providers;
    } else if (pathname === '/api/video-prompt-templates') {
      body = templates;
    } else if (pathname === '/api/team/auth/session') {
      body = { role: 'employee' };
    } else if (pathname === '/api/upload') {
      body = { files: [{ id: 'uploaded-tail', filename: 'tail.png', imageUrl: '/api/images/uploads/tail.png' }] };
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });

  // 用与视频接口一致的字节范围响应，允许浏览器拖动进度条定位。
  await page.route('**/api/videos/**', (route) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] ?? 0);
    const end = Math.min(Number(range?.[2] || videoFixture.length - 1), videoFixture.length - 1);
    return route.fulfill({
      status: range ? 206 : 200,
      contentType: 'video/mp4',
      headers: {
        'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${videoFixture.length}` } : {}),
      },
      body: videoFixture.subarray(start, end + 1),
    });
  });
  await page.route('**/api/images/**', (route) => {
    const url = new URL(route.request().url());
    imageRequests.push(url.pathname + url.search);
    return url.searchParams.get('thumbnail') === '480'
      ? route.fulfill({ status: 200, contentType: 'image/webp', body: posterFixture })
      : route.fulfill({ status: 200, contentType: 'image/png', body: imageFixture });
  });

  await page.goto(`${baseUrl}/projects/p1?tab=video&filmGroup=stale-group`);
  const setSelect = page.getByLabel('选择分镜组', { exact: true });
  const bulkButton = page.getByRole('button', { name: '批量配置并生成（2）', exact: true });
  const nextMixcut = page.getByRole('button', { name: '下一步：去混剪 →', exact: true });
  // 接口先返回自由工位，首次进入仍直接选中普通分镜组。
  await expect(setSelect).toHaveValue('set-1', { timeout: 30_000 });
  await expect(bulkButton).toBeVisible();
  await expect(nextMixcut).toBeVisible();
  const player = page.locator('.video-player');
  await expect(player).toHaveAttribute('data-video-preload', 'none');
  await expect(page.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
  const temporaryWideLayout = await page.addStyleTag({ content: 'body > main { max-width: none; }' });
  await player.evaluate(async (video) => {
    const poster = new Image();
    poster.src = video.poster;
    await poster.decode();
  });
  for (const height of [1200, 1350]) {
    await page.setViewportSize({ width: 1920, height });
    await expect.poll(() => player.evaluate((video) => {
      const shell = video.closest('.video-preview-shell');
      const fit = video.closest('.video-preview-fit').getBoundingClientRect();
      const stage = video.closest('.video-stage').getBoundingClientRect();
      const controls = shell.querySelector('.stage-controls').getBoundingClientRect();
      const widthSlack = fit.width - stage.width;
      const heightSlack = shell.getBoundingClientRect().height - controls.height - stage.height;
      return widthSlack >= -1 && heightSlack >= -1 && Math.min(widthSlack, heightSlack) <= 3
        && Math.abs(stage.width / stage.height - 16 / 9) < 0.02;
    }), { message: '播放前的画框应按比例用足预览区的可用宽度或高度' }).toBe(true);
  }
  assert.equal(await player.evaluate((video) => video.readyState), 0, '按工作区调整封面无需先读取视频元数据');
  await temporaryWideLayout.evaluate((style) => style.remove());
  await page.setViewportSize({ width: 1536, height: 900 });

  // 只有 deferred 任务时也要继续轮询。旧组迟到的轮询结果不影响新组。
  videoJobs.push({ id: 'job-deferred-only', shotId: 'shot-2', status: 'deferred', providerId: 'minimax-h3', durationSec: 5,
    errorMessage: '旧媒体操作已持久 deferred：fair_share' });
  await page.reload();
  await expect(page.getByRole('button', { name: '分镜 2', exact: true }))
    .toHaveAccessibleDescription(/1 条已完成.*1 条生成中/);
  await page.getByRole('button', { name: '分镜 2', exact: true }).click();
  const waitingCard = page.locator('[data-job-id="job-deferred-only"]');
  await expect(waitingCard).toContainText('等待公平共享名额');
  await expect(waitingCard.getByRole('button', { name: '查看报错详情' })).toHaveCount(0);

  // 05 号票：真实播放器先播放，活跃视频任务先轮询两次，再切去场景。
  const isVideoJobRead = (request) => request.method() === 'GET' && request.url().endsWith('/set-1/video-jobs');
  await page.waitForRequest(isVideoJobRead);
  await page.waitForRequest(isVideoJobRead);
  const playButton = page.locator('.stage-controls').getByRole('button', { name: '播放', exact: true });
  await player.evaluate((video) => video.pause());
  await page.getByRole('slider', { name: '视频进度' }).press('Home');
  await playButton.click();
  await expect.poll(() => player.evaluate((video) => !video.paused && video.currentTime > 0.2)).toBe(true);
  const sceneTab = page.getByRole('tab', { name: '场景图', exact: true });
  const videoTab = page.getByRole('tab', { name: '视频', exact: true });
  await sceneTab.click();
  await expect(sceneTab).toHaveAttribute('aria-selected', 'true');
  await expect(player).toBeAttached();
  await expect.poll(() => player.evaluate((video) => video.paused)).toBe(true);
  const pausedAt = await player.evaluate((video) => video.currentTime);
  const hiddenVideoReads = videoJobReads;
  await page.waitForTimeout(6200);
  assert.equal(videoJobReads, hiddenVideoReads, '隐藏视频经过两个周期没有新轮询');
  assert.equal(await player.evaluate((video) => video.currentTime), pausedAt, '隐藏视频的播放头保持静止');
  await Promise.all([page.waitForRequest(isVideoJobRead), videoTab.click()]);
  await expect(player).toBeVisible();
  await expect.poll(() => player.evaluate((video) => video.paused)).toBe(true);
  assert.equal(await player.evaluate((video) => video.currentTime), pausedAt, '视频切回保持暂停位置');
  await page.waitForTimeout(1300);
  assert.equal(videoJobReads, hiddenVideoReads + 1, '视频切回只轻刷一次');
  await playButton.click();
  await expect.poll(() => player.evaluate((video) => video.currentTime)).toBeGreaterThan(pausedAt);

  const videoPoll = page.waitForRequest((request) => request.url().endsWith('/set-1/video-jobs'));
  const releasePoll = Promise.withResolvers();
  heldVideoJobsResponse = releasePoll.promise;
  try {
    await videoPoll;
    // 手动切换后刷新，保留这次选择。
    await setSelect.selectOption('free-set');
    await expect(page.getByText('添加首帧图', { exact: true })).toBeVisible();
    await expect(nextMixcut).toHaveCount(0);
    const oldResponse = page.waitForResponse((response) => response.url().endsWith('/set-1/video-jobs'));
    releasePoll.resolve();
    await (await oldResponse).finished();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(nextMixcut).toHaveCount(0);
  } finally {
    heldVideoJobsResponse = undefined;
    releasePoll.resolve();
    videoJobs.pop();
  }
  await page.reload();
  await expect(setSelect).toHaveValue('free-set');
  await setSelect.selectOption('set-1');
  await expect(bulkButton).toBeVisible();

  // 本地版保留技术提示和禁用的未配置供应商选项。
  await expect(page.getByText('未配置的视频供应商需要先补齐环境变量。', { exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: '未配置测试供应商（未配置）', exact: true })).toBeDisabled();
  await expect(page.getByText('并发', { exact: false })).toHaveCount(0);

  // 左栏小图保持 240，悬停复用 480 预览，并在小窗口内保持可见。
  for (const width of [1536, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const thumbnail = page.locator('.video-shot-thumb').first();
    await expect(thumbnail).toHaveAttribute('src', shots[0].sourceImageUrl + '?thumbnail=1');
    const beforeHover = imageRequests.length;
    await thumbnail.hover();
    const preview = page.locator('.theme-preview-popover');
    await expect(preview).toBeVisible();
    await expect(preview.locator('img')).toHaveAttribute('src', shots[0].sourceImageUrl + '?thumbnail=480');
    await preview.locator('img').evaluate((img) => img.decode());
    assert.ok(!imageRequests.slice(beforeHover).includes(shots[0].sourceImageUrl), '悬停左栏不得请求分镜原图');
    const box = await preview.boundingBox();
    assert.ok(box.width >= 250 && box.height >= 300, '悬浮图应明显大于缩略图');
    await page.screenshot({ path: path.resolve(`outputs/video-hover-${width}.png`) });
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 900, `悬浮预览完整位于窗口内：${JSON.stringify(box)}`);
    await page.mouse.move(width - 10, 10);
    await expect(preview).toHaveCount(0);
  }
  await page.setViewportSize({ width: 1536, height: 900 });

  async function expectFrameHover(tile, originalUrl) {
    const before = imageRequests.length;
    await tile.hover();
    const preview = page.locator('.theme-preview-popover img');
    await expect(preview).toHaveAttribute('src', `${originalUrl}?thumbnail=480`);
    await preview.evaluate((image) => image.decode());
    assert.ok(!imageRequests.slice(before).includes(originalUrl), '视频帧悬停不得请求原图');
    await page.mouse.move(0, 0);
    await expect(preview).toHaveCount(0);
  }
  const firstFrame = page.locator('.video-frame-source img').first();
  await expect(firstFrame).toHaveAttribute('src', shots[0].sourceImageUrl + '?thumbnail=1');
  await expectFrameHover(firstFrame, shots[0].sourceImageUrl);

  // ── 1. 点不同视频 → 右栏换成各自保存的设置 ─────────────────────────
  const cards = page.getByTestId('video-result-card');
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('素材 A');
  await expect.poll(() => imageRequests.filter((url) => url.includes('thumbnail=480')).length).toBeGreaterThan(0);
  const posterRequests = imageRequests.filter((url) => url.includes('thumbnail=480'));
  assert.ok(posterRequests.every((url) => new URL(url, baseUrl).searchParams.get('thumbnail') === '480'),
    `视频结果卡封面必须请求 480px 预览：${posterRequests.join(', ')}`);
  await expect(cards.locator('.result-thumb img').first()).toHaveAttribute('src', /[?&]thumbnail=480(?:&|$)/);
  await expect(cards.locator('.result-thumb video')).toHaveCount(0, '有 poster 的结果卡不得再挂载 video');
  const savedPanel = page.getByTestId('video-saved-settings');
  await expect(savedPanel).toHaveCount(0, { timeout: 5_000 }); // 还没点选时不显示

  // 先点素材 A（Kling 2.5 · 5 秒 · 带尾帧 · 智能分镜开）
  await cards.filter({ hasText: '素材 A' }).click();
  await expect(savedPanel).toHaveCount(0);
  const promptInput = page.getByPlaceholder('运镜描述（提示词）').first();
  const durationInput = page.locator('.video-motion-card .video-control.text-center').first();
  await expect(promptInput).toHaveValue(videoJobs[0].prompt);
  await expect(durationInput).toHaveValue('5');

  // 点击另一条视频，直接回填可编辑描述，不能再出现重复的只读设置卡。
  await page.getByRole('button', { name: '分镜 2', exact: true }).click();
  await expect(cards).toHaveCount(1);
  await cards.filter({ hasText: '素材 B' }).click();
  await expect(savedPanel).toHaveCount(0);
  await expect(promptInput).toHaveValue(videoJobs[1].prompt);
  await expect(durationInput).toHaveValue('12');

  // ── 2. 编辑秒数，重新点选可载入保存的设置 ─────────────────────────
  const durationSelect = page.locator('.video-motion-card .video-control.text-center').first();
  await durationSelect.selectOption('10');
  await expect(durationSelect).toHaveValue('10');
  await expect(page.getByText('改过了，再生成会多做一条，原来那条不变')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '还原', exact: true })).toHaveCount(0);
  await cards.filter({ hasText: '素材 B' }).click();
  await expect(durationSelect).toHaveValue('12');

  // 切换分镜只筛选展示，不丢失 A/B 或各自编辑设置。
  await expect(cards).toHaveCount(1);
  await page.getByRole('button', { name: '分镜 1', exact: true }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('素材 A');

  // ── 6. 剔除要写原因、能恢复、能隐藏已剔除 ───────────────────────────
  const jobA = cards.filter({ hasText: '素材 A' });
  await jobA.getByRole('button', { name: '剔除', exact: true }).click();
  const reasonInput = jobA.getByLabel('剔除原因，可选');
  await expect(reasonInput).toBeVisible({ timeout: 10_000 });
  await reasonInput.fill('手部变形');
  await jobA.getByRole('button', { name: '确认剔除' }).click();
  await expect.poll(() => rejectedReasons.length).toBe(1);
  assert.equal(rejectedReasons[0].jobId, 'job-a', '剔除请求要带上这条任务的 id');
  assert.equal(rejectedReasons[0].reason, '手部变形', '剔除原因要传给服务端');

  // 已剔除的默认隐藏，可以「显示已剔除」把它找回来，再「恢复使用」。
  await expect(page.getByRole('button', { name: /显示已剔除（\d+）/ })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /显示已剔除（\d+）/ }).click();
  const restoredCard = cards.filter({ hasText: '素材 A' });
  await expect(restoredCard).toBeVisible();
  await expect(restoredCard).toContainText('剔除原因：手部变形');
  await restoredCard.getByRole('button', { name: '恢复使用', exact: true }).click();
  await expect.poll(() => unrejectedJobIds.length).toBe(1);
  assert.equal(unrejectedJobIds[0], 'job-a');
  // 恢复后可以再隐藏已剔除（此时没有已剔除项，按钮消失）。
  await expect(page.getByRole('button', { name: /显示已剔除（\d+）/ })).toHaveCount(0);

  // ── 3/4. 批量检查窗口 ────────────────────────────────────────────────
  await bulkButton.click();
  const dialog = page.getByRole('dialog', { name: '批量配置并生成 2 个分镜', exact: true });
  await dialog.waitFor({ timeout: 15_000 });

  const bulkProvider = dialog.getByTestId('bulk-provider');
  const bulkDuration = dialog.getByTestId('bulk-duration');
  const bulkHint = dialog.getByTestId('bulk-duration-hint');
  await bulkProvider.waitFor();
  await bulkDuration.waitFor();
  await expect(bulkHint).toBeVisible();

  const durationOptionValues = async () => (await bulkDuration.locator('option').evaluateAll((nodes) => nodes.map((node) => node.value)));

  // 两个分镜分别是 Kling 2.5（5/10）与 Seedance 2.5（4–20）→ 交集只有 5 / 10。
  assert.deepEqual(await durationOptionValues(), ['5', '10'], '统一秒数只给两个模型都支持的秒数（5 / 10）');
  await expect(bulkHint).toContainText('5 / 10 秒');

  // 统一供应商会把两家都换成 Kling 3.0（3–15）→ 秒数选项跟着更新为 3–15。
  await bulkProvider.selectOption('prov-kling3');
  await expect.poll(async () => (await durationOptionValues())[0]).toBe('3');
  const afterProvider = await durationOptionValues();
  assert.equal(afterProvider[0], '3', '换统一供应商后秒数下限跟着新模型走');
  assert.equal(afterProvider[afterProvider.length - 1], '15', '换统一供应商后秒数上限跟着新模型走');
  assert.deepEqual(afterProvider, Array.from({ length: 13 }, (_, index) => String(index + 3)), '统一后两家都是 Kling 3.0，交集就是它自己的 3–15');

  // 再统一到 Seedance 2.5（唯一模型）→ 交集变成 Seedance 自己的 4–20。
  await bulkProvider.selectOption('prov-seedance25');
  await expect.poll(async () => (await durationOptionValues()).length).toBeGreaterThan(2);
  const seedanceOptions = await durationOptionValues();
  assert.equal(seedanceOptions[0], '4');
  assert.equal(seedanceOptions[seedanceOptions.length - 1], '20');

  // 统一秒数下拉能真的把秒数应用到所有分镜。
  await bulkDuration.selectOption('7');
  await expect(bulkHint).toContainText('4–20 秒');

  // 逐条秒数仍可改。
  const rowDurations = dialog.locator('.video-bulk-duration');
  await expect(rowDurations).toHaveCount(2);
  await rowDurations.first().selectOption('9');
  assert.equal(await rowDurations.first().inputValue(), '9', '逐条改秒数仍然可用');

  // 提示词可直接改，且打字不丢焦点。
  const rowPrompts = dialog.locator('.video-bulk-prompt-input');
  await expect(rowPrompts).toHaveCount(2);
  const firstPrompt = rowPrompts.first();
  await firstPrompt.click();
  await firstPrompt.fill('');
  await firstPrompt.type('逐字打字不丢焦点', { delay: 20 });
  assert.equal(await firstPrompt.inputValue(), '逐字打字不丢焦点', '批量窗口的提示词输入不能丢字');
  assert.equal(await firstPrompt.evaluate((node) => node === document.activeElement), true, '打字过程中焦点必须留在输入框');

  // 一键填充只填空着的：第一行有内容（刚打的），第二行空着 → 只有第二行被填。
  await dialog.getByRole('button', { name: '一键填充提示词' }).click();
  assert.equal(await rowPrompts.first().inputValue(), '逐字打字不丢焦点', '已有内容不得被一键填充覆盖');
  assert.ok((await rowPrompts.nth(1).inputValue()).length > 0, '空着的提示词应被填充');

  // 全部生成只提交还没有任务的分镜：夹具里两个分镜都已有成功任务 → 不提交任何新任务。
  await dialog.getByRole('button', { name: '全部生成' }).click();
  await expect(page.getByText('全部分镜都已有任务，未提交新任务。')).toBeVisible({ timeout: 10_000 });
  assert.equal(submittedBatches.length, 0, '已有任务的分镜不得再次提交');

  await page.screenshot({ path: path.resolve('outputs/video-step-bulk-drawer.png'), fullPage: true });
  await dialog.getByRole('button', { name: '关闭批量配置', exact: true }).click();
  await page.getByRole('button', { name: '分镜 2', exact: true }).click();
  const motionCard = page.locator('.video-motion-card').first();
  for (const model of ['minimax-h3', 'wan-3.0']) {
    await motionCard.locator('select').first().selectOption(model);
    await expect(motionCard.getByTestId('video-generation-mode')).toContainText('全能参考');
    await expect(motionCard.getByText('添加尾帧图', { exact: true })).toBeVisible();
    await expect(motionCard.getByTestId('video-frame-pair')).toBeVisible();
    const tailOriginalUrl = '/api/images/uploads/tail.png';
    const tailPreviewUrl = `${tailOriginalUrl}?thumbnail=480`;
    const tailPreviewRequestsBefore = imageRequests.filter((url) => url === tailPreviewUrl).length;
    const tailOriginalRequestsBefore = imageRequests.filter((url) => url === tailOriginalUrl).length;
    await motionCard.locator('input[type=file]').first().setInputFiles({ name: 'tail.png', mimeType: 'image/png', buffer: imageFixture });
    const tailTile = motionCard.getByAltText('尾帧预览', { exact: true });
    await expect(tailTile).toBeVisible();
    await expect(tailTile).toHaveAttribute('src', tailPreviewUrl);
    if (model === 'minimax-h3') {
      await expect.poll(() => imageRequests.filter((url) => url === tailPreviewUrl).length)
        .toBeGreaterThan(tailPreviewRequestsBefore);
      assert.equal(imageRequests.filter((url) => url === tailOriginalUrl).length, tailOriginalRequestsBefore,
        'tail-frame small tile must not request the full-resolution original');
      await expectFrameHover(tailTile, tailOriginalUrl);
      await bulkButton.click();
      await expectFrameHover(dialog.getByAltText('分镜 2 缩略图', { exact: true }), shots[1].sourceImageUrl);
      await expectFrameHover(dialog.getByAltText('分镜 2 尾帧', { exact: true }), tailOriginalUrl);
      await dialog.getByRole('button', { name: '关闭批量配置', exact: true }).click();
    }
    await expect(motionCard.getByTestId('video-generation-mode')).toHaveText('首尾帧生成');
    await promptInput.fill('从首帧平滑过渡到尾帧');
    const before = submittedBatches.length;
    await page.getByRole('button', { name: '生成 1 条视频', exact: true }).click();
    await expect.poll(() => submittedBatches.length).toBe(before + 1);
    const item = submittedBatches.at(-1).items[0];
    assert.equal(item.providerId, model);
    assert.equal(item.generationMode, 'image-to-video');
    assert.equal(item.tailImageId, 'uploaded-tail');
    assert.deepEqual(item.referenceAssetIds, []);
    assert.equal('multiShot' in item, false, 'H3/Wan 不发送可灵智能分镜参数');
    await motionCard.locator('.video-frame-tail').hover();
    await motionCard.getByRole('button', { name: '移除尾帧', exact: true }).click();
    await expect(motionCard.getByTestId('video-generation-mode')).toContainText('全能参考');
    await expect(motionCard.getByText('添加尾帧图', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '生成 1 条视频', exact: true }).click();
    await expect.poll(() => submittedBatches.length).toBe(before + 2);
    assert.equal(submittedBatches.at(-1).items[0].generationMode, 'reference-to-video');
    assert.equal(submittedBatches.at(-1).items[0].tailImageId, null);
  }
  await page.screenshot({ path: path.resolve('outputs/video-step-tail-frame-restored.png'), fullPage: true });

  await cards.filter({ hasText: '素材 B' }).click();
  const workspace = page.locator('.video-workspace-prototype');
  const initialBox = await workspace.boundingBox();
  for (const count of [4, 10]) {
    while (await page.locator('.video-motion-card').count() < count) {
      await page.getByRole('button', { name: '添加描述', exact: true }).click();
    }
    const box = await workspace.boundingBox();
    assert.ok(Math.abs(box.height - initialBox.height) <= 1, '描述数量不得撑高工作区');
    const list = page.locator('.video-motion-list').first();
    assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight), '多条描述在右栏内部滚动');
  }
  const timeline = page.getByRole('slider', { name: '视频进度' });
  for (const [width, height] of [[1536, 900], [1280, 720], [1024, 720]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(async () => page.locator('.video-player').evaluate(video => video.videoWidth)).toBe(360);
      await expect.poll(async () => {
        const video = await page.locator('.video-player').boundingBox();
        const controls = await page.locator('.stage-controls').boundingBox();
        return video && controls && Math.abs(video.width / video.height - 0.75) < 0.02 && controls.y + controls.height <= height;
      }).toBe(true);
      const timelineBox = await timeline.boundingBox();
      const controlsBox = await page.locator('.stage-controls').boundingBox();
      assert.ok(timelineBox.width >= controlsBox.width * 0.85 && timelineBox.height >= 20, '进度条占满独立一行并留有点击区域');
      assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth + 1), '整页不因多条描述产生滚动');
      for (const selector of ['.video-add-action', '.video-create-action']) {
        const button = await page.locator(selector).boundingBox();
        assert.ok(button.y >= 0 && button.y + button.height <= height, '添加与生成按钮固定在当前窗口内');
      }
      await page.screenshot({ path: path.resolve(`outputs/video-layout-10-descriptions-${width}-${theme}.png`) });
    }
  }
  await page.locator('.video-player').evaluate((video) => video.pause());
  await timeline.press('Home');
  const timelineBox = await timeline.boundingBox();
  await timeline.click({ position: { x: Math.round(timelineBox.width * 0.75), y: 10 } });
  await expect.poll(() => page.locator('.video-player').evaluate((video) => video.currentTime)).toBeGreaterThan(0.6);
  const errorPrefix = 'MiniMax H3: image size 4342×6513, expected each side in [256, 5760]';
  const longError = `${errorPrefix}\n${'参考图处理失败。\n'.repeat(90)}${'x'.repeat(600)}`;
  videoJobs.push({
    id: 'job-h3-failed', shotId: 'shot-2', providerId: 'minimax-h3', model: 'minimax-h3',
    templateId: null, prompt: '生成失败的描述', durationSec: 5, status: 'failed',
    displayName: '失败任务', errorMessage: longError, generationMode: 'reference-to-video',
  });
  for (const status of ['pending', 'running', 'needs_check', 'deferred']) {
    videoJobs.push({ id: `job-${status}`, shotId: 'shot-2', status, providerId: 'minimax-h3', durationSec: 5 });
  }
  await page.reload();
  await expect(setSelect).toHaveValue('set-1');
  const shotTwo = page.getByRole('button', { name: '分镜 2', exact: true });
  await expect(shotTwo).toHaveAccessibleDescription(/1 条已完成.*4 条生成中.*1 条失败/);
  await shotTwo.click();
  await cards.filter({ hasText: '素材 B' }).click();
  await expect.poll(() => page.locator('.video-player').evaluate(video => video.videoWidth)).toBe(360);
  const failedCard = cards.filter({ hasText: '失败任务' });
  await expect(failedCard.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await expect(page.getByText(errorPrefix, { exact: false })).toHaveCount(0);
  const errorButton = failedCard.getByRole('button', { name: '查看报错详情' });
  const playerBox = await page.locator('.video-player').boundingBox();
  await errorButton.press('Enter');
  const errorDialog = page.getByRole('dialog', { name: '视频任务报错详情' });
  await expect(errorDialog).toBeVisible();
  await expect(errorDialog.locator('p')).toHaveText(longError);
  assert.ok(await errorDialog.locator('.dialog-body').evaluate((body) => (
    body.scrollHeight > body.clientHeight && body.scrollWidth <= body.clientWidth + 1
  )), '长报错在弹窗内纵向滚动');
  assert.deepEqual(await page.locator('.video-player').boundingBox(), playerBox, '弹窗不得改变视频预览尺寸');
  await page.keyboard.press('Escape');
  await expect(errorDialog).toHaveCount(0);
  await expect(errorButton).toBeFocused();
  await sceneTab.click();
  await videoTab.click();
  await errorButton.click();
  await expect(errorDialog).toBeVisible();
  await page.goBack();
  await expect(sceneTab).toHaveAttribute('aria-selected', 'true');
  await expect(errorDialog).toHaveCount(0);
  await page.goForward();
  await expect(videoTab).toHaveAttribute('aria-selected', 'true');
  await expect(errorDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(errorDialog).toHaveCount(0);
  await expect(promptInput).toHaveValue(videoJobs[1].prompt);
  const mixcutContext = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === '/api/projects/p1/final-edit/context' && url.searchParams.get('shotSetId') === 'set-1';
  });
  await nextMixcut.click();
  await expect(page).toHaveURL(/\?tab=final-edit&filmShotSet=set-1$/);
  await mixcutContext;

  // 无分镜组时两条路径都能继续。工位创建失败仍留在空态，并可直接重试。
  shotSets = [];
  await page.goto(`${baseUrl}/projects/p1?tab=video`);
  const emptyTitle = page.getByText('还没有可用于生成视频的分镜组', { exact: true });
  const useFreeSet = page.getByRole('button', { name: '使用自由素材工位直接传图', exact: true });
  await expect(emptyTitle).toBeVisible();
  await page.getByRole('button', { name: '去第 2 步建分镜组', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=storyboard$/);
  await page.getByRole('tab', { name: '视频', exact: true }).click();
  await useFreeSet.click();
  await expect(page.getByRole('alert').filter({ hasText: '打开自由素材工位失败：工位暂时不可用' })).toBeVisible();
  await expect(emptyTitle).toBeVisible();
  await useFreeSet.click();
  await expect(setSelect).toHaveValue('free-set');
  await expect(page.getByText('添加首帧图', { exact: true })).toBeVisible();

  // 只剩自由工位时，清除记忆再进入也会直达。
  await page.evaluate(() => localStorage.removeItem('creative-studio:video-shot-set:p1'));
  await page.reload();
  await expect(setSelect).toHaveValue('free-set');

  await page.getByLabel(/添加首帧图/).setInputFiles({ name: 'free.png', mimeType: 'image/png', buffer: imageFixture });
  const deleteShot = page.getByRole('button', { name: '删掉这张图', exact: true });
  await deleteShot.click();
  const shotDeleteDialog = page.getByRole('dialog', { name: '删掉这张图？', exact: true });
  await expect(shotDeleteDialog).toBeVisible();
  await shotDeleteDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual(deleteRequests, [], '取消时不得删除自由工位图片');
  await deleteShot.click();
  await shotDeleteDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByText('添加首帧图', { exact: true })).toBeVisible();

  const deleteSet = page.getByRole('button', { name: '删除这个自由素材工位', exact: true });
  await deleteSet.click();
  const setDeleteDialog = page.getByRole('dialog', { name: '删除自由素材工位「自由素材工位」？', exact: true });
  await expect(setDeleteDialog).toContainText('视频文件保留在本地磁盘上，不会被删除');
  await setDeleteDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(emptyTitle).toBeVisible();
  assert.deepEqual(deleteRequests, ['free-shot', 'free-set']);

  // 同一返工目标以深链接打开，常规切步骤保留当前候选及未提交提示词。
  await page.goto(`${baseUrl}/projects/p1?tab=video&filmGroup=rework-group&filmShotSet=set-1&filmClip=clip-1`);
  const rework = page.getByTestId('film-rework');
  await rework.getByLabel('返工视频候选').selectOption('rework-job-succeeded');
  const reworkPrompt = rework.getByLabel('返工提示词');
  await reworkPrompt.fill('同一个返工目标的草稿');
  const isReworkRead = (request) => request.method() === 'GET' && new URL(request.url()).pathname === reworkPath;
  await page.waitForRequest(isReworkRead);
  await page.waitForRequest(isReworkRead);
  const reworkPreview = rework.locator('video');
  await reworkPreview.evaluate((video) => video.play());
  await expect.poll(() => reworkPreview.evaluate((video) => !video.paused && video.currentTime > 0.2)).toBe(true);
  await sceneTab.click();
  await expect(sceneTab).toHaveAttribute('aria-selected', 'true');
  await expect(reworkPreview).toBeAttached();
  await expect.poll(() => reworkPreview.evaluate((video) => video.paused)).toBe(true);
  const reworkPosition = await reworkPreview.evaluate((video) => video.currentTime);
  const hiddenReworkReads = reworkReads;
  await page.waitForTimeout(3700);
  assert.equal(reworkReads, hiddenReworkReads, '隐藏返工跨过两个周期无读取');
  assert.equal(await reworkPreview.evaluate((video) => video.currentTime), reworkPosition, '返工播放头保持静止');
  await Promise.all([page.waitForRequest(isReworkRead), videoTab.click()]);
  await expect(reworkPrompt).toHaveValue('同一个返工目标的草稿');
  await expect.poll(() => reworkPreview.evaluate((video) => video.paused)).toBe(true);
  await page.waitForTimeout(500);
  assert.equal(reworkReads, hiddenReworkReads + 1, '重新进入返工只轻刷一次');

  assert.deepEqual(pageErrors, [], '页面不应出现运行时异常');
  assert.deepEqual(projectPatches, [], '视频页不得再提交并发设置等生产参数');
  console.log('video-step-settings.playwright.test.mjs: ok (saved settings follow the selected clip, direct editing, intersection durations + provider switch, editable prompts without focus loss, fill-empty-only, generate-missing-only, reject with reason + restore + hide-rejected, no concurrency control, default and remembered set, job status, empty state, free asset deletion and mixcut navigation)');
} finally {
  await browser?.close();
  const exited = new Promise((resolve) => server.once('exit', resolve));
  if (server.exitCode === null) { server.kill('SIGTERM'); await exited; }
  fs.rmSync(root, { recursive: true, force: true });
}
