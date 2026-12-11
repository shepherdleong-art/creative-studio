import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { RemoteTransferController } = require('../dist-desktop/client/remote-transfer.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-client-folder-downloads-'));
const stateRoot = path.join(root, 'client-state');
const userFolder = path.join(root, 'MySavedFilms');
fs.mkdirSync(userFolder, { recursive: true });

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

const videoA = Buffer.from('video-bytes-a-folder-download');
const coverA = Buffer.from('cover-bytes-a-folder-download');
const fileBytes = new Map([
  ['11111111-1111-4111-8111-111111111111', videoA],
  ['22222222-2222-4222-8222-222222222222', coverA],
]);

let downloadCalls = 0;
let receiptCalls = 0;
let failNext = false;
let serveFile;
const revealed = [];

const session = {
  cookies: { async get() { return [{ name: '__Host-team_session', value: 'test-session' }]; } },
  async clearCache() {},
  async clearStorageData() {},
  async fetch(url, options) {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/team/auth/session') {
      return Response.json({ authenticated: true, user: { id: 'user-1' } });
    }
    if (pathname === '/api/team/auth/csrf') return Response.json({ csrfToken: 'csrf-1' });
    if (pathname === '/api/team/downloads/receipts') {
      receiptCalls += 1;
      return Response.json({ ok: true });
    }
    if (pathname.startsWith('/api/team/files/')) {
      downloadCalls += 1;
      if (failNext) {
        failNext = false;
        return new Response('temporary failure', { status: 503 });
      }
      const id = decodeURIComponent(pathname.split('/').at(-1));
      const bytes = fileBytes.get(id);
      if (!bytes) return new Response('not found', { status: 404 });
      if (serveFile) return serveFile(bytes, options.headers);
      return new Response(bytes, { status: 200 });
    }
    throw new Error(`unexpected request: ${pathname}`);
  },
};

const manifests = [
  {
    fileId: '11111111-1111-4111-8111-111111111111',
    seriesId: 'series-1',
    version: 1,
    size: videoA.length,
    sha256: sha256Of(videoA),
    etag: '"etag-1"',
    displayName: '20261203-XQ22A-01.mp4',
    relativeDirectory: '20261203-XQ22A/01-v1',
    manual: true,
  },
  {
    fileId: '22222222-2222-4222-8222-222222222222',
    seriesId: 'series-2',
    version: 1,
    size: coverA.length,
    sha256: sha256Of(coverA),
    etag: '"etag-2"',
    displayName: '20261203-XQ22A-01-封面.jpg',
    relativeDirectory: '20261203-XQ22A/01-v1',
    manual: true,
  },
];

try {
  const controller = new RemoteTransferController({
    origin: 'https://studio.example.test',
    deploymentId: 'dep-folder',
    stateRoot,
    session,
    platform: 'windows',
    reveal: (target) => { revealed.push(target); },
  });
  await controller.synchronizeIdentity();
  assert.equal(controller.getLastDownloadDirectory(), undefined);

  // 1. Download directly to user-chosen folder (NOT hidden accounts/<hash>/downloads)
  const ids = await controller.createDownloads(manifests, { targetRoot: userFolder });
  assert.equal(ids.length, 2);
  await controller.waitForIdle();
  assert.equal(controller.getLastDownloadDirectory(), path.resolve(userFolder));
  assert.equal(receiptCalls, 0, 'manual folder downloads must not post auto-delivery receipts');
  assert.equal(downloadCalls, 2);

  const savedVideo = path.join(userFolder, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01.mp4');
  const savedCover = path.join(userFolder, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01-封面.jpg');
  assert.deepEqual(fs.readFileSync(savedVideo), videoA);
  assert.deepEqual(fs.readFileSync(savedCover), coverA);

  // Hidden internal downloads directory must stay untouched
  const accountDir = path.join(stateRoot, 'accounts', fs.readdirSync(path.join(stateRoot, 'accounts'))[0]);
  assert.equal(fs.existsSync(path.join(accountDir, 'downloads')), false, 'must not duplicate files into internal hash folder');

  // 2. revealDownload opens the file inside userFolder
  assert.equal(await controller.revealDownload(ids[0]), true);
  assert.equal(revealed[0], savedVideo);

  // 3. Re-clicking into the same folder skips already-downloaded files
  await controller.createDownloads(manifests, { targetRoot: userFolder });
  await controller.waitForIdle();
  assert.equal(downloadCalls, 2, 'existing verified files in same folder should be skipped');

  // 4. If user deletes a file from disk and clicks again, it re-downloads
  fs.unlinkSync(savedCover);
  await controller.createDownloads([manifests[1]], { targetRoot: userFolder });
  await controller.waitForIdle();
  assert.equal(downloadCalls, 3, 'deleted file should re-download cleanly');
  assert.deepEqual(fs.readFileSync(savedCover), coverA);

  // 5. Failed download retries automatically when user triggers createDownloads again
  const userFolder2 = path.join(root, 'SecondFolder');
  fs.mkdirSync(userFolder2, { recursive: true });
  failNext = true;
  const [failedId] = await controller.createDownloads([manifests[0]], { targetRoot: userFolder2 });
  await controller.waitForIdle();
  assert.equal(controller.listTransfers().find((t) => t.id === failedId).state, 'failed');

  const [retriedId] = await controller.createDownloads([manifests[0]], { targetRoot: userFolder2 });
  assert.equal(retriedId, failedId);
  await controller.waitForIdle();
  assert.equal(controller.listTransfers().find((t) => t.id === failedId).state, 'ready');
  assert.deepEqual(
    fs.readFileSync(path.join(userFolder2, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01.mp4')),
    videoA,
  );

  // 6. Existing different file with same name in user-chosen folder is preserved (non-overwrite rename)
  const userFolder3 = path.join(root, 'ThirdFolder');
  const existingPath = path.join(userFolder3, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01.mp4');
  fs.mkdirSync(path.dirname(existingPath), { recursive: true });
  fs.writeFileSync(existingPath, 'user-edited-version');
  await controller.createDownloads([manifests[0]], { targetRoot: userFolder3 });
  await controller.waitForIdle();
  assert.equal(fs.readFileSync(existingPath, 'utf8'), 'user-edited-version', 'must never overwrite user file');
  const renamedPath = path.join(userFolder3, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01 (1).mp4');
  assert.deepEqual(fs.readFileSync(renamedPath), videoA, 'should save alongside without overwriting');

  // 7. Relative targetRoot is rejected
  await assert.rejects(() => controller.createDownloads(manifests, { targetRoot: 'relative/path' }), /保存目录无效/);

  const stateOf = (id) => controller.listTransfers().find((item) => item.id === id).state;

  // 8. 跨盘硬链接失败时走异步复制，且同名的用户文件仍不能覆盖。
  const crossVolumeFolder = path.join(root, 'CrossVolume');
  const crossVolumeExisting = path.join(
    crossVolumeFolder, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01.mp4',
  );
  fs.mkdirSync(path.dirname(crossVolumeExisting), { recursive: true });
  fs.writeFileSync(crossVolumeExisting, 'cross-volume-user-file');
  const realLinkSync = fs.linkSync;
  const realLink = fs.promises.link;
  const realCopyFileSync = fs.copyFileSync;
  const realCopyFile = fs.promises.copyFile;
  let syncCopyCalls = 0;
  let asyncCopyCalls = 0;
  const failCrossDeviceLink = () => {
    throw Object.assign(new Error('forced cross-device link'), { code: 'EXDEV' });
  };
  fs.linkSync = failCrossDeviceLink;
  fs.promises.link = async () => failCrossDeviceLink();
  fs.copyFileSync = (...args) => {
    syncCopyCalls += 1;
    return realCopyFileSync(...args);
  };
  fs.promises.copyFile = async (...args) => {
    asyncCopyCalls += 1;
    return realCopyFile(...args);
  };
  try {
    const [crossVolumeId] = await controller.createDownloads([manifests[0]], { targetRoot: crossVolumeFolder });
    await controller.waitForIdle();
    assert.equal(stateOf(crossVolumeId), 'ready');
    assert.equal(syncCopyCalls, 0, 'cross-volume publication must not block on fs.copyFileSync');
    assert.ok(asyncCopyCalls >= 2, 'EEXIST must retry through asynchronous exclusive copies');
    assert.equal(fs.readFileSync(crossVolumeExisting, 'utf8'), 'cross-volume-user-file');
    assert.deepEqual(
      fs.readFileSync(path.join(
        crossVolumeFolder, '20261203-XQ22A', '01-v1', '20261203-XQ22A-01 (1).mp4',
      )),
      videoA,
    );
  } finally {
    fs.linkSync = realLinkSync;
    fs.promises.link = realLink;
    fs.copyFileSync = realCopyFileSync;
    fs.promises.copyFile = realCopyFile;
  }

  const sharedFolder = path.join(root, 'Shared');
  fs.mkdirSync(sharedFolder);
  const sameName = manifests.map((item) => ({ ...item, relativeDirectory: '', displayName: 'film.mp4' }));
  const unrelatedPart = path.join(sharedFolder, 'film.mp4.part');
  const userBytes = Buffer.alloc(120, 42);
  fs.writeFileSync(unrelatedPart, userBytes);
  const concurrentIds = await controller.createDownloads(sameName, { targetRoot: sharedFolder });
  await controller.waitForIdle();
  assert.deepEqual(concurrentIds.map(stateOf), ['ready', 'ready']);
  const contents = ['film.mp4', 'film (1).mp4'].map((name) => fs.readFileSync(path.join(sharedFolder, name), 'utf8'));
  assert.deepEqual(contents.sort(), [videoA.toString(), coverA.toString()].sort());
  assert.deepEqual(fs.readFileSync(unrelatedPart), userBytes);

  // 用户在选定目录修改了上次保存的文件；重下需保留改稿并取得正确字节。
  fs.writeFileSync(savedCover, Buffer.alloc(coverA.length, 99));
  await controller.createDownloads([manifests[1]], { targetRoot: userFolder });
  await controller.waitForIdle();
  assert.deepEqual(fs.readFileSync(savedCover), Buffer.alloc(coverA.length, 99));
  assert.deepEqual(fs.readFileSync(savedCover.replace('.jpg', ' (1).jpg')), coverA);

  const retryFolder = path.join(root, 'Retries');
  fs.mkdirSync(retryFolder);
  serveFile = (bytes) => new Response(Buffer.alloc(bytes.length, 0));
  const [retryId] = await controller.createDownloads([sameName[0]], { targetRoot: retryFolder });
  await controller.waitForIdle();
  assert.equal(stateOf(retryId), 'failed');
  const rangeRequests = [];
  serveFile = (bytes, headers) => {
    rangeRequests.push(headers.range);
    return headers.range ? new Response(null, { status: 416 }) : new Response(bytes.subarray(0, 5));
  };
  controller.resumeTransfer(retryId);
  await controller.waitForIdle();
  assert.equal(stateOf(retryId), 'failed');
  assert.deepEqual(rangeRequests, [undefined], '校验失败后应重新获取全文件');
  serveFile = (bytes, headers) => {
    rangeRequests.push(headers.range);
    return new Response(bytes.subarray(5), { status: 206 });
  };
  controller.resumeTransfer(retryId);
  await controller.waitForIdle();
  assert.equal(stateOf(retryId), 'ready');
  assert.deepEqual(rangeRequests, [undefined, 'bytes=5-']);
  assert.deepEqual(fs.readFileSync(path.join(retryFolder, 'film.mp4')), videoA);

  // 同一文件可以按清单保存到另一个子目录；重启后也不能穿过已有目录链接。
  const outside = path.join(root, 'Other');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(sharedFolder, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const [linkedId] = await controller.createDownloads([{ ...sameName[0], relativeDirectory: 'linked' }], { targetRoot: sharedFolder });
  await controller.waitForIdle();
  assert.equal(stateOf(linkedId), 'failed');
  assert.deepEqual(fs.readdirSync(outside), []);

  // 旧记录中指向用户目录的 .part 不具备所有权，取消、重新领取都不能修改它。
  const ledgerPath = path.join(accountDir, 'transfers.json');
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const interrupted = ledger.transfers.find((item) => item.id === retryId);
  interrupted.state = 'running';
  interrupted.partPath = unrelatedPart;
  const legacyFailed = ledger.transfers.find((item) => item.id === linkedId);
  legacyFailed.partPath = unrelatedPart;
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
  const staging = path.join(accountDir, 'download-staging', retryId + '.part');
  fs.renameSync(path.join(retryFolder, 'film.mp4'), staging);
  const callsBeforeRestart = downloadCalls;
  const restarted = new RemoteTransferController({
    origin: 'https://studio.example.test', deploymentId: 'dep-folder', stateRoot, session,
    platform: 'windows', reveal() {},
  });
  await restarted.synchronizeIdentity();
  await restarted.waitForIdle();
  assert.equal(restarted.listTransfers().find((item) => item.id === retryId).state, 'ready');
  assert.equal(callsBeforeRestart, downloadCalls, '完整暂存文件只需校验和发布');
  assert.deepEqual(fs.readFileSync(path.join(retryFolder, 'film.mp4')), videoA);
  await restarted.cancelTransfer(linkedId);
  assert.deepEqual(fs.readFileSync(unrelatedPart), userBytes);

  console.log('team-client-folder-downloads.test.mjs passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
