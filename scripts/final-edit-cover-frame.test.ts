import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import { materializeCoverFrame, resolveCoverFrameSource, CoverFrameError } from '../lib/final-edit/cover-frame.ts';
import { initFinalEditSchema } from '../lib/final-edit/schema.ts';
import { createLocalAccessContext, runWithAccessContext } from '../lib/media-core/access-context.ts';
import { resolveVerifiedPreviewVideoSource } from '../lib/final-edit/video-preview-source.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-cover-frame-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT,
    status TEXT NOT NULL, localVideoPath TEXT, rejectedAt TEXT, rejectReason TEXT,
    durationSec INTEGER DEFAULT 99, shotId TEXT, displayName TEXT, filename TEXT,
    sourceImageId TEXT, templateId TEXT, createdAt TEXT
  );
  CREATE TABLE shots (id TEXT PRIMARY KEY, shotSetId TEXT, latestGeneratedImageId TEXT, indexNum INTEGER);
  CREATE TABLE image_assets (id TEXT PRIMARY KEY, filename TEXT);
`);
initFinalEditSchema(db);

function insertGroup(id: string, projectId: string, shotSetId: string) {
  db.prepare(`
    INSERT INTO final_edit_groups (
      id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash,
      narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision,
      createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, '{}', ?, '{}', '{}', '{}', 'ready', 'ready', 0, ?, ?)
  `).run(id, projectId, `draft-${id}`, shotSetId, `hash-${id}`, '2026-07-24T00:00:00.000Z', '2026-07-24T00:00:00.000Z');
}

insertGroup('group-a', 'project-a', 'set-a');
insertGroup('group-b', 'project-a', 'set-b');

const moduleVideo = path.join(storageRoot, 'videos', 'module.mp4');
await runFfmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=640x360:rate=24',
  '-pix_fmt', 'yuv420p', '-y', moduleVideo,
]);
let moduleFingerprint = crypto.createHash('sha256').update(fs.readFileSync(moduleVideo)).digest('hex');
db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, status, localVideoPath) VALUES ('video-a', 'project-a', 'set-a', 'succeeded', ?)`).run(moduleVideo);
const sourceInput = { db, storageRoot, projectId: 'project-a', shotSetId: 'set-a', videoJobId: 'video-a' };
const openSync = fs.openSync;
const syncOpen = mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
  assert.notEqual(args[0], moduleVideo, 'uncached thumbnail hashing must use asynchronous file I/O');
  return openSync(...args);
});
try {
  const unanalyzed = await resolveVerifiedPreviewVideoSource(sourceInput);
  assert.equal(unanalyzed.fingerprint, moduleFingerprint);
  assert.ok(unanalyzed.durationUs > 0);
  const cover = await materializeCoverFrame({
    db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: Infinity, preset: '3x4', preview: true,
  });
  assert.equal(cover.sourceFingerprint, moduleFingerprint);
  assert.equal(cover.durationUs, 2_000_000);
  assert.equal(cover.frameTimeUs, 1_958_333, 'manual covers clamp against the file, even when the requested job duration was 99s');
} finally {
  syncOpen.mock.restore();
}
db.prepare(`
  INSERT INTO final_edit_asset_analysis (
    videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion,
    status, mediaJson, generatedJson, updatedAt
  ) VALUES ('video-a', 'set-a', ?, 'test', 'test', '2', 'succeeded', ?, '{}', ?)
`).run(moduleFingerprint, JSON.stringify({ durationUs: 2_000_000, fps: 24, width: 640, height: 360 }), '2026-07-24T00:00:00.000Z');

const largeVideo = path.join(storageRoot, 'videos', 'module-large.mp4');
await runFfmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=1600x1000:rate=24',
  '-pix_fmt', 'yuv420p', '-y', largeVideo,
]);
const largeFingerprint = crypto.createHash('sha256').update(fs.readFileSync(largeVideo)).digest('hex');
db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, status, localVideoPath)
  VALUES ('video-large', 'project-a', 'set-a', 'succeeded', ?)`).run(largeVideo);
db.prepare(`
  INSERT INTO final_edit_asset_analysis (
    videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion,
    status, mediaJson, generatedJson, updatedAt
  ) VALUES ('video-large', 'set-a', ?, 'test', 'test', '2', 'succeeded', ?, '{}', ?)
`).run(largeFingerprint, JSON.stringify({ durationUs: 2_000_000, fps: 24, width: 1600, height: 1000 }), '2026-07-24T00:00:00.000Z');

const externalRelativePath = path.join('final-edits', 'projects', 'project-a', 'groups', 'set-a', 'materials', 'external.mp4');
const externalVideo = path.join(storageRoot, externalRelativePath);
fs.mkdirSync(path.dirname(externalVideo), { recursive: true });
fs.copyFileSync(moduleVideo, externalVideo);
const externalFingerprint = crypto.createHash('sha256').update(fs.readFileSync(externalVideo)).digest('hex');
db.prepare(`
  INSERT INTO final_edit_external_assets (
    id, projectId, shotSetId, originalFilename, relativePath, mimeType, mediaKind,
    durationUs, width, height, fileFingerprint, status, createdAt
  ) VALUES ('external-a', 'project-a', 'set-a', 'external.mp4', ?, 'video/mp4', 'video',
    2000000, 640, 360, ?, 'ready', ?)
`).run(externalRelativePath, externalFingerprint, '2026-07-24T00:00:00.000Z');
db.prepare(`
  INSERT INTO final_edit_asset_analysis (
    videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion,
    status, mediaJson, generatedJson, updatedAt
  ) VALUES ('external-asset-external-a', 'set-a', ?, 'test', 'test', '2', 'succeeded', ?, '{}', ?)
`).run(externalFingerprint, JSON.stringify({ durationUs: 2_000_000, fps: 24, width: 640, height: 360 }), '2026-07-24T00:00:00.000Z');

const denied = new Error('fixture file grant denied');
const deniedContext = {
  ...createLocalAccessContext(), kind: 'team' as const,
  authorizeFileRead() { throw denied; },
};
await assert.rejects(runWithAccessContext(deniedContext, () => resolveVerifiedPreviewVideoSource(sourceInput)),
  (error: unknown) => error === denied);
for (const sourceKey of ['module4:video-a', 'external:external-a']) {
  await assert.rejects(runWithAccessContext(deniedContext, () => materializeCoverFrame({
    db, storageRoot, groupId: 'group-a', sourceKey, timeUs: 0, preset: '3x4', preview: true,
  })), (error: unknown) => error === denied);
}
assert.equal(db.prepare('SELECT COUNT(*) FROM final_edit_asset_analysis WHERE sourceIdentityJson IS NOT NULL').pluck().get(),
  0, 'a denied source must never refresh the stored witness');

const first = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 410_000, preset: '3x4' });
assert.ok(fs.existsSync(first.absolutePath));
assert.deepEqual(fs.readFileSync(first.absolutePath).subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]), '必须输出真实 JPEG');
assert.deepEqual(await sharp(first.absolutePath).metadata().then(({ width, height, format }) => ({ width, height, format })), { width: 640, height: 360, format: 'jpeg' }, '截帧必须保留完整源画面，裁切只由共享 framing geometry 完成');
assert.equal(first.sourceKey, 'module4:video-a');
assert.equal(first.frameTimeUs, 375_000, '截帧时间必须落到 1/24 秒桶');
const preview = await materializeCoverFrame({
  db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 410_000, preset: '3x4', preview: true,
});
assert.equal(preview.mimeType, 'image/webp');
assert.ok(preview.relativePath.startsWith(path.join('.preview-thumbnails', 'video-frames')));
assert.deepEqual(
  await sharp(fs.readFileSync(preview.absolutePath)).metadata().then(({ width, height, format }) => ({ width, height, format })),
  { width: 640, height: 360, format: 'webp' },
  '预览封面必须是不放大源画面的轻量 WebP',
);
assert.notEqual(preview.relativePath, first.relativePath, '预览封面不得覆盖导出用原分辨率帧');
const adjacentFrames = await Promise.all([41_667, 83_333].map((timeUs) => materializeCoverFrame({
  db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs, preset: '3x4', preview: true,
})));
assert.deepEqual(adjacentFrames.map((frame) => frame.frameTimeUs), [41_667, 83_333]);
assert.notEqual(adjacentFrames[0].relativePath, adjacentFrames[1].relativePath, '相邻帧必须使用不同的预览缓存');
const largePreview = await materializeCoverFrame({
  db,
  storageRoot,
  groupId: 'group-a',
  sourceKey: 'module4:video-large',
  timeUs: 410_000,
  preset: '3x4',
  preview: true,
});
assert.deepEqual(
  await sharp(fs.readFileSync(largePreview.absolutePath)).metadata()
    .then(({ width, height, format }) => ({ width, height, format })),
  { width: 960, height: 600, format: 'webp' },
  '预览封面必须把大于 960px 的源画面缩到最大边 960',
);
const largeDefault = await materializeCoverFrame({
  db,
  storageRoot,
  groupId: 'group-a',
  sourceKey: 'module4:video-large',
  timeUs: 410_000,
  preset: '3x4',
});
assert.equal(largeDefault.mimeType, 'image/jpeg');
assert.deepEqual(
  await sharp(fs.readFileSync(largeDefault.absolutePath)).metadata()
    .then(({ width, height, format }) => ({ width, height, format })),
  { width: 1600, height: 1000, format: 'jpeg' },
  '默认/导出封面必须保留完整原分辨率',
);

if (process.platform === 'win32') {
  // Keep the source path short enough for ordinary reads while the generated
  // preview's staging JPEG exceeds the Windows filename limit in libvips.
  const deepStorageRoot = path.join(root, 'x'.repeat(Math.max(1, 120 - root.length)), 'storage');
  fs.mkdirSync(deepStorageRoot, { recursive: true });
  const deepSource = path.join(deepStorageRoot, 'large.mp4');
  fs.copyFileSync(largeVideo, deepSource);
  const setLargeVideoPath = db.prepare("UPDATE video_jobs SET localVideoPath=? WHERE id='video-large'");
  setLargeVideoPath.run(deepSource);
  try {
    const cover = await materializeCoverFrame({
      db, storageRoot: deepStorageRoot, groupId: 'group-a', sourceKey: 'module4:video-large',
      timeUs: 410_000, preset: '3x4', preview: true,
    });
    assert.deepEqual(
      await sharp(fs.readFileSync(cover.absolutePath)).metadata()
        .then(({ width, height, format }) => ({ width, height, format })),
      { width: 960, height: 600, format: 'webp' },
      'Windows 深目录也必须返回可解码的封面预览',
    );
  } finally {
    setLargeVideoPath.run(largeVideo);
  }
}

const sameBucket = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'video-a', timeUs: 416_000, preset: '3x4' });
assert.equal(sameBucket.relativePath, first.relativePath, '内部兼容 sourceKey 和同一 1/24 秒桶必须复用缓存');

const landscape = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 410_000, preset: '16x9' });
assert.notEqual(landscape.relativePath, first.relativePath, '不同输出比例不得复用缓存');
assert.deepEqual(await sharp(landscape.absolutePath).metadata().then(({ width, height }) => ({ width, height })), { width: 640, height: 360 });

const portrait = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'external:external-a', timeUs: Number.POSITIVE_INFINITY, preset: '9x16' });
assert.equal(portrait.sourceKey, 'external:external-a');
assert.equal(portrait.frameTimeUs, 1_958_333, '必须 clamp 到最后一个安全帧');
assert.deepEqual(await sharp(portrait.absolutePath).metadata().then(({ width, height }) => ({ width, height })), { width: 640, height: 360 });
const externalCompat = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'external-asset-external-a', timeUs: 2_500_000, preset: '9x16' });
assert.equal(externalCompat.relativePath, portrait.relativePath, '外部素材内部兼容 key 必须归一化并 clamp 到同一缓存');

const changedVideo = path.join(root, 'changed.mp4');
await runFfmpeg([
  '-f', 'lavfi', '-i', 'color=c=blue:duration=2:size=640x360:rate=24',
  '-pix_fmt', 'yuv420p', '-y', changedVideo,
]);
fs.copyFileSync(changedVideo, moduleVideo);
moduleFingerprint = crypto.createHash('sha256').update(fs.readFileSync(moduleVideo)).digest('hex');
db.prepare(`UPDATE final_edit_asset_analysis SET fileFingerprint=? WHERE videoJobId='video-a'`).run(moduleFingerprint);
const changedFingerprint = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 410_000, preset: '3x4' });
assert.notEqual(changedFingerprint.relativePath, first.relativePath, '源文件 fingerprint 变化必须使缓存失效');

await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-b', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'cover_source_not_found',
  '不得跨 shotSet 读取模块 4 素材',
);
db.prepare(`UPDATE final_edit_groups SET status='running' WHERE id='group-a'`).run();
await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'cover_source_not_found',
  '普通预览请求不得读取尚未完成最终提交的成片组',
);
const pendingPreparePreview = await materializeCoverFrame({
  db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4', preview: true,
  allowPendingGroup: true,
});
assert.ok(fs.existsSync(pendingPreparePreview.absolutePath), 'prepare 预热可在最终成功提交前安全复用同一来源校验');
const abortedCover = new AbortController();
abortedCover.abort();
await assert.rejects(
  materializeCoverFrame({
    db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 500_000, preset: '3x4',
    preview: true, allowPendingGroup: true, signal: abortedCover.signal,
  }),
  (error: unknown) => error instanceof Error && error.name === 'AbortError',
  'prepare 的取消信号必须贯穿封面预热',
);
db.prepare(`UPDATE final_edit_groups SET status='ready' WHERE id='group-a'`).run();
db.prepare(`UPDATE final_edit_groups SET status='editing' WHERE id='group-a'`).run();
await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'cover_source_not_found',
  '只有已完成准备的成片组可以请求封面帧',
);
db.prepare(`UPDATE final_edit_groups SET status='ready' WHERE id='group-a'`).run();
db.prepare(`UPDATE video_jobs SET status='failed' WHERE id='video-a'`).run();
await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'cover_source_not_found',
);
db.prepare(`UPDATE video_jobs SET status='succeeded' WHERE id='video-a'`).run();
db.prepare(`UPDATE video_jobs SET rejectedAt='2026-08-30 13:00:00', rejectReason='画面重复' WHERE id='video-a'`).run();
const rejectedSourceFrame = await materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' });
assert.ok(fs.existsSync(rejectedSourceFrame.absolutePath), '已在成片中使用的视频被剔除后仍必须能读取已有封面来源');
db.prepare(`UPDATE video_jobs SET rejectedAt=NULL, rejectReason=NULL WHERE id='video-a'`).run();

db.prepare(`UPDATE final_edit_asset_analysis SET fileFingerprint='stale' WHERE videoJobId='video-a'`).run();
await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'source_fingerprint_changed',
  '磁盘内容与分析指纹不一致时必须拒绝',
);
db.prepare(`UPDATE final_edit_asset_analysis SET fileFingerprint=? WHERE videoJobId='video-a'`).run(moduleFingerprint);

db.prepare(`UPDATE final_edit_asset_analysis SET status='failed' WHERE videoJobId='video-a'`).run();
const isChanged = (error: unknown) => error instanceof CoverFrameError && error.code === 'source_fingerprint_changed' && error.status === 409;
for (const [sourceKey, analysisKey, expected] of [
  ['module4:video-a', 'video-a', moduleFingerprint], ['external:external-a', 'external-asset-external-a', externalFingerprint],
]) {
  const input = { db, storageRoot, groupId: 'group-a', sourceKey, timeUs: Infinity, preset: '3x4' as const };
  for (const status of ['failed', 'pending']) {
    db.prepare('UPDATE final_edit_asset_analysis SET status=?, mediaJson=?, fileFingerprint=? WHERE videoJobId=?')
      .run(status, '{"durationUs":99000000}', expected, analysisKey);
    const frame = await materializeCoverFrame(input);
    assert.equal(frame.sourceFingerprint, expected);
    assert.equal(frame.durationUs, 2_000_000);
    assert.equal(frame.frameTimeUs, 1_958_333);
    db.prepare('UPDATE final_edit_asset_analysis SET fileFingerprint=? WHERE videoJobId=?').run('a'.repeat(64), analysisKey);
    await assert.rejects(materializeCoverFrame(input), isChanged);
    assert.throws(() => resolveCoverFrameSource(input), isChanged);
  }
  db.prepare('DELETE FROM final_edit_asset_analysis WHERE videoJobId=?').run(analysisKey);
  const frame = await materializeCoverFrame(input);
  assert.equal(frame.sourceFingerprint, expected);
  assert.equal(frame.durationUs, 2_000_000);
  await assert.rejects(runWithAccessContext(deniedContext, () => materializeCoverFrame(input)), error => error === denied);
  const staleGrant = { ...createLocalAccessContext(), kind: 'team' as const,
    authorizeFileRead: () => ({ fileId: 'fixture', seriesId: 'fixture', version: 1, sha256: 'a'.repeat(64) }) };
  await assert.rejects(runWithAccessContext(staleGrant, () => materializeCoverFrame(input)), isChanged);
}

// A cover-only source never reaches timeline verification. Exercise its save, reload and export explicitly.
const { createFinalEditWorkspace, FinalEditError } = await import('../lib/final-edit/workspace.ts');
const unexpected = async (): Promise<never> => { throw new Error('cover editing must not start a generation job'); };
const workspace = createFinalEditWorkspace({ db, storageRoot, probeVideo: unexpected, analyzeVideo: unexpected, synthesize: unexpected });
db.prepare(`INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, createdAt, updatedAt)
  VALUES ('cover-only', 'group-a', 1, '3x4', '{"fps":24,"introFrames":20,"bodyFrames":0,"clips":[]}', '{}', '{}', 'now', 'now')`).run();
const styles = workspace.load('group-a').textStyles['3x4'];
const frameInput = { db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '3x4' as const };
const seen = await materializeCoverFrame({ ...frameInput, preview: true });
const command = {
  scope: 'group', groupId: 'group-a', expectedRevision: 0, type: 'apply_cover_editor', variantId: 'cover-only', expectedVariantRevision: 0,
  draft: { sourceKey: frameInput.sourceKey, sourceFingerprint: seen.sourceFingerprint, frameTimeUs: 0,
    framing: { scale: 1, offsetX: 0, offsetY: 0 }, coverTitleEnabled: false,
    primary: { text: '', style: styles.coverPrimary }, secondary: { text: '', style: styles.coverSecondary } },
} as const;
const isWorkspaceChanged = (error: unknown) => error instanceof FinalEditError && error.code === 'source_fingerprint_changed' && error.status === 409;
fs.copyFileSync(externalVideo, moduleVideo);
assert.throws(() => workspace.apply(command), isWorkspaceChanged);
assert.equal(workspace.load('group-a').revision, 0);
assert.equal(workspace.load('group-a').variants[0].revision, 0);
fs.copyFileSync(changedVideo, moduleVideo);
workspace.apply(command);
const saved = workspace.load('group-a').variants[0];
assert.equal(saved.cover.sourceFingerprint, moduleFingerprint);
const previewPin = new URL(saved.cover.sourceUrl!, 'http://localhost').searchParams.get('fingerprint');
assert.equal(previewPin, moduleFingerprint);
db.prepare(`UPDATE final_edit_groups SET narrationAudioPath='fixture.wav' WHERE id='group-a'`).run();
db.prepare(`INSERT INTO final_edit_overlay_bundles (id, groupId, outputPreset, groupRevision, specHash, manifestJson, relativeDir, status, createdAt)
  VALUES ('bundle', 'group-a', '3x4', 1, 'fixture', '{}', 'bundle', 'ready', 'now')`).run();
fs.copyFileSync(externalVideo, moduleVideo);
await assert.rejects(materializeCoverFrame({ ...frameInput, preview: true, expectedFingerprint: previewPin! }), isChanged);
const render = { groupId: 'group-a', variantId: saved.id, expectedGroupRevision: 1, expectedVariantRevision: saved.revision, overlayBundleId: 'bundle' };
await assert.rejects(workspace.enqueueRender(render), isWorkspaceChanged);
db.prepare(`INSERT INTO final_edit_asset_analysis (videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status, mediaJson, updatedAt)
  VALUES ('video-a', 'set-a', ?, 'fixture', 'fixture', '2', 'succeeded', '{"durationUs":2000000}', 'now')`).run(externalFingerprint);
await assert.rejects(workspace.enqueueRender(render), isWorkspaceChanged, 'reanalysis of the replacement cannot change the saved cover');
assert.equal(db.prepare("SELECT count(*) FROM final_edit_jobs WHERE kind='render'").pluck().get(), 0);

const outside = path.join(root, 'outside.mp4');
fs.copyFileSync(moduleVideo, outside);
db.prepare(`UPDATE video_jobs SET localVideoPath=? WHERE id='video-a'`).run(outside);
await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'video-a', timeUs: 0, preset: '3x4' }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'unsafe_path',
  '不得读取 storage 之外的路径',
);

await assert.rejects(
  materializeCoverFrame({ db, storageRoot, groupId: 'group-a', sourceKey: 'module4:video-a', timeUs: 0, preset: '1x1' as never }),
  (error: unknown) => error instanceof CoverFrameError && error.code === 'invalid_output_preset',
);

db.close();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
console.log('final-edit-cover-frame tests passed');
