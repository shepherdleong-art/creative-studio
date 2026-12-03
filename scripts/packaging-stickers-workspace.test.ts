// 运行：node scripts/packaging-stickers-workspace.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { PackagingStickerInstance } from '../lib/media-core/packaging-stickers.ts';
import { packagingLayoutNeedsRevalidation } from '../lib/media-core/packaging-preview-state.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-stickers-workspace-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const { createFinalEditWorkspace, FinalEditError } = await import('../lib/final-edit/workspace.ts');
const { initFinalEditSchema } = await import('../lib/final-edit/schema.ts');
const { packagingAutoLayoutInputHash } = await import('../lib/media-core/packaging-auto-layout-service.ts');
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, productName TEXT, model TEXT NOT NULL DEFAULT '', productCode TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL, exportDirName TEXT NOT NULL DEFAULT '', finalEditAutoUseLimit INTEGER DEFAULT 2, sellingPointsJson TEXT);
  CREATE TABLE shot_sets (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL);
  CREATE TABLE shots (id TEXT PRIMARY KEY, shotSetId TEXT NOT NULL, indexNum INTEGER NOT NULL, sourceImageId TEXT NOT NULL, latestGeneratedImageId TEXT);
  CREATE TABLE image_assets (id TEXT PRIMARY KEY, projectId TEXT, filename TEXT NOT NULL, path TEXT NOT NULL, mimeType TEXT NOT NULL DEFAULT 'image/png');
  CREATE TABLE script_drafts (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, inputSnapshot TEXT NOT NULL, outputJson TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE video_jobs (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT, shotId TEXT, sourceImageId TEXT, templateId TEXT, status TEXT NOT NULL, localVideoPath TEXT, filename TEXT, displayName TEXT, durationSec INTEGER, createdAt TEXT, prompt TEXT NOT NULL DEFAULT '');
`);
initFinalEditSchema(db);
db.prepare(`INSERT INTO projects (id, name, productCode, createdAt, sellingPointsJson) VALUES ('p1', '贴纸测试', 'ST-1', '2026-10-27 10:00:00', ?)`).run(JSON.stringify([{ title: '第一段' }]));
db.prepare(`INSERT INTO shot_sets (id, projectId, name) VALUES ('set-a', 'p1', '场景')`).run();
const imagePath = path.join(storageRoot, 's1.png');
fs.writeFileSync(imagePath, 'image');
db.prepare(`INSERT INTO image_assets (id, projectId, filename, path) VALUES ('img-s1', 'p1', 's1.png', ?)`).run(imagePath);
db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId) VALUES ('s1', 'set-a', 1, 'img-s1', 'img-s1')`).run();
const videoPath = path.join(storageRoot, 'videos', 'v1.mp4');
fs.writeFileSync(videoPath, 'video');
db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, shotId, status, localVideoPath, filename, displayName, durationSec) VALUES ('v1', 'p1', 'set-a', 's1', 'succeeded', ?, 'v1.mp4', '测试素材', 12)`).run(videoPath);
const script = {
  version: 2, title: '贴纸测试', coverTitleParts: { primary: '贴纸', secondary: '测试' },
  platform: '小红书', tone: '自然', targetDurationSec: 12, template: '种草', shotSetId: 'set-a',
  sellingPointMap: [], droppedShots: [], fullScript: '第一段',
  segments: [{ id: 'seg-1', shotId: 's1', imageAssetId: 'img-s1', narration: '第一段', subtitle: '第一段', rationale: '' }],
};
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson) VALUES ('script-1', 'p1', 'fake', 'fake', '{}', ?)`).run(JSON.stringify(script));

const workspace = createFinalEditWorkspace({
  db,
  storageRoot,
  runJobsInline: true,
  resolvePackagingLayout: async (input) => ({
    schemaVersion: 1, status: 'resolved', runtimeBundleVersion: 2, inputHash: packagingAutoLayoutInputHash(input),
    geometryManifestHash: 'a'.repeat(64), outputWidth: input.outputWidth, outputHeight: input.outputHeight,
    elements: {}, validation: { frameCount: 1, digest: 'fixture' },
  }),
  probeVideo: async () => ({ durationUs: 12_000_000, width: 720, height: 960, fps: 24 }),
  analyzeVideo: async () => ({
    summary: '测试素材', sellingPoints: [], semanticTags: [],
    usableRanges: [{ startUs: 0, endUs: 12_000_000, qualityScore: 1 }],
    qualityIssues: [], coverFrameTimesUs: [1_000_000],
  }),
  scoreSemanticMatrix: async () => ({ score_matrix: [[0.95]], hook_scores: [0.8] }),
  materializeCoverFrame: async () => undefined,
  prewarmPreviewMedia: async () => undefined,
  warmPreview: async ({ relativePath }) => {
    const absolutePath = path.join(storageRoot, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    if (!fs.existsSync(absolutePath)) fs.writeFileSync(absolutePath, 'preview');
    return { relativePath };
  },
  synthesize: async () => ({
    relativePath: 'final-edits/test/narration.wav', durationUs: 12_000_000,
    segmentTimings: [{ segmentId: 'seg-1', startUs: 0, endUs: 12_000_000 }],
    wordTimings: [{ text: '第一段', startUs: 0, endUs: 12_000_000 }],
  }),
});

const sticker: PackagingStickerInstance = {
  id: 'sticker_workspace', assetId: 'highlight', styleMode: 'follow-template', fixedStyle: null,
  startFrame: 20, endFrame: 68, centerXPct: 50, centerYPct: 40, visualWidthPct: 30,
  rotationDeg: 0, trackIndex: 0, animation: 'follow-template', origin: { kind: 'manual' },
};

try {
  const job = await workspace.start({
    projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
    providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
  });
  assert.equal(job.status, 'succeeded');
  const group = workspace.load(job.groupId);
  const variant = group.variants[0];
  assert.equal(group.packaging.stickers?.length, 6, '第二步生成成功时应已保存六张基础贴纸');
  assert.equal(group.packaging.layoutResolution?.status, 'resolved', '贴纸与已验证布局一同落库');
  assert.deepEqual(group.packaging.pointCues?.map((cue) => cue.text), ['第一段'], '自动布置贴纸时应同时保存卖点');
  assert.ok(group.packaging.stickers?.every((item) => item.origin.kind === 'auto'
    && item.startFrame >= variant.timeline.introFrames
    && item.endFrame <= variant.timeline.introFrames + variant.timeline.bodyFrames));
  await workspace.resumePrepareJob(job.id);
  assert.deepEqual(workspace.load(job.groupId).packaging.stickers, group.packaging.stickers, '重复恢复不得重生成贴纸');
  const withStickers = workspace.apply({
    scope: 'group', groupId: group.id, expectedRevision: group.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: { enabled: false, template: 'overlay-poster', varsOverrides: {}, stickers: [sticker], stickerDefaults: { animation: 'soft' } },
  }).view as typeof group;
  assert.equal(withStickers.packaging.stickers?.[0]?.id, 'sticker_workspace');
  assert.deepEqual(withStickers.packaging.stickerDefaults, { animation: 'soft' });

  const cleared = workspace.apply({
    scope: 'group', groupId: withStickers.id, expectedRevision: withStickers.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: { enabled: false, template: 'overlay-poster', varsOverrides: {}, stickers: [], stickerDefaults: { animation: 'none' } },
  }).view as typeof withStickers;
  assert.deepEqual(cleared.packaging.stickers, []);

  const restored = workspace.apply({
    scope: 'group', groupId: cleared.id, expectedRevision: cleared.revision,
    type: 'restore_packaging_revision', revision: withStickers.revision,
  }).view as typeof cleared;
  assert.equal(restored.packaging.stickers?.[0]?.id, 'sticker_workspace');
  assert.deepEqual(restored.subtitleCues, cleared.subtitleCues, '恢复包装不得改写字幕');
  assert.throws(
    () => workspace.apply({
      scope: 'group', groupId: restored.id, expectedRevision: restored.revision,
      type: 'set_packaging_config', variantId: variant.id,
      config: { enabled: false, template: 'overlay-poster', varsOverrides: {}, stickers: [{ ...sticker, endFrame: variant.timeline.bodyFrames + 21 }] },
    }),
    (error: unknown) => error instanceof FinalEditError && error.code === 'sticker_out_of_range',
  );
  const resolution = {
    schemaVersion: 1 as const, status: 'resolved' as const,
    inputHash: 'a'.repeat(64), runtimeBundleVersion: 2, geometryManifestHash: 'b'.repeat(64),
    outputWidth: 1080, outputHeight: 1440, elements: {}, validation: { frameCount: 0, digest: 'empty' },
  };
  const versioned = workspace.apply({
    scope: 'group', groupId: restored.id, expectedRevision: restored.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: {
      enabled: false, template: 'overlay-poster', varsOverrides: {},
      pointCuesLayoutVersion: 2, layoutRuntimeBundleVersion: 2, layoutResolution: resolution,
    },
  }).view as typeof restored;
  assert.equal(versioned.packaging.pointCuesLayoutVersion, 2);
  assert.equal(versioned.packaging.layoutRuntimeBundleVersion, 2);
  assert.equal(versioned.packaging.layoutResolution?.status, 'resolved');
  const stale = workspace.apply({
    scope: 'group', groupId: versioned.id, expectedRevision: versioned.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: { enabled: false, template: 'overlay-poster', varsOverrides: {} },
  }).view as typeof versioned;
  assert.equal(stale.packaging.pointCuesLayoutVersion, 2, '普通保存不得丢掉卖点布局版本');
  assert.equal(stale.packaging.layoutRuntimeBundleVersion, 2, '普通保存不得丢掉整片运行时版本');
  assert.equal(stale.packaging.layoutResolution?.status, 'resolved', '普通保存只能保留派生 Resolution，等待 hash 判定是否失效');
  const backgroundResolution = { ...resolution, inputHash: 'c'.repeat(64) };
  db.prepare('UPDATE final_edit_groups SET packagingJson=? WHERE id=?').run(
    JSON.stringify({ ...stale.packaging, layoutResolution: backgroundResolution }), stale.id,
  );
  const afterBackground = workspace.apply({
    scope: 'group', groupId: stale.id, expectedRevision: stale.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: {
      enabled: false, layoutResolutionOnly: true, layoutResolution: resolution,
      expectedPackagingJson: JSON.stringify(stale.packaging),
    },
  }).view as typeof stale;
  assert.equal(afterBackground.revision, stale.revision, '派生布局写入不得增加用户修订');
  assert.equal(afterBackground.packaging.layoutResolution?.status, 'resolved', '同内容派生变化不得造成布局 CAS 冲突');
  assert.throws(
    () => workspace.apply({
      scope: 'group', groupId: stale.id, expectedRevision: stale.revision,
      type: 'set_packaging_config', variantId: variant.id,
      config: { enabled: false, expectedPackagingJson: '{"enabled":true}' },
    }),
    (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict',
  );
  const beforeFlagged = workspace.load(stale.id);
  const historyBeforeFlagged = (db.prepare("SELECT count(*) AS n FROM final_edit_revisions WHERE scopeKind='group' AND scopeId=?").get(stale.id) as { n: number }).n;
  assert.throws(() => workspace.apply({
    scope: 'group', groupId: beforeFlagged.id, expectedRevision: beforeFlagged.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: { enabled: false, template: 'overlay-journal', varsOverrides: {title:'changed-without-history'}, stickers: [], layoutResolutionOnly: true },
  }));
  assert.deepEqual(workspace.load(stale.id).packaging, beforeFlagged.packaging, 'Invalid derived writes must leave user content unchanged');
  assert.equal((db.prepare("SELECT count(*) AS n FROM final_edit_revisions WHERE scopeKind='group' AND scopeId=?").get(stale.id) as { n: number }).n, historyBeforeFlagged);
  workspace.apply({
    scope: 'group', groupId: beforeFlagged.id, expectedRevision: beforeFlagged.revision,
    type: 'set_packaging_config', variantId: variant.id,
    config: { enabled: false, template: 'overlay-poster', varsOverrides: {}, pointCues: [] },
  });
  const clearedPoints = workspace.load(beforeFlagged.id).packaging;
  assert.deepEqual(clearedPoints.pointCues, [], '清空卖点需要保留显式空数组');
  assert.equal(clearedPoints.pointCuesEdited, true);

  db.prepare("UPDATE projects SET sellingPointsJson='[]' WHERE id='p1'").run();
  const hashBase = workspace.load(group.id);
  const hashEnabled = workspace.apply({
    scope: 'group', groupId: hashBase.id, expectedRevision: hashBase.revision,
    type: 'set_packaging_config', variantId: hashBase.variants[0].id,
    config: {
      enabled: true, template: 'overlay-poster', varsOverrides: {},
      layoutRuntimeBundleVersion: 2, layoutResolution: resolution,
      pointCues: [{ id: 'layout_hash_point', text: '布局哈希卖点', startSec: 1, endSec: 2 }],
    },
  }).view as typeof hashBase;
  const currentHash = hashEnabled.variants[0].layoutInputHash;
  assert.match(currentHash ?? '', /^[a-f0-9]{64}$/, 'workspace view must expose the current canonical layout input hash');
  assert.equal(hashEnabled.packaging.layoutResolution?.status, 'resolved');
  db.prepare('UPDATE final_edit_groups SET packagingJson=? WHERE id=?').run(
    JSON.stringify({
      ...hashEnabled.packaging,
      layoutResolution: { ...hashEnabled.packaging.layoutResolution!, inputHash: currentHash },
    }),
    hashEnabled.id,
  );
  const stableLayout = workspace.load(hashEnabled.id);
  assert.equal(
    packagingLayoutNeedsRevalidation(stableLayout.packaging, { width: 1080, height: 1440 }, stableLayout.variants[0].layoutInputHash!),
    false,
  );

  const framingBase = workspace.load(stableLayout.id);
  const framingVariant = framingBase.variants[0];
  const framingEdited = workspace.apply({
    scope: 'group', groupId: framingBase.id, expectedRevision: framingBase.revision,
    type: 'apply_cover_editor', variantId: framingVariant.id, expectedVariantRevision: framingVariant.revision,
    draft: {
      sourceKey: framingVariant.cover.sourceKey ?? 'module4:v1',
      frameTimeUs: framingVariant.cover.frameTimeUs,
      framing: { ...framingVariant.cover.framing, scale: framingVariant.cover.framing.scale === 1 ? 1.2 : 1 },
      coverTitleEnabled: framingBase.coverTitle.enabled,
      primary: { text: framingBase.coverTitle.primary.text, style: framingBase.textStyles['3x4'].coverPrimary },
      secondary: { text: framingBase.coverTitle.secondary.text, style: framingBase.textStyles['3x4'].coverSecondary },
    },
  }).view as typeof framingBase;
  assert.equal(framingEdited.variants[0].layoutInputHash, framingBase.variants[0].layoutInputHash,
    'framing-only cover editor edits must not change the layout input hash');
  assert.equal(framingEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(framingEdited.packaging, { width: 1080, height: 1440 }, framingEdited.variants[0].layoutInputHash!),
    false,
  );

  db.prepare("UPDATE final_edit_groups SET status='editing' WHERE id=?").run(framingEdited.id);
  const scriptEdited = workspace.apply({
    scope: 'group', groupId: framingEdited.id, expectedRevision: framingEdited.revision,
    type: 'set_mixcut_script_state',
    editedNarrationText: framingEdited.script.editedNarrationText,
    selectedMaterialKeys: framingEdited.script.selectedMaterialKeys,
    providerId: framingEdited.script.narrationConfig.providerId,
    voice: framingEdited.script.narrationConfig.voice,
    speed: framingEdited.script.narrationConfig.speed,
  }).view as typeof framingEdited;
  assert.equal(scriptEdited.variants[0].layoutInputHash, framingEdited.variants[0].layoutInputHash,
    'script-only edits with unchanged layout inputs must preserve the layout hash');
  assert.equal(scriptEdited.packaging.layoutResolution?.status, 'resolved', 'script-only edits must not corrupt resolved status');
  assert.equal(
    packagingLayoutNeedsRevalidation(scriptEdited.packaging, { width: 1080, height: 1440 }, scriptEdited.variants[0].layoutInputHash!),
    false,
  );

  const coverEdited = workspace.apply({
    scope: 'group', groupId: scriptEdited.id, expectedRevision: scriptEdited.revision,
    type: 'set_cover_title_part_text', part: 'primary', text: '新的封面主标题',
  }).view as typeof scriptEdited;
  assert.notEqual(coverEdited.variants[0].layoutInputHash, scriptEdited.variants[0].layoutInputHash,
    'primary title edits must change the layout input hash');
  assert.equal(coverEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(coverEdited.packaging, { width: 1080, height: 1440 }, coverEdited.variants[0].layoutInputHash!),
    true,
  );

  const subtitleEdited = workspace.apply({
    scope: 'group', groupId: coverEdited.id, expectedRevision: coverEdited.revision,
    type: 'set_cover_title_part_text', part: 'secondary', text: '新的封面副标题',
  }).view as typeof coverEdited;
  assert.notEqual(subtitleEdited.variants[0].layoutInputHash, coverEdited.variants[0].layoutInputHash,
    'secondary title edits must change the layout input hash');
  assert.equal(subtitleEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(subtitleEdited.packaging, { width: 1080, height: 1440 }, subtitleEdited.variants[0].layoutInputHash!),
    true,
  );

  const cue = subtitleEdited.subtitleCues[0];
  assert.ok(cue, 'fixture must have a subtitle cue');
  const cueEdited = workspace.apply({
    scope: 'group', groupId: subtitleEdited.id, expectedRevision: subtitleEdited.revision,
    type: 'set_subtitle_cue_text', cueId: cue.id, text: '新的字幕内容',
  }).view as typeof subtitleEdited;
  assert.notEqual(cueEdited.variants[0].layoutInputHash, subtitleEdited.variants[0].layoutInputHash,
    'cue text used by packaging vars must change the layout input hash');
  assert.equal(cueEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(cueEdited.packaging, { width: 1080, height: 1440 }, cueEdited.variants[0].layoutInputHash!),
    true,
  );

  const playbackEdited = workspace.apply({
    scope: 'group', groupId: cueEdited.id, expectedRevision: cueEdited.revision,
    type: 'set_narration_playback_rate', playbackRate: 1.2,
  }).view as typeof cueEdited;
  assert.notEqual(playbackEdited.variants[0].layoutInputHash, cueEdited.variants[0].layoutInputHash,
    'playback changes that alter total duration must change the layout input hash');
  assert.equal(playbackEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(playbackEdited.packaging, { width: 1080, height: 1440 }, playbackEdited.variants[0].layoutInputHash!),
    true,
  );

  db.prepare("UPDATE final_edit_groups SET status='ready' WHERE id=?").run(playbackEdited.id);
  const titleVariant = playbackEdited.variants[0];
  const titleCoverEdited = workspace.apply({
    scope: 'group', groupId: playbackEdited.id, expectedRevision: playbackEdited.revision,
    type: 'apply_cover_editor', variantId: titleVariant.id, expectedVariantRevision: titleVariant.revision,
    draft: {
      sourceKey: titleVariant.cover.sourceKey ?? 'module4:v1',
      frameTimeUs: titleVariant.cover.frameTimeUs,
      framing: titleVariant.cover.framing,
      coverTitleEnabled: playbackEdited.coverTitle.enabled,
      primary: { text: '封面编辑器中的新主标题', style: playbackEdited.textStyles['3x4'].coverPrimary },
      secondary: { text: playbackEdited.coverTitle.secondary.text, style: playbackEdited.textStyles['3x4'].coverSecondary },
    },
  }).view as typeof playbackEdited;
  assert.notEqual(titleCoverEdited.variants[0].layoutInputHash, playbackEdited.variants[0].layoutInputHash,
    'changed-hash cover editor title edits must still revalidate');
  assert.equal(titleCoverEdited.packaging.layoutResolution?.status, 'resolved');
  assert.equal(
    packagingLayoutNeedsRevalidation(titleCoverEdited.packaging, { width: 1080, height: 1440 }, titleCoverEdited.variants[0].layoutInputHash!),
    true,
  );
  console.log('贴纸 workspace 测试通过：持久化、清空、独立历史恢复和正文边界。');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
