import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getEventListeners } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RemoteTransferController } = require('../dist-desktop/client/remote-transfer.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-remote-transfer-'));
const source = path.join(root, 'source.bin');
fs.writeFileSync(source, 'abcdefgh');
const downloadPayload = Buffer.from([1, 2, 3, 4]);
const downloadManifest = {
  fileId: 'file-a', seriesId: 'series-a', version: 1, size: 4,
  sha256: crypto.createHash('sha256').update(downloadPayload).digest('hex'),
  etag: 'etag-a', displayName: 'result.bin',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function persistedTransfer(stateRoot, id) {
  const pending = [path.join(stateRoot, 'accounts')];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else if (entry.name === 'transfers.json') {
        const record = JSON.parse(fs.readFileSync(target, 'utf8')).transfers.find((item) => item.id === id);
        if (record) return record;
      }
    }
  }
  throw new Error(`missing persisted transfer ${id}`);
}

const requests = [];
let account = 'user-a';
const csrfCookies = new Map();
let networkOffline = false;
let authenticated = true;
let firstPart = true;
let fileDownloads = 0;
let receiptAttempts = 0;
let failNextReceipt = true;
let releaseFirstPart = deferred();
let firstPartStarted = deferred();
let delayedListing;
const session = {
  cookies: {
    async get() {
      return [
        { name: '__Host-team_session', value: `session-${account}` },
        ...(csrfCookies.has(account) ? [{ name: '__Host-team_csrf', value: csrfCookies.get(account) }] : []),
      ];
    },
  },
  cacheClears: 0,
  storageClears: 0,
  async clearCache() { this.cacheClears += 1; },
  async clearStorageData() { this.storageClears += 1; },
  async fetch(url, options = {}) {
    if (networkOffline) throw new TypeError('fetch failed: isolated offline');
    const pathname = new URL(url).pathname;
    requests.push({ pathname, method: options.method ?? 'GET', headers: options.headers ?? {}, account });
    if (pathname === '/api/team/auth/session') {
      return Response.json(authenticated ? {
        authenticated: true,
        user: { id: account, employeeId: account, displayName: account, role: 'employee' },
      } : { authenticated: false });
    }
    if (pathname === '/api/team/auth/csrf') {
      csrfCookies.set(account, `csrf-${account}`);
      return Response.json({ csrfToken: `csrf-${account}` });
    }
    if (pathname === '/api/team/devices') return Response.json({ id: `device-${account}` });
    if (pathname === '/api/team/uploads') {
      const upload = JSON.parse(options.body);
      assert.equal(upload.targetKind, 'project_image');
      assert.equal(upload.usage, 'image', '业务发布用途必须匹配 ticket 11 合同');
      return Response.json({ uploadId: `upload-${account}`, partSize: 4, missingParts: [1, 2] });
    }
    if (pathname === '/api/team/uploads/upload-user-a') {
      return Response.json({ id: 'upload-user-a', state: 'receiving', partSize: 4, missingParts: [1, 2] });
    }
    if (pathname === '/api/team/uploads/upload-user-a/parts/1' && firstPart) {
      firstPart = false;
      firstPartStarted.resolve();
      return releaseFirstPart.promise;
    }
    if (pathname.includes('/parts/')) return Response.json({ replayed: false });
    if (pathname.endsWith('/complete')) return Response.json({ state: 'ready' });
    if (pathname === '/api/team/downloads') {
      await delayedListing?.promise;
      return Response.json({ items: [{ manifest: downloadManifest, deliveryState: 'pending' }], nextCursor: 1 });
    }
    if (pathname === '/api/team/files/file-a') {
      fileDownloads += 1;
      return new Response(downloadPayload, { status: 200, headers: { etag: 'etag-a' } });
    }
    if (pathname === '/api/team/downloads/receipts') {
      receiptAttempts += 1;
      if (failNextReceipt) {
        failNextReceipt = false;
        return Response.json({ error: 'temporary' }, { status: 500 });
      }
      return Response.json({ state: 'completed' });
    }
    throw new Error(`unexpected request ${options.method ?? 'GET'} ${pathname}`);
  },
};

try {
  const revealed = [];
  const diagnostics = [];
  networkOffline = true;
  const offlineController = new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'deployment-fixture',
    stateRoot: path.join(root, 'offline-client-state'), session, platform: 'windows', reveal: () => {},
  });
  await assert.rejects(() => offlineController.synchronizeIdentity(), /fetch failed/);
  assert.equal(session.cacheClears, 0, '断网握手不得清掉缓存');
  assert.equal(session.storageClears, 0, '断网握手不得清掉本地登录相关存储');
  assert.deepEqual(offlineController.listTransfers(), [], '离线时尚未认证不得暴露其他账号传输');
  networkOffline = false;
  const controller = new RemoteTransferController({
    origin: 'https://studio.example.test',
    deploymentId: 'deployment-fixture',
    stateRoot: path.join(root, 'client-state'),
    session,
    platform: 'windows',
    reveal: (target) => revealed.push(target),
    onDiagnostic: (event) => diagnostics.push(event),
  });
  await controller.synchronizeIdentity();
  const [transferId] = await controller.createUploads([source], {
    resourceType: 'project', resourceId: 'project-a', targetKind: 'project_image',
  });
  assert.match(transferId, /^[a-f0-9-]{36}$/);
  await firstPartStarted.promise;

  account = 'user-b';
  await controller.synchronizeIdentity();
  assert.deepEqual(controller.listTransfers(), [], '换账号后不得读取前账号传输');
  assert.equal(session.cacheClears, 1);
  assert.equal(session.storageClears, 1);

  account = 'user-a';
  await controller.synchronizeIdentity();
  await controller.waitForIdle();
  assert.equal(controller.listTransfers()[0].state, 'ready', '同账号重登后从中断分片恢复');
  assert.equal(firstPart, false);
  const writes = requests.filter((request) => request.method !== 'GET');
  assert.ok(writes.length >= 4);
  for (const request of writes) {
    assert.equal(request.headers.origin, 'https://studio.example.test');
    assert.equal(request.headers['x-csrf-token'], `csrf-${request.account}`);
    assert.match(request.headers.cookie, /__Host-team_session=/);
    assert.match(request.headers.cookie, /__Host-team_csrf=/);
  }

  await controller.syncDeliveries();
  await controller.waitForIdle();
  const downloads = controller.listTransfers().filter((item) => item.kind === 'download');
  assert.equal(downloads.length, 1);
  const downloadId = downloads[0].id;
  assert.equal(controller.listTransfers().find((item) => item.id === downloadId).state, 'failed',
    '已发布文件的回执失败应保留可重试状态');
  assert.deepEqual(await controller.syncDeliveries(), [], '失败下载不得被当作活跃交付');
  const downloadsBeforeReceiptRetry = fileDownloads;
  controller.resumeTransfer(downloadId);
  await controller.waitForIdle();
  assert.equal(fileDownloads, downloadsBeforeReceiptRetry, '回执重试不得重新下载已完整发布的文件');
  assert.equal(receiptAttempts, 2, '回执重试只需补交回执');
  assert.equal(diagnostics.length, 1, '同一传输终态失败只自动上报一次');
  assert.equal(diagnostics[0].stage, 'download');
  assert.equal(diagnostics[0].transferId, downloadId);
  assert.equal(diagnostics[0].phase, 'receipt');
  assert.match(diagnostics[0].clientEventId, /^[a-f0-9-]{36}$/);
  assert.equal(Object.hasOwn(diagnostics[0], 'message'), false, '本地诊断不得保留原始异常或路径');
  await controller.syncDeliveries();
  await controller.waitForIdle();
  assert.equal(controller.listTransfers().filter((item) => item.kind === 'download').length, 1,
    '设备清单重放不得创建重复下载');
  const download = controller.listTransfers().find((item) => item.id === downloadId);
  assert.equal(download.state, 'ready');
  assert.deepEqual(await controller.syncDeliveries(), [], '已完成的下载不得被当作活跃交付');
  assert.equal(await controller.revealDownload(downloadId), true);
  assert.equal(revealed.length, 1);
  assert.ok(path.resolve(revealed[0]).startsWith(path.resolve(root) + path.sep));
  await assert.rejects(() => controller.revealDownload(path.join(root, 'source.bin')), /download|下载|受管/);
  await assert.rejects(() => controller.revealDownload('unknown-download'), /download|下载|受管/);

  downloadManifest.version = 2;
  failNextReceipt = true;
  await controller.syncDeliveries();
  await controller.waitForIdle();
  const mismatchedId = controller.listTransfers().find((item) => item.kind === 'download' && item.state === 'failed').id;
  const mismatchedRecord = persistedTransfer(path.join(root, 'client-state'), mismatchedId);
  fs.writeFileSync(mismatchedRecord.localPath, 'tampered');
  const downloadsBeforeMismatch = fileDownloads;
  const receiptsBeforeMismatch = receiptAttempts;
  controller.resumeTransfer(mismatchedId);
  await controller.waitForIdle();
  assert.equal(controller.listTransfers().find((item) => item.id === mismatchedId).state, 'failed');
  assert.equal(fs.readFileSync(mismatchedRecord.localPath, 'utf8'), 'tampered', '内容不符的既有文件不得被覆盖');
  assert.equal(fileDownloads, downloadsBeforeMismatch, '内容不符时不得重新下载或重渲染');
  assert.equal(receiptAttempts, receiptsBeforeMismatch, '内容不符时不得补交错误回执');

  const clearsBeforeLogout = session.cacheClears;
  delayedListing = deferred();
  const oldAccountListing = controller.syncDeliveries();
  await new Promise(resolve => setImmediate(resolve));
  authenticated = false;
  await controller.synchronizeIdentity();
  assert.equal(session.cacheClears, clearsBeforeLogout + 1, '登出必须清除前账号缓存');
  assert.equal(session.storageClears, clearsBeforeLogout + 1, '登出必须清除前账号存储');
  assert.equal(diagnostics.filter((event) => event.transferId === downloadId).length, 1, '同一下载重试不得重复诊断');
  assert.equal(diagnostics.filter((event) => event.transferId === mismatchedId && event.phase === 'receipt').length, 1, '另一传输回执失败也必须保留');
  assert.equal(diagnostics.filter((event) => event.transferId === mismatchedId && event.phase === 'verification').length, 1, '既有文件内容不符是另一失败');
  assert.equal(new Set(diagnostics.map((event) => event.clientEventId)).size, diagnostics.length, '独立失败使用不同稳定身份');
  account = 'user-b';
  authenticated = true;
  await controller.synchronizeIdentity();
  delayedListing.resolve();
  assert.deepEqual(await oldAccountListing, [], '换账号后才返回的旧清单不得创建新账号的下载');
  assert.deepEqual(controller.listTransfers(), [], '登出后换账号不得恢复前账号传输或下载');

  const uploadStateRoot = path.join(root, 'upload-scheduler-state');
  const uploadDir = path.join(root, 'upload-scheduler-files');
  fs.mkdirSync(uploadDir, { recursive: true });
  const uploadFiles = Array.from({ length: 5 }, (_, index) => {
    const filePath = path.join(uploadDir, `${index === 0 ? 'changed' : `large-${index}`}.mp4`);
    fs.writeFileSync(filePath, crypto.randomBytes(4 * 1024 * 1024));
    return filePath;
  });
  let activeParts = 0;
  let maxActiveParts = 0;
  let uploadCounter = 0;
  const releaseParts = deferred();
  const uploadNames = new Map();
  const uploadSession = {
    cookies: { async get() { return []; } },
    async clearCache() {},
    async clearStorageData() {},
    async fetch(url, options = {}) {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/team/auth/session') {
        return Response.json({ authenticated: true, user: { id: 'upload-user' } });
      }
      if (pathname === '/api/team/auth/csrf') return Response.json({ csrfToken: 'upload-csrf' });
      if (pathname === '/api/team/devices') return Response.json({ id: 'upload-device' });
      if (pathname === '/api/team/uploads') {
        const body = JSON.parse(options.body);
        assert.equal(body.targetKind, 'batch_asset');
        assert.equal(body.usage, 'batch_asset');
        assert.equal(body.role, 'opening');
        const uploadId = `scheduled-${++uploadCounter}`;
        uploadNames.set(uploadId, body.relativeName);
        return Response.json({ uploadId, partSize: 1024 * 1024, missingParts: [1] });
      }
      if (pathname.includes('/parts/')) {
        activeParts += 1;
        maxActiveParts = Math.max(maxActiveParts, activeParts);
        await releaseParts.promise;
        activeParts -= 1;
        return Response.json({ replayed: false });
      }
      if (pathname.endsWith('/complete')) {
        const uploadId = pathname.split('/').at(-2);
        if (uploadNames.get(uploadId) === 'changed.mp4') {
          return Response.json({ error: 'source_changed', message: 'changed' }, { status: 409 });
        }
        return Response.json({ state: 'ready' });
      }
      throw new Error(`unexpected scheduler request ${pathname}`);
    },
  };
  const scheduler = new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'deployment-scheduler',
    stateRoot: uploadStateRoot, session: uploadSession, platform: 'windows', reveal: () => {},
  });
  await scheduler.synchronizeIdentity();
  let maxTimerGap = 0;
  let lastTimerTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxTimerGap = Math.max(maxTimerGap, now - lastTimerTick);
    lastTimerTick = now;
  }, 10);
  const schedulerIds = await scheduler.createUploads(uploadFiles, {
    resourceType: 'project', resourceId: 'project-scheduler',
    targetKind: 'batch_asset', role: 'opening',
  });
  clearInterval(timer);
  assert.equal(schedulerIds.length, uploadFiles.length);
  assert.ok(maxTimerGap < 100, '选择文件后不得同步阻塞主进程');
  const immediateRecords = scheduler.listTransfers();
  assert.ok(immediateRecords.some((record) => !persistedTransfer(uploadStateRoot, record.id).expectedSha256),
    'createUploads 必须在全部哈希完成前返回');
  assert.ok(immediateRecords.every((record) => record.target
    && record.target.resourceType === 'project'
    && record.target.resourceId === 'project-scheduler'
    && record.target.targetKind === 'batch_asset'
    && record.target.role === 'opening'));
  assert.equal(JSON.stringify(immediateRecords).includes(root), false, '传输状态不得暴露本机路径');
  const beforeInvalid = scheduler.listTransfers().length;
  await assert.rejects(() => scheduler.createUploads([uploadFiles[0]], {
    resourceType: 'project', resourceId: 'project-scheduler', targetKind: 'unknown_target',
  }), /目标类型/);
  await assert.rejects(() => scheduler.createUploads([uploadFiles[0]], {
    resourceType: 'project', resourceId: 'project-scheduler', targetKind: 'project_image', role: 'opening',
  }), /批量素材/);
  assert.equal(scheduler.listTransfers().length, beforeInvalid, '非法目标不得创建传输记录');
  const deadline = Date.now() + 10_000;
  while (maxActiveParts < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(maxActiveParts, 2, '上传并发上限应为 2');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(maxActiveParts <= 2, '上传并发不得超过上限');
  await new Promise((resolve) => setTimeout(resolve, 100));
  maxTimerGap = 0;
  lastTimerTick = performance.now();
  const uploadTimer = setInterval(() => {
    const now = performance.now();
    maxTimerGap = Math.max(maxTimerGap, now - lastTimerTick);
    lastTimerTick = now;
  }, 10);
  // 模拟异常退出时的磁盘快照：两条传输已有 uploadId，三条还在等并发位。
  const crashState = path.join(root, 'upload-after-crash');
  fs.cpSync(uploadStateRoot, crashState, { recursive: true });
  releaseParts.resolve();
  await scheduler.waitForIdle();
  clearInterval(uploadTimer);
  assert.ok(maxTimerGap < 100, '上传期间主进程定时器应保持响应');
  const finished = scheduler.listTransfers().map((record) => persistedTransfer(uploadStateRoot, record.id));
  assert.equal(finished.filter((record) => record.state === 'ready').length, 4);
  const sourceChanged = finished.find((record) => record.relativeName === 'changed.mp4');
  assert.equal(sourceChanged.state, 'failed');
  assert.equal(sourceChanged.failureCode, 'source_changed');
  assert.match(sourceChanged.failureMessage, /源文件已变化/);
  for (const record of scheduler.listTransfers()) {
    assert.equal(Object.hasOwn(record, 'localPath'), false);
    assert.equal(Object.hasOwn(record, 'sourcePath'), false);
  }
  const recoveredParts = [];
  const checkedUploads = [];
  const restarted = new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'deployment-scheduler',
    stateRoot: crashState, platform: 'windows', reveal: () => {},
    session: { ...uploadSession, async fetch(url, options = {}) {
      const route = new URL(url).pathname;
      if (/^\/api\/team\/uploads\/scheduled-\d+$/.test(route)) {
        const id = route.split('/').at(-1);
        checkedUploads.push(id);
        // 旧进程未收到第 1 片的回执，但服务端已落盘。只能重发仍缺少的第 3 片。
        return Response.json({ id, state: 'receiving', partSize: 1024 * 1024, missingParts: [3] });
      }
      if (route.includes('/parts/')) recoveredParts.push(route);
      return uploadSession.fetch(url, options);
    } },
  });
  await restarted.synchronizeIdentity();
  await restarted.waitForIdle();
  assert.deepEqual(checkedUploads.sort(), ['scheduled-1', 'scheduled-2']);
  assert.equal(recoveredParts.filter((route) => route.endsWith('/3')).length, 2);
  assert.equal(recoveredParts.filter((route) => route.endsWith('/1')).length, 3);
  assert.equal(restarted.listTransfers().filter((record) => record.state === 'ready').length, 4);
  assert.equal(restarted.listTransfers().filter((record) => record.state === 'failed').length, 1);
  await restarted.stop();

  const updateState = path.join(root, 'update-state');
  const newController = () => new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'deployment-scheduler',
    stateRoot: updateState, session: uploadSession, platform: 'windows', reveal: () => {},
  });
  const upgrading = newController();
  await upgrading.synchronizeIdentity();
  const target = { resourceType: 'project', resourceId: 'project-scheduler', targetKind: 'batch_asset', role: 'opening' };
  const [paused, toResume] = await upgrading.createUploads(uploadFiles.slice(1, 3), target);
  upgrading.pauseTransfer(paused);
  await upgrading.pauseForUpdate();
  await upgrading.stop();
  const updated = newController();
  await updated.synchronizeIdentity();
  await updated.waitForIdle();
  assert.equal(updated.listTransfers().find(t => t.id === toResume).state, 'ready', '更新重启后自动续传');
  assert.equal(updated.listTransfers().find(t => t.id === paused).pauseReason, 'manual', '不得恢复用户手动暂停的传输');
  const failed = [];
  const accepted = await updated.createUploads([path.join(uploadDir, 'gone.mp4'), uploadFiles[3]], target,
    (index) => failed.push(index));
  await updated.waitForIdle();
  assert.deepEqual(failed, [0], '校验后移走的文件单独报错');
  assert.equal(accepted.length, 1);
  assert.equal(updated.listTransfers().find(t => t.id === accepted[0]).state, 'ready');
  await updated.stop();
  // 同一上传复用一个 signal。已结束的请求不能等到整项取消时才释放分片监听。
  const signals = new Set();
  let putCount = 0;
  let failPart = false;
  const multiPart = new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'upload-listener-test',
    stateRoot: path.join(root, 'upload-listener-state'), platform: 'windows', reveal: () => {},
    session: { ...uploadSession, async fetch(url, options = {}) {
      const route = new URL(url).pathname;
      if (options.signal && route.startsWith('/api/team/uploads')) signals.add(options.signal);
      if (route === '/api/team/uploads') {
        const partSize = 64 * 1024;
        const parts = Math.ceil(JSON.parse(options.body).expectedSize / partSize);
        return Response.json({
          uploadId: failPart ? 'interrupted' : 'many-parts', partSize,
          missingParts: Array.from({ length: parts }, (_, index) => index + 1),
        });
      }
      if (route.includes('/parts/')) {
        putCount++;
        if (failPart) throw new TypeError('fetch failed');
        return Response.json({ replayed: false });
      }
      if (route.endsWith('/complete')) return Response.json({ state: 'ready' });
      return uploadSession.fetch(url, options);
    } },
  });
  try {
    await multiPart.synchronizeIdentity();
    for (const interrupt of [false, true]) {
      failPart = interrupt;
      putCount = 0;
      signals.clear();
      const [id] = await multiPart.createUploads([uploadFiles[interrupt ? 4 : 3]], target);
      await multiPart.waitForIdle();
      assert.equal(multiPart.listTransfers().find(t => t.id === id).state, interrupt ? 'failed' : 'ready');
      assert.equal(putCount, interrupt ? 1 : 64);
      assert.ok(signals.size > 0);
      for (const signal of signals) {
        assert.equal(getEventListeners(signal, 'abort').length, 0, '分片请求结束后应释放取消监听');
      }
    }
  } finally {
    await multiPart.stop();
  }

  const transferSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'desktop', 'client', 'remote-transfer.ts'), 'utf8');
  assert.doesNotMatch(transferSource, /fs\.readSync\b/, '主进程不得同步读取被传输文件');
  assert.doesNotMatch(transferSource, /fs\.copyFileSync\b/, '跨盘存盘必须保持异步复制');
  assert.match(transferSource, /withHashingTurn/, '同一时间只能有一个文件在校验');
  console.log('team client remote transfer tests passed');
} finally {
  releaseFirstPart.resolve(new Response(new Uint8Array([97, 98, 99, 100])));
  fs.rmSync(root, { recursive: true, force: true });
}
