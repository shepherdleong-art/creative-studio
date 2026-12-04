import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server.js';

// Next route imports use the extensionless package subpath; Node needs its .js form.
const { registerHooks } = module as unknown as { registerHooks(hooks: {
  resolve(specifier: string, context: unknown, next: (specifier: string, context: unknown) => { url: string }): { url: string };
}): void };
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === 'next/server' ? 'next/server.js' : specifier, context);
} });

export async function verifyScrubStripRoute(root: string, source: string): Promise<void> {
  Object.assign(process.env, { CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server', CREATIVE_STUDIO_PORT: '3300',
    CREATIVE_STUDIO_DEPLOYMENT_ID: 'scrub-test', CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test' });
  const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
  ensureServerDeploymentMarker({ mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
    deploymentId: 'scrub-test', trustedOrigin: 'https://studio.example.test' });
  const { getDb, closeDb } = await import('../lib/db.ts');
  const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
  const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
  const { checkBatchProductionReadiness } = await import('../lib/batch-production/readiness.ts');
  const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
  const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
  const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
  const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
  const { registerRootScope, createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
  const { registerReadyTeamFile } = await import('../lib/team-service/files/index.ts');
  const { createAsset } = await import('../lib/batch-production/assets.ts');
  const { softDeleteResource } = await import('../lib/team-service/lifecycle/index.ts');
  const db = getDb();
  try {
    assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
    assert.equal((await checkBatchProductionReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
    const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
    const passwordParams = { N: 1024, r: 8, p: 1 };
    const initial = await initializeFirstAdministrator({ db, employeeId: 'admin', displayName: '管理员', kdf, passwordParams });
    const auth = createTeamAuthService({ db, kdf, passwordParams });
    setTeamAuthServiceForTests(auth);
    const firstAdmin = await auth.login({ employeeId: 'admin', password: initial.credential });
    await auth.changeOwnPassword(firstAdmin.principal, initial.credential, 'scrub-admin-test-password');
    const admin = (await auth.login({ employeeId: 'admin', password: 'scrub-admin-test-password' })).principal;
    const users = [];
    for (const employeeId of ['scrub-a', 'scrub-b']) {
      const created = await auth.createUser(admin, { employeeId, displayName: employeeId, role: 'employee' });
      const first = await auth.login({ employeeId, password: created.credential });
      await auth.changeOwnPassword(first.principal, created.credential, `${employeeId}-test-password`);
      const session = await auth.login({ employeeId, password: `${employeeId}-test-password` });
      users.push({ principal: session.principal, cookie: sessionCookie(session.token).split(';', 1)[0] });
    }
    const [a, b] = users;
    db.prepare("INSERT INTO providers (id,name,baseUrl,apiKey,model) VALUES ('p','p','','','p')").run();
    db.prepare("INSERT INTO projects (id,name,providerId,model,prompt) VALUES ('p','p','p','p','')").run();
    registerRootScope(db, { resourceType: 'project', resourceId: 'p', ownerUserId: a.principal.userId });
    const storageRoot = path.join(root, 'storage');
    const original = path.join(storageRoot, 'videos', 'scrub.mp4');
    fs.mkdirSync(path.dirname(original), { recursive: true });
    fs.copyFileSync(source, original);
    const context = createTeamAccessContext({ db, principal: a.principal });
    const assetId = runWithAccessContext(context, () => createAsset(db, { projectId: 'p', sourceKind: 'managed',
      locationJson: { kind: 'managed', relativePath: 'storage/videos/scrub.mp4' }, mediaKind: 'video',
      contentFingerprint: 'sha256:' + createHash('sha256').update(fs.readFileSync(original)).digest('hex') }));
    db.prepare(`INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt)
      VALUES ('s',?,'managed',?,'healthy','2026-12-04')`).run(assetId, JSON.stringify({ kind: 'managed', relativePath: 'storage/videos/scrub.mp4' }));
    const file = registerReadyTeamFile(db, { storageRoot, absolutePath: original, mimeType: 'video/mp4',
      ownerUserId: a.principal.userId, references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }] });
    const { TEAM_ROUTE_POLICIES } = await import('../lib/team-service/route-policy.ts');
    const policy = TEAM_ROUTE_POLICIES.find(p => p.route.endsWith('/scrub-strip') && p.method === 'GET');
    assert.ok(policy, 'strip route must be explicitly registered');
    assert.deepEqual([policy.category, policy.resource, policy.cachePolicy], ['resource', 'batch_asset', 'private-revalidate']);
    const route = await import('../app/api/batch-production/assets/[assetId]/scrub-strip/route.ts');
    const read = (cookie?: string, headers: Record<string, string> = {}, id = assetId, query = '?projectId=p') => route.GET(
      new NextRequest(`https://studio.example.test/api/batch-production/assets/${id}/scrub-strip${query}`,
        { headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } }),
      { params: Promise.resolve({ assetId: id }) });
    const first = await read(a.cookie);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get('Content-Type'), 'image/webp');
    assert.equal(first.headers.get('X-Scrub-Strip-Frames'), '10');
    assert.equal(first.headers.get('Cache-Control'), 'private, no-cache');
    assert.match(first.headers.get('Vary') ?? '', /Cookie/i);
    const etag = first.headers.get('ETag')!;
    assert.match(etag, /^"[a-f0-9]{64}"$/);
    assert.ok((await first.arrayBuffer()).byteLength <= 100_000);
    const cached = await read(a.cookie, { 'If-None-Match': etag });
    assert.equal(cached.status, 304);
    assert.equal((await cached.arrayBuffer()).byteLength, 0);
    for (const headers of [{ 'If-None-Match': etag }, { 'If-None-Match': '*' }, { Range: 'bytes=0-9', 'If-Range': etag }] as Record<string, string>[]) {
      const crossed = await read(b.cookie, headers);
      assert.equal(crossed.status, 404);
      assert.match(crossed.headers.get('Cache-Control') ?? '', /no-store/);
      assert.equal(crossed.headers.get('ETag'), null);
    }
    assert.equal((await read(undefined, { 'If-None-Match': etag })).status, 401);
    assert.equal((await read(a.cookie, {}, assetId, '')).status, 400);
    assert.equal((await read(a.cookie, {}, assetId, '?projectId=wrong')).status, 404);
    const imageId = runWithAccessContext(context, () => createAsset(db, { projectId: 'p', sourceKind: 'managed',
      locationJson: {}, contentFingerprint: 'sha256:' + 'f'.repeat(64), mediaKind: 'image' }));
    assert.equal((await read(a.cookie, {}, imageId)).status, 404);
    assert.equal(db.prepare("SELECT count(*) FROM team_files WHERE relativePath LIKE '%preview-thumbnails%'").pluck().get(), 0,
      'cached derivative is never registered as an authority');
    const { createTeamBackup } = await import('../lib/team-service/maintenance/backup.ts');
    const configPath = path.join(root, 'fixture-config.json');
    fs.writeFileSync(configPath, '{"version":"test"}');
    const backup = await createTeamBackup({ db, principal: admin, dataRoot: root, storageRoot,
      backupRoot: path.join(root, 'backups'), deploymentId: 'scrub-test', type: 'manual',
      release: { releaseId: 'test', packageSha256: 'a'.repeat(64) }, config: { version: 'test', filePath: configPath } });
    assert.ok(backup.manifest.files.some(entry => entry.fileId === file.id), 'backup retains the real source');
    assert.ok(!backup.manifest.files.some(entry => entry.relativePath.includes('.preview-thumbnails')), 'actual generated strips are excluded from backup');
    console.log('PASS real backup keeps the original and excludes generated strip/cache sidecars');
    db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?').run('2026-12-04', file.id);
    const revoked = await read(a.cookie, { 'If-None-Match': etag });
    assert.equal(revoked.status, 404);
    assert.match(revoked.headers.get('Cache-Control') ?? '', /no-store/);
    db.prepare('UPDATE team_file_references SET releasedAt = NULL WHERE fileId = ?').run(file.id);
    fs.appendFileSync(original, 'tampered');
    const changed = await read(a.cookie, { 'If-None-Match': etag });
    assert.equal(changed.status, 409);
    assert.match(changed.headers.get('Cache-Control') ?? '', /no-store/);
    assert.equal(changed.headers.get('ETag'), null);
    softDeleteResource(db, a.principal, { resourceType: 'project', resourceId: 'p' });
    const deleted = await read(a.cookie, { 'If-None-Match': etag });
    assert.equal(deleted.status, 404);
    assert.match(deleted.headers.get('Cache-Control') ?? '', /no-store/);
    console.log('PASS controlled route 200/304, per-read source grant, image 404, unauthenticated/cross-user/revoked/deleted 401/404 and tampered 409');
  } finally {
    setTeamAuthServiceForTests(null);
    closeDb();
    process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
  }
}
