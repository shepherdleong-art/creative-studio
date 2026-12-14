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
const videoRoute = await import('../app/api/final-edit-jobs/[id]/video/route.ts');
const coverRoute = await import('../app/api/final-edit-jobs/[id]/cover/route.ts');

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

const insertGroup = db.prepare(`
  INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
    narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt
  )
  VALUES (?, 'proj-1', 'script-1', 'shotset-1', '{}', ?, '{}', '{}', '{}', 'ready', 'ready', 1, ?, ?)
`);

function createGroup(groupId: string) {
  insertGroup.run(groupId, `hash-${groupId}`, now, now);
  runWithAccessContext(access, () => access.registerInheritedScope({
    resourceType: 'final_group',
    resourceId: groupId,
    parent: { resourceType: 'shot_set', resourceId: 'shotset-1' },
  }));
}
createGroup('group-1');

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

function downloadGroup(id = 'group-1') {
  return downloadRoute.GET(makeRequest(id), { params: Promise.resolve({ id }) });
}

async function singleDownloadName(id: string, kind: 'video' | 'cover') {
  const route = kind === 'video' ? videoRoute : coverRoute;
  const request = new Request(`https://studio.example.test/api/final-edit-jobs/${id}/${kind}?download=1`, { headers: { cookie } });
  const response = await route.GET(request, { params: Promise.resolve({ id }) });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const disposition = response.headers.get('content-disposition') || '';
  assert.match(disposition, /^attachment; filename\*=UTF-8''/);
  return decodeURIComponent(disposition.split("''")[1]);
}

async function assertWaitingForPackaging(scenario: string) {
  const response = await downloadGroup();
  assert.equal(response.status, 404, scenario);
  assert.match(response.headers.get('content-type') || '', /application\/json.*charset=utf-8/i);
  const body = await response.json() as { error: string; message: string };
  assert.equal(body.error, 'no_rendered_variants');
  assert.match(body.message, /等待包装发布/);
}

await assertWaitingForPackaging('首次渲染正在等待包装');

// Case 2: Packaging job succeeded and published packaged video + cover -> 200 application/zip containing packaged files
const publishedStem = '20261203-X店-XQ22A-AI种草-测试-j272k1f1';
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
  coverFilename: `${publishedStem}-封面.jpg`,
  packagingDeferred: true,
  packagingJobId: 'job-pkg-1',
}));

db.prepare(`
  INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, outputJson, createdAt, finishedAt)
  VALUES ('job-pkg-1', 'proj-1', 'group-1', 'var-1', 'packaging', 'failed', 'failed', 0, 'req-p1', '{}', NULL, ?, ?)
`).run(now, now);
await assertWaitingForPackaging('包装失败且尚未选择发布原片');
db.prepare("UPDATE final_edit_jobs SET status='queued', phase='queued', attempt=attempt+1, finishedAt=NULL WHERE id='job-pkg-1'").run();
await assertWaitingForPackaging('同一包装任务正在重试');
db.prepare("UPDATE final_edit_jobs SET status='succeeded', phase='succeeded', progress=1, outputJson=?, finishedAt=? WHERE id='job-pkg-1'").run(JSON.stringify({
  videoRelativePath: 'final-edits/group-1/job-pkg-1/final-packaged.mp4',
  publishedVideoRelativePath: publishedVideoRel,
  videoFilename: `${publishedStem}.mp4`,
  publishedCoverRelativePath: publishedCoverRel,
  sourceRenderJobId: 'job-render-1',
}), now);

for (const id of ['job-pkg-1', 'job-render-1']) {
  runWithAccessContext(access, () => access.registerInheritedScope({
    resourceType: 'final_job', resourceId: id, parent: { resourceType: 'project', resourceId: 'proj-1' },
  }));
}
const zipRes = await downloadGroup();
assert.equal(zipRes.status, 200);
assert.equal(zipRes.headers.get('content-type'), 'application/zip');
assert.match(zipRes.headers.get('content-disposition') || '', /^attachment; filename\*=UTF-8''/);
const zip = await JSZip.loadAsync(Buffer.from(await zipRes.arrayBuffer()));
const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
assert.equal(names.length, 2);
const mp4Name = names.find((name) => name.endsWith('.mp4'))!;
const jpgName = names.find((name) => name.endsWith('.jpg'))!;
assert.equal(mp4Name, `${publishedStem}/${await singleDownloadName('job-pkg-1', 'video')}`);
assert.equal(jpgName, `${publishedStem}/${await singleDownloadName('job-render-1', 'cover')}`);
assert.equal(await zip.file(mp4Name)!.async('string'), 'packaged-final-video-bytes');
assert.equal(await zip.file(jpgName)!.async('string'), 'packaged-final-cover-bytes');

// 旧记录缺少联动任务 ID，包装输出保存的源渲染 ID 仍可定位正式视频。
db.prepare("UPDATE final_edit_jobs SET outputJson=json_remove(outputJson, '$.packagingJobId') WHERE id='job-render-1'").run();
const oldLinked = await downloadGroup();
assert.equal(oldLinked.status, 200);
const oldZip = await JSZip.loadAsync(Buffer.from(await oldLinked.arrayBuffer()));
assert.equal(await oldZip.file(mp4Name)!.async('string'), 'packaged-final-video-bytes');

// 同一变体重新渲染：第一版仍然可读，第二版已渲染但尚未发布。
const later = new Date(Date.parse(now) + 1000).toISOString();
const deferred = {
  videoRelativePath: 'final-edits/group-1/job-render-2/final.mp4',
  coverRelativePath: 'final-edits/group-1/job-render-2/cover.jpg',
  packagingDeferred: true,
  packagingJobId: 'job-pkg-2',
};
db.prepare(`
  INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, outputJson, createdAt, finishedAt)
  VALUES ('job-render-2', 'proj-1', 'group-1', 'var-1', 'render', 'succeeded', 'succeeded', 1, 'req-r2', '{}', ?, ?, ?)
`).run(JSON.stringify(deferred), later, later);
await assertWaitingForPackaging('重新渲染后不得交付前一版包装视频');

// 同组另一变体已发布时仍要等待当前变体，顺序不能影响结果。
db.prepare(`
  INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, revision, createdAt, updatedAt)
  VALUES ('var-2', 'group-1', 2, '3x4', '{}', '{}', '{}', 1, ?, ?)
`).run(now, now);
db.prepare("UPDATE final_edit_jobs SET variantId='var-2' WHERE id='job-render-2'").run();
await assertWaitingForPackaging('不得漏掉等待包装的第二条成片');

// 包装失败并选择发布原片：render 保留 deferred 标记，正式路径才是发布凭据。
const originalVideo = 'projects/20261203-XQ22A/成片/02.mp4';
const originalCover = 'projects/20261203-XQ22A/成片/02.jpg';
for (const [kind, relativePath, mimeType, bytes] of [
  ['final_video', originalVideo, 'video/mp4', 'published-original'],
  ['final_cover', originalCover, 'image/jpeg', 'published-original-cover'],
]) {
  writeStorageFile(relativePath, bytes);
  runWithAccessContext(access, () => registerSingleArtifact(db, {
    id: `original-2-${kind}`, projectId: 'proj-1', kind, relativePath, mimeType,
    displayName: path.basename(relativePath), sourceJobId: 'job-render-2', createdAt: later,
  }));
}
const updateRender = db.prepare("UPDATE final_edit_jobs SET outputJson=? WHERE id='job-render-2'");
async function assertBothVariants() {
  const response = await downloadGroup();
  assert.equal(response.status, 200);
  const archive = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(Object.keys(archive.files).filter(name => !archive.files[name].dir).sort(), [
    mp4Name, jpgName,
    'final-edit-job-render-2/final-edit-job-render-2.mp4',
    'final-edit-job-render-2/final-edit-cover-job-render-2.jpg',
  ].sort(), '同组多条分别使用自己的下载名，旧记录缺名时沿用单条下载的任务 ID 兜底');
  const contents = await Promise.all(Object.values(archive.files).filter(file => !file.dir).map(file => file.async('string')));
  assert.deepEqual(contents.sort(), ['packaged-final-cover-bytes', 'packaged-final-video-bytes', 'published-original', 'published-original-cover']);
}
updateRender.run(JSON.stringify({ ...deferred, publishedVideoRelativePath: originalVideo, publishedCoverRelativePath: originalCover }));
await assertBothVariants();

// 旧渲染记录只有 videoRelativePath / coverRelativePath，仍和已包装变体一起导出。
updateRender.run(JSON.stringify({ videoRelativePath: originalVideo, coverRelativePath: originalCover }));
await assertBothVariants();

// 同一项目的第二组也从第 1 条开始，保留实际发布时消解重名得到的 -02。
createGroup('group-2');
db.prepare("UPDATE final_edit_variants SET groupId='group-2', indexNum=1 WHERE id='var-2'").run();
db.prepare("UPDATE final_edit_jobs SET groupId='group-2' WHERE id='job-render-2'").run();
runWithAccessContext(access, () => access.registerInheritedScope({
  resourceType: 'final_job', resourceId: 'job-render-2', parent: { resourceType: 'project', resourceId: 'proj-1' },
}));
const secondStem = `${publishedStem}-02`;
updateRender.run(JSON.stringify({
  ...deferred, publishedVideoRelativePath: originalVideo, publishedCoverRelativePath: originalCover,
  videoFilename: `${secondStem}.mp4`, coverFilename: `${secondStem}-封面.jpg`,
}));
const secondResponse = await downloadGroup('group-2');
assert.equal(secondResponse.status, 200);
const secondZip = await JSZip.loadAsync(Buffer.from(await secondResponse.arrayBuffer()));
const secondVideo = await singleDownloadName('job-render-2', 'video');
const secondCover = await singleDownloadName('job-render-2', 'cover');
assert.equal(secondVideo, `${secondStem}.mp4`);
assert.equal(secondCover, `${secondStem}-封面.jpg`);
assert.equal(await secondZip.file(`${secondStem}/${secondVideo}`)!.async('string'), 'published-original');
assert.equal(await secondZip.file(`${secondStem}/${secondCover}`)!.async('string'), 'published-original-cover');

closeDb();
fs.rmSync(root, { recursive: true, force: true });
console.log('final-edit-group-download.test.ts passed');
