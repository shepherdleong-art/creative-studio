import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import ts from 'typescript';
import { installVideoRetryLedger, recordVideoSubmitAttempt } from './fixtures/video-retry-ledger.ts';

// Execute the actual route with an in-memory DB and a queue stub; never submit paid jobs.
const db = new Database(':memory:');
db.exec(`CREATE TABLE video_jobs (
  id TEXT PRIMARY KEY, projectId TEXT, status TEXT, providerStatus TEXT,
  providerTaskId TEXT, providerRawResponse TEXT, remoteVideoUrl TEXT, localVideoPath TEXT,
  lastPolledAt TEXT, pollCount INTEGER, startedAt TEXT, finishedAt TEXT,
  attempt INTEGER, errorMessage TEXT, usageSnapshotJson TEXT, executionRevision INTEGER DEFAULT 0,
  model TEXT, multiShot INTEGER, prompt TEXT, sourceImageId TEXT, tailImageId TEXT, durationSec INTEGER,
  unifiedModel TEXT, unifiedRuleVersion TEXT, unifiedTaskId TEXT, unifiedGenerationId TEXT,
  unifiedRequestJson TEXT, cancelRequestedAt TEXT
); CREATE TABLE projects (id TEXT PRIMARY KEY, videoConcurrency INTEGER);`);
db.prepare('INSERT INTO projects VALUES (?, ?)').run('project', 3);
const logs = [];
let queueStarts = 0;
const deps = {
  'next/server': { NextRequest: Request, NextResponse: { json: (body, init) => Response.json(body, init) } },
  '@/lib/one-click-film/reference-images': await import('../lib/one-click-film/reference-images.ts'),
  '@/lib/legacy-media-submission': await import('../lib/legacy-media-submission.ts'),
  '@/lib/media-core/unified-media/video-execution': await import('../lib/media-core/unified-media/video-execution.ts'),
  '@/app/api/one-click-film/[projectId]/generation/route': {
    POST: async (request, context) => {
      assert.deepEqual(await context.params, { projectId: 'project' });
      assert.deepEqual(await request.json(), { retryJobId: 'stale-reference', codes: ['F01'],
        providerId: 'provider', durationSec: 5, aspectRatio: '3:4', resolution: '720p', mode: 'direct' });
      return Response.json({ submitted: ['F01'] });
    },
  },
  '@/lib/db': { getDb: () => db },
  '@/lib/logger': { writeLog: (entry) => logs.push(entry) },
  '@/lib/video-queue': {
    getVideoQueueStatus: () => 'idle',
    runVideoQueue: async () => { queueStarts += 1; },
    DEFAULT_VIDEO_CONCURRENCY: 10, DEFAULT_VIDEO_TIMEOUT_MS: 60_000,
  },
  '@/lib/team-service/config': {
    readRuntimeConfig: () => ({ mode: 'local' }),
  },
  '@/lib/team-service/production-defaults': {
    productionParamsFor: (_config, input) => ({
      videoConcurrency: Number(input?.videoConcurrency) || 10,
    }),
  },
  // local 部署下 wrapper 原样调用 handler；本测试不进入 server 身份路径。
  '@/lib/team-service/route-wrapper': { withTeamRoute: (_route, _method, handler) => handler },
};
const source = fs.readFileSync('app/api/video-jobs/[id]/retry/route.ts', 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const route = { exports: {} };
new Function('require', 'module', 'exports', compiled)((id) => {
  assert.ok(deps[id], `Unexpected dependency: ${id}`);
  return deps[id];
}, route, route.exports);

function fixture(id, overrides = {}) {
  const row = {
    id, projectId: 'project', status: 'failed', providerStatus: 'failed', providerTaskId: 'old-remote',
    providerRawResponse: '{"status":"failed"}', remoteVideoUrl: null, localVideoPath: null,
    lastPolledAt: 'old-time', pollCount: 7, startedAt: 'old-time', finishedAt: 'old-time',
    attempt: 4, errorMessage: "shot_type value 'intelligent' is invalid", usageSnapshotJson: '{}', executionRevision: 0,
    model: 'qiniuyun/kling-3.0', multiShot: 1, prompt: 'frozen prompt',
    sourceImageId: 'first-frame', tailImageId: 'last-frame', durationSec: 5,
    unifiedModel: 'kling-3.0', unifiedRuleVersion: 'unified-media-2026-11-10-v1',
    unifiedTaskId: 'old-unified-parent', unifiedGenerationId: 'old-generation',
    unifiedRequestJson: '{"frozen":true}', cancelRequestedAt: 'old-cancel',
    ...overrides,
  };
  db.prepare(`INSERT INTO video_jobs (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  return row;
}
const retry = (id) => route.exports.POST(new Request("http://localhost/api/video-jobs/" + id + "/retry", { method: "POST" }), { params: Promise.resolve({ id }) });
const read = (id) => db.prepare('SELECT * FROM video_jobs WHERE id=?').get(id);

try {
  const before = fixture('terminal-failed');
  assert.equal((await retry(before.id)).status, 200);
  const after = read(before.id);
  assert.equal(after.providerTaskId, null, 'manual retry of a confirmed remote failure must submit a new task, not poll the old failure');
  assert.equal(after.status, 'pending');
  assert.equal(after.errorMessage, null);
  assert.equal(after.providerStatus, null);
  assert.equal(after.providerRawResponse, null);
  assert.equal(after.lastPolledAt, null);
  assert.equal(after.finishedAt, null);
  assert.equal(after.pollCount, 0);
  assert.equal(after.attempt, 0);
  assert.equal(after.usageSnapshotJson, null, 'a new paid task must re-freeze its own usage snapshot before submit');
  assert.equal(after.executionRevision, 1, 'confirmed manual resubmit must create a new execution operation revision');
  assert.equal(after.unifiedTaskId, null, 'a new unified generation gets a new logical task');
  assert.equal(after.unifiedGenerationId, null, 'a new unified generation gets a fresh task key turn');
  assert.equal(after.cancelRequestedAt, null);
  assert.equal(after.unifiedModel, before.unifiedModel);
  assert.equal(after.unifiedRequestJson, before.unifiedRequestJson);
  for (const key of ['model', 'multiShot', 'prompt', 'sourceImageId', 'tailImageId', 'durationSec']) {
    assert.equal(after[key], before[key], `retry must preserve frozen ${key}`);
  }
  assert.ok(logs.some((entry) => entry.jobId === before.id && entry.message.includes('old-remote')));
  assert.equal(queueStarts, 1);
  assert.equal((await retry(before.id)).status, 400, 'duplicate clicks cannot enqueue another retry');
  assert.equal(queueStarts, 1);

  installVideoRetryLedger(db);
  for (const [id, overrides] of [
    ['unknown', { providerStatus: 'unknown' }],
    ['timeout', { providerStatus: 'needs_check' }],
    ['canceled', { status: 'canceled', providerStatus: 'running' }],
    ['completed', { providerStatus: 'succeeded', remoteVideoUrl: 'https://example.com/video.mp4' }],
    ['output-exists', { localVideoPath: '/local/video.mp4' }],
  ]) {
    const old = fixture(id, overrides);
    assert.equal((await retry(id)).status, 200);
    const current = read(id);
    assert.equal(current.providerTaskId, old.providerTaskId, `${id}: must resume existing task to avoid duplicate generation`);
    assert.equal(current.providerRawResponse, old.providerRawResponse);
    assert.equal(current.usageSnapshotJson, old.usageSnapshotJson, `${id}: resuming the same task keeps its frozen usage snapshot`);
  }
  const canceledFailure = fixture('canceled-provider-failure', { status: 'canceled', providerStatus: 'failed',
    providerTaskId: 'confirmed-failed-id', cancelRequestedAt: 'cancel-intent' });
  assert.equal((await retry(canceledFailure.id)).status, 200);
  const newAttempt = read(canceledFailure.id);
  assert.equal(newAttempt.executionRevision, canceledFailure.executionRevision + 1);
  assert.equal(newAttempt.providerTaskId, null, '历史任务在取消后收到明确失败，不能再次轮询这个远端 ID');
  assert.equal(newAttempt.cancelRequestedAt, null);
  const neverSubmitted = fixture('never-submitted', { providerTaskId: null, providerStatus: null });
  assert.equal((await retry('never-submitted')).status, 200);
  assert.equal(read('never-submitted').providerTaskId, null);
  assert.equal(read('never-submitted').executionRevision, neverSubmitted.executionRevision + 1,
    'a retry after terminal submission failure must create a new execution operation');
  fixture('canceled-before-submit', { status: 'canceled', providerTaskId: null, unifiedModel: null });
  assert.equal((await retry('canceled-before-submit')).status, 200);
  assert.equal(read('canceled-before-submit').cancelRequestedAt, null);
  const downloadOnly = fixture('download-only-no-task', {
    providerTaskId: null, providerStatus: 'download_failed', remoteVideoUrl: 'https://example.com/video.mp4',
    executionRevision: 4,
  });
  assert.equal((await retry(downloadOnly.id)).status, 200);
  assert.equal(read(downloadOnly.id).executionRevision, downloadOnly.executionRevision,
    'download-only recovery must keep the original execution operation');
  db.exec(`CREATE TABLE one_click_film_video_jobs (videoJobId TEXT, projectId TEXT, entryCode TEXT, providerId TEXT,
      durationSec INTEGER, aspectRatio TEXT, resolution TEXT, generationMode TEXT);
    CREATE TABLE image_assets (id TEXT, filename TEXT, usage TEXT, path TEXT, originalPath TEXT, processedPath TEXT,
      createdAt TEXT, projectId TEXT, role TEXT);
    INSERT INTO one_click_film_video_jobs VALUES
      ('stale-reference','project','F01','provider',5,'3:4','720p','direct'),
      ('accepted-remote','project','F02','provider',5,'3:4','720p','direct');`);
  fixture('stale-reference');
  const stale = await retry('stale-reference');
  assert.equal(stale.status, 200);
  assert.deepEqual(await stale.json(), { success: true });
  assert.equal(read('stale-reference').executionRevision, 0);
  fixture('accepted-remote', { remoteVideoUrl: 'https://example.com/accepted.mp4' });
  assert.equal((await retry('accepted-remote')).status, 200);
  assert.equal(read('accepted-remote').executionRevision, 0);
  fixture('running', { status: 'running' });
  assert.equal((await retry('running')).status, 400);
  assert.equal((await retry('missing')).status, 404);
  for (const cancelRequestedAt of [null, 'cancel-intent']) {
    const job = fixture(`accepted-${cancelRequestedAt}`, {
      status: 'canceled', cancelRequestedAt, providerTaskId: null, providerStatus: null, unifiedTaskId: `task-${cancelRequestedAt}`,
    });
    recordVideoSubmitAttempt(db, job.id, { status: 'accepted', submissionState: 'accepted', remoteId: 'paid-id' });
    db.prepare(`INSERT INTO execution_media_tasks
      (id, taskKey, actorId, scopeType, scopeId, module, taskId, unifiedModel, ruleVersion, inputHash,
       inputSnapshotJson, outputContractJson, sourceType, sourceMetaJson, status, currentChannelKey, createdAt, updatedAt)
      VALUES (?, ?, 'actor', 'project', 'project', 'video', ?, 'kling', 'v1', 'hash',
        '{}', '{}', 'project', '{}', 'canceled', 'original', datetime('now'), datetime('now'))`)
      .run(job.unifiedTaskId, job.unifiedTaskId, job.id);
    db.prepare(`INSERT INTO execution_media_channels
      (id, mediaTaskId, channelKey, providerTable, providerId, providerModel, priority, state, executionRevision, createdAt, updatedAt)
      VALUES (?, ?, 'original', 'video_providers', 'provider', 'model', 1, 'canceled', 0, datetime('now'), datetime('now'))`)
      .run(job.id, job.unifiedTaskId);
    db.prepare("UPDATE execution_operations SET mediaTaskId=?, channelKey='original' WHERE taskId=?").run(job.unifiedTaskId, job.id);
    db.prepare('INSERT INTO one_click_film_video_jobs SELECT ?,projectId,entryCode,providerId,durationSec,aspectRatio,resolution,generationMode FROM one_click_film_video_jobs WHERE videoJobId=?')
      .run(job.id, 'stale-reference');
    const response = await retry(job.id);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).resumeRequired, true);
    const recovered = read(job.id);
    assert.equal(recovered.providerTaskId, 'paid-id');
    assert.equal(recovered.status, 'needs_check');
    assert.deepEqual(db.prepare('SELECT state, remoteId FROM execution_media_channels WHERE mediaTaskId=?').get(job.unifiedTaskId),
      { state: 'accepted', remoteId: 'paid-id' });
    assert.equal(recovered.executionRevision, job.executionRevision);
    assert.equal(recovered.unifiedTaskId, job.unifiedTaskId);
    assert.equal(recovered.cancelRequestedAt, cancelRequestedAt ?? job.finishedAt);
    // A historical row can still have the paid ID on the bound channel after the submit ledger is archived.
    db.prepare('DELETE FROM execution_attempts WHERE operationId IN (SELECT id FROM execution_operations WHERE taskId=?)').run(job.id);
    db.prepare('DELETE FROM execution_operations WHERE taskId=?').run(job.id);
    db.prepare("UPDATE video_jobs SET status='canceled', providerTaskId=NULL, providerStatus=NULL WHERE id=?").run(job.id);
    assert.equal((await retry(job.id)).status, 200);
    assert.equal(read(job.id).providerTaskId, 'paid-id');
    assert.equal(read(job.id).executionRevision, job.executionRevision);
  }
  const output = fixture('ledger-result', { status: 'canceled', providerTaskId: null, providerStatus: null });
  recordVideoSubmitAttempt(db, output.id, { status: 'succeeded', submissionState: 'terminal',
    terminalState: 'succeeded', resultRef: 'https://example.com/paid.mp4' });
  assert.equal((await retry(output.id)).status, 200);
  assert.equal(read(output.id).providerStatus, 'download_failed');
  assert.equal(read(output.id).remoteVideoUrl, 'https://example.com/paid.mp4');
  assert.equal(read(output.id).executionRevision, 0);

  for (const [status, submissionState] of [['maybe_sent','maybe_sent'], ['unknown','maybe_sent'],
    ['reconciling','accepted'], ['accepted','accepted'], ['failed','maybe_sent']]) {
    const job = fixture(`uncertain-${status}`, { status: 'canceled', providerTaskId: null, providerStatus: null });
    recordVideoSubmitAttempt(db, job.id, { status, submissionState });
    const beforeRetry = read(job.id);
    const starts = queueStarts;
    const response = await retry(job.id);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /核实/);
    assert.deepEqual(read(job.id), beforeRetry);
    assert.equal(queueStarts, starts);
  }
  for (const [status, submissionState, terminalState] of [['admitted','not_sent',null],
    ['failed','terminal','failed'], ['pending','terminal','not_created']]) {
    const job = fixture(`retryable-${status}`, { status: 'canceled', providerTaskId: terminalState === 'failed' ? 'old-id' : null,
      providerStatus: null, executionRevision: 2 });
    recordVideoSubmitAttempt(db, job.id, { status: 'accepted', submissionState: 'accepted', remoteId: 'previous-revision' });
    recordVideoSubmitAttempt(db, job.id, { status, submissionState, terminalState, revision: 2, remoteId: job.providerTaskId });
    assert.equal((await retry(job.id)).status, 200);
    const current = read(job.id);
    assert.equal(current.executionRevision, 3);
    assert.equal(current.cancelRequestedAt, null);
    assert.equal(current.providerTaskId, null);
  }
  console.log('video job retry tests passed');
} finally {
  db.close();
}
