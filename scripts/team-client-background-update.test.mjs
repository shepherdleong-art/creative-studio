import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { BackgroundClientUpdate } from '../dist-desktop/client/background-update.js';
import { ClientUpdateCoordinator } from '../dist-desktop/client/update-coordinator.js';
import { preparedArchive } from '../dist-desktop/client/update-archive.js';
import { signUpdateManifest } from '../dist-desktop/client/update-package.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-update-background-'));
const origin = 'https://studio.example.test';
const url = origin + '/client-updates/current.manifest.json';
try {
  const zip = new ZipArchive();
  zip.append(JSON.stringify({ releaseId: 'next', version: '0.7.1' }), { name: 'release.json' });
  zip.append('test', { name: 'entry.js' });
  const chunks = [];
  zip.on('data', chunk => chunks.push(chunk));
  await zip.finalize();
  const bytes = Buffer.concat(chunks);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const sign = releaseId => signUpdateManifest({ schemaVersion: 1, releaseId, version: '0.7.1', platform, arch,
    size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    api: { min: 1, max: 1 }, clientStateSchema: { min: 1, max: 1 }, entry: 'entry.js',
    packageUrl: origin + '/client-updates/' + releaseId + '.zip' }, privateKey);
  const installed = sign('old'), candidate = sign('next');
  const pointer = path.join(root, 'current.json');
  fs.writeFileSync(pointer, JSON.stringify({ schemaVersion: 1, releaseId: 'old', directory: 'versions/old', manifest: installed }));
  fs.writeFileSync(path.join(root, 'update-public-key.pem'), pem);
  fs.mkdirSync(path.join(root, 'client-state'), { recursive: true });
  let latest = installed, downloads = 0, corrupt = false;
  const fetch = async request => {
    if (request === url) return Response.json(latest);
    assert.equal(request, latest.packageUrl);
    downloads++;
    const body = corrupt ? Buffer.alloc(bytes.length) : bytes;
    const stream = new ReadableStream({ async start(controller) {
      controller.enqueue(body.subarray(0, 8));
      await new Promise(resolve => setTimeout(resolve, 20));
      controller.enqueue(body.subarray(8));
      controller.close();
    } });
    return new Response(stream);
  };
  const notices = [];
  const make = () => new BackgroundClientUpdate({ origin, installRoot: root, fetch }, state => notices.push(state));
  const first = make();
  assert.equal(await first.prepare(url), null);
  assert.equal(downloads, 0);
  latest = candidate;
  await Promise.all([first.prepare(url), first.prepare(url)]);
  assert.equal(downloads, 1);
  assert.ok(notices.some(s => s.phase === 'downloading' && s.received > 0 && s.received < s.total));
  assert.equal(notices.at(-1).phase, 'ready');
  assert.equal(JSON.parse(fs.readFileSync(pointer)).releaseId, 'old');
  assert.deepEqual(fs.readdirSync(path.join(root, 'client-state')), []);
  first.stop();
  const restarted = make();
  await restarted.prepare(url);
  assert.equal(downloads, 1, '已校验的下载跨重启复用');
  const cache = preparedArchive(root, candidate.sha256);
  fs.writeFileSync(cache, Buffer.alloc(bytes.length));
  const background = make();
  corrupt = true;
  await assert.rejects(background.prepare(url), /SHA-256/);
  assert.equal(background.notice.phase, 'failed');
  assert.ok(!fs.existsSync(cache) && !fs.existsSync(cache + '.part'));
  // Withdraw after the first body bytes arrive. Even a stalled body that does not
  // observe the fetch signal must release the .part file before the next check.
  const phases = [];
  let started;
  const firstChunk = new Promise(resolve => { started = resolve; });
  const interrupted = new BackgroundClientUpdate({ origin, installRoot: root, fetch: async request => {
    if (request === url) return Response.json(candidate);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.subarray(0, 8)); } }));
  } }, notice => {
    phases.push(notice.phase);
    if (notice.phase === 'downloading' && notice.received > 0) started();
  });
  const pending = interrupted.prepare(url);
  await firstChunk;
  interrupted.withdraw();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(phases.at(-1), 'idle');
  assert.ok(!phases.includes('ready') && !phases.includes('failed'));
  assert.ok(!fs.existsSync(cache) && !fs.existsSync(cache + '.part'));
  corrupt = false;
  await background.prepare(url);
  const events = [];
  const coordinator = () => new ClientUpdateCoordinator({
    rootDir: root, publicKey: pem, platform, arch, trustedOrigins: [origin], preparedSha256: candidate.sha256,
    spaceProbe: async required => {
      assert.ok(required <= candidate.size + 64 * 1024 ** 2, '已缓存的包不能再预留第二份 ZIP');
    },
    fetch: async request => { assert.equal(request, url, '安装只读取最新清单，不重复下载 ZIP'); return Response.json(latest); },
    processControl: { pauseTransfers: async () => events.push('pause'), resumeTransfers: async () => events.push('resume'),
      stopCurrent: async () => events.push('stop'), startVersion: async () => ({
        waitForHealth: async () => ({ healthy: true, stateSchema: 1, apiVersion: 1 }), stop: async () => {},
      }) },
  });
  latest = signUpdateManifest({ ...Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'signature')),
    releaseId: 'superseding', sha256: 'f'.repeat(64) }, privateKey);
  assert.equal((await coordinator().applyFromUrl(url)).status, 'rejected');
  latest = candidate;
  fs.writeFileSync(cache, Buffer.alloc(bytes.length));
  assert.equal((await coordinator().applyFromUrl(url)).status, 'rejected');
  assert.deepEqual(events, [], '变更或损坏的包不能暂停员工传输');
  fs.writeFileSync(cache, bytes);
  assert.equal((await coordinator().applyFromUrl(url)).status, 'committed');
  assert.deepEqual(events, ['pause', 'stop', 'resume']);
  assert.equal(JSON.parse(fs.readFileSync(pointer)).releaseId, 'next');
  console.log('PASS background progress, single download, restart reuse, retry and confirmed cached install');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
