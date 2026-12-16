import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// dataRoot 必须指向独立测试根,并在动态导入依赖模块前设置
const externalDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-video-queue-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = externalDataRoot;

const dbModule = await import('../lib/db.ts');
const queueModule = await import('../lib/video-queue.ts');
const providersModule = await import('../lib/video-providers/index.ts');

const db = dbModule.getDb();

db.prepare(`
  INSERT INTO providers (id, name, baseUrl, apiKey, model, type, enabled)
  VALUES ('provider-x', '测试供应商', 'http://fake.example', 'fake-key', 'model-x', 'openai-compatible', 1)
`).run();

function insertProject(id: string): void {
  db.prepare(`
    INSERT INTO projects (id, name, providerId, model, prompt)
    VALUES (?, '测试项目', 'provider-x', 'model-x', 'prompt')
  `).run(id);
}

function insertImageAsset(id: string, projectId: string, usage = ''): void {
  db.prepare(`
    INSERT INTO image_assets (id, projectId, role, filename, path, mimeType, usage)
    VALUES (?, ?, 'input', ?, ?, 'image/png', ?)
  `).run(id, projectId, `${id}.png`, `/tmp/${id}.png`, usage);
}

function insertProvider(id: string, type: string, model = 'model-a'): void {
  db.prepare(`
    INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, baseUrl, apiKey, accessKey, secretKey)
    VALUES (?, ?, ?, '', '', '', ?, 1, 'http://fake.example', 'fake-key', 'ak', 'sk')
  `).run(id, `${id} 名称`, type, model);
}

function insertVideoJob(
  id: string,
  projectId: string,
  overrides: {
    status?: string;
    providerId?: string;
    model?: string;
    tailImageId?: string | null;
    maxAttempts?: number;
    createdAt?: string;
  } = {},
): void {
  db.prepare(`
    INSERT INTO video_jobs (id, projectId, sourceImageId, tailImageId, providerId, model, prompt, durationSec, status, maxAttempts, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, 'prompt', 5, ?, ?, ?)
  `).run(
    id,
    projectId,
    'img-' + projectId,
    overrides.tailImageId ?? null,
    overrides.providerId ?? 'fake-kling',
    overrides.model ?? 'model-a',
    overrides.status ?? 'pending',
    overrides.maxAttempts ?? 1,
    overrides.createdAt ?? new Date().toISOString(),
  );
}

// 首次提交必须把同项目、专用 usage 的尾帧路径与 MIME 传给适配器。
{
  insertProject('project-tail-submit');
  insertImageAsset('img-project-tail-submit', 'project-tail-submit');
  insertImageAsset('tail-project-tail-submit', 'project-tail-submit', 'video_tail_frame');
  insertProvider('tail-submit-provider', 'jimeng', 'doubao-seedance-2-0-260128');
  insertVideoJob('tail-submit-job', 'project-tail-submit', {
    providerId: 'tail-submit-provider',
    model: 'doubao-seedance-2-0-260128',
    tailImageId: 'tail-project-tail-submit',
  });
  let tailSubmitCalls = 0;
  let submittedTailPath: string | undefined;
  let submittedTailMime: string | undefined;
  providersModule.registerTestVideoAdapter('jimeng', {
    tailFrameCapability: () => ({ supported: true, protocol: 'ark-content-roles' }),
    submit: async (request) => {
      tailSubmitCalls += 1;
      submittedTailPath = request.tailImagePath;
      submittedTailMime = request.tailMimeType;
      return { providerTaskId: 'remote-tail-submit-1', rawResponse: null };
    },
    poll: async () => ({ status: 'failed', errorMessage: 'test complete', rawResponse: null }),
    minimumPollingTimeoutMs: () => 0,
  });
  await queueModule.runVideoQueue({
    projectId: 'project-tail-submit',
    concurrency: 1,
    timeoutMs: 60_000,
  });
  assert.equal(tailSubmitCalls, 1, 'tail-frame job must submit exactly once');
  assert.equal(submittedTailPath, '/tmp/tail-project-tail-submit.png');
  assert.equal(submittedTailMime, 'image/png');
}

// 已有远端 task_id 时只补抓结果；即使本地尾帧资产已经不在，也不得重新 submit。
{
  insertProject('project-tail-resume');
  insertImageAsset('img-project-tail-resume', 'project-tail-resume');
  insertProvider('tail-resume-provider', 'jimeng', 'doubao-seedance-2-0-260128');
  insertVideoJob('tail-resume-job', 'project-tail-resume', {
    status: 'needs_check',
    providerId: 'tail-resume-provider',
    model: 'doubao-seedance-2-0-260128',
    tailImageId: 'already-removed-tail',
  });
  db.prepare(`UPDATE video_jobs SET providerTaskId = 'remote-tail-resume-1' WHERE id = 'tail-resume-job'`).run();
  let resumeSubmitCalls = 0;
  providersModule.registerTestVideoAdapter('jimeng', {
    tailFrameCapability: () => ({ supported: true, protocol: 'ark-content-roles' }),
    submit: async () => {
      resumeSubmitCalls += 1;
      return { providerTaskId: 'must-not-exist', rawResponse: null };
    },
    poll: async () => ({ status: 'failed', errorMessage: 'test complete', rawResponse: null }),
    minimumPollingTimeoutMs: () => 0,
  });
  await queueModule.runVideoQueue({
    projectId: 'project-tail-resume',
    concurrency: 1,
    timeoutMs: 60_000,
  });
  assert.equal(resumeSubmitCalls, 0, '持有 task_id 的尾帧任务不得因本地资产缺失而重新提交');
}

function videoJobStatus(id: string): string {
  return (db.prepare(`SELECT status FROM video_jobs WHERE id = ?`).get(id) as { status: string }).status;
}

function videoJobAttempt(id: string): number {
  return (db.prepare(`SELECT attempt FROM video_jobs WHERE id = ?`).get(id) as { attempt: number }).attempt;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForStatus(id: string, statuses: string[], timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = videoJobStatus(id);
  while (Date.now() < deadline) {
    if (statuses.includes(last)) return last;
    await sleep(25);
    last = videoJobStatus(id);
  }
  return last;
}

// 基础钳制与默认值
assert.equal(queueModule.DEFAULT_VIDEO_TIMEOUT_MS, 15 * 60_000, '默认轮询窗口应提高到 15 分钟');
assert.equal(queueModule.DEFAULT_VIDEO_MAX_ATTEMPTS, 2, '运行时重试上限默认 2');
assert.equal(queueModule.providerConcurrencyLimit('kling'), null, '内置 kling 闸门已移除，默认不限速');
assert.equal(queueModule.providerConcurrencyLimit('jimeng'), null, '未列出的供应商不限速');

// VIDEO_TIMEOUT_MS 环境变量覆盖与钳制(子进程验证,避免污染本进程模块缓存)
{
  const { execFileSync } = await import('node:child_process');
  const probe = (code: string): string => execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
  }).trim();
  const value = probe(`
    process.env.VIDEO_TIMEOUT_MS = '120000';
    const { DEFAULT_VIDEO_TIMEOUT_MS } = await import('./lib/video-queue.ts');
    console.log(DEFAULT_VIDEO_TIMEOUT_MS);
  `);
  assert.equal(value, '120000', 'VIDEO_TIMEOUT_MS 必须可覆盖默认窗口');
  const clamped = probe(`
    process.env.VIDEO_TIMEOUT_MS = '10';
    const { DEFAULT_VIDEO_TIMEOUT_MS } = await import('./lib/video-queue.ts');
    console.log(DEFAULT_VIDEO_TIMEOUT_MS);
  `);
  assert.equal(clamped, '60000', '过小的 VIDEO_TIMEOUT_MS 必须被钳制到 1 分钟');
}

// 领取顺序与 createdAt 一致(不是 uuid 随机序)
{
  insertProject('project-order');
  insertImageAsset('img-project-order', 'project-order');
  insertProvider('fake-kling', 'kling');
  insertVideoJob('job-old', 'project-order', { createdAt: '2026-08-01T00:00:00.000Z' });
  insertVideoJob('job-new', 'project-order', { createdAt: '2026-08-02T00:00:00.000Z' });
  const first = queueModule.claimNextVideoJob('project-order');
  assert.equal(first.job?.id, 'job-old', '领取顺序必须与 createdAt 一致');
  const second = queueModule.claimNextVideoJob('project-order');
  assert.equal(second.job?.id, 'job-new', '第二条领取紧随其后');
  // 释放这两个 running 名额,避免影响后续闸门测试的计数
  db.prepare(`UPDATE video_jobs SET status = 'succeeded' WHERE id IN ('job-old', 'job-new')`).run();
  // 批量提交的整批任务共享同一 createdAt,批内决胜必须走 rowid(提交顺序),
  // 不得回落到 id(UUID)随机序——与列表 API 的排序口径一致。
  // id 必须按逆字典序插入:顺序命名(1→2→3)会让 ORDER BY id 与 ORDER BY rowid
  // 结果相同,断言退化成恒真,bug 存在时也绿。
  const batchCreatedAt = '2026-08-03T00:00:00.000Z';
  insertVideoJob('job-batch-c', 'project-order', { createdAt: batchCreatedAt });
  insertVideoJob('job-batch-b', 'project-order', { createdAt: batchCreatedAt });
  insertVideoJob('job-batch-a', 'project-order', { createdAt: batchCreatedAt });
  assert.equal(queueModule.claimNextVideoJob('project-order').job?.id, 'job-batch-c', '批内同 createdAt 时按 rowid 领取(提交顺序)');
  assert.equal(queueModule.claimNextVideoJob('project-order').job?.id, 'job-batch-b', '批内第二条按提交顺序领取');
  assert.equal(queueModule.claimNextVideoJob('project-order').job?.id, 'job-batch-a', '批内第三条按提交顺序领取');
  db.prepare(`UPDATE video_jobs SET status = 'succeeded' WHERE id IN ('job-batch-a', 'job-batch-b', 'job-batch-c')`).run();
}

// needs_check 自动续跑领取:持有远端 task_id 的任务转 running 继续轮询
{
  insertProject('project-resume');
  insertImageAsset('img-project-resume', 'project-resume');
  insertVideoJob('resume-job', 'project-resume', { status: 'needs_check' });
  db.prepare(`UPDATE video_jobs SET providerTaskId = 'remote-task-1' WHERE id = 'resume-job'`).run();
  const claimed = queueModule.claimNeedsCheckVideoJob('project-resume');
  assert.equal(claimed?.id, 'resume-job', 'needs_check 任务必须可自动续跑领取');
  assert.equal(videoJobStatus('resume-job'), 'running', '续跑领取后任务回到 running');
  assert.equal(videoJobAttempt('resume-job'), 1, '续跑领取会计入尝试次数');
}

// needs_check 批内同 createdAt:决胜同样走 rowid,续跑领取保持提交顺序。
// id 必须按逆字典序插入(先 b 后 a):顺序命名会让 ORDER BY id 与
// ORDER BY rowid 结果相同,断言退化成恒真,bug 存在时也绿。
{
  insertProject('project-resume-order');
  insertImageAsset('img-project-resume-order', 'project-resume-order');
  const resumeBatchCreatedAt = '2026-08-04T00:00:00.000Z';
  insertVideoJob('resume-job-b', 'project-resume-order', { status: 'needs_check', createdAt: resumeBatchCreatedAt });
  insertVideoJob('resume-job-a', 'project-resume-order', { status: 'needs_check', createdAt: resumeBatchCreatedAt });
  db.prepare(`UPDATE video_jobs SET providerTaskId = 'remote-task-b' WHERE id = 'resume-job-b'`).run();
  db.prepare(`UPDATE video_jobs SET providerTaskId = 'remote-task-a' WHERE id = 'resume-job-a'`).run();
  assert.equal(queueModule.claimNeedsCheckVideoJob('project-resume-order')?.id, 'resume-job-b', 'needs_check 批内同 createdAt 按 rowid 领取');
  assert.equal(queueModule.claimNeedsCheckVideoJob('project-resume-order')?.id, 'resume-job-a', 'needs_check 批内第二条按提交顺序续跑');
}

// --- P0-c:适配器内部 AbortError 不得误判为用户取消 ---
{
  insertProject('project-abort');
  insertImageAsset('img-project-abort', 'project-abort');
  insertProvider('abort-provider', 'kling');
  insertVideoJob('abort-job', 'project-abort', { providerId: 'abort-provider' });
  let submitCalls = 0;
  providersModule.registerTestVideoAdapter('kling', {
    submit: async () => { submitCalls += 1; return { providerTaskId: 'remote-abort-1', rawResponse: null }; },
    poll: async () => { throw new DOMException('internal timeout', 'AbortError'); },
    minimumPollingTimeoutMs: () => 0,
  });
  const run = queueModule.runVideoQueue({
    projectId: 'project-abort',
    concurrency: 1,
    timeoutMs: 60_000,
  });
  // 轮询循环首轮前有 5 秒等待,采样 5.5 秒覆盖首次轮询超时。needs_check 与
  // 续跑的 running 状态切换在同一事件循环内完成(微秒级),采样很难直接
  // 抓到 needs_check 本身,因此用持久标记验证:providerStatus 记下 needs_check,
  // attempt >= 2 证明任务被自动续跑重新领取过。
  const observed = new Set<string>();
  const deadline = Date.now() + 5_500;
  while (Date.now() < deadline) {
    observed.add(videoJobStatus('abort-job'));
    await sleep(25);
  }
  assert.ok(!observed.has('canceled'), '适配器内部超时是普通失败,不得写成 canceled(远端任务仍在跑)');
  const abortRow = db.prepare(`
    SELECT providerStatus, attempt FROM video_jobs WHERE id = 'abort-job'
  `).get() as { providerStatus: string | null; attempt: number };
  assert.equal(abortRow.providerStatus, 'needs_check', '内部超时后应转入 needs_check 等待补抓');
  assert.ok(abortRow.attempt >= 2, 'needs_check 必须被队列自动续跑重新领取');
  assert.equal(submitCalls, 1, '已有 task_id 的失败不允许重新 submit(防重复扣费)');
  queueModule.cancelVideoQueue('project-abort');
  await run.catch(() => undefined);
}

// --- P0-b:needs_check 自动续跑(队列活跃时任务不掉出自动化管线) ---
{
  insertProject('project-autoresume');
  insertImageAsset('img-project-autoresume', 'project-autoresume');
  insertProvider('autoresume-provider', 'kling');
  insertVideoJob('autoresume-job', 'project-autoresume', { providerId: 'autoresume-provider' });
  let pollCalls = 0;
  let submitCalls = 0;
  providersModule.registerTestVideoAdapter('kling', {
    submit: async () => {
      submitCalls += 1;
      return { providerTaskId: 'remote-auto-1', rawResponse: null };
    },
    poll: async () => {
      pollCalls += 1;
      if (pollCalls >= 3) return { status: 'succeeded', videoUrl: 'https://cdn.example/v.mp4', rawResponse: null };
      throw new Error('network interruption: submit error 503; fixture-private-source.png');
    },
    minimumPollingTimeoutMs: () => 0,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.startsWith('https://cdn.example/')) {
      return new Response(Buffer.from('fake-video-bytes'), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const run = queueModule.runVideoQueue({
    projectId: 'project-autoresume',
    concurrency: 1,
    timeoutMs: 60_000,
  });
  try {
    const finalStatus = await waitForStatus('autoresume-job', ['succeeded', 'failed', 'needs_check'], 30_000);
    assert.equal(finalStatus, 'succeeded', '轮询失败掉出窗口后必须自动续跑,直至取回结果');
    assert.ok(pollCalls >= 3, `预期发生多轮续跑轮询,实际 ${pollCalls} 次`);
    assert.equal(submitCalls, 1, '查询错误即使包含提交限流字样，也只能续查原已受理任务');
    const logs = db.prepare("SELECT message FROM job_logs WHERE jobId = 'autoresume-job'").pluck().all();
    assert.doesNotMatch(JSON.stringify(logs), /fixture-private-source/);
    assert.ok(videoJobAttempt('autoresume-job') >= 2, '续跑后尝试次数大于 1');
    const savedVideo = db.prepare('SELECT filename, localVideoPath FROM video_jobs WHERE id = ?').get('autoresume-job') as { filename: string; localVideoPath: string };
    assert.doesNotMatch(savedVideo.filename, /^video-autores/);
    assert.equal(path.basename(savedVideo.localVideoPath), savedVideo.filename);
    assert.equal(fs.readFileSync(savedVideo.localVideoPath, 'utf8'), 'fake-video-bytes');
  } finally {
    globalThis.fetch = originalFetch;
    queueModule.cancelVideoQueue('project-autoresume');
    await run.catch(() => undefined);
  }
}

// --- P0-d:存量库 maxAttempts=1 的旧行也能自动重试一次(运行时兜底) ---
{
  insertProject('project-retry');
  insertImageAsset('img-project-retry', 'project-retry');
  insertProvider('retry-provider', 'kling');
  insertVideoJob('retry-job', 'project-retry', { maxAttempts: 1, providerId: 'retry-provider' });
  providersModule.registerTestVideoAdapter('kling', {
    submit: async () => { throw new Error('provider down'); },
    poll: async () => { throw new Error('unreachable'); },
    minimumPollingTimeoutMs: () => 0,
  });
  await queueModule.runVideoQueue({
    projectId: 'project-retry',
    concurrency: 1,
    timeoutMs: 60_000,
  });
  assert.equal(videoJobStatus('retry-job'), 'failed', '最终失败');
  assert.equal(videoJobAttempt('retry-job'), 2, 'maxAttempts=1 的旧行也必须重试一次(运行时兜底到 2)');
}

// --- 管理员核对可只补齐结果 URL：没有远端 task_id 也必须能被补下载领取 ---
{
  insertProject('project-result-url-only');
  insertImageAsset('img-project-result-url-only', 'project-result-url-only');
  insertProvider('result-url-only-provider', 'openai-video');
  insertVideoJob('result-url-only-job', 'project-result-url-only', {
    status: 'needs_check', providerId: 'result-url-only-provider',
  });
  db.prepare(`UPDATE video_jobs SET providerTaskId = NULL, providerStatus = 'download_failed',
    remoteVideoUrl = 'https://download.example.test/result.mp4' WHERE id = 'result-url-only-job'`).run();
  const claimed = queueModule.claimNeedsCheckVideoJob('project-result-url-only');
  assert.equal(claimed?.id, 'result-url-only-job', 'result URL only tasks must enter download-only recovery');
}

// --- 提交限流退避:429/5xx 不消耗 maxAttempts,冷却退避,重排有界 ---
{
  assert.equal(queueModule.isRateLimitedSubmitError('Video gateway submit error 429: rate limited'), true);
  assert.equal(queueModule.isRateLimitedSubmitError('Video gateway submit error 503: overloaded'), true);
  assert.equal(queueModule.isRateLimitedSubmitError('Video gateway submit error 400: bad request'), false);

  insertProject('project-ratelimit');
  insertImageAsset('img-project-ratelimit', 'project-ratelimit');
  insertProvider('ratelimit-provider', 'kling');
  insertVideoJob('ratelimit-job', 'project-ratelimit', { providerId: 'ratelimit-provider' });
  let rlSubmitCalls = 0;
  providersModule.registerTestVideoAdapter('kling', {
    submit: async () => { rlSubmitCalls += 1; throw new Error('Video gateway submit error 429: rate limited'); },
    poll: async () => { throw new Error('unreachable'); },
    minimumPollingTimeoutMs: () => 0,
  });
  queueModule._resetRateLimitStateForTest();
  // 缩短冷却,避免测试等待真实的 30s 退避
  const savedCooldowns = [...queueModule.RATE_LIMIT_COOLDOWN_MS];
  queueModule.RATE_LIMIT_COOLDOWN_MS.splice(0, queueModule.RATE_LIMIT_COOLDOWN_MS.length, 10);
  try {
    await queueModule.runVideoQueue({
      projectId: 'project-ratelimit',
      concurrency: 1,
      timeoutMs: 60_000,
    });
  } finally {
    queueModule.RATE_LIMIT_COOLDOWN_MS.splice(0, queueModule.RATE_LIMIT_COOLDOWN_MS.length, ...savedCooldowns);
  }
  assert.equal(rlSubmitCalls, 1, '一次队列运行只提交一次，429 不进入无界紧循环');
  assert.equal(videoJobStatus('ratelimit-job'), 'pending', '429 退回 pending，等待冷却后重新领取');
  const rlRow = db.prepare(`SELECT errorMessage, attempt FROM video_jobs WHERE id = 'ratelimit-job'`).get() as { errorMessage: string; attempt: number };
  assert.ok(rlRow.errorMessage.includes('网关限流'), '等待信息须说明限流退避');
  assert.equal(rlRow.attempt, 1, '限流重排不消耗 maxAttempts');
}

console.log('video queue resume tests passed');

db.close();
fs.rmSync(externalDataRoot, { recursive: true, force: true });
