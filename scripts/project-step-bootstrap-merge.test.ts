import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server.js';
import { TeamViewCache } from '../lib/team-view-cache.ts';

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

const cache = new TeamViewCache('employee-a/session-1');
const modelKinds = ['image', 'script', 'video', 'tts'] as const;
let loads = 0;

for (const kind of modelKinds) {
  const projection = `models:${kind}`;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return [{ id: `${kind}-model` }];
  };
  const [first, second] = await Promise.all([
    cache.readShared(projection, load),
    cache.readShared(projection, load),
  ]);
  assert.deepEqual(first, [{ id: `${kind}-model` }]);
  assert.deepEqual(second, first);
  assert.equal(cache.peek(projection), first);
}
assert.equal(loads, modelKinds.length, 'concurrent reads for one model kind coalesce');

cache.invalidateModels();
for (const kind of modelKinds) assert.equal(cache.peek(`models:${kind}`), undefined);

let templateLoads = 0;
const loadTemplates = async () => {
  templateLoads += 1;
  await new Promise((resolve) => setTimeout(resolve, 5));
  return [{ id: 'template-1' }];
};
const [templatesA, templatesB] = await Promise.all([
  cache.readShared('video-prompt-templates', loadTemplates),
  cache.readShared('video-prompt-templates', loadTemplates),
]);
assert.deepEqual(templatesA, [{ id: 'template-1' }]);
assert.deepEqual(templatesB, templatesA);
assert.equal(templateLoads, 1);

cache.invalidateVideoPromptTemplates();
assert.equal(cache.peek('video-prompt-templates'), undefined);
cache.bind('employee-b/session-2');
for (const kind of modelKinds) assert.equal(cache.peek(`models:${kind}`), undefined);
assert.equal(cache.peek('video-prompt-templates'), undefined);

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-bootstrap-merge-'));
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: fixtureRoot,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-bootstrap-merge',
  CREATIVE_STUDIO_TRUSTED_ORIGIN: 'https://studio.example.test',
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
const { softDeleteResource } = await import('../lib/team-service/lifecycle/index.ts');
const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');

ensureServerDeploymentMarker({
  mode: 'server',
  dataRoot: fixtureRoot,
  hostname: '127.0.0.1',
  port: 3300,
  deploymentId: 'deployment-bootstrap-merge',
  trustedOrigin: 'https://studio.example.test',
});
const db = getDb();
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(fixtureRoot) })).available, true);
assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(fixtureRoot) })).available, true);
assert.notEqual((await ensureScriptStudioSchemaReady({
  db,
  backupRoot: path.join(fixtureRoot, 'script-studio-backups'),
})).state, 'compatibility_only');

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({
  db,
  employeeId: '0000',
  displayName: '管理员',
  kdf,
  passwordParams,
});
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminLogin = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminLogin.principal, initialized.credential, 'bootstrap-admin-password');
const administrator = await service.login({ employeeId: '0000', password: 'bootstrap-admin-password' });

async function account(employeeId: string, displayName: string) {
  const created = await service.createUser(administrator.principal, { employeeId, displayName, role: 'employee' });
  const login = await service.login({ employeeId, password: created.credential });
  await service.changeOwnPassword(login.principal, created.credential, `${employeeId}-bootstrap-password`);
  const authenticated = await service.login({ employeeId, password: `${employeeId}-bootstrap-password` });
  return {
    principal: authenticated.principal,
    cookie: sessionCookie(authenticated.token).split(';', 1)[0],
  };
}

const alice = await account('0001', '甲');
const bob = await account('0002', '乙');
db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('provider-image', '测试图片', '', 'test-key', 'gpt-image-2')").run();
db.prepare(`INSERT INTO video_providers
  (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel)
  VALUES ('provider-video', '测试视频', 'kling', '', '', '', 'kling-v1')`).run();
db.prepare(`INSERT INTO video_prompt_templates (id, name, description, prompt, isBuiltin)
  VALUES ('template-1', '测试运镜', '', '缓慢推进', 0)`).run();

for (const [id, name] of [
  ['project-a', '项目甲'],
  ['project-b', '项目乙'],
  ['project-deleted', '已删项目'],
] as const) {
  db.prepare('INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, 'provider-image', 'gpt-image-2', '');
}
registerRootScope(db, { resourceType: 'project', resourceId: 'project-a', ownerUserId: alice.principal.userId });
registerRootScope(db, { resourceType: 'project', resourceId: 'project-b', ownerUserId: bob.principal.userId });
registerRootScope(db, { resourceType: 'project', resourceId: 'project-deleted', ownerUserId: alice.principal.userId });

const imageRows = [
  ['input-a1', 'project-a', 'input', 'a1.png'],
  ['output-a1', 'project-a', 'output', 'a1-out.png'],
  ['input-a2', 'project-a', 'input', 'a2.png'],
  ['output-a2', 'project-a', 'output', 'a2-out.png'],
  ['input-free', 'project-a', 'input', 'free.png'],
  ['input-deleted', 'project-a', 'input', 'deleted.png'],
  ['input-b1', 'project-b', 'input', 'b1.png'],
] as const;
for (const [id, projectId, role, filename] of imageRows) {
  db.prepare('INSERT INTO image_assets (id, projectId, role, filename, path) VALUES (?, ?, ?, ?, ?)')
    .run(id, projectId, role, filename, path.join(fixtureRoot, 'storage', filename));
}
db.prepare(`INSERT INTO scene_references (id, projectId, imageAssetId, name, status, createdAt)
  VALUES ('scene-a', 'project-a', 'input-a1', '客厅', 'active', '2026-01-01')`).run();

const shotSetRows = [
  ['set-first', 'project-a', '首组', 'scene-a', 'draft', '2026-01-02', 'storyboard'],
  ['set-second', 'project-a', '次组', null, 'draft', '2026-01-01', 'storyboard'],
  ['set-free', 'project-a', '自由素材工位', null, 'draft', '2026-03-01', 'free'],
  ['set-deleted', 'project-a', '已删组', null, 'draft', '2026-04-01', 'storyboard'],
  ['set-other', 'project-b', '他人组', null, 'draft', '2026-05-01', 'storyboard'],
] as const;
for (const [id, projectId, name, sceneReferenceId, status, createdAt, kind] of shotSetRows) {
  db.prepare(`INSERT INTO shot_sets (id, projectId, name, sceneReferenceId, status, createdAt, kind)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, name, sceneReferenceId, status, createdAt, kind);
}
for (const [id, projectId] of [
  ['set-first', 'project-a'],
  ['set-second', 'project-a'],
  ['set-free', 'project-a'],
  ['set-deleted', 'project-a'],
  ['set-other', 'project-b'],
] as const) {
  registerInheritedScope(db, {
    resourceType: 'shot_set',
    resourceId: id,
    parent: { resourceType: 'project', resourceId: projectId },
  });
}

db.prepare(`INSERT INTO jobs
  (id, projectId, inputImageId, providerId, model, prompt, status, size, quality, outputImageId)
  VALUES ('job-shot-1', 'project-a', 'input-a1', 'provider-image', 'gpt-image-2', '首帧', 'succeeded', '1024x1024', 'standard', 'output-a1')`).run();
db.prepare(`INSERT INTO jobs
  (id, projectId, inputImageId, providerId, model, prompt, status, size, quality, outputImageId)
  VALUES ('job-shot-2', 'project-a', 'input-a2', 'provider-image', 'gpt-image-2', '次帧', 'succeeded', '1024x1024', 'standard', 'output-a2')`).run();
db.prepare(`INSERT INTO shots
  (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId, latestJobId, reviewMark, createdAt)
  VALUES ('shot-1', 'set-first', 1, 'input-a1', 'output-a1', 'job-shot-1', 'available', '2026-01-02')`).run();
db.prepare(`INSERT INTO shots
  (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId, latestJobId, reviewMark, createdAt)
  VALUES ('shot-2', 'set-first', 2, 'input-a2', 'output-a2', 'job-shot-2', '', '2026-01-02')`).run();
db.prepare(`INSERT INTO shots
  (id, shotSetId, indexNum, sourceImageId, createdAt)
  VALUES ('shot-second', 'set-second', 1, 'input-a1', '2026-01-01')`).run();
db.prepare(`INSERT INTO shots
  (id, shotSetId, indexNum, sourceImageId, createdAt)
  VALUES ('shot-free', 'set-free', 1, 'input-free', '2026-03-01')`).run();
db.prepare(`INSERT INTO shot_result_candidates (id, shotId, jobId, imageAssetId, createdAt)
  VALUES ('candidate-1', 'shot-1', 'job-shot-1', 'output-a1', '2026-01-02')`).run();
db.prepare(`INSERT INTO video_reference_assets
  (id, projectId, kind, filename, path, mimeType, byteSize)
  VALUES ('video-ref-1', 'project-a', 'image', 'reference.png', ?, 'image/png', 10)`).run(path.join(fixtureRoot, 'storage', 'reference.png'));
db.prepare(`INSERT INTO video_jobs
  (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, templateId, prompt, status)
  VALUES ('video-job-1', 'project-a', 'set-first', 'shot-1', 'input-a1', 'provider-video', 'kling-v1', 'template-1', '推进', 'succeeded')`).run();
db.prepare(`INSERT INTO video_job_references (jobId, orderIndex, assetId)
  VALUES ('video-job-1', 0, 'video-ref-1')`).run();

db.prepare(`INSERT INTO script_studio_source_sets
  (id, projectId, contentFingerprint, imageAssetIdsJson, createdAt)
  VALUES ('source-a', 'project-a', 'source-fingerprint', '["input-a1"]', '2026-01-01')`).run();
db.prepare(`INSERT INTO script_studio_libraries
  (id, projectId, currentRevisionId, createdAt, updatedAt)
  VALUES ('library-a', 'project-a', 'library-rev-a', '2026-01-01', '2026-01-01')`).run();
db.prepare(`INSERT INTO script_studio_library_revisions
  (id, libraryId, revisionNumber, sourceSetId, sourceFingerprint, productName, category, brand,
   extractProviderId, extractModel, promptContractVersion, origin, createdAt)
  VALUES ('library-rev-a', 'library-a', 1, 'source-a', 'source-fingerprint', '测试商品', '家具', '品牌',
    'script-provider', 'fixture', 1, 'ai_generate', '2026-01-01')`).run();
db.prepare(`INSERT INTO script_studio_selling_points
  (id, revisionId, seq, title, factText, pointType, evidenceQuote, sourcePageIndex, tileRefsJson,
   modelConfidence, riskLevel, evidenceGate, usable, disabledByUser)
  VALUES ('point-a', 'library-rev-a', 1, '卖点一', '真实细节', 'material', '原文', 0, '[]',
    'high', 'low', 'passed', 1, 0)`).run();
db.prepare(`INSERT INTO project_scripts
  (id, projectId, shotSetId, currentRevisionId, createdAt, updatedAt)
  VALUES ('script-a', 'project-a', 'set-first', 'script-rev-a', '2026-01-01', '2026-01-01')`).run();
db.prepare(`INSERT INTO project_script_revisions
  (id, scriptId, revisionNumber, origin, contentJson, targetDurationSec, createdAt)
  VALUES ('script-rev-a', 'script-a', 1, 'ai_generate', '{"segments":[]}', 15, '2026-01-01')`).run();
db.prepare(`INSERT INTO script_studio_tasks
  (id, projectId, requestKey, mode, sourceSetId, libraryRevisionId, inputSnapshotJson,
   requestedCount, status, currentStage, attemptCount, createdAt, updatedAt)
  VALUES ('script-task-a', 'project-a', 'request-a', 'reuse', 'source-a', 'library-rev-a', '{"productionMode":"standard"}',
    3, 'succeeded', 'done', 1, '2026-01-01', '2026-01-01')`).run();
registerInheritedScope(db, {
  resourceType: 'project_script',
  resourceId: 'script-a',
  parent: { resourceType: 'project', resourceId: 'project-a' },
});
registerInheritedScope(db, {
  resourceType: 'project_script_revision',
  resourceId: 'script-rev-a',
  parent: { resourceType: 'project_script', resourceId: 'script-a' },
});
softDeleteResource(db, alice.principal, { resourceType: 'shot_set', resourceId: 'set-deleted' });
softDeleteResource(db, alice.principal, { resourceType: 'project', resourceId: 'project-deleted' });

const shotSetsRoute = await import('../app/api/projects/[id]/shot-sets/route.ts');
const shotSetDetailRoute = await import('../app/api/shot-sets/[id]/route.ts');
const shotSetVideoJobsRoute = await import('../app/api/shot-sets/[id]/video-jobs/route.ts');
const scriptsRoute = await import('../app/api/projects/[id]/script-studio/scripts/route.ts');
const libraryRoute = await import('../app/api/projects/[id]/script-studio/library/route.ts');
const tasksRoute = await import('../app/api/projects/[id]/script-studio/tasks/route.ts');
const workspaceRoute = await import('../app/api/projects/[id]/script-studio/workspace/route.ts');

function request(apiPath: string, cookie = alice.cookie): NextRequest {
  return new NextRequest(`https://studio.example.test${apiPath}`, {
    headers: { Cookie: cookie },
  });
}

async function json(response: Response) {
  const body = await response.json();
  assert.ok(response.ok, JSON.stringify(body));
  return body;
}

async function readProjectRoute(
  route: { GET: (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response> },
  projectId: string,
  suffix = '',
  cookie = alice.cookie,
) {
  const response = await route.GET(
    request(`/api/projects/${projectId}/shot-sets${suffix}`, cookie),
    { params: Promise.resolve({ id: projectId }) },
  );
  return { response, body: await response.json() };
}

async function readShotSetRoute(
  route: { GET: (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response> },
  shotSetId: string,
  suffix = '',
) {
  const response = await route.GET(
    request(`/api/shot-sets/${shotSetId}${suffix}`),
    { params: Promise.resolve({ id: shotSetId }) },
  );
  return { response, body: await response.json() };
}

async function countedRead<T>(operation: () => Promise<T>) {
  const original = globalThis.setImmediate;
  let turns = 0;
  globalThis.setImmediate = ((callback: (...args: never[]) => void, ...args: never[]) => {
    turns += 1;
    return original(callback, ...args);
  }) as unknown as typeof setImmediate;
  try {
    const value = await operation();
    return { value, turns };
  } finally {
    globalThis.setImmediate = original;
  }
}

try {
  const defaultSets = (await readProjectRoute(shotSetsRoute, 'project-a')).body;
  const firstDetail = await countedRead(() => readProjectRoute(shotSetsRoute, 'project-a', '?include=first-detail'));
  assert.ok(firstDetail.value.response.ok);
  assert.equal(firstDetail.turns, 1, 'first-detail is admitted through one read turn');
  assert.deepEqual(firstDetail.value.body.sets, defaultSets);
  assert.equal(firstDetail.value.body.initialSetId, 'set-first');
  const firstDetailIndependent = await readShotSetRoute(shotSetDetailRoute, 'set-first');
  assert.ok(firstDetailIndependent.response.ok);
  assert.deepEqual(firstDetail.value.body.initialDetail, firstDetailIndependent.body);

  const videoInitial = await countedRead(() => readProjectRoute(
    shotSetsRoute,
    'project-a',
    '?include=video-initial&preferredSetId=set-second',
  ));
  assert.ok(videoInitial.value.response.ok);
  assert.equal(videoInitial.turns, 1, 'video-initial is admitted through one read turn');
  assert.deepEqual(videoInitial.value.body.sets, defaultSets);
  assert.equal(videoInitial.value.body.initialSetId, 'set-second');
  assert.deepEqual(videoInitial.value.body.initialShots, (await readShotSetRoute(shotSetDetailRoute, 'set-second', '?view=video')).body.shots);
  assert.deepEqual(videoInitial.value.body.initialVideoJobs, (await readShotSetRoute(shotSetVideoJobsRoute, 'set-second')).body.jobs);

  const videoFallback = await readProjectRoute(
    shotSetsRoute,
    'project-a',
    '?include=video-initial&preferredSetId=set-deleted',
  );
  assert.ok(videoFallback.response.ok);
  assert.equal(videoFallback.body.initialSetId, 'set-first', 'deleted preferred sets fall back to the first storyboard set');

  for (const suffix of ['?include=first-detail', '?include=video-initial&preferredSetId=set-second']) {
    const crossEmployee = await readProjectRoute(shotSetsRoute, 'project-a', suffix, bob.cookie);
    assert.ok([403, 404].includes(crossEmployee.response.status), `cross-employee ${suffix} is forbidden`);
    const deletedProject = await readProjectRoute(shotSetsRoute, 'project-deleted', suffix);
    assert.equal(deletedProject.response.status, 404);
  }

  const scripts = await json(await scriptsRoute.GET(
    request('/api/projects/project-a/script-studio/scripts?limit=100'),
    { params: Promise.resolve({ id: 'project-a' }) },
  ));
  const library = await json(await libraryRoute.GET(
    request('/api/projects/project-a/script-studio/library'),
    { params: Promise.resolve({ id: 'project-a' }) },
  ));
  const tasks = await json(await tasksRoute.GET(
    request('/api/projects/project-a/script-studio/tasks?limit=10'),
    { params: Promise.resolve({ id: 'project-a' }) },
  ));
  const workspace = await countedRead(async () => {
    const response = await workspaceRoute.GET(
      request('/api/projects/project-a/script-studio/workspace'),
      { params: Promise.resolve({ id: 'project-a' }) },
    );
    return { response, body: await response.json() };
  });
  assert.ok(workspace.value.response.ok);
  assert.equal(workspace.turns, 1, 'script workspace is admitted through one read turn');
  assert.equal(workspace.value.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(workspace.value.body.scripts, scripts.scripts);
  assert.deepEqual(workspace.value.body.library, library.current ?? null);
  assert.deepEqual(workspace.value.body.tasks, tasks.tasks);

  const crossEmployeeWorkspace = await workspaceRoute.GET(
    request('/api/projects/project-a/script-studio/workspace', bob.cookie),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  assert.ok([403, 404].includes(crossEmployeeWorkspace.status));
  const deletedWorkspace = await workspaceRoute.GET(
    request('/api/projects/project-deleted/script-studio/workspace'),
    { params: Promise.resolve({ id: 'project-deleted' }) },
  );
  assert.equal(deletedWorkspace.status, 404);
} finally {
  closeDb();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

console.log('project-step-bootstrap-merge: cache, aggregate equivalence, and authorization passed');
