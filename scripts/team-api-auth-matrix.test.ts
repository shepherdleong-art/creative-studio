import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server.js';
import sharp from 'sharp';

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

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-matrix-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: fixtureRoot,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-matrix',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
  CREATIVE_STUDIO_CANVAS_ENABLE: '1',
  CREATIVE_STUDIO_CANVAS_TEST_ROOT: '1',
  CREATIVE_STUDIO_CANVAS_EXECUTOR: 'disabled',
});

const { ensureServerDeploymentMarker } = await import('../lib/team-service/config.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { initializeFirstAdministrator } = await import('../lib/team-service/auth/local-admin.ts');
const { createTeamAuthService, BoundedKdfScheduler } = await import('../lib/team-service/auth/service.ts');
const { setTeamAuthServiceForTests } = await import('../lib/team-service/auth/runtime.ts');
const { sessionCookie } = await import('../lib/team-service/auth/request.ts');
const { registerRootScope, registerInheritedScope } = await import('../lib/team-service/resource-scopes.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: fixtureRoot, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-matrix', trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(fixtureRoot) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(fixtureRoot) })).available, true);
const { upgradeFinalEditSchema } = await import('../lib/final-edit/schema.ts');
assert.equal((await upgradeFinalEditSchema(db, fixtureRoot)).available, true);
const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db, employeeId: '0000', displayName: '管理员', kdf, passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);

const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(
  adminLogin.principal, initialized.credential, 'admin-matrix-password',
);
const adminSession = await service.login({ employeeId: '0000', password: 'admin-matrix-password' });
const adminPrincipal = adminSession.principal;
const admin = { principal: adminPrincipal, cookie: sessionCookie(adminSession.token).split(';', 1)[0] };
async function account(employeeId: string, displayName: string) {
  const created = await service.createUser(adminPrincipal, { employeeId, displayName, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-matrix-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-matrix-password` });
  return { principal: authenticated.principal, cookie: sessionCookie(authenticated.token).split(';', 1)[0] };
}

const userA = await account('0001', '甲');
const userB = await account('0002', '乙');

db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider-test', '测试', '', 'test-key', 'gpt-image-2')").run();
const provider = db.prepare('SELECT id FROM providers LIMIT 1').get() as { id: string };
for (const id of ['project-a', 'project-b']) {
  db.prepare('INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, ?, ?, ?, ?)')
    .run(id, id, provider.id, 'gpt-image-2', '');
}
registerRootScope(db, { resourceType: 'project', resourceId: 'project-a', ownerUserId: userA.principal.userId });
registerRootScope(db, { resourceType: 'project', resourceId: 'project-b', ownerUserId: userB.principal.userId });

const { ensureCreativeCanvasSchemaReady } = await import('../lib/creative-canvas/schema.ts');
assert.notEqual((await ensureCreativeCanvasSchemaReady({ db, backupRoot: path.join(fixtureRoot, 'canvas-backups') })).state, 'compatibility_only');
for (const id of ['canvas-a', 'canvas-b']) {
  db.prepare(`INSERT INTO creative_canvases (id, name, graphRevision, graphJson, viewportJson, createdAt, updatedAt)
    VALUES (?, ?, 0, '{"schemaVersion":1,"nodes":[],"edges":[]}', '{}', '2026-11-02', '2026-11-02')`).run(id, id);
}
registerRootScope(db, { resourceType: 'canvas', resourceId: 'canvas-a', ownerUserId: userA.principal.userId });
registerRootScope(db, { resourceType: 'canvas', resourceId: 'canvas-b', ownerUserId: userB.principal.userId });
const copyGraph = {
  schemaVersion: 1,
  nodes: [{ id: 'node-1', kind: 'image-generation', position: { x: 0, y: 0 }, data: {
    title: '场景图', modelKey: null, generationMode: 'text-to-image', prompt: '测试', parameters: {}, references: [], referenceLabelCounter: 0,
  } }],
  edges: [],
};
db.prepare('UPDATE creative_canvases SET graphJson = ? WHERE id = ?').run(JSON.stringify(copyGraph), 'canvas-a');
db.prepare(`INSERT INTO creative_canvas_assets (id, canvasId, mediaKind, relativePath, contentHash, mimeType, byteSize, ready, createdAt)
  VALUES ('canvas-asset-a', 'canvas-a', 'image', 'canvas/canvas-a/asset.png', 'hash-a', 'image/png', 1, 1, '2026-11-02')`).run();
registerInheritedScope(db, {
  resourceType: 'canvas_asset', resourceId: 'canvas-asset-a',
  parent: { resourceType: 'canvas', resourceId: 'canvas-a' },
});

const { ensureBatchSchemaReady } = await import('../lib/batch-production/schema.ts');
assert.notEqual((await ensureBatchSchemaReady({ db, backupRoot: path.join(fixtureRoot, 'batch-backups') })).state, 'compatibility_only');
for (const [batchId, projectId] of [['batch-a', 'project-a'], ['batch-b', 'project-b']] as const) {
  db.prepare(`INSERT INTO batch_productions (id, projectId, name, status, currentVersionId, progressJson, createdAt, updatedAt)
    VALUES (?, ?, ?, 'draft', NULL, '{}', '2026-11-02', '2026-11-02')`).run(batchId, projectId, batchId);
  registerInheritedScope(db, { resourceType: 'batch', resourceId: batchId, parent: { resourceType: 'project', resourceId: projectId } });
}

const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');
assert.notEqual((await ensureScriptStudioSchemaReady({ db, backupRoot: path.join(fixtureRoot, 'script-backups') })).state, 'compatibility_only');
db.prepare(`INSERT INTO project_scripts (id, projectId, currentRevisionId, createdAt, updatedAt)
  VALUES ('script-a', 'project-a', 'script-revision-a', '2026-11-02', '2026-11-02')`).run();
db.prepare(`INSERT INTO project_script_revisions (id, scriptId, revisionNumber, origin, contentJson, targetDurationSec, createdAt)
  VALUES ('script-revision-a', 'script-a', 1, 'manual_edit', '{"segments":[]}', 15, '2026-11-02')`).run();
registerInheritedScope(db, {
  resourceType: 'project_script', resourceId: 'script-a', parent: { resourceType: 'project', resourceId: 'project-a' },
});
registerInheritedScope(db, {
  resourceType: 'project_script_revision', resourceId: 'script-revision-a', parent: { resourceType: 'project_script', resourceId: 'script-a' },
});
db.prepare(`INSERT INTO script_studio_viral_tpl_libraries (id, currentRevisionId, createdAt, updatedAt)
  VALUES ('viral-library', 'viral-revision', '2026-11-02', '2026-11-02')`).run();
db.prepare(`INSERT INTO script_studio_viral_tpl_revisions (id, libraryId, revisionNumber, sourceFilename, sourceSha256, importReportJson, createdAt)
  VALUES ('viral-revision', 'viral-library', 1, 'fixture.xlsx', 'hash', '{}', '2026-11-02')`).run();
registerRootScope(db, {
  resourceType: 'viral_template_library', resourceId: 'viral-library', ownerUserId: admin.principal.userId, visibility: 'public',
});
registerInheritedScope(db, {
  resourceType: 'viral_template_revision', resourceId: 'viral-revision',
  parent: { resourceType: 'viral_template_library', resourceId: 'viral-library' }, visibility: 'public',
});

const projectsRoute = await import('../app/api/projects/route.ts');
const projectItemRoute = await import('../app/api/projects/[id]/route.ts');
const canvasRoute = await import('../app/api/canvas/route.ts');
const canvasItemRoute = await import('../app/api/canvas/[id]/route.ts');
const providersRoute = await import('../app/api/providers/route.ts');
const rawImagesRoute = await import('../app/api/images/[...path]/route.ts');
const canvasTasksRoute = await import('../app/api/canvas/tasks/route.ts');
const batchProductionsRoute = await import('../app/api/batch-production/batches/route.ts');
const usageRecordsRoute = await import('../app/api/usage/records/route.ts');
const logsRoute = await import('../app/api/projects/[id]/logs/route.ts');
const fontFavoritesRoute = await import('../app/api/font-favorites/route.ts');
const teamModelsRoute = await import('../app/api/team/models/route.ts');
const teamReconcileRoute = await import('../app/api/team/reconcile/route.ts');
const channelHealthRoute = await import('../app/api/team/channel-health/route.ts');
const filmReworkRoute = await import('../app/api/final-edit-groups/[id]/rework/[clipId]/route.ts');
const canvasCopiesRoute = await import('../app/api/canvas/[id]/copies/route.ts');
const scriptGenerationRoute = await import('../app/api/projects/[id]/script-generation/route.ts');
const scriptRevisionRoute = await import('../app/api/projects/[id]/script-studio/scripts/[scriptId]/route.ts');
const scriptCurrentRoute = await import('../app/api/projects/[id]/script-studio/scripts/[scriptId]/current/route.ts');
const viralEntriesRoute = await import('../app/api/script-studio/viral-templates/entries/route.ts');
const finalVideoRoute = await import('../app/api/final-edit-jobs/[id]/video/route.ts');
const teamBgmRoute = await import('../app/api/team/public-resources/bgm/route.ts');
const { stopCanvasScheduler } = await import('../lib/creative-canvas/bootstrap.ts');

const get = (url: string, cookie?: string) => new Request(url, { headers: cookie ? { Cookie: cookie } : {} });
const write = (url: string, cookie: string, body: unknown) => new Request(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json', Cookie: `${cookie}; __Host-team_csrf=matrix-csrf`,
    Origin: 'https://studio.example.test', 'x-csrf-token': 'matrix-csrf',
  },
  body: JSON.stringify(body),
});
const put = (url: string, cookie: string, body: unknown) => new Request(url, {
  method: 'PUT',
  headers: {
    'Content-Type': 'application/json', Cookie: `${cookie}; __Host-team_csrf=matrix-csrf`,
    Origin: 'https://studio.example.test', 'x-csrf-token': 'matrix-csrf',
  },
  body: JSON.stringify(body),
});
const patch = (url: string, cookie: string, body: unknown) => new Request(url, {
  method: 'PATCH',
  headers: {
    'Content-Type': 'application/json', Cookie: `${cookie}; __Host-team_csrf=matrix-csrf`,
    Origin: 'https://studio.example.test', 'x-csrf-token': 'matrix-csrf',
  },
  body: JSON.stringify(body),
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });

for (const [imageId, projectId] of [['image-a', 'project-a'], ['image-b', 'project-b']] as const) {
  db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES (?, ?, 'input', ?, ?)").run(imageId, projectId, `${imageId}.png`, `${imageId}.png`);
  registerInheritedScope(db, { resourceType: 'image', resourceId: imageId, parent: { resourceType: 'project', resourceId: projectId } });
}
for (const [jobId, projectId, imageId] of [['job-a', 'project-a', 'image-a'], ['job-b', 'project-b', 'image-b']] as const) {
  db.prepare("INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt) VALUES (?, ?, ?, 'provider-test', 'gpt-image-2', '')").run(jobId, projectId, imageId);
  registerInheritedScope(db, { resourceType: 'job', resourceId: jobId, parent: { resourceType: 'project', resourceId: projectId } });
}
for (const [taskId, canvasId] of [['canvas-task-a', 'canvas-a'], ['canvas-task-b', 'canvas-b']] as const) {
  db.prepare(`INSERT INTO creative_canvas_tasks (id, canvasId, nodeId, nodeEpoch, mediaKind, phase, providerSnapshot, parameterSnapshot, createdAt, updatedAt)
    VALUES (?, ?, 'node-1', 1, 'image', 'queued', '{}', '{}', '2026-11-02', '2026-11-02')`).run(taskId, canvasId);
  registerInheritedScope(db, { resourceType: 'canvas_task', resourceId: taskId, parent: { resourceType: 'canvas', resourceId: canvasId } });
}
const insertUsage = db.prepare(`INSERT INTO usage_ledger (
  id, eventKey, coreModelKey, category, providerId, providerName, model, pricingVersion,
  callCount, quantity, unit, priceScale, unitPriceMicros, costMicros, detailJson,
  projectId, refType, refId, createdAt, actorUserId
) VALUES (?, ?, 'gpt-image-2', 'image', 'provider-test', '测试', 'gpt-image-2', 'v1', 1, 1, 'image', 1, 100, 100, '{}', ?, 'job', ?, '2026-11-02', ?)`);
insertUsage.run('usage-a', 'usage-a', 'project-a', 'job-a', userA.principal.userId);
insertUsage.run('usage-b', 'usage-b', 'project-b', 'job-b', userB.principal.userId);
insertUsage.run('usage-b-legacy', 'usage-b-legacy', 'project-b', 'job-b', '');

try {
  // 旧包装成片首次预览：经真实会话、任务授权、补登及 Range 文件响应完整走一遍。
  const packagedPath = 'projects/project-a/packaged.mp4';
  fs.mkdirSync(path.join(fixtureRoot, 'storage', 'projects', 'project-a'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'storage', packagedPath), 'packaged-video-bytes');
  db.prepare(`INSERT INTO final_edit_jobs
    (id, projectId, kind, status, phase, requestKey, inputSnapshotJson, outputJson, createdAt)
    VALUES ('packaged-job', 'project-a', 'packaging', 'succeeded', 'succeeded', 'packaged-job', '{}', ?, '2026-11-11')`)
    .run(JSON.stringify({ publishedVideoRelativePath: packagedPath, videoFilename: 'packaged.mp4' }));
  registerInheritedScope(db, {
    resourceType: 'final_job', resourceId: 'packaged-job', parent: { resourceType: 'project', resourceId: 'project-a' },
  });
  db.prepare(`INSERT INTO project_artifacts
    (id, projectId, kind, displayName, relativePath, mimeType, sourceJobId, createdAt)
    VALUES ('packaged-artifact', 'project-a', 'final_video', 'packaged.mp4', ?, 'video/mp4', 'packaged-job', '2026-11-11')`)
    .run(packagedPath);
  const packagedUrl = 'https://studio.example.test/api/final-edit-jobs/packaged-job/video';
  const readyFilesBefore = db.prepare('SELECT COUNT(*) AS n FROM team_files').get() as { n: number };
  assert.equal((await finalVideoRoute.GET(get(packagedUrl), params('packaged-job'))).status, 401);
  assert.equal((await finalVideoRoute.GET(get(packagedUrl, userB.cookie), params('packaged-job'))).status, 403);
  const filesAfterDenied = db.prepare('SELECT COUNT(*) AS n FROM team_files').get() as { n: number };
  assert.equal(filesAfterDenied.n, readyFilesBefore.n, '未授权的读取不能触发补登');
  const packagedResponse = await finalVideoRoute.GET(new Request(packagedUrl, {
    headers: { Cookie: userA.cookie, Range: 'bytes=0-7' },
  }), params('packaged-job'));
  assert.equal(packagedResponse.status, 206, await packagedResponse.clone().text());
  assert.equal(packagedResponse.headers.get('Content-Type'), 'video/mp4');
  assert.equal(packagedResponse.headers.get('Content-Range'), 'bytes 0-7/20');
  assert.equal(await packagedResponse.text(), 'packaged');
  const download = await finalVideoRoute.GET(get(`${packagedUrl}?download=1`, userA.cookie), params('packaged-job'));
  assert.equal(download.status, 200);
  assert.match(download.headers.get('Content-Disposition') ?? '', /attachment.*packaged\.mp4/);
  assert.equal(await download.text(), 'packaged-video-bytes');
  assert.equal((await finalVideoRoute.GET(get(packagedUrl, userB.cookie), params('packaged-job'))).status, 403);

  const fontsRoute = await import('../app/api/system-fonts/route.ts');
  const fontFileRoute = await import('../app/api/system-fonts/[id]/file/route.ts');
  const fontDirectory = path.join(fixtureRoot, 'storage', 'fonts');
  fs.mkdirSync(fontDirectory, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'packaging/fonts/ZCOOLKuaiLe-Regular.ttf'), path.join(fontDirectory, 'shared.ttf'));
  assert.equal((await fontsRoute.GET(get('https://studio.example.test/api/system-fonts'))).status, 401);
  const fontCatalog = await (await fontsRoute.GET(get('https://studio.example.test/api/system-fonts?refresh=1', userA.cookie))).json() as { fonts: Array<{ previewUrl: string }> };
  assert.ok(!JSON.stringify(fontCatalog).includes(fixtureRoot), '员工字体目录不能泄露服务器绝对路径');
  const fontUrl = fontCatalog.fonts[0].previewUrl;
  const fontId = fontUrl.split('/')[3];
  assert.equal((await fontFileRoute.GET(get(`https://studio.example.test${fontUrl}`), params(fontId))).status, 401);
  const fontResponse = await fontFileRoute.GET(get(`https://studio.example.test${fontUrl}`, userA.cookie), params(fontId));
  assert.equal(fontResponse.status, 200);
  assert.ok((await fontResponse.arrayBuffer()).byteLength > 100);
  assert.equal((await fontFileRoute.GET(get('https://studio.example.test/api/system-fonts/unknown/file', userA.cookie), params('unknown'))).status, 404);
  const usersItemRoute = await import('../app/api/team/users/[id]/route.ts');
  const memberToDelete = await service.createUser(admin.principal, { employeeId: '00999', displayName: '待删除成员', role: 'employee' });
  const deleteRequest = (cookie: string) => new Request(write(`https://studio.example.test/api/team/users/${memberToDelete.user.id}`, cookie, {}), { method: 'DELETE' });
  assert.equal((await usersItemRoute.DELETE(deleteRequest(userA.cookie), params(memberToDelete.user.id))).status, 403);
  assert.equal((await usersItemRoute.DELETE(deleteRequest(admin.cookie), params(memberToDelete.user.id))).status, 200);
  const packagingResources = await import('../app/api/packaging/templates/[...path]/route.ts');
  const packagingResource = (segments: string[], cookie?: string) => packagingResources.GET(
    get(`https://studio.example.test/api/packaging/templates/${segments.join('/')}`, cookie),
    { params: Promise.resolve({ path: segments }) },
  );
  assert.equal((await packagingResource(['overlay-journal', 'gsap.min.js'])).status, 401);
  for (const [resource, mime] of [
    ['gsap.min.js', 'text/javascript'], ['assets/bg-mask.png', 'image/png'],
    ['assets/cover-frame.png', 'image/png'], ['fonts/FZZDHJW.TTF', 'font/ttf'],
  ]) {
    const response = await packagingResource(['overlay-journal', ...resource.split('/')], userA.cookie);
    assert.equal(response.status, 200, `员工必须能加载包装资源 ${resource}`);
    assert.ok(response.headers.get('content-type')?.startsWith(mime));
    assert.ok((await response.arrayBuffer()).byteLength > 100);
  }
  assert.equal((await packagingResource(['overlay-journal', 'fonts', 'user', 'private.ttf'], userA.cookie)).status, 404);
  assert.equal((await packagingResource(['unknown-template', 'index.html'], userA.cookie)).status, 404);
  assert.equal((await packagingResource(['overlay-journal', '..', 'index.html'], userA.cookie)).status, 400);
  assert.equal((await projectsRoute.GET(get('https://studio.example.test/api/projects'))).status, 401);
  const listA = await projectsRoute.GET(get('https://studio.example.test/api/projects', userA.cookie));
  assert.equal(listA.status, 200);
  assert.deepEqual((await listA.json() as Array<{ id: string }>).map((project) => project.id), ['project-a']);

  const deniedProject = await projectItemRoute.GET(get('https://studio.example.test/api/projects/project-b', userA.cookie), params('project-b'));
  assert.equal(deniedProject.status, 403);
  const adminProject = await projectItemRoute.GET(get('https://studio.example.test/api/projects/project-b', admin.cookie), params('project-b'));
  assert.equal(adminProject.status, 200);

  const bundleUrl = (id: string) => `https://studio.example.test/api/projects/${id}?include=workbench`;
  assert.equal((await projectItemRoute.GET(get(bundleUrl('project-b'), userA.cookie), params('project-b'))).status, 403);
  assert.equal((await projectItemRoute.GET(get(bundleUrl('missing'), userA.cookie), params('missing'))).status, 404);
  db.prepare(`INSERT INTO projects (id, name, providerId, model, prompt)
    SELECT 'bundle-removed', 'bundle-removed', providerId, model, prompt FROM projects WHERE id = 'project-a'`).run();
  registerRootScope(db, { resourceType: 'project', resourceId: 'bundle-removed', ownerUserId: userA.principal.userId });
  db.prepare("UPDATE team_resource_scopes SET deletedAt = '2026-10-05' WHERE resourceType = 'project' AND resourceId = 'bundle-removed'").run();
  assert.equal((await projectItemRoute.GET(get(bundleUrl('bundle-removed'), userA.cookie), params('bundle-removed'))).status, 404);
  assert.equal((await projectItemRoute.GET(get(bundleUrl('bundle-removed'), admin.cookie), params('bundle-removed'))).status, 404);
  for (const projectId of ['project-a', 'project-b']) {
    const imageId = `bundle-image-${projectId}`;
    db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES (?, ?, 'output', 'scene.png', ?)").run(
      imageId, projectId, path.join(fixtureRoot, 'storage', `${imageId}.png`),
    );
    registerInheritedScope(db, { resourceType: 'image', resourceId: imageId, parent: { resourceType: 'project', resourceId: projectId } });
    for (const [name, status, createdAt] of [
      ['earlier-active', 'active', '2026-10-01'],
      ['visible-history', 'archived', '2026-10-02'],
      ['latest-active', 'active', '2026-10-03'],
      ['deleted-reference', 'active', '2026-10-04'],
    ]) {
      const id = `${projectId}-${name}`;
      db.prepare('INSERT INTO scene_references (id, projectId, imageAssetId, name, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, projectId, imageId, name, status, createdAt);
      registerInheritedScope(db, { resourceType: 'scene_reference', resourceId: id, parent: { resourceType: 'project', resourceId: projectId } });
      if (name === 'deleted-reference') {
        db.prepare("UPDATE team_resource_scopes SET deletedAt = '2026-10-05' WHERE resourceType = 'scene_reference' AND resourceId = ?").run(id);
      }
    }
  }
  const referenceRoute = await import('../app/api/projects/[id]/scene-references/route.ts');
  const progressRoute = await import('../app/api/projects/[id]/workbench-progress/route.ts');
  const bundleResponse = await projectItemRoute.GET(get(bundleUrl('project-a'), userA.cookie), params('project-a'));
  assert.equal(bundleResponse.status, 200);
  const bundle = await bundleResponse.json();
  const references = await (await referenceRoute.GET(get('https://studio.example.test/api/projects/project-a/scene-references', userA.cookie), params('project-a'))).json();
  assert.deepEqual(references.map((row: { id: string }) => row.id), [
    'project-a-latest-active', 'project-a-visible-history', 'project-a-earlier-active',
  ]);
  assert.deepEqual(bundle.sceneReferences, [references[0], references[2]]);
  assert.deepEqual(bundle.workbenchProgress, await (await progressRoute.GET(get('https://studio.example.test/api/projects/project-a/workbench-progress', userA.cookie), params('project-a'))).json());
  const refId = 'project-a-latest-active';
  const referenceItemRoute = await import('../app/api/scene-references/[id]/route.ts');
  const archiveReference = new Request(write(`https://studio.example.test/api/scene-references/${refId}`, userA.cookie, {
    status: 'archived',
  }), { method: 'PATCH' });
  assert.equal((await referenceItemRoute.PATCH(archiveReference, params(refId))).status, 200);
  const updatedBundle = await (await projectItemRoute.GET(get(bundleUrl('project-a'), userA.cookie), params('project-a'))).json();
  assert.deepEqual(updatedBundle.sceneReferences, [references[2]]);
  const updatedReferences = await (await referenceRoute.GET(get('https://studio.example.test/api/projects/project-a/scene-references', userA.cookie), params('project-a'))).json();
  assert.deepEqual(updatedReferences[0], { ...references[0], status: 'archived' });
  assert.equal(updatedBundle.workbenchProgress.sceneRefs, bundle.workbenchProgress.sceneRefs - 1);
  const canceled = new AbortController();
  db.prepare("UPDATE projects SET lastOpenedAt = '2026-01-01' WHERE id = 'project-a'").run();
  const canceledRead = projectItemRoute.GET(new Request(bundleUrl('project-a'), { signal: canceled.signal, headers: { Cookie: userA.cookie } }), params('project-a'));
  canceled.abort();
  assert.equal((await canceledRead).status, 499);
  assert.equal(db.prepare("SELECT lastOpenedAt FROM projects WHERE id = 'project-a'").pluck().get(), '2026-01-01');

  const canvasesA = await canvasRoute.GET(get('https://studio.example.test/api/canvas', userA.cookie));
  assert.equal(canvasesA.status, 200);
  const employeeList = (await canvasesA.json()).canvases as Array<{ id: string; ownerDisplayName?: string }>;
  assert.deepEqual(employeeList.map((canvas) => canvas.id), ['canvas-a']);
  assert.equal(Object.hasOwn(employeeList[0], 'ownerDisplayName'), false);
  const adminCanvases = await canvasRoute.GET(get('https://studio.example.test/api/canvas', admin.cookie));
  assert.equal(adminCanvases.status, 200);
  const adminList = (await adminCanvases.json()).canvases as Array<{ id: string; ownerDisplayName: string }>;
  assert.deepEqual(Object.fromEntries(adminList.map((canvas) => [canvas.id, canvas.ownerDisplayName])), {
    'canvas-a': userA.principal.displayName, 'canvas-b': userB.principal.displayName,
  });
  assert.equal((await canvasItemRoute.GET(get('https://studio.example.test/api/canvas/canvas-b', userA.cookie), params('canvas-b'))).status, 403);
  assert.equal((await canvasItemRoute.GET(get('https://studio.example.test/api/canvas/canvas-b', admin.cookie), params('canvas-b'))).status, 200);
  const runtimeUrl = 'https://studio.example.test/api/canvas/canvas-b?view=runtime';
  assert.equal((await canvasItemRoute.GET(get(runtimeUrl, userA.cookie), params('canvas-b'))).status, 403);
  const runtimeView = await canvasItemRoute.GET(get(runtimeUrl, userB.cookie), params('canvas-b'));
  assert.equal(runtimeView.status, 200);
  assert.deepEqual((await runtimeView.json()).canvas.tasks.map((task: { id: string }) => task.id), ['canvas-task-b']);

  const { registerReadyTeamFile } = await import('../lib/team-service/files/registry.ts');
  const canvasAssetRoute = await import('../app/api/canvas/assets/[assetId]/route.ts');
  const storageRoot = path.join(fixtureRoot, 'storage');
  const sourcePath = path.join(storageRoot, 'canvas/canvas-a/asset.png');
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  await sharp({ create: { width: 400, height: 300, channels: 3, background: '#468' } }).png().toFile(sourcePath);
  const sourceFile = registerReadyTeamFile(db, { storageRoot, absolutePath: sourcePath, mimeType: 'image/png',
    ownerUserId: userA.principal.userId, references: [{ resourceType: 'canvas_asset', resourceId: 'canvas-asset-a', role: 'input' }] });
  const thumbUrl = 'https://studio.example.test/api/canvas/assets/canvas-asset-a?thumbnail=1';
  const thumbParams = { params: Promise.resolve({ assetId: 'canvas-asset-a' }) };
  for (const viewer of [admin, userA]) {
    const thumb = await canvasAssetRoute.GET(get(thumbUrl, viewer.cookie), thumbParams);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('Content-Type'), 'image/webp');
    assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width, 160);
  }
  assert.equal(db.prepare('SELECT COUNT(*) FROM team_files WHERE derivedFromFileId = ?').pluck().get(sourceFile.id), 1);
  assert.equal((await canvasAssetRoute.GET(get(thumbUrl, userB.cookie), thumbParams)).status, 403);
  assert.equal((await canvasAssetRoute.GET(get(thumbUrl), thumbParams)).status, 401);

  assert.equal((await providersRoute.GET(get('https://studio.example.test/api/providers', userA.cookie))).status, 403);
  assert.equal((await providersRoute.GET(get('https://studio.example.test/api/providers', admin.cookie))).status, 200);
  const raw = await rawImagesRoute.GET(get('https://studio.example.test/api/images/inputs/secret.png', userA.cookie), {
    params: Promise.resolve({ path: ['inputs', 'secret.png'] }),
  });
  assert.equal(raw.status, 404);
  assert.equal(raw.headers.get('Cache-Control'), 'no-store');

  const tasksA = await canvasTasksRoute.GET(get('https://studio.example.test/api/canvas/tasks', userA.cookie));
  assert.equal(tasksA.status, 200);
  const taskListA = (await tasksA.json() as { tasks: Array<{ id: string; canvasName: string }> }).tasks;
  assert.deepEqual(taskListA.map((task) => task.id), ['canvas-task-a']);
  assert.deepEqual(taskListA.map((task) => task.canvasName), ['canvas-a']);

  const duplicateProjectQuery = await batchProductionsRoute.GET(new NextRequest(
    'https://studio.example.test/api/batch-production/batches?projectId=project-b&projectId=project-a',
    { headers: { Cookie: userA.cookie } },
  ));
  assert.equal(duplicateProjectQuery.status, 403);
  const duplicateProjectQueryAfterAuthorizedValues = await batchProductionsRoute.GET(new NextRequest(
    'https://studio.example.test/api/batch-production/batches?projectId=project-a&projectId=project-a&projectId=project-b',
    { headers: { Cookie: userA.cookie } },
  ));
  assert.equal(duplicateProjectQueryAfterAuthorizedValues.status, 403, '重复 query 必须逐值授权，不能在前面的同主体值后停止');

  const canvasCopy = await canvasCopiesRoute.POST(write('https://studio.example.test/api/canvas/canvas-a/copies', userA.cookie, {
    sourceCanvasId: 'canvas-a', snapshotKey: 'copy-with-result', nodes: copyGraph.nodes, edges: [],
    resultAssetIds: { 'node-1': 'canvas-asset-a' },
  }), params('canvas-a'));
  assert.equal(canvasCopy.status, 200, await canvasCopy.text());

  const scriptTemplateId = await scriptGenerationRoute.POST(write(
    'https://studio.example.test/api/projects/project-a/script-generation', userA.cookie,
    { templateId: 'scene_seeding' },
  ), params('project-a'));
  assert.equal(scriptTemplateId.status, 400);
  assert.equal((await scriptTemplateId.json() as { error?: string }).error, '缺少生成任务 ID');

  const currentRevision = await scriptCurrentRoute.PUT(put(
    'https://studio.example.test/api/projects/project-a/script-studio/scripts/script-a/current', userA.cookie,
    { revisionId: 'script-revision-a' },
  ), { params: Promise.resolve({ id: 'project-a', scriptId: 'script-a' }) });
  assert.equal(currentRevision.status, 200, await currentRevision.text());

  db.exec(`
    INSERT INTO script_studio_source_sets (id, projectId, contentFingerprint, imageAssetIdsJson, createdAt)
      VALUES ('script-source-a', 'project-a', 'script-source-hash', '[]', '2026-11-02');
    INSERT INTO script_studio_libraries (id, projectId, currentRevisionId, createdAt, updatedAt)
      VALUES ('script-library-a', 'project-a', 'script-library-revision-a', '2026-11-02', '2026-11-02');
    INSERT INTO script_studio_library_revisions
      (id, libraryId, revisionNumber, sourceSetId, sourceFingerprint, origin, createdAt)
      VALUES ('script-library-revision-a', 'script-library-a', 1, 'script-source-a', 'script-source-hash', 'extraction', '2026-11-02');
    INSERT INTO script_studio_viral_tpl_entries (id, revisionId, sourceTemplateId, refText, contentHash, createdAt)
      VALUES ('viral-entry', 'viral-revision', 'template-a', '参考文案', 'template-hash', '2026-11-02');
  `);
  registerInheritedScope(db, { resourceType: 'script_library', resourceId: 'script-library-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
  registerInheritedScope(db, { resourceType: 'script_library_revision', resourceId: 'script-library-revision-a', parent: { resourceType: 'script_library', resourceId: 'script-library-a' } });
  registerInheritedScope(db, {
    resourceType: 'viral_template_entry', resourceId: 'viral-entry', visibility: 'public',
    parent: { resourceType: 'viral_template_revision', resourceId: 'viral-revision' },
  });
  const originalContent = {
    productionMode: 'template_rewrite', libraryRevisionId: 'script-library-revision-a', templateId: 'viral:template-a',
    templateRewrite: { entryId: 'viral-entry', revisionId: 'viral-revision', sourceTemplateId: 'template-a' },
    fullScript: '原口播', segments: [{ narration: '原口播' }],
  };
  db.prepare("UPDATE project_script_revisions SET origin = 'ai_generate', contentJson = ? WHERE id = 'script-revision-a'")
    .run(JSON.stringify(originalContent));
  const editedContent = { ...originalContent, fullScript: '编辑后的口播', segments: [{ narration: '编辑后的口播' }] };
  const saveScript = (cookie: string) => scriptRevisionRoute.POST(write(
    'https://studio.example.test/api/projects/project-a/script-studio/scripts/script-a', cookie,
    { origin: 'manual_edit', contentJson: editedContent, targetDurationSec: 15, estimatedDurationSec: 3 },
  ), { params: Promise.resolve({ id: 'project-a', scriptId: 'script-a' }) });
  const savedScript = await saveScript(userA.cookie);
  assert.equal(savedScript.status, 201, await savedScript.clone().text());
  const { script: { currentRevision: editedRevision } } = await savedScript.json();
  assert.equal(editedRevision.origin, 'manual_edit');
  assert.equal(editedRevision.revisionNumber, 2);
  assert.deepEqual(JSON.parse(editedRevision.contentJson), editedContent);
  assert.equal(db.prepare("SELECT contentJson FROM project_script_revisions WHERE id = 'script-revision-a'").pluck().get(), JSON.stringify(originalContent));
  assert.equal((await saveScript(userB.cookie)).status, 403);

  const viralEntries = await viralEntriesRoute.GET(new NextRequest(
    'https://studio.example.test/api/script-studio/viral-templates/entries?revisionId=viral-revision',
    { headers: { Cookie: userB.cookie } },
  ));
  assert.equal(viralEntries.status, 200, await viralEntries.text());

  const usageA = await usageRecordsRoute.GET(get('https://studio.example.test/api/usage/records', userA.cookie));
  assert.equal(usageA.status, 200);
  assert.deepEqual((await usageA.json() as { items: Array<{ eventKey: string }> }).items.map((item) => item.eventKey), ['usage-a']);
  const usageAdmin = await usageRecordsRoute.GET(get('https://studio.example.test/api/usage/records', admin.cookie));
  assert.equal((await usageAdmin.json() as { items: Array<{ eventKey: string }> }).items.length, 3);

  const crossLogs = await logsRoute.GET(get('https://studio.example.test/api/projects/project-a/logs?jobId=job-b', userA.cookie), params('project-a'));
  assert.equal(crossLogs.status, 403);
  const adminLogs = await logsRoute.GET(get('https://studio.example.test/api/projects/project-b/logs?jobId=job-b', admin.cookie), params('project-b'));
  assert.equal(adminLogs.status, 200);

  const favorite = await fontFavoritesRoute.POST(write('https://studio.example.test/api/font-favorites', userA.cookie, { action: 'set', family: '测试字体', favorite: true }));
  assert.equal(favorite.status, 200);
  assert.deepEqual((await fontFavoritesRoute.GET(get('https://studio.example.test/api/font-favorites', userB.cookie)) as Response).status, 200);
  assert.deepEqual((await (await fontFavoritesRoute.GET(get('https://studio.example.test/api/font-favorites', userB.cookie))).json() as { favorites: string[] }).favorites, []);
  assert.deepEqual((await (await fontFavoritesRoute.GET(get('https://studio.example.test/api/font-favorites', userA.cookie))).json() as { favorites: string[] }).favorites, ['测试字体']);

  const models = await teamModelsRoute.GET(get('https://studio.example.test/api/team/models?kind=image', userA.cookie));
  assert.equal(models.status, 200);
  const modelText = await models.text();
  assert.equal(modelText.includes('"baseUrl"'), false);
  assert.equal(modelText.includes('"apiKey"'), false);
  assert.equal(modelText.includes('"keyEnv"'), false);
  assert.equal(modelText.includes('test-key'), false);
  const imageModels = JSON.parse(modelText) as Array<{ id: string; type: string; model: string }>;
  assert.equal(imageModels[0]?.id, 'unified-image2', 'team image API leads with the unified Image 2 anchor');
  assert.ok(imageModels.some((model) => model.id === 'company-gateway-seedream-5-0-pro'), 'other image models keep their original visibility');
  assert.ok(imageModels.some((model) => model.id === 'company-gateway-nano-banana-pro'));
  assert.equal(
    imageModels.some((model) => model.id === 'company-gateway-image2-medium'
      || model.id === 'company-gateway-qiniuyun-gpt-image-2-medium'),
    false,
    'the two real Image 2 channels stay hidden from the employee model menu',
  );

  assert.equal((await teamReconcileRoute.GET(get('https://studio.example.test/api/team/reconcile'))).status, 401);
  assert.equal(
    (await teamReconcileRoute.GET(get('https://studio.example.test/api/team/reconcile', userA.cookie))).status,
    403,
    'employees cannot inspect another member reconciliation details',
  );
  const reconcileAdmin = await teamReconcileRoute.GET(
    get('https://studio.example.test/api/team/reconcile?status=all', admin.cookie),
  );
  assert.equal(reconcileAdmin.status, 200, await reconcileAdmin.clone().text());
  const reconcileText = await reconcileAdmin.text();
  assert.equal(reconcileText.includes('"baseUrl"'), false);
  assert.equal(reconcileText.includes('"apiKey"'), false);
  assert.equal(
    (await teamReconcileRoute.POST(write(
      'https://studio.example.test/api/team/reconcile',
      userA.cookie,
      { mediaTaskId: 'unknown', channelKey: 'qiniu', attemptId: 'unknown', action: 'still_unknown', evidence: 'test' },
    ))).status,
    403,
  );
  assert.equal((await channelHealthRoute.GET(get(
    'https://studio.example.test/api/team/channel-health', userA.cookie,
  ))).status, 403, 'channel health is administrator-only');
  const health = await channelHealthRoute.GET(get(
    'https://studio.example.test/api/team/channel-health', admin.cookie,
  ));
  const healthText = await health.text();
  assert.equal(health.status, 200, healthText);
  assert.equal(healthText.includes('apiKey'), false);
  assert.equal(healthText.includes('baseUrl'), false);
  const healthBody = JSON.parse(healthText) as {
    items: Array<{ healthKey: string; version: number; state: string }>;
  };
  assert.equal(healthBody.items.length, 4);
  assert.equal((await channelHealthRoute.POST(write(
    'https://studio.example.test/api/team/channel-health', userA.cookie,
    { action: 'clear', healthKey: healthBody.items[0].healthKey, expectedVersion: healthBody.items[0].version },
  ))).status, 403);
  const cleared = await channelHealthRoute.POST(write(
    'https://studio.example.test/api/team/channel-health', admin.cookie,
    { action: 'clear', healthKey: healthBody.items[0].healthKey, expectedVersion: healthBody.items[0].version },
  ));
  assert.equal(cleared.status, 200, await cleared.text());

  db.prepare(`INSERT INTO shot_sets (id, projectId, name) VALUES ('rework-set-a', 'project-a', '返工镜头')`).run();
  registerInheritedScope(db, {
    resourceType: 'shot_set', resourceId: 'rework-set-a',
    parent: { resourceType: 'project', resourceId: 'project-a' },
  });
  db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId)
    VALUES ('rework-shot-a', 'rework-set-a', 1, 'image-a')`).run();
  registerInheritedScope(db, {
    resourceType: 'shot', resourceId: 'rework-shot-a',
    parent: { resourceType: 'shot_set', resourceId: 'rework-set-a' },
  });
  db.prepare(`INSERT INTO final_edit_groups
    (id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
     narrationConfigJson, coverTitleJson, textStylesJson, createdAt, updatedAt)
    VALUES ('rework-group-a', 'project-a', 'script', 'rework-set-a', '{}', 'hash', '{}', '{}', '{}', '2026-11-11', '2026-11-11')`).run();
  db.prepare(`INSERT INTO final_edit_variants
    (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, createdAt, updatedAt)
    VALUES ('rework-variant-a', 'rework-group-a', 0, 'portrait', '{"clips":[]}', '{}', '{}', '2026-11-11', '2026-11-11')`).run();
  db.prepare(`INSERT INTO final_edit_film_bindings
    (id, importKey, importHash, projectId, shotSetId, groupId, variantId,
     specJson, candidatesJson, manifestJson, inputHashesJson, managedRootRelative,
     deliveryDir, baseName, reviewToken, createdAt)
    VALUES ('rework-binding-a', 'rework-import-a', 'hash', 'project-a', 'rework-set-a',
      'rework-group-a', 'rework-variant-a', '{}', ?, ?, '{}', 'managed', 'delivery', 'rework-a', 'token', '2026-11-11')`)
    .run(
      JSON.stringify([{ clipId: 'clip-a', shotId: 'rework-shot-a', videoJobId: 'rework-original-video', file: 'original.mp4' }]),
      JSON.stringify({ shots: [{
        id: 'clip-a', selectedCandidateId: 'original',
        candidates: [{ id: 'original', file: 'original.mp4' }],
      }] }),
    );
  registerInheritedScope(db, {
    resourceType: 'final_group', resourceId: 'rework-group-a',
    parent: { resourceType: 'shot_set', resourceId: 'rework-set-a' },
  });
  db.prepare(`INSERT INTO video_providers
    (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, baseUrl, apiKey)
    VALUES ('rework-video-provider', '测试视频', 'openai-video', '', '', '', 'mock-video', 1,
      'https://video.example.test', 'fixture-only')`).run();
  db.prepare(`INSERT INTO video_jobs
    (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, prompt, durationSec, status)
    VALUES ('rework-original-video', 'project-a', 'rework-set-a', 'rework-shot-a',
      'image-a', 'rework-video-provider', 'mock-video', '', 5, 'succeeded')`).run();
  const reworkParams = { params: Promise.resolve({ id: 'rework-group-a', clipId: 'clip-a' }) };
  assert.equal((await filmReworkRoute.GET(get(
    'https://studio.example.test/api/final-edit-groups/rework-group-a/rework/clip-a', userA.cookie,
  ), reworkParams)).status, 200, 'team server rework must not be blocked by the desktop-only gate');
  assert.equal((await filmReworkRoute.GET(get(
    'https://studio.example.test/api/final-edit-groups/rework-group-a/rework/clip-a', userB.cookie,
  ), reworkParams)).status, 403, 'another member cannot read rework details');
  const selectOwn = await filmReworkRoute.POST(write(
    'https://studio.example.test/api/final-edit-groups/rework-group-a/rework/clip-a',
    userA.cookie,
    {
      requestId: 'rework-select-a', expectedRevision: 0, type: 'select_image', imageId: 'image-a',
    },
  ), reworkParams);
  assert.equal(selectOwn.status, 200, await selectOwn.clone().text());
  assert.equal((await filmReworkRoute.POST(write(
    'https://studio.example.test/api/final-edit-groups/rework-group-a/rework/clip-a',
    userB.cookie,
    {
      requestId: 'rework-select-b', expectedRevision: 1, type: 'select_image', imageId: 'image-a',
    },
  ), reworkParams)).status, 403, 'cross-member rework writes remain forbidden');

  const failures: string[] = [];
  const resolveRoute = await import('../app/api/team/errors/[id]/resolve/route.ts');
  const resolveAllRoute = await import('../app/api/team/errors/resolve-all/route.ts');
  const { recordTeamError, listTeamErrors } = await import('../lib/team-service/diagnostics.ts');
  const errorToResolve = recordTeamError(db, { actorUserId: userA.principal.userId, module: 'projects', stage: 'server_api', code: 'thumbnail_failed' });
  const resolveUrl = `https://studio.example.test/api/team/errors/${errorToResolve.errorId}/resolve`;
  assert.equal((await resolveRoute.POST(new Request(resolveUrl, { method: 'POST', headers: { Cookie: userA.cookie } }), params(errorToResolve.errorId))).status, 403, '处理接口必须校验 CSRF');
  assert.equal((await resolveRoute.POST(write(resolveUrl, '', {}), params(errorToResolve.errorId))).status, 401);
  assert.equal((await resolveRoute.POST(write(resolveUrl, userB.cookie, {}), params(errorToResolve.errorId))).status, 404);
  assert.equal((await resolveRoute.POST(write(resolveUrl, userA.cookie, {}), params(errorToResolve.errorId))).status, 200);
  assert.equal((await resolveRoute.POST(write(resolveUrl, admin.cookie, {}), params(errorToResolve.errorId))).status, 200);
  assert.equal(listTeamErrors(db, userA.principal, { errorId: errorToResolve.errorId }).items.length, 1);
  assert.equal(listTeamErrors(db, userA.principal, { errorId: errorToResolve.errorId, actionableOnly: true }).items.length, 0);
  const batchErrorA = recordTeamError(db, { actorUserId: userA.principal.userId, module: 'projects', stage: 'server_api', code: 'batch_resolve_own' });
  const batchErrorB = recordTeamError(db, { actorUserId: userB.principal.userId, module: 'projects', stage: 'server_api', code: 'batch_resolve_other' });
  const resolveAllUrl = 'https://studio.example.test/api/team/errors/resolve-all';
  assert.equal((await resolveAllRoute.POST(new Request(resolveAllUrl, { method: 'POST', headers: { Cookie: userA.cookie } }))).status, 403,
    '批量处理接口必须校验 CSRF');
  assert.equal((await resolveAllRoute.POST(write(resolveAllUrl, '', {}))).status, 401);
  assert.equal((await resolveAllRoute.POST(write(resolveAllUrl, userA.cookie, { actorUserId: userB.principal.userId }))).status, 403,
    '员工不得批量处理他人的错误');
  const ownBatch = await resolveAllRoute.POST(write(resolveAllUrl, userA.cookie, {}));
  assert.equal(ownBatch.status, 200, await ownBatch.clone().text());
  assert.ok(listTeamErrors(db, userA.principal, { errorId: batchErrorA.errorId }).items[0]?.resolvedAt);
  assert.equal(listTeamErrors(db, userB.principal, { errorId: batchErrorB.errorId }).items[0]?.resolvedAt, null,
    '员工批量处理不得碰他人记录');
  const adminBatch = await resolveAllRoute.POST(write(resolveAllUrl, admin.cookie, { actorUserId: userB.principal.userId }));
  assert.equal(adminBatch.status, 200, await adminBatch.clone().text());
  assert.ok(listTeamErrors(db, userB.principal, { errorId: batchErrorB.errorId }).items[0]?.resolvedAt,
    '管理员可按筛选批量处理指定成员记录');
  const { withTeamRoute } = await import('../lib/team-service/route-wrapper.ts');
  // Built-in sticker assetId values are catalog keys, not private media IDs.
  // Exercise the real authorization wrapper before a handler can mutate data.
  const sticker = { assetId: 'recommend', origin: { kind: 'manual' } };
  const stickerWrites = [
    { route: '/api/final-edit-groups/[id]/packaging-layout', method: 'POST', id: 'rework-group-a',
      body: { type: 'auto-stickers', expectedPackaging: { stickers: [sticker] }, candidatePayload: { stickers: [sticker] } } },
    { route: '/api/batch-production/batches/[id]/outputs/[planId]/clips', method: 'POST', id: 'batch-a',
      body: { type: 'auto_layout_stickers', candidatePayload: { stickers: [sticker] } } },
    { route: '/api/final-edit-groups/[id]', method: 'PATCH', id: 'rework-group-a',
      body: { type: 'set_packaging_config', config: { stickers: [sticker] } } },
    { route: '/api/batch-production/batches/[id]/outputs/[planId]/clips', method: 'POST', id: 'batch-a',
      body: { type: 'set_packaging', config: { stickers: [sticker] } } },
    { route: '/api/batch-production/batches/[id]/outputs/[planId]/clips', method: 'POST', id: 'batch-a',
      body: { type: 'set_cover', packaging: { stickers: [sticker] } } },
    { route: '/api/batch-production/batches/[id]/outputs/[planId]/clips', method: 'POST', id: 'batch-a',
      body: { type: 'restore_arrangement', snapshot: { packaging: { stickers: [sticker] } } } },
    { route: '/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview', method: 'POST', id: 'batch-a',
      body: { config: { stickers: [sticker] } } },
    { route: '/api/batch-production/batches/[id]/outputs/sticker-copy', method: 'POST', id: 'batch-a',
      body: { type: 'restore', targets: [{ snapshot: { stickers: [sticker] } }] } },
  ];
  for (const entry of stickerWrites) {
    let writes = 0;
    const handler = withTeamRoute(entry.route, entry.method, async () => { writes += 1; return Response.json({ accepted: true }); });
    const url = `https://studio.example.test${entry.route.replace('[id]', entry.id)}?projectId=project-a`;
    const request = (cookie: string, body: unknown) => new Request(write(url, cookie, body), { method: entry.method });
    const accepted = await handler(request(userA.cookie, entry.body), params(entry.id));
    assert.equal(accepted.status, 200, `${entry.body.type}: ${await accepted.clone().text()}`);
    assert.equal(writes, 1);
    assert.equal((await handler(request(userB.cookie, entry.body), params(entry.id))).status, 403);
    assert.equal((await handler(new Request(url, { method: entry.method, headers: { Cookie: userA.cookie } }), params(entry.id))).status, 403);
    assert.equal((await handler(request(userA.cookie, { ...entry.body, imageId: 'image-b' }), params(entry.id))).status, 403);
    assert.equal(writes, 1, 'unauthorized sticker requests must never reach the write handler');
  }
  // 包装预览只豁免 config.stickers[].assetId；顶层封面素材与其他嵌套字段仍走原权限。
  const packagingPreview = withTeamRoute(
    '/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview', 'POST',
    async () => Response.json({ accepted: true }),
  );
  // 先给测试账号合法的计划归属，确保请求走到版本门禁。
  db.exec(`
    INSERT INTO batch_production_versions (id, batchId, versionNumber, copyCount, createdAt)
      VALUES ('version-a', 'batch-a', 1, 1, datetime('now'));
    INSERT INTO batch_scripts (id, projectId, sourceKind, sourceId, title, bodyText, sourceVersion, createdAt, updatedAt)
      VALUES ('edit-script', 'project-a', 'external', 'edit-source', '审片', '口播', '1', datetime('now'), datetime('now'));
    INSERT INTO batch_script_snapshots (id, batchVersionId, sourceScriptId, title, bodyText, sourceVersion, copyCount, createdAt)
      VALUES ('edit-snapshot', 'version-a', 'edit-script', '审片', '口播', '1', 1, datetime('now'));
    INSERT INTO batch_output_plans (id, batchVersionId, scriptSnapshotId, seq, createdAt)
      VALUES ('plan-a', 'version-a', 'edit-snapshot', 1, datetime('now'));
  `);
  registerInheritedScope(db, { resourceType: 'batch_version', resourceId: 'version-a', parent: { resourceType: 'batch', resourceId: 'batch-a' } });
  registerInheritedScope(db, { resourceType: 'batch_plan', resourceId: 'plan-a', parent: { resourceType: 'batch_version', resourceId: 'version-a' } });
  const clipsRoute = await import('../app/api/batch-production/batches/[id]/outputs/[planId]/clips/route.ts');
  const editUrl = 'https://studio.example.test/api/batch-production/batches/batch-a/outputs/plan-a/clips?projectId=project-a';
  for (const incomplete of [{}, { expectedEditRevision: 0 }, { expectedOutputVersionId: 'version-old' }]) {
    const stale = await clipsRoute.POST(new NextRequest(write(editUrl, userA.cookie, {
      type: 'delete', clipId: 'clip-before-refresh', ...incomplete,
    })), { params: Promise.resolve({ id: 'batch-a', planId: 'plan-a' }) });
    assert.equal(stale.status, 409, '团队写入必须同时携带成片版本与修订 ' + await stale.clone().text());
    assert.match((await stale.json()).message, /版本或编辑修订/);
  }

  const packagingPreviewUrl = 'https://studio.example.test/api/batch-production/batches/batch-a/outputs/plan-a/packaging-preview?projectId=project-a';
  const previewBody = (config: unknown) => write(packagingPreviewUrl, userA.cookie, { config });
  assert.equal((await packagingPreview(previewBody({ stickers: [sticker] }), params('batch-a'))).status, 200,
    '内置贴纸必须进入包装预览处理');
  assert.notEqual((await packagingPreview(previewBody({ stickers: [{ ...sticker, imageId: 'image-b' }] }), params('batch-a'))).status, 200,
    '贴纸内的私有图片引用必须继续鉴权');
  assert.notEqual((await packagingPreview(previewBody({ arbitrary: { stickers: [sticker] } }), params('batch-a'))).status, 200,
    '只有精确的内置贴纸字段可豁免');
  assert.notEqual((await packagingPreview(write(packagingPreviewUrl, userA.cookie, {
    config: { stickers: [sticker] }, assetId: 'image-b',
  }), params('batch-a'))).status, 200, '顶层封面素材不能借贴纸豁免越权');
  const stickerScan = withTeamRoute('/api/final-edit-groups/[id]', 'PATCH', async () => Response.json({ accepted: true }));
  const stickerScanUrl = 'https://studio.example.test/api/final-edit-groups/rework-group-a';
  for (const config of [
    { assetId: 'recommend' },
    { stickers: [{ ...sticker, imageId: 'image-b' }] },
    { arbitrary: { stickers: [sticker] } },
  ]) {
    assert.notEqual((await stickerScan(new Request(write(stickerScanUrl, userA.cookie, {
      type: 'set_packaging_config', config,
    }), { method: 'PATCH' }), params('rework-group-a'))).status, 200, 'only the exact built-in sticker assetId field is exempt');
  }
  for (const suffix of ['a', 'b']) {
    db.prepare(`INSERT INTO batch_assets (id, projectId, sourceKind, locationJson, contentFingerprint,
      mediaKind, mediaJson, status, createdAt, updatedAt)
      VALUES (?, ?, 'managed', '{}', ?, 'video', '{}', 'online', '2026-11-09', '2026-11-09')`)
      .run(`batch-asset-${suffix}`, `project-${suffix}`, `fingerprint-${suffix}`);
    registerInheritedScope(db, { resourceType: 'batch_asset', resourceId: `batch-asset-${suffix}`,
      parent: { resourceType: 'project', resourceId: `project-${suffix}` } });
  }
  // 用真实路由授权层复现 AI 分析的 assetIds 数组，不启动付费生成。
  const analyzeAssets = withTeamRoute('/api/batch-production/batches/[id]/assets/analyze', 'POST', async () => Response.json({ accepted: true }));
  const analyzeUrl = 'https://studio.example.test/api/batch-production/batches/batch-a/assets/analyze?projectId=project-a';
  const ownAssets = await analyzeAssets(write(analyzeUrl, userA.cookie, { assetIds: ['batch-asset-a'] }), params('batch-a'));
  assert.equal(ownAssets.status, 200, await ownAssets.clone().text());
  assert.equal((await analyzeAssets(write(analyzeUrl, userA.cookie, { assetIds: ['batch-asset-b'] }), params('batch-a'))).status, 403);
  assert.equal((await analyzeAssets(write(analyzeUrl, admin.cookie, { assetIds: ['batch-asset-b'] }), params('batch-a'))).status, 403,
    '管理员也不能把别的项目素材放进当前批次');
  assert.equal((await analyzeAssets(write(analyzeUrl, userA.cookie, { assetIds: ['missing-asset'] }), params('batch-a'))).status, 404);

  // 封面操作走真实项目 ACL、CSRF 和受管文件验证。
  const coverAssetRoute = await import('../app/api/one-click-film/[projectId]/cover-assets/[coverAssetId]/route.ts');
  const filmPackagingRoute = await import('../app/api/one-click-film/[projectId]/packaging/route.ts');
  const { getOneClickFilmReadiness } = await import('../lib/one-click-film/runtime-readiness.ts');
  const { getOrCreateRun } = await import('../lib/one-click-film/store.ts');
  const { readFilmBody } = await import('../lib/one-click-film/composition.ts');
  const { createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
  assert.equal((await getOneClickFilmReadiness()).available, true);
  const filmTime = '2026-11-26T00:00:00.000Z';
  for (const [projectId, principal] of [['project-a', userA.principal], ['project-b', userB.principal]] as const) {
    const run = runWithAccessContext(createTeamAccessContext({ db, principal }), () => getOrCreateRun(db, projectId));
    db.prepare(`INSERT INTO one_click_film_entries
      (id, runId, projectId, ordinal, code, structure, structureSource, soundMode, status, promptAspectRatio, analysisId,
       productNameSnapshot, createdAt, updatedAt)
      VALUES (?, ?, ?, 1, 'F01', 'scene', 'auto', 'none', 'confirmed', '3:4', 'analysis', '云朵床', ?, ?)`)
      .run(`film-${projectId}`, run.id, projectId, filmTime, filmTime);
  }
  const filmCoverPath = path.join(fixtureRoot, 'storage', 'film-cover.png');
  await sharp({ create: { width: 12, height: 16, channels: 3, background: 'blue' } }).png().toFile(filmCoverPath);
  const insertCover = db.prepare(`INSERT INTO one_click_film_cover_assets
    (id,runId,projectId,entryId,entryCode,status,requestKey,requestHash,providerId,model,referenceImagesJson,prompt,
      requestedSize,providerFingerprint,relativePath,width,height,createdAt,updatedAt)
    SELECT ?,runId,projectId,id,code,'ready',?,?, 'provider','model','[]','全景封面','864x1152','fingerprint',?,12,16,?,?
    FROM one_click_film_entries WHERE id=?`);
  insertCover.run('cover-a', 'request-a', 'hash-a', 'film-cover.png', filmTime, filmTime, 'film-project-a');
  const otherCoverPath = path.join(fixtureRoot, 'storage', 'film-cover-b.png');
  fs.copyFileSync(filmCoverPath, otherCoverPath);
  insertCover.run('cover-b', 'request-b', 'hash-b', 'film-cover-b.png', filmTime, filmTime, 'film-project-b');
  fs.copyFileSync(filmCoverPath, path.join(fixtureRoot, 'storage', 'unregistered-cover.png'));
  insertCover.run('cover-unregistered', 'request-u', 'hash-u', 'unregistered-cover.png', filmTime, filmTime, 'film-project-a');
  createTeamAccessContext({ db, principal: userA.principal }).registerFile!({ absolutePath: filmCoverPath, mimeType: 'image/png',
    references: [{ resourceType: 'project', resourceId: 'project-a', role: 'derivative' }] });
  createTeamAccessContext({ db, principal: userB.principal }).registerFile!({ absolutePath: otherCoverPath, mimeType: 'image/png',
    references: [{ resourceType: 'project', resourceId: 'project-b', role: 'derivative' }] });
  const readCover = (projectId: string, coverAssetId: string, cookie?: string, entryCode = 'F01') => coverAssetRoute.GET(
    new NextRequest(get(`https://studio.example.test/api/one-click-film/${projectId}/cover-assets/${coverAssetId}?entryCode=${entryCode}`, cookie)),
    { params: Promise.resolve({ projectId, coverAssetId }) });
  const ownerCover = await readCover('project-a', 'cover-a', userA.cookie);
  assert.equal(ownerCover.status, 200, await ownerCover.clone().text());
  assert.equal(ownerCover.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await ownerCover.arrayBuffer()), fs.readFileSync(filmCoverPath));
  assert.equal((await readCover('project-a', 'cover-a')).status, 401);
  assert.equal((await readCover('project-a', 'cover-a', userB.cookie)).status, 403);
  assert.equal((await readCover('project-b', 'cover-b', userB.cookie)).status, 200);
  assert.equal((await readCover('project-b', 'cover-a', userB.cookie)).status, 404);
  assert.equal((await readCover('project-b', 'cover-a', admin.cookie)).status, 404);
  assert.equal((await readCover('project-a', 'cover-a', userA.cookie, 'F02')).status, 404);
  assert.equal((await readCover('project-a', 'cover-unregistered', userA.cookie)).status, 404);
  const coverActionUrl = 'https://studio.example.test/api/one-click-film/project-a/packaging';
  const generateCover = { action: 'generate-cover', entryCode: 'F01', requestKey: 'matrix-cover-request' };
  const retryCover = { action: 'retry-auto-cover', entryCode: 'F01', sourceSignature: 'stale-signature', attempt: 1 };
  const editCover = { action: 'edit', entryCode: 'F01', revision: 1, options: { coverMedia: { kind: 'generated_image', assetId: 'cover-a' } } };
  const postCover = (request: Request) => filmPackagingRoute.POST(new NextRequest(request), { params: Promise.resolve({ projectId: 'project-a' }) });
  for (const action of [generateCover, retryCover, editCover]) {
    const withoutCsrf = write(coverActionUrl, userA.cookie, action);
    withoutCsrf.headers.delete('x-csrf-token');
    assert.equal((await postCover(write(coverActionUrl, '', action))).status, 401);
    assert.equal((await postCover(withoutCsrf)).status, 403);
    assert.equal((await postCover(write(coverActionUrl, userB.cookie, action))).status, 403);
  }
  assert.equal((await postCover(write(coverActionUrl, userA.cookie, { ...generateCover, referenceImageIds: ['image-b'] }))).status, 403);
  assert.equal((await postCover(write(coverActionUrl, admin.cookie, { ...generateCover, referenceImageIds: ['image-b'] }))).status, 403);
  assert.equal((await postCover(write(coverActionUrl, userA.cookie, generateCover))).status, 404, '授权成功后才检查原片');
  const filmRun = runWithAccessContext(createTeamAccessContext({ db, principal: userA.principal }), () => getOrCreateRun(db, 'project-a'));
  db.prepare("UPDATE video_jobs SET localVideoPath='original.mp4' WHERE id='rework-original-video'").run();
  db.prepare(`INSERT INTO one_click_film_video_jobs
    (id, runId, projectId, entryId, entryCode, requestKey, shotSetId, shotId, videoJobId, status, createdAt, updatedAt)
    VALUES ('film-job-a', ?, 'project-a', 'film-project-a', 'F01', 'film-request-a', 'rework-set-a',
      'rework-shot-a', 'rework-original-video', 'succeeded', ?, ?)`).run(filmRun.id, filmTime, filmTime);
  db.prepare(`INSERT INTO one_click_film_reviews (id, runId, videoJobId, entryId, entryCode, durationUs, createdAt, updatedAt)
    VALUES ('film-review-a', ?, 'film-job-a', 'film-project-a', 'F01', 5000000, ?, ?)`).run(filmRun.id, filmTime, filmTime);
  db.prepare(`INSERT INTO one_click_film_packaging (id, runId, entryId, entryCode, status, createdAt, updatedAt)
    VALUES ('film-packaging-a', ?, 'film-project-a', 'F01', 'pending', ?, ?)`).run(filmRun.id, filmTime, filmTime);
  const filmBody = readFilmBody(db, filmRun, 'F01')!;
  db.prepare(`INSERT INTO one_click_film_auto_covers (entryId, sourceSignature, state, principalTaskId, frame, reason)
    VALUES (?, ?, 'fallback', 'rework-original-video', 0, 'content_filtered')`).run(filmBody.entryId, filmBody.signature);
  const readPackaging = (search: string, cookie?: string) => filmPackagingRoute.GET(
    new NextRequest(get(`${coverActionUrl}?${search}`, cookie)), { params: Promise.resolve({ projectId: 'project-a' }) });
  assert.equal((await readPackaging('autoCover=F01')).status, 401);
  assert.equal((await readPackaging('autoCover=F01', userB.cookie)).status, 403);
  const auto = await readPackaging('autoCover=F01', userA.cookie);
  assert.equal(auto.status, 200, await auto.clone().text());
  assert.equal((await auto.json()).record.autoCover.media.frame, 0);
  assert.equal((await postCover(write(coverActionUrl, userA.cookie, retryCover))).status, 409, '已授权重挑需通过正文签名验证');
  for (const options of [
    { coverMedia: { kind: 'generated_image', assetId: 'cover-b' } },
    { coverMedia: { kind: 'generated_image', assetId: 'cover-unregistered' } },
    { coverMedia: { kind: 'project_image', assetId: 'image-b' } },
  ]) {
    assert.equal((await postCover(write(coverActionUrl, userA.cookie, { ...editCover, options }))).status, 400);
    assert.equal((await postCover(write(coverActionUrl, admin.cookie, { ...editCover, options }))).status, 400);
  }
  const editedCover = await postCover(write(coverActionUrl, userA.cookie, editCover));
  assert.equal(editedCover.status, 200, await editedCover.clone().text());
  const [savedDraft] = (await editedCover.json()).packaging;
  assert.equal(savedDraft.revision, 2);
  assert.deepEqual(savedDraft.options.coverMedia, editCover.options.coverMedia);
  assert.equal((await postCover(write(coverActionUrl, userA.cookie, editCover))).status, 409);
  for (const route of [
    '/api/projects/[id]/final-edit/draft',
    '/api/projects/[id]/final-edit/preflight',
    '/api/projects/[id]/final-edit/start',
  ]) {
    // These requests still call the field scriptDraftId, but the UI sends a project_scripts ID.
    const handler = withTeamRoute(route, 'POST', async () => Response.json({ accepted: true }));
    const own = await handler(write(`https://studio.example.test${route.replace('[id]', 'project-a')}`, userA.cookie, {
      scriptDraftId: 'script-a',
    }), params('project-a'));
    if (own.status !== 200) failures.push(`${route}: expected 200, got ${own.status} ${await own.text()}`);
    const cross = await handler(write(`https://studio.example.test${route.replace('[id]', 'project-b')}`, userB.cookie, {
      scriptDraftId: 'script-a',
    }), params('project-b'));
    assert.notEqual(cross.status, 200, '不能把他人的项目脚本带入混剪');
  }
  const batchReadinessRoute = await import('../app/api/batch-production/readiness/route.ts');
  const readiness = await batchReadinessRoute.GET(get('https://studio.example.test/api/batch-production/readiness', userA.cookie));
  if (readiness.status !== 200) failures.push(`batch readiness: expected 200, got ${readiness.status} ${await readiness.text()}`);
  const recovery = withTeamRoute('/api/batch-production/recovery', 'GET', async () => Response.json({ accepted: true }));
  assert.equal((await recovery(get('https://studio.example.test/api/batch-production/recovery', userA.cookie))).status, 403, '开放状态读取不能开放管理员恢复检查');

  const matrixBgmPath = path.join(fixtureRoot, 'storage', 'bgm', 'matrix-a.mp3');
  fs.mkdirSync(path.dirname(matrixBgmPath), { recursive: true });
  fs.writeFileSync(matrixBgmPath, 'matrix-bgm');
  db.prepare(`INSERT INTO final_edit_bgm_tracks
    (id, relativePath, fileFingerprint, ownerKey, durationUs, format, category, status, scannedAt)
    VALUES ('bgm-matrix-a', 'bgm/matrix-a.mp3', 'matrix-bgm-hash', 'admin-owner', 8000000, 'mp3', '', 'ready', ?)`)
    .run(filmTime);
  registerRootScope(db, {
    resourceType: 'bgm', resourceId: 'bgm-matrix-a',
    ownerUserId: admin.principal.userId, visibility: 'public',
  });
  const bgmUrl = 'https://studio.example.test/api/team/public-resources/bgm';
  const categoryPatch = { trackIds: ['bgm-matrix-a'], category: '温馨童趣' };
  const withoutBgmCsrf = patch(bgmUrl, admin.cookie, categoryPatch);
  withoutBgmCsrf.headers.delete('x-csrf-token');
  assert.equal((await teamBgmRoute.PATCH(withoutBgmCsrf)).status, 403, 'BGM 批量改分类必须校验 CSRF');
  assert.equal((await teamBgmRoute.PATCH(patch(bgmUrl, userA.cookie, categoryPatch))).status, 403, '普通员工不能批量改 BGM 分类');
  const updatedBgm = await teamBgmRoute.PATCH(patch(bgmUrl, admin.cookie, categoryPatch));
  assert.equal(updatedBgm.status, 200, await updatedBgm.clone().text());
  const bgmTracks = (await updatedBgm.json()).tracks as Array<{ id: string; category: string }>;
  assert.equal(bgmTracks.find((track) => track.id === 'bgm-matrix-a')?.category, '温馨童趣');

  assert.deepEqual(failures, [], '员工混剪与批量生产入口应可访问');

  console.log('team API A/B/admin matrix tests passed');
} finally {
  await stopCanvasScheduler();
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
