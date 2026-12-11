import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { open } from 'node:fs/promises';
import { mock } from 'node:test';
import sharp from 'sharp';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import {
  fileIdentityJson,
  FILE_IDENTITY_WITNESS_BYTES,
  inspectFileContent,
} from '../lib/media-core/file-identity.ts';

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
    if (specifier === 'next/server') return nextResolve('next/server.js', context);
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixcut-media-speed-'));
const storageRoot = path.join(root, 'storage');
const videosRoot = path.join(storageRoot, 'videos');
fs.mkdirSync(videosRoot, { recursive: true });
fs.mkdirSync(path.join(storageRoot, 'inputs'), { recursive: true });
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;

let ffmpegSpawns = 0;
const originalSpawn = childProcess.spawn;
Object.defineProperty(childProcess, 'spawn', {
  configurable: true,
  writable: true,
  value: function spawn(command: string, ...args: unknown[]) {
    if (String(command).toLowerCase().includes('ffmpeg')) ffmpegSpawns += 1;
    return originalSpawn.call(childProcess, command, ...args as [string[], object]);
  },
});
module.syncBuiltinESMExports();

const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

async function makeVideo(file: string, color: string): Promise<void> {
  await runFfmpeg([
    '-f', 'lavfi', '-i', `color=c=${color}:duration=2:size=640x360:rate=24`,
    '-pix_fmt', 'yuv420p', '-y', file,
  ], { timeoutMs: 20_000 });
}

const { getDb, closeDb } = await import('../lib/db.ts');
const db = getDb();
db.prepare(`INSERT OR IGNORE INTO providers (id, name, baseUrl, model) VALUES ('image-provider', 'fixture', '', 'model')`).run();
db.prepare(`INSERT OR IGNORE INTO video_providers (
  id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled, defaultDurationSec
) VALUES ('video-provider', 'fixture', 'openai-video', '', '', '', 'model', 1, 5)`).run();

const videoFile = path.join(videosRoot, 'source.mp4');
const changedVideoFile = path.join(root, 'changed.mp4');
await makeVideo(videoFile, 'red');
await makeVideo(changedVideoFile, 'blue');
ffmpegSpawns = 0;
const videoBytes = fs.readFileSync(videoFile);
const videoFingerprint = digest(videoBytes);
const videoStat = fs.statSync(videoFile);
const videoIdentity = fileIdentityJson(videoStat, inspectFileContent(videoFile, videoStat.size, false).witness);
const sourceIdentityJson = JSON.stringify({ fingerprint: videoFingerprint, identity: JSON.parse(videoIdentity) });
const mediaJson = JSON.stringify({ durationUs: 2_000_000, width: 640, height: 360, fps: 24 });
const generatedJson = JSON.stringify({ coverFrameTimesUs: [500_000] });

db.prepare(`INSERT INTO projects (id, name, createdAt, providerId, model, prompt) VALUES ('project-a', '媒体提速', ?, 'image-provider', 'model', '')`)
  .run('2026-12-01T00:00:00.000Z');
db.prepare(`INSERT INTO shot_sets (id, projectId, name, createdAt) VALUES ('set-a', 'project-a', '客厅', ?), ('set-b', 'project-a', '卧室', ?)`)
  .run('2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z');
db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path) VALUES ('image-a', 'project-a', 'input', 'source.png', ?)`)
  .run(path.join(storageRoot, 'inputs', 'source.png'));
db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId) VALUES ('shot-a', 'set-a', 1, 'image-a', 'image-a')`).run();
db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, prompt, status, localVideoPath, filename, createdAt)
  VALUES ('video-a', 'project-a', 'set-a', 'shot-a', 'image-a', 'video-provider', 'model', '', 'succeeded', ?, 'source.mp4', ?)`)
  .run(videoFile, '2026-12-01T00:02:00.000Z');
db.prepare(`INSERT INTO final_edit_asset_analysis (
  videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status,
  mediaJson, generatedJson, manualOverrideJson, autoUseDisabled, sourceIdentityJson, updatedAt
) VALUES ('video-a', 'set-a', ?, '', '', '2', 'succeeded', ?, ?, '{}', 0, ?, ?)`)
  .run(videoFingerprint, mediaJson, generatedJson, sourceIdentityJson, '2026-12-01T00:03:00.000Z');

function insertGroup(input: {
  id: string;
  shotSetId: string;
  status: string;
  updatedAt: string;
  title: string;
  variantCount?: number;
}) {
  db.prepare(`INSERT INTO final_edit_groups (
    id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash, narrationConfigJson,
    coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt
  ) VALUES (?, 'project-a', 'draft', ?, ?, ?, ?, '{}', '{}', ?, 'ready', 0, ?, ?)`)
    .run(input.id, input.shotSetId, JSON.stringify({ title: input.title }), input.id,
      JSON.stringify({ providerId: 'tts', voice: 'voice', speed: 1 }), input.status, input.updatedAt, input.updatedAt);
  const count = input.variantCount ?? 1;
  for (let index = 1; index <= count; index += 1) {
    db.prepare(`INSERT INTO final_edit_variants (
      id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, issuesJson,
      matchDiagnosticsJson, overlapJson, revision, createdAt, updatedAt
    ) VALUES (?, ?, ?, '3x4', ?, '{}', '{}', '[]', '{}', '{}', 0, ?, ?)`)
      .run(`${input.id}-variant-${index}`, input.id, index,
        JSON.stringify({ fps: 24, introFrames: 20, bodyFrames: 0, clips: [] }),
        input.updatedAt, input.updatedAt);
  }
  db.prepare(`INSERT INTO final_edit_jobs (
    id, projectId, groupId, kind, status, phase, progress, requestKey, inputSnapshotJson, createdAt
  ) VALUES (?, 'project-a', ?, 'prepare', 'succeeded', 'succeeded', 1, ?, '{}', ?)`)
    .run(`${input.id}-job`, input.id, `${input.id}-request`, input.updatedAt);
}
insertGroup({ id: 'group-latest', shotSetId: 'set-a', status: 'ready', updatedAt: '2026-12-01T03:00:00.000Z', title: '最新会话', variantCount: 2 });
insertGroup({ id: 'group-history', shotSetId: 'set-a', status: 'ready', updatedAt: '2026-12-01T02:00:00.000Z', title: '历史会话', variantCount: 1 });
insertGroup({ id: 'group-editing', shotSetId: 'set-a', status: 'editing', updatedAt: '2026-12-01T04:00:00.000Z', title: '当前草稿', variantCount: 0 });
insertGroup({ id: 'group-other', shotSetId: 'set-b', status: 'ready', updatedAt: '2026-12-01T01:00:00.000Z', title: '另一组', variantCount: 1 });
for (let index = 1; index <= 8; index += 1) {
  insertGroup({
    id: `group-archive-${index}`,
    shotSetId: 'set-a',
    status: 'ready',
    updatedAt: `2026-11-${String(20 + index).padStart(2, '0')}T00:00:00.000Z`,
    title: `归档会话 ${index}`,
  });
}

const imagePath = path.join(storageRoot, 'inputs', 'source.png');
await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#bf744d' } }).png().toFile(imagePath);

const {
  imageThumbnailResponse,
  removePreviewThumbnails,
  stopPreviewThumbnailWarmup,
} = await import('../lib/media-core/image-thumbnail.ts');
const { createLocalAccessContext, runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { toPreviewThumbnailUrl } = await import('../lib/media-core/preview-thumbnail-url.ts');
const { createFinalEditWorkspace } = await import('../lib/final-edit/workspace.ts');
const { buildMixcutContext } = await import('../lib/final-edit/mixcut-context.ts');
const { materializePreviewVideoFrame } = await import('../lib/final-edit/video-frame.ts');
const module4ThumbnailRoute = await import('../app/api/projects/[id]/final-edit/shot-sets/[shotSetId]/module4-assets/[videoJobId]/thumbnail/route.ts');
const groupThumbnailRoute = await import('../app/api/final-edit-groups/[id]/assets/[videoJobId]/thumbnail/route.ts');
const groupsRoute = await import('../app/api/projects/[id]/final-edit/groups/route.ts');
const contextRoute = await import('../app/api/projects/[id]/final-edit/context/route.ts');
const coverFrameRoute = await import('../app/api/final-edit-groups/[id]/cover-frame/route.ts');
const packagingPreviewRoute = await import('../app/api/final-edit-groups/[id]/packaging-preview/route.ts');
const { OUTPUT_PRESETS } = await import('../lib/final-edit/types.ts');

try {
  assert.equal(toPreviewThumbnailUrl('/api/images/inputs/source.png', 1280), '/api/images/inputs/source.png?thumbnail=1280');

  const imageResponse = await imageThumbnailResponse(
    new Request('http://localhost/api/images/inputs/source.png?thumbnail=1280'),
    imagePath,
    1280,
    storageRoot,
  );
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('Content-Type'), 'image/webp');
  const imageMetadata = await sharp(Buffer.from(await imageResponse.arrayBuffer())).metadata();
  assert.deepEqual({ width: imageMetadata.width, height: imageMetadata.height, format: imageMetadata.format }, {
    width: 1280, height: 960, format: 'webp',
  });

  ffmpegSpawns = 0;
  const module4Response = await module4ThumbnailRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/shot-sets/set-a/module4-assets/video-a/thumbnail'),
    { params: Promise.resolve({ id: 'project-a', shotSetId: 'set-a', videoJobId: 'video-a' }) },
  );
  assert.equal(module4Response.status, 200, await module4Response.clone().text());
  const module4Bytes = Buffer.from(await module4Response.arrayBuffer());
  assert.deepEqual(await sharp(module4Bytes).metadata().then(({ width, height, format }) => ({ width, height, format })), {
    width: 480, height: 270, format: 'webp',
  });
  assert.equal(ffmpegSpawns, 1, 'first thumbnail should extract one frame');
  const videoFrameDir = path.join(storageRoot, '.preview-thumbnails', 'video-frames');
  const videoFrames = fs.readdirSync(videoFrameDir).filter((name) => name.endsWith('.webp'));
  assert.equal(videoFrames.length, 1);
  const cachedFrame = path.join(videoFrameDir, videoFrames[0]);

  for (const groupId of ['group-latest', 'group-history']) {
    const response = await groupThumbnailRoute.GET(
      new Request(`http://localhost/api/final-edit-groups/${groupId}/assets/video-a/thumbnail`),
      { params: Promise.resolve({ id: groupId, videoJobId: 'video-a' }) },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), module4Bytes, 'module4 and final-edit group routes must share bytes');
  }
  assert.equal(ffmpegSpawns, 1, 'cross-group cache hits must not invoke ffmpeg again');
  assert.equal(fs.readdirSync(videoFrameDir).filter((name) => name.endsWith('.webp')).length, 1);
  assert.deepEqual(fs.readFileSync(cachedFrame), module4Bytes, 'cache hits must keep the shared frame bytes');

  let probes = 0;
  const context = await buildMixcutContext(db, storageRoot, 'project-a', 'set-a', {
    probeVideo: async () => {
      probes += 1;
      throw new Error('verified analysis metadata must skip ffprobe');
    },
  });
  assert.equal(probes, 0, 'verified analyzed videos must not invoke probeVideoMedia');
  assert.deepEqual(context?.videoAssets.map(({ videoJobId, durationUs, width, height }) => ({ videoJobId, durationUs, width, height })), [
    { videoJobId: 'video-a', durationUs: 2_000_000, width: 640, height: 360 },
  ]);

  db.prepare(`UPDATE final_edit_asset_analysis SET sourceIdentityJson=NULL WHERE videoJobId='video-a'`).run();
  const identityBeforePrefetch = db.prepare(`
    SELECT videoJobId, sourceIdentityJson, updatedAt
    FROM final_edit_asset_analysis WHERE videoJobId='video-a'
  `).get();
  const prefetchContextResponse = await contextRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/context?shotSetId=set-a&prefetch=1'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  assert.equal(prefetchContextResponse.status, 200, await prefetchContextResponse.clone().text());
  const identityAfterPrefetch = db.prepare(`
    SELECT videoJobId, sourceIdentityJson, updatedAt
    FROM final_edit_asset_analysis WHERE videoJobId='video-a'
  `).get();
  assert.deepEqual(identityAfterPrefetch, identityBeforePrefetch,
    'prefetch context must verify the source witness without writing the analysis row');

  const normalContextResponse = await contextRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/context?shotSetId=set-a'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  assert.equal(normalContextResponse.status, 200, await normalContextResponse.clone().text());
  const identityAfterNormalRead = db.prepare(`
    SELECT sourceIdentityJson FROM final_edit_asset_analysis WHERE videoJobId='video-a'
  `).get() as { sourceIdentityJson: string | null };
  assert.ok(identityAfterNormalRead.sourceIdentityJson,
    'normal context reads may persist a refreshed source witness');

  const allGroupsResponse = await groupsRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/groups'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  const allGroups = await allGroupsResponse.json() as { groups: Array<{ id: string; variants?: unknown[] }> };
  assert.equal(allGroups.groups.length, 12, 'no-arg groups response remains backward-compatible and fully loaded');
  assert.ok(allGroups.groups.every((group) => Array.isArray(group.variants)));

  const targetGroupsResponse = await groupsRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/groups?shotSetId=set-a'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  const targetGroups = await targetGroupsResponse.json() as {
    groups: Array<{ id: string; variants?: unknown[] }>;
    summaries: Array<{ id: string; variantCount: number; prepareCreatedAt: string; script: { title: string } }>;
  };
  assert.deepEqual(targetGroups.groups.map((group) => group.id), ['group-editing', 'group-latest'],
    'a newer editing draft must coexist with the last playable group, with older history kept as summaries');
  assert.ok(targetGroups.groups.every((group) => Array.isArray(group.variants)));
  assert.equal(targetGroups.summaries.length, 12);
  assert.equal(new Set(targetGroups.summaries.map((group) => group.id)).size, 12);
  assert.equal(targetGroups.summaries.find((group) => group.id === 'group-latest')?.variantCount, 2);
  assert.equal(targetGroups.summaries.find((group) => group.id === 'group-latest')?.script.title, '最新会话');
  assert.equal(typeof targetGroups.summaries.find((group) => group.id === 'group-latest')?.prepareCreatedAt, 'string');

  const summaryResponse = await groupsRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/groups?summary=1'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  const summaryBody = await summaryResponse.json() as { groups: unknown[]; summaries: unknown[] };
  assert.deepEqual(summaryBody.groups, [], 'summary=1 must not full-load any group');
  assert.equal(summaryBody.summaries.length, 12);

  insertGroup({ id: 'empty-partial', shotSetId: 'set-a', status: 'partial',
    updatedAt: '2026-12-01T05:00:00.000Z', title: '无时间线', variantCount: 0 });
  insertGroup({ id: 'group-pending', shotSetId: 'set-a', status: 'queued',
    updatedAt: '2026-12-01T06:00:00.000Z', title: '排队中', variantCount: 0 });
  const reopened = await groupsRoute.GET(
    new Request('http://localhost/api/projects/project-a/final-edit/groups?shotSetId=set-a&prefetch=1'),
    { params: Promise.resolve({ id: 'project-a' }) },
  );
  assert.deepEqual((await reopened.json()).groups.map((group: { id: string }) => group.id),
    ['group-pending', 'group-editing', 'group-latest'],
    'resume, autosave and preview each need their latest usable group');

  const previewCover = await coverFrameRoute.GET(
    new Request('http://localhost/api/final-edit-groups/group-latest/cover-frame?sourceKey=module4%3Avideo-a&timeUs=500000&preset=3x4&preview=1'),
    { params: Promise.resolve({ id: 'group-latest' }) },
  );
  assert.equal(previewCover.status, 200);
  assert.equal(previewCover.headers.get('Content-Type'), 'image/webp');
  assert.equal(previewCover.headers.get('X-Source-Fingerprint'), videoFingerprint);
  const staleCover = await coverFrameRoute.GET(
    new Request(`http://localhost/api/final-edit-groups/group-latest/cover-frame?sourceKey=module4%3Avideo-a&timeUs=500000&preset=3x4&preview=1&fingerprint=${'a'.repeat(64)}`),
    { params: Promise.resolve({ id: 'group-latest' }) },
  );
  assert.equal(staleCover.status, 409);
  assert.equal(staleCover.headers.get('X-Source-Fingerprint'), null);
  const previewCoverMetadata = await sharp(Buffer.from(await previewCover.arrayBuffer())).metadata();
  assert.deepEqual({ width: previewCoverMetadata.width, height: previewCoverMetadata.height, format: previewCoverMetadata.format }, {
    width: 640, height: 360, format: 'webp',
  });

  const prewarmScript = {
    version: 2,
    title: '预热封面',
    shotSetId: 'set-a',
    targetDurationSec: 2,
    fullScript: '一句口播',
    segments: [{
      shotId: 'shot-a',
      imageAssetId: 'image-a',
      narration: '一句口播',
      subtitle: '一句口播',
      rationale: '',
    }],
  };
  db.prepare(`INSERT INTO script_drafts (
    id, projectId, provider, model, inputSnapshot, outputJson, createdAt
  ) VALUES ('script-prewarm', 'project-a', 'fixture', 'fixture', '{}', ?, ?)`)
    .run(JSON.stringify(prewarmScript), '2026-12-01T05:00:00.000Z');
  fs.rmSync(path.join(storageRoot, '.preview-thumbnails'), { recursive: true, force: true });
  ffmpegSpawns = 0;
  const prewarmWarnings: string[] = [];
  const prepareWorkspace = createFinalEditWorkspace({
    db,
    storageRoot,
    runJobsInline: true,
    probeVideo: async () => ({ durationUs: 2_000_000, width: 640, height: 360, fps: 24 }),
    analyzeVideo: async () => ({
      summary: '可复用分析',
      sellingPoints: [],
      semanticTags: [],
      usableRanges: [{ startUs: 0, endUs: 2_000_000, qualityScore: 1 }],
      qualityIssues: [],
      coverFrameTimesUs: [],
    }),
    scoreSemanticMatrix: async () => ({ score_matrix: [[1]], hook_scores: [1] }),
    materializeCoverFrame: async () => undefined,
    synthesize: async ({ segments }) => {
      const relativePath = path.join('final-edits', 'narration', 'prewarm', 'narration.wav');
      const absolutePath = path.join(storageRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, 'fake narration');
      return {
        relativePath,
        durationUs: 1_500_000,
        segmentTimings: segments.map((segment, index) => ({
          segmentId: segment.segmentId,
          startUs: Math.round(index * 1_500_000 / segments.length),
          endUs: Math.round((index + 1) * 1_500_000 / segments.length),
        })),
        wordTimings: segments.map((segment, index) => ({
          text: segment.narration,
          startUs: Math.round(index * 1_500_000 / segments.length),
          endUs: Math.round((index + 1) * 1_500_000 / segments.length),
        })),
      };
    },
    warmPreview: async ({ relativePath }) => {
      const absolutePath = path.join(storageRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, 'preview');
      return { relativePath };
    },
    log: ({ message }) => prewarmWarnings.push(message),
  });
  const preparedJob = await prepareWorkspace.start({
    projectId: 'project-a',
    scriptDraftId: 'script-prewarm',
    count: 1,
    outputPreset: '3x4',
    providerId: 'vapi-qwen3-tts',
    voice: 'Cherry',
    speed: 1,
  });
  assert.equal(preparedJob.status, 'succeeded', JSON.stringify(db.prepare(
    'SELECT errorCode, errorMessage FROM final_edit_jobs WHERE id=?',
  ).get(preparedJob.id)));
  const preparedGroup = prepareWorkspace.load(preparedJob.groupId);
  assert.match(preparedGroup.variants[0].cover.sourceUrl ?? '', /[?&]preview=1(?:&|$)/);
  assert.equal(prewarmWarnings.length, 0, prewarmWarnings.join('\n'));
  const preparedFrames = fs.readdirSync(videoFrameDir).filter((name) => name.endsWith('.webp'));
  assert.equal(preparedFrames.length, 2, 'prepare should materialize one 480 thumbnail and one 960 cover preview');
  assert.equal(ffmpegSpawns, 2, 'prepare prewarm should extract exactly the missing thumbnail and cover preview');
  const spawnedAfterPrewarm = ffmpegSpawns;

  const currentPreparedGroup = prepareWorkspace.load(preparedJob.groupId);
  const preparedVariant = currentPreparedGroup.variants[0];
  assert.ok(preparedVariant.layoutInputHash);
  const presetSize = OUTPUT_PRESETS[preparedVariant.outputPreset];
  prepareWorkspace.apply({
    scope: 'group',
    groupId: preparedJob.groupId,
    expectedRevision: currentPreparedGroup.revision,
    type: 'set_packaging_config',
    variantId: preparedVariant.id,
    config: {
      ...currentPreparedGroup.packaging,
      enabled: true,
      template: 'overlay-poster',
      pointCues: [],
      pointCuesEdited: true,
      pointCuesLayoutVersion: 2,
      layoutRuntimeBundleVersion: 1,
      layoutResolution: {
        schemaVersion: 1,
        status: 'resolved',
        inputHash: preparedVariant.layoutInputHash,
        runtimeBundleVersion: 2,
        geometryManifestHash: 'a'.repeat(64),
        outputWidth: presetSize.width,
        outputHeight: presetSize.height,
        elements: {},
        validation: { frameCount: 0, digest: 'prewarm-parity' },
      },
    },
  });
  const packagingPreview = await packagingPreviewRoute.GET(
    new Request(`http://localhost/api/final-edit-groups/${preparedJob.groupId}/packaging-preview?variantId=${encodeURIComponent(preparedVariant.id)}&template=overlay-poster&format=html&sync=1&edit=1`),
    { params: Promise.resolve({ id: preparedJob.groupId }) },
  );
  const packagingPreviewBody = await packagingPreview.text();
  assert.equal(packagingPreview.status, 200, packagingPreviewBody);
  assert.doesNotMatch(packagingPreviewBody, /data-packaging-layout-pending/);
  assert.equal(ffmpegSpawns, spawnedAfterPrewarm,
    'packaging preview must reuse the prepared lightweight cover instead of extracting a second full-resolution frame');

  const handle = await open(videoFile);
  const handlePrototype = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const wholeFileReads = mock.method(handlePrototype, 'readFile');
  const chunkReads = mock.method(handlePrototype, 'read');
  try {
    const warmThumbnail = await groupThumbnailRoute.GET(
      new Request(`http://localhost/api/final-edit-groups/${preparedJob.groupId}/assets/video-a/thumbnail`),
      { params: Promise.resolve({ id: preparedJob.groupId, videoJobId: 'video-a' }) },
    );
    assert.equal(warmThumbnail.status, 200, await warmThumbnail.clone().text());
    const warmCover = await coverFrameRoute.GET(
      new Request(`http://localhost/api/final-edit-groups/${preparedJob.groupId}/cover-frame?sourceKey=module4%3Avideo-a&timeUs=${preparedGroup.variants[0].cover.frameTimeUs}&preset=3x4&preview=1`),
      { params: Promise.resolve({ id: preparedJob.groupId }) },
    );
    assert.equal(warmCover.status, 200, await warmCover.clone().text());
    assert.equal(wholeFileReads.mock.callCount(), 0, 'persisted witness must avoid full-file reads on warm requests');
    assert.ok(chunkReads.mock.calls.length > 0);
    for (const call of chunkReads.mock.calls) {
      const args: readonly unknown[] = call.arguments;
      assert.ok(typeof args[2] === 'number' && args[2] <= FILE_IDENTITY_WITNESS_BYTES,
        'warm requests must only read the bounded witness');
    }
    assert.equal(ffmpegSpawns, spawnedAfterPrewarm, 'prepared thumbnails and cover preview must be disk hits');
  } finally {
    chunkReads.mock.restore();
    wholeFileReads.mock.restore();
  }

  const cachedThumbnail = fs.readdirSync(videoFrameDir).find((name) => name.endsWith('-480.webp'));
  assert.ok(cachedThumbnail);
  fs.writeFileSync(path.join(videoFrameDir, cachedThumbnail), 'corrupt');
  const repairedThumbnail = await groupThumbnailRoute.GET(
    new Request(`http://localhost/api/final-edit-groups/${preparedJob.groupId}/assets/video-a/thumbnail`),
    { params: Promise.resolve({ id: preparedJob.groupId, videoJobId: 'video-a' }) },
  );
  assert.equal(repairedThumbnail.status, 200, await repairedThumbnail.clone().text());
  assert.equal(ffmpegSpawns, spawnedAfterPrewarm + 1, 'corrupt cache must self-heal with one extraction');
  assert.equal((await sharp(Buffer.from(await repairedThumbnail.arrayBuffer())).metadata()).format, 'webp');

  removePreviewThumbnails(storageRoot, videoFingerprint);
  assert.equal(fs.existsSync(videoFrameDir)
    ? fs.readdirSync(videoFrameDir).filter((name) => name.endsWith('.webp')).length : 0, 0);

  const imageHash = digest(fs.readFileSync(imagePath));
  const teamImageContext = {
    ...createLocalAccessContext(),
    kind: 'team' as const,
    authorizeFileRead: () => ({ fileId: 'image-a', seriesId: 'image-a', version: 1, sha256: imageHash }),
  };
  await runWithAccessContext(teamImageContext, () => imageThumbnailResponse(
    new Request('https://studio.example.test/api/images/inputs/source.png?thumbnail=1280'),
    imagePath,
    1280,
    storageRoot,
  ));
  const imageCache = path.join(storageRoot, '.preview-thumbnails', 'v2', '1280', `${imageHash}.webp`);
  assert.equal(fs.existsSync(imageCache), true);
  removePreviewThumbnails(storageRoot, imageHash);
  assert.equal(fs.existsSync(imageCache), false, 'physical deletion must remove 1280 image previews');

  const sourceRelative = path.relative(storageRoot, videoFile);
  await materializePreviewVideoFrame({
    storageRoot,
    sourcePath: sourceRelative,
    sourceFingerprint: videoFingerprint,
    frameBucket: 0,
    maxEdge: 480,
  });
  await runWithAccessContext(teamImageContext, () => imageThumbnailResponse(
    new Request('https://studio.example.test/api/images/inputs/source.png?thumbnail=1280'),
    imagePath,
    1280,
    storageRoot,
  ));
  process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES = '1';
  await materializePreviewVideoFrame({
    storageRoot,
    sourcePath: sourceRelative,
    sourceFingerprint: videoFingerprint,
    frameBucket: 24,
    maxEdge: 480,
  });
  const pruneDeadline = performance.now() + 5_000;
  while ((fs.existsSync(videoFrameDir) && fs.readdirSync(videoFrameDir).some((name) => name.endsWith('.webp')))
    && performance.now() < pruneDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(videoFrameDir) ? fs.readdirSync(videoFrameDir).some((name) => name.endsWith('.webp')) : false, false,
    'video-frame cache participates in the shared 2 GiB LRU');
  assert.equal(fs.existsSync(imageCache), false, 'one LRU budget covers both images and video frames');
  delete process.env.CREATIVE_STUDIO_PREVIEW_THUMBNAIL_MAX_BYTES;

  fs.copyFileSync(changedVideoFile, videoFile);
  const changedCover = await coverFrameRoute.GET(
    new Request('http://localhost/api/final-edit-groups/group-latest/cover-frame?sourceKey=module4%3Avideo-a&timeUs=500000&preset=3x4&preview=1'),
    { params: Promise.resolve({ id: 'group-latest' }) },
  );
  assert.equal(changedCover.status, 409, 'changed source content must reject stale cover metadata');
  const changedThumbnail = await groupThumbnailRoute.GET(
    new Request(`http://localhost/api/final-edit-groups/${preparedJob.groupId}/assets/video-a/thumbnail`),
    { params: Promise.resolve({ id: preparedJob.groupId, videoJobId: 'video-a' }) },
  );
  assert.equal(changedThumbnail.status, 409, 'changed source content must reject stale thumbnail metadata');

  console.log('PASS: media preview speed contract');
} finally {
  await stopPreviewThumbnailWarmup();
  db.close();
  closeDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
