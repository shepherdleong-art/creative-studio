import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NextRequest } from 'next/server.js';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const { registerHooks } = module as unknown as { registerHooks(hooks: {
  resolve(specifier: string, context: unknown, next: (specifier: string, context: unknown) => { url: string }): { url: string };
}): void };
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === 'next/server' ? 'next/server.js' : specifier, context);
} });
// Short real temp paths avoid Windows libvips path limits. No benchmark fixture is used.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-'));
Object.assign(process.env, { CREATIVE_STUDIO_DATA_ROOT: root, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300', CREATIVE_STUDIO_DEPLOYMENT_ID: 'history-test',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test', CREATIVE_STUDIO_MODULE_BATCH: '0' });
const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
ensureServerDeploymentMarker({ mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'history-test', trustedOrigin: 'https://studio.example.test' });
const { getDb, closeDb } = await import('../lib/db.ts');
const db = getDb();
const { stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const originalSpawn = childProcess.spawn;
const native: Array<{ source: string; done: boolean; args: string[] }> = [];
let peak = 0;
childProcess.spawn = function (command: string, args: string[], ...rest: unknown[]) {
  const child = originalSpawn.call(childProcess, command, args, ...rest as [object]);
  if (String(command).toLowerCase().includes('ffmpeg') && args.some(arg => arg.includes('.preview-thumbnails'))) {
    const entry = { source: args[args.indexOf('-i') + 1], args, done: false };
    native.push(entry);
    peak = Math.max(peak, native.filter(item => !item.done).length);
    child.once('close', () => { entry.done = true; });
  }
  return child;
} as typeof childProcess.spawn;
module.syncBuiltinESMExports();
const storageRoot = path.join(root, 'storage');
const cacheFiles = () => fs.existsSync(path.join(storageRoot, '.preview-thumbnails'))
  ? fs.readdirSync(path.join(storageRoot, '.preview-thumbnails'), { recursive: true }).map(String).filter(file => file.endsWith('.webp')) : [];
async function until(predicate: () => boolean, message: string): Promise<void> {
  const deadline = performance.now() + 12_000;
  while (!predicate() && performance.now() < deadline) await delay(20);
  assert.ok(predicate(), message);
}
try {
  const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
  const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
  const { checkBatchProductionReadiness } = await import('../lib/batch-production/readiness.ts');
  assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
  assert.equal((await checkBatchProductionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
  const { BoundedKdfScheduler, createTeamAuthService } = await import('../lib/team-service/auth/service.ts');
  const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
  const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
  const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
  const passwordParams = { N: 1024, r: 8, p: 1 };
  const initial = await initializeFirstAdministrator({ db, employeeId: 'admin', displayName: '管理员', kdf, passwordParams });
  const auth = createTeamAuthService({ db, kdf, passwordParams });
  setTeamAuthServiceForTests(auth);
  const first = await auth.login({ employeeId: 'admin', password: initial.credential });
  const password = 'History-test-2026';
  await auth.changeOwnPassword(first.principal, initial.credential, password);
  const owner = await auth.login({ employeeId: 'admin', password });
  const cookie = sessionCookie(owner.token).split(';', 1)[0];
  const { registerRootScope, createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
  const access = createTeamAccessContext({ db, principal: owner.principal });
  db.prepare("INSERT INTO providers (id,name,baseUrl,apiKey,model) VALUES ('p','p','','','p')").run();
  db.prepare("INSERT INTO projects (id,name,providerId,model,prompt) VALUES ('p','p','p','p','')").run();
  registerRootScope(db, { resourceType: 'project', resourceId: 'p', ownerUserId: owner.principal.userId });
  const { createAsset, createAnalysisVersion } = await import('../lib/batch-production/assets.ts');
  const { registerReadyTeamFile } = await import('../lib/team-service/files/index.ts');
  const { createBatchProduction, createBatchProductionVersion, addAssetToPool } = await import('../lib/batch-production/versions.ts');
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  const source = path.join(storageRoot, 'videos', 'source.mp4');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source]);
  const assets = runWithAccessContext(access, () => Array.from({ length: 6 }, (_, i) => {
    const filePath = path.join(storageRoot, 'videos', `${i}.mp4`);
    fs.writeFileSync(filePath, Buffer.concat([fs.readFileSync(source), Buffer.from(`history-${i}`)]));
    const fingerprint = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    const location = { kind: 'managed', relativePath: `storage/videos/${i}.mp4` };
    // Real historical rows: public registration without the new-import warmup wrapper.
    const id = createAsset(db, { projectId: 'p', sourceKind: 'managed', locationJson: location,
      contentFingerprint: `sha256:${fingerprint}`, mediaKind: 'video' });
    db.prepare(`INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt)
      VALUES (?,?,'managed',?,'healthy','2026-12-04')`).run(`s${i}`, id, JSON.stringify(location));
    const analysisId = createAnalysisVersion(db, { assetId: id, analyzerVersion: 'test', providerId: 'p', model: 'p' });
    registerReadyTeamFile(db, { storageRoot, absolutePath: filePath, mimeType: 'video/mp4', ownerUserId: owner.principal.userId,
      references: [{ resourceType: 'batch_asset', resourceId: id, role: 'input' }] });
    return { id, analysisId, filePath, fingerprint };
  }));
  const { batchId, versionId } = runWithAccessContext(access, () => {
    const batchId = createBatchProduction(db, 'p', '历史池');
    const previous = createBatchProductionVersion(db, batchId, { copyCount: 1 });
    addAssetToPool(db, previous, { assetId: assets[4].id, analysisId: assets[4].analysisId });
    const versionId = createBatchProductionVersion(db, batchId, { copyCount: 1 });
    for (const asset of assets.slice(0, 4)) addAssetToPool(db, versionId, { assetId: asset.id, analysisId: asset.analysisId });
    addAssetToPool(db, versionId, { assetId: assets[5].id, analysisId: assets[5].analysisId, selectionState: 'unselected' });
    return { batchId, versionId };
  });
  const route = await import('../app/api/batch-production/batches/[id]/workspace/route.ts');
  const read = (signal?: AbortSignal, session = cookie, projectId = 'p') => route.GET(new NextRequest(
    `https://studio.example.test/api/batch-production/batches/${batchId}/workspace?projectId=${projectId}`,
    { headers: { Cookie: session }, signal }), { params: Promise.resolve({ id: batchId }) });
  assert.equal(cacheFiles().length, 0, 'historical setup has no implicit prewarming');
  assert.equal((await read(undefined, '')).status, 401);
  assert.equal((await read(undefined, cookie, 'wrong')).status, 404);
  await delay(50);
  assert.equal(native.length, 0, 'denied entry must not start catchup');
  const controller = new AbortController();
  const response = await read(controller.signal);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).batch.currentVersionId, versionId);
  assert.equal(native.length, 0, 'workspace responds without waiting for native preview generation');
  controller.abort(); // Closing review after acceptance must not cancel the background catchup.
  for (let i = 0; i < 8; i++) {
    assert.equal((await read()).status, 200);
    await delay(15);
  }
  await until(() => cacheFiles().length === 8,
    'opening the real workspace must finish four historical thumbnails AND four strips after its request ends');
  assert.ok(peak <= 2, `shared warmup capacity exceeded: ${peak}`);
  assert.equal(native.length, 8);
  assert.ok(native.every(item => assets.slice(0, 4).some(asset => asset.filePath === item.source)));
  assert.equal(db.prepare('SELECT COUNT(*) FROM batch_proxy_requests').pluck().get(), 0, 'draft pool must not trigger proxies');
  console.log('PASS real draft workspace catches up only its current selected pool, detached from request, native peak <=2');

  const receiptFiles = () => {
    const directory = path.join(storageRoot, '.preview-thumbnails', 'history-warmup');
    return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  };
  await until(() => receiptFiles().length === 4 && native.every(entry => entry.done), 'catchup must settle its receipts and children');
  const { schedulePreviewThumbnailCachePrune } = await import('../lib/media-core/image-thumbnail.ts');
  process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES = '1';
  schedulePreviewThumbnailCachePrune(storageRoot, 1024 ** 3);
  await until(() => cacheFiles().length === 0, 'real shared LRU should evict all eight derivatives');
  delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;
  for (let i = 0; i < 4; i++) assert.equal((await read()).status, 200);
  await delay(150);
  assert.equal(native.length, 8, 'workspace polling must not rebuild LRU-evicted copies forever');
  assert.equal(cacheFiles().length, 0);
  const media = await import('../lib/batch-production/project-asset-media.ts');
  await runWithAccessContext(access, async () => {
    await media.materializeProjectAssetThumbnail(db, 'p', assets[0].id);
    await media.materializeProjectAssetScrubStrip(db, 'p', assets[0].id);
  });
  assert.equal(native.length, 10, 'explicit public reads still regenerate evicted previews');
  console.log('PASS repeated opens deduplicate active jobs; persistent attempt receipts prevent LRU/poll rework, explicit reads repair');

  const { updateBatchProductionStatus } = await import('../lib/batch-production/versions.ts');
  runWithAccessContext(access, () => updateBatchProductionStatus(db, 'p', batchId, 'running'));
  assert.equal((await read()).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) FROM batch_proxy_requests').pluck().get(), 4, 'only frozen selected pool gets automatic proxy requests');
  console.log('PASS catchup works before freeze; automatic proxies retain frozen/selected guard');

  // Revocation after HTTP acceptance is checked again by the real background source resolver.
  runWithAccessContext(access, () => {
    const next = createBatchProductionVersion(db, batchId, { copyCount: 1 });
    addAssetToPool(db, next, { assetId: assets[4].id, analysisId: assets[4].analysisId });
  });
  assert.equal((await read()).status, 200);
  db.prepare("UPDATE team_file_references SET releasedAt = '2026-12-04' WHERE resourceId = ?").run(assets[4].id);
  await delay(250);
  assert.equal(native.length, 10, 'revoked original must never produce a preview in background');
  db.prepare('UPDATE team_file_references SET releasedAt = NULL WHERE resourceId = ?').run(assets[4].id);

  // Use a new content identity for the accepted job so a prior failed-attempt receipt cannot hide shutdown work.
  runWithAccessContext(access, () => {
    const next = createBatchProductionVersion(db, batchId, { copyCount: 1 });
    addAssetToPool(db, next, { assetId: assets[5].id, analysisId: assets[5].analysisId });
  });
  assert.equal((await read()).status, 200);
  await until(() => native.length > 10 && native.some(entry => !entry.done), 'shutdown test needs a real active derivative child');
  await stopAssetThumbnailWarmup();
  assert.ok(native.every(entry => entry.done), 'shutdown waits for actual native child close');
  const remaining = fs.readdirSync(path.join(storageRoot, '.preview-thumbnails'), { recursive: true }).map(String);
  assert.ok(remaining.every(file => !file.includes('.tmp')), 'shutdown drains staging files');
  console.log('PASS queued source grants are reauthorized; stop drains actual FFmpeg and staging before immediate directory removal');
} finally {
  await stopAssetThumbnailWarmup();
  childProcess.spawn = originalSpawn;
  module.syncBuiltinESMExports();
  setTeamAuthServiceForTests(null);
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
}
