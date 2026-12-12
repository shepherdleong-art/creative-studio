/**
 * 检查成片片段级编辑(等长 trim / 等长 replace)与编辑器数据视图。
 *
 * 覆盖契约:
 * 1. 视图:clips / narration / subtitleCues / cover / music / poolAssets(含
 *    excluded 与全批次维度 usedByPlanIds)、editable / editRevision;
 * 2. trim:等长校验(±1 帧取整误差内规整回原长度)、长度不符拒绝、越素材时长拒绝、
 *    无变化幂等短路;
 * 3. replace:成功(窗口从 0 起、assetId 与 contentFingerprint 同步为池记录)、
 *    非池素材/已排除/时长不足拒绝、同素材同窗口幂等短路;
 * 4. 生效编辑删除 $.review(审核重置)且 editRevision 递增;
 * 5. 门禁:stopped / draft(未冻结)批次拒绝,跨批次/不存在计划拒绝;
 * 6. renderRequestKey 含 editRevision:编辑后既有 succeeded 渲染任务不会吞掉
 *    新渲染(同 key 幂等去重,新 key 建新任务);
 * 7. 口播音频解析:有口播出绝对路径,无口播 404 领域错误。
 */

import assert from 'node:assert/strict';
import { videoTrimRange } from '../components/batch-production/review/video-trim.ts';
import { materialDropInGap } from '../components/batch-production/review/material-drop.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { BATCH_SCHEMA_MIGRATIONS } from '../lib/batch-production/schema.ts';
import { createAsset, createAnalysisVersion } from '../lib/batch-production/assets.ts';
import { createBatchProduction, createBatchProductionVersion, addAssetToPool } from '../lib/batch-production/versions.ts';
import { createProjectScript, snapshotScriptIntoBatch } from '../lib/batch-production/scripts.ts';
import { createOutputPlansForSnapshot, createOutputVersion } from '../lib/batch-production/plans.ts';
import { setBatchAssetExclusion } from '../lib/batch-production/allocation-store.ts';
import { setBatchPlanReviews, readBatchPlanReview } from '../lib/batch-production/review.ts';
import {
  applyBatchOutputClipEdit,
  getBatchOutputArrangementView,
} from '../lib/batch-production/output-arrangement.ts';
import { scheduleRenderAfterCoverChange } from '../lib/batch-production/phase-e.ts';
import { editBatchOutput, changeBatchOutputCoverFrame } from '../lib/batch-production/output-editing.ts';
import { resolveCoverContractHash, resolveFullRenderContractHash } from '../lib/batch-production/cover-contract.ts';
import { resolveBatchOutputNarrationAudio } from '../lib/batch-production/output-media.ts';
import { BatchDomainError } from '../lib/batch-production/errors.ts';
import { batchSourceWarnings } from '../lib/batch-production/source-conflicts.ts';
import type { FinalEditPackagingConfig } from '../lib/media-core/packaging-vars.ts';
import type { PackagingStickerInstance } from '../lib/media-core/packaging-stickers.ts';

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-clip-edit-'));

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO projects (id, name) VALUES ('project-1', '测试项目');`);
db.exec(`CREATE TABLE IF NOT EXISTS batch_schema_migrations (version INTEGER PRIMARY KEY, appliedAt TEXT NOT NULL)`);
for (const migration of BATCH_SCHEMA_MIGRATIONS) {
  db.exec(migration.sql);
  db.prepare(`INSERT INTO batch_schema_migrations (version, appliedAt) VALUES (?, ?)`).run(migration.version, new Date().toISOString());
}
db.exec(`
  CREATE TABLE IF NOT EXISTS final_edit_bgm_tracks (
    id TEXT PRIMARY KEY,
    relativePath TEXT NOT NULL,
    fileFingerprint TEXT NOT NULL,
    durationUs INTEGER NOT NULL,
    status TEXT NOT NULL
  );
  INSERT INTO final_edit_bgm_tracks (id, relativePath, fileFingerprint, durationUs, status)
  VALUES ('bgm-b', 'bgm/b.mp3', 'sha256:bb-live', 15_000_000, 'ready');
`);

const projectId = 'project-1';
const batchId = createBatchProduction(db, projectId, '片段编辑批次');
const versionId = createBatchProductionVersion(db, batchId, {
  copyCount: 2,
  defaultsJson: {
    batchBgmParams: { gainDb: -12, fadeInSec: 2, fadeOutSec: 3 },
    batchMusicPool: [
      { trackId: 'bgm-a', relativePath: 'bgm/a.mp3', fileFingerprint: fingerprintOf('bgm-a'), durationUs: 12_000_000 },
      { trackId: 'bgm-b', relativePath: 'bgm/b.mp3', fileFingerprint: fingerprintOf('bgm-b'), durationUs: 15_000_000 },
    ],
  },
});
const scriptId = createProjectScript(db, projectId, {
  sourceKind: 'script_draft',
  sourceId: 'script-1',
  title: '脚本一',
  bodyText: JSON.stringify({ segments: [
    { id: 'segment-1', text: '开场', startUs: 0, endUs: 2_000_000 },
    { id: 'segment-2', text: '卖点', startUs: 2_000_000, endUs: 4_000_000 },
  ] }),
  sourceVersion: 'v1',
});
const snapshotId = snapshotScriptIntoBatch(db, versionId, { scriptId, copyCount: 2 });
const plans = createOutputPlansForSnapshot(db, versionId, snapshotId);

function fingerprintOf(key: string): string {
  return `sha256:${key.repeat(64).slice(0, 64)}`;
}

function addPoolAsset(key: string, durationUs: number, mediaJson?: Record<string, unknown>): string {
  const assetId = createAsset(db, {
    projectId,
    sourceKind: 'managed',
    locationJson: { key },
    contentFingerprint: fingerprintOf(key),
    mediaKind: 'video',
    mediaJson,
  });
  const analysisId = createAnalysisVersion(db, {
    assetId,
    analyzerVersion: 'test',
    providerId: 'test',
    model: 'test',
    analysisJson: { durationUs, usableRanges: [{ startUs: 0, endUs: durationUs, qualityScore: 1 }] },
  });
  addAssetToPool(db, versionId, { assetId, analysisId });
  return assetId;
}

const assetA = addPoolAsset('aa', 8_000_000, { displayName: '素材甲', durationSec: 8 });
const assetB = addPoolAsset('bb', 8_000_000, { filename: '素材乙.mp4', durationSec: 8 });
const assetC = addPoolAsset('cc', 8_000_000);
const assetD = addPoolAsset('dd', 1_500_000);
const assetE = addPoolAsset('ee', 8_000_000);
const assetShort = addPoolAsset('gh', 400_000);
// 项目内存在但未进冻结池的素材:replace 必须拒绝。
const assetNotInPool = createAsset(db, {
  projectId,
  sourceKind: 'managed',
  locationJson: { key: 'ff' },
  contentFingerprint: fingerprintOf('ff'),
  mediaKind: 'video',
});

db.prepare(`UPDATE batch_production_versions SET inputState = 'frozen', frozenAt = '2026-08-24T00:00:00.000Z' WHERE id = ?`).run(versionId);
db.prepare(`UPDATE batch_productions SET status = 'running', currentVersionId = ? WHERE id = ?`).run(versionId, batchId);
setBatchAssetExclusion(db, projectId, versionId, assetE, '测试排除');

function makeClip(clipId: string, segmentId: string, assetId: string, sourceStartUs: number, sourceEndUs: number, timelineStartUs: number, timelineEndUs: number) {
  return {
    clipId,
    segmentId,
    sourceSegmentId: segmentId,
    assetId,
    contentFingerprint: fingerprintOf(assetId === assetA ? 'aa' : assetId === assetB ? 'bb' : 'cc'),
    sourceStartUs,
    sourceEndUs,
    timelineStartUs,
    timelineEndUs,
    locked: false,
    reason: 'test',
    semanticScore: 0.9,
  };
}

const outputVersionId = createOutputVersion(db, plans[0], {
  arrangementJson: {
    schemaVersion: 'test-arrangement',
    preset: '3:4',
    fps: 24,
    targetDurationUs: 4_000_000,
    clips: [
      makeClip('clip-1', 'segment-1', assetA, 1_000_000, 3_000_000, 0, 2_000_000),
      makeClip('clip-2', 'segment-2', assetB, 0, 2_000_000, 2_000_000, 4_000_000),
    ],
    cover: { assetId: assetA, timeUs: 1_500_000 },
    colorSnapshots: {},
    audio: { ready: true, productionReady: true, status: 'ready', reason: '' },
    narration: {
      ready: true,
      productionReady: true,
      status: 'ready',
      durationUs: 4_000_000,
      reason: '',
      mode: 'local_ready',
      audioRelativePath: 'batch-narration/test/narration.wav',
    },
    subtitle: {
      ready: true,
      productionReady: false,
      status: 'estimated',
      cues: [{ id: 'cue-1', sourceSegmentId: 'segment-1', text: '开场', startUs: 0, endUs: 2_000_000, timingSource: 'estimated' }],
    },
    music: { trackId: 'bgm-a' },
    warnings: [],
    blockers: [],
  },
});
createOutputVersion(db, plans[1], {
  arrangementJson: {
    clips: [makeClip('clip-9', 'segment-1', assetC, 0, 2_000_000, 0, 2_000_000)],
    cover: { assetId: null, timeUs: null },
    narration: { ready: false, productionReady: false, status: 'pending', durationUs: null, reason: '' },
    subtitle: { ready: false, productionReady: false, status: 'pending', cues: [] },
    music: { trackId: null },
  },
});

function currentArrangement(planId: string): Record<string, unknown> {
  const row = db.prepare(`
    SELECT o.arrangementJson
    FROM batch_output_plans p JOIN batch_output_versions o ON o.id = p.currentVersionId
    WHERE p.id = ?
  `).get(planId) as { arrangementJson: string };
  return JSON.parse(row.arrangementJson) as Record<string, unknown>;
}

function clipOf(planId: string, clipId: string): Record<string, unknown> {
  const arrangement = currentArrangement(planId);
  const clip = (arrangement.clips as Array<Record<string, unknown>>).find((entry) => entry.clipId === clipId);
  assert.ok(clip, `片段 ${clipId} 必须存在`);
  return clip;
}

function resetPlan0Arrangement(): void {
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?`).run(JSON.stringify({
    schemaVersion: 'test-arrangement',
    preset: '3:4',
    fps: 24,
    targetDurationUs: 4_000_000,
    clips: [
      makeClip('clip-1', 'segment-1', assetA, 1_000_000, 3_000_000, 0, 2_000_000),
      makeClip('clip-2', 'segment-2', assetB, 0, 2_000_000, 2_000_000, 4_000_000),
    ],
    cover: { assetId: assetA, timeUs: 1_500_000 },
    colorSnapshots: {},
    audio: { ready: true, productionReady: true, status: 'ready', reason: '' },
    narration: {
      ready: true,
      productionReady: true,
      status: 'ready',
      durationUs: 4_000_000,
      reason: '',
      mode: 'local_ready',
      audioRelativePath: 'batch-narration/test/narration.wav',
    },
    subtitle: {
      ready: true,
      productionReady: false,
      status: 'estimated',
      cues: [{ id: 'cue-1', sourceSegmentId: 'segment-1', text: '开场', startUs: 0, endUs: 2_000_000, timingSource: 'estimated' }],
    },
    music: { trackId: 'bgm-a' },
    warnings: [],
    blockers: [],
  }), outputVersionId);
}

function assertDomainError(fn: () => unknown, code: 'not_found' | 'invalid_input' | 'conflict', pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof BatchDomainError, `期望 BatchDomainError,实际:${String(error)}`);
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  });
}

try {
  // 1. 编辑器数据视图
  const view = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(view.planId, plans[0]);
  assert.equal(view.batchVersionId, versionId);
  assert.equal(view.outputVersionId, outputVersionId);
  assert.equal(view.versionNumber, 1);
  assert.equal(view.editable, true);
  assert.equal(view.editRevision, 0);
  assert.equal(view.visualDurationUs, 4_000_000);
  assert.equal(view.clips.length, 2);
  assert.deepEqual(
    view.clips.map((clip) => [clip.clipId, clip.assetId, clip.sourceStartUs, clip.sourceEndUs, clip.timelineStartUs, clip.timelineEndUs, clip.locked]),
    [
      ['clip-1', assetA, 1_000_000, 3_000_000, 0, 2_000_000, false],
      ['clip-2', assetB, 0, 2_000_000, 2_000_000, 4_000_000, false],
    ],
  );
  assert.deepEqual(view.narration, { audioRelativePath: 'batch-narration/test/narration.wav', durationUs: 4_000_000, gainDb: 0 });
  assert.deepEqual(view.subtitleCues, [{
    id: 'cue-1', sourceSegmentId: 'segment-1', startUs: 0, endUs: 2_000_000, text: '开场', timingSource: 'estimated',
  }]);
  assert.equal(view.coverAssetId, assetA);
  assert.equal(view.coverTimeUs, 1_500_000);
  assert.deepEqual(view.music, { trackId: 'bgm-a', gainDb: -12, fadeInSec: 2, fadeOutSec: 3 });
  assert.equal(view.poolAssets.length, 6, '冻结池 6 条素材(未入池素材不得出现)');
  assert.ok(!view.poolAssets.some((asset) => asset.assetId === assetNotInPool));
  const poolById = new Map(view.poolAssets.map((asset) => [asset.assetId, asset]));
  assert.equal(poolById.get(assetA)?.scrubStripUrl,
    `/api/batch-production/assets/${assetA}/scrub-strip?projectId=${projectId}`);
  db.prepare("UPDATE batch_assets SET mediaKind = 'image' WHERE id = ?").run(assetD);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).poolAssets
    .find(asset => asset.assetId === assetD)?.scrubStripUrl, null, 'image pool assets have no strip URL');
  db.prepare("UPDATE batch_assets SET mediaKind = 'video' WHERE id = ?").run(assetD);
  assert.equal(poolById.get(assetA)?.displayName, '素材甲');
  assert.equal(poolById.get(assetB)?.displayName, '素材乙.mp4', '无 displayName 时回落 filename');
  assert.equal(poolById.get(assetA)?.durationSec, 8);
  assert.equal(poolById.get(assetD)?.durationSec, 1.5);
  assert.equal(poolById.get(assetShort)?.durationSec, 0.4);
  assert.equal(poolById.get(assetE)?.excluded, true);
  assert.equal(poolById.get(assetA)?.excluded, false);
  assert.deepEqual(poolById.get(assetA)?.usedByPlanIds, [plans[0]]);
  assert.deepEqual(poolById.get(assetA)?.coverUsedByPlanIds, [plans[0]]);
  assert.deepEqual(poolById.get(assetB)?.usedByPlanIds, [plans[0]]);
  assert.deepEqual(poolById.get(assetB)?.coverUsedByPlanIds, []);
  assert.deepEqual(poolById.get(assetC)?.usedByPlanIds, [plans[1]]);
  assert.deepEqual(poolById.get(assetC)?.coverUsedByPlanIds, []);
  assert.deepEqual(poolById.get(assetD)?.usedByPlanIds, [], '从未使用的素材必须可见');
  assert.deepEqual(poolById.get(assetE)?.usedByPlanIds, []);
  assert.match(poolById.get(assetA)!.thumbnailUrl, new RegExp(`^/api/batch-production/assets/${assetA}/thumbnail\\?projectId=${projectId}&v=`));
  assert.ok(poolById.get(assetA)!.previewUrl.includes(`batchId=${batchId}`));
  assert.ok(poolById.get(assetA)!.previewUrl.includes(`batchVersionId=${versionId}`));
  console.log('✓ 1. 编辑器数据视图(片段/口播/字幕/BGM/冻结池使用标记)');

  // 1b. 封面、BGM 与字幕覆盖指令:均只改当前 plan,视觉变化递增 revision。
  resetPlan0Arrangement();
  const coverEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_cover', assetId: assetC, timeUs: 6_500_000,
  });
  assert.equal(coverEdit.changed, true);
  assert.equal(coverEdit.visualChanged, true);
  assert.equal(coverEdit.editRevision, 1);
  assert.deepEqual(currentArrangement(plans[0]).cover, { assetId: assetC, timeUs: 6_500_000 });
  const coverView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(coverView.coverAssetId, assetC);
  const beforeStaleEdit = currentArrangement(plans[0]);
  for (const stale of [
    { expectedOutputVersionId: coverEdit.outputVersionId, expectedEditRevision: coverEdit.editRevision - 1 },
    { expectedOutputVersionId: 'previous-version', expectedEditRevision: coverEdit.editRevision },
  ]) {
    assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'delete', clipId: coverView.clips[0].clipId, ...stale,
    }), /成片已被修改/);
    assert.deepEqual(currentArrangement(plans[0]), beforeStaleEdit);
  }
  assert.equal(coverView.coverTimeUs, 6_500_000);
  assert.deepEqual(coverView.poolAssets.find((asset) => asset.assetId === assetA)?.usedByPlanIds, [plans[0]]);
  assert.deepEqual(coverView.poolAssets.find((asset) => asset.assetId === assetA)?.coverUsedByPlanIds, []);
  assert.deepEqual(coverView.poolAssets.find((asset) => asset.assetId === assetC)?.usedByPlanIds, [plans[1]]);
  assert.deepEqual(coverView.poolAssets.find((asset) => asset.assetId === assetC)?.coverUsedByPlanIds, [plans[0]]);
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_cover', assetId: assetNotInPool, timeUs: 0 }),
    'invalid_input',
    /冻结素材池/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_cover', assetId: assetD, timeUs: 1_500_000 }),
    'invalid_input',
    /超出素材原片时长/,
  );

  resetPlan0Arrangement();
  const customizedCover = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_cover',
    assetId: assetA,
    timeUs: 2_000_000,
    framing: { scale: 1.5, offsetX: -0.2, offsetY: 0.3 },
    title: {
      primary: '批量主标题',
      secondary: '批量副标题',
      styles: { primary: {}, secondary: {} },
    },
  });
  assert.equal(customizedCover.changed, true);
  assert.equal(customizedCover.visualChanged, true);
  const customizedCoverArrangement = currentArrangement(plans[0]);
  assert.deepEqual(customizedCoverArrangement.cover, {
    assetId: assetA,
    timeUs: 2_000_000,
    framing: { scale: 1.5, offsetX: -0.2, offsetY: 0.3 },
    title: {
      primary: '批量主标题',
      secondary: '批量副标题',
      styles: {
        primary: getBatchOutputArrangementView(db, projectId, batchId, plans[0]).coverTitle?.styles.primary,
        secondary: getBatchOutputArrangementView(db, projectId, batchId, plans[0]).coverTitle?.styles.secondary,
      },
    },
  });
  const customizedCoverView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(customizedCoverView.coverTitleOverride, true);
  assert.equal(customizedCoverView.coverTitle?.primary, '批量主标题');
  assert.deepEqual(customizedCoverView.coverFraming, { scale: 1.5, offsetX: -0.2, offsetY: 0.3 });

  // 1c. 封面 drawer 提交与冻结基准完全相同的完整覆盖时必须幂等,不能误增 revision。
  const originalDefaultsJson = (db.prepare(`SELECT defaultsJson FROM batch_production_versions WHERE id = ?`).get(versionId) as { defaultsJson: string }).defaultsJson;
  const originalSnapshotCoverTitleJson = (db.prepare(`SELECT coverTitleJson FROM batch_script_snapshots WHERE id = ?`).get(snapshotId) as { coverTitleJson: string }).coverTitleJson;
  const coverDefaults = JSON.parse(originalDefaultsJson) as Record<string, unknown>;
  coverDefaults.coverTitleMode = 'custom';
  coverDefaults.coverTitleStyles = { primary: {}, secondary: {} };
  coverDefaults.coverTitleFraming = { scale: 1, offsetX: 0, offsetY: 0 };
  db.prepare(`UPDATE batch_production_versions SET defaultsJson = ? WHERE id = ?`).run(JSON.stringify(coverDefaults), versionId);
  db.prepare(`UPDATE batch_script_snapshots SET coverTitleJson = ? WHERE id = ?`).run(JSON.stringify({ primary: '批量主标题', secondary: '批量副标题' }), snapshotId);
  resetPlan0Arrangement();
  const frozenCoverView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.ok(frozenCoverView.coverTitle);
  const unchangedCover = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_cover',
    assetId: assetA,
    timeUs: 1_500_000,
    framing: frozenCoverView.coverFraming,
    title: {
      primary: frozenCoverView.coverTitle!.primary,
      secondary: frozenCoverView.coverTitle!.secondary,
      styles: frozenCoverView.coverTitle!.styles,
    },
  });
  assert.equal(unchangedCover.changed, false, '重复提交冻结基准封面覆盖不得触发重渲染');
  assert.equal(unchangedCover.visualChanged, false);
  db.prepare(`UPDATE batch_production_versions SET defaultsJson = ? WHERE id = ?`).run(originalDefaultsJson, versionId);
  db.prepare(`UPDATE batch_script_snapshots SET coverTitleJson = ? WHERE id = ?`).run(originalSnapshotCoverTitleJson, snapshotId);

  resetPlan0Arrangement();
  const baseSubtitleStyle = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).subtitleStyleDefault;
  const customizedSubtitle = {
    ...baseSubtitleStyle,
    fontSizePx: 68,
    italic: true,
    shadow: { ...baseSubtitleStyle.shadow, enabled: false },
  };
  const subtitleStyleEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_style',
    style: customizedSubtitle,
  });
  assert.equal(subtitleStyleEdit.changed, true);
  assert.equal(subtitleStyleEdit.visualChanged, true);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).subtitleStyle.fontSizePx, 68);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).subtitleStyleOverride, true);
  assert.deepEqual((currentArrangement(plans[0]).subtitle as Record<string, unknown>).style, customizedSubtitle);
  const repeatedSubtitleStyleEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_style',
    style: customizedSubtitle,
  });
  assert.equal(repeatedSubtitleStyleEdit.changed, false);
  const resetSubtitleStyle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_style',
    style: null,
  });
  assert.equal(resetSubtitleStyle.changed, true);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).subtitleStyleOverride, false);

  resetPlan0Arrangement();
  const legacyTrackNoop = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music_track', trackId: 'bgm-a',
  });
  assert.equal(legacyTrackNoop.changed, false, '已冻结但已从当前 ready 曲库移除的曲目仍应允许幂等确认');
  assert.equal(legacyTrackNoop.visualChanged, false);
  const trackEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music_track', trackId: 'bgm-b',
  });
  assert.equal(trackEdit.editRevision, 1);
  assert.equal((currentArrangement(plans[0]).music as Record<string, unknown>).trackId, 'bgm-b');
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_music_track', trackId: 'bgm-missing' }),
    'invalid_input',
    /曲库/,
  );
  const clampedMusic = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music_params', gainDb: -100, fadeInSec: 50, fadeOutSec: -1,
  });
  assert.equal(clampedMusic.editRevision, 2);
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).music, {
    trackId: 'bgm-b', gainDb: -60, fadeInSec: 30, fadeOutSec: 0,
  });
  const restoredMusic = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music_params', gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  });
  assert.equal(restoredMusic.editRevision, 3);
  const restoredMusicJson = currentArrangement(plans[0]).music as Record<string, unknown>;
  assert.equal('gainDb' in restoredMusicJson, false, '恢复批次参数必须清掉单条 gainDb 覆盖');
  assert.equal('fadeInSec' in restoredMusicJson, false, '恢复批次参数必须清掉单条 fadeInSec 覆盖');
  assert.equal('fadeOutSec' in restoredMusicJson, false, '恢复批次参数必须清掉单条 fadeOutSec 覆盖');

  // ---- C3：set_music 原子命令——曲目与参数一次提交，只递增一次 editRevision ----
  resetPlan0Arrangement();
  const atomicNoop = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music', trackId: 'bgm-a', gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  });
  assert.equal(atomicNoop.changed, false, '与当前曲目和批次默认参数完全一致的 set_music 必须幂等（即使曲目已移出 ready 曲库）');
  const atomicTrackOnly = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music', trackId: 'bgm-b', gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  });
  assert.equal(atomicTrackOnly.changed, true, '仅换曲目也必须是一次有效修改');
  assert.equal(atomicTrackOnly.visualChanged, true);
  assert.equal(atomicTrackOnly.editRevision, 1, 'set_music 只递增一次 editRevision');
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).music, {
    trackId: 'bgm-b', gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  }, '仅换曲目时参数继续沿用批次默认');
  const atomicTrackAndParams = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music', trackId: 'bgm-b', gainDb: -100, fadeInSec: 50, fadeOutSec: -1,
  });
  assert.equal(atomicTrackAndParams.editRevision, 2, '曲目与参数一起改仍只递增一次');
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).music, {
    trackId: 'bgm-b', gainDb: -60, fadeInSec: 30, fadeOutSec: 0,
  }, 'set_music 参数 clamp 必须与 set_music_params 契约一致');
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_music', trackId: 'bgm-missing', gainDb: -12, fadeInSec: 2, fadeOutSec: 3 }),
    'invalid_input',
    /曲库/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_music', trackId: 'bgm-a', gainDb: Number.NaN, fadeInSec: 2, fadeOutSec: 3 }),
    'invalid_input',
    /有限数字/,
  );
  const atomicDisable = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music', trackId: null, gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  });
  assert.equal(atomicDisable.editRevision, 3, 'set_music 支持关闭 BGM');
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).music.trackId, null);
  const atomicDisableNoop = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_music', trackId: null, gainDb: -12, fadeInSec: 2, fadeOutSec: 3,
  });
  assert.equal(atomicDisableNoop.changed, false, '重复应用相同 set_music 必须返回 changed=false');

  resetPlan0Arrangement();
  const clampedNarrationGain = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_narration_gain', gainDb: -100,
  });
  assert.equal(clampedNarrationGain.editRevision, 1);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).narration.gainDb, -40);
  assert.equal((currentArrangement(plans[0]).narration as Record<string, unknown>).gainDb, -40);
  const upperBoundNarrationGain = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_narration_gain', gainDb: 100,
  });
  assert.equal(upperBoundNarrationGain.editRevision, 2);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).narration.gainDb, 10);
  const restoredNarrationGain = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_narration_gain', gainDb: 0,
  });
  assert.equal(restoredNarrationGain.editRevision, 3);
  assert.equal('gainDb' in (currentArrangement(plans[0]).narration as Record<string, unknown>), false, '恢复口播音量必须清掉单条 gainDb 覆盖');

  resetPlan0Arrangement();
  const subtitleTextEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_cue_text', cueId: 'cue-1', text: '改好的字幕',
  });
  assert.equal(subtitleTextEdit.editRevision, 1);
  let subtitleArrangement = currentArrangement(plans[0]);
  assert.equal((subtitleArrangement.subtitle as Record<string, unknown>).source, 'manual');
  assert.equal(((subtitleArrangement.subtitle as Record<string, unknown>).cues as Array<Record<string, unknown>>)[0]?.text, '改好的字幕');
  const movedSubtitle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'move_subtitle_cue', cueId: 'cue-1', startUs: 500_000, endUs: 2_500_000,
  });
  assert.equal(movedSubtitle.editRevision, 2);
  const trimmedSubtitle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_subtitle_cue', cueId: 'cue-1', startUs: 750_000, endUs: 1_750_000,
  });
  assert.equal(trimmedSubtitle.editRevision, 3);
  const splitSubtitle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'split_subtitle_cue', cueId: 'cue-1', splitUs: 1_250_000, leftText: '左', rightText: '右',
  });
  assert.equal(splitSubtitle.editRevision, 4);
  subtitleArrangement = currentArrangement(plans[0]);
  const splitCues = (subtitleArrangement.subtitle as Record<string, unknown>).cues as Array<Record<string, unknown>>;
  assert.deepEqual(splitCues.map((cue) => [cue.startUs, cue.endUs, cue.text]), [[750_000, 1_250_000, '左'], [1_250_000, 1_750_000, '右']]);
  const rightCueId = String(splitCues[1]?.id);
  const deletedSubtitle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'delete_subtitle_cue', cueId: rightCueId,
  });
  assert.equal(deletedSubtitle.editRevision, 5);
  const restoredSubtitle = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'restore_automatic_subtitles',
  });
  assert.equal(restoredSubtitle.editRevision, 6);
  assert.equal('subtitle' in currentArrangement(plans[0]), false, '恢复自动字幕必须清掉手动覆盖数据');

  // 恢复后 subtitle 槽位不存在时,下一次文字编辑仍须能安全物化自动字幕。
  resetPlan0Arrangement();
  const restoredAutoArrangement = currentArrangement(plans[0]);
  restoredAutoArrangement.narration = {
    ...(restoredAutoArrangement.narration as Record<string, unknown>),
    segments: [{ id: 'narration-after-restore', sourceSegmentId: 'segment-1', text: '恢复后的自动句子', startUs: 0, endUs: 4_000_000 }],
  };
  delete restoredAutoArrangement.subtitle;
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?`).run(JSON.stringify(restoredAutoArrangement), outputVersionId);
  const editAfterRestore = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_cue_text', cueId: 'narration-after-restore:cue:1', text: '恢复后人工字幕',
  });
  assert.equal(editAfterRestore.changed, true);
  assert.equal((currentArrangement(plans[0]).subtitle as Record<string, unknown>).source, 'manual');

  // 首次字幕编辑物化当前 narration 对齐结果,不能沿用旧 estimated cue。
  resetPlan0Arrangement();
  const withNarrationSegments = currentArrangement(plans[0]);
  withNarrationSegments.narration = {
    ...(withNarrationSegments.narration as Record<string, unknown>),
    segments: [{ id: 'narration-1', sourceSegmentId: 'segment-1', text: '当前口播句子', startUs: 0, endUs: 4_000_000 }],
  };
  withNarrationSegments.subtitle = {
    ...(withNarrationSegments.subtitle as Record<string, unknown>),
    cues: [{ id: 'old-estimated', sourceSegmentId: 'segment-1', text: '旧字幕', startUs: 0, endUs: 1_000_000 }],
  };
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?`).run(JSON.stringify(withNarrationSegments), outputVersionId);
  const automaticBeforeEdit = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(automaticBeforeEdit.subtitleCues[0]?.id, 'narration-1:cue:1');
  const materialized = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_subtitle_cue_text', cueId: 'narration-1:cue:1', text: '物化后的字幕',
  });
  assert.equal(materialized.changed, true);
  subtitleArrangement = currentArrangement(plans[0]);
  assert.equal(((subtitleArrangement.subtitle as Record<string, unknown>).cues as Array<Record<string, unknown>>)[0]?.id, 'narration-1:cue:1');
  assert.equal(((subtitleArrangement.subtitle as Record<string, unknown>).cues as Array<Record<string, unknown>>)[0]?.text, '物化后的字幕');
  console.log('✓ 1b. 封面素材/BGM 参数/字幕覆盖指令与自动字幕物化');

  // 2. trim 成功:±1 帧取整误差内规整回原长度
  resetPlan0Arrangement();
  const trimmed = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-1', sourceStartUs: 500_000, sourceEndUs: 2_541_000,
  });
  assert.equal(trimmed.outputVersionId, outputVersionId);
  assert.equal(trimmed.changed, true);
  assert.equal(trimmed.editRevision, 1);
  assert.equal(clipOf(plans[0], 'clip-1').sourceStartUs, 500_000);
  assert.equal(clipOf(plans[0], 'clip-1').sourceEndUs, 2_500_000, '取整误差必须规整为 sourceStartUs + 原长度');
  assert.equal(currentArrangement(plans[0]).editRevision, 1);
  console.log('✓ 2. trim 成功并规整 24fps 取整误差');

  // 3. 生效编辑删除 $.review 且 editRevision 递增
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved');
  const trimmedAgain = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-1', sourceStartUs: 600_000, sourceEndUs: 2_600_000,
  });
  assert.equal(trimmedAgain.editRevision, 2);
  assert.equal('review' in currentArrangement(plans[0]), false, '编辑后审核结论必须被删除');
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, null, '画面变了必须回到未审核态');
  console.log('✓ 3. 编辑后 $.review 清除且 editRevision 递增');

  // 4. trim 长度不符拒绝
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 0, sourceEndUs: 1_000_000 }),
    'invalid_input',
    /时长不变/,
  );
  console.log('✓ 4. trim 长度不符拒绝');

  // 5. trim 越素材时长拒绝(素材甲 8s,片段长 2s,入点 6.5s → 出点 8.5s 越界)
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 6_500_000, sourceEndUs: 8_500_000 }),
    'invalid_input',
    /超出素材时长/,
  );
  console.log('✓ 5. trim 越素材时长拒绝');

  // 6. trim 无变化幂等短路
  const noopTrim = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-1', sourceStartUs: 600_000, sourceEndUs: 2_600_000,
  });
  assert.equal(noopTrim.changed, false);
  assert.equal(noopTrim.editRevision, 2, '无变化不得递增 editRevision');
  console.log('✓ 6. trim 无变化幂等短路');

  // 7. replace 成功:窗口从 0 起,assetId 与 contentFingerprint 同步为池记录
  const replaced = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'replace', clipId: 'clip-2', assetId: assetC,
  });
  assert.equal(replaced.changed, true);
  assert.equal(replaced.editRevision, 3);
  const replacedClip = clipOf(plans[0], 'clip-2');
  assert.equal(replacedClip.assetId, assetC);
  assert.equal(replacedClip.contentFingerprint, fingerprintOf('cc'), '片段指纹必须同步为池记录指纹');
  assert.equal(replacedClip.sourceStartUs, 0, '替换窗口从 0 起');
  assert.equal(replacedClip.sourceEndUs, 2_000_000, '替换窗口长度保持片段原长度');
  console.log('✓ 7. replace 成功(窗口从 0 起 + 指纹同步)');

  // 8. replace 拒绝:非池素材 / 已排除 / 时长不足
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'replace', clipId: 'clip-2', assetId: assetNotInPool }),
    'invalid_input',
    /冻结素材池/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'replace', clipId: 'clip-2', assetId: assetE }),
    'conflict',
    /排除/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'replace', clipId: 'clip-2', assetId: assetD }),
    'invalid_input',
    /时长不足/,
  );
  console.log('✓ 8. replace 非池素材/已排除/时长不足拒绝');

  // 9. replace 同素材同窗口幂等短路
  const noopReplace = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'replace', clipId: 'clip-2', assetId: assetC,
  });
  assert.equal(noopReplace.changed, false);
  assert.equal(noopReplace.editRevision, 3);
  console.log('✓ 9. replace 同素材同窗口幂等短路');

  // 10. 门禁:stopped / draft(未冻结)批次拒绝;不存在或跨批次计划拒绝
  db.prepare(`UPDATE batch_productions SET controlState = 'stopped' WHERE id = ?`).run(batchId);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).editable, false, '已停止批次视图必须只读');
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 700_000, sourceEndUs: 2_700_000 }),
    'conflict',
    /已停止/,
  );
  db.prepare(`UPDATE batch_productions SET controlState = 'running' WHERE id = ?`).run(batchId);
  db.prepare(`UPDATE batch_production_versions SET inputState = 'draft' WHERE id = ?`).run(versionId);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).editable, false, '未冻结批次视图必须只读');
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 700_000, sourceEndUs: 2_700_000 }),
    'conflict',
    /尚未冻结/,
  );
  db.prepare(`UPDATE batch_production_versions SET inputState = 'frozen' WHERE id = ?`).run(versionId);
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, 'ghost-plan', { type: 'trim', clipId: 'clip-1', sourceStartUs: 0, sourceEndUs: 2_000_000 }),
    'not_found',
    /成片计划不存在/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, 'ghost-batch', plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 0, sourceEndUs: 2_000_000 }),
    'not_found',
    /成片计划不存在/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'ghost-clip', sourceStartUs: 0, sourceEndUs: 2_000_000 }),
    'not_found',
    /片段不存在/,
  );
  console.log('✓ 10. stopped/draft 批次与幽灵计划/片段拒绝');

  // 11. 编辑器优先:编辑只保存,不排整片渲染。封面任务 requestKey 是统一的
  // coverContractHash——与封面无关的编辑幂等命中既有任务,只有封面契约变化才重做封面。
  const fullRenderCount = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM batch_tasks WHERE workType = 'render' AND targetKind = 'output_version' AND targetId = ?`,
  ).get(outputVersionId) as { n: number }).n;
  const coverTaskCount = () => (db.prepare(
    `SELECT COUNT(*) AS n FROM batch_tasks WHERE workType = 'render' AND targetKind = 'output_version_cover' AND targetId = ?`,
  ).get(outputVersionId) as { n: number }).n;
  const coverTaskId1 = scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]);
  assert.ok(coverTaskId1);
  const requestKey1 = (db.prepare(`SELECT requestKey FROM batch_tasks WHERE id = ?`).get(coverTaskId1) as { requestKey: string }).requestKey;
  assert.equal(requestKey1, `cover:${outputVersionId}:${resolveCoverContractHash(db, outputVersionId)}`);
  assert.equal(fullRenderCount(), 0, '检查阶段编辑流程不得创建整片渲染任务');
  db.prepare(`UPDATE batch_tasks SET status = 'succeeded', attemptCount = 1 WHERE id = ?`).run(coverTaskId1);
  assert.equal(
    scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]),
    coverTaskId1,
    '同一封面契约重复触发必须幂等去重',
  );
  // 与封面无关的片段编辑:arrangement 变化但封面契约不变 → 不重做封面、不排渲染。
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  const coverIrrelevantEdit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-2', sourceStartUs: 100_000, sourceEndUs: 2_100_000,
  });
  assert.equal(coverIrrelevantEdit.visualChanged, true);
  assert.equal(coverIrrelevantEdit.reviewCleared, true, '有效编辑必须再次上报审核清除事实');
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, null, '编辑就地重置当前版本审核');
  assert.equal(
    scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]),
    coverTaskId1,
    '与封面无关的编辑不得重做封面',
  );
  assert.equal(coverTaskCount(), 1, '普通编辑不产生新的封面任务');
  assert.equal(fullRenderCount(), 0, '普通编辑不产生整片渲染任务');
  // 换封面(资产/时间/构图/标题都会改变封面契约)→ 必须建立新封面任务。
  const coverChange = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'set_cover', assetId: assetA, timeUs: 2_500_000,
  });
  assert.equal(coverChange.visualChanged, true);
  const coverTaskId2 = scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]);
  assert.ok(coverTaskId2);
  assert.notEqual(coverTaskId2, coverTaskId1, '封面契约变化必须建立新封面任务');
  const requestKey2 = (db.prepare(`SELECT requestKey FROM batch_tasks WHERE id = ?`).get(coverTaskId2) as { requestKey: string }).requestKey;
  assert.equal(requestKey2, `cover:${outputVersionId}:${resolveCoverContractHash(db, outputVersionId)}`);
  assert.equal(coverTaskCount(), 2, '换封面只多排一条封面任务');
  assert.equal(fullRenderCount(), 0, '连换封面也不得排整片渲染');
  console.log('✓ 11. 编辑器优先:普通编辑零渲染,封面契约变化才重做封面,永不排整片');

  // 11b. 连续编辑只保存:检查阶段一条整片渲染都不会欠下。
  for (const [startUs, endUs] of [[1_100_000, 3_100_000], [1_200_000, 3_200_000], [1_300_000, 3_300_000]] as const) {
    const deferred = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'trim', clipId: 'clip-1', sourceStartUs: startUs, sourceEndUs: endUs,
    });
    assert.equal(deferred.visualChanged, true);
  }
  assert.equal(fullRenderCount(), 0, '连续编辑绝不欠渲染任务');
  assert.equal(
    (db.prepare(
      `SELECT COUNT(*) AS n FROM batch_tasks WHERE workType = 'render' AND targetKind = 'output_version_cover' AND targetId = ?`,
    ).get(outputVersionId) as { n: number }).n,
    2,
    '连续普通编辑不增加封面任务',
  );
  console.log('✓ 11b. 连续编辑:编辑期零渲染、零封面重做');

  // 11c. BGM/音量等 visualChanged 编辑不改变封面契约哈希:clips 路由只在
  // 前后 coverContractHash 不同才排封面任务——老批次没有封面任务时,
  // 改 BGM 不得平白建出封面任务。
  {
    const coverHashBeforeMusic = resolveCoverContractHash(db, outputVersionId);
    const appliedMusic = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'set_music', trackId: 'bgm-a', gainDb: -14, fadeInSec: 2, fadeOutSec: 3,
    });
    assert.equal(appliedMusic.visualChanged, true, 'BGM 编辑属于 visualChanged,但不得动封面契约');
    assert.equal(
      resolveCoverContractHash(db, outputVersionId),
      coverHashBeforeMusic,
      'set_music 前后封面契约哈希不变(clips 路由据此跳过封面任务)',
    );
    assert.equal(
      (db.prepare(
        `SELECT COUNT(*) AS n FROM batch_tasks WHERE workType = 'render' AND targetKind = 'output_version_cover' AND targetId = ?`,
      ).get(outputVersionId) as { n: number }).n,
      2,
      'BGM 编辑不增加封面任务',
    );
  }
  console.log('✓ 11c. BGM 编辑不改封面契约哈希,不产生封面任务');

  // 12. 口播音频解析:有口播出绝对路径,无口播 404
  const narrationDir = path.join(storageRoot, 'batch-narration', 'test');
  fs.mkdirSync(narrationDir, { recursive: true });
  fs.writeFileSync(path.join(narrationDir, 'narration.wav'), Buffer.from('fixture-wav'));
  const narrationMedia = resolveBatchOutputNarrationAudio(db, projectId, batchId, plans[0], storageRoot);
  assert.equal(narrationMedia.absolutePath, path.join(narrationDir, 'narration.wav'));
  assert.equal(narrationMedia.contentType, 'audio/wav');
  assertDomainError(
    () => resolveBatchOutputNarrationAudio(db, projectId, batchId, plans[1], storageRoot),
    'not_found',
    /口播音频/,
  );
  console.log('✓ 12. 口播音频解析(有/无口播)');

  // 自动分配的微秒边界：只修剪左边时，右边不得被帧取整推入下一段。
  resetPlan0Arrangement();
  const fractionalTrim = currentArrangement(plans[0]);
  const fractionalClips = fractionalTrim.clips as Array<Record<string, unknown>>;
  Object.assign(fractionalClips[0], { sourceStartUs: 1_871_617, sourceEndUs: 4_606_617, timelineEndUs: 2_735_000 });
  fractionalClips[1].timelineStartUs = 2_735_000;
  db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?').run(JSON.stringify(fractionalTrim), outputVersionId);
  assert.doesNotThrow(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 2_121_617, sourceEndUs: 4_606_617,
  }), '缩短左边不应误报覆盖相邻片段');
  const fractionalResult = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(fractionalResult.clips[0].timelineEndUs, 2_735_000);
  assert.equal(fractionalResult.clips[0].sourceEndUs, 4_606_617);
  console.log('✓ 微秒边界修剪：未拖动端点不被帧取整推入相邻片段');

  // Extending into an occupied neighbour must fail without changing either clip.
  resetPlan0Arrangement();
  const beforeExtension = currentArrangement(plans[0]);
  assertDomainError(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 1_000_000, sourceEndUs: 4_000_000,
  }), 'invalid_input', /相邻片段/);
  assert.deepEqual(currentArrangement(plans[0]), beforeExtension);
  console.log('✓ 13. trim_variable 不得覆盖后续片段');

  // Regression: UI outward drags stop at the neighbour; inward drags still save.
  {
    const view = () => getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
    const trim = (clipId: string, edge: 'start' | 'end', atUs: number) => {
      const current = view();
      const clip = current.clips.find(c => c.clipId === clipId)!;
      const range = videoTrimRange(clip, current.clips, edge, atUs, 8_000_000);
      return applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
        type: 'trim_variable', clipId, sourceStartUs: range.sourceStartUs, sourceEndUs: range.sourceEndUs,
      });
    };
    assert.equal(trim('clip-1', 'end', 3_000_000).changed, false, 'neighbour blocks extension without an error');
    assert.equal(trim('clip-1', 'end', 1_000_000).changed, true);
    assert.equal(view().clips[0].timelineEndUs, 1_000_000);
    assert.equal(trim('clip-1', 'end', 9_000_000).changed, true);
    assert.equal(view().clips[0].timelineEndUs, 2_000_000, 'expands into gap, stops at neighbour');
    assert.equal(trim('clip-2', 'start', 0).changed, false, 'left neighbour also blocks extension');
    assert.equal(trim('clip-2', 'start', 3_000_000).changed, true);
    assert.equal(view().clips[1].timelineStartUs, 3_000_000);
    assert.equal(trim('clip-2', 'start', 0).changed, true);
    assert.equal(view().clips[1].timelineStartUs, 2_000_000);
    assert.equal(trim('clip-1', 'end', 0).changed, true);
    assert.equal(view().clips[0].timelineEndUs, 500_000, 'minimum duration is enforced before sending');
    const partialFrameClip = { clipId: 'partial', sourceStartUs: 3_883_667, sourceEndUs: 5_040_000, timelineStartUs: 1_291_667, timelineEndUs: 2_448_000, playbackRate: 1 };
    const partial = videoTrimRange(partialFrameClip, [partialFrameClip], 'start', 1_625_000, 5_040_000);
    assert.ok(partial.timelineStartUs > partialFrameClip.timelineStartUs, 'a non-frame-aligned asset end must not disable the start handle');
    assert.ok(partial.sourceEndUs <= 5_040_000);
    assert.deepEqual(videoTrimRange(partialFrameClip, [partialFrameClip], 'end', 9_000_000, null), {
      sourceStartUs: partialFrameClip.sourceStartUs, sourceEndUs: partialFrameClip.sourceEndUs,
      timelineStartUs: partialFrameClip.timelineStartUs, timelineEndUs: partialFrameClip.timelineEndUs,
    }, 'unknown duration must not invent extra source footage');

    // Real command validation at fractional rates and non-frame-aligned source offsets.
    for (const rate of [0.5, 0.75, 1.25, 1.5, 2]) {
      for (const edge of ['start', 'end'] as const) {
        for (const requestedUs of [-1_000_000, 0, 600_000, 1_250_000, 2_000_000, 4_000_000]) {
          resetPlan0Arrangement();
          const arrangement = currentArrangement(plans[0]);
          const clips = arrangement.clips as Array<Record<string, unknown>>;
          clips[0].sourceStartUs = 1_010_333;
          clips[0].sourceEndUs = 1_010_333 + 2_000_000 * rate;
          clips[0].playbackRate = rate;
          db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = (SELECT currentVersionId FROM batch_output_plans WHERE id = ?)').run(JSON.stringify(arrangement), plans[0]);
          trim('clip-1', edge, requestedUs); // Must never throw a validation error.
          const after = view();
          assert.ok(after.clips[0].timelineStartUs >= 0);
          assert.ok(after.clips[0].timelineEndUs <= after.clips[1].timelineStartUs);
          assert.equal(after.clips[1].timelineStartUs, 2_000_000);
          assert.equal(after.clips[1].timelineEndUs, 4_000_000);
        }
      }
    }
    console.log('✓ UI video trim planning accepted on both edges, gaps and fractional playback rates');
  }

  // An off-grid join produced by allocation/insertion must not lock the right
  // handle. Preview and persistence must preserve the opposite edge exactly.
  for (const rate of [0.75, 1, 1.25, 2]) {
    for (const edge of ['start', 'end'] as const) {
      resetPlan0Arrangement();
      const arrangement = currentArrangement(plans[0]);
      arrangement.clips = [
        makeClip('before', 'segment-1', assetA, 0, 3_000_000, 10_433_667, 13_433_667),
        { ...makeClip('middle', 'segment-2', assetB, 489_849, 489_849 + 3_000_000 * rate, 13_433_667, 16_433_667), playbackRate: rate },
        makeClip('after', 'segment-3', assetA, 0, 3_000_000, 16_433_667, 19_433_667),
      ];
      db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = (SELECT currentVersionId FROM batch_output_plans WHERE id = ?)').run(JSON.stringify(arrangement), plans[0]);
      const before = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
      const original = before.clips[1];
      const range = videoTrimRange(original, before.clips, edge,
        edge === 'end' ? original.timelineEndUs - 500_000 : original.timelineStartUs + 500_000, 8_000_000);
      assert.ok(range.timelineEndUs - range.timelineStartUs < 3_000_000, '两端都能缩短');
      const changed = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
        type: 'trim_variable', clipId: original.clipId, sourceStartUs: range.sourceStartUs, sourceEndUs: range.sourceEndUs,
      });
      assert.equal(changed.changed, true);
      const after = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
      for (const key of ['sourceStartUs', 'sourceEndUs', 'timelineStartUs', 'timelineEndUs'] as const) {
        assert.equal(after.clips[1][key], range[key], '保存结果必须与拖动预览一致');
      }
      assert.equal(after.clips[1][edge === 'end' ? 'timelineStartUs' : 'timelineEndUs'], original[edge === 'end' ? 'timelineStartUs' : 'timelineEndUs']);
      assert.deepEqual(after.clips[0], before.clips[0]);
      assert.deepEqual(after.clips[2], before.clips[2]);
    }
  }
  console.log('✓ fractional joins preserve the opposite edge across preview and persistence');

  // 14. trim_variable 缩短成功;越素材时长/短于 0.5s 拒绝
  resetPlan0Arrangement();
  const shorter = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 2_000_000, sourceEndUs: 2_500_000,
  });
  assert.equal(shorter.changed, true);
  assert.equal(shorter.visualChanged, true);
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).visualDurationUs, 4_000_000, '修剪不得移动后续片段');
  const shorterClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.deepEqual(
    shorterClips.map((clip) => [clip.clipId, clip.timelineStartUs, clip.timelineEndUs]),
    [
      ['clip-1', 1_000_000, 1_500_000],
      ['clip-2', 2_000_000, 4_000_000],
    ],
  );
  resetPlan0Arrangement();
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 7_500_000, sourceEndUs: 9_500_000,
    }),
    'invalid_input',
    /超出素材时长/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 500_000, sourceEndUs: 900_000,
    }),
    'invalid_input',
    /0\.5 秒/,
  );
  assert.equal(applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 1_000_000, sourceEndUs: 3_000_000,
  }).changed, false, '变长修剪无变化必须幂等短路');
  console.log('✓ 14. trim_variable 缩短/越界/最短长度/幂等');

  // 15. delete 保留空位,只剩一条拒绝
  resetPlan0Arrangement();
  const deleted = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'delete', clipId: 'clip-2',
  });
  assert.equal(deleted.changed, true);
  assert.equal(deleted.visualChanged, true);
  assert.ok(deleted.warnings.some((warning) => warning.includes('删除的片段对应口播句子仍按原时间播放')), '删除必须提示口播错位');
  assert.ok(deleted.warnings.some((warning) => warning.includes('画面总长比口播短 2.0 秒')), '删除缩短后必须提示补帧');
  const deletedClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.deepEqual(deletedClips.map((clip) => [clip.clipId, clip.timelineStartUs, clip.timelineEndUs]), [['clip-1', 0, 2_000_000]]);
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'delete', clipId: 'clip-1' }),
    'invalid_input',
    /至少保留一条片段/,
  );
  console.log('✓ 15. delete 保留空位 / 只剩一条拒绝');

  resetPlan0Arrangement();
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'delete', clipId: 'clip-1' });
  const gapView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(gapView.clips[0].timelineStartUs, 2_000_000, '删除首片段必须留出前方空位');
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_narration_gain', gainDb: -3 });
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips[0].timelineStartUs, 2_000_000, '修改音量不得再压紧空位');

  const beforeMove = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips[0];
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'move_clip', clipId: beforeMove.clipId, startUs: 750_000 });
  const moved = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips[0];
  assert.equal(moved.timelineStartUs, 750_000);
  assert.equal(moved.timelineEndUs, 2_750_000);
  assert.equal(moved.sourceStartUs, beforeMove.sourceStartUs);
  assert.equal(moved.sourceEndUs, beforeMove.sourceEndUs);
  resetPlan0Arrangement();
  const originalPositions = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips;
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'move_clip', clipId: 'clip-1', startUs: 2_000_000 });
  const reordered = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips;
  assert.deepEqual(reordered.map((clip) => clip.clipId), ['clip-2', 'clip-1']);
  for (const clip of reordered) {
    const original = originalPositions.find((item) => item.clipId === clip.clipId)!;
    assert.equal(clip.sourceStartUs, original.sourceStartUs);
    assert.equal(clip.sourceEndUs, original.sourceEndUs);
  }

  // 自动分配保留微秒边界：2.735 秒取整到视频帧会变成 2.75 秒，恢复原速误撞下一段。
  resetPlan0Arrangement();
  const exactArrangement = currentArrangement(plans[0]);
  const exactClips = exactArrangement.clips as Array<Record<string, unknown>>;
  exactClips[0].sourceStartUs = 1_871_617;
  exactClips[0].sourceEndUs = 4_606_617;
  exactClips[0].timelineEndUs = 2_735_000;
  exactClips[1].timelineStartUs = 2_735_000;
  db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?').run(JSON.stringify(exactArrangement), outputVersionId);
  for (const rate of [1.5, 1, 2, 1, 1.5, 1]) {
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_clip_playback_rate', clipId: 'clip-1', playbackRate: rate });
    const restored = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
    assert.equal(restored.clips[0].timelineEndUs, Math.round(2_735_000 / rate));
    assert.equal(restored.clips[1].timelineStartUs, 2_735_000);
    assert.equal(restored.clips[0].sourceEndUs, 4_606_617);
  }
  assertDomainError(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_clip_playback_rate', clipId: 'clip-1', playbackRate: 0.5 }), 'invalid_input', /空位不足/);

  resetPlan0Arrangement();
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_clip_playback_rate', clipId: 'clip-1', playbackRate: 2 });
  const spedView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(spedView.clips[0].timelineEndUs, 1_000_000);
  assert.equal(spedView.clips[1].timelineStartUs, 2_000_000);
  assert.equal(spedView.clips[0].playbackRate, 2);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'split', clipId: 'clip-1', offsetUs: 500_000 });
  const spedSplit = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(spedSplit.clips[0].sourceEndUs, 2_000_000, '倍速后的源分割点必须按速率换算');
  assert.equal(spedSplit.clips[1].timelineStartUs, 500_000);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_clip_framing', clipId: 'clip-1', framing: { scale: 0.5, offsetX: 0.3, offsetY: -0.2 } });
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips[0].framing, { scale: 0.5, offsetX: 0.3, offsetY: -0.2 });
  const audioSplit = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'split_audio_clip', track: 'narration', clipId: 'narration-full', atUs: 1_000_000 });
  assert.equal(audioSplit.visualChanged, false);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'delete_audio_clip', track: 'narration', clipId: 'narration-full' });
  const cutView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(cutView.audio?.narration?.[0].startUs, 1_000_000);
  assert.equal(cutView.narration.durationUs, 4_000_000);
  assert.equal(cutView.clips[2].timelineStartUs, 2_000_000);

  // 16. insert 到最前/中间/末尾;非池/已排除/素材与显式窗口不足最短长度拒绝
  resetPlan0Arrangement();
  const front = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'insert', afterClipId: null, assetId: assetB, durationUs: 1_000_000,
  });
  assert.equal(front.changed, true);
  let insertedClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.deepEqual(
    insertedClips.map((clip) => [clip.assetId, clip.timelineStartUs, clip.timelineEndUs]),
    [
      [assetB, 0, 1_000_000],
      [assetA, 1_000_000, 3_000_000],
      [assetB, 3_000_000, 5_000_000],
    ],
    '插到最前必须位于第一条且后续 ripple',
  );
  assert.ok(String(insertedClips[0].clipId).startsWith('manual:'));
  resetPlan0Arrangement();
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'insert', afterClipId: 'clip-1', assetId: assetB, durationUs: 1_000_000,
  });
  insertedClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.deepEqual(
    insertedClips.map((clip) => [clip.clipId, clip.timelineStartUs, clip.timelineEndUs]),
    [
      ['clip-1', 0, 2_000_000],
      [insertedClips[1].clipId, 2_000_000, 3_000_000],
      ['clip-2', 3_000_000, 5_000_000],
    ],
  );
  resetPlan0Arrangement();
  const tail = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'insert', afterClipId: 'clip-2', assetId: assetB,
  });
  insertedClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.deepEqual(
    insertedClips.map((clip) => [clip.assetId, clip.timelineStartUs, clip.timelineEndUs]),
    [
      [assetA, 0, 2_000_000],
      [assetB, 2_000_000, 4_000_000],
      [assetB, 4_000_000, 7_000_000],
    ],
    '默认插入窗口必须为 3 秒并追加到末尾',
  );
  assert.ok(tail.warnings.some((warning) => warning.includes('画面总长比口播长 3.0 秒')));
  resetPlan0Arrangement();
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: null, assetId: assetNotInPool,
    }),
    'invalid_input',
    /冻结素材池/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: null, assetId: assetE,
    }),
    'conflict',
    /排除/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: null, assetId: assetShort,
    }),
    'invalid_input',
    /最短片段长度/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: null, assetId: assetB, durationUs: 200_000,
    }),
    'invalid_input',
    /最短片段长度/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: 'ghost-clip', assetId: assetB,
    }),
    'not_found',
    /插入位置片段不存在/,
  );
  console.log('✓ 16. insert 三位置连续性/默认窗口/非法素材拒绝');

  // 从空白轨道落点到正式保存：中间/片头/片尾、缩放、顺延与隔离。
  const otherPlanBeforeDrop = currentArrangement(plans[1]);
  for (const [afterClipId, dropSec, durationUs, expected] of [
    ['clip-1', 3, 1_000_000, [[0, 2_000_000], [3_000_000, 4_000_000], [6_000_000, 8_000_000]]],
    ['clip-1', 5, 3_000_000, [[0, 2_000_000], [5_000_000, 8_000_000], [8_000_000, 10_000_000]]],
    [null, 1, 1_000_000, [[1_000_000, 2_000_000], [2_000_000, 4_000_000], [6_000_000, 8_000_000]]],
    ['clip-2', 9, 1_000_000, [[0, 2_000_000], [6_000_000, 8_000_000], [9_000_000, 10_000_000]]],
  ] as const) {
    resetPlan0Arrangement();
    const before = currentArrangement(plans[0]);
    const gapClips = [
      makeClip('clip-1', 'segment-1', assetA, 1_000_000, 3_000_000, afterClipId === null ? 2_000_000 : 0, afterClipId === null ? 4_000_000 : 2_000_000),
      makeClip('clip-2', 'segment-2', assetB, 0, 2_000_000, 6_000_000, 8_000_000),
    ];
    db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?').run(JSON.stringify({ ...before, clips: gapClips }), outputVersionId);
    for (const zoom of [30, 60, 120]) {
      const target = materialDropInGap(gapClips, dropSec * zoom, zoom);
      assert.equal(target?.afterClipId, afterClipId);
      assert.equal(target?.timelineStartUs, dropSec * 1e6);
    }
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId, assetId: assetC, timelineStartUs: dropSec * 1e6, durationUs,
    });
    const saved = currentArrangement(plans[0]);
    assert.deepEqual((saved.clips as Array<Record<string, unknown>>).map(c => [c.timelineStartUs, c.timelineEndUs]), expected);
    for (const field of ['subtitle', 'narration', 'audio', 'music']) assert.deepEqual(saved[field], before[field]);
    assert.equal(saved.preserveGaps, true);
    assert.equal(saved.editRevision, 1);
    assert.deepEqual(currentArrangement(plans[1]), otherPlanBeforeDrop);
  }
  resetPlan0Arrangement();
  for (const timelineStartUs of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, 1_000_000, 3_000_000]) {
    const before = currentArrangement(plans[0]);
    assertDomainError(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'insert', afterClipId: 'clip-1', assetId: assetC, timelineStartUs,
    }), 'invalid_input', /插入/);
    assert.deepEqual(currentArrangement(plans[0]), before, '非法落点不应写入安排');
  }
  assert.equal(materialDropInGap([{ clipId: 'c', timelineStartUs: 0, timelineEndUs: 2_000_000 }], 60, 60), null);
  assert.deepEqual(materialDropInGap([], 0, 60), { type: 'append', afterClipId: null, timelineStartUs: 0 });
  assert.equal(materialDropInGap([], 61, 60)?.timelineStartUs, 1_000_000, '落点按24fps取整');
  console.log('✓ 16b. 空白落点插入/缩放/仅顺延必要视频/音轨与其他成片隔离/非法位置拒绝');

  // 17. split 源连续、时间线连续、总长不变、后续不动;不递增 revision/不清 review/不重做封面
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  const taskBeforeSplit = scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]);
  const split = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'split', clipId: 'clip-1', offsetUs: 1_000_000,
  });
  assert.equal(split.changed, true);
  assert.equal(split.visualChanged, false, 'split 是纯结构操作');
  assert.equal(split.editRevision, 0, 'split 不得递增 editRevision');
  assert.deepEqual(split.warnings, []);
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved', 'split 不得清除审核');
  assert.ok('review' in currentArrangement(plans[0]), 'split 不得删除 $.review');
  const splitClips = currentArrangement(plans[0]).clips as Array<Record<string, unknown>>;
  assert.equal(splitClips.length, 3);
  assert.deepEqual(
    splitClips.map((clip) => [clip.clipId, clip.sourceStartUs, clip.sourceEndUs, clip.timelineStartUs, clip.timelineEndUs]),
    [
      ['clip-1', 1_000_000, 2_000_000, 0, 1_000_000],
      [splitClips[1].clipId, 2_000_000, 3_000_000, 1_000_000, 2_000_000],
      ['clip-2', 0, 2_000_000, 2_000_000, 4_000_000],
    ],
    'split 两段源区间必须连续、时间线连续且后续片段不动',
  );
  assert.equal(splitClips[1].segmentId, '');
  const taskAfterSplit = scheduleRenderAfterCoverChange(db, projectId, batchId, plans[0]);
  assert.equal(taskAfterSplit, taskBeforeSplit, 'split 不改变封面契约,不得产生新封面任务');
  resetPlan0Arrangement();
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'split', clipId: 'clip-1', offsetUs: 100_000,
    }),
    'invalid_input',
    /至少 0\.5 秒/,
  );
  assertDomainError(
    () => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
      type: 'split', clipId: 'clip-1', offsetUs: 1_900_000,
    }),
    'invalid_input',
    /至少 0\.5 秒/,
  );
  console.log('✓ 17. split 结构不变/审核保留/不重渲染/贴边拒绝');

  // 18. 封面是独立原片抽帧,第一片段窗口变化不得重置合法封面时间点
  resetPlan0Arrangement();
  const coverClamped = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim_variable', clipId: 'clip-1', sourceStartUs: 4_000_000, sourceEndUs: 6_000_000,
  });
  assert.equal(coverClamped.changed, true);
  assert.ok(!coverClamped.warnings.includes('封面抽帧点已重置到新片段开头'));
  assert.equal((currentArrangement(plans[0]).cover as Record<string, unknown>).timeUs, 1_500_000);
  console.log('✓ 18. 封面抽帧点不受时间线片段窗口限制');

  // 19. 素材使用次数(F3):同一素材本片 2 次 + 其他成片 3 次,计数按成片计划独立
  //     且 split/多次 insert 逐条累计;封面身份单独计,不计入片段次数。
  const countArrangement = (clips: Array<Record<string, unknown>>): Record<string, unknown> => ({
    schemaVersion: 'test-arrangement',
    preset: '3:4',
    fps: 24,
    clips,
    cover: { assetId: assetA, timeUs: 500_000 },
    narration: { ready: true, productionReady: true, status: 'ready', durationUs: 3_000_000, reason: '', audioRelativePath: 'batch-narration/test/narration.wav' },
    subtitle: { ready: false, productionReady: false, status: 'pending', cues: [] },
    music: { trackId: null },
  });
  const plan0VersionRow = db.prepare(`SELECT currentVersionId AS id FROM batch_output_plans WHERE id = ?`).get(plans[0]) as { id: string };
  const plan1VersionRow = db.prepare(`SELECT currentVersionId AS id FROM batch_output_plans WHERE id = ?`).get(plans[1]) as { id: string };
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?`).run(JSON.stringify(countArrangement([
    makeClip('count-1', 'segment-1', assetA, 0, 1_000_000, 0, 1_000_000),
    makeClip('count-2', 'segment-2', assetA, 1_000_000, 2_000_000, 1_000_000, 2_000_000),
    makeClip('count-3', 'segment-3', assetB, 2_000_000, 3_000_000, 2_000_000, 3_000_000),
  ])), plan0VersionRow.id);
  db.prepare(`UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?`).run(JSON.stringify(countArrangement([
    makeClip('count-o1', 'segment-1', assetA, 0, 1_000_000, 0, 1_000_000),
    makeClip('count-o2', 'segment-2', assetA, 1_000_000, 2_000_000, 1_000_000, 2_000_000),
    makeClip('count-o3', 'segment-3', assetA, 2_000_000, 3_000_000, 2_000_000, 3_000_000),
  ])), plan1VersionRow.id);
  const countView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  const countPoolById = new Map(countView.poolAssets.map((asset) => [asset.assetId, asset]));
  assert.deepEqual(
    countPoolById.get(assetA)?.useCountByPlanId,
    { [plans[0]]: 2, [plans[1]]: 3 },
    '同一素材本片 2 次 + 其他成片 3 次必须分别计数',
  );
  assert.deepEqual(countPoolById.get(assetA)?.usedByPlanIds, [plans[0], plans[1]].sort(), 'usedByPlanIds 兼容字段仍是去重后的计划列表(排序)');
  assert.deepEqual(countPoolById.get(assetA)?.coverUsedByPlanIds, [plans[0], plans[1]].sort(), '封面身份仍独立记录(排序)');
  assert.equal(countPoolById.get(assetA)?.useCountByPlanId[plans[0]], 2, '封面贡献 0 次片段使用(useCountByPlanId 只累计 clips)');
  assert.deepEqual(countPoolById.get(assetB)?.useCountByPlanId, { [plans[0]]: 1 });
  assert.deepEqual(countPoolById.get(assetB)?.coverUsedByPlanIds, []);
  const otherCountOfA = Object.entries(countPoolById.get(assetA)!.useCountByPlanId)
    .filter(([id]) => id !== plans[0])
    .reduce((sum, [, count]) => sum + count, 0);
  assert.equal(otherCountOfA, 3, '其他成片次数必须为其余计划计数之和');
  // insert/split 计数:同片内逐条累计
  resetPlan0Arrangement();
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'insert', afterClipId: 'clip-2', assetId: assetA, durationUs: 1_000_000,
  });
  const countAfterInsert = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).poolAssets.find((asset) => asset.assetId === assetA);
  assert.equal(countAfterInsert?.useCountByPlanId[plans[0]], 2, 'insert 同一素材必须计为两次使用');
  resetPlan0Arrangement();
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'split', clipId: 'clip-1', offsetUs: 1_000_000,
  });
  const countAfterSplit = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).poolAssets.find((asset) => asset.assetId === assetA);
  assert.equal(countAfterSplit?.useCountByPlanId[plans[0]], 2, 'split 切成两段产生两条记录,计为 2 次使用');
  console.log('✓ 19. 素材使用次数(本片 ×N / 其他成片 ×M,split/insert 逐条累计)');

  // 20. 审核重置提示(B4):有效编辑原子返回 reviewCleared,纯结构 split / 无变化 / 无既有审核均 false
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved');
  const clearedByTrim = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-1', sourceStartUs: 500_000, sourceEndUs: 2_500_000,
  });
  assert.equal(clearedByTrim.reviewCleared, true, '已审核成片做片段编辑必须返回 reviewCleared');
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, null, '编辑后审核必须被清除');
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_cover', assetId: assetC, timeUs: 6_500_000 }).reviewCleared,
    true,
    '封面编辑必须返回 reviewCleared',
  );
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  const baseStyle = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).subtitleStyleDefault;
  assert.equal(
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_subtitle_style', style: { ...baseStyle, fontSizePx: 70 } }).reviewCleared,
    true,
    '字幕样式编辑必须返回 reviewCleared',
  );
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_music', trackId: 'bgm-b', gainDb: -12, fadeInSec: 2, fadeOutSec: 3 }).reviewCleared,
    true,
    'BGM 编辑必须返回 reviewCleared',
  );
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'set_narration_gain', gainDb: -5 }).reviewCleared,
    true,
    '口播音量编辑必须返回 reviewCleared',
  );
  // 纯结构 split:不改画面、不删 review,不得谎报 reviewCleared
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  const splitNotCleared = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'split', clipId: 'clip-1', offsetUs: 1_000_000,
  });
  assert.equal(splitNotCleared.reviewCleared, false, '输出等价的纯结构 split 不得算作审核重置');
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved', 'split 不得清除审核');
  // 无既有审核时编辑、无变化提交:均 false
  resetPlan0Arrangement();
  assert.equal(
    applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'trim', clipId: 'clip-1', sourceStartUs: 500_000, sourceEndUs: 2_500_000 }).reviewCleared,
    false,
    '本来就没有审核时不得谎报 reviewCleared',
  );
  resetPlan0Arrangement();
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  const noopTrimB4 = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'trim', clipId: 'clip-1', sourceStartUs: 1_000_000, sourceEndUs: 3_000_000,
  });
  assert.equal(noopTrimB4.changed, false);
  assert.equal(noopTrimB4.reviewCleared, false, '无变化提交不得返回 reviewCleared');
  console.log('✓ 20. 审核重置提示(reviewCleared:片段/封面/字幕/BGM/口播为 true,split/无变化/无审核为 false)');

  // 跨分镜组、不同运镜的同源视频：编辑成功并返回提醒，不拦截操作。
  db.exec(`
    CREATE TABLE shot_sets (id TEXT PRIMARY KEY, projectId TEXT);
    CREATE TABLE shots (id TEXT PRIMARY KEY, shotSetId TEXT, sourceImageId TEXT);
    CREATE TABLE video_jobs (id TEXT PRIMARY KEY, shotId TEXT, shotSetId TEXT, sourceImageId TEXT,
      templateId TEXT, displayName TEXT DEFAULT '测试视频', createdAt TEXT);
    INSERT INTO shot_sets VALUES ('source-set-1', 'project-1'), ('source-set-2', 'project-1');
    INSERT INTO shots VALUES ('source-shot-a', 'source-set-1', 'original-image'), ('source-shot-c', 'source-set-2', 'original-image');
    INSERT INTO video_jobs (id, shotId) VALUES ('source-job-a', 'source-shot-a'), ('source-job-c', 'source-shot-c');
  `);
  for (const [assetId, jobId] of [[assetA, 'source-job-a'], [assetC, 'source-job-c']]) {
    db.prepare(`INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
      VALUES (?, ?, 'module4', ?, 'healthy', '2026-09-29')`)
      .run(jobId, assetId, JSON.stringify({ videoJobId: jobId }));
  }
  for (const edit of [
    { type: 'replace', clipId: 'clip-2', assetId: assetC },
    { type: 'insert', afterClipId: 'clip-2', assetId: assetC, durationUs: 1_000_000 },
  ] as const) {
    resetPlan0Arrangement();
    const result = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], edit);
    assert.equal(result.changed, true);
    assert.ok(result.warnings.some(message => message.includes('同源图')));
    assert.deepEqual(new Set(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).sourceConflictAssetIds), new Set([assetA, assetC]));
    assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).sourceConflictGroups?.[0].key, 'image:project-1:original-image');
  }
  resetPlan0Arrangement();
  // 更换本片唯一使用的版本是合法的。
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'replace', clipId: 'clip-1', assetId: assetC });
  assert.equal(batchSourceWarnings(db, currentArrangement(plans[0])).length, 0);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'split', clipId: 'clip-1', offsetUs: 1_000_000 });
  assert.equal(batchSourceWarnings(db, currentArrangement(plans[0])).length, 0, '同一视频分割不误报');
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).sourceConflictAssetIds, []);

  resetPlan0Arrangement();
  const legacyConflict = currentArrangement(plans[0]);
  (legacyConflict.clips as Array<Record<string, unknown>>)[1].assetId = assetC;
  legacyConflict.review = { decision: 'approved' };
  db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?').run(JSON.stringify(legacyConflict), outputVersionId);
  assert.match(batchSourceWarnings(db, legacyConflict).join(), /同源图/);
  setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
  assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved', '有提醒仍允许确认');
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'replace', clipId: 'clip-2', assetId: assetB });
  assert.equal(batchSourceWarnings(db, currentArrangement(plans[0])).length, 0, '替换后即时清除同源提醒');
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).sourceConflictAssetIds, []);
  const restoreResult = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], {
    type: 'restore_arrangement', snapshot: { clips: legacyConflict.clips },
  });
  assert.ok(restoreResult.warnings.some(message => message.includes('同源图')), '允许撤销恢复同源片段，并重新提醒');
  assert.deepEqual(new Set(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).sourceConflictAssetIds), new Set([assetA, assetC]));
  console.log('✓ 21. 同源提醒：替换/插入/撤销成功仍提醒，分割不误报，允许确认');

  resetPlan0Arrangement();
  const beforePackaging = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  const otherBeforePackaging = JSON.stringify(currentArrangement(plans[1]));
  const unpackagedHash = resolveFullRenderContractHash(db, outputVersionId);
  const packagingConfig = { enabled: true, template: 'overlay-journal' as const, varsOverrides: { title: '实木餐边柜' }, pointCues: [], pointCuesEdited: true, pointCuesMode: 'none' as const };
  const packagingEdit = { type: 'set_packaging' as const, config: packagingConfig, expectedEditRevision: beforePackaging.editRevision, expectedOutputVersionId: outputVersionId };
  const savedPackaging = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], packagingEdit);
  assert.equal(savedPackaging.editRevision, beforePackaging.editRevision + 1);
  assert.equal(savedPackaging.visualChanged, true);
  assert.equal(currentArrangement(plans[0]).review, undefined);
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).packaging?.pointCues, [], '显式清空卖点不被自动补回');
  assert.notEqual(resolveFullRenderContractHash(db, outputVersionId), unpackagedHash, '包装纳入正式导出内容身份');
  assert.equal(JSON.stringify(currentArrangement(plans[1])), otherBeforePackaging, '不改其他成片');
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], packagingEdit), /刷新/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...packagingEdit, expectedEditRevision: savedPackaging.editRevision, expectedOutputVersionId: 'old-version' }), /刷新/);
  assert.equal(applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...packagingEdit, expectedEditRevision: savedPackaging.editRevision }).changed, false, '同配置保存幂等');
  const enabledSnapshot = currentArrangement(plans[0]);
  const disabled = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...packagingEdit, expectedEditRevision: savedPackaging.editRevision, config: { ...packagingConfig, enabled: false } });
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'restore_arrangement', snapshot: { clips: enabledSnapshot.clips, packaging: enabledSnapshot.packaging }, expectedEditRevision: disabled.editRevision });
  assert.equal(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).packaging?.enabled, true, '撤销恢复包装配置');
  console.log('✓ 22. 包装保存/审核失效/内容身份/跨成片隔离/过期修订和版本/幂等/撤销');
  const restoredSticker: PackagingStickerInstance = {
    id: 'restore-sticker', assetId: 'recommend', styleMode: 'follow-template', fixedStyle: null,
    startFrame: 20, endFrame: 68, centerXPct: 50, centerYPct: 50, visualWidthPct: 30,
    rotationDeg: 0, trackIndex: 0, animation: 'soft', origin: { kind: 'manual' },
  };
  const stickerSnapshot = { clips: enabledSnapshot.clips, packaging: { ...packagingConfig, stickers: [restoredSticker] } };
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'restore_arrangement', snapshot: stickerSnapshot });
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).packaging?.stickers, [restoredSticker]);
  const validStickerArrangement = JSON.stringify(currentArrangement(plans[0]));
  const invalidStickerConfigs = [
    { stickers: [restoredSticker, restoredSticker] },
    { stickers: Array.from({ length: 129 }, (_, index) => ({ ...restoredSticker, id: `overflow-${index}` })) },
    { stickers: [{ ...restoredSticker, startFrame: 0 }] },
    { stickers: [{ ...restoredSticker, endFrame: 1_000_000 }] },
    { stickerDefaults: { animation: 'invalid-animation' } },
  ];
  const invalidRawConfigs = [
    ...invalidStickerConfigs.map((invalid) => ({ ...stickerSnapshot.packaging, ...invalid })),
    JSON.stringify({ ...stickerSnapshot.packaging, stickers: [restoredSticker, restoredSticker] }),
  ];
  for (const invalid of invalidRawConfigs) {
    const config = invalid as unknown as FinalEditPackagingConfig;
    const current = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
    for (const edit of [
      { type: 'restore_arrangement' as const, snapshot: { ...stickerSnapshot, packaging: config }, expectedEditRevision: current.editRevision },
      { type: 'set_packaging' as const, config, expectedEditRevision: current.editRevision, expectedOutputVersionId: outputVersionId },
      { type: 'set_cover' as const, assetId: assetC, timeUs: 1_000_000, packaging: config, expectedEditRevision: current.editRevision, expectedOutputVersionId: outputVersionId },
    ]) {
      assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], edit),
        (error: unknown) => error instanceof BatchDomainError && error.code === 'invalid_input',
        `${edit.type} 必须拒绝原始非法贴纸配置`);
      assert.equal(JSON.stringify(currentArrangement(plans[0])), validStickerArrangement, '非法贴纸恢复/保存必须零写入');
    }
  }
  console.log('✓ 贴纸历史恢复/包装/封面：合法快照保留，重复/超量/片头/越界/非法动效均零写入拒绝');
  resetPlan0Arrangement();
  const beforeCombinedCover = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  const otherBeforeCombinedCover = JSON.stringify(currentArrangement(plans[1]));
  const combinedCoverEdit = { type: 'set_cover' as const, assetId: assetC, timeUs: 1_000_000,
    framing: { scale: 1.5, offsetX: -.2, offsetY: .3 }, packaging: packagingConfig,
    expectedEditRevision: beforeCombinedCover.editRevision, expectedOutputVersionId: outputVersionId };
  const combinedCoverResult = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], combinedCoverEdit);
  const afterCombinedCover = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(afterCombinedCover.coverAssetId, assetC);
  assert.equal(afterCombinedCover.coverTimeUs, 1_000_000);
  assert.deepEqual(afterCombinedCover.coverFraming, combinedCoverEdit.framing);
  assert.equal(afterCombinedCover.packaging?.varsOverrides.title, '实木餐边柜');
  assert.equal(combinedCoverResult.editRevision, beforeCombinedCover.editRevision + 1, '封面和包装原子提交，只递增一次修订');
  assert.equal(currentArrangement(plans[0]).review, undefined);
  assert.equal(JSON.stringify(currentArrangement(plans[1])), otherBeforeCombinedCover);
  const combinedJson = JSON.stringify(currentArrangement(plans[0]));
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], combinedCoverEdit), /重新打开/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...combinedCoverEdit, expectedEditRevision: combinedCoverResult.editRevision, expectedOutputVersionId: 'stale' }), /重新打开/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...combinedCoverEdit, expectedEditRevision: combinedCoverResult.editRevision, assetId: assetNotInPool, packaging: { ...packagingConfig, varsOverrides: { title: '不能部分保存' } } }), /封面素材/);
  assert.equal(JSON.stringify(currentArrangement(plans[0])), combinedJson, '版本冲突或换图失败，不得只保存包装');
  assert.equal(applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...combinedCoverEdit, expectedEditRevision: combinedCoverResult.editRevision }).changed, false);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'restore_arrangement', expectedEditRevision: combinedCoverResult.editRevision,
    snapshot: { clips: beforeCombinedCover.clips, coverAssetId: beforeCombinedCover.coverAssetId, coverTimeUs: beforeCombinedCover.coverTimeUs, coverFraming: beforeCombinedCover.coverFraming, coverTitle: beforeCombinedCover.coverTitle, packaging: beforeCombinedCover.packaging } });
  const undoneCombinedCover = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.equal(undoneCombinedCover.coverAssetId, beforeCombinedCover.coverAssetId);
  assert.deepEqual(undoneCombinedCover.packaging, beforeCombinedCover.packaging, '一次撤销同时恢复封面和包装');
  console.log('✓ 合并封面：构图/选帧/包装原子保存、冲突、幂等、隔离和整包撤销');
  resetPlan0Arrangement();
  const beforeSource = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  const beforeSourceHash = resolveFullRenderContractHash(db, outputVersionId);
  const sourceEdit = { type: 'set_source_range' as const, clipId: 'clip-1', sourceStartUs: 4_000_000, sourceEndUs: 5_000_000,
    expectedEditRevision: beforeSource.editRevision, expectedOutputVersionId: outputVersionId };
  const sourceResult = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], sourceEdit);
  const afterSource = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  assert.deepEqual([afterSource.clips[0].sourceStartUs, afterSource.clips[0].sourceEndUs, afterSource.clips[0].timelineStartUs, afterSource.clips[0].timelineEndUs], [4_000_000, 5_000_000, 0, 1_000_000]);
  assert.equal(afterSource.clips[1].timelineStartUs, 2_000_000, '缩短选段保留后续片段和空位');
  assert.equal(sourceResult.visualChanged, true);
  assert.notEqual(resolveFullRenderContractHash(db, outputVersionId), beforeSourceHash, '出入点参与正式渲染身份');
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], sourceEdit), /重新打开/);
  const currentSourceEdit = { ...sourceEdit, expectedEditRevision: afterSource.editRevision };
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...currentSourceEdit, sourceEndUs: 7_000_000 }), /相邻片段/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...currentSourceEdit, sourceEndUs: 90_000_000 }), /素材范围/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...currentSourceEdit, sourceEndUs: 4_100_000 }), /0.5/);
  assert.equal(applyBatchOutputClipEdit(db, projectId, batchId, plans[0], currentSourceEdit).changed, false);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'restore_arrangement', snapshot: { clips: beforeSource.clips }, expectedEditRevision: afterSource.editRevision });
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips, beforeSource.clips, '出入点可撤销重读');
  console.log('✓ 23. 源视频选段：新源窗口/固定起点/空位/修订冲突/越界/渲染身份/撤销');
  resetPlan0Arrangement();
  const precise = currentArrangement(plans[0]);
  const preciseClips = precise.clips as Array<Record<string, unknown>>;
  preciseClips[0].sourceEndUs = 4_648_274;
  preciseClips[0].playbackRate = 1.824137;
  db.prepare('UPDATE batch_output_versions SET arrangementJson = ? WHERE id = ?').run(JSON.stringify(precise), outputVersionId);
  const preciseView = getBatchOutputArrangementView(db, projectId, batchId, plans[0]);
  const preciseTrim = { type: 'trim' as const, clipId: 'clip-1', sourceStartUs: 4_000_000, sourceEndUs: 7_648_274,
    expectedEditRevision: preciseView.editRevision, expectedOutputVersionId: outputVersionId };
  const preciseResult = applyBatchOutputClipEdit(db, projectId, batchId, plans[0], preciseTrim);
  const preciseAfter = clipOf(plans[0], 'clip-1');
  assert.equal(Number(preciseAfter.sourceEndUs) - Number(preciseAfter.sourceStartUs), 3_648_274, '微秒长度不因帧舍入改变');
  assert.equal(preciseAfter.timelineStartUs, 0);
  assert.equal(preciseAfter.timelineEndUs, 2_000_000, '相邻片段紧贴也能等长换窗');
  assert.equal(preciseAfter.playbackRate, 1.824137);
  assert.deepEqual(clipOf(plans[0], 'clip-2'), preciseClips[1], '不挤动相邻片段');
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], preciseTrim), /重新打开素材/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...preciseTrim, expectedEditRevision: preciseResult.editRevision, expectedOutputVersionId: 'stale' }), /重新打开素材/);
  assert.throws(() => applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { ...preciseTrim, expectedEditRevision: -1 }), /有效的内容版本/);
  applyBatchOutputClipEdit(db, projectId, batchId, plans[0], { type: 'restore_arrangement', snapshot: { clips: preciseClips }, expectedEditRevision: preciseResult.editRevision });
  assert.deepEqual(getBatchOutputArrangementView(db, projectId, batchId, plans[0]).clips, preciseView.clips, '等长截取可完整撤销');
  console.log('✓ 24. 共用截取：微秒时长/倍速/邻片位置/版本门禁/撤销');
  // 编辑入口负责封面副作用：实际调用领域编辑与排队，不靠路由源码表达式断言。
  {
    resetPlan0Arrangement();
    let wakes = 0;
    const logs: string[] = [];
    const log = (entry: { projectId: string; jobId?: string; level: 'info' | 'warn' | 'error' | 'debug'; message: string; attempt?: number }) => {
      logs.push(entry.message);
    };
    const options = { wakeScheduler: () => { wakes++; }, log };
    const taskCount = () => (db.prepare('SELECT COUNT(*) AS n FROM batch_tasks').get() as { n: number }).n;
    const editOutput = (edit: Parameters<typeof editBatchOutput>[4]) => editBatchOutput(db, projectId, batchId, plans[0], edit, options);
    const initialTasks = taskCount();
    const musicEdit = await editOutput({ type: 'set_music', trackId: 'bgm-b', gainDb: -12, fadeInSec: 2, fadeOutSec: 3 });
    assert.equal(musicEdit.changed, true);
    assert.equal(musicEdit.coverTaskId, null, '改配乐不排封面，即使 visualChanged 为 true');
    assert.equal(taskCount(), initialTasks);
    assert.equal(wakes, 0);

    resetPlan0Arrangement();
    setBatchPlanReviews(db, projectId, batchId, { planIds: [plans[0]], decision: 'approved' });
    const splitRevision = getBatchOutputArrangementView(db, projectId, batchId, plans[0]).editRevision;
    const splitEdit = await editOutput({ type: 'split', clipId: 'clip-1', offsetUs: 1_000_000 });
    assert.equal(splitEdit.coverTaskId, null);
    assert.equal(splitEdit.editRevision, splitRevision);
    assert.equal(readBatchPlanReview(db, projectId, batchId, plans[0]).decision, 'approved');
    assert.equal(taskCount(), initialTasks);

    resetPlan0Arrangement();
    const coverEdit = { type: 'set_cover' as const, assetId: assetC, timeUs: 3_250_000 };
    const savedCover = await editOutput(coverEdit);
    assert.ok(savedCover.coverTaskId);
    const coverTask = db.prepare('SELECT targetKind, targetId FROM batch_tasks WHERE id=?').get(savedCover.coverTaskId) as { targetKind: string; targetId: string };
    assert.deepEqual({ ...coverTask }, { targetKind: 'output_version_cover', targetId: outputVersionId });
    assert.equal(wakes, 1);
    const afterCoverTasks = taskCount();
    const repeatedCover = await editOutput(coverEdit);
    assert.equal(repeatedCover.changed, false);
    assert.equal(repeatedCover.coverTaskId, null);
    assert.equal(taskCount(), afterCoverTasks);
    assert.equal(wakes, 1);
    const beforeConflict = currentArrangement(plans[0]);
    await assert.rejects(editOutput({ ...coverEdit, timeUs: 3_500_000, expectedEditRevision: savedCover.editRevision - 1 }), /重新打开/);
    await assert.rejects(editBatchOutput(db, 'wrong-project', batchId, plans[0], coverEdit, options), BatchDomainError);
    assert.deepEqual(currentArrangement(plans[0]), beforeConflict);
    assert.equal(taskCount(), afterCoverTasks);
    assert.equal(wakes, 1);

    // 兼容换封面：相同抽帧请求也要唤醒既有任务，但不新建任务或递增修订。
    const legacyCover = await changeBatchOutputCoverFrame(db, projectId, batchId, plans[0], coverEdit.timeUs, options);
    assert.equal(legacyCover?.coverTaskId, savedCover.coverTaskId);
    assert.equal(legacyCover?.changed, false);
    assert.equal(legacyCover?.editRevision, savedCover.editRevision);
    assert.equal(taskCount(), afterCoverTasks);
    assert.equal(wakes, 2);
    assert.equal(await changeBatchOutputCoverFrame(db, 'wrong-project', batchId, plans[0], 0, options), null);
    assert.equal(wakes, 2);

    // 已保存的修改不会因为唤醒失败回滚，也不能被描述为未保存。
    await assert.rejects(editBatchOutput(db, projectId, batchId, plans[0], { ...coverEdit, timeUs: 3_750_000 }, {
      wakeScheduler: () => { throw new Error('test scheduler unavailable'); },
      log,
    }), /修改已保存，封面任务已排队/);
    assert.match(logs.at(-1) ?? '', /test scheduler unavailable/, '唤醒失败必须保留原始错误');
    assert.equal((currentArrangement(plans[0]).cover as { timeUs: number }).timeUs, 3_750_000);
    assert.equal(taskCount(), afterCoverTasks + 1);
    const wakeRetry = await changeBatchOutputCoverFrame(db, projectId, batchId, plans[0], 3_750_000, options);
    assert.ok(wakeRetry?.coverTaskId);
    assert.equal(taskCount(), afterCoverTasks + 1);

    // 损坏的旧封面可由有效 set_cover 修复，前置哈希失败不能阻止后续排队。
    const broken = currentArrangement(plans[0]);
    broken.cover = { assetId: 'missing-cover', timeUs: 0 };
    db.prepare('UPDATE batch_output_versions SET arrangementJson=? WHERE id=?').run(JSON.stringify(broken), outputVersionId);
    assert.throws(() => resolveCoverContractHash(db, outputVersionId));
    const repairedCover = await editOutput({ ...coverEdit, timeUs: 4_250_000 });
    assert.ok(repairedCover.coverTaskId);
    assert.equal((currentArrangement(plans[0]).cover as { assetId: string }).assetId, assetC);

    db.exec(`CREATE TRIGGER reject_test_cover_task BEFORE INSERT ON batch_tasks BEGIN SELECT RAISE(ABORT, 'test queue unavailable'); END;`);
    const beforeQueueFailureTasks = taskCount();
    try {
      await assert.rejects(editOutput({ ...coverEdit, timeUs: 4_750_000 }), /修改已保存，但封面任务未能排队/);
      assert.equal((currentArrangement(plans[0]).cover as { timeUs: number }).timeUs, 4_750_000);
      assert.equal(taskCount(), beforeQueueFailureTasks);
      assert.match(logs.at(-1) ?? '', /test queue unavailable/, '排队失败必须保留原始错误');
    } finally { db.exec('DROP TRIGGER reject_test_cover_task'); }
    console.log('✓ 25. 编辑编排：封面影响/幂等/纯分割/修订与归属/兼容入口/旧数据修复/保存后调度失败');
  }
  console.log('batch output clip edit tests passed');
} finally {
  db.close();
  fs.rmSync(storageRoot, { recursive: true, force: true });
}
