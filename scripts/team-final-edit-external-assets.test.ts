import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-final-edit-external-'));
const previousEnv = { ...process.env };
Object.assign(process.env, {
  CREATIVE_STUDIO_DATA_ROOT: root,
  CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
  CREATIVE_STUDIO_PORT: '3300',
  CREATIVE_STUDIO_DEPLOYMENT_ID: 'deployment-team-final-edit-external',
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
  registerRootScope,
  registerInheritedScope,
  assertScopeConsistency,
  createTeamAccessContext,
} = await import('../lib/team-service/resource-scopes.ts');
const { runWithAccessContext, registerManagedFile } = await import('../lib/media-core/access-context.ts');
const { initFinalEditSchema } = await import('../lib/final-edit/schema.ts');
const { getFinalEditWorkspace } = await import('../lib/final-edit/runtime.ts');
const { runFfmpeg } = await import('../lib/ffmpeg.ts');

ensureServerDeploymentMarker({
  mode: 'server', dataRoot: root, hostname: '127.0.0.1', port: 3300,
  deploymentId: 'deployment-team-final-edit-external', trustedOrigin: 'https://studio.example.test',
});

const db = getDb();
initFinalEditSchema(db);
assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(root) })).available, true);

const kdf = new BoundedKdfScheduler({ maxConcurrent: 1, maxQueue: 8 });
const passwordParams = { N: 1024, r: 8, p: 1 };
const initialized = await initializeFirstAdministrator({ db, employeeId: '0000', displayName: '管理员', kdf, passwordParams });
const service = createTeamAuthService({ db, kdf, passwordParams });
setTeamAuthServiceForTests(service);
const adminFirst = await service.login({ employeeId: '0000', password: initialized.credential });
await service.changeOwnPassword(adminFirst.principal, initialized.credential, 'admin-external-test-password');
const adminLogin = await service.login({ employeeId: '0000', password: 'admin-external-test-password' });

const empACreated = await service.createUser(adminLogin.principal, { employeeId: '0001', displayName: '员工甲', role: 'employee' });
const empAFirst = await service.login({ employeeId: '0001', password: empACreated.credential });
await service.changeOwnPassword(empAFirst.principal, empACreated.credential, 'emp-a-external-test-password');
const empALogin = await service.login({ employeeId: '0001', password: 'emp-a-external-test-password' });
const empACookie = sessionCookie(empALogin.token).split(';', 1)[0];

const empBCreated = await service.createUser(adminLogin.principal, { employeeId: '0002', displayName: '员工乙', role: 'employee' });
const empBFirst = await service.login({ employeeId: '0002', password: empBCreated.credential });
await service.changeOwnPassword(empBFirst.principal, empBCreated.credential, 'emp-b-external-test-password');
const empBLogin = await service.login({ employeeId: '0002', password: 'emp-b-external-test-password' });
const empBCookie = sessionCookie(empBLogin.token).split(';', 1)[0];

const now = new Date().toISOString();
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });

async function makeMp4(targetPath: string, color: string): Promise<Buffer> {
  await runFfmpeg([
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x420:r=24:d=2.2`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    '-y', targetPath,
  ], { timeoutMs: 30_000 });
  return fs.readFileSync(targetPath);
}

const sampleDir = path.join(root, 'samples');
fs.mkdirSync(sampleDir, { recursive: true });
const externalABytes = await makeMp4(path.join(sampleDir, 'ending-a.mp4'), 'navy');
const externalBBytes = await makeMp4(path.join(sampleDir, 'ending-b.mp4'), 'darkgreen');
const baseVideoPath = path.join(storageRoot, 'videos', 'video-a.mp4');
const baseVideoBytes = await makeMp4(baseVideoPath, 'maroon');
const baseVideoSha = crypto.createHash('sha256').update(baseVideoBytes).digest('hex');

db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('img-p', 'test', '', '', 'test')").run();
db.prepare("INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel) VALUES ('vid-p', 'test', 'kling', 'B', 'K', 'M', 'test')").run();
db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES ('project-a', '项目甲', 'img-p', 'test', '')").run();
db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('img-a', 'project-a', 'input', 'a.png', 'a.png')").run();
db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('set-a', 'project-a', '分镜组A')").run();
db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('set-b', 'project-a', '分镜组B')").run();
db.prepare("INSERT INTO shots (id, shotSetId, indexNum, sourceImageId) VALUES ('shot-a', 'set-a', 1, 'img-a')").run();
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, prompt, status, localVideoPath, durationSec, createdAt)
  VALUES ('video-a', 'project-a', 'set-a', 'shot-a', 'img-a', 'vid-p', 'test', '', 'succeeded', ?, 2, ?)
`).run(baseVideoPath, now);
db.prepare(`
  INSERT INTO final_edit_asset_analysis (
    videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status,
    generatedJson, manualOverrideJson, mediaJson, updatedAt
  ) VALUES ('video-a', 'set-a', ?, 'vision', 'test', '1', 'succeeded', '{}', '{}', ?, ?)
`).run(baseVideoSha, JSON.stringify({ durationUs: 2_200_000, videoDurationUs: 2_200_000, width: 320, height: 420 }), now);

registerRootScope(db, { resourceType: 'project', resourceId: 'project-a', ownerUserId: empALogin.principal.userId });
registerInheritedScope(db, { resourceType: 'image', resourceId: 'img-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
registerInheritedScope(db, { resourceType: 'shot_set', resourceId: 'set-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
registerInheritedScope(db, { resourceType: 'shot_set', resourceId: 'set-b', parent: { resourceType: 'project', resourceId: 'project-a' } });
registerInheritedScope(db, { resourceType: 'shot', resourceId: 'shot-a', parent: { resourceType: 'shot_set', resourceId: 'set-a' } });
registerInheritedScope(db, { resourceType: 'video_job', resourceId: 'video-a', parent: { resourceType: 'project', resourceId: 'project-a' } });
runWithAccessContext(createTeamAccessContext({ db, principal: empALogin.principal }), () => {
  registerManagedFile({
    absolutePath: baseVideoPath,
    mimeType: 'video/mp4',
    references: [{ resourceType: 'video_job', resourceId: 'video-a', role: 'output' }],
  });
});

const timelineJson = JSON.stringify({
  fps: 24,
  introFrames: 20,
  bodyFrames: 96,
  allowGaps: true,
  clips: [
    {
      id: 'clip-1',
      videoJobId: 'video-a',
      sourceFingerprint: baseVideoSha,
      sourceInFrame: 0,
      sourceOutFrame: 48,
      timelineInFrame: 0,
      timelineOutFrame: 48,
      boundSegmentId: null,
      framing: { scale: 1, offsetX: 0, offsetY: 0 },
    },
  ],
});
db.prepare(`
  INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
    narrationConfigJson, narrationDurationUs, subtitleStateJson, coverTitleJson, textStylesJson,
    status, phase, revision, createdAt, updatedAt
  ) VALUES ('group-a', 'project-a', 'draft-a', 'set-a', '{}', 'hash-a', '{}', 4000000, '[]', '{}', '{}', 'ready', 'done', 1, ?, ?)
`).run(now, now);
db.prepare(`
  INSERT INTO final_edit_variants (
    id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, issuesJson, overlapJson,
    revision, createdAt, updatedAt
  ) VALUES ('variant-a', 'group-a', 1, '3x4', ?, '{}', '{}', '[]', '{}', 1, ?, ?)
`).run(timelineJson, now, now);
registerInheritedScope(db, { resourceType: 'final_group', resourceId: 'group-a', parent: { resourceType: 'shot_set', resourceId: 'set-a' } });
registerInheritedScope(db, { resourceType: 'final_variant', resourceId: 'variant-a', parent: { resourceType: 'final_group', resourceId: 'group-a' } });

// Second employee's isolated project + variant for cross-user test.
db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES ('project-b', '项目乙', 'img-p', 'test', '')").run();
db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES ('set-c', 'project-b', '分镜组C')").run();
db.prepare(`
  INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
    narrationConfigJson, narrationDurationUs, subtitleStateJson, coverTitleJson, textStylesJson,
    status, phase, revision, createdAt, updatedAt
  ) VALUES ('group-b', 'project-b', 'draft-b', 'set-c', '{}', 'hash-b', '{}', 4000000, '[]', '{}', '{}', 'ready', 'done', 1, ?, ?)
`).run(now, now);
db.prepare(`
  INSERT INTO final_edit_variants (
    id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, issuesJson, overlapJson,
    revision, createdAt, updatedAt
  ) VALUES ('variant-b', 'group-b', 1, '3x4', '{"fps":24,"introFrames":20,"bodyFrames":96,"allowGaps":true,"clips":[]}', '{}', '{}', '[]', '{}', 1, ?, ?)
`).run(now, now);
registerRootScope(db, { resourceType: 'project', resourceId: 'project-b', ownerUserId: empBLogin.principal.userId });
registerInheritedScope(db, { resourceType: 'shot_set', resourceId: 'set-c', parent: { resourceType: 'project', resourceId: 'project-b' } });
registerInheritedScope(db, { resourceType: 'final_group', resourceId: 'group-b', parent: { resourceType: 'shot_set', resourceId: 'set-c' } });
registerInheritedScope(db, { resourceType: 'final_variant', resourceId: 'variant-b', parent: { resourceType: 'final_group', resourceId: 'group-b' } });

const externalAssetsRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/external-assets/route.ts');
const externalThumbRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/external-assets/[assetId]/thumbnail/route.ts');
const variantRoute = await import('../app/api/final-edit-variants/[id]/route.ts');

function writeRequest(url: string, cookie: string, init: RequestInit): Request {
  const headers = new Headers(init.headers);
  headers.set('Cookie', `${cookie}; __Host-team_csrf=csrf-ext-test`);
  headers.set('Origin', 'https://studio.example.test');
  headers.set('x-csrf-token', 'csrf-ext-test');
  return new Request(url, { ...init, headers });
}

async function importExternalAsset(shotSetId: string, bytes: Buffer, filename: string, principal: typeof empALogin.principal) {
  const temporaryDirectory = fs.mkdtempSync(path.join(root, 'external-direct-'));
  const temporaryPath = path.join(temporaryDirectory, filename);
  fs.writeFileSync(temporaryPath, bytes);
  try {
    return await runWithAccessContext(createTeamAccessContext({ db, principal }), () => (
      getFinalEditWorkspace().importShotSetExternalAssets({
        projectId: 'project-a',
        shotSetId,
        files: [{ filename, mimeType: 'video/mp4', temporaryPath, size: bytes.length }],
      })
    ));
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

try {
  // 1. Team mode disables the whole-package multipart POST before parsing the body.
  const formA = new FormData();
  formA.append('files', new File([new Uint8Array(externalABytes)], '落版视频.mp4', { type: 'video/mp4' }));
  const importResA = await externalAssetsRoute.POST(
    writeRequest('https://studio.example.test/api/projects/project-a/final-edit/shot-sets/set-a/external-assets', empACookie, {
      method: 'POST',
      body: formA,
    }),
    { params: Promise.resolve({ id: 'project-a', shotSetId: 'set-a' }) },
  );
  assert.equal(importResA.status, 404, await importResA.clone().text());
  assert.deepEqual(await importResA.json(), {
    error: 'not_found',
    message: '入口不存在，请使用受控传输。',
    transferEndpoint: '/api/team/uploads',
  });
  const importedA = await importExternalAsset('set-a', externalABytes, '落版视频.mp4', empALogin.principal);
  assert.deepEqual(importedA.errors, []);
  assert.equal(importedA.assets.length, 1);
  assert.equal(importedA.assets[0].status, 'ready');
  assert.ok(importedA.assets[0].thumbnailUrl);

  const assetIdA = importedA.assets[0].id;
  const externalShaA = crypto.createHash('sha256').update(externalABytes).digest('hex');
  const listRes = await externalAssetsRoute.GET(
    new Request('https://studio.example.test/api/projects/project-a/final-edit/shot-sets/set-a/external-assets', {
      headers: { Cookie: empACookie },
    }),
    { params: Promise.resolve({ id: 'project-a', shotSetId: 'set-a' }) },
  );
  assert.equal(listRes.status, 200, '停用整包 POST 不得影响 GET');
  assert.deepEqual(((await listRes.json()) as { assets: Array<{ id: string }> }).assets.map((asset) => asset.id), [assetIdA]);

  // Verify thumbnail endpoint works under Team mode authorization.
  const thumbRes = await externalThumbRoute.GET(
    new Request(`https://studio.example.test/api/projects/project-a/final-edit/shot-sets/set-a/external-assets/${assetIdA}/thumbnail`, {
      headers: { Cookie: empACookie },
    }),
    { params: Promise.resolve({ id: 'project-a', shotSetId: 'set-a', assetId: assetIdA }) },
  );
  assert.equal(thumbRes.status, 200, await thumbRes.clone().text());
  assertScopeConsistency(db, 'final_external_asset', assetIdA);

  // 2. Inserting external asset into timeline gap must pass withTeamRoute authorization.
  const insertRes = await variantRoute.PATCH(
    writeRequest('https://studio.example.test/api/final-edit-variants/variant-a', empACookie, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        type: 'insert_clip',
        videoJobId: `external-asset-${assetIdA}`,
        sourceFingerprint: externalShaA,
        sourceInFrame: 0,
        sourceOutFrame: 36,
        timelineInFrame: 48,
        timelineOutFrame: 84,
      }),
    }),
    { params: Promise.resolve({ id: 'variant-a' }) },
  );
  assert.equal(insertRes.status, 200, `团队版插入外部素材到时间轴失败: ${await insertRes.clone().text()}`);
  const insertedBody = await insertRes.json() as { view: { revision: number; timeline: { clips: Array<{ id: string; videoJobId: string }> } } };
  assert.equal(insertedBody.view.revision, 2);
  assert.ok(insertedBody.view.timeline.clips.some((clip) => clip.videoJobId === `external-asset-${assetIdA}`), '外部素材应成功插入时间轴');

  // 3. Replacing an existing clip with the external asset must also succeed.
  const replaceRes = await variantRoute.PATCH(
    writeRequest('https://studio.example.test/api/final-edit-variants/variant-a', empACookie, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 2,
        type: 'replace_clip',
        clipId: 'clip-1',
        videoJobId: `external-asset-${assetIdA}`,
        sourceFingerprint: externalShaA,
        sourceInFrame: 0,
        sourceOutFrame: 36,
      }),
    }),
    { params: Promise.resolve({ id: 'variant-a' }) },
  );
  assert.equal(replaceRes.status, 200, `团队版用外部素材替换片段失败: ${await replaceRes.clone().text()}`);
  const replacedBody = await replaceRes.json() as { view: { revision: number; timeline: { clips: Array<{ id: string; videoJobId: string }> } } };
  assert.equal(replacedBody.view.timeline.clips.find((clip) => clip.id === 'clip-1')?.videoJobId, `external-asset-${assetIdA}`);

  // 4. Cross-shot-set isolation: external asset imported into set-b cannot be inserted into variant-a (set-a).
  const importedB = await importExternalAsset('set-b', externalBBytes, '其他组落版.mp4', empALogin.principal);
  assert.deepEqual(importedB.errors, []);
  const assetIdB = importedB.assets[0].id;
  const externalShaB = crypto.createHash('sha256').update(externalBBytes).digest('hex');

  const crossSetRes = await variantRoute.PATCH(
    writeRequest('https://studio.example.test/api/final-edit-variants/variant-a', empACookie, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 3,
        type: 'replace_clip',
        clipId: 'clip-1',
        videoJobId: `external-asset-${assetIdB}`,
        sourceFingerprint: externalShaB,
        sourceInFrame: 0,
        sourceOutFrame: 24,
      }),
    }),
    { params: Promise.resolve({ id: 'variant-a' }) },
  );
  assert.equal(crossSetRes.status, 403, '跨分镜组引用外部素材必须被团队路由层拦截');

  // 5. Cross-user isolation: employee B cannot insert employee A's external asset into employee B's variant.
  const crossUserRes = await variantRoute.PATCH(
    writeRequest('https://studio.example.test/api/final-edit-variants/variant-b', empBCookie, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        type: 'insert_clip',
        videoJobId: `external-asset-${assetIdA}`,
        sourceFingerprint: externalShaA,
        sourceInFrame: 0,
        sourceOutFrame: 24,
        timelineInFrame: 0,
        timelineOutFrame: 24,
      }),
    }),
    { params: Promise.resolve({ id: 'variant-b' }) },
  );
  assert.ok(crossUserRes.status === 403 || crossUserRes.status === 404, `跨成员引用外部素材必须被拒绝，实际 ${crossUserRes.status}`);

  console.log('PASS: team-mode external asset first-time import and timeline insert/replace with isolation');
} finally {
  setTeamAuthServiceForTests(null);
  closeDb();
  for (const key of Object.keys(process.env)) {
    if (!(key in previousEnv)) delete process.env[key];
  }
  Object.assign(process.env, previousEnv);
  fs.rmSync(root, { recursive: true, force: true });
}
