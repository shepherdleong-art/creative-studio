import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runIndependentUpdateJob } = require('../dist-desktop/client/update-helper.js');
const {
  ClientDiagnosticQueue,
  clientDiagnosticAccountKey,
} = require('../dist-desktop/client/client-diagnostics.js');
const { ClientDiagnosticReporter } = require('../dist-desktop/client/client-diagnostic-reporter.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-update-diagnostics-'));
try {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(root, 'update-public-key.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const jobId = crypto.randomUUID();
  const actorUserId = 'alice';
  const clientDeviceId = crypto.randomUUID();
  const deploymentId = 'deployment-update-diagnostics';
  const syntheticSecret = 'synthetic-client-ui-secret-02';
  const job = {
    schemaVersion: 1, jobId, installRoot: root,
    manifestUrl: `https://studio.example.test/client-updates/missing.json?signature=${syntheticSecret}`,
    serverOrigin: 'https://studio.example.test', deploymentId,
    currentPid: 99999999, platform: 'win32', arch: 'x64', actorUserId, clientDeviceId, clientVersion: '0.7.1',
  };
  const jobFile = path.join(root, 'updates', 'jobs', `${jobId}.json`);
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  fs.writeFileSync(jobFile, JSON.stringify(job));
  const result = await runIndependentUpdateJob(jobFile);
  assert.equal(result.status, 'rejected');
  assert.equal(result.phase, 'check');
  assert.match(result.clientEventId, /^[a-f0-9-]{36}$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'updates', 'jobs', `${jobId}.result.json`), 'utf8')).clientEventId, result.clientEventId);
  const accountKey = clientDiagnosticAccountKey({
    deploymentId, origin: job.serverOrigin, userId: actorUserId, clientDeviceId,
  });
  const queue = new ClientDiagnosticQueue(path.join(root, 'client-state', 'accounts', accountKey, 'diagnostics.json'));
  const events = queue.pending();
  assert.equal(events.length, 1, '独立更新失败须在主进程退出后仍可补报');
  assert.equal(events[0].clientEventId, result.clientEventId);
  assert.equal(events[0].phase, 'check');
  assert.equal(events[0].stage, 'client_update');
  assert.match(events[0].capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    '独立助手必须记录事件发生时间，而不是由重读时间伪造');
  assert.equal(Object.hasOwn(events[0], 'message'), false);
  assert.equal(Object.hasOwn(events[0], 'manifestUrl'), false);
  const sent = [];
  const reporter = new ClientDiagnosticReporter({
    origin: job.serverOrigin, deploymentId, stateRoot: path.join(root, 'client-state'),
    clientDeviceId, clientVersion: '0.7.1',
    session: {
      cookies: { async get() { return []; } },
      async fetch(url, options) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
        sent.push(JSON.parse(options.body));
        return Response.json({ errorId: 'update-event' }, { status: 201 });
      },
    },
  });
  reporter.setIdentity(actorUserId);
  assert.equal(reporter.pending().length, 1, '主进程重启后必须从同一 deployment 账号队列读到更新失败');
  assert.equal(reporter.pending()[0].capturedAt, events[0].capturedAt);
  await reporter.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].clientEventId, result.clientEventId);
  assert.equal(sent[0].capturedAt, events[0].capturedAt);
  assert.equal(JSON.stringify(sent).includes(syntheticSecret), false);
  assert.equal(reporter.pending().length, 0);
  await reporter.flush();
  assert.equal(sent.length, 1, '更新失败成功确认后不得重发');
  console.log('PASS independent helper persists safe, attributable update failure');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
