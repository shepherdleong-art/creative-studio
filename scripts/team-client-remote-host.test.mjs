import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mock } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const tick = () => new Promise((resolve) => setImmediate(resolve));
let preloadVideoPath;
function load(file, modules, globals = {}) {
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(source, {
    module: loaded, exports: loaded.exports,
    require: (name) => modules[name] ?? require(name),
    __dirname: path.resolve('desktop'),
    process,
    URL,
    ...globals,
  }, { filename: file });
  return loaded.exports;
}

process.env.CREATIVE_STUDIO_CLIENT_INSTALL_ROOT = path.join('fake-electron', 'stable-install');
process.env.CREATIVE_STUDIO_CLIENT_STATE_ROOT = path.join(process.env.CREATIVE_STUDIO_CLIENT_INSTALL_ROOT, 'client-state');
const calls = { starts: 0, stops: 0, remoteHosts: 0, remoteStops: 0, exits: 0, shutdownRequests: 0, flushes: 0, cookieFlushes: 0, userDataPaths: [], errors: [] };
const app = new EventEmitter();
app.requestSingleInstanceLock = () => true;
app.isPackaged = false;
app.getPath = (name) => path.join('fake-electron', name);
app.getVersion = () => '0.7.1';
app.setPath = (name, value) => { if (name === 'userData') calls.userDataPaths.push(value); };
app.whenReady = () => Promise.resolve();
app.quit = () => {};
app.exit = () => { calls.exits += 1; };
const remoteSession = {
  name: 'shared-team-session',
  async flushStorageData() { calls.flushes += 1; },
  cookies: { async flushStore() { calls.cookieFlushes += 1; } },
};
const remoteController = { async stop() { calls.remoteStops += 1; }, async pauseForUpdate() {}, async resumeAfterUpdate() {}, reportUiError() {}, updateInstallFailed() {} };
const remoteHost = {
  mode: 'remote', origin: 'https://studio.example.test', preloadPath: 'preload.js',
  session: remoteSession, remote: remoteController,
  isQuitRequested: () => false,
  setIpcHandlerRemover() {}, clearIpcHandlers() {}, onWindowClosed() {},
  shutdown: async () => {},
};
const fakeWindow = new EventEmitter();
fakeWindow.webContents = new EventEmitter();
fakeWindow.webContents.send = () => { calls.shutdownRequests += 1; };
fakeWindow.isDestroyed = () => false;
fakeWindow.isMinimized = () => false;
fakeWindow.show = () => {};
fakeWindow.focus = () => {};
const modules = {
  electron: { app, dialog: { showMessageBox: async (options) => { calls.errors.push(options.message); } } },
  './service-spawn': {
    resolveServicePaths: () => ({}), resolveNodeExecutable: () => process.execPath,
    startService: async () => { calls.starts += 1; throw new Error('remote must not start service'); },
  },
  './client/remote-host': {
    readRemoteClientConfig: (env = process.env) => ({ mode: 'remote', origin: env.CREATIVE_STUDIO_SERVER_ORIGIN }),
    defaultClientStateRoot: () => process.env.CREATIVE_STUDIO_CLIENT_STATE_ROOT ?? path.join('fake-electron', 'client-state'),
    confirmRemoteClientHealth: async () => {},
    createRemoteClientHost: async (options) => {
      calls.remoteHosts += 1;
      calls.installUpdate = options.installUpdate;
      assert.equal(options.origin, 'https://studio.example.test');
      return remoteHost;
    },
  },
  './client/update-helper': { spawnIndependentUpdateHelper: async options => { calls.helperStarts = (calls.helperStarts ?? 0) + 1; calls.helperOptions = options; return { jobId: 'test-job' }; } },
  './client/client-diagnostic-reporter': { ClientDiagnosticReporter: class {} },
  './client/ui-diagnostics': { installClientUiDiagnostics: () => () => {} },
  './window': { createWindow: (host) => { assert.equal(host, remoteHost); return fakeWindow; } },
  './ipc': { CHANNELS: { quitRequested: 'desktop:quit-requested' } },
  './reassembled-navigation': {
    consumeFilmNavigationRequest: () => { throw new Error('remote must not read local film navigation'); },
    completeFilmNavigation: () => {},
  },
};
process.env.CREATIVE_STUDIO_CLIENT_MODE = 'remote';
process.env.CREATIVE_STUDIO_SERVER_ORIGIN = 'https://studio.example.test/path-that-must-be-rejected';
const folderDialog = {};
const remoteHostModules = {
  electron: { app, dialog: folderDialog },
  './remote-transfer': { RemoteTransferController: class {} },
  '../upload-targets': require('../dist-desktop/upload-targets.js'),
  './background-update': require('../dist-desktop/client/background-update.js'),
  './client-diagnostic-reporter': { ClientDiagnosticReporter: class { setIdentity() {} report() {} } },
  './ui-diagnostics': { installClientUiDiagnostics: () => () => {} }, './client-diagnostics': {},
};
const remoteHostModule = load('desktop/client/remote-host.ts', remoteHostModules, {
  process: { ...process, env: { ...process.env, CREATIVE_STUDIO_CLIENT_MODE: 'local' } },
});
const uploadTargets = require('../dist-desktop/upload-targets.js');
const videoTypes = await import('../lib/video-file-types.ts');
assert.deepEqual(Array.from(uploadTargets.VIDEO_UPLOAD_EXTENSIONS), Array.from(videoTypes.VIDEO_FILE_EXTENSIONS),
  '批量视频选择框必须与后端扩展名白名单一致');
assert.deepEqual(Array.from(uploadTargets.MIXCUT_UPLOAD_EXTENSIONS), Array.from(videoTypes.MIXCUT_VIDEO_FILE_EXTENSIONS),
  '混剪视频选择框必须与后端扩展名白名单一致');
const { readRemoteClientConfig, configureRemotePermissions, RemoteClientController } = remoteHostModule;
let requestPermission, checkPermission;
const folderHost = new RemoteClientController({ origin: 'https://studio.example.test', stateRoot: 'fake-electron' }, remoteSession);
// 撤回和维护来自同一个握手，后台提示和手动入口必须同步。
const updateCaps = { apiVersion: 1, deploymentId: 'test', supportedClientRange: '*',
  compatible: true, maintenance: true, uploadConstraints: { partSize: 1 },
  update: { manifestUrl: 'https://studio.example.test/client-updates/current.manifest.json' } };

// 从真实 host.start 进入：空闲交付指数退避到 30 秒，有交付时回到 1 秒；
// 慢响应只挂住本轮，恢复时不补发积压的交付查询。会话查询只在启动、Cookie
// 变更和 401/403 时发生，空闲轮询不再每秒读一次会话。
{
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-poll-'));
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // Node 的原生 AbortSignal.timeout 不使用 mock 时钟。
  const deadline = mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms).unref();
    return controller.signal;
  });
  const pollModule = load('desktop/client/remote-host.ts', {
    ...remoteHostModules,
    './remote-transfer': require('../dist-desktop/client/remote-transfer.js'),
    './client-diagnostics': require('../dist-desktop/client/client-diagnostics.js'),
    './client-diagnostic-reporter': require('../dist-desktop/client/client-diagnostic-reporter.js'),
  }, { setTimeout, clearTimeout, setInterval, clearInterval });
  const PollHost = pollModule.RemoteClientController;
  assert.equal(pollModule.TRANSFER_POLL_ACTIVE_MS, 1_000);
  assert.equal(pollModule.TRANSFER_POLL_IDLE_MAX_MS, 30_000);
  assert.equal(pollModule.TRANSFER_POLL_FAILURE_MAX_MS, 30_000);
  const payloadA = Buffer.from('poll-delivery-a');
  const payloadB = Buffer.from('poll-delivery-b');
  const manifestA = {
    fileId: 'poll-file-a', seriesId: 'poll-series-a', version: 1, size: payloadA.length,
    sha256: createHash('sha256').update(payloadA).digest('hex'),
    etag: 'poll-etag-a', displayName: 'poll-a.bin',
  };
  const manifestB = {
    fileId: 'poll-file-b', seriesId: 'poll-series-b', version: 1, size: payloadB.length,
    sha256: createHash('sha256').update(payloadB).digest('hex'),
    etag: 'poll-etag-b', displayName: 'poll-b.bin',
  };
  let diagnosticReports = 0;
  let identityReads = 0, deliveryReads = 0, fileDownloads = 0, receipts = 0;
  let holdDelivery, deliverySignal;
  let offline = false;
  let account = 'poll-user';
  const itemsByAccount = new Map([['poll-user', []], ['poll-user-b', []]]);
  const pollHost = new PollHost({ origin: 'https://studio.example.test', stateRoot }, {
    cookies: { get: async () => [], on() {} },
    async clearCache() {},
    async clearStorageData() {},
    async fetch(url, init) {
      switch (new URL(url).pathname) {
        case '/api/team/client-capabilities': return Response.json({ ...updateCaps, maintenance: false });
        case '/api/team/auth/session':
          identityReads++;
          return Response.json({ authenticated: true, user: { id: account } });
        case '/api/team/auth/csrf': return Response.json({ csrfToken: 'fixture' });
        case '/api/team/devices': return Response.json({ id: 'poll-device' });
        case '/api/team/errors/report':
          if (offline) throw new Error('network_offline');
          diagnosticReports++;
          return Response.json({ errorId: 'reconnected' }, { status: 201 });
        case '/api/team/downloads':
          deliveryReads++;
          deliverySignal = init.signal;
          if (offline) return new Response(null, { status: 503 });
          await holdDelivery?.promise;
          return Response.json({ items: itemsByAccount.get(account) ?? [] });
        case '/api/team/files/poll-file-a':
          fileDownloads++;
          return new Response(payloadA, { status: 200, headers: { etag: manifestA.etag } });
        case '/api/team/files/poll-file-b':
          fileDownloads++;
          return new Response(payloadB, { status: 200, headers: { etag: manifestB.etag } });
        case '/api/team/downloads/receipts':
          receipts++;
          return Response.json({ state: 'completed' });
        default: throw new Error('Unexpected fixture route');
      }
    },
  });
  async function flush() { await tick(); await tick(); }
  async function advance(ms) { mock.timers.tick(ms); await flush(); }
  try {
    holdDelivery = Promise.withResolvers();
    await pollHost.start();
    await flush();
    assert.equal(deliveryReads, 1);
    assert.equal(identityReads, 1, '启动时只读一次会话身份');
    await advance(4000);
    assert.equal(deliveryReads, 1, '启动时的交付请求也必须计入正在执行的轮询');
    holdDelivery.resolve();
    await flush();

    // 连续查空：1s → 2s → 4s → 8s → 16s → 30s 上限。
    await advance(999);
    assert.equal(deliveryReads, 1);
    await advance(1);
    assert.equal(deliveryReads, 2);
    await advance(1999);
    assert.equal(deliveryReads, 2);
    await advance(1);
    assert.equal(deliveryReads, 3);
    await advance(3999);
    assert.equal(deliveryReads, 3);
    await advance(1);
    assert.equal(deliveryReads, 4);
    await advance(7999);
    assert.equal(deliveryReads, 4);
    await advance(1);
    assert.equal(deliveryReads, 5);
    await advance(15999);
    assert.equal(deliveryReads, 5);
    await advance(1);
    assert.equal(deliveryReads, 6);
    await advance(29999);
    assert.equal(deliveryReads, 6);
    await advance(1);
    assert.equal(deliveryReads, 7);
    await advance(29999);
    assert.equal(deliveryReads, 7);
    await advance(1);
    assert.equal(deliveryReads, 8, '空闲退避上限为 30 秒');
    assert.equal(identityReads, 1, '空闲轮询不得重复读取会话');

    // 刚有交付：立即回到 1 秒轮询；同一清单重放不得重复下载。
    itemsByAccount.set('poll-user', [{ manifest: manifestA, deliveryState: 'pending' }]);
    await advance(30000);
    assert.equal(deliveryReads, 9, '新文件最迟在一个退避上限内被发现');
    await pollHost.transfers.waitForIdle();
    assert.equal(fileDownloads, 1);
    assert.equal(receipts, 1);
    assert.equal(pollHost.transfers.listTransfers().filter((item) => item.kind === 'download').length, 1);
    await advance(999);
    assert.equal(deliveryReads, 9);
    await advance(1);
    assert.equal(deliveryReads, 10, '有交付时回到 1 秒轮询');
    assert.equal(fileDownloads, 1, '清单重放不得重复下载');
    await advance(1000);
    assert.equal(deliveryReads, 11, '下载完成后下一轮仍按 1 秒空闲起点');
    itemsByAccount.set('poll-user', []);
    await advance(1999);
    assert.equal(deliveryReads, 11);
    await advance(1);
    assert.equal(deliveryReads, 12, '终态 ready 不得被当作活跃交付');
    await advance(3999);
    assert.equal(deliveryReads, 12);
    await advance(1);
    assert.equal(deliveryReads, 13, '清空后按 2/4 秒继续退避');

    // 失败：5s → 10s → 20s → 30s 上限；503 不得触发会话重读。
    offline = true;
    pollHost.reportUiError({ stage: 'client_ui', phase: 'error', code: 'ui_runtime_error', clientEventId: 'offline-poll' });
    await flush();
    assert.equal(pollHost.diagnostics.pending().length, 1);
    await advance(8000);
    assert.equal(deliveryReads, 14);
    await advance(4999);
    assert.equal(deliveryReads, 14);
    await advance(1);
    assert.equal(deliveryReads, 15);
    await advance(9999);
    assert.equal(deliveryReads, 15);
    await advance(1);
    assert.equal(deliveryReads, 16);
    await advance(19999);
    assert.equal(deliveryReads, 16);
    await advance(1);
    assert.equal(deliveryReads, 17);
    await advance(29999);
    assert.equal(deliveryReads, 17);
    await advance(1);
    assert.equal(deliveryReads, 18, '失败退避上限为 30 秒');
    assert.equal(identityReads, 1, '503 不是会话失效，不得重读身份');

    // 断网重连：恢复后按当前空闲退避继续，不补发积压请求。
    offline = false;
    await advance(30000);
    assert.equal(deliveryReads, 19);
    assert.equal(diagnosticReports, 1, '恢复联网后无新异常也应补传');
    assert.equal(pollHost.diagnostics.pending().length, 0);
    await advance(15999);
    assert.equal(deliveryReads, 19);
    await advance(1);
    assert.equal(deliveryReads, 20);

    // 慢响应：15 秒超时，超时前不得重叠发起下一轮。
    holdDelivery = Promise.withResolvers();
    await advance(30000);
    assert.equal(deliveryReads, 21);
    await advance(14999);
    assert.equal(deliveryReads, 21, '慢响应未超时前不得重叠轮询');
    assert.equal(deliverySignal.aborted, false);
    await advance(1);
    assert.ok(deliverySignal.aborted, '卡住的清单请求应有 15 秒超时上限');
    holdDelivery.resolve();
    await flush();
    assert.equal(deliveryReads, 21, '超时后的迟到响应不得立即补发');
    await advance(4999);
    assert.equal(deliveryReads, 21);
    await advance(1);
    assert.equal(deliveryReads, 22);

    // 换号：Cookie 变更立即重读身份并切到新账号，旧账号数据不得混入。
    itemsByAccount.set('poll-user-b', [{ manifest: manifestB, deliveryState: 'pending' }]);
    account = 'poll-user-b';
    pollHost.onSessionCookieChanged({ name: '__Host-team_session' });
    await flush();
    assert.equal(identityReads, 2, '换号必须重新读取会话身份');
    assert.equal(deliveryReads, 23, '换号后立即查询新账号清单');
    assert.deepEqual(
      pollHost.transfers.listTransfers().filter((item) => item.kind === 'download').map((item) => item.fileId),
      ['poll-file-b'],
      '新账号只看到自己的交付',
    );
    await advance(1000);
    assert.equal(deliveryReads, 24);
    assert.equal(fileDownloads, 2, '新账号交付只下载一次');

    account = 'poll-user';
    pollHost.onSessionCookieChanged({ name: '__Host-team_session' });
    await flush();
    assert.equal(identityReads, 3);
    assert.deepEqual(
      pollHost.transfers.listTransfers().filter((item) => item.kind === 'download').map((item) => item.fileId),
      ['poll-file-a'],
      '切回原账号只恢复原账号交付',
    );
    holdDelivery = Promise.withResolvers();
    await advance(1000);
    assert.equal(deliveryReads, 26);
    assert.equal(fileDownloads, 2, '切回原账号不得重复下载');

    // 退出：取消尚未返回的请求，迟到响应不得重新启动轮询。
    await pollHost.stop();
    assert.ok(deliverySignal.aborted, '退出应取消尚未返回的交付请求');
    holdDelivery.resolve();
    await flush();
    await advance(10000);
    assert.equal(deliveryReads, 26, '迟到响应不得重新启动轮询');
  } finally {
    deadline.mock.restore();
    mock.timers.reset();
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }
}
const policyHost = new RemoteClientController({ origin: 'https://studio.example.test', stateRoot: 'fake-electron',
  installRoot: 'fake-install', installUpdate: async () => { throw Error('maintenance must block install'); } },
  { fetch: async () => Response.json(updateCaps) });
let prepareCalls = 0;
policyHost.background.notice = { phase: 'ready', sha256: 'a'.repeat(64), releaseId: 'next', total: 2, received: 2 };
policyHost.background.prepare = async () => { prepareCalls++; return { sha256: 'a'.repeat(64) }; };
policyHost.transfers = { listTransfers: () => [], pauseForUpdate: async () => {}, resumeAfterUpdate() {} };
assert.equal((await policyHost.installClientUpdate()).started, false);
assert.equal(prepareCalls, 0, '维护期间连下载都不应开始');
assert.equal(policyHost.background.notice.phase, 'idle');
updateCaps.maintenance = false;
delete updateCaps.update;
policyHost.background.notice = { phase: 'ready', sha256: 'a'.repeat(64), releaseId: 'next', total: 2, received: 2 };
await policyHost.getClientStatus();
assert.equal(policyHost.background.notice.phase, 'idle', '撤回入口应收起提示');
  const policyStatus = await policyHost.getClientStatus();
  assert.deepEqual(Array.from(policyStatus.uploadTargetKinds),
    ['project_image', 'batch_asset', 'canvas_asset', 'detail_page_source', 'mixcut_asset']);
  assert.equal(policyStatus.supportsDropUpload, true);
let chooserUser = 'user-a';
const pickedFolders = [];
folderHost.capabilities = { compatible: true, maintenance: false };
folderHost.transfers = {
  currentUser: async () => chooserUser,
  getLastDownloadDirectory: () => 'last-folder',
  createDownloads: async (_items, options) => { pickedFolders.push(options.targetRoot); return ['transfer-a']; },
};
folderDialog.showOpenDialog = async (parent, options) => {
  assert.equal(parent, fakeWindow);
  assert.equal(options.defaultPath, 'last-folder');
  return { canceled: true, filePaths: [] };
};
assert.equal((await folderHost.createDownloads(fakeWindow, [], { chooseFolder: true })).canceled, true);
folderDialog.showOpenDialog = async () => {
  chooserUser = 'user-b';
  return { canceled: false, filePaths: [path.resolve('chosen')] };
};
await assert.rejects(folderHost.createDownloads(fakeWindow, [], { chooseFolder: true }), /账号已切换/);
assert.deepEqual(pickedFolders, []);
const selection = await folderHost.createDownloads(fakeWindow, [], { chooseFolder: true });
assert.equal(selection.targetFolderName, 'chosen');
assert.deepEqual(pickedFolders, [path.resolve('chosen')]);
  const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-upload-paths-'));
  const videos = [
    path.join(uploadRoot, 'one.mp4'),
    path.join(uploadRoot, 'two.mov'),
  ];
  for (const file of videos) fs.writeFileSync(file, 'video');
  preloadVideoPath = videos[0];
  const image = path.join(uploadRoot, 'image.jpg');
  fs.writeFileSync(image, 'image');
  const uploadDirectory = path.join(uploadRoot, 'folder.mp4');
  fs.mkdirSync(uploadDirectory);
  const pickedUploads = [];
  folderHost.transfers = {
    async createUploads(paths, target) {
      pickedUploads.push({ paths, target });
      return ['upload-transfer'];
    },
  };
  const batchTarget = {
    resourceType: 'project', resourceId: 'project-a', targetKind: 'batch_asset', role: 'opening',
  };
  folderDialog.showOpenDialog = async (parent, options) => {
    assert.equal(parent, fakeWindow);
    assert.equal(options.title, '选择要导入批量生产的视频');
    assert.deepEqual(options.filters, [{ name: '视频', extensions: ['mp4', 'mov', 'avi', 'webm'] }]);
    return { canceled: false, filePaths: videos };
  };
  const chosenUploads = await folderHost.chooseUploadFiles(fakeWindow, batchTarget);
  assert.deepEqual(Array.from(chosenUploads.transferIds), ['upload-transfer']);
  assert.deepEqual(Array.from(pickedUploads.at(-1).paths), videos.map((file) => path.resolve(file)));
  assert.deepEqual({ ...pickedUploads.at(-1).target }, batchTarget);
  const droppedUploads = await folderHost.uploadDroppedFiles(fakeWindow, [videos[0], videos[1]], batchTarget);
  assert.deepEqual(Array.from(droppedUploads.transferIds), ['upload-transfer']);
  const mixed = await folderHost.uploadDroppedFiles(fakeWindow, [videos[0], image, uploadDirectory, videos[1]], batchTarget);
  assert.deepEqual(Array.from(pickedUploads.at(-1).paths), videos.slice(0, 2).map((file) => path.resolve(file)));
  assert.deepEqual(Array.from(mixed.transferIds), ['upload-transfer']);
  assert.deepEqual(Array.from(mixed.rejected, (entry) => entry.index), [1, 2]);
  assert.ok(!JSON.stringify(mixed).includes(uploadRoot), '拒绝原因不得包含本机路径');
  await assert.rejects(() => folderHost.uploadDroppedFiles(fakeWindow, [image], batchTarget), /不支持/);
  await assert.rejects(() => folderHost.uploadDroppedFiles(fakeWindow, [uploadDirectory], batchTarget), /普通文件/);
  const missingUpload = path.join(uploadRoot, 'private-folder', 'missing.mp4');
  await assert.rejects(
    () => folderHost.uploadDroppedFiles(fakeWindow, [missingUpload], batchTarget),
    (error) => {
      assert.equal(error.message, '无法读取所选文件，请重新选择');
      assert.equal(error.message.includes(uploadRoot), false, 'lstat errors must not expose the selected absolute path');
      assert.equal(error.message.includes('missing.mp4'), false, 'lstat errors must not expose the selected filename');
      return true;
    },
  );
  await assert.rejects(() => folderHost.uploadDroppedFiles(fakeWindow, Array(101).fill(videos[0]), batchTarget), /数量/);
  try {
    const link = path.join(uploadRoot, 'linked.mp4');
    fs.symlinkSync(videos[0], link);
    await assert.rejects(() => folderHost.uploadDroppedFiles(fakeWindow, [link], batchTarget), /符号链接|普通文件/);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) throw error;
  }
  await assert.rejects(() => folderHost.chooseUploadFiles(fakeWindow, {
    resourceType: 'project', resourceId: 'project-a', targetKind: 'project_image', role: 'opening',
  }), /批量素材/);
  fs.rmSync(uploadRoot, { recursive: true, force: true });
configureRemotePermissions({
  setPermissionRequestHandler: handler => { requestPermission = handler; },
  setPermissionCheckHandler: handler => { checkPermission = handler; },
}, 'https://studio.example.test');
const contents = { isDestroyed: () => false, getURL: () => 'https://studio.example.test/projects/one' };
for (const [permission, requestingUrl, isMainFrame, expected] of [
  ['fullscreen', 'https://studio.example.test/projects/one', true, true],
  ['fullscreen', 'https://other.example.test/', true, false],
  ['fullscreen', 'https://studio.example.test/', false, false],
  ['media', 'https://studio.example.test/', true, false],
  ['clipboard-sanitized-write', 'https://studio.example.test/team/members', true, true],
  ['clipboard-sanitized-write', 'https://other.example.test/', true, false],
  ['clipboard-sanitized-write', 'https://studio.example.test/', false, false],
  ['clipboard-sanitized-write', 'https://studio.example.test:444/', true, false],
  ['clipboard-sanitized-write', 'https://studio.example.test.evil.test/', true, false],
  ['clipboard-read', 'https://studio.example.test/', true, false],
  ['deprecated-sync-clipboard-read', 'https://studio.example.test/', true, false],
]) {
  const details = { requestingUrl, isMainFrame };
  requestPermission(contents, permission, result => assert.equal(result, expected), details);
  assert.equal(checkPermission(contents, permission, new URL(requestingUrl).origin, details), expected);
}
for (const untrustedContents of [
  null,
  { ...contents, isDestroyed: () => true },
  { ...contents, getURL: () => 'https://other.example.test/' },
]) {
  const details = { requestingUrl: 'https://studio.example.test/', isMainFrame: true };
  requestPermission(untrustedContents, 'clipboard-sanitized-write', result => assert.equal(result, false), details);
  assert.equal(checkPermission(untrustedContents, 'clipboard-sanitized-write', 'https://studio.example.test', details), false);
}

const cookieCacheFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-cookie-cache-'));
const cacheSession = {
  cacheClears: 0,
  async clearCache() { this.cacheClears += 1; },
};
const remoteControllerForCookies = new RemoteClientController({
  origin: 'https://studio.example.test',
  stateRoot: cookieCacheFixture,
  preloadPath: 'preload.js',
  isQuitRequested: () => false,
  setIpcHandlerRemover() {},
  clearIpcHandlers() {},
  onWindowClosed() {},
  shutdown: async () => {},
}, cacheSession);
remoteControllerForCookies.onSessionCookieChanged({ name: '__Host-team_session' });
await tick();
assert.equal(cacheSession.cacheClears, 1, '团队会话 Cookie 变更必须清理 Electron 缓存');
remoteControllerForCookies.onSessionCookieChanged({ name: 'unrelated' });
await tick();
assert.equal(cacheSession.cacheClears, 1, '无关 Cookie 不得触发媒体缓存清理');
const localTeamHostModule = load('desktop/client/remote-host.ts', remoteHostModules, {
  process: { ...process, env: { ...process.env, CREATIVE_STUDIO_CLIENT_MODE: 'local-team' } },
});
const localTeamCookieController = new localTeamHostModule.RemoteClientController({
  origin: 'https://studio.example.test',
  stateRoot: cookieCacheFixture,
  preloadPath: 'preload.js',
  isQuitRequested: () => false,
  setIpcHandlerRemover() {},
  clearIpcHandlers() {},
  onWindowClosed() {},
  shutdown: async () => {},
}, cacheSession);
localTeamCookieController.onSessionCookieChanged({ name: 'creative_studio_team_session_local' });
await tick();
assert.equal(cacheSession.cacheClears, 2, 'local-team 会话 Cookie 变更同样必须清理缓存');
fs.rmSync(cookieCacheFixture, { recursive: true, force: true });
assert.throws(() => readRemoteClientConfig(process.env), /origin|来源|地址/i);
const localTeamConfig = {
  CREATIVE_STUDIO_CLIENT_MODE: 'local-team',
  CREATIVE_STUDIO_SERVER_ORIGIN: 'http://127.0.0.1:3400',
};
const localTeam = readRemoteClientConfig(localTeamConfig);
assert.equal(localTeam.mode, 'remote');
assert.equal(localTeam.origin, 'http://127.0.0.1:3400');
for (const origin of [
  'https://127.0.0.1:3400', 'http://localhost:3400', 'http://0.0.0.0:3400',
  'http://example.test:3400', 'http://127.0.0.1:3400/path',
]) {
  assert.throws(() => readRemoteClientConfig({ ...localTeamConfig, CREATIVE_STUDIO_SERVER_ORIGIN: origin }),
    /127\.0\.0\.1/, 'local-team 只允许无路径的 HTTP 回环 origin');
}
assert.throws(() => readRemoteClientConfig({
  CREATIVE_STUDIO_CLIENT_MODE: 'remote', CREATIVE_STUDIO_SERVER_ORIGIN: 'http://127.0.0.1:3400',
}), /HTTPS/, 'remote 的 HTTPS 要求不得被本地模式放宽');
process.env.CREATIVE_STUDIO_SERVER_ORIGIN = 'https://studio.example.test';
const safeSetTimeout = (...args) => { const timer = setTimeout(...args); timer.unref(); return timer; };
load('desktop/main.ts', modules, { setInterval, clearInterval, setTimeout: safeSetTimeout, clearTimeout });
await tick();
await tick();
assert.equal(calls.remoteHosts, 1, calls.errors.join('\n'));
assert.equal(calls.starts, 0, 'remote Host 不得 spawn 生产后台');
assert.deepEqual(calls.userDataPaths, [path.join(process.env.CREATIVE_STUDIO_CLIENT_STATE_ROOT, 'electron')], '稳定 userData 必须在单实例锁与持久 Session 前设置');
assert.equal(calls.shutdownRequests, 0, 'remote 启动不得发公共 shutdown');
const transfersForUpdate = { currentUser: async () => null, clientIdentity: 'test-device', reportUpdateResult() {} };
await calls.installUpdate('https://studio.example.test/client-updates/current.manifest.json', transfersForUpdate);
await calls.installUpdate('https://studio.example.test/client-updates/current.manifest.json', transfersForUpdate);
assert.equal(calls.helperStarts, 1, '同一客户端正在更新时不得启动第二个独立助手');
calls.helperOptions.onResult({ status: 'rejected' });
await calls.installUpdate('https://studio.example.test/client-updates/current.manifest.json', transfersForUpdate);
assert.equal(calls.helperStarts, 2, '异步更新失败后必须能够再次启动助手');
calls.helperOptions.onResult({ status: 'committed' });

app.emit('before-quit', { preventDefault() {} });
await tick();
await tick();
assert.equal(calls.remoteStops, 1, 'remote 关闭必须停止本机传输控制器');
assert.equal(calls.flushes, 1, '退出必须等待持久 Session 的存储落盘');
assert.equal(calls.cookieFlushes, 1, '退出必须把登录 Cookie 写盘（flushStorageData 不写 Cookie）');
assert.equal(calls.exits, 1, 'remote 关闭必须退出本机客户端');
assert.equal(calls.shutdownRequests, 0, 'remote 关闭不得发公共 shutdown');
remoteSession.flushStorageData = async () => { throw new Error('isolated storage failure'); };
load('desktop/main.ts', modules, { setInterval, clearInterval, setTimeout: safeSetTimeout, clearTimeout });
await tick();
await tick();
app.emit('before-quit', { preventDefault() {} });
await tick();
await tick();
assert.equal(calls.exits, 2, 'Cookie 持久化失败也不能阻止本机客户端退出');
assert.equal(calls.cookieFlushes, 2, '网页存储写盘失败时仍要写 Cookie');
remoteSession.flushStorageData = () => new Promise(() => {});
load('desktop/main.ts', modules, { setInterval, clearInterval, setTimeout: safeSetTimeout, clearTimeout });
await tick();
await tick();
const beforeBoundedQuit = Date.now();
app.emit('before-quit', { preventDefault() {} });
await new Promise(resolve => setTimeout(resolve, 2300));
assert.equal(calls.exits, 3, 'Cookie 持久化超时后仍必须有界退出本机客户端');
assert.ok(Date.now() - beforeBoundedQuit >= 1800 && Date.now() - beforeBoundedQuit < 6000, '异常持久化必须有明确的短超时边界');

const remoteSource = fs.readFileSync('desktop/window.ts', 'utf8');
assert.match(remoteSource, /session:\s*host\.session/, 'remote BrowserWindow 与原生传输必须共用 Session');
assert.doesNotMatch(remoteSource, /webSecurity:\s*false|contextIsolation:\s*false|sandbox:\s*false/);
const mainSource = fs.readFileSync('desktop/main.ts', 'utf8');
assert.match(mainSource, /client\/remote-host/);
assert.match(mainSource, /\['remote', 'local-team'\]/, 'local-team 必须在单实例锁前使用独立 userData');
let exposedBridge;
const preloadInvokes = [];
const preloadElectron = {
  contextBridge: { exposeInMainWorld: (name, value) => { exposedBridge = value; } },
  ipcRenderer: {
    on() {},
    invoke: async (channel, ...args) => {
      preloadInvokes.push({ channel, args });
      return { transferIds: ['preload-transfer'] };
    },
  },
  webUtils: {
    getPathForFile: (file) => file?.path ?? '',
  },
};
load('desktop/preload.ts', { electron: preloadElectron }, { window: new EventTarget(), CustomEvent });
assert.ok(exposedBridge);
const dropTarget = { resourceType: 'project', resourceId: 'project-a', targetKind: 'batch_asset' };
await assert.rejects(() => exposedBridge.uploadDroppedFiles([{ name: 'forged.mp4' }], dropTarget), /本机/);
assert.equal(preloadInvokes.length, 0, '有文件取不到本机路径时必须整批拒绝且不得发 IPC');
const preloadResult = await exposedBridge.uploadDroppedFiles([{ path: preloadVideoPath }], dropTarget);
assert.deepEqual(Array.from(preloadResult.transferIds), ['preload-transfer']);
assert.equal(preloadInvokes.length, 1);
assert.equal(preloadInvokes[0].channel, 'desktop:client-upload-dropped-files');
assert.deepEqual(Array.from(preloadInvokes[0].args[0]), [preloadVideoPath]);
assert.deepEqual({ ...preloadInvokes[0].args[1] }, dropTarget);
console.log('team client remote host tests passed');
