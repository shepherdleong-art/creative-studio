import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'final-edit-group-download-'));
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'test-group-download',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { initFinalEditSchema } = await import('../lib/final-edit/schema.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const { createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { registerSingleArtifact } = await import('../lib/final-edit/project-artifacts.ts');
const downloadRoute = await import('../app/api/final-edit-groups/[id]/download/route.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'test-group-download', trustedOrigin: 'https://studio.example.test',
});

const db = getDb();
initFinalEditSchema(db);
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({ db, employeeId: '0000', displayName: '管理员', kdf, passwordParams });
const authService = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(authService);
const adminLogin = await authService.login({ employeeId: '0000', password: initialized.credential });
await authService.changeOwnPassword(adminLogin.principal, initialized.credential, 'admin-zip-test-password');
const adminSession = await authService.login({ employeeId: '0000', password: 'admin-zip-test-password' });
const createdUser = await authService.createUser(adminSession.principal, { employeeId: '0001', displayName: '剪辑员', role: 'employee' });
const login = await authService.login({ employeeId: '0001', password: createdUser.credential });
await authService.changeOwnPassword(login.principal, createdUser.credential, 'editor-zip-test-password');
const authenticated = await authService.login({ employeeId: '0001', password: 'editor-zip-test-password' });
const principal = authenticated.principal;
const cookie = sessionCookie(authenticated.token).split(';', 1)[0];
const access = createTeamAccessContext({ db, principal });

const now = new Date().toISOString();
const storageRoot = path.join(root, 'storage');

function writeStorageFile(relativePath: string, content: Buffer | string): string {
  const full = path.join(storageRoot, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeRequest(groupId: string): Request {
  return new Request(`https://studio.example.test/api/final-edit-groups/${groupId}/download`, {
    headers: { cookie },
  });
}

db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider-test', '测试', '', 'test-key', 'gpt-image-2')").run();
db.prepare(`
  INSERT INTO projects (id, name, productCode, providerId, model, prompt)
  VALUES ('proj-1', '测试项目', 'XQ22A', 'provider-test', 'gpt-image-2', '')
`).run();

runWithAccessContext(access, () => {
  access.registerRootScope({ resourceType: 'project', resourceId: 'proj-1', ownerUserId: principal.userId });
});

db.prepare(`
  INSERT INTO shot_sets (id, projectId, name, createdAt)
  VALUES ('shotset-1', 'proj-1', '分镜组1', ?)
`).run(now);

runWithAccessContext(access, () => {
  access.registerInheritedScope({
    resourceType: 'shot_set',
    resourceId: 'shotset-1',
    parent: { resourceType: 'project', resourceId: 'proj-1' },
  });
});

db.prepare(`
  INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
    narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt
  )
  VALUES ('group-1', 'proj-1', 'script-1', 'shotset-1', '{}', 'hash-1', '{}', '{}', '{}', 'ready', 'ready', 1, ?, ?)
`).run(now, now);

runWithAccessContext(access, () => {
  access.registerInheritedScope({
    resourceType: 'final_group',
    resourceId: 'group-1',
    parent: { resourceType: 'shot_set', resourceId: 'shotset-1' },
  });
});

db.prepare(`
  INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, revision, createdAt, updatedAt)
  VALUES ('var-1', 'group-1', 1, '3x4', '{}', '{}', '{}', 1, ?, ?)
`).run(now, now);

// Case 1: Render job succeeded with packagingDeferred=true, packaging not finished yet -> 404 UTF-8 JSON (never fails with 500 on internal temp path)
writeStorageFile('final-edits/group-1/job-render-1/final.mp4', Buffer.from('internal-raw-video'));
writeStorageFile('final-edits/group-1/job-render-1/cover.jpg', Buffer.from('internal-raw-cover'));

db.prepare(`
  INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, outputJson, createdAt, finishedAt)
  VALUES ('job-render-1', 'proj-1', 'group-1', 'var-1', 'render', 'succeeded', 'succeeded', 1, 'req-r1', '{}', ?, ?, ?)
`).run(JSON.stringify({
  videoRelativePath: 'final-edits/group-1/job-render-1/final.mp4',
  coverRelativePath: 'final-edits/group-1/job-render-1/cover.jpg',
  packagingDeferred: true,
  packagingJobId: 'job-pkg-1',
}), now, now);

const pendingRes = await downloadRoute.GET(makeRequest('group-1'), { params: Promise.resolve({ id: 'group-1' }) });
assert.equal(pendingRes.status, 404);
assert.match(pendingRes.headers.get('content-type') || '', /charset=utf-8/i);
const pendingBody = await pendingRes.json() as { error: string; message: string };
assert.equal(pendingBody.error, 'no_rendered_variants');
assert.match(pendingBody.message, /等待包装发布/);

// Case 2: Packaging job succeeded and published packaged video + cover -> 200 application/zip containing packaged files
const publishedVideoRel = 'projects/20261203-XQ22A/成片/20261203-XQ22A-01.mp4';
const publishedCoverRel = 'projects/20261203-XQ22A/成片/20261203-XQ22A-01-封面.jpg';
writeStorageFile(publishedVideoRel, Buffer.from('packaged-final-video-bytes'));
writeStorageFile(publishedCoverRel, Buffer.from('packaged-final-cover-bytes'));

runWithAccessContext(access, () => {
  registerSingleArtifact(db, {
    id: 'final-edit:job-pkg-1:video',
    projectId: 'proj-1',
    kind: 'final_video',
    displayName: '20261203-XQ22A-01.mp4',
    relativePath: publishedVideoRel,
    mimeType: 'video/mp4',
    sourceJobId: 'job-pkg-1',
    createdAt: now,
  });
  registerSingleArtifact(db, {
    id: 'final-edit:job-render-1:cover',
    projectId: 'proj-1',
    kind: 'final_cover',
    displayName: '20261203-XQ22A-01-封面.jpg',
    relativePath: publishedCoverRel,
    mimeType: 'image/jpeg',
    sourceJobId: 'job-render-1',
    createdAt: now,
  });
});

db.prepare(`UPDATE final_edit_jobs SET outputJson=? WHERE id='job-render-1'`).run(JSON.stringify({
  videoRelativePath: 'final-edits/group-1/job-render-1/final.mp4',
  coverRelativePath: 'final-edits/group-1/job-render-1/cover.jpg',
  publishedCoverRelativePath: publishedCoverRel,
  packagingDeferred: true,
  packagingJobId: 'job-pkg-1',
}));

db.prepare(`
  INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, outputJson, createdAt, finishedAt)
  VALUES ('job-pkg-1', 'proj-1', 'group-1', 'var-1', 'packaging', 'succeeded', 'succeeded', 1, 'req-p1', '{}', ?, ?, ?)
`).run(JSON.stringify({
  videoRelativePath: 'final-edits/group-1/job-pkg-1/final-packaged.mp4',
  publishedVideoRelativePath: publishedVideoRel,
  publishedCoverRelativePath: publishedCoverRel,
  sourceRenderJobId: 'job-render-1',
}), now, now);

const zipRes = await downloadRoute.GET(makeRequest('group-1'), { params: Promise.resolve({ id: 'group-1' }) });
assert.equal(zipRes.status, 200);
assert.equal(zipRes.headers.get('content-type'), 'application/zip');
assert.match(zipRes.headers.get('content-disposition') || '', /^attachment; filename\*=UTF-8''/);
const zip = await JSZip.loadAsync(Buffer.from(await zipRes.arrayBuffer()));
const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
assert.equal(names.length, 2);
const mp4Name = names.find((name) => name.endsWith('.mp4'))!;
const jpgName = names.find((name) => name.endsWith('.jpg'))!;
assert.equal(await zip.file(mp4Name)!.async('string'), 'packaged-final-video-bytes');
assert.equal(await zip.file(jpgName)!.async('string'), 'packaged-final-cover-bytes');

closeDb();
fs.rmSync(root, { recursive: true, force: true });
console.log('final-edit-group-download.test.ts passed');
