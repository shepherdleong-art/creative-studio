import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ScriptOutput, ScriptOutputV3 } from '../lib/script-providers/types.ts';
import { buildMixcutContext, isUsableMixcutScriptDraft, mapWithConcurrency } from '../lib/final-edit/mixcut-context.ts';
import { findModule4Video } from '../lib/final-edit/module4-asset.ts';
import { createFinalEditWorkspace } from '../lib/final-edit/workspace.ts';
import { initFinalEditSchema } from '../lib/final-edit/schema.ts';
import { resolveFfprobePath, runFfmpeg } from '../lib/ffmpeg.ts';

// Phase 1 integration test for
// docs/superpowers/plans/2026-07-23-mixcut-technical-execution.md §5.1
// (`GET /api/projects/:projectId/final-edit/context`).
//
// Unlike Phase 0's scripts/final-edit-mixcut-context-contract.test.ts (which
// proved the four query rules as raw SQL against its own fixture, never
// importing implementation code), this test drives the REAL exported
// context-building function — buildMixcutContext from
// lib/final-edit/mixcut-context.ts — against its own isolated in-memory
// SQLite db and a real temp-directory storage root. It never imports
// lib/db.ts's getDb() or lib/data-root.ts's dataRoot(), so the real
// data/workbench.db is never touched.

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');

let activeMappers = 0;
let maxActiveMappers = 0;
const mapped = await mapWithConcurrency([0, 1, 2, 3, 4, 5, 6], 3, async (value) => {
  activeMappers += 1;
  maxActiveMappers = Math.max(maxActiveMappers, activeMappers);
  await new Promise((resolve) => setTimeout(resolve, 2));
  activeMappers -= 1;
  return value * 2;
});
assert.deepEqual(mapped, [0, 2, 4, 6, 8, 10, 12], '并发映射应保持输入顺序');
assert.ok(maxActiveMappers <= 3, '并发映射不得超过指定上限');
await assert.rejects(() => mapWithConcurrency([1], 0, async (value) => value), /positive integer/);

db.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    providerId TEXT NOT NULL,
    model TEXT NOT NULL,
    productCode TEXT DEFAULT '',
    productName TEXT DEFAULT '',
    productCategory TEXT DEFAULT '',
    storeCode TEXT DEFAULT '',
    productSubmodel TEXT DEFAULT '',
    productionType TEXT DEFAULT '',
    editorName TEXT DEFAULT '',
    namingDate TEXT DEFAULT '',
    currentExportIdentityId TEXT
  );

  CREATE TABLE shot_sets (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    name TEXT NOT NULL,
    productCode TEXT DEFAULT '',
    category TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Reduced to the columns buildMixcutContext's shotCount aggregation needs.
  CREATE TABLE shots (
    id TEXT PRIMARY KEY,
    shotSetId TEXT NOT NULL,
    indexNum INTEGER NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (shotSetId) REFERENCES shot_sets(id) ON DELETE CASCADE
  );

  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    shotSetId TEXT,
    shotId TEXT,
    sourceImageId TEXT,
    templateId TEXT,
    displayName TEXT,
    localVideoPath TEXT,
    filename TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    durationSec INTEGER NOT NULL DEFAULT 5,
    rejectedAt TEXT,
    rejectReason TEXT,
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- C5 友好名派生依赖的展示字段表（与生产核心 schema 同名同列）。
  CREATE TABLE image_assets (
    id TEXT PRIMARY KEY, projectId TEXT, filename TEXT NOT NULL, path TEXT NOT NULL
  );
  CREATE TABLE video_prompt_templates (
    id TEXT PRIMARY KEY, name TEXT NOT NULL
  );

  CREATE TABLE script_drafts (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'gemini',
    model TEXT NOT NULL,
    inputSnapshot TEXT NOT NULL,
    outputJson TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE project_scripts (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    shotSetId TEXT,
    currentRevisionId TEXT,
    generationTaskId TEXT,
    archivedAt TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE project_script_revisions (
    id TEXT PRIMARY KEY,
    scriptId TEXT NOT NULL,
    revisionNumber INTEGER NOT NULL,
    generationTaskId TEXT,
    libraryRevisionId TEXT,
    templateId TEXT NOT NULL DEFAULT '',
    templateVersion INTEGER NOT NULL DEFAULT 0,
    templateRationale TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL,
    contentJson TEXT NOT NULL,
    targetDurationSec INTEGER NOT NULL,
    estimatedDurationSec REAL,
    validationJson TEXT NOT NULL DEFAULT '{}',
    createdAt TEXT NOT NULL
  );

  CREATE TABLE final_edit_asset_analysis (
    videoJobId TEXT PRIMARY KEY,
    generatedJson TEXT NOT NULL DEFAULT '{}',
    manualOverrideJson TEXT NOT NULL DEFAULT '{}',
    fileFingerprint TEXT,
    mediaJson TEXT DEFAULT '{}',
    sourceIdentityJson TEXT,
    status TEXT NOT NULL DEFAULT 'succeeded'
  );
`);

// ---------------------------------------------------------------------------
// Real temp-directory storage root (not lib/data-root.ts's dataRoot()) so
// safe-path validation and fs.existsSync checks inside buildMixcutContext run
// against real files without ever touching the app's real storage/ tree.
// ---------------------------------------------------------------------------
const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mixcut-flow-test-'));
const videosDir = path.join(storageRoot, 'final-edits', 'videos');
fs.mkdirSync(videosDir, { recursive: true });

// One REAL, valid, tiny video file via ffmpeg's lavfi test source — same
// technique already used by scripts/ffmpeg-resolve.test.ts and
// scripts/final-edit-render.test.ts — so JC-2's probeVideoMedia is exercised
// end-to-end with real ffprobe output for at least one asset, not mocked.
const realVideoPath = path.join(videosDir, 'video-real.mp4');
await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=duration=1:size=320x240:rate=24', '-pix_fmt', 'yuv420p', '-y', realVideoPath]);

// ffprobe-static is unusable on some Apple Silicon machines. probeVideoMedia
// now falls back asynchronously to ffmpeg input metadata, so the real values
// are required regardless of which binary supplied them.
console.log(`probing with ffprobe candidate ${resolveFfprobePath()} and async ffmpeg fallback`);

// ---------------------------------------------------------------------------
// Fixture: project-a, two shot sets.
// ss-a created first (older); ss-b created second (newer) so the "no
// ?shotSetId= param" default-pick case has an unambiguous expected answer.
// ---------------------------------------------------------------------------
db.prepare(`
  INSERT INTO projects (id, name, createdAt, providerId, model, productCode, productName)
  VALUES ('project-a', '智能加湿器投放项目', '2026-01-05 10:00:00', 'provider-packy', 'gpt-image-2', 'JSQ-A1', '静音加湿器 A1')
`).run();

db.prepare(`
  INSERT INTO shot_sets (id, projectId, name, productCode, category, status, createdAt)
  VALUES
    ('ss-a', 'project-a', '客厅场景', 'JSQ-A1', '家电', 'approved', '2026-01-05 10:05:00'),
    ('ss-b', 'project-a', '卧室场景', 'JSQ-A1', '家电', 'approved', '2026-01-05 10:06:00')
`).run();

db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, createdAt) VALUES
  ('shot-a1', 'ss-a', 1, '2026-01-05 10:05:10'),
  ('shot-a2', 'ss-a', 2, '2026-01-05 10:05:11'),
  ('shot-a3', 'ss-a', 3, '2026-01-05 10:05:12'),
  ('shot-b1', 'ss-b', 1, '2026-01-05 10:06:10'),
  ('shot-b2', 'ss-b', 2, '2026-01-05 10:06:11')
`).run();

// ss-a videos: one real+succeeded+safe (the only one that should ever appear
// in a videoAssets[] detail list), plus four that each fail exactly one gate
// for the DETAIL list (status / status / unsafe path / missing file) while
// still counting toward the coarse ss-a sidebar aggregate where applicable
// (JC-3 is DB-only and doesn't re-check path safety or file existence).
//
// video-real-pending is the status-filter isolation fixture (code review
// Fix 1): it points at the SAME real file as video-real, so it passes both
// the safe-path check AND the fs.existsSync check (JC-4) — its status
// ('pending', not 'succeeded') is the ONLY thing that can exclude it from
// videoAssets[]. Without this row, video-pending (below) was the only
// non-succeeded fixture, but video-pending's file is never materialized on
// disk, so it was ALREADY excluded by JC-4 regardless of whether the
// `status = 'succeeded'` filter at mixcut-context.ts:209 did anything —
// i.e. a regression that weakened/removed the status filter (e.g. widening
// it to `status IN ('succeeded','pending')`) could not be caught by any
// existing row. video-real-pending breaks that confound.
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, localVideoPath, filename, status, durationSec, createdAt)
  VALUES
    ('video-real',         'project-a', 'ss-a', ?,                  'video-real.mp4', 'succeeded', 1, '2026-01-05 11:00:00'),
    ('video-real-pending', 'project-a', 'ss-a', ?,                  'video-real-pending.mp4', 'pending', 1, '2026-01-05 11:00:30'),
    ('video-pending',      'project-a', 'ss-a', ?,                  'video-pending.mp4', 'pending', 5, '2026-01-05 11:01:00'),
    ('video-unsafe',       'project-a', 'ss-a', '../../etc/passwd', 'video-unsafe.mp4', 'succeeded', 5, '2026-01-05 11:02:00'),
    ('video-missing',      'project-a', 'ss-a', ?,                  'video-missing.mp4', 'succeeded', 5, '2026-01-05 11:03:00')
`).run(realVideoPath, realVideoPath, path.join(videosDir, 'video-pending.mp4'), path.join(videosDir, 'does-not-exist.mp4'));
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, localVideoPath, filename, status, durationSec, rejectedAt, rejectReason, createdAt)
  VALUES ('video-real-rejected', 'project-a', 'ss-a', ?, 'video-real-rejected.mp4', 'succeeded', 1, '2026-01-05 11:00:15', '画面重复', '2026-01-05 11:00:15')
`).run(realVideoPath);
db.prepare(`
  INSERT INTO final_edit_asset_analysis (videoJobId, generatedJson, manualOverrideJson)
  VALUES ('video-real', ?, '{}')
`).run(JSON.stringify({ summary: '真实视频分析摘要' }));

// C5（D5）：video-real 补齐 shot/来源图/模板身份，让 videoAssets 的 displayName
// 走真实派生链路（旧任务 displayName 为 NULL → 按 shot 序号/来源图名/模板名/版次派生）。
db.prepare(`INSERT INTO image_assets (id, projectId, filename, path) VALUES ('img-a1', 'project-a', 'LH122K3-B1-沙发.png', '/data/img-a1.png')`).run();
db.prepare(`INSERT INTO video_prompt_templates (id, name) VALUES ('tpl-push', '缓慢推近')`).run();
db.prepare(`UPDATE video_jobs SET shotId = 'shot-a1', sourceImageId = 'img-a1', templateId = 'tpl-push' WHERE id = 'video-real'`).run();

// ss-b videos: purely for JC-3 aggregate coverage — files are never actually
// created on disk (JC-3's aggregation is pure SQL and must never touch the
// filesystem, so this is deliberate, not an oversight).
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, localVideoPath, filename, status, durationSec, createdAt)
  VALUES
    ('video-b1',      'project-a', 'ss-b', ?, 'video-b1.mp4', 'succeeded', 3,   '2026-01-05 12:00:00'),
    ('video-b2',      'project-a', 'ss-b', ?, 'video-b2.mp4', 'succeeded', 4,   '2026-01-05 12:01:00'),
    ('video-b-pending','project-a', 'ss-b', ?, 'video-b-pending.mp4', 'pending', 100, '2026-01-05 12:02:00')
`).run(path.join(videosDir, 'video-b1.mp4'), path.join(videosDir, 'video-b2.mp4'), path.join(videosDir, 'video-b-pending.mp4'));

// script_drafts under project-a: one valid V2 draft, plus one draft failing
// each of the three shape gates in isolation (version / shotSetId / segments).
const validScript: ScriptOutput = {
  version: 2,
  title: '静音加湿一整晚',
  platform: '抖音',
  tone: '种草',
  targetDurationSec: 15,
  template: '功能展示',
  shotSetId: 'ss-a',
  sellingPointMap: [{ shotId: 'shot-a1', sellingPoint: '超静音运行' }],
  segments: [
    { shotId: 'shot-a1', imageAssetId: 'img-shot-a1', narration: '夜晚加湿也不怕吵醒家人', subtitle: '静音加湿一整晚', rationale: '展示产品静音运行的核心卖点' },
    { shotId: 'shot-a2', imageAssetId: 'img-shot-a2', narration: '一键操作，长效续航', subtitle: '一键操作 长效续航', rationale: '展示操作便捷性' },
  ],
  droppedShots: [],
  fullScript: '夜晚加湿也不怕吵醒家人。一键操作，长效续航。',
};
const v1Draft = { version: 1, title: '旧版脚本', duration: '15秒', segments: [{ shotId: 'shot-a1', text: '夜晚加湿也不怕吵醒家人' }] };
const emptyShotSetIdDraft: ScriptOutput = { ...validScript, shotSetId: '' };
const emptySegmentsDraft: ScriptOutput = { ...validScript, segments: [], fullScript: '' };
const foreignShotSetDraft: ScriptOutput = { ...validScript, shotSetId: 'ss-c' };
const staleFullScriptDraft: ScriptOutput = { ...validScript, fullScript: '这是一份已经漂移的派生文案' };
const validV3Script: ScriptOutputV3 = {
  version: 3,
  title: '不看图的内容脚本',
  coverTitleParts: { primary: '下班轻松躺', secondary: '5芯软弹稳稳承托', source: 'model' },
  platform: '抖音', tone: '种草', templateId: 'scene_seeding', template: '场景种草', shotSetId: 'ss-a',
  targetDurationSec: 15, targetNarrationDurationSec: 14.166667, contentCharacterCount: 54,
  estimatedNarrationDurationSec: 12.857143, durationStatus: 'qualified', durationPolicyVersion: 'zh-tts-budget-v1',
  segments: [{ id: 'v3-segment-1', narration: 'V3口播保留自然标点。', subtitle: 'V3口播保留自然标点', sellingPointRefs: ['超静音运行'], visualIntent: '产品使用场景', visualKeywords: ['产品'] }],
  fullScript: 'V3口播保留自然标点。', fullSubtitle: 'V3口播保留自然标点',
};

db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson, createdAt) VALUES
  ('draft-valid', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:00:00'),
  ('draft-v1', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:01:00'),
  ('draft-empty-shotset', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:02:00'),
  ('draft-empty-segments', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:03:00'),
  ('draft-foreign-shotset', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:04:00'),
  ('draft-stale-fullscript', 'project-a', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-01-05 13:05:00'),
  ('draft-v3', 'project-a', 'openai-responses', 'gpt-5.5', '{}', ?, '2026-01-05 13:06:00')
`).run(JSON.stringify(validScript), JSON.stringify(v1Draft), JSON.stringify(emptyShotSetIdDraft), JSON.stringify(emptySegmentsDraft), JSON.stringify(foreignShotSetDraft), JSON.stringify(staleFullScriptDraft), JSON.stringify(validV3Script));

// ---------------------------------------------------------------------------
// 新核心层项目脚本 fixture：两个项目级脚本（空 shotSetId）。
// ps-old 的当前 revision 创建于 2026-01-05 14:00，ps-new 更新于 2026-01-06，
// 因此 ps-new 必须排在 ps-old 之前、且两者都排在所有 script_drafts 之前。
// ---------------------------------------------------------------------------
const projectScriptContent = (title: string, narration: string) => JSON.stringify({
  version: 3,
  title,
  shotSetId: '',
  targetDurationSec: 15,
  segments: [{ id: 'v3-p-1', narration, subtitle: narration, sellingPointRefs: [], visualIntent: '', visualKeywords: [] }],
  fullScript: narration,
});
db.prepare(`
  INSERT INTO project_scripts (id, projectId, shotSetId, currentRevisionId, generationTaskId, archivedAt, createdAt, updatedAt)
  VALUES
    ('ps-old', 'project-a', NULL, 'ps-old-r1', NULL, NULL, '2026-01-05 13:30:00', '2026-01-05 14:00:00'),
    ('ps-new', 'project-a', NULL, 'ps-new-r2', NULL, NULL, '2026-01-05 15:00:00', '2026-01-06 09:00:00')
`).run();
db.prepare(`
  INSERT INTO project_script_revisions (id, scriptId, revisionNumber, origin, contentJson, targetDurationSec, createdAt)
  VALUES
    ('ps-old-r1', 'ps-old', 1, 'ai_generate', ?, 15, '2026-01-05 14:00:00'),
    ('ps-new-r1', 'ps-new', 1, 'ai_generate', ?, 15, '2026-01-05 15:00:00'),
    ('ps-new-r2', 'ps-new', 2, 'ai_generate', ?, 15, '2026-01-06 09:00:00')
`).run(
  projectScriptContent('项目脚本旧档', '项目脚本旧档正文。'),
  projectScriptContent('项目脚本首版', '项目脚本首版正文。'),
  projectScriptContent('项目脚本新版', '项目脚本新版正文。'),
);

// ---------------------------------------------------------------------------
// Fixture: project-b — unrelated project (isolation + "wrong project" gate).
// ---------------------------------------------------------------------------
db.prepare(`
  INSERT INTO projects (id, name, createdAt, providerId, model, productCode, productName)
  VALUES ('project-b', '空气净化器投放项目', '2026-02-10 09:30:00', 'provider-packy', 'gemini-3-pro-image-preview', 'KQJHQ-B2', '空气净化器 B2')
`).run();
db.prepare(`
  INSERT INTO shot_sets (id, projectId, name, productCode, category, status, createdAt)
  VALUES ('ss-c', 'project-b', '客厅场景', 'KQJHQ-B2', '家电', 'approved', '2026-02-10 09:35:00')
`).run();
db.prepare(`
  INSERT INTO video_jobs (id, projectId, shotSetId, localVideoPath, filename, status, durationSec, createdAt)
  VALUES ('video-c1', 'project-b', 'ss-c', ?, 'video-c1.mp4', 'succeeded', 5, '2026-02-10 10:00:00')
`).run(path.join(videosDir, 'video-c1.mp4'));
const validScriptForB: ScriptOutput = { ...validScript, title: '空气净化更清新', shotSetId: 'ss-c', fullScript: '强力净化，还你清新空气。' };
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson, createdAt) VALUES
  ('draft-for-b', 'project-b', 'gemini', 'gemini-3.5-flash', '{}', ?, '2026-02-10 12:00:00')
`).run(JSON.stringify(validScriptForB));

// =============================================================================
// isUsableMixcutScriptDraft: V2/V3 share the shape gate while other versions remain legacy-only.
// Task 2 contract test's isolated checks on its local copy of this logic).
// =============================================================================
assert.equal(isUsableMixcutScriptDraft(validScript), true, '合法 V2 草稿必须通过网关');
assert.equal(isUsableMixcutScriptDraft(validV3Script), true, '合法 V3 草稿必须进入智能混剪');
assert.equal(isUsableMixcutScriptDraft(v1Draft), false, 'V1 草稿继续走既有 legacy 兼容路径');
assert.equal(isUsableMixcutScriptDraft(emptyShotSetIdDraft), true, '空 shotSetId 是项目级脚本，结构校验应通过');
assert.equal(isUsableMixcutScriptDraft(emptySegmentsDraft), false, '空 segments[] 必须被拒绝');
assert.equal(isUsableMixcutScriptDraft(null), false, 'null 必须被拒绝');
assert.equal(isUsableMixcutScriptDraft('not an object'), false, '非对象必须被拒绝');

// =============================================================================
// (a) project-not-found -> null (pure function; workspace.ts wraps this as
// FinalEditError, not exercised by this test — see report).
// =============================================================================
const missingProjectContext = await buildMixcutContext(db, storageRoot, 'project-does-not-exist', null);
assert.equal(missingProjectContext, null, '不存在的项目必须返回 null');

// =============================================================================
// (b) JC-1: currentShotSetId default pick, explicit echo, and
// invalid/foreign-param fallback.
// =============================================================================
const defaultContext = await buildMixcutContext(db, storageRoot, 'project-a', null);
assert.ok(defaultContext);
assert.equal(defaultContext.currentShotSetId, 'ss-b', '未传 shotSetId 时应默认选中最近创建的分镜组 ss-b');

const explicitContext = await buildMixcutContext(db, storageRoot, 'project-a', 'ss-a');
assert.ok(explicitContext);
assert.equal(explicitContext.currentShotSetId, 'ss-a', '显式传入且属于该项目的 shotSetId 必须原样回显，即使不是最近创建的那个');

const bogusIdContext = await buildMixcutContext(db, storageRoot, 'project-a', 'shot-set-does-not-exist-anywhere');
assert.ok(bogusIdContext);
assert.equal(bogusIdContext.currentShotSetId, 'ss-b', '完全不存在的 shotSetId 必须静默回退到默认值，不报错');

const foreignIdContext = await buildMixcutContext(db, storageRoot, 'project-a', 'ss-c');
assert.ok(foreignIdContext);
assert.equal(foreignIdContext.currentShotSetId, 'ss-b', '属于别的项目的 shotSetId 必须视同缺省，回退到默认值');

// =============================================================================
// (a) project/shotSet/status/path isolation, now via real code (Task 2 proved
// the same properties in raw SQL; this proves buildMixcutContext honors them).
// =============================================================================
const projectBContext = await buildMixcutContext(db, storageRoot, 'project-b', null);
assert.ok(projectBContext);
assert.equal(projectBContext.shotSets.length, 1);
assert.equal(projectBContext.shotSets[0].id, 'ss-c');
assert.equal(projectBContext.drafts.length, 1);
assert.equal(projectBContext.drafts[0].id, 'draft-for-b');
assert.equal(projectBContext.project.productCode, 'KQJHQ-B2');

assert.ok(!defaultContext.shotSets.some((s) => s.id === 'ss-c'), 'project-a 的 shotSets 不得泄漏 project-b 的 ss-c');
assert.ok(!defaultContext.drafts.some((d) => d.id === 'draft-for-b'), 'project-a 的 drafts 不得泄漏 project-b 的合法草稿');

// =============================================================================
// (c) script draft gates, via real code: only draft-valid survives; each of
// the other three malformed drafts is excluded for its own single reason.
// =============================================================================
assert.deepEqual(
  defaultContext.drafts.map((d) => d.id),
  ['ps-new', 'ps-old', 'draft-valid', 'draft-empty-shotset', 'draft-stale-fullscript', 'draft-v3'],
  '项目脚本必须按当前 revision 创建时间降序排在 script_drafts 之前',
);
assert.ok(!defaultContext.drafts.some((draft) => draft.id === 'draft-foreign-shotset'), '当前项目草稿不得引用其他项目的 shotSetId');

// 项目脚本显式身份：sourceKind/sourceRevisionId/sourceRevisionNumber 必须随 drafts
// 返回（且不得携带任务快照），历史行 revision 身份为 null。
const psNewDraft = defaultContext.drafts.find((draft) => draft.id === 'ps-new');
assert.ok(psNewDraft, '项目脚本 ps-new 必须出现在 context drafts');
assert.equal(psNewDraft.sourceKind, 'project');
assert.equal(psNewDraft.sourceRevisionId, 'ps-new-r2', 'drafts 必须暴露当前 revision id');
assert.equal(psNewDraft.sourceRevisionNumber, 2);
assert.equal(psNewDraft.shotSetId, '', '项目脚本是项目级的，shotSetId 为空');
assert.equal(psNewDraft.narrationText, '项目脚本新版正文。');
const psOldDraft = defaultContext.drafts.find((draft) => draft.id === 'ps-old');
assert.ok(psOldDraft);
assert.equal(psOldDraft.sourceRevisionId, 'ps-old-r1');
assert.equal(psOldDraft.sourceRevisionNumber, 1);
const validDraftView = defaultContext.drafts.find((draft) => draft.id === 'draft-valid');
assert.equal(validDraftView?.sourceKind, 'legacy', 'script_drafts 历史行必须标记为 legacy');
assert.equal(validDraftView?.sourceRevisionId, null);
assert.equal(validDraftView?.sourceRevisionNumber, null);
const staleDraftView = defaultContext.drafts.find((draft) => draft.id === 'draft-stale-fullscript');
assert.ok(validDraftView && staleDraftView);
assert.equal(validDraftView.shotSetId, 'ss-a');
assert.equal(validDraftView.narrationText, validScript.segments.map((segment) => segment.narration).join('\n'), 'narrationText 应从有序 segments 派生');
assert.equal(staleDraftView.narrationText, validDraftView.narrationText, '陈旧 fullScript 不得覆盖真实 segments 文案');
assert.equal(validDraftView.targetDurationSec, 15);
assert.equal(validDraftView.provider, 'gemini');
assert.equal(validDraftView.model, 'gemini-3.5-flash');
const v3DraftView = defaultContext.drafts.find((draft) => draft.id === 'draft-v3');
assert.ok(v3DraftView);
assert.equal(v3DraftView.version, 3);
assert.equal(v3DraftView.narrationText, validV3Script.segments[0].narration);

// =============================================================================
// 显式请求 ss-b 时：项目脚本（空 shotSetId）仍可见，ss-a 的历史脚本必须隐藏。
// =============================================================================
const ssBContext = await buildMixcutContext(db, storageRoot, 'project-a', 'ss-b');
assert.ok(ssBContext);
assert.deepEqual(
  ssBContext.drafts.map((draft) => draft.id),
  ['ps-new', 'ps-old', 'draft-empty-shotset'],
  '请求 ss-b 时项目脚本与空 shotSetId 历史草稿必须可见，ss-a 的历史脚本不得出现',
);

// =============================================================================
// (d)+(e)+JC-2/JC-4: videoAssets[] for the CURRENT shot set (ss-a via
// explicitContext) contains exactly the one real/succeeded/safe/existing
// video — pending, unsafe-path, and missing-file rows are all silently
// excluded, not surfaced as errors.
// =============================================================================
assert.deepEqual(explicitContext.videoAssets.map((v) => v.videoJobId), ['video-real'], 'ss-a 的 videoAssets[] 只应包含通过全部校验的 video-real');

// Status-filter isolation (code review Fix 1): video-real-pending points at
// the exact same on-disk file as video-real (real, safe-path-valid,
// existing), so JC-4's fs.existsSync gate and the safe-path check both pass
// for it — its 'pending' status is the ONLY possible reason it can be
// excluded here. This specifically catches a regression that weakens or
// removes the `status = 'succeeded'` predicate at mixcut-context.ts:209
// (e.g. widening it to `status IN ('succeeded','pending')`), which the
// deepEqual assertion above would also fail on, but this makes the isolated
// claim explicit and independently verifiable.
assert.ok(
  !explicitContext.videoAssets.some((v) => v.videoJobId === 'video-real-pending'),
  'video-real-pending 与 video-real 指向同一个真实存在、路径安全的文件，唯一能排除它的只能是 status 过滤器'
);
const realAsset = explicitContext.videoAssets[0];
assert.equal(realAsset.shotSetId, 'ss-a');
assert.equal(realAsset.filename, 'video-real.mp4');
// C5（D5）：Mixcut 素材名优先展示派生的友好名；filename 物理身份不变。
assert.equal(realAsset.displayName, '01-LH122K3-B1-沙发-缓慢推近-V01.mp4', '旧任务 displayName 为 NULL 时必须按 shot 序号/来源图名/模板名/版次确定性派生');
assert.equal(realAsset.thumbnailUrl, '/api/projects/project-a/final-edit/shot-sets/ss-a/module4-assets/video-real/thumbnail');
assert.equal(realAsset.previewUrl, '/api/videos/final-edits/videos/video-real.mp4?preview=1');
assert.equal(realAsset.summary, '真实视频分析摘要');
assert.equal(realAsset.source, 'module4');

assert.ok(findModule4Video(db, { projectId: 'project-a', shotSetId: 'ss-a', videoJobId: 'video-real' }));
assert.equal(findModule4Video(db, { projectId: 'project-a', shotSetId: 'ss-a', videoJobId: 'video-real-rejected' }), null, '被剔除视频仍必须从新的素材枚举中隐藏');
assert.equal(findModule4Video(db, { projectId: 'project-a', shotSetId: 'ss-b', videoJobId: 'video-real' }), null, '其他分镜组不能读取 ss-a 视频缩略图');
assert.equal(findModule4Video(db, { projectId: 'project-b', shotSetId: 'ss-a', videoJobId: 'video-real' }), null, '其他项目不能读取 project-a 视频缩略图');
assert.ok(Math.abs(realAsset.durationUs - 1_000_000) < 200_000, `真实探测 durationUs=${realAsset.durationUs} 应接近 1,000,000`);
assert.equal(realAsset.width, 320, '真实探测宽度应为 320');
assert.equal(realAsset.height, 240, '真实探测高度应为 240');

// Rejection only changes the fresh material pool. Use a real workspace view
// here so the assertion covers a persisted timeline reference, not a hardcoded
// list that merely claims the timeline was unchanged.
const persistedDb = new Database(':memory:');
persistedDb.pragma('foreign_keys = ON');
persistedDb.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL, productCode TEXT DEFAULT '',
    productName TEXT DEFAULT '', productCategory TEXT DEFAULT '', storeCode TEXT DEFAULT '',
    productSubmodel TEXT DEFAULT '', productionType TEXT DEFAULT '', editorName TEXT DEFAULT '',
    namingDate TEXT DEFAULT '', currentExportIdentityId TEXT, sellingPointsJson TEXT DEFAULT '[]'
  );
  CREATE TABLE shot_sets (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL
  );
  CREATE TABLE shots (
    id TEXT PRIMARY KEY, shotSetId TEXT NOT NULL, indexNum INTEGER NOT NULL, latestGeneratedImageId TEXT
  );
  CREATE TABLE image_assets (
    id TEXT PRIMARY KEY, projectId TEXT, filename TEXT NOT NULL, path TEXT NOT NULL
  );
  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT, shotId TEXT,
    sourceImageId TEXT, templateId TEXT, displayName TEXT, createdAt TEXT,
    status TEXT NOT NULL, localVideoPath TEXT, filename TEXT, durationSec REAL,
    rejectedAt TEXT, rejectReason TEXT
  );
`);
initFinalEditSchema(persistedDb);
const persistedStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mixcut-flow-persisted-test-'));
const persistedVideoPath = path.join(persistedStorageRoot, 'videos', 'video-real.mp4');
fs.mkdirSync(path.dirname(persistedVideoPath), { recursive: true });
fs.copyFileSync(realVideoPath, persistedVideoPath);
const persistedFingerprint = createHash('sha256').update(fs.readFileSync(persistedVideoPath)).digest('hex');
persistedDb.prepare(`INSERT INTO projects (id, name, createdAt, productCode) VALUES ('project-a', '智能加湿器投放项目', '2026-01-05 10:00:00', 'JSQ-A1')`).run();
persistedDb.prepare(`INSERT INTO shot_sets (id, projectId, name) VALUES ('ss-a', 'project-a', '客厅场景')`).run();
persistedDb.prepare(`INSERT INTO shots (id, shotSetId, indexNum) VALUES ('shot-a1', 'ss-a', 1)`).run();
persistedDb.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, shotId, status, localVideoPath, filename, durationSec) VALUES ('video-real', 'project-a', 'ss-a', 'shot-a1', 'succeeded', ?, 'video-real.mp4', 1)`).run(persistedVideoPath);
persistedDb.prepare(`
  INSERT INTO final_edit_asset_analysis
    (videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status, mediaJson, generatedJson, analyzedAt, updatedAt)
  VALUES ('video-real', 'ss-a', ?, '', '', '2', 'succeeded', ?, ?, ?, ?)
`).run(
  persistedFingerprint,
  JSON.stringify({ durationUs: 1_000_000, width: 320, height: 240, fps: 24 }),
  JSON.stringify({ summary: '已用素材', sellingPoints: [], semanticTags: [], usableRanges: [{ startUs: 0, endUs: 1_000_000, qualityScore: 1 }], qualityIssues: [], coverFrameTimesUs: [0] }),
  '2026-08-30T13:00:00.000Z',
  '2026-08-30T13:00:00.000Z',
);
const persistedScript = {
  version: 2, title: '已用素材测试', coverTitleParts: { primary: '已用素材', secondary: '' },
  platform: '抖音', tone: '种草', targetDurationSec: 1, template: '功能展示', shotSetId: 'ss-a',
  sellingPointMap: [], droppedShots: [], fullScript: '已用素材', sourceNarrationText: '已用素材', editedNarrationText: '已用素材',
  scriptSyncState: 'synced', segments: [],
};
const persistedAt = '2026-08-30T13:00:00.000Z';
persistedDb.prepare(`
  INSERT INTO final_edit_groups
    (id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash, narrationConfigJson, coverTitleJson, textStylesJson, status, phase, revision, createdAt, updatedAt, selectedMaterialKeysJson)
  VALUES ('group-used-material', 'project-a', 'draft-used-material', 'ss-a', ?, 'used-material-hash', '{}', '{}', '{}', 'ready', 'succeeded', 0, ?, ?, ?)
`).run(JSON.stringify(persistedScript), persistedAt, persistedAt, JSON.stringify(['module4:video-real']));
const persistedTimeline = {
  fps: 24, introFrames: 20, bodyFrames: 24,
  clips: [{
    id: 'clip-used-material', videoJobId: 'video-real', sourceFingerprint: persistedFingerprint,
    sourceInFrame: 0, sourceOutFrame: 24, timelineInFrame: 0, timelineOutFrame: 24,
    boundSegmentId: null, framing: { scale: 1, offsetX: 0, offsetY: 0 }, manualUseOverride: false,
  }],
};
persistedDb.prepare(`
  INSERT INTO final_edit_variants
    (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, issuesJson, overlapJson, revision, createdAt, updatedAt)
  VALUES ('variant-used-material', 'group-used-material', 1, '3x4', ?, '{}', ?, '[]', '{}', 0, ?, ?)
`).run(
  JSON.stringify(persistedTimeline),
  JSON.stringify({ coverKey: 'video:video-real:0', kind: 'video_keyframe', sourceKey: 'module4:video-real', frameTimeUs: 0, framing: { scale: 1, offsetX: 0, offsetY: 0 } }),
  persistedAt,
  persistedAt,
);
const persistedWorkspace = createFinalEditWorkspace({
  db: persistedDb,
  storageRoot: persistedStorageRoot,
  probeVideo: async () => { throw new Error('未调用素材探测 seam'); },
  analyzeVideo: async () => { throw new Error('未调用素材分析 seam'); },
  synthesize: async () => { throw new Error('未调用口播 seam'); },
});

// ---------------------------------------------------------------------------
// 新核心层项目脚本进入单条混剪：ensureMixcutDraft 用项目脚本建 editing group 时，
// 快照必须携带源 revision 身份，load() 也必须把它投影回 view.script。
// ---------------------------------------------------------------------------
persistedDb.exec(`
  CREATE TABLE script_drafts (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'gemini',
    model TEXT NOT NULL, inputSnapshot TEXT NOT NULL, outputJson TEXT NOT NULL, createdAt TEXT NOT NULL, generationDurationMs INTEGER
  );
  CREATE TABLE project_scripts (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT, currentRevisionId TEXT,
    generationTaskId TEXT, archivedAt TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE project_script_revisions (
    id TEXT PRIMARY KEY, scriptId TEXT NOT NULL, revisionNumber INTEGER NOT NULL, generationTaskId TEXT,
    libraryRevisionId TEXT, templateId TEXT NOT NULL DEFAULT '', templateVersion INTEGER NOT NULL DEFAULT 0,
    templateRationale TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL, contentJson TEXT NOT NULL,
    targetDurationSec INTEGER NOT NULL, estimatedDurationSec REAL, validationJson TEXT NOT NULL DEFAULT '{}', createdAt TEXT NOT NULL
  );
`);
persistedDb.prepare(`
  INSERT INTO project_scripts (id, projectId, shotSetId, currentRevisionId, createdAt, updatedAt)
  VALUES ('ps-project', 'project-a', NULL, 'ps-project-r1', '2026-08-31T00:01:00.000Z', '2026-08-31T00:01:00.000Z')
`).run();
persistedDb.prepare(`
  INSERT INTO project_script_revisions (id, scriptId, revisionNumber, origin, contentJson, targetDurationSec, createdAt)
  VALUES ('ps-project-r1', 'ps-project', 1, 'ai_generate', ?, 15, '2026-08-31T00:01:00.000Z')
`).run(JSON.stringify({
  version: 3,
  title: '项目级脚本',
  shotSetId: '',
  targetDurationSec: 15,
  segments: [{ id: 'p-1', narration: '项目脚本正文。', subtitle: '项目脚本正文', sellingPointRefs: [], visualIntent: '', visualKeywords: [] }],
  fullScript: '项目脚本正文。',
}));
const mixcutDraftView = persistedWorkspace.ensureMixcutDraft({
  projectId: 'project-a',
  shotSetId: 'ss-a',
  scriptDraftId: 'ps-project',
  editedNarrationText: '',
  selectedMaterialKeys: [],
  providerId: 'vapi-qwen3-tts',
  voice: 'voice-a',
  speed: 1,
  analysisProviderId: '',
});
assert.equal(mixcutDraftView.status, 'editing');
assert.equal(mixcutDraftView.script.sourceDraftId, 'ps-project', '项目脚本必须能创建单条混剪编辑草稿');
assert.equal(mixcutDraftView.script.sourceScriptRevisionId, 'ps-project-r1', '编辑草稿快照必须记录源脚本 revision 身份');
assert.equal(mixcutDraftView.script.sourceScriptRevisionNumber, 1);
const reloadedDraftView = persistedWorkspace.load(mixcutDraftView.id);
assert.equal(reloadedDraftView.script.sourceScriptRevisionId, 'ps-project-r1', '重新 load 也必须稳定投影 revision 身份');

const persistedBeforeReject = persistedWorkspace.load('group-used-material');
assert.ok(persistedBeforeReject.variants[0].timeline.clips.some((clip) => clip.videoJobId === 'video-real'));
assert.ok(persistedBeforeReject.assets.some((asset) => asset.videoJobId === 'video-real'));
persistedDb.prepare(`UPDATE video_jobs SET rejectedAt=?, rejectReason='画面重复' WHERE id='video-real'`).run(persistedAt);
const persistedAfterReject = persistedWorkspace.load('group-used-material');
assert.ok(persistedAfterReject.variants[0].timeline.clips.some((clip) => clip.videoJobId === 'video-real'), '已用素材被剔除后，历史时间轴仍必须保留片段');
assert.ok(!persistedAfterReject.assets.some((asset) => asset.videoJobId === 'video-real'), '被剔除素材不得重新出现在新素材池');
const persistedCoverResult = persistedWorkspace.apply({
  scope: 'variant', variantId: 'variant-used-material', expectedRevision: 0,
  type: 'set_cover', coverKey: 'video:video-real:0',
});
assert.equal((persistedCoverResult.view as { cover: { coverKey: string | null } }).cover.coverKey, 'video:video-real:0', '被剔除的已用素材仍必须能作为已有成片封面来源');
persistedDb.close();
fs.rmSync(persistedStorageRoot, { recursive: true, force: true });

// bogusIdContext/defaultContext both resolve to ss-b as "current" — assert
// ss-b's videoAssets[] is empty, since none of its fixture files exist on
// disk (JC-4's fs.existsSync exclusion), reinforcing (e) for a second,
// independent shot set.
assert.deepEqual(defaultContext.videoAssets, [], 'ss-b 下没有真实存在的文件，videoAssets[] 应为空');

// =============================================================================
// (f) JC-3: shotSets[] coarse aggregate stays correct across BOTH shot sets
// in the same call, independent of which one is "current". ss-a's aggregate
// intentionally counts video-unsafe and video-missing (DB-only, no fs/path
// check) even though neither ever appears in a videoAssets[] detail list. The
// rejected row points at the same real file as video-real, so rejection—not
// path existence—is the only reason it is absent from the aggregate.
// =============================================================================
const ssA = defaultContext.shotSets.find((s) => s.id === 'ss-a');
const ssB = defaultContext.shotSets.find((s) => s.id === 'ss-b');
assert.ok(ssA && ssB);
assert.equal(ssA.shotCount, 3, 'ss-a 应有 3 个分镜');
assert.equal(ssA.succeededVideoCount, 3, 'ss-a 粗统计应排除已剔除视频，计入 video-real + video-unsafe + video-missing');
assert.equal(ssA.totalDurationUs, (1 + 5 + 5) * 1_000_000, 'ss-a totalDurationUs 应为未剔除视频的 durationSec 粗求和 * 1e6');
assert.equal(ssB.shotCount, 2, 'ss-b 应有 2 个分镜');
assert.equal(ssB.succeededVideoCount, 2, 'ss-b 粗统计应计入 video-b1 + video-b2，排除 pending 的 video-b-pending');
assert.equal(ssB.totalDurationUs, (3 + 4) * 1_000_000, 'ss-b totalDurationUs 应为 3+4 秒的粗求和 * 1e6');

// =============================================================================
// Redline (plan §11.1 / ExportIdentity.productCode JSDoc), via real code.
// =============================================================================
assert.equal(defaultContext.project.productCode, 'JSQ-A1');
assert.notEqual(defaultContext.project.productCode, 'gpt-image-2', 'productCode 绝不能读成 projects.model 的值');
assert.equal(defaultContext.project.productName, '静音加湿器 A1');
assert.equal(defaultContext.project.name, '智能加湿器投放项目');
assert.equal(defaultContext.project.createdAt, '2026-01-05 10:00:00');

// =============================================================================
// Cleanup.
// =============================================================================
db.prepare('UPDATE script_drafts SET outputJson=? WHERE id=?').run(JSON.stringify({ ...validScript, segments: [], fullScript: '床边收纳\n暖光陪伴' }), 'draft-valid');
// The imported full-text shape must pass the same context route as segmented scripts.
const fullTextContext = await buildMixcutContext(db, storageRoot, 'project-a', 'ss-a');
assert.ok(fullTextContext?.drafts.some(draft => draft.narrationText === '床边收纳\n暖光陪伴'));
fs.rmSync(storageRoot, { recursive: true, force: true });
db.close();

console.log('final-edit mixcut flow tests passed');
