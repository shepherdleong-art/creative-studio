import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server.js';
import JSZip from 'jszip';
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-conditional-cache-'));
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
const { materializePreviewVideoFrame } = await import('../lib/final-edit/video-frame.ts');
const { checkBatchProductionReadiness } = await import('../lib/batch-production/readiness.ts');
const { createAsset } = await import('../lib/batch-production/assets.ts');
const { computeFileSha256 } = await import('../lib/batch-production/media-catalog.ts');
const { ensureScriptStudioSchemaReady } = await import('../lib/script-studio/schema.ts');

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
const adminCookie = sessionCookie(adminSession.token).split(';', 1)[0];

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
const shotSetId = 'shot-set-a';
db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('image-provider', 'test', '', '', 'test')").run();
db.prepare("INSERT INTO video_providers (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel) VALUES ('video-provider', 'test', 'jimeng', '', '', '', 'test')").run();
db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, 'test', 'image-provider', 'test', '')").run(projectId);
registerRootScope(db, { ...projectRef, ownerUserId: userA.principal.userId });
db.prepare("INSERT INTO shot_sets (id, projectId, name) VALUES (?, ?, 'test')").run(shotSetId, projectId);
registerInheritedScope(db, { resourceType: 'shot_set', resourceId: shotSetId, parent: projectRef });
const scriptStudioReadiness = await ensureScriptStudioSchemaReady({
  db,
  backupRoot: path.join(root, 'backups', 'script-studio'),
});
assert.ok(['ready', 'current'].includes(scriptStudioReadiness.state), JSON.stringify(scriptStudioReadiness));

const storageRoot = path.join(root, 'storage');
const inputDirectory = path.join(storageRoot, 'inputs');
const videoDirectory = path.join(storageRoot, 'videos');
fs.mkdirSync(inputDirectory, { recursive: true });
fs.mkdirSync(videoDirectory, { recursive: true });
const imagePath = path.join(inputDirectory, 'source.png');
await sharp({ create: { width: 960, height: 720, channels: 3, background: '#d97843' } }).png().toFile(imagePath);
const imageBytes = fs.readFileSync(imagePath);
db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('source-image', ?, 'input', 'source.png', ?)")
  .run(projectId, imagePath);
registerInheritedScope(db, { resourceType: 'image', resourceId: 'source-image', parent: projectRef });
const imageFile = registerReadyTeamFile(db, {
  storageRoot, absolutePath: imagePath, mimeType: 'image/png', ownerUserId: userA.principal.userId,
  references: [{ ...projectRef, role: 'input' }],
});
const templateAssetId = 'template-asset-a';
const templateCatalogId = 'script-catalog-a';
const templateRevisionId = 'script-revision-a';
const templateVisualHookId = 'visual-hook-a';
const templateRelativePath = path.join('script-studio', 'template-assets', 'reference-a.png');
const templateAssetPath = path.join(storageRoot, templateRelativePath);
fs.mkdirSync(path.dirname(templateAssetPath), { recursive: true });
await sharp({ create: { width: 1000, height: 2000, channels: 3, background: '#6d5c9a' } })
  .png().toFile(templateAssetPath);
const templateAssetBytes = fs.readFileSync(templateAssetPath);
const templateAssetSha = createHash('sha256').update(templateAssetBytes).digest('hex');
const scriptAt = new Date('2026-12-01T00:00:00.000Z').toISOString();
db.prepare(`INSERT INTO script_studio_catalogs (id, kind, currentRevisionId, createdAt, updatedAt)
  VALUES (?, 'template', ?, ?, ?)`).run(templateCatalogId, templateRevisionId, scriptAt, scriptAt);
db.prepare(`INSERT INTO script_studio_catalog_revisions (
  id, catalogId, revisionNumber, sourceFilename, sourceSha256, importReportJson, createdAt
) VALUES (?, ?, 1, 'template.xlsx', ?, '{}', ?)`).run(
  templateRevisionId, templateCatalogId, 'a'.repeat(64), scriptAt,
);
db.prepare(`INSERT INTO script_studio_visual_hook_templates (
  id, revisionId, stableKey, playGroup, playName, visualFormula, implementationAdvice,
  applicableProductsJson, hookTagsJson, referenceLinksJson, notes, sourceRow, status
) VALUES (?, ?, 'visual-a', '', 'visual', '', '', '[]', '[]', '[]', '', 1, 'active')`).run(
  templateVisualHookId, templateRevisionId,
);
db.prepare(`INSERT INTO script_studio_template_assets (
  id, revisionId, visualHookId, relativePath, contentSha256, sourceAnchor, width, height, createdAt
) VALUES (?, ?, ?, ?, ?, 'visual-a', 1000, 2000, ?)`).run(
  templateAssetId, templateRevisionId, templateVisualHookId,
  templateRelativePath.split(path.sep).join('/'), templateAssetSha, scriptAt,
);
registerRootScope(db, {
  resourceType: 'script_catalog', resourceId: templateCatalogId, ownerUserId: userA.principal.userId,
});
registerInheritedScope(db, {
  resourceType: 'script_catalog_revision', resourceId: templateRevisionId,
  parent: { resourceType: 'script_catalog', resourceId: templateCatalogId },
});
registerInheritedScope(db, {
  resourceType: 'script_template_asset', resourceId: templateAssetId,
  parent: { resourceType: 'script_catalog_revision', resourceId: templateRevisionId },
});
registerReadyTeamFile(db, {
  storageRoot, absolutePath: templateAssetPath, mimeType: 'image/png',
  ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'script_template_asset', resourceId: templateAssetId, role: 'input' }],
});

const jpegImagePath = path.join(inputDirectory, 'source.jpg');
await sharp(Buffer.from(`
  <svg width="960" height="720" xmlns="http://www.w3.org/2000/svg">
    <rect width="960" height="720" fill="#c9b08f"/>
    <g stroke="#72563d" stroke-width="3" opacity="0.65">
      <path d="M0 55C240 110 620 10 960 80M0 260C300 190 640 320 960 240M0 520C260 450 680 610 960 500"/>
    </g>
    <text x="42" y="675" font-family="sans-serif" font-size="15" fill="#241d18">LINEN 02 / 12mm / 可见纹理样本</text>
  </svg>
`)).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toFile(jpegImagePath);
const jpegImageBytes = fs.readFileSync(jpegImagePath);
db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path, mimeType) VALUES ('jpeg-source-image', ?, 'input', 'source.jpg', ?, 'image/jpeg')")
  .run(projectId, jpegImagePath);
registerInheritedScope(db, { resourceType: 'image', resourceId: 'jpeg-source-image', parent: projectRef });
registerReadyTeamFile(db, {
  storageRoot, absolutePath: jpegImagePath, mimeType: 'image/jpeg', ownerUserId: userA.principal.userId,
  references: [{ ...projectRef, role: 'input' }],
});

const jpegOutputRelative = path.join('outputs', 'jpg-delivery-01.jpg');
const jpegOutputPath = path.join(storageRoot, jpegOutputRelative);
fs.mkdirSync(path.dirname(jpegOutputPath), { recursive: true });
fs.copyFileSync(jpegImagePath, jpegOutputPath);
db.prepare(`INSERT INTO image_assets
  (id, projectId, role, filename, path, mimeType, width, height)
  VALUES ('jpeg-output-image', ?, 'output', 'jpg-delivery-01.jpg', ?, 'image/jpeg', 960, 720)`)
  .run(projectId, jpegOutputPath);
registerInheritedScope(db, { resourceType: 'image', resourceId: 'jpeg-output-image', parent: projectRef });
db.prepare(`INSERT INTO jobs
  (id, projectId, inputImageId, referenceImageIds, providerId, model, prompt, status, outputImageId)
  VALUES ('jpeg-output-job', ?, 'jpeg-source-image', '[]', 'image-provider', 'test', '', 'succeeded', 'jpeg-output-image')`)
  .run(projectId);
registerInheritedScope(db, { resourceType: 'job', resourceId: 'jpeg-output-job', parent: projectRef });
const jpegOutputFile = registerReadyTeamFile(db, {
  storageRoot, absolutePath: jpegOutputPath, mimeType: 'image/jpeg', ownerUserId: userA.principal.userId,
  references: [
    { resourceType: 'image', resourceId: 'jpeg-output-image', role: 'output' },
    { resourceType: 'job', resourceId: 'jpeg-output-job', role: 'output' },
  ],
});

const revokedPath = path.join(inputDirectory, 'revoked.png');
await sharp({ create: { width: 320, height: 240, channels: 3, background: '#4f7d55' } }).png().toFile(revokedPath);
const revokedFile = registerReadyTeamFile(db, {
  storageRoot, absolutePath: revokedPath, mimeType: 'image/png', ownerUserId: userA.principal.userId,
  references: [{ ...projectRef, role: 'input' }],
});

const videoPath = path.join(videoDirectory, 'video-a.mp4');
await runFfmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=duration=1.2:size=320x240:rate=24',
  '-pix_fmt', 'yuv420p', '-y', videoPath,
], { timeoutMs: 20_000 });
const videoFingerprint = createHash('sha256').update(fs.readFileSync(videoPath)).digest('hex');
db.prepare(`INSERT INTO video_jobs (
  id, projectId, shotSetId, sourceImageId, providerId, model, prompt, status, localVideoPath
) VALUES ('video-a', ?, ?, 'source-image', 'video-provider', 'test', '', 'succeeded', 'videos/video-a.mp4')`)
  .run(projectId, shotSetId);
registerInheritedScope(db, { resourceType: 'video_job', resourceId: 'video-a', parent: projectRef });
registerReadyTeamFile(db, {
  storageRoot, absolutePath: videoPath, mimeType: 'video/mp4', ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'video_job', resourceId: 'video-a', role: 'output' }],
});

const groupId = 'group-a';
db.prepare(`INSERT INTO final_edit_groups (
  id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
  narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt
) VALUES (?, ?, 'script-a', ?, '{}', 'narration-a', '{}', '{}', '{}', 'ready', 'ready', 0,
  '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`)
  .run(groupId, projectId, shotSetId);
registerInheritedScope(db, {
  resourceType: 'final_group', resourceId: groupId,
  parent: { resourceType: 'shot_set', resourceId: shotSetId },
});
db.prepare(`INSERT INTO final_edit_asset_analysis (
  videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion,
  status, mediaJson, generatedJson, updatedAt
) VALUES ('video-a', ?, ?, 'test', 'test', '2', 'succeeded', ?, ?, '2026-12-01T00:00:00.000Z')`)
  .run(shotSetId, videoFingerprint,
    JSON.stringify({ durationUs: 1_200_000, fps: 24, width: 320, height: 240 }),
    JSON.stringify({ coverFrameTimesUs: [0, 500_000] }));

const externalId = 'external-a';
const externalThumbnailRelative = path.join(
  'final-edits', 'previews', 'external-assets', projectId, shotSetId, 'external-a.jpg',
);
const externalThumbnailPath = path.join(storageRoot, externalThumbnailRelative);
fs.mkdirSync(path.dirname(externalThumbnailPath), { recursive: true });
await sharp({ create: { width: 320, height: 240, channels: 3, background: '#4a6485' } }).jpeg().toFile(externalThumbnailPath);
db.prepare(`INSERT INTO final_edit_external_assets (
  id, projectId, shotSetId, originalFilename, relativePath, thumbnailRelativePath,
  mimeType, mediaKind, durationUs, width, height, fileFingerprint, status, createdAt
) VALUES (?, ?, ?, 'external.mp4', ?, ?, 'video/mp4', 'video', 1200000, 320, 240, ?, 'ready',
  '2026-12-01T00:00:00.000Z')`)
  .run(externalId, projectId, shotSetId, videoPath, externalThumbnailRelative, videoFingerprint);
registerInheritedScope(db, {
  resourceType: 'final_external_asset', resourceId: externalId,
  parent: { resourceType: 'shot_set', resourceId: shotSetId },
});
registerReadyTeamFile(db, {
  storageRoot, absolutePath: externalThumbnailPath, mimeType: 'image/jpeg',
  ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'final_external_asset', resourceId: externalId, role: 'derivative' }],
});

const batchReadiness = await checkBatchProductionReadiness({
  db, ...schemaUpgradeRuntimePaths(root),
});
assert.equal(batchReadiness.available, true, JSON.stringify(batchReadiness));
const batchVideoPath = path.join(videoDirectory, 'batch-source.mp4');
await runFfmpeg([
  '-f', 'lavfi', '-i', 'color=c=green:duration=0.5:size=160x120:rate=12',
  '-pix_fmt', 'yuv420p', '-y', batchVideoPath,
], { timeoutMs: 20_000 });
const batchFingerprint = await computeFileSha256(batchVideoPath);
const contextA = createTeamAccessContext({ db, principal: userA.principal });
const duplicateVideoPath = path.join(videoDirectory, 'video-a-copy.mp4');
fs.copyFileSync(videoPath, duplicateVideoPath);
registerReadyTeamFile(db, {
  storageRoot, absolutePath: duplicateVideoPath, mimeType: 'video/mp4', ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'video_job', resourceId: 'video-a', role: 'output' }],
});
const originalFrame = await runWithAccessContext(contextA, () => materializePreviewVideoFrame({
  storageRoot,
  sourcePath: videoPath,
  sourceFingerprint: videoFingerprint,
  frameBucket: 0,
  maxEdge: 480,
}));
const duplicateFrame = await runWithAccessContext(contextA, () => materializePreviewVideoFrame({
  storageRoot,
  sourcePath: duplicateVideoPath,
  sourceFingerprint: videoFingerprint,
  frameBucket: 0,
  maxEdge: 480,
}));
assert.notEqual(originalFrame.absolutePath, duplicateFrame.absolutePath,
  'identical content under distinct managed file identities keeps separate preview cache identities');
assert.equal(db.prepare("SELECT COUNT(*) FROM team_files WHERE relativePath LIKE '.preview-thumbnails/%'").pluck().get(), 0,
  'ephemeral previews inherit source authorization without creating backup inventory rows');
const batchAssetId = runWithAccessContext(contextA, () => createAsset(db, {
  projectId,
  sourceKind: 'managed',
  locationJson: { kind: 'managed', relativePath: 'storage/videos/batch-source.mp4' },
  contentFingerprint: `sha256:${batchFingerprint}`,
  mediaKind: 'video',
}));
db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
  VALUES ('batch-source-row', ?, 'managed', ?, 'healthy', ?)`)
  .run(batchAssetId, JSON.stringify({ kind: 'managed', relativePath: 'storage/videos/batch-source.mp4' }),
    '2026-12-01T00:00:00.000Z');
const batchManagedFile = registerReadyTeamFile(db, {
  storageRoot, absolutePath: batchVideoPath, mimeType: 'video/mp4', ownerUserId: userA.principal.userId,
  references: [{ resourceType: 'batch_asset', resourceId: batchAssetId, role: 'input' }],
});

// 一键成片卡片缩略图：F01 原片直接复用 video-a。
const { getOneClickFilmReadiness } = await import('../lib/one-click-film/runtime-readiness.ts');
const { getOrCreateRun } = await import('../lib/one-click-film/store.ts');
assert.equal((await getOneClickFilmReadiness()).available, true);
const filmRun = runWithAccessContext(contextA, () => getOrCreateRun(db, projectId));
const filmTime = '2026-12-01T00:00:00.000Z';
db.prepare(`INSERT INTO one_click_film_entries
  (id, runId, projectId, ordinal, code, structure, structureSource, soundMode, status, promptAspectRatio, analysisId,
   productNameSnapshot, createdAt, updatedAt)
  VALUES ('film-entry-a', ?, ?, 1, 'F01', 'scene', 'auto', 'none', 'confirmed', '4:3', 'analysis', '云朵床', ?, ?)`)
  .run(filmRun.id, projectId, filmTime, filmTime);
db.prepare(`INSERT INTO one_click_film_video_jobs
  (id, runId, projectId, entryId, entryCode, requestKey, shotSetId, shotId, videoJobId, status, createdAt, updatedAt)
  VALUES ('film-job-a', ?, ?, 'film-entry-a', 'F01', 'film-request-a', ?, 'film-shot-a', 'video-a', 'succeeded', ?, ?)`)
  .run(filmRun.id, projectId, shotSetId, filmTime, filmTime);
db.prepare(`INSERT INTO one_click_film_reviews (id, runId, videoJobId, entryId, entryCode, durationUs, createdAt, updatedAt)
  VALUES ('film-review-a', ?, 'film-job-a', 'film-entry-a', 'F01', 1200000, ?, ?)`)
  .run(filmRun.id, filmTime, filmTime);

const { TEAM_ROUTE_POLICIES } = await import('../lib/team-service/route-policy.ts');
const expectedRevalidate = new Set([
  '/api/batch-production/preview/[assetId] GET',
  '/api/batch-production/assets/[assetId]/preview GET',
  '/api/videos/[...path] GET',
  '/api/images/[...path] GET',
  '/api/script-studio/template-assets/[assetId] GET',
  '/api/one-click-film/[projectId]/card-covers/[entryCode] GET',
  '/api/final-edit-groups/[id]/cover-frame GET',
  '/api/final-edit-groups/[id]/cover-candidates/[coverKey] GET',
  '/api/final-edit-groups/[id]/assets/[videoJobId]/thumbnail GET',
  '/api/projects/[id]/final-edit/shot-sets/[shotSetId]/module4-assets/[videoJobId]/thumbnail GET',
  '/api/projects/[id]/final-edit/shot-sets/[shotSetId]/external-assets/[assetId]/thumbnail GET',
  '/api/batch-production/assets/[assetId]/thumbnail GET',
  '/api/batch-production/assets/[assetId]/scrub-strip GET',
  '/api/packaging/templates/[...path] GET',
  '/api/packaging/stickers/[...path] GET',
  '/api/final-edit-groups/[id]/packaging-layout-resources/[...path] GET',
  '/api/batch-production/batches/[id]/outputs/[planId]/packaging-layout-resources/[...path] GET',
]);
const expectedImmutable = new Set([
  '/api/packaging/shared-assets/[hash]/[...path] GET',
]);
for (const policy of TEAM_ROUTE_POLICIES) {
  const key = `${policy.route} ${policy.method}`;
  assert.equal(
    policy.cachePolicy,
    expectedRevalidate.has(key) ? 'private-revalidate'
      : expectedImmutable.has(key) ? 'session-immutable' : undefined,
    `${key} cache policy`,
  );
}

const imagesRoute = await import('../app/api/images/[...path]/route.ts');
const scriptTemplateAssetRoute = await import('../app/api/script-studio/template-assets/[assetId]/route.ts');
const coverFrameRoute = await import('../app/api/final-edit-groups/[id]/cover-frame/route.ts');
const coverCandidateRoute = await import('../app/api/final-edit-groups/[id]/cover-candidates/[coverKey]/route.ts');
const groupThumbnailRoute = await import('../app/api/final-edit-groups/[id]/assets/[videoJobId]/thumbnail/route.ts');
const module4ThumbnailRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/module4-assets/[videoJobId]/thumbnail/route.ts');
const externalThumbnailRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/external-assets/[assetId]/thumbnail/route.ts');
const batchThumbnailRoute = await import('../app/api/batch-production/assets/[assetId]/thumbnail/route.ts');
const cardCoverRoute = await import('../app/api/one-click-film/[projectId]/card-covers/[entryCode]/route.ts');
const templatesRoute = await import('../app/api/packaging/templates/[...path]/route.ts');
const stickersRoute = await import('../app/api/packaging/stickers/[...path]/route.ts');
const projectsRoute = await import('../app/api/projects/route.ts');
const projectDetailRoute = await import('../app/api/projects/[id]/route.ts');
const { buildGenericZipStream } = await import('../lib/zip-download.ts');
const { withTeamRoute } = await import('../lib/team-service/route-wrapper.ts');
const { softDeleteResource, restoreResource } = await import('../lib/team-service/lifecycle/index.ts');
const creativePackage = await import('../app/api/projects/[id]/creative-package/route.ts');

const endpoint = `https://studio.example.test`;
function get(apiPath: string, cookie?: string, headers: Record<string, string> = {}): Request {
  return new Request(endpoint + apiPath, {
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
  });
}

function assertPrivateRevalidate(response: Response, label: string): string {
  assert.equal(response.headers.get('Cache-Control'), 'private, no-cache', `${label} cache-control`);
  assert.match(response.headers.get('ETag') ?? '', /^"[a-f0-9]{64}"$/, `${label} strong etag`);
  assert.ok(
    (response.headers.get('Vary') ?? '').split(',').map((value) => value.trim().toLowerCase()).includes('cookie'),
    `${label} vary cookie`,
  );
  return response.headers.get('ETag')!;
}

async function assertConditionalRoute(
  label: string,
  read: (cookie?: string, headers?: Record<string, string>) => Promise<Response>,
  crossStatus = 404,
) {
  const first = await read(userA.cookie);
  assert.equal(first.status, 200, `${label} first status: ${first.status === 200 ? '' : await first.clone().text()}`);
  const etag = assertPrivateRevalidate(first, `${label} first`);
  assert.ok((await first.arrayBuffer()).byteLength > 0, `${label} first body`);

  const cached = await read(userA.cookie, { 'If-None-Match': etag });
  assert.equal(cached.status, 304, `${label} conditional status`);
  assert.equal(assertPrivateRevalidate(cached, `${label} conditional`), etag);
  assert.equal((await cached.arrayBuffer()).byteLength, 0, `${label} 304 body`);

  const crossed = await read(userB.cookie, { 'If-None-Match': etag });
  assert.equal(crossed.status, crossStatus, `${label} cross-user status`);
  assert.equal(crossed.headers.get('Cache-Control'), 'no-store', `${label} cross-user cache-control`);
  assert.notEqual(crossed.status, 304);

  const anonymous = await read(undefined, { 'If-None-Match': etag });
  assert.equal(anonymous.status, 401, `${label} anonymous status`);
  assert.equal(anonymous.headers.get('Cache-Control'), 'no-store', `${label} anonymous cache-control`);
  return etag;
}

try {
  const imageRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/source.png', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'source.png'] }) },
  );
  const originalEtag = await assertConditionalRoute('image original', imageRead);
  const ranged = await imageRead(userA.cookie, { Range: 'bytes=0-15' });
  assert.equal(ranged.status, 206);
  assertPrivateRevalidate(ranged, 'image range');
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), imageBytes.subarray(0, 16));

  const thumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/source.png?thumbnail=480', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'source.png'] }) },
  );
  const thumbnailEtag = await assertConditionalRoute('image 480 thumbnail', thumbnailRead);
  assert.notEqual(thumbnailEtag, originalEtag, 'thumbnail size must participate in ETag');
  const { managedMediaEtag } = await import('../lib/media-core/conditional-cache.ts');
  const legacyThumbnailEtag = runWithAccessContext(contextA, () => managedMediaEtag({
    fileId: imageFile.id,
    seriesId: imageFile.seriesId,
    version: imageFile.version,
    sha256: imageFile.sha256,
  }, ['preview-thumbnail', 480]));
  const legacyConditional = await thumbnailRead(userA.cookie, { 'If-None-Match': legacyThumbnailEtag });
  assert.equal(legacyConditional.status, 200, 'pre-v2 thumbnail ETags must not match the v2 representation');
  assert.notEqual(assertPrivateRevalidate(legacyConditional, 'legacy thumbnail ETag'), legacyThumbnailEtag);

  const cachedThumbnail = path.join(storageRoot, '.preview-thumbnails', 'v2', '480', imageFile.sha256 + '.webp');
  const heldSource = imagePath + '.conditional-hold';
  fs.renameSync(imagePath, heldSource);
  for (const suffix of ['', '.sha256', '.access']) fs.rmSync(cachedThumbnail + suffix, { force: true });
  const noDiskConditional = await thumbnailRead(userA.cookie, { 'If-None-Match': thumbnailEtag });
  assert.equal(noDiskConditional.status, 304,
    'matching authorized ETags must return before thumbnail cache or source reads');
  assert.equal(noDiskConditional.headers.get('Cache-Control'), 'private, no-cache');
  fs.renameSync(heldSource, imagePath);

  const largeThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/source.png?thumbnail=1280', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'source.png'] }) },
  );
  // 在授权和排队结束、Sharp 真正编码时取消最后一个订阅。
  const abort = new AbortController();
  const coldPath = path.join(storageRoot, '.preview-thumbnails', 'v2', '1280', imageFile.sha256 + '.webp');
  for (const suffix of ['', '.sha256', '.access']) fs.rmSync(coldPath + suffix, { force: true });
  const originalBuffer = sharp.prototype.toBuffer;
  sharp.prototype.toBuffer = new Proxy(originalBuffer, {
    apply(target, receiver, args) {
      abort.abort();
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    const cancelled = await imagesRoute.GET(
      new Request(get('/api/images/inputs/source.png?thumbnail=1280', userA.cookie), { signal: abort.signal }),
      { params: Promise.resolve({ path: ['inputs', 'source.png'] }) },
    );
    assert.ok(abort.signal.aborted);
    assert.equal(cancelled.status, 499);
    assert.equal(fs.existsSync(coldPath), false, '最后一个 HTTP 订阅取消后不得写入缓存');
  } finally {
    sharp.prototype.toBuffer = originalBuffer;
  }
  const largeThumbnailEtag = await assertConditionalRoute('image 1280 thumbnail', largeThumbnailRead);
  assert.notEqual(largeThumbnailEtag, thumbnailEtag, '480 and 1280 previews must not share an ETag');

  const scriptTemplateAssetRead = (cookie?: string, headers: Record<string, string> = {}) =>
    scriptTemplateAssetRoute.GET(
      get(`/api/script-studio/template-assets/${templateAssetId}?thumbnail=480`, cookie, headers),
      { params: Promise.resolve({ assetId: templateAssetId }) },
    );
  const templateThumbnailCache = path.join(
    storageRoot, '.preview-thumbnails', 'v2', '480', templateAssetSha + '.webp',
  );
  for (const suffix of ['', '.sha256', '.access']) {
    fs.rmSync(templateThumbnailCache + suffix, { force: true });
  }
  const templateAnonymous = await scriptTemplateAssetRead(undefined, { 'If-None-Match': '*' });
  assert.equal(templateAnonymous.status, 401, 'anonymous template thumbnail reads must require a session');
  assert.equal(fs.existsSync(templateThumbnailCache), false,
    'anonymous requests must fail before thumbnail cache generation');
  const templateCrossUser = await scriptTemplateAssetRead(userB.cookie, { 'If-None-Match': '*' });
  assert.equal(templateCrossUser.status, 404, 'cross-employee template assets must be hidden');
  assert.equal(fs.existsSync(templateThumbnailCache), false,
    'unauthorized requests must fail before thumbnail cache generation');
  const scriptTemplateFirst = await scriptTemplateAssetRead(userA.cookie);
  assert.equal(scriptTemplateFirst.status, 200);
  assert.equal(scriptTemplateFirst.headers.get('Content-Type'), 'image/webp');
  const scriptTemplateEtag = assertPrivateRevalidate(scriptTemplateFirst, 'script template thumbnail');
  const templateMetadata = await sharp(Buffer.from(await scriptTemplateFirst.arrayBuffer())).metadata();
  assert.deepEqual({ width: templateMetadata.width, height: templateMetadata.height }, { width: 480, height: 960 });
  assert.equal(fs.existsSync(templateThumbnailCache), true, '480 request must generate the v2 thumbnail');
  const scriptTemplate304 = await scriptTemplateAssetRead(userA.cookie, { 'If-None-Match': scriptTemplateEtag });
  assert.equal(scriptTemplate304.status, 304);
  assertPrivateRevalidate(scriptTemplate304, 'script template thumbnail 304');
  const templateCrossUserEtag = await scriptTemplateAssetRead(userB.cookie, { 'If-None-Match': scriptTemplateEtag });
  assert.equal(templateCrossUserEtag.status, 404, 'cross-employee ETags must not produce 304');
  assert.equal(templateCrossUserEtag.headers.get('Cache-Control'), 'no-store');
  for (const suffix of ['', '.sha256', '.access']) {
    fs.rmSync(templateThumbnailCache + suffix, { force: true });
  }
  db.prepare(`UPDATE team_resource_scopes SET deletedAt = ?, updatedAt = ?
    WHERE resourceType = 'script_template_asset' AND resourceId = ?`)
    .run(scriptAt, scriptAt, templateAssetId);
  const templateRevoked = await scriptTemplateAssetRead(userA.cookie, { 'If-None-Match': scriptTemplateEtag });
  assert.equal(templateRevoked.status, 404, 'revoked assets must not return a stale 304');
  assert.equal(templateRevoked.headers.get('Cache-Control'), 'no-store');
  assert.equal(fs.existsSync(templateThumbnailCache), false,
    'revoked assets must fail before reading or regenerating the thumbnail cache');

  const jpegOriginalRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/source.jpg', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'source.jpg'] }) },
  );
  const jpegOriginal = await jpegOriginalRead(userA.cookie);
  assert.equal(jpegOriginal.status, 200);
  assert.equal(jpegOriginal.headers.get('Content-Type'), 'image/jpeg');
  const jpegOriginalEtag = await assertConditionalRoute('jpeg original', jpegOriginalRead);
  assert.deepEqual(Buffer.from(await jpegOriginal.arrayBuffer()), jpegImageBytes,
    'the original download must read the stored JPG bytes directly');

  const jpegThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/source.jpg?thumbnail=480', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'source.jpg'] }) },
  );
  const jpegThumbnail = await jpegThumbnailRead(userA.cookie);
  assert.equal(jpegThumbnail.status, 200);
  assert.equal(jpegThumbnail.headers.get('Content-Type'), 'image/webp');
  const jpegThumbnailBytes = Buffer.from(await jpegThumbnail.arrayBuffer());
  const jpegThumbnailMetadata = await sharp(jpegThumbnailBytes).metadata();
  assert.equal(jpegThumbnailMetadata.format, 'webp');
  assert.equal(jpegThumbnailMetadata.width, 480);
  assert.equal(jpegThumbnailMetadata.height, 360);
  const jpegThumbnailEtag = await assertConditionalRoute('jpeg 480 thumbnail', jpegThumbnailRead);
  assert.notEqual(jpegThumbnailEtag, jpegOriginalEtag);
  assert.ok(fs.existsSync(path.join(
    storageRoot, '.preview-thumbnails', 'v2', '480',
    `${createHash('sha256').update(jpegImageBytes).digest('hex')}.webp`,
  )), 'the JPG must feed the existing content-addressed 480 preview cache');

  const downloadRows = db.prepare(`
    SELECT oa.path AS filePath, oa.filename AS filename
    FROM jobs j JOIN image_assets oa ON oa.id = j.outputImageId
    WHERE j.projectId = ? AND j.status = 'succeeded' AND j.outputImageId IS NOT NULL
  `).all(projectId) as Array<{ filePath: string; filename: string }>;
  const download = new Response(runWithAccessContext(contextA, () => buildGenericZipStream(downloadRows.map((row) => ({
    filePath: row.filePath,
    filename: `images/${row.filename}`,
  })))), { headers: { 'Content-Type': 'application/zip' } });
  assert.match(download.headers.get('Content-Type') ?? '', /application\/zip/);
  const downloadZip = await JSZip.loadAsync(Buffer.from(await download.arrayBuffer()), { checkCRC32: true });
  const jpegEntry = Object.values(downloadZip.files).find((entry) => entry.name.endsWith('/jpg-delivery-01.jpg'));
  assert.ok(jpegEntry, 'project ZIP must preserve the delivered JPG filename and extension');
  assert.deepEqual(await jpegEntry.async('nodebuffer'), jpegImageBytes,
    'project ZIP must package the same managed JPG bytes');

  async function readPackage() {
    const response = await creativePackage.GET(get(`/api/projects/${projectId}/creative-package`, userA.cookie), {
      params: Promise.resolve({ id: projectId }),
    });
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    const archive = await JSZip.loadAsync(await response.arrayBuffer(), { checkCRC32: true });
    const manifest = JSON.parse(await archive.file(/\/manifest\.json$/)[0].async('text'));
    const files = Object.keys(archive.files).filter((name) => name.endsWith('.jpg'));
    return { manifest, files };
  }
  const imageRef = { resourceType: 'image', resourceId: 'jpeg-output-image' };
  db.prepare("UPDATE image_assets SET usage = 'scene_gen' WHERE id = ?").run(imageRef.resourceId);
  assert.equal((await readPackage()).manifest.sceneResults[0].imageAssetId, imageRef.resourceId);
  softDeleteResource(db, userA.principal, imageRef);
  const deletedScene = await readPackage();
  assert.deepEqual(deletedScene.manifest.sceneResults, []);
  assert.deepEqual(deletedScene.files, [], '任务仍持有文件时也要排除回收站中的图片');
  restoreResource(db, userA.principal, imageRef);

  const setRef = { resourceType: 'shot_set', resourceId: shotSetId };
  db.prepare("UPDATE image_assets SET usage = 'shot_gen' WHERE id = ?").run(imageRef.resourceId);
  const latestPath = path.join(storageRoot, 'outputs', 'jpg-delivery-02.jpg');
  fs.copyFileSync(jpegImagePath, latestPath);
  db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path, mimeType, usage)
    VALUES ('latest-image', ?, 'output', 'jpg-delivery-02.jpg', ?, 'image/jpeg', '')`).run(projectId, latestPath);
  registerInheritedScope(db, { resourceType: 'image', resourceId: 'latest-image', parent: projectRef });
  db.prepare(`INSERT INTO jobs
    (id, projectId, inputImageId, providerId, model, prompt, status, outputImageId, creationSource)
    VALUES ('redo-job', ?, 'jpeg-output-image', 'image-provider', 'test', '', 'succeeded', 'latest-image', 'project_regenerate')`)
    .run(projectId);
  registerInheritedScope(db, { resourceType: 'job', resourceId: 'redo-job', parent: projectRef });
  registerReadyTeamFile(db, {
    storageRoot, absolutePath: latestPath, mimeType: 'image/jpeg', ownerUserId: userA.principal.userId,
    references: [{ resourceType: 'image', resourceId: 'latest-image', role: 'output' }],
  });
  db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId)
    VALUES ('package-shot', ?, 1, 'jpeg-source-image', 'latest-image')`).run(shotSetId);
  registerInheritedScope(db, { resourceType: 'shot', resourceId: 'package-shot', parent: setRef });
  db.exec(`INSERT INTO shot_result_candidates (id, shotId, jobId, imageAssetId)
    VALUES ('old-candidate', 'package-shot', 'jpeg-output-job', 'jpeg-output-image')`);
  const projectResponse = await projectDetailRoute.GET(get(`/api/projects/${projectId}`, userA.cookie), {
    params: Promise.resolve({ id: projectId }),
  });
  assert.equal(projectResponse.status, 200);
  const detail = await projectResponse.json();
  assert.equal(detail.images.find((image: { id: string }) => image.id === 'latest-image').usage, 'shot_gen');
  assert.equal(db.prepare("SELECT usage FROM image_assets WHERE id = 'latest-image'").pluck().get(), '',
    '读取项目时只补全旧重做结果的显示用途');
  const fullPackage = await readPackage();
  assert.equal(fullPackage.files.length, 2);
  assert.deepEqual(fullPackage.manifest.sceneResults, [], '缺少用途标记的分镜重做结果应归入分镜');
  softDeleteResource(db, userA.principal, setRef);
  const deletedSet = await readPackage();
  assert.deepEqual(deletedSet.manifest.shots, []);
  assert.deepEqual(deletedSet.files, []);
  restoreResource(db, userA.principal, setRef);
  db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?').run(new Date().toISOString(), jpegOutputFile.id);
  const remaining = await readPackage();
  assert.equal(remaining.files.length, 1);
  assert.match(remaining.files[0], /jpg-delivery-02\.jpg$/);
  assert.equal(remaining.manifest.shots[0].selectedImageAssetId, 'latest-image');
  assert.equal(remaining.manifest.shots[0].resultVersions.length, 1);
  assert.equal(remaining.manifest.shots[0].resultVersions[0].imageAssetId, 'latest-image');

  const coverFrameRead = (cookie?: string, headers: Record<string, string> = {}) => coverFrameRoute.GET(
    get(`/api/final-edit-groups/${groupId}/cover-frame?sourceKey=module4%3Avideo-a&timeUs=0&preset=3x4`, cookie, headers),
    { params: Promise.resolve({ id: groupId }) },
  );
  await assertConditionalRoute('cover frame', coverFrameRead);
  const coverFramePreviewRead = (cookie?: string, headers: Record<string, string> = {}) => coverFrameRoute.GET(
    get(`/api/final-edit-groups/${groupId}/cover-frame?sourceKey=module4%3Avideo-a&timeUs=0&preset=3x4&preview=1`, cookie, headers),
    { params: Promise.resolve({ id: groupId }) },
  );
  await assertConditionalRoute('cover frame preview', coverFramePreviewRead);

  const coverCandidateRead = (cookie?: string, headers: Record<string, string> = {}) => coverCandidateRoute.GET(
    get(`/api/final-edit-groups/${groupId}/cover-candidates/${encodeURIComponent('video:video-a:0')}`, cookie, headers),
    { params: Promise.resolve({ id: groupId, coverKey: 'video:video-a:0' }) },
  );
  await assertConditionalRoute('cover candidate', coverCandidateRead);

  const groupThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => groupThumbnailRoute.GET(
    get(`/api/final-edit-groups/${groupId}/assets/video-a/thumbnail`, cookie, headers),
    { params: Promise.resolve({ id: groupId, videoJobId: 'video-a' }) },
  );
  await assertConditionalRoute('final-edit asset thumbnail', groupThumbnailRead);

  const module4ThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => module4ThumbnailRoute.GET(
    get(`/api/projects/${projectId}/final-edit/shot-sets/${shotSetId}/module4-assets/video-a/thumbnail`, cookie, headers),
    { params: Promise.resolve({ id: projectId, shotSetId, videoJobId: 'video-a' }) },
  );
  await assertConditionalRoute('module4 thumbnail', module4ThumbnailRead);

  const cardCoverRead = (cookie?: string, headers: Record<string, string> = {}) => cardCoverRoute.GET(
    new NextRequest(`${endpoint}/api/one-click-film/${projectId}/card-covers/F01?revision=0&signature=fixture`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
    }),
    { params: Promise.resolve({ projectId, entryCode: 'F01' }) },
  );
  const cardCoverEtag = await assertConditionalRoute('one-click-film card cover', cardCoverRead);
  const cardCover = await cardCoverRead(userA.cookie);
  assert.equal(cardCover.headers.get('Content-Type'), 'image/jpeg');
  const cardCoverSize = await sharp(Buffer.from(await cardCover.arrayBuffer())).metadata();
  assert.ok(Math.max(cardCoverSize.width ?? 0, cardCoverSize.height ?? 0) <= 240, 'card cover stays a 240px thumbnail');

  const externalThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => externalThumbnailRoute.GET(
    get(`/api/projects/${projectId}/final-edit/shot-sets/${shotSetId}/external-assets/${externalId}/thumbnail`, cookie, headers),
    { params: Promise.resolve({ id: projectId, shotSetId, assetId: externalId }) },
  );
  await assertConditionalRoute('external thumbnail', externalThumbnailRead);

  const batchThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => batchThumbnailRoute.GET(
    new NextRequest(`${endpoint}/api/batch-production/assets/${batchAssetId}/thumbnail?projectId=${projectId}`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
    }),
    { params: Promise.resolve({ assetId: batchAssetId }) },
  );
  const batchThumbnailEtag = await assertConditionalRoute('batch asset thumbnail', batchThumbnailRead);
  const batchWebp = await batchThumbnailRead(userA.cookie);
  assert.equal(batchWebp.headers.get('Content-Type'), 'image/webp');
  assert.equal((await sharp(Buffer.from(await batchWebp.arrayBuffer())).metadata()).format, 'webp');
  assert.equal(db.prepare("SELECT COUNT(*) FROM team_files WHERE relativePath LIKE '.preview-thumbnails/%'").pluck().get(), 0,
    'batch cache copies must also remain outside the team file inventory');

  const templateRead = (cookie?: string, headers: Record<string, string> = {}) => templatesRoute.GET(
    get('/api/packaging/templates/overlay-journal/gsap.min.js', cookie, headers),
    { params: Promise.resolve({ path: ['overlay-journal', 'gsap.min.js'] }) },
  );
  const templateFirst = await templateRead(userA.cookie);
  assert.equal(templateFirst.status, 200);
  const templateEtag = assertPrivateRevalidate(templateFirst, 'packaging template');
  const template304 = await templateRead(userA.cookie, { 'If-None-Match': templateEtag });
  assert.equal(template304.status, 304);
  assertPrivateRevalidate(template304, 'packaging template 304');
  const templateForB = await templateRead(userB.cookie, { 'If-None-Match': templateEtag });
  assert.equal(templateForB.status, 200, 'another employee must not receive the first employee ETag');
  assert.notEqual(assertPrivateRevalidate(templateForB, 'packaging template other actor'), templateEtag);
  assert.equal((await templateRead(undefined)).status, 401);
  const privateFont = await templatesRoute.GET(
    get('/api/packaging/templates/overlay-journal/fonts/user/private.ttf', userA.cookie),
    { params: Promise.resolve({ path: ['overlay-journal', 'fonts', 'user', 'private.ttf'] }) },
  );
  assert.equal(privateFont.status, 404);
  assert.equal(privateFont.headers.get('Cache-Control'), 'no-store');

  const catalog = await stickersRoute.GET(
    get('/api/packaging/stickers/catalog.json', userA.cookie, { 'If-None-Match': '*' }),
    { params: Promise.resolve({ path: ['catalog.json'] }) },
  );
  assert.equal(catalog.status, 200, 'JSON catalog must not return a cached 304');
  assert.match(catalog.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(catalog.headers.get('ETag'), null);
  assert.ok(await catalog.json());
  const templateJson = await templatesRoute.GET(
    get('/api/packaging/templates/overlay-poster/palette.json', userA.cookie, { 'If-None-Match': '*' }),
    { params: Promise.resolve({ path: ['overlay-poster', 'palette.json'] }) },
  );
  assert.equal(templateJson.status, 200, 'template JSON must not return an empty conditional response');
  assert.match(templateJson.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(templateJson.headers.get('ETag'), null);
  assert.ok(await templateJson.json());
  const stickerRead = (cookie?: string, headers: Record<string, string> = {}) => stickersRoute.GET(
    get('/api/packaging/stickers/show/home_love.png', cookie, headers),
    { params: Promise.resolve({ path: ['show', 'home_love.png'] }) },
  );
  const stickerFirst = await stickerRead(userA.cookie);
  assert.equal(stickerFirst.status, 200);
  const stickerEtag = assertPrivateRevalidate(stickerFirst, 'packaging sticker');
  const sticker304 = await stickerRead(userA.cookie, { 'If-None-Match': stickerEtag });
  assert.equal(sticker304.status, 304);
  assertPrivateRevalidate(sticker304, 'packaging sticker 304');

  const projects = await projectsRoute.GET(get('/api/projects', userA.cookie));
  assert.equal(projects.status, 200);
  assert.equal(projects.headers.get('Cache-Control'), 'no-store');
  assert.equal(projects.headers.get('ETag'), null);

  const htmlProbe = withTeamRoute(
    '/api/final-edit-groups/[id]/packaging-preview', 'GET',
    async () => new Response('<html></html>', {
      headers: { 'Content-Type': 'text/html', 'Cache-Control': 'private, max-age=3600', ETag: '"unsafe"' },
    }),
  );
  const html = await htmlProbe(
    get(`/api/final-edit-groups/${groupId}/packaging-preview?format=html`, userA.cookie),
    { params: Promise.resolve({ id: groupId }) },
  );
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(html.headers.get('ETag'), null);

  const zipProbe = withTeamRoute(
    '/api/projects/[id]/download', 'GET',
    async () => new Response('zip', {
      headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'private, max-age=3600', ETag: '"zip"' },
    }),
  );
  const zip = await zipProbe(
    get(`/api/projects/${projectId}/download`, userA.cookie),
    { params: Promise.resolve({ id: projectId }) },
  );
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(zip.headers.get('ETag'), null);

  const csvProbe = withTeamRoute(
    '/api/team/usage/export', 'GET',
    async () => new Response('a,b\n1,2', {
      headers: { 'Content-Type': 'text/csv', 'Cache-Control': 'private, max-age=3600', ETag: '"csv"' },
    }),
  );
  const csv = await csvProbe(get('/api/team/usage/export', adminCookie));
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(csv.headers.get('ETag'), null);

  const failureProbe = withTeamRoute(
    '/api/images/[...path]', 'GET',
    async () => new Response('failed', {
      status: 500,
      headers: { 'Cache-Control': 'private, no-cache', ETag: '"failed"' },
    }),
  );
  const failed = await failureProbe(get('/api/images/inputs/source.png', userA.cookie), {
    params: Promise.resolve({ path: ['inputs', 'source.png'] }),
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(failed.headers.get('ETag'), null);

  const revokedRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/revoked.png', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'revoked.png'] }) },
  );
  const revokedEtag = await assertConditionalRoute('revoked resource', revokedRead);
  const revokedThumbnailRead = (cookie?: string, headers: Record<string, string> = {}) => imagesRoute.GET(
    get('/api/images/inputs/revoked.png?thumbnail=480', cookie, headers),
    { params: Promise.resolve({ path: ['inputs', 'revoked.png'] }) },
  );
  const revokedThumbnailEtag = await assertConditionalRoute('revoked resource thumbnail', revokedThumbnailRead);
  db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?')
    .run('2026-12-01T00:00:00.000Z', revokedFile.id);
  const revoked = await imagesRoute.GET(
    get('/api/images/inputs/revoked.png', userA.cookie, { 'If-None-Match': revokedEtag }),
    { params: Promise.resolve({ path: ['inputs', 'revoked.png'] }) },
  );
  assert.equal(revoked.status, 404);
  assert.equal(revoked.headers.get('Cache-Control'), 'no-store');
  assert.notEqual(revoked.status, 304);
  const revokedThumbnail = await revokedThumbnailRead(
    userA.cookie,
    { 'If-None-Match': revokedThumbnailEtag },
  );
  assert.equal(revokedThumbnail.status, 404);
  assert.equal(revokedThumbnail.headers.get('Cache-Control'), 'no-store');
  assert.notEqual(revokedThumbnail.status, 304);

  const changedBytes = await sharp({
    create: { width: 960, height: 720, channels: 3, background: '#4879c2' },
  }).png().toBuffer();
  fs.writeFileSync(imagePath, changedBytes);
  db.prepare(`UPDATE team_files
    SET sha256 = ?, byteSize = ?, version = version + 1, verifiedIdentityJson = NULL
    WHERE id = ?`)
    .run(createHash('sha256').update(changedBytes).digest('hex'), changedBytes.length, imageFile.id);
  const changed = await imageRead(userA.cookie, { 'If-None-Match': originalEtag });
  assert.equal(changed.status, 200);
  const changedEtag = assertPrivateRevalidate(changed, 'changed image');
  assert.notEqual(changedEtag, originalEtag);
  assert.deepEqual(Buffer.from(await changed.arrayBuffer()), changedBytes);
  const changedThumbnail = await thumbnailRead(userA.cookie, { 'If-None-Match': thumbnailEtag });
  assert.equal(changedThumbnail.status, 200);
  const changedThumbnailEtag = assertPrivateRevalidate(changedThumbnail, 'changed thumbnail');
  assert.notEqual(changedThumbnailEtag, thumbnailEtag);

  db.prepare('UPDATE team_file_references SET releasedAt = ? WHERE fileId = ?').run('2026-12-04', batchManagedFile.id);
  const revokedBatch = await batchThumbnailRead(userA.cookie, { 'If-None-Match': batchThumbnailEtag });
  assert.equal(revokedBatch.status, 404, 'cached batch thumbnail must still authorize the original');
  assert.match(revokedBatch.headers.get('Cache-Control') ?? '', /no-store/);
  db.prepare('UPDATE team_file_references SET releasedAt = NULL WHERE fileId = ?').run(batchManagedFile.id);
  fs.appendFileSync(batchVideoPath, 'changed outside the application');
  const changedBatch = await batchThumbnailRead(userA.cookie, { 'If-None-Match': batchThumbnailEtag });
  assert.equal(changedBatch.status, 409, 'changed original must never return its old conditional thumbnail');
  assert.match(changedBatch.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(changedBatch.headers.get('ETag'), null);

  softDeleteResource(db, userA.principal, projectRef);
  assert.equal((await batchThumbnailRead(userA.cookie, { 'If-None-Match': batchThumbnailEtag })).status, 404);
  const deletedCardCover = await cardCoverRead(userA.cookie, { 'If-None-Match': cardCoverEtag });
  assert.equal(deletedCardCover.status, 404, 'a soft-deleted project must not revalidate its card cover');
  assert.equal(deletedCardCover.headers.get('Cache-Control'), 'no-store');
  const deleted = await imageRead(userA.cookie, { 'If-None-Match': changedEtag });
  assert.equal(deleted.status, 404);
  assert.equal(deleted.headers.get('Cache-Control'), 'no-store');
  assert.notEqual(deleted.status, 304);
  const deletedThumbnail = await thumbnailRead(userA.cookie, { 'If-None-Match': changedThumbnailEtag });
  assert.equal(deletedThumbnail.status, 404);
  assert.equal(deletedThumbnail.headers.get('Cache-Control'), 'no-store');
  assert.notEqual(deletedThumbnail.status, 304);

  console.log('PASS: team media conditional caching, scoped ETags and authorization-before-304');
} finally {
  const { stopAssetThumbnailWarmup } = await import('../lib/batch-production/asset-preparation.ts');
  await stopAssetThumbnailWarmup();
  const { stopPreviewThumbnailWarmup } = await import('../lib/media-core/image-thumbnail.ts');
  await stopPreviewThumbnailWarmup();
  setTeamAuthServiceForTests(null);
  closeDb();
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
