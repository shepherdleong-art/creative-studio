import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
interface ResolvedModule { url: string; format?: string | null; shortCircuit?: boolean }
type NextResolve = (specifier: string, context?: unknown) => ResolvedModule;
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: { resolve: (specifier: string, context: unknown, nextResolve: NextResolve) => ResolvedModule }) => void;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base : extensions.map((extension) => `${base}${extension}`).find((file) => fs.existsSync(file));
      if (candidate) return nextResolve(pathToFileURL(candidate).href, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') {
        if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
        if (!specifier.startsWith('/')) return nextResolve(`${specifier}.js`, context);
      }
      throw error;
    }
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-video-conditional-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-conditional-cache',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const {
  createTeamAccessContext,
  registerRootScope,
  registerInheritedScope,
} = await import('../lib/team-service/resource-scopes.ts');
const { registerReadyTeamFile } = await import('../lib/team-service/files/index.ts');
const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { runFfmpeg } = await import('../lib/ffmpeg.ts');
const { checkBatchProductionReadiness } = await import('../lib/batch-production/readiness.ts');
const { createAsset } = await import('../lib/batch-production/assets.ts');
const { computeFileSha256 } = await import('../lib/batch-production/media-catalog.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-conditional-cache', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
const readiness = await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) });
assert.equal(readiness.available, true);

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'conditional-cache-admin-password');
const adminSession = await service.login({ employeeId: '0000', password: 'conditional-cache-admin-password' });
const admin = adminSession.principal;

async function account(employeeId: string) {
  const created = await service.createUser(admin, { employeeId, displayName: employeeId, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-conditional-cache-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-conditional-cache-password` });
  return {
    principal: authenticated.principal,
    cookie: sessionCookie(authenticated.token).split(';', 1)[0],
  };
}

const userA = await account('0001');
const userB = await account('0002');
const projectId = 'project-a';
const projectRef = { resourceType: 'project', resourceId: projectId };
db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider', 'test', '', '', 'test')").run();
db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, 'test', 'provider', 'test', '')").run(projectId);
registerRootScope(db, { ...projectRef, ownerUserId: userA.principal.userId });
assert.equal((await checkBatchProductionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
const contextA = createTeamAccessContext({ db, principal: userA.principal });
const storageRoot = path.join(root, 'storage');
const videoPath = path.join(storageRoot, 'videos', 'source.mp4');
fs.mkdirSync(path.dirname(videoPath), { recursive: true });
await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=duration=0.5:size=160x120:rate=24',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', videoPath], { timeoutMs: 20_000 });
const videoBytes = fs.readFileSync(videoPath);
const fingerprint = `sha256:${await computeFileSha256(videoPath)}`;
const assetId = runWithAccessContext(contextA, () => createAsset(db, {
  projectId, sourceKind: 'managed', locationJson: { kind: 'managed', relativePath: 'storage/videos/source.mp4' },
  contentFingerprint: fingerprint, mediaKind: 'video',
}));
db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
  VALUES ('source', ?, 'managed', ?, 'healthy', '2026-12-04')`)
  .run(assetId, JSON.stringify({ kind: 'managed', relativePath: 'storage/videos/source.mp4' }));
const originalFile = registerReadyTeamFile(db, {
  storageRoot, absolutePath: videoPath, mimeType: 'video/mp4', ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }],
});
const videosRoute = await import('../app/api/videos/[...path]/route.ts');
const { createBatchProduction } = await import('../lib/batch-production/versions.ts');
const batchId = runWithAccessContext(contextA, () => createBatchProduction(db, projectId, 'cache test'));
const batchVersionId = 'version-a';
db.prepare(`INSERT INTO batch_production_versions (id, batchId, versionNumber, copyCount, createdAt)
  VALUES (?, ?, 1, 1, '2026-12-04')`).run(batchVersionId, batchId);
registerInheritedScope(db, { resourceType: 'batch_version', resourceId: batchVersionId,
  parent: { resourceType: 'batch', resourceId: batchId } });
db.prepare(`INSERT INTO batch_asset_analysis (id, assetId, analyzerVersion, providerId, model, status, createdAt)
  VALUES ('analysis', ?, '1', 'test', 'test', 'ready', '2026-12-04')`).run(assetId);
db.prepare(`INSERT INTO batch_asset_pool_items (id, batchVersionId, assetId, analysisId, createdAt)
  VALUES ('pool', ?, ?, 'analysis', '2026-12-04')`).run(batchVersionId, assetId);
const assetRoute = await import('../app/api/batch-production/assets/[assetId]/preview/route.ts');
const previewRoute = await import('../app/api/batch-production/preview/[assetId]/route.ts');
const { withTeamRoute } = await import('../lib/team-service/route-wrapper.ts');
const { browserPreviewPath } = await import('../lib/video-browser-preview.ts');
const { projectAssetMediaResponse } = await import('../lib/media-core/project-asset-media-response.ts');
const { computeProxyKey, getOrCreatePendingProxyCacheItem, proxyRelativePath, cleanupProxyCache } = await import('../lib/batch-production/proxy-cache.ts');
const { PROXY_PROFILE_VERSION } = await import('../lib/batch-production/proxy-executor.ts');
const proxyKey = computeProxyKey({ assetId, contentFingerprint: fingerprint, profileVersion: PROXY_PROFILE_VERSION });
const relativeProxy = proxyRelativePath(projectId, assetId, proxyKey);
const proxyPath = path.join(root, relativeProxy);
const proxyBytes = Buffer.concat([videoBytes, Buffer.alloc(4 * 1024 * 1024, 7)]);
function readyProxy() {
  const item = getOrCreatePendingProxyCacheItem(db, projectId, { assetId, proxyKey, profileVersion: PROXY_PROFILE_VERSION });
  fs.mkdirSync(path.dirname(proxyPath), { recursive: true });
  fs.writeFileSync(proxyPath, proxyBytes);
  db.prepare("UPDATE batch_proxy_cache_items SET status = 'ready', fileSizeBytes = ? WHERE id = ?").run(proxyBytes.length, item.id);
  return item;
}
async function waitForDeletion() {
  const deadline = Date.now() + 3000;
  while (fs.existsSync(proxyPath) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fs.existsSync(proxyPath), false, 'last reader must release the lease and finish pending deletion');
}
type ReadRoute = (cookie?: string, headers?: Record<string, string>, query?: string, method?: string) => Promise<Response>;
const videoRead: ReadRoute = (cookie, headers = {}, query = '', method = 'GET') => videosRoute.GET(
  new NextRequest(`https://studio.example.test/api/videos/videos/source.mp4${query}`, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
  }), { params: Promise.resolve({ path: ['videos', 'source.mp4'] }) },
);
const assetRead: ReadRoute = (cookie, headers = {}, query = '', method = 'GET') => assetRoute.GET(
  new NextRequest(`https://studio.example.test/api/batch-production/assets/${assetId}/preview?projectId=${projectId}${query}`, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
  }), { params: Promise.resolve({ assetId }) },
);
const previewRead: ReadRoute = (cookie, headers = {}, query = '', method = 'GET') => previewRoute.GET(
  new NextRequest(`https://studio.example.test/api/batch-production/preview/${assetId}?projectId=${projectId}&batchId=${batchId}&batchVersionId=${batchVersionId}${query}`, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
  }), { params: Promise.resolve({ assetId }) },
);
function revalidate(response: Response): string {
  assert.equal(response.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(response.headers.get('ETag') ?? '', /^"[a-f0-9]{64}"$/);
  assert.match(response.headers.get('Vary') ?? '', /\bcookie\b/i);
  return response.headers.get('ETag')!;
}
function noStore(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(response.headers.get('ETag'), null);
}
async function sourceScope(read: ReadRoute, file: string, parts: string[], query = '') {
  // Compare public response seams with the explicit source semantics required by the ticket.
  const scoped = runWithAccessContext(contextA, () => projectAssetMediaResponse(
    new Request('https://studio.example.test/source'), file, 'video/mp4', {}, undefined, { etagParts: parts },
  ));
  const expected = revalidate(scoped);
  await scoped.arrayBuffer();
  const actual = await read(userA.cookie, {}, query);
  assert.equal(revalidate(actual), expected, `route must forward source semantics ${parts.join(',')}`);
  await actual.arrayBuffer();
}
async function conditionalRoute(label: string, read: ReadRoute): Promise<string> {
  const first = await read(userA.cookie);
  assert.equal(first.status, 200, `${label}: ${first.status === 200 ? '' : await first.clone().text()}`);
  const etag = revalidate(first);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), videoBytes);
  const cached = await read(userA.cookie, { 'If-None-Match': etag });
  assert.equal(cached.status, 304, label);
  assert.equal(revalidate(cached), etag);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
  for (const headers of [
    { Range: 'bytes=8-15' },
    { Range: 'bytes=8-15', 'If-Range': etag },
  ] as Array<Record<string, string>>) {
    const partial = await read(userA.cookie, headers);
    assert.equal(partial.status, 206, label);
    assert.equal(revalidate(partial), etag);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), videoBytes.subarray(8, 16));
  }
  for (const ifRange of ['"stale"', `W/${etag}`, new Date().toUTCString()]) {
    const stale = await read(userA.cookie, { Range: 'bytes=8-15', 'If-Range': ifRange });
    assert.equal(stale.status, 200, label);
    assert.deepEqual(Buffer.from(await stale.arrayBuffer()), videoBytes);
  }
  for (const headers of [{ 'If-None-Match': etag }, { Range: 'bytes=0-15', 'If-Range': etag }] as Array<Record<string, string>>) {
    noStore(await read(userB.cookie, headers), 404);
    noStore(await read(undefined, headers), 401);
  }
  noStore(await read(userA.cookie, { Range: 'bytes=-0' }), 416);
  console.log(`PASS: ${label} 200/304/206, stale If-Range, cross-user/anonymous, 416`);
  return etag;
}
try {
  await conditionalRoute('video stream', videoRead);
  await conditionalRoute('project asset preview', assetRead);
  await conditionalRoute('batch preview', previewRead);
  for (const [status, extraHeaders] of [
    [200, { 'Content-Type': 'application/json; charset=utf-8' }],
    [200, { 'Content-Type': 'application/problem+json' }],
    [200, { 'Content-Disposition': 'Attachment; filename="original.mp4"' }],
    [202, {}], [416, {}], [404, {}], [500, {}], [200, { ETag: 'W/"weak"' }],
  ] as const) {
    const guarded = withTeamRoute('/api/videos/[...path]', 'GET', async () => new Response(null, {
      status, headers: { 'Cache-Control': 'private, no-cache', ETag: '"unsafe"', ...extraHeaders },
    }));
    noStore(await guarded(new NextRequest('https://studio.example.test/api/videos/videos/source.mp4', {
      headers: { Cookie: userA.cookie },
    }), { params: Promise.resolve({ path: ['videos', 'source.mp4'] }) }), status);
  }
  console.log('PASS: wrapper denies JSON, attachments, pending/errors and weak validators');
  const beforeRevocation = await previewRead(userA.cookie);
  const oldEtag = revalidate(beforeRevocation);
  await beforeRevocation.arrayBuffer();
  db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?').run('2026-12-04', originalFile.id);
  try {
    for (const read of [previewRead, assetRead, videoRead]) {
      for (const headers of [{ 'If-None-Match': oldEtag }, { Range: 'bytes=0-15', 'If-Range': oldEtag }] as Array<Record<string, string>>) {
        noStore(await read(userA.cookie, headers), 404);
      }
    }
  } finally {
    db.prepare('UPDATE team_file_references SET releasedAt = NULL WHERE fileId = ?').run(originalFile.id);
  }
  console.log('PASS: revoked managed source returns 404 before conditional checks');
  const raw = await assetRead(userA.cookie);
  const rawEtag = revalidate(raw);
  await raw.arrayBuffer();
  // A ready browser derivative may be byte-identical; source semantics still change.
  fs.copyFileSync(videoPath, browserPreviewPath(videoPath));
  const transcoded = await assetRead(userA.cookie, { 'If-None-Match': rawEtag });
  assert.equal(transcoded.status, 200, await transcoded.clone().text());
  assert.notEqual(revalidate(transcoded), rawEtag);
  assert.deepEqual(Buffer.from(await transcoded.arrayBuffer()), videoBytes);
  console.log('PASS: project asset h264 derivative inherits managed source authorization');
  await sourceScope(assetRead, browserPreviewPath(videoPath), ['h264-preview', fingerprint]);
  await sourceScope(previewRead, browserPreviewPath(videoPath), ['h264-preview', fingerprint]);
  await sourceScope(videoRead, browserPreviewPath(videoPath), ['h264-preview'], '?preview=1');
  const cachedPreview = await videoRead(userA.cookie);
  const downloadEtag = revalidate(cachedPreview);
  await cachedPreview.arrayBuffer();
  const download = await videoRead(userA.cookie, { 'If-None-Match': downloadEtag }, '?download=1&preview=1');
  noStore(download, 200);
  assert.match(download.headers.get('Content-Disposition') ?? '', /attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), videoBytes);
  const prior = await previewRead(userA.cookie);
  const priorEtag = revalidate(prior);
  await prior.arrayBuffer();
  const proxyItem = readyProxy();
  assert.equal((await previewRead(userA.cookie, {}, '', 'HEAD')).status, 200);
  await sourceScope(previewRead, proxyPath, [`proxy:${PROXY_PROFILE_VERSION}:${proxyItem.id}`, fingerprint]);
  for (const headers of [{ 'If-None-Match': priorEtag }, { Range: 'bytes=0-15', 'If-Range': priorEtag }] as Array<Record<string, string>>) {
    const switched = await previewRead(userA.cookie, headers);
    assert.equal(switched.status, 200, 'old source validators must not reuse or splice proxy bytes');
    assert.equal(switched.headers.get('X-Preview-Kind'), 'proxy');
    assert.notEqual(revalidate(switched), priorEtag);
    assert.deepEqual(Buffer.from(await switched.arrayBuffer()), proxyBytes);
  }
  const proxyHead = await previewRead(userA.cookie, {}, '', 'HEAD');
  const proxyEtag = revalidate(proxyHead);
  db.prepare("UPDATE batch_asset_sources SET health = 'offline' WHERE assetId = ?").run(assetId);
  fs.renameSync(videoPath, `${videoPath}.offline`);
  try {
    const offline = await previewRead(userA.cookie, { Range: 'bytes=0-15', 'If-Range': proxyEtag });
    assert.equal(offline.status, 206, 'an offline but authorized original must retain proxy playback');
    assert.equal(offline.headers.get('X-Preview-Original-Online'), '0');
    assert.equal(revalidate(offline), proxyEtag);
    assert.deepEqual(Buffer.from(await offline.arrayBuffer()), proxyBytes.subarray(0, 16));
  } finally {
    fs.renameSync(`${videoPath}.offline`, videoPath);
    db.prepare("UPDATE batch_asset_sources SET health = 'healthy' WHERE assetId = ?").run(assetId);
  }
  noStore(await previewRead(userA.cookie, { 'If-None-Match': proxyEtag }, '&previewInfo=1'), 200);
  for (const headers of [{ 'If-None-Match': proxyEtag }, { Range: 'bytes=0-15', 'If-Range': proxyEtag }] as Array<Record<string, string>>) {
    noStore(await previewRead(userB.cookie, headers), 404);
    noStore(await previewRead(undefined, headers), 401);
  }
  db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?').run('2026-12-04', originalFile.id);
  try {
    for (const health of ['healthy', 'offline']) {
      db.prepare('UPDATE batch_asset_sources SET health = ? WHERE assetId = ?').run(health, assetId);
      for (const headers of [{ 'If-None-Match': proxyEtag }, { Range: 'bytes=0-15', 'If-Range': proxyEtag }] as Array<Record<string, string>>) {
        noStore(await previewRead(userA.cookie, headers), 404);
      }
    }
  } finally {
    db.prepare('UPDATE team_file_references SET releasedAt = NULL WHERE fileId = ?').run(originalFile.id);
    db.prepare("UPDATE batch_asset_sources SET health = 'healthy' WHERE assetId = ?").run(assetId);
  }
  console.log('PASS: original/h264 -> proxy source scope, stale validators and revoked source');
  assert.equal(cleanupProxyCache(db, projectId).deletedCount, 1);
  for (const [method, headers, status] of [
    ['GET', { 'If-None-Match': true }, 304], ['GET', { Range: 'bytes=-0' }, 416],
    ['HEAD', {}, 200], ['HEAD', { Range: 'bytes=0-15' }, 206],
    ['HEAD', { 'If-None-Match': true }, 304], ['HEAD', { Range: 'bytes=-0' }, 416],
  ] as const) {
    readyProxy();
    const tag = revalidate(await previewRead(userA.cookie, {}, '', 'HEAD'));
    const requestHeaders: Record<string, string> = 'If-None-Match' in headers ? { 'If-None-Match': tag } : headers;
    const response = await previewRead(userA.cookie, requestHeaders, '', method);
    assert.equal(response.status, status);
    if (status === 416) noStore(response, 416);
    if (method === 'HEAD' || status === 304) assert.equal(response.body, null);
    assert.equal(cleanupProxyCache(db, projectId).deletedCount, 1, `${method}/${status} must release synchronously`);
    assert.equal(fs.existsSync(proxyPath), false);
  }
  for (const [headers, cancel] of [[{}, false], [{ Range: 'bytes=0-1048575' }, false],
    [{}, true], [{ Range: 'bytes=0-1048575' }, true]] as const) {
    readyProxy();
    const response = await previewRead(userA.cookie, headers);
    assert.equal(response.status, 'Range' in headers ? 206 : 200);
    assert.equal(cleanupProxyCache(db, projectId).skippedCount, 1, 'active stream must hold its read lease');
    assert.equal(fs.existsSync(proxyPath), true);
    if (cancel) await response.body!.cancel('client stopped');
    else await response.arrayBuffer();
    await waitForDeletion();
  }
  console.log('PASS: proxy leases release on 304/416/HEAD, full/range completion and cancellation');
  readyProxy();
  const originalCreateReadStream = fs.createReadStream;
  let brokenStream: fs.ReadStream | undefined;
  fs.createReadStream = ((file, options) => {
    const stream = originalCreateReadStream(file, options);
    if (String(file) === proxyPath) brokenStream = stream;
    return stream;
  }) as typeof fs.createReadStream;
  let broken: Response;
  try {
    broken = await previewRead(userA.cookie);
  } finally {
    fs.createReadStream = originalCreateReadStream;
  }
  assert.ok(brokenStream);
  assert.equal(cleanupProxyCache(db, projectId).skippedCount, 1);
  brokenStream.destroy(new Error('synthetic proxy read failure'));
  await assert.rejects(broken!.arrayBuffer());
  await waitForDeletion();

  readyProxy();
  const originalOpenSync = fs.openSync;
  const originalFstatSync = fs.fstatSync;
  let failedFd: number | undefined;
  fs.openSync = ((file, flags, mode) => {
    const fd = originalOpenSync(file, flags, mode);
    if (String(file) === proxyPath && typeof flags === 'number') failedFd = fd;
    return fd;
  }) as typeof fs.openSync;
  fs.fstatSync = ((fd, options) => {
    if (fd === failedFd) throw new Error('synthetic proxy stat failure');
    return originalFstatSync(fd, options);
  }) as typeof fs.fstatSync;
  try {
    noStore(await previewRead(userA.cookie), 500);
  } finally {
    fs.openSync = originalOpenSync;
    fs.fstatSync = originalFstatSync;
  }
  assert.ok(failedFd !== undefined);
  assert.throws(() => originalFstatSync(failedFd!), { code: 'EBADF' });
  assert.equal(cleanupProxyCache(db, projectId).deletedCount, 1, 'proxy errors must release the read lease synchronously');
  console.log('PASS: proxy stream errors and post-open exceptions release leases and descriptors');
  // Exercise a real pending derivative job without starting a background transcode.
  fs.unlinkSync(browserPreviewPath(videoPath));
  const pendingKey = createHash('sha256').update(path.resolve(videoPath)).digest('hex');
  db.prepare(`INSERT INTO media_derivative_jobs
    (jobKey, sourcePath, derivativePath, status, leaseOwner, leaseUntil, createdAt, updatedAt)
    VALUES (?, ?, ?, 'running', 'fixture', ?, ?, ?)`)
    .run(pendingKey, videoPath, browserPreviewPath(videoPath), Date.now() + 60_000, Date.now(), Date.now());
  for (const [read, query] of [[previewRead, ''], [assetRead, ''], [videoRead, '?preview=1']] as const) {
    noStore(await read(userA.cookie, { 'If-None-Match': '*' }, query), 202);
  }
  db.prepare('DELETE FROM media_derivative_jobs WHERE jobKey = ?').run(pendingKey);
  noStore(await previewRead(userA.cookie, { 'If-None-Match': '*' }, '&previewInfo=1'), 200);
  const downloadsRoute = await import('../app/api/batch-production/batches/[id]/downloads/route.ts');
  const manifest = await downloadsRoute.GET(new NextRequest(
    `https://studio.example.test/api/batch-production/batches/${batchId}/downloads?projectId=${projectId}`, {
      headers: { Cookie: userA.cookie, 'If-None-Match': '*' },
    }), { params: Promise.resolve({ id: batchId }) });
  noStore(manifest, 200);
  console.log('PASS: previewInfo, actual 202 pending and official download manifest remain no-store');

  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
  try {
    for (const [read, query] of [[previewRead, ''], [assetRead, ''], [videoRead, '?preview=1']] as const) {
      const original = await read(undefined, {}, query);
      assert.equal(original.status, 200);
      const etag = original.headers.get('ETag');
      assert.ok(etag);
      await original.arrayBuffer();
      const cached = await read(undefined, { 'If-None-Match': etag }, query);
      assert.equal(cached.status, 304);
      assert.equal(cached.body, null);
      fs.copyFileSync(videoPath, browserPreviewPath(videoPath));
      const switched = await read(undefined, { Range: 'bytes=0-15', 'If-Range': etag }, query);
      assert.equal(switched.status, 200);
      assert.notEqual(switched.headers.get('ETag'), etag);
      await switched.arrayBuffer();
      fs.unlinkSync(browserPreviewPath(videoPath));
    }
    const original = await previewRead(undefined, {}, '', 'HEAD');
    const old = original.headers.get('ETag')!;
    readyProxy();
    const switched = await previewRead(undefined, { Range: 'bytes=0-15', 'If-Range': old });
    assert.equal(switched.status, 200);
    assert.notEqual(switched.headers.get('ETag'), old);
    await switched.arrayBuffer();
    assert.equal(cleanupProxyCache(db, projectId).deletedCount, 1);
  } finally {
    process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
  }
  console.log('PASS: local 200/304 and original -> h264/proxy source changes');
  const { softDeleteResource } = await import('../lib/team-service/lifecycle/index.ts');
  softDeleteResource(db, userA.principal, { resourceType: 'batch', resourceId: batchId });
  for (const headers of [{ 'If-None-Match': priorEtag }, { Range: 'bytes=0-15', 'If-Range': priorEtag }] as Array<Record<string, string>>) {
    noStore(await previewRead(userA.cookie, headers), 404);
  }
  softDeleteResource(db, userA.principal, projectRef);
  for (const read of [previewRead, assetRead, videoRead]) {
    for (const headers of [{ 'If-None-Match': priorEtag }, { Range: 'bytes=0-15', 'If-Range': priorEtag }] as Array<Record<string, string>>) {
      noStore(await read(userA.cookie, headers), 404);
    }
  }
  console.log('PASS: batch/project soft-delete prevents both 304 and 206');
} finally {
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
