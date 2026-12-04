import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';
import ffmpeg from 'ffmpeg-static';
import { activateFixtureAdministrator, withLocalService } from './page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './ui-acceptance-fixtures.mjs';

const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const source = file => import(pathToFileURL(path.resolve(file)).href);

export async function withSecurityService(action) {
  if (process.env.TEAM_PHASE3_SECURITY_DEV !== '1') return withLocalService(action);
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  assert.notEqual(port, 3000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-security-'));
  const origin = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE'].map(key => [key, process.env[key]]));
  Object.assign(env, { TEMP: root, TMP: root, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS: '--require=' + JSON.stringify(path.resolve('scripts/team-server/no-external-network.cjs')),
    CREATIVE_STUDIO_DATA_ROOT: root, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
    CREATIVE_STUDIO_DEPLOYMENT_ID: randomUUID(), CREATIVE_STUDIO_TRUSTED_ORIGIN: origin,
    CREATIVE_STUDIO_PORT: String(port), CREATIVE_STUDIO_TEAM_LOCAL_HTTP: '1',
    CREATIVE_STUDIO_SERVER_RELEASE_ID: 'local-preview', CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0' });
  const server = spawn(process.execPath, [path.resolve('node_modules/next/dist/bin/next'), 'dev', '--hostname', '127.0.0.1', '--port', String(port)],
    { env, cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-16_000); });
  try {
    const deadline = Date.now() + 120_000;
    for (;;) {
      assert.equal(server.exitCode, null, log);
      const ready = await fetch(origin + '/api/team/health/ready', { signal: AbortSignal.timeout(3000) }).catch(() => null);
      await ready?.body?.cancel();
      if (ready?.ok) break;
      assert.ok(Date.now() < deadline, log);
      await sleep(200);
    }
    await action({ root, origin, env, buildId: 'development-tracer',
      openDb: () => new Database(path.join(root, 'data/workbench.db'), { timeout: 5000 }) });
  } finally {
    if (process.env.TEAM_PHASE3_SECURITY_LOG) fs.writeFileSync(process.env.TEAM_PHASE3_SECURITY_LOG, log.replaceAll(root, '[isolated-root]'));
    if (server.exitCode === null) {
      const exited = new Promise(resolve => server.once('exit', resolve));
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      else server.kill('SIGTERM');
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  }
}

export async function prepareSecurityFixtures(service) {
  const previous = { ...process.env };
  Object.assign(process.env, { CREATIVE_STUDIO_DATA_ROOT: service.root, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server' });
  register(pathToFileURL(path.resolve('scripts/typescript-extension-loader.mjs')).href, import.meta.url);
  const api = createUiAcceptanceApi(service.origin);
  const admin = await activateFixtureAdministrator(service, api, { id: 'security-admin', password: randomUUID() + 'Aa!9' });
  const accounts = [];
  for (const suffix of ['a', 'b']) {
    const employeeId = 'security-' + suffix;
    const password = randomUUID() + 'Aa!9';
    const created = await api.createEmployee(admin, { employeeId, displayName: employeeId });
    accounts.push({ employeeId, password, session: await api.activate(employeeId, created.credential, password) });
  }
  const provider = await api.createProvider(admin, { name: '安全回归离线供应商', apiKey: 'fixture-not-a-real-key' });
  const project = await api.createProject(accounts[0].session, { providerId: provider.id, productCode: 'P3-SECURITY', editorName: '安全回归' });
  await api.json(accounts[0].session, '/api/batch-production/prepare?projectId=' + project.id);
  const { createTeamAccessContext } = await source('lib/team-service/resource-scopes.ts');
  const { runWithAccessContext } = await source('lib/media-core/access-context.ts');
  const assets = await source('lib/batch-production/assets.ts');
  const versions = await source('lib/batch-production/versions.ts');
  const scripts = await source('lib/batch-production/scripts.ts');
  const plans = await source('lib/batch-production/plans.ts');
  const { registerArtifact } = await source('lib/batch-production/artifacts.ts');
  const proxies = await source('lib/batch-production/proxy-cache.ts');
  const { PROXY_PROFILE_VERSION } = await source('lib/batch-production/proxy-executor.ts');
  const { browserPreviewPath } = await source('lib/video-browser-preview.ts');
  const db = service.openDb();
  const owner = db.prepare("SELECT ownerUserId FROM team_resource_scopes WHERE resourceType='project' AND resourceId=?").pluck().get(project.id);
  const access = createTeamAccessContext({ db, principal: { userId: owner, role: 'employee' } });
  const videoPath = path.join(service.root, 'storage/videos/security.mp4');
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  const encoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=960x540:r=24:d=2',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath],
  { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
  assert.equal(encoded.status, 0, encoded.stderr);
  const fingerprint = 'sha256:' + hash(videoPath);
  const fixture = runWithAccessContext(access, () => {
    const batchId = versions.createBatchProduction(db, project.id, '安全矩阵批次');
    const batchVersionId = versions.createBatchProductionVersion(db, batchId, { copyCount: 1 });
    const locationJson = { kind: 'managed', relativePath: 'storage/videos/security.mp4' };
    const assetId = assets.createAsset(db, { projectId: project.id, sourceKind: 'managed', locationJson,
      contentFingerprint: fingerprint, mediaKind: 'video', mediaJson: { width: 960, height: 540, durationUs: 2_000_000 } });
    db.prepare("INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt) VALUES (?,?,'managed',?,'healthy',?)")
      .run(randomUUID(), assetId, JSON.stringify(locationJson), new Date().toISOString());
    const file = access.registerFile({ absolutePath: videoPath, mimeType: 'video/mp4',
      references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }] });
    const analysisId = assets.createAnalysisVersionAndSetCurrent(db, { projectId: project.id, assetId,
      analyzerVersion: 'security-v1', providerId: 'offline', model: 'fixture', analysisJson: { usable: true, durationUs: 2_000_000 } });
    versions.addAssetToPool(db, batchVersionId, { assetId, analysisId });
    const scriptId = scripts.createProjectScript(db, project.id, { sourceKind: 'script_draft', sourceId: 'security-fixture',
      title: '安全回归', bodyText: '真实下载权限测试。', sourceVersion: '1' });
    const snapshotId = scripts.snapshotScriptIntoBatch(db, batchVersionId, { scriptId, copyCount: 1 });
    const [planId] = plans.createOutputPlansForSnapshot(db, batchVersionId, snapshotId);
    const outputVersionId = plans.createOutputVersion(db, planId, { arrangementJson: { productionReady: true, preset: '3:4', editRevision: 0,
      clips: [{ clipId: 'clip', assetId, sourceStartUs: 0, sourceEndUs: 2_000_000, timelineStartUs: 0, timelineEndUs: 2_000_000 }],
      cover: { assetId, timeUs: 0 } } });
    // A registered real-media download fixture. Rendering fidelity is independently
    // verified by batch-renderer/export-preflight, never inferred from this fixture.
    const exportVideo = 'outputs/security-export.mp4';
    const exportCover = 'outputs/security-export.jpg';
    fs.mkdirSync(path.join(service.root, 'storage/outputs'), { recursive: true });
    fs.copyFileSync(videoPath, path.join(service.root, 'storage', exportVideo));
    const cover = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', videoPath, '-frames:v', '1', path.join(service.root, 'storage', exportCover)],
      { windowsHide: true, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cover.status, 0, cover.stderr);
    for (const [kind, relativePath] of [['video', exportVideo], ['cover', exportCover]]) {
      registerArtifact(db, project.id, { batchId, batchVersionId, outputPlanId: planId, outputVersionId,
        kind, relativePath, checksum: 'sha256:' + hash(path.join(service.root, 'storage', relativePath)) });
    }
    return { projectId: project.id, batchId, batchVersionId, assetId, file, videoPath, fingerprint };
  });
  const query = `projectId=${project.id}`;
  function readyProxy(assetId = fixture.assetId, large = false, contentFingerprint = fingerprint, sourcePath = videoPath) {
    const proxyKey = proxies.computeProxyKey({ assetId, contentFingerprint, profileVersion: PROXY_PROFILE_VERSION });
    const item = proxies.getOrCreatePendingProxyCacheItem(db, project.id, { assetId, proxyKey, profileVersion: PROXY_PROFILE_VERSION });
    const file = path.join(service.root, item.relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const encoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', sourcePath,
      '-vf', 'scale=480:270', '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast',
      ...(large ? ['-b:v', '128M', '-minrate', '128M', '-maxrate', '128M', '-bufsize', '256M', '-x264-params', 'nal-hrd=cbr:force-cfr=1'] : ['-crf', '30']),
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file],
    { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
    assert.equal(encoded.status, 0, encoded.stderr);
    db.prepare("UPDATE batch_proxy_cache_items SET status='ready',fileSizeBytes=?,checksum=?,pendingDeleteAt=NULL WHERE id=?")
      .run(fs.statSync(file).size, 'sha256:' + hash(file), item.id);
    return { file, sha256: hash(file), bytes: fs.statSync(file).size, id: item.id, assetId };
  }
  return { ...fixture, db, access, api, adminSession: admin, accounts, sessionA: accounts[0].session, sessionB: accounts[1].session,
    routes: [
      { label: 'batch-preview', video: true, url: `/api/batch-production/preview/${fixture.assetId}?${query}&batchId=${fixture.batchId}&batchVersionId=${fixture.batchVersionId}` },
      { label: 'asset-preview', video: true, url: `/api/batch-production/assets/${fixture.assetId}/preview?${query}` },
      { label: 'videos', video: true, url: '/api/videos/videos/security.mp4?preview=1' },
      { label: 'thumbnail', url: `/api/batch-production/assets/${fixture.assetId}/thumbnail?${query}` },
      { label: 'scrub-strip', url: `/api/batch-production/assets/${fixture.assetId}/scrub-strip?${query}` },
    ],
    readyProxy: () => readyProxy(),
    leaseProxy: () => runWithAccessContext(access, () => {
      // Separate immutable asset/key: never replace an already registered proxy
      // with different pressure-test bytes under the same managed-file identity.
      const leaseSource = path.join(service.root, 'storage/videos/lease.mp4');
      fs.copyFileSync(videoPath, leaseSource);
      const locationJson = { kind: 'managed', relativePath: 'storage/videos/lease.mp4' };
      // A distinct legal MP4 free atom keeps video content playable while giving
      // this source its own real full-file fingerprint.
      fs.appendFileSync(leaseSource, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]));
      const leaseFingerprint = 'sha256:' + hash(leaseSource);
      const assetId = assets.createAsset(db, { projectId: project.id, sourceKind: 'managed', locationJson,
        contentFingerprint: leaseFingerprint, mediaKind: 'video', mediaJson: { width: 960, height: 540, durationUs: 2_000_000 } });
      db.prepare("INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt) VALUES (?,?,'managed',?,'healthy',?)")
        .run(randomUUID(), assetId, JSON.stringify(locationJson), new Date().toISOString());
      access.registerFile({ absolutePath: leaseSource, mimeType: 'video/mp4', references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }] });
      const media = readyProxy(assetId, true, leaseFingerprint, leaseSource);
      return { ...media, url: `/api/batch-production/preview/${assetId}?${query}` };
    }),
    frozenAutoProxyPool: () => runWithAccessContext(access, () => {
      const original = path.join(service.root, 'storage/videos/automatic-1080.mp4');
      const encoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=24:d=2',
        '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-b:v', '8M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', original],
      { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
      assert.equal(encoded.status, 0, encoded.stderr);
      const sha256 = hash(original);
      const batchId = versions.createBatchProduction(db, project.id, '独立真冻结自动代理验收');
      const batchVersionId = versions.createBatchProductionVersion(db, batchId, { copyCount: 1 });
      const locationJson = { kind: 'managed', relativePath: 'storage/videos/automatic-1080.mp4' };
      const assetId = assets.createAsset(db, { projectId: project.id, sourceKind: 'managed', locationJson,
        contentFingerprint: 'sha256:' + sha256, mediaKind: 'video', mediaJson: { width: 1920, height: 1080, durationUs: 2_000_000 } });
      db.prepare("INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt) VALUES (?,?,'managed',?,'healthy',?)")
        .run(randomUUID(), assetId, JSON.stringify(locationJson), new Date().toISOString());
      access.registerFile({ absolutePath: original, mimeType: 'video/mp4', references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }] });
      const analysisId = assets.createAnalysisVersionAndSetCurrent(db, { projectId: project.id, assetId,
        analyzerVersion: 'security-auto-v1', providerId: 'offline', model: 'fixture', analysisJson: { usable: true, durationUs: 2_000_000 } });
      versions.addAssetToPool(db, batchVersionId, { assetId, analysisId });
      versions.updateBatchProductionStatus(db, project.id, batchId, 'running');
      const frozen = db.prepare('SELECT inputState,frozenAt FROM batch_production_versions WHERE id=?').get(batchVersionId);
      return { ...frozen, sha256,
        preview: `/api/batch-production/preview/${assetId}?${query}&batchId=${batchId}&batchVersionId=${batchVersionId}`,
        workspace: `/api/batch-production/batches/${batchId}/workspace?${query}` };
    }),
    pendingDerivative: () => {
      const jobKey = createHash('sha256').update(path.resolve(videoPath)).digest('hex');
      db.prepare(`INSERT INTO media_derivative_jobs (jobKey,sourcePath,derivativePath,status,leaseOwner,leaseUntil,createdAt,updatedAt)
        VALUES (?,?,?,'running','security-fixture',?,?,?)`)
        .run(jobKey, videoPath, browserPreviewPath(videoPath), Date.now() + 120_000, Date.now(), Date.now());
      return () => db.prepare('DELETE FROM media_derivative_jobs WHERE jobKey=?').run(jobKey);
    },
    close: async () => { db.close(); process.env = previous; },
  };
}
