// node scripts/image-queue-terminal-failure.test.ts
// Real queue + isolated SQLite; replay gateway failures without paid calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import Database from 'better-sqlite3';
import sharp from 'sharp';

register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-queue-terminal-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'image-terminal-test',
  CREATIVE_STUDIO_INSTANCE_ID: 'image-terminal-test-instance',
  CREATIVE_STUDIO_PORT: '43108',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
});
const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#eeeeee' } }).png().toBuffer();

const { getDb, closeDb } = await import('../lib/db.ts');
const { startTeamServiceRuntime, drainTeamRuntime, releaseTeamRuntimeOwner } = await import('../lib/team-service/runtime/index.ts');
const queue = await import('../lib/queue.ts');
const { isRetryableGatewayDownloadStatus } = await import('../lib/image-download-recovery.ts');
for (const status of [408, 425, 429, 500, 502, 503, 504]) {
  assert.equal(isRetryableGatewayDownloadStatus(status), true, `${status} must be retryable`);
}
for (const status of [400, 401, 403, 404, 409, 410, 422, 501]) {
  assert.equal(isRetryableGatewayDownloadStatus(status), false, `${status} must remain permanent`);
}
const { configureLegacyMediaProviderPool } = await import('../lib/legacy-media-execution.ts');
const { updateActorPolicy } = await import('../lib/media-core/execution/pools.ts');
const { listTeamErrors, getTeamErrorDiagnostic } = await import('../lib/team-service/diagnostics.ts');
const originalFetch = globalThis.fetch;
let polls = 0;
let submissions = 0;
let downloads = 0;
const activeDownloadsByUrl = new Map<string, number>();
let maxActiveDownloadsForOneUrl = 0;
let downloadStatus = 503;
let downloadGate: Promise<void> | null = null;
let downloadMode: 'status' | 'png' | 'html' | 'network' = 'status';
let pollTransportFailure = false;
let remoteError = '[BadRequestError] Your request was rejected by the safety system.';
globalThis.fetch = (async (_input, init) => {
  const inputUrl = String(_input);
  assert.ok(inputUrl.startsWith('https://gateway.example.test/'), '仅允许模拟供应商请求');
  if (inputUrl.includes('/result-')) {
    downloads += 1;
    const activeForUrl = (activeDownloadsByUrl.get(inputUrl) ?? 0) + 1;
    activeDownloadsByUrl.set(inputUrl, activeForUrl);
    maxActiveDownloadsForOneUrl = Math.max(maxActiveDownloadsForOneUrl, activeForUrl);
    try {
      if (downloadGate) await downloadGate;
      if (downloadMode === 'network') throw new TypeError('fetch failed');
      if (downloadMode === 'png') {
        return new Response(new Uint8Array(png), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (downloadMode === 'html') {
        return new Response('<html>not an image</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response('temporary gateway failure', {
        status: downloadStatus,
        headers: { 'Content-Type': 'text/plain' },
      });
    } finally {
      activeDownloadsByUrl.set(inputUrl, (activeDownloadsByUrl.get(inputUrl) ?? 1) - 1);
    }
  }
  if (init?.method === 'POST') {
    submissions += 1;
    return Response.json({ id: 'remote-failed-image', status: 'queued', progress: 0 });
  }
  polls += 1;
  if (pollTransportFailure) throw new TypeError('fetch failed');
  return Response.json({
    id: 'remote-failed-image', status: 'failed', progress: 100,
    error: { message: remoteError },
  });
}) as typeof fetch;

try {
  const runtime = await startTeamServiceRuntime();
  assert.equal(runtime.ready, true, runtime.code);
  const db = getDb();
  const now = new Date().toISOString();
  const inputPath = path.join(root, 'input.png');
  fs.writeFileSync(inputPath, png);
  db.prepare(`INSERT INTO team_users (id, employeeId, displayName, role, status, passwordHash, createdAt, updatedAt)
    VALUES ('member', 'member', 'member', 'employee', 'active', 'hash', ?, ?)`).run(now, now);
  updateActorPolicy(db, { actorId: 'member', monthlyLimitMinor: null, personalConcurrency: 10, paused: false, expectedVersion: 0 });
  db.prepare(`INSERT INTO providers (id, name, type, baseUrl, apiKey, model, enabled)
    VALUES ('gateway', 'gateway', 'gateway-task-image', 'https://gateway.example.test', 'fixture-key-value', 'image2-medium', 1)`).run();
  db.prepare(`INSERT INTO providers (id, name, type, baseUrl, apiKey, model, enabled)
    VALUES ('direct-download', 'direct-download', 'packy-images', 'https://gateway.example.test', 'fixture-key-value', 'image2-medium', 1)`).run();
  db.prepare(`INSERT INTO projects (id, name, providerId, model, prompt)
    VALUES ('project', 'project', 'gateway', 'image2-medium', 'prompt')`).run();
  db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path, mimeType)
    VALUES ('input', 'project', 'input', 'input.png', ?, 'image/png')`).run(inputPath);
  db.prepare(`INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, size, quality,
      status, attempt, maxAttempts, providerTaskId)
    VALUES ('job', 'project', 'input', 'gateway', 'image2-medium', 'prompt', '1024x1024', 'standard',
      'needs_check', 1, 5, 'remote-failed-image')`).run();
  db.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, rootType, rootId, createdAt, updatedAt)
    VALUES ('project', 'project', 'member', 'project', 'project', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, parentType, parentId, rootType, rootId, createdAt, updatedAt)
    VALUES ('job', 'job', 'member', 'project', 'project', 'project', 'project', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO team_task_principals (module, taskId, actorUserId, scopeType, scopeId, creationSnapshot, createdAt)
    VALUES ('image', 'job', 'member', 'project', 'project', '{}', ?)`).run(now);

  const readJob = (id: string) => db.prepare('SELECT status, providerStatus, providerTaskId, attempt, errorMessage FROM jobs WHERE id = ?')
    .get(id) as { status: string; providerStatus: string; providerTaskId: string; attempt: number; errorMessage: string };
  function seedJob(id: string, providerId: string, accepted = false): void {
    db.prepare(`INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, size, quality,
        status, attempt, maxAttempts, providerTaskId)
      VALUES (?, 'project', 'input', ?, 'image2-medium', 'prompt', '1024x1024', 'standard', ?, ?, 5, ?)`)
      .run(id, providerId, accepted ? 'needs_check' : 'pending', accepted ? 1 : 0, accepted ? 'remote-failed-image' : null);
    db.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, parentType, parentId, rootType, rootId, createdAt, updatedAt)
      VALUES ('job', ?, 'member', 'project', 'project', 'project', 'project', ?, ?)`).run(id, now, now);
    db.prepare(`INSERT INTO team_task_principals (module, taskId, actorUserId, scopeType, scopeId, creationSnapshot, createdAt)
      VALUES ('image', ?, 'member', 'project', 'project', '{}', ?)`).run(id, now);
  }
  function seedDownloadRecoveryJob(id: string, providerId = 'gateway'): void {
    seedJob(id, providerId);
    db.prepare(`UPDATE jobs SET status = 'needs_check', providerStatus = 'download_failed',
      remoteImageUrl = ? WHERE id = ?`).run(`https://gateway.example.test/result-${id}.png`, id);
  }
  const readDownloadRecovery = (id: string) => db.prepare(`SELECT status, providerStatus, errorMessage,
      downloadRecoveryAttempts, downloadRecoveryNextAt
    FROM jobs WHERE id = ?`).get(id) as {
      status: string;
      providerStatus: string;
      errorMessage: string;
      downloadRecoveryAttempts: number;
      downloadRecoveryNextAt: string | null;
    };
  async function runBoundedQueue(id: string, deadlineMs = 12_000): Promise<void> {
    const deadline = setTimeout(() => queue.cancelQueue('project'), deadlineMs);
    try {
      await queue.runQueue({ projectId: 'project', jobId: id, concurrency: 1, maxAttempts: 5, timeoutMs: 30_000 });
    } finally {
      clearTimeout(deadline);
    }
  }

  await queue.resumeImageJobPolling('job');
  const job = readJob('job');
  assert.equal(job.status, 'failed', '远端明确 failed 后必须停止，不能重新进入 needs_check 续查');
  assert.equal(job.providerStatus, 'failed');
  assert.equal(job.providerTaskId, 'remote-failed-image', '保留失败任务身份供诊断');
  assert.equal(job.attempt, 1, '续查不能增加付费提交次数');
  assert.match(job.errorMessage, /safety system/);
  const { readShotSetDetail } = await import('../lib/shot-set-read.ts');
  db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('set', 'project', 'test')").run();
  db.prepare("INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestJobId) VALUES ('shot', 'set', 1, 'input', 'job')").run();
  const shots = readShotSetDetail(db, 'set')?.shots as { jobErrorMessage: string }[];
  assert.equal(shots[0].jobErrorMessage, '上游安全审核拒绝，请更换其他模型');
  assert.equal(polls, 1);
  assert.equal(submissions, 0);
  await queue.runQueue({ projectId: 'project', concurrency: 1, maxAttempts: 5, timeoutMs: 30_000 });
  assert.equal(polls, 1, '重启队列不能再次领取已失败的任务');
  assert.equal(submissions, 0, '远端失败不能自动重新付费提交');

  // 新提交任务也必须在失败后释放 execution 名额，并只留一条错误记录。
  configureLegacyMediaProviderPool({ baseUrl: 'https://gateway.example.test', apiKey: 'fixture-key-value', capacity: 1 });
  for (const type of ['gateway-task-image', 'geekai-json']) {
    const providerId = `provider-${type}`;
    db.prepare(`INSERT INTO providers (id, name, type, baseUrl, apiKey, model, enabled)
      VALUES (?, ?, ?, 'https://gateway.example.test', 'fixture-key-value', 'image2-medium', 1)`)
      .run(providerId, providerId, type);
    for (const mode of ['server', 'local']) {
      process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = mode;
      remoteError = type === 'gateway-task-image' ? 'Your request was rejected by the safety system.' : 'upstream task failed';
      const id = `${type}-${mode}`;
      seedJob(id, providerId);
      const before: { polls: number; submissions: number } = { polls, submissions };
      await runBoundedQueue(id);
      assert.equal(readJob(id).status, 'failed', `${id}: 明确失败不能自动续查或重试`);
      assert.equal(readJob(id).providerStatus, 'failed');
      assert.equal(readJob(id).attempt, 1);
      assert.equal(polls - before.polls, 1);
      assert.equal(submissions - before.submissions, 1);
      await runBoundedQueue(id);
      assert.equal(submissions - before.submissions, 1, '重启不能产生第二次付费提交');
      assert.equal(polls - before.polls, 1, '重启不能继续轮询终态任务');
      if (mode === 'server') {
        assert.equal(db.prepare('SELECT status FROM execution_operations WHERE taskId = ?').pluck().get(id), 'failed');
        assert.equal(db.prepare(`SELECT COUNT(*) FROM execution_reservations WHERE kind = 'concurrency' AND state = 'held'`).pluck().get(), 0);
        const viewer = { userId: 'member', role: 'employee' } as const;
        const errors = listTeamErrors(db, viewer).items.filter((item) => item.taskId === id);
        assert.equal(errors.length, 1);
        const diagnostic = getTeamErrorDiagnostic(db, viewer, errors[0].errorId);
        if (type === 'gateway-task-image') {
          assert.equal(diagnostic.code, 'image_safety_rejected');
          assert.equal(diagnostic.safeMessage, '上游安全审核拒绝，请更换其他模型');
          assert.equal(errors[0].safeMessage, diagnostic.safeMessage);
          assert.equal(diagnostic.actionHint, '');
          assert.equal(db.prepare('SELECT safeMessage FROM team_error_records WHERE id=?').pluck().get(diagnostic.errorId), diagnostic.safeMessage);
        } else {
          assert.equal(diagnostic.code, 'provider_failed');
          assert.doesNotMatch(diagnostic.safeMessage, /审核拒绝/);
        }
      }
    }
  }

  // 传输错误仍可续查同一任务；下次收到明确失败才停止。
  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
  seedJob('transport-error', 'gateway', true);
  const beforeTransport = submissions;
  pollTransportFailure = true;
  await queue.resumeImageJobPolling('transport-error');
  assert.equal(readJob('transport-error').status, 'needs_check');
  assert.equal(readJob('transport-error').providerTaskId, 'remote-failed-image');
  pollTransportFailure = false;
  await queue.resumeImageJobPolling('transport-error');
  assert.equal(readJob('transport-error').status, 'failed');
  assert.equal(readJob('transport-error').attempt, 1);
  assert.equal(submissions, beforeTransport, '断网恢复只能续查，不能重新提交');

  // 同一补下载任务被多个 worker 竞争时，只能有一个线程持有它。
  configureLegacyMediaProviderPool({ baseUrl: 'https://gateway.example.test', apiKey: 'fixture-key-value', capacity: 10 });
  const singleOwnerJobIds = Array.from({ length: 10 }, (_, index) => `download-single-owner-${index}`);
  for (const id of singleOwnerJobIds) seedDownloadRecoveryJob(id);
  let releaseDownload!: () => void;
  downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
  const singleOwnerRun = queue.runQueue({
    projectId: 'project', concurrency: 10, maxAttempts: 5, timeoutMs: 30_000,
  });
  try {
    const downloadStartedAt = Date.now();
    while (downloads === 0 && Date.now() - downloadStartedAt < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(downloads > 0, '补下载应开始');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(maxActiveDownloadsForOneUrl, 1, '同一补下载任务同一时刻只能被一个 worker 持有');
  } finally {
    downloadGate = null;
    releaseDownload();
    queue.cancelQueue('project');
    await singleOwnerRun.catch(() => undefined);
  }

  // 持续失败不能无限循环；旧实现会在很短时间内反复重试同一结果 URL。
  seedDownloadRecoveryJob('download-loop');
  const downloadsBeforeLoop = downloads;
  await runBoundedQueue('download-loop', 2_000);
  assert.ok(
    downloads - downloadsBeforeLoop <= 3,
    `补下载连续失败必须收敛，实际尝试 ${downloads - downloadsBeforeLoop} 次`,
  );

  await queue.drainImageQueues(); // 清除上一场景的独立唤醒，不能靠启动另一条任务隐式取消。

  // 503 是临时网关状态，必须进入自动补下载退避而不是立即永久失败。
  downloadMode = 'status';
  downloadStatus = 503;
  seedDownloadRecoveryJob('download-503');
  const downloadsBefore503 = downloads;
  await runBoundedQueue('download-503', 2_000);
  const transient503 = readDownloadRecovery('download-503');
  assert.equal(downloads - downloadsBefore503, 1);
  assert.equal(transient503.downloadRecoveryAttempts, 1);
  assert.ok(transient503.downloadRecoveryNextAt);
  assert.match(transient503.errorMessage, /5 秒后自动重试/);

  await queue.drainImageQueues();

  // 网络层失败按 5/15/60 秒退避，计数持久化；三次自动重试后彻底停止。
  downloadMode = 'network';
  seedDownloadRecoveryJob('download-backoff', 'direct-download');
  const downloadsBeforeBackoff = downloads;
  await runBoundedQueue('download-backoff', 2_000);
  let backoff = readDownloadRecovery('download-backoff');
  assert.equal(downloads - downloadsBeforeBackoff, 1);
  assert.equal(backoff.status, 'needs_check');
  assert.equal(backoff.providerStatus, 'download_failed');
  assert.equal(backoff.downloadRecoveryAttempts, 1);
  assert.ok(backoff.downloadRecoveryNextAt && new Date(backoff.downloadRecoveryNextAt).getTime() > Date.now());
  assert.match(backoff.errorMessage, /5 秒后自动重试/);
  assert.match(backoff.errorMessage, /第 1\/3 次/);
  assert.match(backoff.errorMessage, /补抓结果/);

  db.prepare(`UPDATE jobs SET downloadRecoveryNextAt = datetime('now', '-1 second') WHERE id = 'download-backoff'`).run();
  await runBoundedQueue('download-backoff', 2_000);
  backoff = readDownloadRecovery('download-backoff');
  assert.equal(downloads - downloadsBeforeBackoff, 2);
  assert.equal(backoff.downloadRecoveryAttempts, 2);
  assert.ok(backoff.downloadRecoveryNextAt);
  assert.match(backoff.errorMessage, /15 秒后自动重试/);
  assert.match(backoff.errorMessage, /第 2\/3 次/);

  db.prepare(`UPDATE jobs SET downloadRecoveryNextAt = datetime('now', '-1 second') WHERE id = 'download-backoff'`).run();
  await runBoundedQueue('download-backoff', 2_000);
  backoff = readDownloadRecovery('download-backoff');
  assert.equal(downloads - downloadsBeforeBackoff, 3);
  assert.equal(backoff.downloadRecoveryAttempts, 3);
  assert.ok(backoff.downloadRecoveryNextAt);
  assert.match(backoff.errorMessage, /60 秒后自动重试/);
  assert.match(backoff.errorMessage, /第 3\/3 次/);

  db.prepare(`UPDATE jobs SET downloadRecoveryNextAt = datetime('now', '-1 second') WHERE id = 'download-backoff'`).run();
  await runBoundedQueue('download-backoff', 2_000);
  backoff = readDownloadRecovery('download-backoff');
  assert.equal(downloads - downloadsBeforeBackoff, 4);
  assert.equal(backoff.downloadRecoveryAttempts, 4);
  assert.equal(backoff.downloadRecoveryNextAt, null);
  assert.match(backoff.errorMessage, /三次自动重试均失败/);
  assert.match(backoff.errorMessage, /补抓结果/);

  const persisted = new Database(path.join(root, 'data', 'workbench.db'), { readonly: true });
  try {
    assert.equal(
      persisted.prepare(`SELECT downloadRecoveryAttempts FROM jobs WHERE id = 'download-backoff'`).pluck().get(),
      4,
      '重新打开数据库后补下载计数仍必须存在',
    );
  } finally {
    persisted.close();
  }

  const logsAtLimit = db.prepare(`SELECT COUNT(*) FROM job_logs WHERE jobId = 'download-backoff'`).pluck().get() as number;
  await runBoundedQueue('download-backoff', 1_000);
  await runBoundedQueue('download-backoff', 1_000);
  assert.equal(downloads - downloadsBeforeBackoff, 4, '达到上限后不得再发起补下载');
  assert.equal(
    db.prepare(`SELECT COUNT(*) FROM job_logs WHERE jobId = 'download-backoff'`).pluck().get(),
    logsAtLimit,
    '达到上限后不得继续产生任务日志',
  );

  // “补抓结果”清零计数和下次时间，并立即按当前远端结果继续。
  downloadMode = 'png';
  await queue.resumeImageJobPolling('download-backoff');
  assert.equal(downloads - downloadsBeforeBackoff, 5);
  backoff = readDownloadRecovery('download-backoff');
  assert.equal(backoff.status, 'succeeded');
  assert.equal(backoff.downloadRecoveryAttempts, 0);
  assert.equal(backoff.downloadRecoveryNextAt, null);

  // 非临时 HTTP 状态和非图片响应属于不可恢复错误，第一次失败后即停止自动重试。
  downloadMode = 'status';
  downloadStatus = 404;
  seedDownloadRecoveryJob('download-http-failure');
  const downloadsBeforeHttpFailure = downloads;
  await runBoundedQueue('download-http-failure', 2_000);
  const httpFailure = readDownloadRecovery('download-http-failure');
  assert.equal(downloads - downloadsBeforeHttpFailure, 1);
  assert.equal(httpFailure.downloadRecoveryAttempts, 4);
  assert.equal(httpFailure.downloadRecoveryNextAt, null);
  assert.match(httpFailure.errorMessage, /不可恢复/);

  downloadMode = 'html';
  seedDownloadRecoveryJob('download-non-image');
  const downloadsBeforeNonImage = downloads;
  await runBoundedQueue('download-non-image', 2_000);
  const nonImage = readDownloadRecovery('download-non-image');
  assert.equal(downloads - downloadsBeforeNonImage, 1);
  assert.equal(nonImage.downloadRecoveryAttempts, 4);
  assert.equal(nonImage.downloadRecoveryNextAt, null);
  assert.match(nonImage.errorMessage, /不可恢复/);
  assert.match(nonImage.errorMessage, /图片/);

  // 只剩未到期任务时队列应立即退出并安排单次唤醒，而不是周期性空转查询。
  downloadMode = 'network';
  seedDownloadRecoveryJob('download-future', 'direct-download');
  db.prepare(`UPDATE jobs SET downloadRecoveryAttempts = 1,
    downloadRecoveryNextAt = datetime('now', '+30 seconds') WHERE id = 'download-future'`).run();
  const downloadsBeforeFuture = downloads;
  const originalPrepare = db.prepare.bind(db);
  let jobQueries = 0;
  db.prepare = ((sql: string) => {
    if (/\bFROM jobs\b/i.test(sql)) jobQueries += 1;
    return originalPrepare(sql);
  }) as typeof db.prepare;
  const futureStartedAt = Date.now();
  try {
    await queue.runQueue({ projectId: 'project', jobId: 'download-future', concurrency: 1, maxAttempts: 5, timeoutMs: 30_000 });
  } finally {
    db.prepare = originalPrepare;
    await queue.drainImageQueues();
  }
  assert.ok(Date.now() - futureStartedAt < 2_000, '未到期补下载不得让队列持续空转');
  assert.equal(downloads, downloadsBeforeFuture, '未到期补下载不得提前发起');
  assert.ok(jobQueries < 50, `未到期等待期间的任务查询次数必须有界，实际 ${jobQueries} 次`);
  // 耗尽后手动补抓再次遇到临时故障，必须按承诺唤醒一次，且无需外部重启项目队列。
  seedDownloadRecoveryJob('manual-retry', 'direct-download');
  db.prepare("UPDATE jobs SET downloadRecoveryAttempts = 4 WHERE id = 'manual-retry'").run();
  const beforeManual = downloads;
  await queue.resumeImageJobPolling('manual-retry');
  assert.equal(readDownloadRecovery('manual-retry').downloadRecoveryAttempts, 1);
  downloadMode = 'png';
  const due = Date.now() + 9_000;
  while (readDownloadRecovery('manual-retry').status !== 'succeeded' && Date.now() < due) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(downloads - beforeManual, 2, '手动补抓失败后必须重新调度');
  assert.equal(readDownloadRecovery('manual-retry').status, 'succeeded');
  await queue.drainImageQueues();

  // 旧定时器到期、同时有另一条队列启动，均不能把正在补抓的任务当作崩溃遗留。
  seedDownloadRecoveryJob('manual-held', 'direct-download');
  db.prepare("UPDATE jobs SET downloadRecoveryAttempts = 1, downloadRecoveryNextAt = ? WHERE id = 'manual-held'")
    .run(new Date(Date.now() + 800).toISOString());
  const heldOptions = { projectId: 'project', jobId: 'manual-held', concurrency: 1, maxAttempts: 5, timeoutMs: 30_000 };
  await queue.runQueue(heldOptions);
  const beforeHold = downloads;
  downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
  const manual = queue.resumeImageJobPolling('manual-held');
  let concurrent: Promise<void> | undefined;
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(readDownloadRecovery('manual-held').status, 'running');
    concurrent = queue.runQueue(heldOptions);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(readDownloadRecovery('manual-held').status, 'running');
    assert.equal(downloads - beforeHold, 1);
  } finally {
    downloadGate = null;
    releaseDownload();
    await manual;
    await concurrent;
    await queue.drainImageQueues();
  }
  assert.equal(readDownloadRecovery('manual-held').status, 'succeeded');
  console.log('image queue terminal failure tests passed (paid calls: 0)');
} finally {
  globalThis.fetch = originalFetch;
  await drainTeamRuntime(5_000);
  await releaseTeamRuntimeOwner();
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
