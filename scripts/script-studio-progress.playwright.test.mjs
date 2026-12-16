/** npm run build && node scripts/script-studio-progress.playwright.test.mjs
 * 真实生产前端 + 受控 API 夹具：运行中逐条展示、继续轮询、取消保留、真实错误提示。
 * 临时数据根、调度器关闭；不读取用户项目，不调用真实模型。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'script-studio-progress-'));
const socket = net.createServer();
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [
  path.resolve(process.env.SCRIPT_STUDIO_STANDALONE ?? '.next/standalone', 'server.js'),
], {
  env: { ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1', NODE_ENV: 'production',
    CREATIVE_STUDIO_DEPLOYMENT_MODE: 'local', CREATIVE_STUDIO_DATA_ROOT: root, CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0' },
  stdio: 'ignore',
});
let browser;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error('fixture server exited');
    try { ready = (await fetch(baseUrl)).ok; } catch { /* starting */ }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'fixture server ready');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const startedAt = new Date(Date.now() - 20_000).toISOString();
  let state = { status: 'running', succeededCount: 0, failedCount: 0 };
  let painMode = false;
  let extraction;
  let extractionRetries = 0;
  const evidenceDir = path.resolve('outputs/04-测试与验收/2026-12-16-团队生产超时与批量视频包装修复');
  fs.mkdirSync(evidenceDir, { recursive: true });
  let submitted;
  const painOpportunity = { version: 'pain-solving-v1', path: 'direct', audience: '靠坐看剧的人', scenario: '晚上看剧', problem: '头颈缺少承托',
    main: { label: '高靠背承托', factIds: ['point-1'] }, support: null, proposition: '靠坐看剧时高靠背承托头颈', matchReason: '高靠背事实对应承托需求' };
  let polls = 0;
  let pauseTaskRead;
  let distillRequests = 0;
  let savedSelection;
  let library = { id: 'library-1', revisionNumber: 1, productName: '测试沙发', sellingPoints: [
    { id: 'point-1', title: '高靠背', factText: '高靠背托住头颈', usable: 1, disabledByUser: 0, evidenceGate: 'passed' },
    { id: 'point-2', title: '柔软扶手', factText: '扶手包覆面料', usable: 1, disabledByUser: 0, evidenceGate: 'passed' },
    { id: 'point-3', title: '未核验参数', factText: '未核验的内容', usable: 0, disabledByUser: 0, evidenceGate: 'failed' },
  ] };
  const snapshot = () => extraction ? {
    id: extraction.id ?? 'task-fixture', projectId: 'p1', requestedCount: 1, mode: 'first_extraction',
    status: extraction.status, currentStage: extraction.status === 'failed' ? 'failed' : 'extract',
    succeededCount: 0, failedCount: 0, errorCode: extraction.errorCode, errorMessage: extraction.errorMessage,
    inputSnapshot: { extractOnly: true, targetDurationSec: 15, providerId: 'fixture-provider', providerModel: 'DeepSeek-V4-1-Flash-OpenAi' },
    startedAt, updatedAt: startedAt, createdAt: startedAt,
    stages: [
      { seq: 1, stage: 'input_check', status: 'succeeded', payload: { extractOnly: true, targetDurationSec: 15 } },
      { seq: 2, stage: 'read_pages', status: 'succeeded', payload: { imageCount: 1, totalTiles: 10 } },
      { seq: 3, stage: 'extract', status: extraction.stageStatus, startedAt,
        finishedAt: extraction.stageStatus === 'running' ? null : new Date().toISOString(),
        payload: extraction.payload, errorCode: extraction.errorCode },
      ...(extraction.stages ?? []),
    ],
  } : ({
    id: 'task-fixture', projectId: 'p1', requestedCount: 3, mode: 'reuse',
    ...state, currentStage: 'generate', inputSnapshot: { targetDurationSec: 15, requestedCount: 3, providerModel: 'fixture', ...(painMode ? { productionMode: 'pain_solving_15s' } : {}) },
    startedAt, updatedAt: startedAt, createdAt: startedAt,
    stages: [...(painMode ? [{ stage: 'plan', status: 'succeeded', payload: { opportunityCount: 1, shortageCount: 2, painPlanning: { shortageReason: '只有一个有依据的内容机会' } } }] : []), { stage: 'generate', status: state.status === 'running' ? 'running' : 'succeeded',
      startedAt, finishedAt: state.status === 'running' ? null : new Date().toISOString(),
      payload: { generated: state.succeededCount, requested: 3, errors: state.status === 'partial' ? ['Gemini 返回了无效 JSON。'] : [] } }],
  });
  const script = (index) => ({
    id: `script-${index}`, projectId: 'p1', generationTaskId: 'task-fixture', currentRevisionId: `revision-${index}`,
    createdAt: startedAt, updatedAt: startedAt,
    currentRevision: {
      id: `revision-${index}`, revisionNumber: 1, origin: 'ai_generate', createdAt: startedAt,
      contentJson: JSON.stringify({ ...(painMode ? { productionMode: 'pain_solving_15s', painSolving: painOpportunity } : {}), title: `已完成的脚本${index}`, fullScript: '沙发托住疲惫的身体，想了解这款就看看这些细节。',
        fullSubtitle: '', segments: [], sellingPointUsage: [], targetDurationSec: 15, contentCharacterCount: 28,
        estimatedNarrationDurationSec: 8, durationStatus: 'too_short', template: '场景种草' }),
      validationJson: '{}', targetDurationSec: 15,
    },
  });
  await page.route('**/api/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    let body = {};
    if (pathname === '/api/projects/p1') body = {
      id: 'p1', name: '脚本进度测试', images: [], jobs: [], provider: null, model: 'fixture',
      status: 'draft', concurrency: 2, maxAttempts: 1, prompt: '',
    };
    else if (pathname.endsWith('/script-studio/tasks/task-fixture/cancel')) {
      if (extraction) extraction = { ...extraction, status: 'cancelled' };
      else state = { ...state, status: 'cancelled' };
      body = { task: snapshot() };
    } else if (pathname.endsWith('/script-studio/tasks/task-fixture/retry')) {
      assert.equal(route.request().method(), 'POST');
      assert.deepEqual(route.request().postDataJSON(), {}, '以原任务作为重试依据');
      extractionRetries++;
      extraction = { id: 'task-fixture-retry', status: 'running', stageStatus: 'running', payload: {} };
      body = { task: snapshot(), created: true };
    } else if (/\/script-studio\/tasks\/task-fixture(?:-retry)?$/.test(pathname)) {
      polls++; body = { task: snapshot() };
      if (pauseTaskRead) await pauseTaskRead;
    } else if (pathname.endsWith('/script-studio/tasks')) {
      if (route.request().method() === 'POST') {
        submitted = route.request().postDataJSON();
        body = { task: snapshot(), schedulerEnabled: false };
      } else body = { tasks: [snapshot()] };
    }
    else if (pathname.endsWith('/script-studio/scripts')) body = { scripts: Array.from({ length: state.succeededCount }, (_, i) => script(i + 1)) };
    else if (pathname.endsWith('/script-studio/workspace')) body = {
      scripts: Array.from({ length: state.succeededCount }, (_, i) => script(i + 1)),
      library,
      tasks: [snapshot()],
    };
    else if (pathname.endsWith('/script-studio/library')) {
      if (route.request().method() === 'POST') {
        savedSelection = route.request().postDataJSON();
        assert.equal(savedSelection.baseRevisionId, library.id);
        library = { ...library, id: `library-${library.revisionNumber + 1}`, revisionNumber: library.revisionNumber + 1,
          sellingPoints: library.sellingPoints.map((point) => {
            const edit = savedSelection.edits.find((edit) => edit.sellingPointId === point.id);
            return edit ? { ...point, usable: Number(edit.usable), disabledByUser: Number(edit.disabledByUser) } : point;
          }) };
        body = { revision: library };
      } else body = { current: library };
    } else if (pathname.endsWith('/script-studio/distilled-points')) { distillRequests++; body = { points: [] }; }
    // 面板读的是团队模型接口（`/api/team/models?kind=script`，自「团队 API 收归」后就没变过）；
    // 下面这条旧路径 `/api/providers/script` 一并保留，免得别的调用点再踩空。
    else if (pathname === '/api/team/models' && new URL(route.request().url()).searchParams.get('kind') === 'script') {
      body = [{ id: 'fixture-provider', name: '测试模型', model: 'fixture', configured: true, supportsVision: true, executionScope: 'external' }];
    }
    else if (pathname === '/api/providers/script') body = [{ id: 'fixture-provider', name: '测试模型', model: 'fixture', configured: true, supportsVision: true, executionScope: 'external' }];
    else if (pathname === '/api/providers') body = { providers: [] };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${baseUrl}/projects/p1?tab=script`);
  await expect(page.getByText('正在撰写脚本方案', { exact: true })).toBeVisible();
  await expect(page.getByText('还没有可以写脚本的素材', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '1 上传详情页', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '下一步：去生成视频 →', exact: true })).toHaveCount(0);
  state = { ...state, succeededCount: 1 };
  await expect(page.getByText('已保存 1 / 3 条，其他方案仍在生成')).toBeVisible({ timeout: 8000 });
  await expect(page.getByRole('heading', { name: /已完成的脚本1/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '再生成一组', exact: true })).toBeDisabled();
  const firstPolls = polls;
  state = { ...state, succeededCount: 2 };
  await expect(page.getByText('已保存 2 / 3 条，其他方案仍在生成')).toBeVisible();
  await expect(page.getByRole('heading', { name: /已完成的脚本2/ })).toBeVisible();
  assert.ok(polls > firstPolls, '显示结果后必须继续轮询');

  // 05 号票：隐藏时已经发出的脚本状态读取可以迟到，但不得继续轮询。
  const materialStep = page.getByRole('button', { name: '1 上传详情页', exact: true });
  const resultStep = page.getByRole('button', { name: '3 脚本方案', exact: true });
  const briefInput = page.getByPlaceholder('例如：面向 25-35 岁女性，风格自然可信，避免夸张功效，前三秒强调真实使用场景');
  await materialStep.click();
  await page.getByLabel('生产模式', { exact: true }).selectOption('standard');
  await briefInput.fill('切步骤期间保留这条创作要求');
  await resultStep.click();
  let releaseTaskRead;
  pauseTaskRead = new Promise((resolve) => { releaseTaskRead = resolve; });
  const taskGet = (request) => request.method() === 'GET' && request.url().endsWith('/script-studio/tasks/task-fixture');
  await page.waitForRequest(taskGet);
  const sceneTab = page.getByRole('tab', { name: '场景图', exact: true });
  const scriptTab = page.getByRole('tab', { name: '脚本', exact: true });
  await sceneTab.click();
  await expect(sceneTab).toHaveAttribute('aria-selected', 'true');
  const beforeRelease = polls;
  pauseTaskRead = undefined;
  releaseTaskRead();
  await page.waitForTimeout(2500);
  assert.equal(polls, beforeRelease, '隐藏脚本经过两个周期没有新轮询');
  await Promise.all([page.waitForRequest(taskGet), scriptTab.click()]);
  await expect(page.getByRole('heading', { name: /已完成的脚本2/ })).toBeVisible();
  await page.waitForTimeout(500);
  assert.equal(polls, beforeRelease + 1, '脚本恢复后只轻刷一次');
  await materialStep.click();
  await expect(briefInput).toHaveValue('切步骤期间保留这条创作要求');
  await resultStep.click();

  await page.getByRole('button', { name: '停止任务', exact: true }).click();
  await expect(page.getByText('任务已停止，已保存的脚本仍可使用。', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /已完成的脚本1/ })).toBeVisible();
  state = { status: 'partial', succeededCount: 2, failedCount: 1 };
  await page.reload();
  await expect(page.getByText('Gemini 返回了无效 JSON。', { exact: true })).toBeVisible();
  await expect(page.getByText('差异检查', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '确认可用', exact: true })).toHaveCount(0);
  // 08 号票起卖点库**默认收起**（规格 V11：默认收起、默认全选，点「展开卖点」才逐个排除），
  // 所以下面的勾选要先展开卖点库。这是外层结构变化导致的流程调整，断言本身没变：
  // 默认全选、未通过核验的不可勾、取消勾选后保存为新修订、再刷新仍是排除状态。
  const expandLibrary = async () => {
    // 先等卖点库真的画出来（刷新后是异步拉取），再按 aria-expanded 判断要不要展开。
    const toggle = page.getByRole('button', { name: /^(展开卖点|收起卖点)$/ });
    await toggle.first().waitFor({ timeout: 15_000 });
    if ((await toggle.first().getAttribute('aria-expanded')) === 'false') await toggle.first().click();
    await expect(toggle.first()).toHaveAttribute('aria-expanded', 'true');
  };
  await expandLibrary();
  // 默认收起 + 默认全选：副标题如实写「默认全选」，且没被排除的可用卖点都是勾上的。
  await expect(page.getByTestId('selling-point-summary')).toContainText('默认全选');
  await page.getByRole('button', { name: '选择 / 排除卖点', exact: true }).click();
  // 默认全选：可用卖点已经是勾上的（不用先勾一遍），未通过核验的禁用。
  await expect(page.getByRole('checkbox', { name: '保留卖点：高靠背', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '保留卖点：未核验参数', exact: true })).toBeDisabled();
  await page.getByRole('checkbox', { name: '保留卖点：高靠背', exact: true }).uncheck();
  await page.getByRole('button', { name: '保存选择', exact: true }).click();
  await expect(page.getByRole('button', { name: '选择 / 排除卖点', exact: true })).toBeVisible();
  assert.equal(savedSelection.edits.find((edit) => edit.sellingPointId === 'point-1').disabledByUser, true);
  await page.reload();
  await expandLibrary();
  // 有排除项之后副标题不再是「默认全选」。
  await expect(page.getByTestId('selling-point-summary')).toContainText('排除 1 个');
  await page.getByRole('button', { name: '选择 / 排除卖点', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '保留卖点：高靠背', exact: true })).not.toBeChecked();
  await page.getByRole('checkbox', { name: '保留卖点：高靠背', exact: true }).check();
  await page.getByRole('button', { name: '保存选择', exact: true }).click();
  await expect(page.getByRole('button', { name: '选择 / 排除卖点', exact: true })).toBeVisible();
  assert.equal(savedSelection.edits.find((edit) => edit.sellingPointId === 'point-1').disabledByUser, false);
  assert.equal(distillRequests, 0, '默认页面不再请求第二份提炼列表');
  painMode = true;
  state = { status: 'succeeded', succeededCount: 1, failedCount: 0 };
  await page.reload();
  await expect(page.getByText('目标 3 条，找到 1 个内容机会，已保存 1 条。')).toBeVisible();
  await expect(page.getByText(/这部分不计为生成失败/)).toBeVisible();
  await expect(page.getByRole('button', { name: '补跑缺失条目', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('再生成模式')).toHaveValue('pain_solving_15s');
  await expect(page.getByLabel('再生成时长')).toBeDisabled();
  await page.getByText('查看内容策划依据 · 直接解决').click();
  await expect(page.getByText('核心问题：头颈缺少承托')).toBeVisible();
  await expect(page.getByRole('button', { name: '换一个框架/钩子', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '再生成一组', exact: true }).click();
  await expect.poll(() => submitted?.productionMode).toBe('pain_solving_15s');
  assert.equal(submitted.targetDurationSec, 15);
  assert.match(submitted.requestKey, /^regenerate-group:/);
  await page.reload();
  await page.getByRole('button', { name: '返回第 1 页', exact: true }).click();
  await page.getByLabel('生产模式', { exact: true }).selectOption('pain_solving_15s');
  await expect(page.getByText('先筛选有依据的内容机会，再生成脚本；机会不足时少产，不凑数量。')).toBeVisible();
  await page.screenshot({ path: path.join(evidenceDir, 'script-pain-mode-form.png'), fullPage: true });
  submitted = undefined;
  await page.getByRole('button', { name: '分析并生成脚本', exact: true }).click();
  await expect.poll(() => submitted?.productionMode).toBe('pain_solving_15s');
  assert.equal(submitted.targetDurationSec, 15);
  await page.reload();
  await page.getByText('查看内容策划依据 · 直接解决').click();
  await page.screenshot({ path: path.join(evidenceDir, 'script-pain-mode-results.png'), fullPage: true });
  await page.getByRole('button', { name: '下一步：去生成视频 →', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=video$/);
  const failedExtraction = {
    status: 'failed', stageStatus: 'failed', payload: {},
    errorCode: 'script_studio_task_failed',
    errorMessage: '公司 DeepSeek (openai-compatible) 请求失败（HTTP 408）：上游请求超时',
  };
  extraction = failedExtraction;
  state = { status: 'failed', succeededCount: 0, failedCount: 0 };
  await page.goto(`${baseUrl}/projects/p1?tab=script`);
  await expect(page.getByRole('heading', { name: '任务未通过' })).toBeVisible();
  await expect(page.getByText('读取 1 张详情页，切分为 10 个可读区域', { exact: true })).toBeVisible();
  const timeoutCopy = '识图请求超时，未取得候选卖点';
  const checkTimeout = async () => {
    await expect(page.getByText(timeoutCopy, { exact: true }).first()).toBeVisible();
    assert.ok(await page.getByText(timeoutCopy, { exact: true }).count() >= 2, '时间线与右栏都解释超时');
    await expect(page.getByText('任务状态：失败', { exact: true })).toBeVisible();
    await expect(page.getByText(/HTTP 408|上游请求超时/)).toHaveCount(0);
    await expect(page.getByText(/候选卖点\s*0 条|已找到 0 条候选卖点|^识别中$/)).toHaveCount(0);
    await expect(page.getByText('未取得结果', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: '使用本次模型重试', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '返回素材', exact: true })).toBeVisible();
  };
  await checkTimeout();
  await page.screenshot({ path: path.join(evidenceDir, '02-识图超时-浅色.png'), fullPage: true });

  await page.setViewportSize({ width: 1024, height: 720 });
  await page.evaluate(() => localStorage.setItem('creative-studio-theme', 'dark'));
  await page.reload();
  await checkTimeout();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), '窄屏没有横向滚动');
  await page.screenshot({ path: path.join(evidenceDir, '02-识图超时-深色窄屏.png'), fullPage: true });

  await page.getByRole('button', { name: '返回素材', exact: true }).click();
  await expect(page.getByText('当前项目已有可复用卖点库，未上传新素材时也可直接生成。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^2 / }).click();

  extraction = { ...failedExtraction, errorCode: 'invalid_input',
    errorMessage: '详情页中没有提取到可识别的卖点', payload: { candidateCount: 0, productName: '测试沙发' } };
  await page.reload();
  await expect(page.getByText(/归并后得到候选卖点 0 条/)).toBeVisible();
  await expect(page.getByText('0 条', { exact: true })).toBeVisible();
  await expect(page.getByText(timeoutCopy, { exact: true })).toHaveCount(0);

  const conflict = '检测到疑似多个不同商品（第 1 页识别为「测试沙发」，第 2 页识别为「测试柜」），请确认所有详情页属于同一商品后再生成';
  extraction = { ...failedExtraction, errorCode: 'invalid_input', errorMessage: conflict,
    payload: { candidateCount: 2, productName: '测试沙发', conflict: { pageIndexes: [0, 1] } } };
  await page.reload();
  await expect(page.getByText('2 条', { exact: true })).toBeVisible();
  await expect(page.getByText(conflict, { exact: true }).first()).toBeVisible();

  extraction = { ...failedExtraction, errorCode: 'vision_timeout', errorMessage: '部分识图请求超时，已取得 1 条候选卖点',
    payload: { candidateCount: 1 } };
  await page.reload();
  await expect(page.getByText('1 条', { exact: true })).toBeVisible();
  await expect(page.getByText('部分识图请求超时', { exact: true }).first()).toBeVisible();

  extraction = { ...failedExtraction, errorMessage: '无效模型 JSON：fixture-private-fragment', payload: undefined };
  await page.reload();
  await expect(page.getByText('识图未完成，未取得候选卖点', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/fixture-private-fragment|超时|^识别中$/)).toHaveCount(0);

  extraction = { ...failedExtraction, stageStatus: 'succeeded', errorMessage: '卖点库写入失败，旧版本仍可使用',
    payload: { candidateCount: 2, productName: '测试沙发' },
    stages: [{ seq: 4, stage: 'save_library', status: 'failed', payload: {} }],
  };
  await page.reload();
  await expect(page.getByText('卖点库写入失败，旧版本仍可使用', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/归并后得到候选卖点 2 条/)).toBeVisible();

  extraction = { status: 'running', stageStatus: 'running', payload: {} };
  await page.reload();
  await expect(page.getByText('识别中', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '停止任务', exact: true }).click();
  await expect(page.getByText('任务状态：已停止', { exact: true })).toBeVisible();
  await expect(page.getByText('识图已停止', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^(识别中|进行中|提取中)$/)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('识图已停止', { exact: true }).first()).toBeVisible();

  await page.getByRole('button', { name: '返回素材', exact: true }).click();
  await page.getByRole('button', { name: '下一步：挑选爆文模板', exact: true }).click();
  await expect(page.getByRole('heading', { name: '挑选爆文模板', exact: true })).toBeVisible();
  assert.equal(extractionRetries, 0, '复用已有卖点库不能重发已取消的任务');

  extraction = { status: 'queued', stageStatus: 'running', errorCode: 'execution_deferred', payload: {} };
  await page.reload();
  await expect(page.getByText('任务状态：排队中', { exact: true })).toBeVisible();
  await expect(page.getByText('等待识图名额', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^(已完成|未取得结果|未记录候选卖点结果)$/)).toHaveCount(0);

  extraction = failedExtraction;
  await page.reload();
  await checkTimeout();
  await page.getByRole('button', { name: '使用本次模型重试', exact: true }).click();
  await expect(page.getByText('AI 正在提取详情页卖点', { exact: true })).toBeVisible();
  await expect(page.getByText('本次模型：DeepSeek-V4-1-Flash-OpenAi', { exact: true })).toBeVisible();
  assert.equal(extractionRetries, 1);
  library = { id: 'library-retry', revisionNumber: library.revisionNumber + 1, productName: '重试柜', sellingPoints: [
    { id: 'retry-point', title: '层板可调', factText: '层板可调节', detailText: '可调整层板位置，容纳不同高度的物品。',
      detailStatus: 'verified', usable: 1, disabledByUser: 0, evidenceGate: 'skipped' },
  ] };
  extraction = { ...extraction, status: 'succeeded', stageStatus: 'succeeded',
    payload: { candidateCount: 1, productName: '重试柜' },
    stages: [{ seq: 4, stage: 'save_library', status: 'succeeded',
      payload: { libraryRevisionId: library.id, revisionNumber: library.revisionNumber } }],
  };
  await expect(page.getByText(/卖点库已就绪/).first()).toBeVisible();
  await expect(page.getByTestId('selling-point-summary')).toContainText('1 个有效卖点');
  await expect(page.getByText(/识图请求超时|已找到 0 条候选卖点|^识别中$/)).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const toggle = page.getByRole('button', { name: '展开卖点', exact: true });
  if (await toggle.isVisible()) await toggle.click();
  await expect(page.getByText('层板可调', { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(evidenceDir, '02-识图重试成功.png'), fullPage: true });

  assert.deepEqual(pageErrors, [], '页面不应出现运行时异常');
  console.log('script-studio-progress.playwright.test.mjs: ok (early results, continued polling, cancellation, actual error, pain mode submit/regeneration/shortage/details, extraction terminal states and retry)');
} finally {
  await browser?.close();
  const exited = new Promise((resolve) => server.once('exit', resolve));
  if (server.exitCode === null) { server.kill('SIGTERM'); await exited; }
  fs.rmSync(root, { recursive: true, force: true });
}
