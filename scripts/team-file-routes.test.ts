import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { pathToFileURL } from 'node:url';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-file-routes-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-file-routes',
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
const { registerRootScope, registerInheritedScope } = await import('../lib/team-service/resource-scopes.ts');
const { registerReadyTeamFile } = await import('../lib/team-service/files/index.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-file-routes', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({ db, employeeId: '0000', displayName: '管理员', kdf, passwordParams });
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-file-routes-password');
const adminSession = await service.login({ employeeId: '0000', password: 'admin-file-routes-password' });
const admin = adminSession.principal;
async function account(employeeId: string) {
  const created = await service.createUser(admin, { employeeId, displayName: employeeId, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-file-routes-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-file-routes-password` });
  return { principal: authenticated.principal, cookie: sessionCookie(authenticated.token).split(';', 1)[0] };
}
const userA = await account('0001');
const userB = await account('0002');
registerRootScope(db, { resourceType: 'test_resource', resourceId: 'resource-a', ownerUserId: userA.principal.userId });
registerRootScope(db, { resourceType: 'test_resource', resourceId: 'resource-b', ownerUserId: userB.principal.userId });
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'inputs'), { recursive: true });
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });
const imageBytes = await sharp(randomBytes(1200 * 800 * 3), {
  raw: { width: 1200, height: 800, channels: 3 },
}).png().toBuffer();
fs.writeFileSync(path.join(storageRoot, 'inputs', 'a.png'), imageBytes);
fs.writeFileSync(path.join(storageRoot, 'videos', 'b.mp4'), Buffer.from('0123456789'));
const fileA = registerReadyTeamFile(db, {
  storageRoot, absolutePath: path.join(storageRoot, 'inputs', 'a.png'), mimeType: 'image/png', ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'test_resource', resourceId: 'resource-a' }],
});
registerReadyTeamFile(db, {
  storageRoot, absolutePath: path.join(storageRoot, 'videos', 'b.mp4'), mimeType: 'video/mp4', ownerUserId: userB.principal.userId,
  references: [{ resourceType: 'test_resource', resourceId: 'resource-b' }],
});

const imagesRoute = await import('../app/api/images/[...path]/route.ts');
const videosRoute = await import('../app/api/videos/[...path]/route.ts');
const filesRoute = await import('../app/api/team/files/[id]/route.ts');
const { stopPreviewThumbnailWarmup } = await import('../lib/media-core/image-thumbnail.ts');
const get = (url: string, cookie: string, headers: Record<string, string> = {}) => new Request(url, { headers: { Cookie: cookie, ...headers } });

try {
  const own = await imagesRoute.GET(get('https://studio.example.test/api/images/inputs/a.png', userA.cookie, { Range: 'bytes=2-8' }), {
    params: Promise.resolve({ path: ['inputs', 'a.png'] }),
  });
  assert.equal(own.status, 206);
  assert.equal(own.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(own.headers.get('ETag') ?? '', /^"[a-f0-9]{64}"$/);
  assert.match(own.headers.get('Vary') ?? '', /Cookie/i);
  assert.equal(Buffer.from(await own.arrayBuffer()).toString(), imageBytes.subarray(2, 9).toString());

  const cross = await imagesRoute.GET(get('https://studio.example.test/api/images/inputs/a.png', userB.cookie), {
    params: Promise.resolve({ path: ['inputs', 'a.png'] }),
  });
  assert.equal(cross.status, 404);
  const imagePreview = (cookie: string) => imagesRoute.GET(get('https://studio.example.test/api/images/inputs/a.png?thumbnail=1', cookie), {
    params: Promise.resolve({ path: ['inputs', 'a.png'] }),
  });
  for (const read of ['first', 'cached']) {
    const preview = await imagePreview(userA.cookie);
    assert.equal(preview.status, 200, read);
    assert.equal(preview.headers.get('Content-Type'), 'image/webp');
    assert.equal(preview.headers.get('Cache-Control'), 'private, no-cache');
    assert.match(preview.headers.get('ETag') ?? '', /^"[a-f0-9]{64}"$/);
    assert.match(preview.headers.get('Vary') ?? '', /Cookie/i);
    const metadata = await sharp(Buffer.from(await preview.arrayBuffer())).metadata();
    assert.equal(metadata.width, 240);
    assert.equal(metadata.height, 160);
  }
  assert.equal((await imagePreview(userB.cookie)).status, 404);
  const preview480 = (cookie: string, size = '480') => imagesRoute.GET(
    get('https://studio.example.test/api/images/inputs/a.png?thumbnail=' + size, cookie),
    { params: Promise.resolve({ path: ['inputs', 'a.png'] }) },
  );
  const largePreview = await preview480(userA.cookie);
  assert.equal(largePreview.status, 200);
  assert.equal(largePreview.headers.get('Cache-Control'), 'private, no-cache');
  const previewBytes = Buffer.from(await largePreview.arrayBuffer());
  const largeMetadata = await sharp(previewBytes).metadata();
  assert.equal(largeMetadata.width, 480);
  assert.equal(largeMetadata.height, 320);
  assert.ok(previewBytes.length < imageBytes.length / 10);
  assert.equal((await preview480(userB.cookie)).status, 404, 'same digest on disk does not grant another employee read access');
  const ignoredSize = await preview480(userA.cookie, '4096');
  assert.equal(ignoredSize.headers.get('Content-Type'), 'image/png');
  assert.equal((await ignoredSize.arrayBuffer()).byteLength, imageBytes.length);
  console.log('Team image route bytes (raw / 480 WebP):', imageBytes.length, previewBytes.length);
  const missingRegistration = await videosRoute.GET(get('https://studio.example.test/api/videos/b.mp4', userB.cookie), {
    params: Promise.resolve({ path: ['videos', 'b.mp4'] }),
  });
  assert.equal(missingRegistration.status, 200, await missingRegistration.clone().text());
  assert.equal((await videosRoute.GET(get('https://studio.example.test/api/videos/b.mp4', userA.cookie), {
    params: Promise.resolve({ path: ['videos', 'b.mp4'] }),
  })).status, 404);

  const byId = await filesRoute.GET(get(`https://studio.example.test/api/team/files/${fileA.id}`, userA.cookie), {
    params: Promise.resolve({ id: fileA.id }),
  });
  assert.equal(byId.status, 200);
  assert.equal(Buffer.from(await byId.arrayBuffer()).toString(), imageBytes.toString());
  assert.equal((await filesRoute.GET(get(`https://studio.example.test/api/team/files/${fileA.id}`, userB.cookie), {
    params: Promise.resolve({ id: fileA.id }),
  })).status, 404);

  fs.writeFileSync(path.join(storageRoot, 'inputs', 'unregistered.png'), 'secret');
  assert.equal((await imagesRoute.GET(get('https://studio.example.test/api/images/inputs/unregistered.png', userA.cookie), {
    params: Promise.resolve({ path: ['inputs', 'unregistered.png'] }),
  })).status, 404);
  // Exercise the same authenticated frame route used by the mixcut material cards.
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  const thumbnailRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/module4-assets/[videoJobId]/thumbnail/route.ts');
  db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('image-provider', 'test', '', '', 'test')").run();
  db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES ('project-a', 'test', 'image-provider', 'test', '')").run();
  registerRootScope(db, { resourceType: 'project', resourceId: 'project-a', ownerUserId: userA.principal.userId });
  db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('image-a', 'project-a', 'input', 'a.png', 'inputs/a.png')").run();
  registerInheritedScope(db, { resourceType: 'image', resourceId: 'image-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
  db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('set-a', 'project-a', 'test')").run();
  registerInheritedScope(db, { resourceType: 'shot_set', resourceId: 'set-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
  db.prepare("UPDATE image_assets SET path = ? WHERE id = 'image-a'").run(path.join(storageRoot, 'inputs', 'a.png'));
  db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('generated', 'project-a', 'output', 'b.png', ?)").run(path.join(storageRoot, 'outputs', 'b.png'));
  db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId) VALUES
    ('shot2', 'set-a', 2, 'image-a', NULL), ('shot1', 'set-a', 1, 'image-a', 'generated')`).run();
  const shotSetRoute = await import('../app/api/shot-sets/[id]/route.ts');
  const setResponse = await shotSetRoute.GET(get('https://studio.example.test/api/shot-sets/set-a?view=video', userA.cookie), { params: Promise.resolve({ id: 'set-a' }) });
  assert.deepEqual((await setResponse.json()).shots, [
    { id: 'shot1', indexNum: 1, sourceImageId: 'image-a', latestGeneratedImageId: 'generated', imageUrl: '/api/images/outputs/b.png' },
    { id: 'shot2', indexNum: 2, sourceImageId: 'image-a', latestGeneratedImageId: null, imageUrl: '/api/images/inputs/a.png' },
  ]);
  db.prepare("INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel) VALUES ('vp', 'test', 'jimeng', '', '', '', 'test')").run();
  const videoPath = path.join(storageRoot, 'videos', 'thumbnail-source.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=24:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', videoPath], { timeoutMs: 15_000 });
  db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, sourceImageId, providerId, model, prompt, status, localVideoPath)
    VALUES ('video-a', 'project-a', 'set-a', 'image-a', 'vp', 'test', '', 'succeeded', 'videos/thumbnail-source.mp4')`).run();
  registerInheritedScope(db, { resourceType: 'video_job', resourceId: 'video-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
  const videoFile = registerReadyTeamFile(db, { storageRoot, absolutePath: videoPath, mimeType: 'video/mp4', ownerUserId: userA.principal.userId,
    references: [{ resourceType: 'video_job', resourceId: 'video-a' }] });
  const { acquireLifecycleBarrier, createBackupPin, releaseLifecycleBarrier } = await import('../lib/team-service/lifecycle/index.ts');
  const backupPin = createBackupPin(db, admin, { releaseId: 'test-release', configVersion: 'test-config', fileIds: [videoFile.id] });
  const thumbnailUrl = 'https://studio.example.test/api/projects/project-a/final-edit/shot-sets/set-a/module4-assets/video-a/thumbnail';
  const thumbnailParams = () => ({ params: Promise.resolve({ id: 'project-a', shotSetId: 'set-a', videoJobId: 'video-a' }) });
  for (const iteration of ['first frame', 'cached frame']) {
    const thumbnail = await thumbnailRoute.GET(get(thumbnailUrl, userA.cookie), thumbnailParams());
    assert.equal(thumbnail.status, 200, `${iteration}: ${thumbnail.status === 200 ? '' : await thumbnail.text()}`);
    assert.equal(thumbnail.headers.get('Content-Type'), 'image/jpeg');
    assert.ok((await thumbnail.arrayBuffer()).byteLength > 100);
  }
  const thumbnailFile = db.prepare('SELECT id, relativePath FROM team_files WHERE derivedFromFileId = ?').get(videoFile.id) as { id: string; relativePath: string };
  const thumbnailBytes = fs.readFileSync(path.join(storageRoot, thumbnailFile.relativePath));
  // Older derivative records may need a fresh identity witness even when the bytes still match.
  db.prepare('UPDATE team_files SET verifiedIdentityJson = NULL WHERE id = ?').run(thumbnailFile.id);
  const barrier = acquireLifecycleBarrier(db, admin, 'backup');
  try {
    const cached = await thumbnailRoute.GET(get(thumbnailUrl, userA.cookie), thumbnailParams());
    assert.equal(cached.status, 200, `cached frame during backup: ${cached.status === 200 ? '' : await cached.text()}`);
    assert.equal(cached.headers.get('Content-Type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await cached.arrayBuffer()), thumbnailBytes);
    assert.equal(db.prepare('SELECT verifiedIdentityJson FROM team_files WHERE id = ?').pluck().get(thumbnailFile.id), null);
    assert.equal((await thumbnailRoute.GET(get(thumbnailUrl, userB.cookie), thumbnailParams())).status, 404);

    const newDerivative = path.join(storageRoot, 'videos', 'unpublished-thumbnail.jpg');
    fs.writeFileSync(newDerivative, thumbnailBytes);
    assert.throws(() => registerReadyTeamFile(db, {
      storageRoot, absolutePath: newDerivative, mimeType: 'image/jpeg', ownerUserId: userA.principal.userId, derivedFromFileId: videoFile.id,
    }), /维护屏障/);
    assert.equal(db.prepare('SELECT COUNT(*) FROM team_files WHERE derivedFromFileId = ?').pluck().get(videoFile.id), 1);
  } finally {
    releaseLifecycleBarrier(db, admin, barrier.id);
  }
  assert.equal((await thumbnailRoute.GET(get(thumbnailUrl, userB.cookie), thumbnailParams())).status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) FROM team_file_references WHERE fileId = ? AND resourceId = ? AND pinKind = 'backup' AND releasedAt IS NULL").pluck().get(videoFile.id, backupPin.id), 1, '备份对原件的保护必须保留');
  assert.equal(db.prepare("SELECT COUNT(*) FROM team_file_references r JOIN team_files f ON f.id = r.fileId WHERE f.derivedFromFileId = ? AND r.pinKind = 'backup'").pluck().get(videoFile.id), 0, '新缩略图不应冒充已进入旧备份清单');

  const { softDeleteResource } = await import('../lib/team-service/lifecycle/index.ts');
  softDeleteResource(db, userA.principal, { resourceType: 'test_resource', resourceId: 'resource-a' });
  assert.equal((await preview480(userA.cookie)).status, 404, 'warm disk entries do not bypass soft-delete');
  console.log('PASS: legacy media paths, generated/cached thumbnails and team file routes enforce entity authorization');
} finally {
  await stopPreviewThumbnailWarmup();
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
}
