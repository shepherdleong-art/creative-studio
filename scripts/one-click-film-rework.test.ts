// 一键成片 09–12：候选计划范围、等长采用、撤销/恢复与高清来源去重。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocf-rework-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = dataRoot;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';

const { ensureOneClickFilmSchemaReady } = await import('../lib/one-click-film/schema.ts');
const { getOrCreateRun } = await import('../lib/one-click-film/store.ts');
const { upsertReviewFromDetection, approveReview } = await import('../lib/one-click-film/review.ts');
const {
  adoptCandidate, createCandidate, listCandidates, listVersions, restoreFilmVersion, revertAdoption,
  setCandidateResult, setCandidateTrim,
} = await import('../lib/one-click-film/rework.ts');
const { describeHdSources, isHdSourcePending, planHdSources } = await import('../lib/one-click-film/hd.ts');

const dbPath = path.join(dataRoot, 'workbench.db');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    providerId TEXT NOT NULL DEFAULT 'p', model TEXT NOT NULL DEFAULT 'm', prompt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY, projectId TEXT, status TEXT, providerTaskId TEXT, localVideoPath TEXT, errorMessage TEXT,
    rejectedAt TEXT, rejectReason TEXT
  );
  INSERT INTO projects (id, name) VALUES ('proj-1', '云朵床项目');
`);
await ensureOneClickFilmSchemaReady({ db, backupRoot: path.join(dataRoot, 'data', 'backups', 'schema-upgrades') });

const run = getOrCreateRun(db, 'proj-1');
const now = new Date().toISOString();
// 两个条目 + 两条已下载原片。
db.prepare(`INSERT INTO one_click_film_entries
  (id, runId, projectId, ordinal, code, structure, structureSource, soundMode, status, outline, narration,
   promptText, promptBaselineJson, promptDurationSec, promptAspectRatio, analysisId, productNameSnapshot,
   createdAt, updatedAt)
  VALUES ('e1', ?, 'proj-1', 1, 'F01', 'scene', 'auto', 'native', 'confirmed', '', '', '', '[]', 15, '3:4', 'a1', '云朵床', ?, ?),
         ('e2', ?, 'proj-1', 2, 'F02', 'problem', 'auto', 'native', 'confirmed', '', '', '', '[]', 15, '3:4', 'a1', '云朵床', ?, ?)
`).run(run.id, now, now, run.id, now, now);
db.prepare(`INSERT INTO video_jobs (id, projectId, status, providerTaskId, localVideoPath) VALUES
  ('v1', 'proj-1', 'succeeded', 'task-A', '/storage/videos/a.mp4'),
  ('v2', 'proj-1', 'succeeded', 'task-B', '/storage/videos/b.mp4')`).run();
db.prepare(`INSERT INTO one_click_film_video_jobs
  (id, runId, projectId, entryId, entryCode, requestKey, shotSetId, shotId, videoJobId, status, providerId,
   model, aspectRatio, durationSec, createdAt, updatedAt)
  VALUES ('j1', ?, 'proj-1', 'e1', 'F01', 'k1', 'ss1', 'sh1', 'v1', 'succeeded', 'pv', 'seedance', '3:4', 15, ?, ?),
         ('j2', ?, 'proj-1', 'e2', 'F02', 'k2', 'ss2', 'sh2', 'v2', 'succeeded', 'pv', 'seedance', '3:4', 15, ?, ?)
`).run(run.id, now, now, run.id, now, now);

for (const [jobId, entryId, code] of [['j1', 'e1', 'F01'], ['j2', 'e2', 'F02']] as const) {
  upsertReviewFromDetection(db, {
    run, jobId, entryId, entryCode: code,
    durationUs: 15_000_000, fps: 24, cutsUs: [6_000_000, 9_000_000], detection: 'cuts',
  });
  approveReview(db, { run, jobId });
}

// ── 候选计划：选区 3 秒，通道最少 4 秒时要生成 4 秒并如实展示 ──
const candidate = createCandidate(db, {
  run, entryId: 'e2', entryCode: 'F02', reviewJobId: 'j2', shotId: 's2',
  replaceStartUs: 6_000_000, replaceEndUs: 9_000_000,
  minimumGenerationUs: 4_000_000,
  prompt: '替换 6–9 秒，保留产品外观',
  references: [{ id: 'ref-1', kind: 'image', purpose: 'appearance', label: '产品图' }],
  providerId: 'pv', model: 'seedance',
});
assert.equal(candidate.replaceStartUs, 6_000_000);
assert.equal(candidate.replaceEndUs, 9_000_000);
assert.equal(candidate.requestedRangeUs, 4_000_000, '生成范围按通道最小时长扩展');
assert.equal(candidate.references[0]!.purpose, 'appearance');

// 候选还没完成时不能采用。
assert.throws(() => adoptCandidate(db, { run, candidateId: candidate.id }), /还没生成完成/);
db.prepare("INSERT INTO video_jobs (id, projectId, status, errorMessage) VALUES ('candidate-job','proj-1','needs_check','等待供应商核对')").run();
db.prepare("UPDATE one_click_film_candidates SET videoJobId='candidate-job' WHERE id=?").run(candidate.id);
assert.equal(listCandidates(db, run)[0]?.status, 'needs_check');
assert.equal(listCandidates(db, run)[0]?.errorMessage, '等待供应商核对');
const { syncRework } = await import('../lib/one-click-film/rework-generation.ts');
db.prepare("UPDATE video_jobs SET status='succeeded', localVideoPath='wide.mp4', errorMessage=NULL, rejectedAt=?, rejectReason=? WHERE id='candidate-job'")
  .run(now, '画幅不符：1920×1080');
await syncRework(db, run);
const rejected = listCandidates(db, run).find((item) => item.id === candidate.id)!;
assert.equal(rejected.status, 'failed');
assert.equal(rejected.videoUrl, null);
assert.equal(rejected.errorMessage, '画幅不符：1920×1080');
db.prepare("UPDATE video_jobs SET rejectedAt=NULL, rejectReason=NULL WHERE id='candidate-job'").run();

setCandidateResult(db, {
  run, candidateId: candidate.id, status: 'ready',
  localVideoPath: '/storage/one-click-film/candidates/c1.mp4', durationUs: 5_000_000,
});
// 候选长 5 秒，可移动截取起点，但不能越过可用范围。
setCandidateTrim(db, { run, candidateId: candidate.id, trimStartUs: 1_000_000 });
assert.throws(() => setCandidateTrim(db, { run, candidateId: candidate.id, trimStartUs: 3_000_000 }), /超出可用范围/);

adoptCandidate(db, { run, candidateId: candidate.id });
let candidates = listCandidates(db, run);
assert.equal(candidates.find((item) => item.id === candidate.id)!.adopted, true);
assert.equal(candidates.find((item) => item.id === candidate.id)!.trimStartUs, 1_000_000);

// 撤销后版本可追溯，恢复后再采用同一候选。
revertAdoption(db, { run, entryId: 'e2', entryCode: 'F02', shotId: 's2' });
candidates = listCandidates(db, run);
assert.equal(candidates.find((item) => item.id === candidate.id)!.adopted, false);
const versions = listVersions(db, run, 'e2');
assert.deepEqual(versions.map((version) => version.source), ['candidate', 'restore']);
assert.equal(versions[0]!.adopted.length, 1, '采用版本记录了当时的剪辑');

adoptCandidate(db, { run, candidateId: candidate.id });
assert.equal(listVersions(db, run, 'e2').length, 3);
approveReview(db, { run, jobId: 'j2' });

// ── 高清来源：同一来源只列一次，未采用候选不提交 ──
const unused = createCandidate(db, {
  run, entryId: 'e2', entryCode: 'F02', reviewJobId: 'j2', shotId: 's1',
  replaceStartUs: 0, replaceEndUs: 6_000_000, prompt: '未采用的候选',
  references: [], providerId: 'pv', model: 'seedance',
});
setCandidateResult(db, { run, candidateId: unused.id, status: 'ready', localVideoPath: '/tmp/u.mp4', durationUs: 6_000_000 });

const plan = planHdSources(db, run);
const ids = plan.sources.map((source) => source.sourceVideoJobId);
assert.ok(ids.includes('v1'), 'F01 原片来源进入清单');
assert.ok(ids.includes('v2'), 'F02 原片来源进入清单');
assert.ok(ids.includes(candidate.id), '已采用的补片来源进入清单');
assert.ok(!ids.includes(unused.id), '未采用的候选不得提交');
assert.equal(new Set(ids).size, ids.length, '同一来源只列一次');
assert.equal(plan.conversions, 3);
assert.ok(plan.totalEstimatedCostMicros > 0);
assert.deepEqual(plan.blocked, []);

// 样片缺少供应商标识时定位到具体条目。
db.prepare(`UPDATE video_jobs SET providerTaskId = NULL WHERE id = 'v1'`).run();
const blockedPlan = planHdSources(db, run);
assert.equal(blockedPlan.blocked[0]!.entryCode, 'F01');
assert.match(blockedPlan.blocked[0]!.reason, /供应商标识/);

const adoptedVersion = listVersions(db, run, 'e2').at(-1)!;
adoptCandidate(db, { run, candidateId: candidate.id, trimStartUs: 1_500_000 });
assert.equal(listCandidates(db, run).find((item) => item.id === candidate.id)?.trimStartUs, 1_500_000);
assert.equal(listVersions(db, run, 'e2').length, 4, '重新剪裁仍保留一个明确的历史版本');
assert.throws(() => adoptCandidate(db, { run, candidateId: candidate.id, trimStartUs: 3_000_000 }), /截取范围/);
assert.equal(listVersions(db, run, 'e2').length, 4);
assert.equal(listCandidates(db, run).find((item) => item.id === candidate.id)?.trimStartUs, 1_500_000);
restoreFilmVersion(db, run, 'j2', adoptedVersion.id);
assert.equal(listCandidates(db, run).find((item) => item.id === candidate.id)?.trimStartUs, 1_000_000);

const stale = createCandidate(db, {
  run, entryId: 'e2', entryCode: 'F02', reviewJobId: 'j2', shotId: 's2',
  replaceStartUs: 6_000_000, replaceEndUs: 9_041_667, prompt: '上一帧的候选',
  references: [], providerId: 'pv', model: 'seedance',
});
setCandidateResult(db, { run, candidateId: stale.id, status: 'ready', localVideoPath: '/tmp/stale.mp4', durationUs: 5_000_000 });
assert.throws(() => adoptCandidate(db, { run, candidateId: stale.id, trimStartUs: 1_000_000 }), /镜头选区已变更/);
assert.equal(listCandidates(db, run).find((item) => item.id === stale.id)?.trimStartUs, 0, '失败不写入新入点');

// A replacement original gets its own edit history even when the old original still has an adopted shot.
upsertReviewFromDetection(db, {
  run, jobId: 'j3', entryId: 'e2', entryCode: 'F02',
  durationUs: 15_000_000, fps: 24, cutsUs: [6_000_000, 9_000_000], detection: 'cuts',
});
const replacement = createCandidate(db, {
  run, entryId: 'e2', entryCode: 'F02', reviewJobId: 'j3', shotId: 's1',
  replaceStartUs: 0, replaceEndUs: 6_000_000, prompt: '新原片的第一个镜头',
  references: [], providerId: 'pv', model: 'seedance',
});
setCandidateResult(db, { run, candidateId: replacement.id, status: 'ready', localVideoPath: '/tmp/new.mp4', durationUs: 6_000_000 });
adoptCandidate(db, { run, candidateId: replacement.id });
const currentVersion = listVersions(db, run, 'e2').at(-1)!;
assert.deepEqual(currentVersion.adopted.map((edit) => edit.id), [replacement.id]);
const legacyState = { reviewJobId: 'j3', adopted: [...currentVersion.adopted, ...adoptedVersion.adopted] };
db.prepare('UPDATE one_click_film_versions SET stateJson=? WHERE id=?').run(JSON.stringify(legacyState), currentVersion.id);
revertAdoption(db, { run, entryId: 'e2', entryCode: 'F02', shotId: 's1' });
restoreFilmVersion(db, run, 'j3', currentVersion.id);
assert.deepEqual(listVersions(db, run, 'e2').at(-1)!.adopted.map((edit) => edit.id), [replacement.id]);

// ── 高清进度描述：覆盖排队、云端渲染、下载、本地合成、核对与失败 ──
const baseHdSource = {
  id: 'hd-row-1',
  entryCode: 'F01',
  sourceVideoJobId: 'v1',
  providerId: 'pv',
  model: 'seedance',
  accountRef: 'pv',
  status: 'pending' as const,
  rangeStartUs: 0,
  rangeEndUs: 15_000_000,
  estimatedCostMicros: 1_000_000,
  reusable: false,
  errorMessage: null,
};
assert.equal(isHdSourcePending({ ...baseHdSource, id: 'v1' }), false, '未提交的草稿来源不算转高清中');
assert.equal(describeHdSources([{ ...baseHdSource, id: 'v1' }]), null);

const nowMs = Date.parse('2026-12-08T08:01:25Z');
const queuedSummary = describeHdSources(
  [{ ...baseHdSource, queueStatus: 'pending', createdAt: '2026-12-08 08:00:00' }],
  { nowMs },
);
assert.equal(queuedSummary?.active, true);
assert.equal(queuedSummary?.stage, '高清任务排队中');
assert.match(queuedSummary?.detail ?? '', /已等待 1 分 25 秒/, 'SQLite UTC 时间戳按 UTC 计算等待时长');

const renderingSummary = describeHdSources(
  [{ ...baseHdSource, queueStatus: 'running', providerStatus: 'processing', startedAt: '2026-12-08 08:01:00' }],
  { nowMs },
);
assert.equal(renderingSummary?.stage, '云端高清渲染中');
assert.match(renderingSummary?.detail ?? '', /已等待 25 秒/);

const downloadingSummary = describeHdSources(
  [{ ...baseHdSource, queueStatus: 'running', providerStatus: 'succeeded', startedAt: '2026-12-08 08:00:30' }],
  { nowMs },
);
assert.equal(downloadingSummary?.stage, '正在下载高清成片');

const composingSummary = describeHdSources(
  [{ ...baseHdSource, status: 'ready', reusable: true }],
  { composing: true, nowMs },
);
assert.equal(composingSummary?.active, true);
assert.equal(composingSummary?.stage, '正在合成 1080P 高清预览');

const readySummary = describeHdSources([{ ...baseHdSource, status: 'ready', reusable: true }], { nowMs });
assert.equal(readySummary?.active, false);
assert.equal(readySummary?.tone, 'ok');

const failedSummary = describeHdSources([{ ...baseHdSource, status: 'failed', errorMessage: '上游超时' }], { nowMs });
assert.equal(failedSummary?.tone, 'fail');
assert.equal(failedSummary?.detail, '上游超时');

// ── 成片卡片与编辑器状态映射：待复核 / 待高清化 / 已高清待复核 / 已完成 ──
const { resolveEditorFilmStatus, resolveFilmCardStatus } = await import('../lib/one-click-film/card-status.ts');
assert.equal(resolveFilmCardStatus({ hasPreview: false }).label, '暂无原片');
const pendingReviewCard = resolveFilmCardStatus({
  hasPreview: true,
  record: { status: 'pending', ready: false, canExport: false, reason: '待审片', reviewStage: 'pending_review' },
});
assert.equal(pendingReviewCard.stage, 'pending_review');
assert.equal(pendingReviewCard.tone, 'warn');
assert.equal(pendingReviewCard.label, '待复核');

const pendingHdCard = resolveFilmCardStatus({
  hasPreview: true,
  record: { status: 'pending', ready: false, canExport: false, reason: '样片待转高清并复核', reviewStage: 'pending_hd' },
});
assert.equal(pendingHdCard.stage, 'pending_hd');
assert.equal(pendingHdCard.tone, 'run');
assert.equal(pendingHdCard.label, '待高清化');

const hdRunningCard = resolveFilmCardStatus({
  hasPreview: true,
  hdSummary: renderingSummary,
  record: { status: 'pending', ready: false, canExport: false, reason: '样片待转高清并复核', reviewStage: 'pending_hd' },
});
assert.equal(hdRunningCard.stage, 'hd_running');
assert.equal(hdRunningCard.label, '转高清中');
assert.equal(hdRunningCard.active, true);

const hdPendingReviewCard = resolveFilmCardStatus({
  hasPreview: true,
  hdSummary: readySummary,
  record: { status: 'pending', ready: false, canExport: false, reason: '样片待转高清并复核', reviewStage: 'pending_hd' },
});
assert.equal(hdPendingReviewCard.stage, 'hd_pending_review');
assert.equal(hdPendingReviewCard.tone, 'check');
assert.equal(hdPendingReviewCard.label, '已高清待复核');

const completedCard = resolveFilmCardStatus({
  hasPreview: true,
  record: { status: 'pending', ready: false, canExport: true, reason: '待包装', reviewStage: 'ready' },
});
assert.equal(completedCard.stage, 'completed');
assert.equal(completedCard.tone, 'ok');
assert.equal(completedCard.label, '已完成');

const exportedCompletedCard = resolveFilmCardStatus({
  hasPreview: true,
  exportedCount: 2,
  record: { status: 'ready', ready: true, canExport: true, reason: null, reviewStage: 'ready' },
});
assert.equal(exportedCompletedCard.label, '已完成');
assert.match(exportedCompletedCard.detail ?? '', /已导出 2 次/);

assert.equal(
  resolveEditorFilmStatus({ approved: false, draft: true, hdApproved: false, hdVideoUrl: null, canExport: false }).label,
  '待复核',
);
assert.equal(
  resolveEditorFilmStatus({ approved: true, draft: true, hdApproved: false, hdVideoUrl: null, canExport: false }).label,
  '待高清化',
);
assert.equal(
  resolveEditorFilmStatus({ approved: true, draft: true, hdApproved: false, hdVideoUrl: '/hd.mp4', canExport: false }).label,
  '已高清待复核',
);
assert.equal(
  resolveEditorFilmStatus({ approved: true, draft: true, hdApproved: true, hdVideoUrl: '/hd.mp4', canExport: true }).label,
  '已完成',
);

// ── 镜头片段提示词提取与单镜头返工组装 ──
const { buildPrompt, buildShotReworkVideoPrompt, extractShotPrompt } = await import('../lib/one-click-film/prompt.ts');
const fullPrompt = buildPrompt({
  subject: {
    product: '原木化妆台',
    appearance: '卧室床侧原木空间',
    points: ['镜子一合就空', '抽屉分格'],
    genre: '种草短片',
    model: { preset: 'adult_female', custom: '' },
  },
  structure: 'scene',
  sound: 'native',
  title: '镜子一合就空',
  angle: '小卧室也能塞下妆台',
  story: '先合镜再开抽屉展示收纳。',
  narration: '卧室太小放不下妆台？试试这款折叠镜。',
  durationSec: 15,
  aspectRatio: '3:4',
  directions: [
    '全景｜场景入口｜年轻女性走进卧室。',
    '中景｜妆台斜侧｜年轻女性单手向左打开镜门。',
    '近景｜抽屉特写｜拉开分格抽屉展示收纳。',
    '特写｜桌面细节｜展示插座就在手边。',
    '中景｜人物正侧｜年轻女性满意点头。',
    '全景｜缓缓拉远｜完整呈现卧室与妆台。',
  ],
});

const shot2 = extractShotPrompt(fullPrompt, { startSec: 2.5, endSec: 5.0 });
assert.equal(shot2.source, 'shots');
assert.deepEqual(shot2.matchedLabels, ['镜2（2.5–5.0s）']);
assert.equal(shot2.text, '中景｜妆台斜侧｜年轻女性单手向左打开镜门。');

// 轻微跨界（0.1s）不混入相邻镜头
const shot2WithBleed = extractShotPrompt(fullPrompt, { startSec: 2.4, endSec: 5.1 });
assert.deepEqual(shot2WithBleed.matchedLabels, ['镜2（2.5–5.0s）']);
assert.equal(shot2WithBleed.text, '中景｜妆台斜侧｜年轻女性单手向左打开镜门。');

// 合并跨多镜时同时提取多镜描述
const mergedShot = extractShotPrompt(fullPrompt, { startSec: 0, endSec: 5.0 });
assert.deepEqual(mergedShot.matchedLabels, ['镜1（0.0–2.5s）', '镜2（2.5–5.0s）']);
assert.equal(mergedShot.text, '全景｜场景入口｜年轻女性走进卧室。\n中景｜妆台斜侧｜年轻女性单手向左打开镜门。');

// 非标准自定义提示词直接回退全文
const customExtracted = extractShotPrompt('模特单手向右合上镜门', { startSec: 2.5, endSec: 5.0 });
assert.equal(customExtracted.source, 'full');
assert.equal(customExtracted.text, '模特单手向右合上镜门');

// 单镜头返工组装保留全局设定与时间区间标识，不混入其他无关分镜和旧口播
const composedShotPrompt = buildShotReworkVideoPrompt({
  sourcePromptText: fullPrompt,
  startSec: 2.5,
  endSec: 5,
  generationDurationSec: 4,
  shotPrompt: '中景｜妆台斜侧｜年轻女性单手向右合上镜门。',
  referenceLines: ['参考 1：产品外观'],
});
assert.ok(composedShotPrompt.includes('【全局设定】'), '保留人物与产品全局设定');
assert.ok(composedShotPrompt.includes('原木化妆台'), '保留产品约束');
assert.ok(composedShotPrompt.includes('重新生成正文第 2.5–5 秒的镜头'), '保留区间标识');
assert.ok(composedShotPrompt.includes('年轻女性单手向右合上镜门。'), '写入用户修改后的片段提示词');
assert.ok(!composedShotPrompt.includes('拉开分格抽屉展示收纳'), '不混入其他无关镜头');
assert.ok(!composedShotPrompt.includes('单手向左打开镜门'), '不混入修改前的旧镜头描述');
assert.ok(!composedShotPrompt.includes('【配音安排】'), '局部返工不混入整片旁白安排');
assert.ok(composedShotPrompt.includes('参考 1：产品外观'));

// 采用自定义提示词的整条重抽后，resolveReviewSourcePromptText 优先读取重抽提示词
const { resolveReviewSourcePromptText } = await import('../lib/one-click-film/rework-generation.ts');
const wholeCustom = createCandidate(db, {
  run, entryId: 'e2', entryCode: 'F02', reviewJobId: 'j3', shotId: 'whole',
  replaceStartUs: 0, replaceEndUs: 15_000_000, prompt: '重抽自定义提示词全文',
  references: [], providerId: 'pv', model: 'seedance',
});
assert.equal(resolveReviewSourcePromptText(db, 'j3', wholeCustom.id, fullPrompt), '重抽自定义提示词全文');
assert.equal(resolveReviewSourcePromptText(db, 'j3', null, fullPrompt), fullPrompt);

db.close();
fs.rmSync(dataRoot, { recursive: true, force: true });
console.log('one-click-film rework tests passed');
