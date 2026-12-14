import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FinalEditVariantView } from '../lib/final-edit/types.ts';
import { releaseReservedExportTarget, type ReservedProjectExportTarget } from '../lib/final-edit/export-naming.ts';
import { createLocalAccessContext, runWithAccessContext, setTaskAccessContextFactory } from '../lib/media-core/access-context.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-final-edit-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;

const {
  createFinalEditWorkspace,
  FinalEditError,
  MIXCUT_PREPARE_PHASE_RANGES,
  buildAlignedSubtitleCues,
  parseRenderRevisionFromSnapshot,
} = await import('../lib/final-edit/workspace.ts');
const {
  abortRunningFinalEditJobs,
  createFinalEditJobController,
  waitForFinalEditJobsIdle,
} = await import('../lib/final-edit/worker.ts');
const { initFinalEditSchema } = await import('../lib/final-edit/schema.ts');

const automaticCueFixture = buildAlignedSubtitleCues({
  version: 2, source: 'module3', sourceDraftId: 'fixture', sourceScriptUpdatedAt: null,
  sourceScriptVersion: 3, title: '字幕参数', targetDurationSec: 15, shotSetId: 'set-a',
  sourceNarrationText: '', sourceSegments: [], editedNarrationText: '', scriptSyncState: 'synced',
  fullScript: '厚度3.5cm，提升20%，靠背112°，适配9:16画幅。',
  segments: [{ id: 'parameter-segment', shotId: '', narration: '厚度3.5cm，提升20%，靠背112°，适配9:16画幅。', subtitle: '模型字幕不可信！' }],
}, {
  relativePath: 'fixture.wav', durationUs: 4_000_000,
  segmentTimings: [{ segmentId: 'parameter-segment', startUs: 0, endUs: 4_000_000 }],
  wordTimings: [{ text: '厚度3.5cm，提升20%，靠背112°，适配9:16画幅。', startUs: 0, endUs: 4_000_000 }],
});
assert.deepEqual(automaticCueFixture.map((cue) => cue.text), ['厚度3.5cm', '提升20%', '靠背112°', '适配9:16画幅']);
assert.ok(automaticCueFixture.every((cue) => cue.textSource === 'script' && !/[，。！？；、,.!?;\s]$/u.test(cue.text)));

const alignedBoundaryFixture = buildAlignedSubtitleCues({
  version: 2, source: 'module3', sourceDraftId: 'fixture', sourceScriptUpdatedAt: null,
  sourceScriptVersion: 3, title: '词级边界', targetDurationSec: 15, shotSetId: 'set-a',
  sourceNarrationText: '', sourceSegments: [], editedNarrationText: '', scriptSyncState: 'synced',
  fullScript: '第一句很慢，第二句很快。',
  segments: [{ id: 'word-boundary-segment', shotId: '', narration: '第一句很慢，第二句很快。', subtitle: '' }],
}, {
  relativePath: 'fixture.wav', durationUs: 4_000_000,
  segmentTimings: [{ segmentId: 'word-boundary-segment', startUs: 0, endUs: 4_000_000 }],
  wordTimings: [
    { text: '第一句很慢，', startUs: 0, endUs: 3_000_000 },
    { text: '第二句很快。', startUs: 3_000_000, endUs: 4_000_000 },
  ],
});
assert.deepEqual(alignedBoundaryFixture.map((cue) => [cue.text, cue.startUs, cue.endUs]), [
  ['第一句很慢', 0, 3_000_000],
  ['第二句很快', 3_000_000, 4_000_000],
], '非降级字幕必须使用词级对齐边界，而不是按字符比例平分');

const longLine = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰';
const longLineCues = buildAlignedSubtitleCues({
  version: 2, source: 'module3', sourceDraftId: 'fixture', sourceScriptUpdatedAt: null,
  sourceScriptVersion: 3, title: '', targetDurationSec: 15, shotSetId: 'set-a',
  sourceNarrationText: longLine, sourceSegments: [], editedNarrationText: longLine, scriptSyncState: 'synced',
  fullScript: longLine, segments: [{ id: 's', shotId: '', narration: longLine, subtitle: '' }],
}, {
  relativePath: 'fixture.wav', durationUs: 3_000_000,
  segmentTimings: [{ segmentId: 's', startUs: 0, endUs: 3_000_000 }],
  wordTimings: [{ text: longLine, startUs: 0, endUs: 3_000_000 }],
});
assert.deepEqual(longLineCues.map(cue => cue.text.length), [8, 7]);
assert.equal(longLineCues.map(cue => cue.text).join(''), longLine);
assert.deepEqual(longLineCues.map(cue => [cue.startUs, cue.endUs]), [[0, 1_600_000], [1_600_000, 3_000_000]]);

const storageRoot = path.join(root, 'storage');
fs.mkdirSync(path.join(storageRoot, 'videos'), { recursive: true });

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
    productCode TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL,
    productName TEXT NOT NULL DEFAULT '', sellingPointsJson TEXT NOT NULL DEFAULT '[]',
    exportDirName TEXT NOT NULL DEFAULT '',
    storeCode TEXT NOT NULL DEFAULT '', productSubmodel TEXT NOT NULL DEFAULT '',
    productionType TEXT NOT NULL DEFAULT '', editorName TEXT NOT NULL DEFAULT '',
    namingDate TEXT NOT NULL DEFAULT '', currentExportIdentityId TEXT,
    finalEditAutoUseLimit INTEGER DEFAULT 2
  );
  CREATE TABLE shot_sets (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT NOT NULL);
  CREATE TABLE shots (
    id TEXT PRIMARY KEY, shotSetId TEXT NOT NULL, indexNum INTEGER NOT NULL,
    sourceImageId TEXT NOT NULL, latestGeneratedImageId TEXT
  );
  CREATE TABLE image_assets (
    id TEXT PRIMARY KEY, projectId TEXT, filename TEXT NOT NULL, path TEXT NOT NULL,
    mimeType TEXT NOT NULL DEFAULT 'image/png'
  );
  CREATE TABLE script_drafts (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, inputSnapshot TEXT NOT NULL, outputJson TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE video_jobs (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT, shotId TEXT,
    sourceImageId TEXT, templateId TEXT, displayName TEXT, createdAt TEXT,
    status TEXT NOT NULL, localVideoPath TEXT, filename TEXT, durationSec INTEGER,
    prompt TEXT NOT NULL DEFAULT '', rejectedAt TEXT, rejectReason TEXT
  );
`);
initFinalEditSchema(db);

db.prepare(`INSERT INTO projects (id, name, model, productCode, createdAt) VALUES ('p1', '沙发任务', 'gpt-image-2-not-product-code', 'SF-A1', '2026-07-23 16:00:00')`).run();
db.prepare(`INSERT INTO shot_sets (id, projectId, name) VALUES ('set-a', 'p1', '客厅'), ('set-b', 'p1', '卧室')`).run();
for (const [id, setId, index] of [['s1', 'set-a', 1], ['s2', 'set-a', 2], ['s3', 'set-b', 1]] as const) {
  const imagePath = path.join(storageRoot, `${id}.png`);
  fs.writeFileSync(imagePath, 'image');
  db.prepare(`INSERT INTO image_assets (id, projectId, filename, path) VALUES (?, 'p1', ?, ?)`).run(`img-${id}`, `${id}.png`, imagePath);
  db.prepare(`INSERT INTO shots (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId) VALUES (?, ?, ?, ?, ?)`).run(id, setId, index, `img-${id}`, `img-${id}`);
}
for (const [id, setId, shotId] of [['v1', 'set-a', 's1'], ['v2', 'set-a', 's2'], ['foreign', 'set-b', 's3']] as const) {
  const file = path.join(storageRoot, 'videos', `${id}.mp4`);
  fs.writeFileSync(file, `video-${id}`);
  db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, shotId, status, localVideoPath, filename, durationSec) VALUES (?, 'p1', ?, ?, 'succeeded', ?, ?, 12)`).run(id, setId, shotId, file, `${id}.mp4`);
}
// C5（D5）：旧任务（displayName NULL）补来源图身份，派生名走真实链路。
db.prepare(`UPDATE video_jobs SET sourceImageId = 'img-' || shotId WHERE id IN ('v1', 'v2')`).run();

db.exec('ALTER TABLE video_jobs ADD COLUMN openingCode TEXT');
db.prepare("UPDATE video_jobs SET openingCode='K2' WHERE id IN ('v1', 'v2')").run();

const script = {
  templateRewrite: { scriptCode: 'J1' },
  version: 2,
  title: '温柔包裹，慢享生活',
  coverTitleParts: { primary: '温柔包裹', secondary: '慢享生活' },
  platform: '小红书', tone: '温柔', targetDurationSec: 20, template: '种草', shotSetId: 'set-a',
  sellingPointMap: [], droppedShots: [], fullScript: '第一段第二段',
  segments: [
    { id: 'seg-1', shotId: 's1', imageAssetId: 'img-s1', narration: '第一段', subtitle: '第一段', rationale: '' },
    { id: 'seg-2', shotId: 's2', imageAssetId: 'img-s2', narration: '第二段', subtitle: '第二段', rationale: '' },
  ],
};
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson) VALUES ('script-1', 'p1', 'fake', 'fake', '{}', ?)`).run(JSON.stringify(script));

const synthesizedNarrations: string[][] = [];
let lastSynthesisProjectId: string | undefined;
let synthesizedDurationUs = 18_500_000;
const warmedPreviewPaths: string[] = [];
let semanticScoreCalls = 0;
const analysisFailures = new Set<string>();
let unresolvedAnalysis = false;
let localScenesOnly = false;
let degradeAlignment = false;
let analyzeVideoCalls = 0;
let activeAnalyses = 0;
let analysisPeak = 0;
let failPreview = false;
let failSemanticScore = false;
let abortNextPrepare = false;
let abortAtPrewarm = false;
let prewarmObservedAbort = false;
let activePrepareController: AbortController | null = null;
let holdPrepareSynthesis = false;
let releaseHeldPrepareSynthesis: (() => void) | null = null;
const semanticLogs: Array<{ level: string; message: string; attempt: number }> = [];
let checkpointSeen = false;
const prewarmObservations: Array<{
  groupStatus: string;
  jobStatus: string;
  phase: string;
  signalPresent: boolean;
}> = [];
const workspace = createFinalEditWorkspace({
  db,
  storageRoot,
  runJobsInline: true,
  probeVideo: async () => ({ durationUs: 12_000_000, width: 720, height: 960, fps: 24 }),
  analyzeVideo: async ({ videoJobId }) => {
    analyzeVideoCalls += 1;
    analysisPeak = Math.max(analysisPeak, ++activeAnalyses);
    await new Promise(resolve => setTimeout(resolve, videoJobId === 'v1' ? 15 : 1));
    activeAnalyses--;
    if (unresolvedAnalysis && videoJobId === 'v1') {
      throw Object.assign(new Error('不应透传的原始信息'), { code: 'llm_execution_unknown', failureCode: 'llm_response_empty' });
    }
    if (localScenesOnly && videoJobId === 'v1') {
      return {
        localSceneReason: 'llm_analysis_empty_stop', summary: '', sellingPoints: [], semanticTags: [],
        usableRanges: [{ startUs: 0, endUs: 12_000_000, qualityScore: 0.3 }],
        qualityIssues: [], coverFrameTimesUs: [],
      };
    }
    if (analysisFailures.has(videoJobId)) throw new Error('模拟素材分析失败');
    return {
      summary: videoJobId === 'v1' ? '沙发全景' : '面料细节',
      sellingPoints: [], semanticTags: [], usableRanges: [{ startUs: 0, endUs: 12_000_000, qualityScore: 1 }],
      qualityIssues: [], coverFrameTimesUs: [1_000_000],
    };
  },
  scoreSemanticMatrix: async () => {
    semanticScoreCalls += 1;
    if (failSemanticScore) throw new Error('模拟语义评分失败');
    return { score_matrix: [[0.95, 0.4], [0.4, 0.95]], hook_scores: [0.8, 0.2] };
  },
  semanticRetrySleep: async () => undefined,
  extractPackagingPoints: async (_text, _provider, signal, execution) => {
    const row = db.prepare(`
      SELECT g.narrationAudioPath, g.narrationDurationUs, g.wordTimingsJson, g.subtitleStateJson
      FROM final_edit_groups g JOIN final_edit_jobs j ON j.groupId=g.id WHERE j.id=? AND j.status='running'
    `).get(execution?.taskId) as { narrationAudioPath: string; narrationDurationUs: number; wordTimingsJson: string; subtitleStateJson: string };
    checkpointSeen = Boolean(signal && row?.narrationAudioPath && row.narrationDurationUs > 0
      && JSON.parse(row.wordTimingsJson).words.length && JSON.parse(row.subtitleStateJson).length);
    throw Object.assign(new Error('测试卖点返回空内容'), { code: 'llm_execution_unknown' });
  },
  log: ({ level, message, attempt }) => semanticLogs.push({ level, message, attempt }),
  materializeCoverFrame: async ({ cacheKey }) => {
    if (cacheKey.includes('v2')) throw new Error('模拟末帧封面抽取失败');
  },
  warmPreview: async ({ relativePath }) => {
    if (failPreview) throw new Error('模拟低清预览失败');
    const absolutePath = path.join(storageRoot, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    if (!fs.existsSync(absolutePath)) fs.writeFileSync(absolutePath, 'low-resolution-preview');
    warmedPreviewPaths.push(relativePath);
    return { relativePath };
  },
  prewarmPreviewMedia: async ({ jobId, groupId, signal }) => {
    const jobRow = db.prepare(`SELECT status, phase FROM final_edit_jobs WHERE id=?`).get(jobId) as {
      status: string;
      phase: string;
    };
    const groupRow = db.prepare(`SELECT status FROM final_edit_groups WHERE id=?`).get(groupId) as {
      status: string;
    };
    prewarmObservations.push({
      groupStatus: groupRow.status,
      jobStatus: jobRow.status,
      phase: jobRow.phase,
      signalPresent: Boolean(signal),
    });
    if (abortAtPrewarm) {
      abortAtPrewarm = false;
      activePrepareController?.abort();
    }
    if (signal?.aborted) {
      prewarmObservedAbort = true;
      throw Object.assign(new Error('prewarm aborted'), { name: 'AbortError' });
    }
    throw new Error('模拟预览预热失败');
  },
  estimateAnalysisCost: ({ requestCount }) => requestCount * 0.1,
  fitNarrationDuration: async ({ script }) => {
    return {
      editedNarrationText: script.segments
        .map((segment, index) => `贴合后的第${index + 1}段口播`)
        .join('\n'),
    };
  },
  synthesize: async (input) => {
    assert.equal(activeAnalyses, 0, '全部素材分析排空后才能开始口播');
    const { segments } = input;
    lastSynthesisProjectId = (input as unknown as { projectId?: string }).projectId;
    if (holdPrepareSynthesis) {
      await new Promise<void>((resolve) => { releaseHeldPrepareSynthesis = resolve; });
    }
    synthesizedNarrations.push(segments.map((segment) => segment.narration));
    return ({
    relativePath: 'final-edits/test/narration.wav',
    durationUs: synthesizedDurationUs,
    segmentTimings: segments.map((segment, index) => ({
      segmentId: segment.segmentId,
      startUs: Math.round(index * synthesizedDurationUs / segments.length),
      endUs: Math.round((index + 1) * synthesizedDurationUs / segments.length),
    })),
    wordTimings: segments.map((segment, index) => ({
      text: segment.narration,
      startUs: Math.round(index * synthesizedDurationUs / segments.length),
      endUs: Math.round((index + 1) * synthesizedDurationUs / segments.length),
    })),
    alignmentDegradedSegmentIds: degradeAlignment ? segments.map((segment) => segment.segmentId) : [],
  }); },
  createJobController: () => {
    const registration = createFinalEditJobController();
    activePrepareController = registration.controller;
    if (abortNextPrepare) {
      abortNextPrepare = false;
      registration.controller.abort();
    }
    return {
      signal: registration.controller.signal,
      release: () => {
        if (activePrepareController === registration.controller) activePrepareController = null;
        registration.release();
      },
    };
  },
});

const capacity = await workspace.preflight({ projectId: 'p1', scriptDraftId: 'script-1', count: 2, outputPreset: '3x4' });
assert.equal(capacity.assetCount, 2);
assert.deepEqual(capacity.videoJobIds.sort(), ['v1', 'v2']);
assert.ok(!capacity.videoJobIds.includes('foreign'));
const pricedCapacity = await workspace.preflight({ projectId: 'p1', scriptDraftId: 'script-1', count: 2, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision' });
assert.equal(pricedCapacity.estimatedCost, 0.2);
assert.equal(pricedCapacity.costCurrency, 'CNY');

const job = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 2, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(job.status, 'succeeded');
assert.ok(checkpointSeen, '提炼卖点前应保留口播、字幕和原始逐词时间戳，并传入停机信号');
assert.equal(analysisPeak, 2, '两个选中素材必须实际并行分析');
assert.equal(lastSynthesisProjectId, 'p1', '成片 TTS usage 必须沿 seam 传递 projectId');
assert.equal((db.prepare(`SELECT estimatedCost FROM final_edit_jobs WHERE id=?`).get(job.id) as { estimatedCost: number }).estimatedCost, 0.2);
assert.equal(semanticScoreCalls, 1, '一次 prepare 只能生成一次句段 × 场景语义矩阵');
assert.ok(semanticLogs.some((entry) => entry.level === 'warn' && entry.message.includes('预览素材预热失败')),
  '预览预热失败只能告警，不能改变 prepare 成功结果');
const firstPrewarmObservation = prewarmObservations.at(-1);
assert.ok(firstPrewarmObservation?.signalPresent, 'prepare must pass its abort signal to preview prewarm');
assert.equal(firstPrewarmObservation?.jobStatus, 'running',
  'prepare job must remain non-succeeded until preview prewarm finishes');
assert.notEqual(firstPrewarmObservation?.groupStatus, 'ready',
  'prepare group must remain non-ready until preview prewarm finishes');
assert.notEqual(firstPrewarmObservation?.groupStatus, 'partial',
  'prepare group must remain non-partial until preview prewarm finishes');

const group = workspace.load(job.groupId);
assert.equal(group.coverTitle.enabled, false, '新混剪组默认关闭旧封面标题，避免与包装标题叠加');
assert.equal(group.status, 'ready');
assert.equal(group.narrationDurationUs, 18_500_000);
assert.equal(group.totalDurationUs, 19_333_333);
assert.equal(group.variants.length, 2);
assert.equal(group.assets.length, 2);
assert.ok(group.assets.every((asset) => asset.shotSetId === 'set-a'));
assert.ok(group.assets.every((asset) => asset.thumbnailUrl.includes('/thumbnail')));
// C5（D5）：旧任务 displayName 为 NULL 时派生友好名；物理 filename 不变。
assert.deepEqual(
  group.assets.map((asset) => [asset.videoJobId, asset.filename, asset.displayName]),
  [['v1', 'v1.mp4', '01-s1-自定义-V01.mp4'], ['v2', 'v2.mp4', '02-s2-自定义-V01.mp4']],
  'assets 视图必须携带派生 displayName，filename 保持物理名',
);
assert.ok(group.coverCandidates.some((candidate) => candidate.coverKey.startsWith('video:')));
assert.ok(group.variants.every((variant) => variant.timeline.clips.every((clip) => clip.videoJobId !== 'foreign')));
assert.ok(group.variants.every((variant) => variant.timeline.clips[0]?.videoJobId === 'v1'), '当前分镜组第 1 张图的视频必须传入匹配器并用于开场');
assert.equal(warmedPreviewPaths.length, 2, 'previewing 必须调用真实预览预热 seam');
assert.ok(group.variants.every((variant) => variant.previewUrl?.includes('/api/videos/final-edits/previews/prepare/')));

const repeatJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
const repeatGroup = workspace.load(repeatJob.groupId);
assert.equal(semanticScoreCalls, 1, '素材与脚本不变时必须命中语义矩阵缓存，零 LLM 调用');
assert.deepEqual(repeatGroup.variants[0].timeline, group.variants[0].timeline, '相同输入必须得到完全相同的时间线和 clip ID');
assert.equal(repeatGroup.variants[0].previewUrl, group.variants[0].previewUrl, '相同输入和口播内容必须复用同一个低清预览缓存');
db.prepare(`UPDATE final_edit_semantic_matrix_cache SET semanticScoresJson='[]'`).run();
await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(semanticScoreCalls, 2, '损坏的矩阵缓存必须视为 miss 并重新评分');
// 多条并行分析时，错误要指出具体素材，保留未知状态，不能把上游原文写入任务。
unresolvedAnalysis = true;
db.prepare("UPDATE video_jobs SET displayName='手放家居-V02.mp4' WHERE id='v1'").run();
db.prepare("UPDATE final_edit_asset_analysis SET analyzerVersion='stale' WHERE videoJobId='v1'").run();
await assert.rejects(workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
}), { code: 'llm_execution_unknown' });
const failedAnalysis = db.prepare("SELECT errorCode, errorMessage FROM final_edit_jobs WHERE kind='prepare' ORDER BY rowid DESC LIMIT 1")
  .get() as { errorCode: string; errorMessage: string };
assert.equal(failedAnalysis.errorCode, 'llm_execution_unknown');
assert.match(failedAnalysis.errorMessage, /手放家居-V02\.mp4.*模型服务返回了空内容.*导入素材.*排除/);
assert.doesNotMatch(failedAnalysis.errorMessage, /不应透传/);
assert.equal(db.prepare("SELECT status FROM final_edit_asset_analysis WHERE videoJobId='v1'").pluck().get(), 'succeeded');
unresolvedAnalysis = false;
db.prepare("UPDATE video_jobs SET displayName=NULL WHERE id='v1'").run();
// 无 AI 正文时仍保留真实素材并完成混剪。只有本地切镜时不能向语义评分器发送空描述。
db.prepare("DELETE FROM final_edit_asset_analysis WHERE videoJobId='v1'").run();
localScenesOnly = true;
const beforeLocalScore = semanticScoreCalls;
const localJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, selectedMaterialKeys: ['module4:v1'], outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(localJob.status, 'succeeded');
const localGroup = workspace.load(localJob.groupId);
assert.equal(localGroup.assets.find(asset => asset.videoJobId === 'v1')?.analysisStatus, 'local');
assert.equal(semanticScoreCalls, beforeLocalScore);
assert.ok(localGroup.variants[0].timeline.clips.some(clip => clip.videoJobId === 'v1'));
assert.ok(localGroup.variants[0].issues.some(issue => issue.code === 'asset_local_scenes' && issue.severity === 'warning'));
assert.ok(!localGroup.variants[0].issues.some(issue => issue.code === 'asset_analysis_failed'));
const mixedJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(mixedJob.status, 'succeeded');
assert.equal(workspace.load(mixedJob.groupId).assets.find(asset => asset.videoJobId === 'v2')?.analysisStatus, 'succeeded');
// 创作时未选的同组素材仍在「素材调整」中，可以手动放入缺口并裁剪，不触发模型。
{
  const manualJob = await workspace.start({
    projectId: 'p1', scriptDraftId: 'script-1', count: 1, selectedMaterialKeys: ['module4:v2'], outputPreset: '3x4',
    providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
  });
  const draft = workspace.load(manualJob.groupId);
  const video = draft.assets.find(asset => asset.videoJobId === 'v1')!;
  assert.equal(video.analysisStatus, 'local');
  assert.ok(video.fingerprint && video.durationUs > 0);
  const variant = draft.variants[0];
  assert.ok(variant.timeline.clips.every(clip => clip.videoJobId !== video.videoJobId));
  const target = variant.timeline.clips.find(clip => clip.timelineOutFrame - clip.timelineInFrame >= 24)!;
  const callsBeforeEdit = analyzeVideoCalls;
  const gap = workspace.apply({
    scope: 'variant', variantId: variant.id, expectedRevision: variant.revision, type: 'delete_clip', clipId: target.id,
  }).view as FinalEditVariantView;
  const added = workspace.apply({
    scope: 'variant', variantId: variant.id, expectedRevision: gap.revision, type: 'insert_clip',
    videoJobId: video.videoJobId, sourceFingerprint: video.fingerprint, sourceInFrame: 0, sourceOutFrame: 24,
    timelineInFrame: target.timelineInFrame, timelineOutFrame: target.timelineInFrame + 24,
  }).view as FinalEditVariantView;
  const clip = added.timeline.clips.find(item => item.videoJobId === video.videoJobId)!;
  workspace.apply({
    scope: 'variant', variantId: variant.id, expectedRevision: added.revision, type: 'trim_clip', clipId: clip.id,
    sourceInFrame: 6, sourceOutFrame: 24, timelineInFrame: target.timelineInFrame + 6, timelineOutFrame: target.timelineInFrame + 24,
  });
  const saved = workspace.load(draft.id).variants[0].timeline.clips.find(item => item.id === clip.id)!;
  assert.equal(saved.videoJobId, video.videoJobId);
  assert.deepEqual([saved.sourceInFrame, saved.sourceOutFrame, saved.timelineInFrame], [6, 24, target.timelineInFrame + 6]);
  assert.equal(analyzeVideoCalls, callsBeforeEdit);
}
localScenesOnly = false;
analysisFailures.add('v1');
db.prepare(`UPDATE final_edit_asset_analysis SET analyzerVersion='stale' WHERE videoJobId='v1'`).run();
const previewsBeforeDegradedPrepare = warmedPreviewPaths.length;
const degradedJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
const degradedGroup = workspace.load(degradedJob.groupId);
assert.equal(degradedJob.status, 'succeeded', '素材分析失败仍应保留可修复的 partial 草稿');
assert.equal(degradedGroup.status, 'partial');
assert.ok(degradedGroup.variants[0].issues.some((issue) => issue.code === 'asset_analysis_failed'));
assert.ok(degradedGroup.variants[0].issues.some((issue) => issue.code === 'material_gap' && issue.severity === 'blocking'));
assert.equal(warmedPreviewPaths.length, previewsBeforeDegradedPrepare, '零 clip 的 partial 草稿不得调用预览渲染器');
assert.equal(degradedGroup.variants[0].previewUrl, null);
analysisFailures.clear();
db.prepare(`UPDATE final_edit_asset_analysis SET analyzerVersion='stale' WHERE videoJobId='v1'`).run();
degradeAlignment = true;
const alignmentDegradedJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
const alignmentDegradedGroup = workspace.load(alignmentDegradedJob.groupId);
assert.ok(alignmentDegradedGroup.variants[0].issues.some((issue) => issue.code === 'alignment_degraded' && issue.severity === 'warning'));
assert.ok(alignmentDegradedGroup.subtitleCues.every((cue) => cue.timingSource === 'proportional'));
degradeAlignment = false;
db.prepare(`UPDATE final_edit_asset_analysis SET generatedJson='{}', status='succeeded', analyzerVersion='2' WHERE videoJobId='v1'`).run();
const analyzeCallsBeforeCorruptCache = analyzeVideoCalls;
await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(analyzeVideoCalls, analyzeCallsBeforeCorruptCache + 1, '损坏的视频分析缓存必须重新分析，不能作为成功结果继续');
failPreview = true;
const previewFailedJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
const previewFailedGroup = workspace.load(previewFailedJob.groupId);
assert.equal(previewFailedJob.status, 'succeeded', '预览失败必须保留已经生成的时间线');
assert.ok(previewFailedGroup.variants[0].timeline.clips.length > 0);
assert.equal(previewFailedGroup.variants[0].previewUrl, null);
assert.ok(previewFailedGroup.variants[0].issues.some((issue) => issue.code === 'preview_failed'));
failPreview = false;
failSemanticScore = true;
const fallbackCallsBefore = semanticScoreCalls;
const fallbackInput = {
  projectId: 'p1', scriptDraftId: 'script-1', editedNarrationText: '缓存失败第一句。\n缓存失败第二句。', count: 1 as const, outputPreset: '3x4' as const,
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
};
const semanticFallbackJob = await workspace.start(fallbackInput);
assert.ok(workspace.load(semanticFallbackJob.groupId).variants[0].issues.some((issue) => issue.code === 'semantic_fallback'));
assert.ok(semanticLogs.some((entry) => entry.level === 'error' && entry.message.includes('关键词匹配')), '语义降级必须写入可定位的错误日志');
await workspace.start(fallbackInput);
assert.equal(semanticScoreCalls, fallbackCallsBefore + 2, 'fallback 矩阵不得写入缓存，相同输入必须重试 LLM 而不是永久绑定降级结果');
failSemanticScore = false;
await workspace.start(fallbackInput);
assert.equal(semanticScoreCalls, fallbackCallsBefore + 3, 'LLM 恢复后必须重新评分并写入缓存（自愈）');
await workspace.start(fallbackInput);
assert.equal(semanticScoreCalls, fallbackCallsBefore + 3, '自愈后的成功矩阵必须命中缓存，零 LLM 调用');

const durationGateScript = {
  version: 3,
  title: '真实时长闸门',
  coverTitleParts: { primary: '真实时长', secondary: '闸门测试', source: 'system_split' },
  targetDurationSec: 15,
  shotSetId: 'set-a',
  fullScript: '第一段真实口播。第二段真实口播。',
  segments: [
    { id: 'duration-seg-1', narration: '第一段真实口播。', subtitle: '不采信模型字幕', sellingPointRefs: ['舒适'], visualIntent: '沙发全景', visualKeywords: ['沙发'] },
    { id: 'duration-seg-2', narration: '第二段真实口播。', subtitle: '仍不采信模型字幕', sellingPointRefs: ['面料'], visualIntent: '面料细节', visualKeywords: ['面料'] },
  ],
};
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson) VALUES ('script-duration-v3', 'p1', 'fake', 'fake', '{}', ?)`).run(JSON.stringify(durationGateScript));
const durationStartInput = {
  projectId: 'p1', scriptDraftId: 'script-duration-v3', count: 1 as const, outputPreset: '3x4' as const,
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
};

synthesizedDurationUs = 14_566_667;
const withinToleranceJob = await workspace.start(durationStartInput);
assert.equal(withinToleranceJob.status, 'succeeded', '15.4 秒总时长应落在 15 秒目标的容差内');
assert.equal(workspace.load(withinToleranceJob.groupId).durationGate?.status, 'within_tolerance');

synthesizedDurationUs = 15_366_667;
const slightlyLongJob = await workspace.start(durationStartInput);
assert.equal(slightlyLongJob.status, 'succeeded', '16.2 秒总时长只能记录提醒，不得暂停任务');
const slightlyLongGroup = workspace.load(slightlyLongJob.groupId);
assert.notEqual(slightlyLongGroup.status, 'needs_input');
assert.equal(slightlyLongGroup.phase, 'ready');
assert.equal(slightlyLongGroup.durationGate?.status, 'accepted_actual');
assert.equal(slightlyLongGroup.durationGate?.reason, 'too_long');
assert.equal(slightlyLongGroup.variants.length, 1, '真实时长超出建议后仍必须继续生成 variant');
assert.ok(slightlyLongGroup.subtitleCues.length > 0, '真实 TTS 字幕必须正常持久化');
assert.ok(slightlyLongGroup.variants[0].issues.some((issue) => issue.code === 'duration_target_overridden' && issue.severity === 'warning'));
await workspace.resumePrepareJob(slightlyLongJob.id);
assert.equal((db.prepare(`SELECT status FROM final_edit_jobs WHERE id=?`).get(slightlyLongJob.id) as { status: string }).status, 'succeeded', '已完成任务不得被恢复逻辑重新排队');

abortNextPrepare = true;
const shutdownPrepareJob = await workspace.start(durationStartInput);
assert.equal(shutdownPrepareJob.status, 'queued', '停机中止 prepare 不得谎报 succeeded');
assert.deepEqual(
  db.prepare(`SELECT status, phase, errorCode FROM final_edit_jobs WHERE id=?`).get(shutdownPrepareJob.id),
  { status: 'queued', phase: 'recovered_after_shutdown', errorCode: null },
  '停机中止 prepare 必须落为可恢复 queued，而非 failed',
);
assert.equal(workspace.load(shutdownPrepareJob.groupId).status, 'queued', '停机中止 prepare 的成片组也必须可恢复');
const reopenGroups = workspace.listGroups('p1', { shotSetId: 'set-a' });
assert.equal(reopenGroups.groups.length, 2, '重进只完整读取一个准备组和一个可预览组');
assert.equal(reopenGroups.groups.find((group) => group.id === shutdownPrepareJob.groupId)
  ?.jobs.find((job) => job.id === shutdownPrepareJob.id)?.status, 'queued');
assert.ok(reopenGroups.groups.some((group) => group.id === slightlyLongGroup.id), '准备中仍可访问上次预览');
assert.deepEqual(workspace.listGroups('p1', { shotSetId: 'set-a', summaryOnly: true }).groups, []);
await workspace.resumePrepareJob(shutdownPrepareJob.id);
assert.equal((db.prepare(`SELECT status FROM final_edit_jobs WHERE id=?`).get(shutdownPrepareJob.id) as { status: string }).status, 'succeeded');

synthesizedDurationUs = 24_766_667;
const synthesizedCountBeforeLongRun = synthesizedNarrations.length;
const farTooLongJob = await workspace.start(durationStartInput);
assert.equal(farTooLongJob.status, 'succeeded', '即使实际总时长达到 25.6 秒也必须直接继续');
const farTooLongGroup = workspace.load(farTooLongJob.groupId);
assert.equal(synthesizedNarrations.length, synthesizedCountBeforeLongRun + 1, '超时后不得为了确认流程重复合成 TTS');
assert.equal(farTooLongGroup.durationGate?.status, 'accepted_actual');
assert.equal(farTooLongGroup.durationGate?.reason, 'too_long');
assert.ok(farTooLongGroup.variants[0].issues.some((issue) => issue.code === 'duration_target_overridden' && issue.message.includes('自动按实际时长继续')));
synthesizedDurationUs = 18_500_000;

assert.deepEqual(MIXCUT_PREPARE_PHASE_RANGES, {
  analyzing: [0, 0.3], synthesizing: [0.3, 0.55], duration_check: [0.55, 0.6], matching: [0.6, 0.82], previewing: [0.82, 1],
});
const schemaColumns = new Set((db.prepare(`PRAGMA table_info(final_edit_groups)`).all() as Array<{ name: string }>).map((column) => column.name));
for (const name of ['editedNarrationText', 'scriptSyncState', 'sourceScriptUpdatedAt', 'selectedMaterialKeysJson']) assert.ok(schemaColumns.has(name), `missing migration column ${name}`);
const editingDraft = workspace.ensureMixcutDraft({
  projectId: 'p1', shotSetId: 'set-a', scriptDraftId: '', editedNarrationText: '', selectedMaterialKeys: [],
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 0.5, analysisProviderId: 'vision',
});
assert.equal(editingDraft.status, 'editing');
assert.equal(editingDraft.packaging.enabled, true, '新建混剪默认开启视频包装');
assert.equal(editingDraft.script.editedNarrationText, '');
assert.deepEqual(editingDraft.script.selectedMaterialKeys, []);
assert.equal(workspace.load(editingDraft.id).id, editingDraft.id, '首次保存后刷新必须能 load 同一草稿');
const editingWithScript = workspace.apply({
  scope: 'group', groupId: editingDraft.id, expectedRevision: editingDraft.revision, type: 'set_mixcut_script_state',
  scriptDraftId: 'script-1', editedNarrationText: '草稿改写文案。', selectedMaterialKeys: ['module4:v1'],
  providerId: 'vapi-qwen3-tts', analysisProviderId: 'vision', voice: 'Cherry', speed: 2,
}).view as typeof editingDraft;
assert.equal(editingWithScript.script.sourceDraftId, 'script-1');
assert.equal(editingWithScript.coverTitle.primary.text, '温柔包裹', '选择脚本后封面标题自动联动');
const foreignScript = { ...script, shotSetId: 'set-b', segments: [{ ...script.segments[0], shotId: 's3' }] };
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson) VALUES ('script-b', 'p1', 'fake', 'fake', '{}', ?)`).run(JSON.stringify(foreignScript));
assert.throws(
  () => workspace.apply({ scope: 'group', groupId: editingDraft.id, expectedRevision: editingWithScript.revision, type: 'set_mixcut_script_state', scriptDraftId: 'script-b', editedNarrationText: '跨组', selectedMaterialKeys: [], voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'script_shot_set_mismatch',
);
assert.throws(
  () => workspace.apply({ scope: 'group', groupId: editingDraft.id, expectedRevision: editingDraft.revision, type: 'set_mixcut_script_state', editedNarrationText: '旧版本覆盖', selectedMaterialKeys: [], voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict',
);
const draftJob = await workspace.start({ projectId: 'p1', draftGroupId: editingDraft.id, count: 1, outputPreset: '3x4', providerId: '', voice: '', speed: 1 });
const draftJobSnapshot = JSON.parse((db.prepare(`SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?`).get(draftJob.id) as { inputSnapshotJson: string }).inputSnapshotJson) as { scriptSnapshot: { editedNarrationText: string } };
assert.equal(draftJobSnapshot.scriptSnapshot.editedNarrationText, '草稿改写文案。', '从草稿生成必须固化当前快照');
const groupsBeforeInvalidProvider = Number((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_groups`).get() as { count: number }).count);
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4', providerId: 'missing-provider', voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'tts_provider_unavailable',
);
assert.equal(Number((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_groups`).get() as { count: number }).count), groupsBeforeInvalidProvider, '输入/供应商校验失败不得留下孤儿 group');
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-b', editedNarrationText: '错误跨组', selectedMaterialKeys: ['module4:foreign'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'script_shot_set_mismatch',
);
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['module4:foreign'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'material_not_ready',
);
for (const [id, shotSetId] of [['external-a', 'set-a'], ['external-b', 'set-b']] as const) {
  const relativePath = path.join('final-edits', 'projects', 'p1', 'groups', shotSetId, 'materials', `${id}.mp4`);
  fs.mkdirSync(path.dirname(path.join(storageRoot, relativePath)), { recursive: true });
  fs.writeFileSync(path.join(storageRoot, relativePath), `video-${id}`);
  db.prepare(`INSERT INTO final_edit_external_assets (id, projectId, shotSetId, originalFilename, relativePath, mimeType, mediaKind, durationUs, width, height, fileFingerprint, status, createdAt) VALUES (?, 'p1', ?, ?, ?, 'video/mp4', 'video', 12000000, 720, 960, ?, 'ready', datetime('now'))`).run(id, shotSetId, `${id}.mp4`, relativePath, createHash('sha256').update(`video-${id}`).digest('hex'));
}
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['external:external-b'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'material_not_ready',
);
const externalJob = await workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['external:external-a'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision' });
const externalGroup = workspace.load(externalJob.groupId);
assert.equal(externalGroup.assets[0].videoJobId, 'external-asset-external-a');
assert.equal(externalGroup.assets[0].source, 'external');
assert.match(externalGroup.assets[0].previewUrl, /external-assets\/external-a\/media\?preview=1$/);
assert.ok(externalGroup.variants[0].timeline.clips.every((clip) => clip.videoJobId === 'external-asset-external-a'), '外部素材 timeline 必须能由 group assets read model 解析');

const externalARow = db.prepare(`SELECT relativePath FROM final_edit_external_assets WHERE id='external-a'`).get() as { relativePath: string };
const externalAPath = path.join(storageRoot, externalARow.relativePath);
const outsideVideoPath = path.join(root, 'outside-replacement.mp4');
fs.writeFileSync(outsideVideoPath, 'outside-owner-directory');
fs.unlinkSync(externalAPath);
// Windows 未开启开发者模式时无法创建符号链接（EPERM），此时跳过 symlink 越界安全子测试
// （仅当前平台不覆盖该场景，macOS/开启开发者模式的 Windows 行为不变），并保持文件内容一致。
let symlinkCreated = false;
try {
  fs.symlinkSync(outsideVideoPath, externalAPath);
  symlinkCreated = true;
} catch {
  console.warn('跳过 symlink 越界安全子测试：当前环境无符号链接权限');
  fs.writeFileSync(externalAPath, 'video-external-a');
}
if (symlinkCreated) {
  await assert.rejects(
    workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['external:external-a'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
    (error: unknown) => error instanceof FinalEditError && error.code === 'material_not_ready',
    '导入后替换成 symlink 的外部素材不得再被 prepare 读取',
  );
  // 素材库会列出同分镜组的全部普通视频（327f531 起），这里只断言越界的外部素材不出现。
  assert.ok(
    workspace.load(externalJob.groupId).assets.every((asset) => asset.videoJobId !== 'external-asset-external-a'),
    'load 不得暴露已经 symlink 越界的外部素材',
  );
  db.prepare(`UPDATE final_edit_variants SET issuesJson='[]' WHERE id=?`).run(externalGroup.variants[0].id);
  db.prepare(`INSERT INTO final_edit_overlay_bundles (id, groupId, outputPreset, groupRevision, specHash, manifestJson, relativeDir, status, createdAt) VALUES ('external-symlink-bundle', ?, '3x4', ?, 'external-symlink', '{}', 'final-edits/test/overlays', 'ready', datetime('now'))`).run(externalGroup.id, externalGroup.revision);
  await assert.rejects(
    workspace.enqueueRender({ groupId: externalGroup.id, variantId: externalGroup.variants[0].id, expectedGroupRevision: externalGroup.revision, expectedVariantRevision: externalGroup.variants[0].revision, overlayBundleId: 'external-symlink-bundle' }),
    (error: unknown) => error instanceof FinalEditError && error.code === 'unsafe_path',
    'render 快照不得读取已经 symlink 越界的外部素材',
  );
  fs.unlinkSync(externalAPath);
  fs.writeFileSync(externalAPath, 'video-external-a');
}
const editableExternal = workspace.load(externalGroup.id);
const externalVariant = editableExternal.variants[0];
const externalClip = [...externalVariant.timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame)[0];
{
  const originalGroup = workspace.load(group.id);
  const variant = originalGroup.variants[0];
  const replace = (groupVariant: FinalEditVariantView, fingerprint: string, videoJobId = 'external-asset-external-a') => workspace.apply({
    scope: 'variant', variantId: groupVariant.id, expectedRevision: groupVariant.revision,
    type: 'replace_clip', clipId: groupVariant.timeline.clips[0].id, videoJobId,
    sourceFingerprint: fingerprint, sourceInFrame: 0, sourceOutFrame: 24,
  });
  const fingerprint = editableExternal.assets[0].fingerprint;
  assert.throws(() => replace(externalVariant, JSON.parse('null')), (e: unknown) => e instanceof FinalEditError && e.code === 'shot_set_mismatch',
    'a JSON null cannot stand in for the selected file fingerprint');
  assert.ok(originalGroup.assets.some(asset => asset.videoJobId === 'external-asset-external-a'));
  assert.ok(!originalGroup.script.selectedMaterialKeys.includes('external:external-a'));
  assert.ok(!originalGroup.assets.some(asset => asset.videoJobId === 'external-asset-external-b'));
  assert.throws(() => replace(variant, createHash('sha256').update('video-external-b').digest('hex'), 'external-asset-external-b'),
    (e: unknown) => e instanceof FinalEditError && e.code === 'shot_set_mismatch');
  await assert.rejects(workspace.reanalyzeAsset(group.id, 'external-asset-external-b'), /不属于当前成片/);

  db.exec('SAVEPOINT edit_later_import');
  try {
    db.prepare("DELETE FROM final_edit_asset_analysis WHERE videoJobId='external-asset-external-a'").run();
    assert.equal(workspace.load(group.id).assets.find(asset => asset.videoJobId === 'external-asset-external-a')?.analysisStatus, 'pending');
    const updated = replace(variant, fingerprint).view as FinalEditVariantView;
    assert.equal(updated.timeline.clips[0].videoJobId, 'external-asset-external-a',
      'an import made after group creation can be selected in the same project and shot set');
    const removed = workspace.apply({ scope: 'variant', variantId: variant.id, expectedRevision: updated.revision,
      type: 'delete_clip', clipId: updated.timeline.clips[0].id }).view as FinalEditVariantView;
    const slot = updated.timeline.clips[0];
    const inserted = workspace.apply({ scope: 'variant', variantId: variant.id, expectedRevision: removed.revision,
      type: 'insert_clip', videoJobId: 'external-asset-external-a', sourceFingerprint: fingerprint,
      sourceInFrame: 0, sourceOutFrame: 24, timelineInFrame: slot.timelineInFrame, timelineOutFrame: slot.timelineOutFrame,
    }).view as FinalEditVariantView;
    assert.ok(inserted.timeline.clips.some(clip => clip.videoJobId === 'external-asset-external-a'));
    const covered = workspace.apply({
      scope: 'group', groupId: group.id, expectedRevision: originalGroup.revision, type: 'apply_cover_editor',
      variantId: variant.id, expectedVariantRevision: inserted.revision,
      draft: {
        sourceKey: 'external:external-a', frameTimeUs: 0, framing: { scale: 1, offsetX: 0, offsetY: 0 }, coverTitleEnabled: true,
        primary: { text: '外部封面', style: originalGroup.textStyles['3x4'].coverPrimary },
        secondary: { text: '', style: originalGroup.textStyles['3x4'].coverSecondary },
      },
    }).view as typeof originalGroup;
    assert.equal(covered.variants.find(item => item.id === variant.id)?.cover.sourceFingerprint, fingerprint);
    assert.deepEqual(covered.script.selectedMaterialKeys, originalGroup.script.selectedMaterialKeys);
  } finally { db.exec('ROLLBACK TO edit_later_import; RELEASE edit_later_import'); }
  const denied = new Error('fixture denied file read');
  const opens = mock.method(fs, 'openSync', fs.openSync);
  try {
    assert.throws(() => runWithAccessContext({
      ...createLocalAccessContext(), kind: 'team', authorizeFileRead: () => { throw denied; },
    }, () => replace(externalVariant, fingerprint)), error => error === denied);
    assert.ok(opens.mock.calls.every(call => call.arguments[0] !== externalAPath), 'deny before any source content read');
  } finally { opens.mock.restore(); }
  const aborted = AbortSignal.abort();
  const calls = analyzeVideoCalls;
  await assert.rejects(workspace.reanalyzeAsset(externalGroup.id, 'external-asset-external-a', { signal: aborted }),
    (error: unknown) => error === aborted.reason);
  assert.equal(analyzeVideoCalls, calls);
  db.prepare("UPDATE final_edit_external_assets SET fileFingerprint=? WHERE id='external-a'").run('0'.repeat(64));
  assert.throws(() => replace(externalVariant, fingerprint), (e: unknown) => e instanceof FinalEditError && e.code === 'shot_set_mismatch');
  db.prepare("UPDATE final_edit_external_assets SET fileFingerprint=? WHERE id='external-a'").run(fingerprint);
  fs.writeFileSync(externalAPath, 'video-external-z');
  assert.throws(() => replace(externalVariant, fingerprint), (e: unknown) => e instanceof FinalEditError && e.code === 'shot_set_mismatch',
    'matching import, analysis and client hashes still require verification of current file bytes');
  fs.writeFileSync(externalAPath, 'video-external-a');
}
const externalAfterDelete = workspace.apply({
  scope: 'variant', variantId: externalVariant.id, expectedRevision: externalVariant.revision,
  type: 'delete_clip', clipId: externalClip.id,
}).view as FinalEditVariantView;
const externalAfterInsert = workspace.apply({
  scope: 'variant', variantId: externalAfterDelete.id, expectedRevision: externalAfterDelete.revision,
  type: 'insert_clip', videoJobId: 'external-asset-external-a', sourceFingerprint: editableExternal.assets[0].fingerprint,
  sourceInFrame: externalClip.sourceInFrame, sourceOutFrame: externalClip.sourceOutFrame,
  timelineInFrame: externalClip.timelineInFrame, timelineOutFrame: externalClip.timelineOutFrame,
}).view as FinalEditVariantView;
assert.ok(externalAfterInsert.timeline.clips.some((clip) => clip.videoJobId === 'external-asset-external-a'), '正式时间轴必须允许重新插入当前组外部素材');
assert.equal(
  workspace.load(externalGroup.id).variants[0].timeline.clips.filter((clip) => clip.videoJobId === 'external-asset-external-a').length,
  externalAfterInsert.timeline.clips.filter((clip) => clip.videoJobId === 'external-asset-external-a').length,
  '刷新后必须保留人工插入的外部素材',
);

const editedJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', editedNarrationText: '改写第一句。\n改写第二句！',
  selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1,
});
assert.deepEqual(synthesizedNarrations.at(-1), ['改写第一句。', '改写第二句！'], 'TTS 必须使用用户编辑后的任务脚本');
const editedGroup = workspace.load(editedJob.groupId);
assert.equal(editedGroup.script.syncState, 'modified');
assert.deepEqual(editedGroup.script.selectedMaterialKeys, ['module4:v1']);
assert.equal(editedGroup.script.narrationConfig.voice, 'Cherry');
db.prepare(`UPDATE final_edit_tts_providers SET apiKey='must-not-leak' WHERE id='vapi-qwen3-tts'`).run();
assert.doesNotMatch(JSON.stringify(workspace.load(editedJob.groupId)), /must-not-leak/, 'group read model 不得泄漏供应商密钥');

const storedJobSnapshot = JSON.parse((db.prepare(`SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?`).get(editedJob.id) as { inputSnapshotJson: string }).inputSnapshotJson) as { scriptSnapshot?: { editedNarrationText?: string } };
assert.equal(storedJobSnapshot.scriptSnapshot?.editedNarrationText, '改写第一句。\n改写第二句！', 'prepare job 必须保存完整不可变脚本快照');
db.prepare(`UPDATE script_drafts SET outputJson=? WHERE id='script-1'`).run(JSON.stringify({ ...script, fullScript: '上游漂移', segments: [{ ...script.segments[0], narration: '上游漂移', subtitle: '上游漂移' }] }));
db.prepare(`UPDATE final_edit_groups SET narrationAudioPath=NULL, narrationDurationUs=0, wordTimingsJson='[]', subtitleStateJson='[]' WHERE id=?`).run(editedJob.groupId);
db.prepare(`UPDATE final_edit_jobs SET status='queued', phase='analyzing', progress=0 WHERE id=?`).run(editedJob.id);
const synthCountBeforeRecovery = synthesizedNarrations.length;
await Promise.all([workspace.resumePrepareJob(editedJob.id), workspace.resumePrepareJob(editedJob.id)]);
assert.equal(synthesizedNarrations.length, synthCountBeforeRecovery + 1, '并发恢复只能原子 claim 一次');
assert.deepEqual(synthesizedNarrations.at(-1), ['改写第一句。', '改写第二句！'], '恢复任务不得重读已漂移的 script_drafts');
assert.equal((db.prepare(`SELECT attempt FROM final_edit_jobs WHERE id=?`).get(editedJob.id) as { attempt: number }).attempt, 2);
db.prepare(`UPDATE script_drafts SET outputJson=? WHERE id='script-1'`).run(JSON.stringify(script));

db.exec(`
  CREATE TEMP TRIGGER fail_prepare_success_before_commit
  BEFORE UPDATE OF status ON final_edit_jobs
  WHEN NEW.kind='prepare' AND NEW.status='succeeded'
  BEGIN
    SELECT RAISE(ABORT, 'simulated crash before prepare commit');
  END;
`);
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
  /simulated crash before prepare commit/,
);
const interruptedPrepare = db.prepare(`SELECT id, groupId, phase, progress FROM final_edit_jobs WHERE kind='prepare' AND status='failed' ORDER BY rowid DESC LIMIT 1`).get() as { id: string; groupId: string; phase: string; progress: number };
assert.equal(interruptedPrepare.phase, 'previewing', '失败状态必须保留最后一个活动阶段');
assert.ok(interruptedPrepare.progress >= 0.8);
assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_variants WHERE groupId=?`).get(interruptedPrepare.groupId) as { count: number }).count, 0, '成功状态未提交时 variants 也必须回滚');
assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_usage WHERE groupId=?`).get(interruptedPrepare.groupId) as { count: number }).count, 0, '成功状态未提交时 usage 也必须回滚');
db.exec(`DROP TRIGGER fail_prepare_success_before_commit`);
db.prepare(`UPDATE final_edit_jobs SET status='queued', errorCode=NULL, errorMessage=NULL, finishedAt=NULL WHERE id=?`).run(interruptedPrepare.id);
const previewsBeforeRecovery = warmedPreviewPaths.length;
const failedPreviewPath = warmedPreviewPaths.at(-1);
await workspace.resumePrepareJob(interruptedPrepare.id);
const recoveredPrepare = db.prepare(`SELECT status, phase, progress FROM final_edit_jobs WHERE id=?`).get(interruptedPrepare.id) as { status: string; phase: string; progress: number };
assert.deepEqual(recoveredPrepare, { status: 'succeeded', phase: 'succeeded', progress: 1 });
assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_variants WHERE groupId=?`).get(interruptedPrepare.groupId) as { count: number }).count, 1, '故障窗口恢复后只能产生一份 variant');
assert.equal(warmedPreviewPaths.length, previewsBeforeRecovery + 1, '恢复会复用同一预览缓存路径');
assert.equal(warmedPreviewPaths.at(-1), failedPreviewPath, '故障恢复必须命中同一个确定性预览路径');

db.exec(`
  CREATE TEMP TRIGGER fail_changed_source_prepare_success
  BEFORE UPDATE OF status ON final_edit_jobs
  WHEN NEW.kind='prepare' AND NEW.status='succeeded'
  BEGIN
    SELECT RAISE(ABORT, 'simulated crash before changed-source commit');
  END;
`);
await assert.rejects(
  workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', shotSetId: 'set-a', selectedMaterialKeys: ['module4:v1'], count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 }),
  /simulated crash before changed-source commit/,
);
const changedSourcePrepare = db.prepare(`SELECT id FROM final_edit_jobs WHERE kind='prepare' AND status='failed' ORDER BY rowid DESC LIMIT 1`).get() as { id: string };
const stalePreviewPath = warmedPreviewPaths.at(-1);
const v1Path = path.join(storageRoot, 'videos', 'v1.mp4');
const originalV1Bytes = fs.readFileSync(v1Path);
const originalV1Fingerprint = (db.prepare(`SELECT fileFingerprint FROM final_edit_asset_analysis WHERE videoJobId='v1'`).get() as { fileFingerprint: string }).fileFingerprint;
fs.writeFileSync(v1Path, 'video-v1-replaced-after-preview');
db.exec(`DROP TRIGGER fail_changed_source_prepare_success`);
db.prepare(`UPDATE final_edit_jobs SET status='queued', errorCode=NULL, errorMessage=NULL, finishedAt=NULL WHERE id=?`).run(changedSourcePrepare.id);
await workspace.resumePrepareJob(changedSourcePrepare.id);
assert.notEqual(warmedPreviewPaths.at(-1), stalePreviewPath, '源素材 fingerprint 改变后恢复不得复用旧预览缓存');
fs.writeFileSync(v1Path, originalV1Bytes);
db.prepare(`UPDATE final_edit_asset_analysis SET fileFingerprint=? WHERE videoJobId='v1'`).run(originalV1Fingerprint);

const manualJob = await workspace.start({
  projectId: 'p1', scriptDraftId: '', shotSetId: 'set-a', editedNarrationText: '手工文案。', selectedMaterialKeys: ['module4:v1'],
  count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1,
});
assert.equal(workspace.load(manualJob.groupId).script.sourceDraftId, null, '手工文案不得伪造 script_drafts 行');
const readyManualGroup = workspace.load(manualJob.groupId);
assert.throws(
  () => workspace.apply({ scope: 'group', groupId: manualJob.groupId, expectedRevision: readyManualGroup.revision, type: 'set_mixcut_script_state', editedNarrationText: '不得改写已生成组', selectedMaterialKeys: [], voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'draft_not_editable' && error.status === 409,
  '已有音频/字幕/variant 的非 editing group 不得再改脚本状态',
);
const playbackAdjustedGroup = workspace.apply({
  scope: 'group', groupId: readyManualGroup.id, expectedRevision: readyManualGroup.revision,
  type: 'set_narration_playback_rate', playbackRate: 1.3,
}).view as typeof readyManualGroup;
assert.equal(playbackAdjustedGroup.id, readyManualGroup.id, '直接调速必须更新当前成片组，不能创建新版本');
assert.equal(playbackAdjustedGroup.script.narrationConfig.speed, 1, '生成阶段的 TTS 语速必须保持不变');
assert.equal(playbackAdjustedGroup.script.narrationConfig.playbackRate, 1.3, '当前音轨播放倍速必须持久化');
assert.ok(Math.abs(playbackAdjustedGroup.totalDurationUs - (833_333 + readyManualGroup.narrationDurationUs / 1.3)) < 1, '当前成片预计时长必须随音轨播放倍速直接变化');
assert.equal(playbackAdjustedGroup.variants.length, readyManualGroup.variants.length, '直接调速不得新增或删除成片草稿');

const narrationGainAdjustedGroup = workspace.apply({
  scope: 'group', groupId: readyManualGroup.id, expectedRevision: playbackAdjustedGroup.revision,
  type: 'set_narration_gain', gainDb: -100,
}).view as typeof readyManualGroup;
assert.equal(narrationGainAdjustedGroup.script.narrationConfig.gainDb, -40, '口播音量必须限制在 -40dB～10dB 并持久化');
assert.equal(narrationGainAdjustedGroup.script.narrationConfig.playbackRate, 1.3, '调整口播音量不得丢失已有倍速');
const upperBoundNarrationGainGroup = workspace.apply({
  scope: 'group', groupId: readyManualGroup.id, expectedRevision: narrationGainAdjustedGroup.revision,
  type: 'set_narration_gain', gainDb: 100,
}).view as typeof readyManualGroup;
assert.equal(upperBoundNarrationGainGroup.script.narrationConfig.gainDb, 10, '口播音量上限必须限制为 10dB');
const restoredNarrationGainGroup = workspace.apply({
  scope: 'group', groupId: readyManualGroup.id, expectedRevision: upperBoundNarrationGainGroup.revision,
  type: 'set_narration_gain', gainDb: 0,
}).view as typeof readyManualGroup;
assert.equal(restoredNarrationGainGroup.script.narrationConfig.gainDb, 0, '恢复默认口播音量必须为 0dB');

assert.throws(
  () => workspace.apply({ scope: 'group', groupId: readyManualGroup.id, expectedRevision: restoredNarrationGainGroup.revision, type: 'set_narration_playback_rate', playbackRate: 2.1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'invalid_narration_playback_rate',
  '音轨播放倍速仍必须限制在 0.5x～2.0x',
);

// Rejection is an enumeration-only policy: an already-used source may disappear
// from the fresh asset pool, but it must remain editable and cover-addressable
// in the persisted timeline.
db.prepare(`UPDATE video_jobs SET rejectedAt='2026-08-30 13:00:00', rejectReason='画面重复' WHERE id='v1'`).run();
const rejectedManualGroup = workspace.load(readyManualGroup.id);
assert.ok(rejectedManualGroup.variants[0].timeline.clips.some((clip) => clip.videoJobId === 'v1'), '已用素材被剔除后，历史时间轴仍必须保留片段');
assert.ok(!rejectedManualGroup.assets.some((asset) => asset.videoJobId === 'v1'), '被剔除素材不得重新出现在新素材池');
const rejectedManualVariant = rejectedManualGroup.variants[0];
const rejectedCoverResult = workspace.apply({
  scope: 'variant', variantId: rejectedManualVariant.id, expectedRevision: rejectedManualVariant.revision,
  type: 'set_cover', coverKey: 'video:v1:1000000',
}).view as FinalEditVariantView;
assert.equal(rejectedCoverResult.cover.coverKey, 'video:v1:1000000', '已用且被剔除的视频仍必须可以作为已有成片的封面来源');
db.prepare(`UPDATE video_jobs SET rejectedAt=NULL, rejectReason=NULL WHERE id='v1'`).run();

const beforeScriptCommand = workspace.load(editingDraft.id);
const scriptCommandResult = workspace.apply({ scope: 'group', groupId: editingDraft.id, expectedRevision: beforeScriptCommand.revision, type: 'set_mixcut_script_state', editedNarrationText: '手工文案已修改。', selectedMaterialKeys: ['module4:v1'], voice: 'Cherry', speed: 1.1 }).view as typeof beforeScriptCommand;
assert.equal(scriptCommandResult.script.editedNarrationText, '手工文案已修改。');
assert.throws(
  () => workspace.apply({ scope: 'group', groupId: editingDraft.id, expectedRevision: beforeScriptCommand.revision, type: 'set_mixcut_script_state', editedNarrationText: '冲突覆盖', selectedMaterialKeys: ['module4:v1'], voice: 'Cherry', speed: 1 }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict' && error.status === 409,
);

const first = group.variants[0];
const deleteResult = workspace.apply({
  scope: 'variant', variantId: first.id, expectedRevision: first.revision,
  type: 'delete_clip', clipId: first.timeline.clips[0].id,
});
assert.ok((deleteResult.view as FinalEditVariantView).issues.some((issue) => issue.code === 'timeline_gap' && issue.severity === 'warning'));

assert.throws(() => workspace.apply({
  scope: 'variant', variantId: first.id, expectedRevision: first.revision,
  type: 'set_bgm_gain', gainDb: -18,
}), (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict');

await assert.rejects(
  workspace.enqueueRender({ groupId: group.id, variantId: first.id, expectedGroupRevision: group.revision, expectedVariantRevision: deleteResult.view.revision, overlayBundleId: 'missing' }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'overlay_bundle_stale',
);

const restored = workspace.apply({ scope: 'variant', variantId: first.id, expectedRevision: deleteResult.view.revision, type: 'restore_revision', revision: 0 });
assert.equal((restored.view as FinalEditVariantView).issues.some((issue) => issue.code === 'timeline_gap'), false);

const restoredVariant = restored.view as FinalEditVariantView;
db.prepare(`UPDATE final_edit_variants SET coverJson=? WHERE id=?`).run(JSON.stringify({ ...restoredVariant.cover, coverKey: 'image:img-s1', kind: 'storyboard_image', sourceKey: undefined, sourceUrl: '/api/final-edit-groups/test/cover-candidates/image%3Aimg-s1' }), restoredVariant.id);
db.prepare(`INSERT INTO final_edit_overlay_bundles (id, groupId, outputPreset, groupRevision, specHash, manifestJson, relativeDir, status, createdAt) VALUES ('export-identity-bundle', ?, '3x4', ?, 'export-identity', '{}', 'final-edits/test/export-overlays', 'ready', datetime('now'))`).run(group.id, group.revision);
const exportReady = workspace.load(group.id);
const exportReadyVariant = exportReady.variants.find((variant) => variant.id === restoredVariant.id)!;
// A rejected placeholder export must not leave a job or consume the next filename.
const originalPackaging = (db.prepare('SELECT packagingJson FROM final_edit_groups WHERE id=?').get(group.id) as { packagingJson: string }).packagingJson;
db.prepare('UPDATE final_edit_groups SET packagingJson=? WHERE id=?').run(JSON.stringify({ enabled: true, template: 'overlay-poster', varsOverrides: { title: '实木餐边柜', subtitle: '' }, pointCues: [], pointCuesEdited: true }), group.id);
const beforePlaceholderJobs = (db.prepare('SELECT COUNT(*) AS n FROM final_edit_jobs').get() as { n: number }).n;
await assert.rejects(workspace.enqueueRender({ groupId: group.id, variantId: exportReadyVariant.id, expectedGroupRevision: exportReady.revision, expectedVariantRevision: exportReadyVariant.revision, overlayBundleId: 'export-identity-bundle' }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'packaging_placeholder' && error.status === 409);
assert.equal((db.prepare('SELECT COUNT(*) AS n FROM final_edit_jobs').get() as { n: number }).n, beforePlaceholderJobs);
db.prepare('UPDATE final_edit_groups SET packagingJson=? WHERE id=?').run(originalPackaging, group.id);
db.prepare(`UPDATE video_jobs SET rejectedAt='2026-08-30 13:05:00', rejectReason='画面重复' WHERE id='v1'`).run();
const renderJob = await workspace.enqueueRender({ groupId: group.id, variantId: exportReadyVariant.id, expectedGroupRevision: exportReady.revision, expectedVariantRevision: exportReadyVariant.revision, overlayBundleId: 'export-identity-bundle' });
assert.equal(renderJob.status, 'queued', '已在时间轴中的素材被剔除后，仍必须允许创建导出任务');
db.prepare(`UPDATE video_jobs SET rejectedAt=NULL, rejectReason=NULL WHERE id='v1'`).run();
assert.equal(renderJob.target.taskName, '沙发任务');
assert.equal(renderJob.target.productCode, 'SF-A1');
assert.equal(renderJob.target.taskDate, '20260724');
assert.equal(renderJob.target.videoFilename, '成片-SF-A1-20260724-j1k2f1.mp4');
assert.equal(renderJob.target.displayDirectory, '工作台/沙发任务/成片/');
const renderSnapshot = JSON.parse((db.prepare(`SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?`).get(renderJob.id) as { inputSnapshotJson: string }).inputSnapshotJson) as {
  exportIdentity: { productCode: string; taskDate: string; productionCodes: { scriptCode: string; openingCode: string; packagingCode: string } };
  exportTarget: ReservedProjectExportTarget;
};
assert.equal(renderSnapshot.exportIdentity.productCode, 'SF-A1', '不可把 projects.model 当作型号写入快照');
assert.equal(renderSnapshot.exportIdentity.taskDate, '20260724');
assert.deepEqual(renderSnapshot.exportIdentity.productionCodes, { scriptCode: 'j1', openingCode: 'k2', packagingCode: 'f1' });
releaseReservedExportTarget(storageRoot, renderSnapshot.exportTarget);
db.prepare(`UPDATE projects SET productCode='' WHERE id='p1'`).run();
await assert.rejects(
  workspace.enqueueRender({ groupId: group.id, variantId: exportReadyVariant.id, expectedGroupRevision: exportReady.revision, expectedVariantRevision: exportReadyVariant.revision, overlayBundleId: 'export-identity-bundle' }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'product_code_required',
  '空型号必须在创建 render job 前阻断',
);
db.prepare(`UPDATE projects SET productCode='SF-A1' WHERE id='p1'`).run();
db.prepare(`UPDATE final_edit_variants SET coverJson=? WHERE id=?`).run(JSON.stringify(restoredVariant.cover), restoredVariant.id);

db.prepare(`INSERT INTO final_edit_bgm_tracks (id, relativePath, fileFingerprint, durationUs, format, status, scannedAt) VALUES ('missing-bgm', 'bgm/missing.mp3', 'missing-bgm-fingerprint', 10000000, 'mp3', 'ready', datetime('now'))`).run();
const withBgm = workspace.apply({ scope: 'variant', variantId: first.id, expectedRevision: restored.view.revision, type: 'set_bgm', trackId: 'missing-bgm' }).view as FinalEditVariantView;
db.prepare(`UPDATE final_edit_bgm_tracks SET status='failed' WHERE id='missing-bgm'`).run();
db.prepare(`INSERT INTO final_edit_overlay_bundles (id, groupId, outputPreset, groupRevision, specHash, manifestJson, relativeDir, status, createdAt) VALUES ('bundle-for-bgm-check', ?, '3x4', ?, 'bgm-check', '{}', 'final-edits/test/overlays', 'ready', datetime('now'))`).run(group.id, group.revision);
await assert.rejects(
  workspace.enqueueRender({ groupId: group.id, variantId: first.id, expectedGroupRevision: group.revision, expectedVariantRevision: withBgm.revision, overlayBundleId: 'bundle-for-bgm-check' }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'bgm_missing',
);

// ---- C2：group view 的 jobs 必须为 render job 投影创建时的双 revision，且只投影
// 两个安全标量（不暴露整个 inputSnapshotJson / 本地路径）。缺 revision 的旧数据、
// 非 render job、解析失败一律 null。 ----
assert.deepEqual(parseRenderRevisionFromSnapshot({ groupRevision: 2, variantRevision: 3 }), { groupRevision: 2, variantRevision: 3 });
assert.equal(parseRenderRevisionFromSnapshot({ groupRevision: 2 }), null, '缺 variantRevision 必须返回 null');
assert.equal(parseRenderRevisionFromSnapshot({ groupRevision: 1.5, variantRevision: 2 }), null, '非整数 revision 必须返回 null');
assert.equal(parseRenderRevisionFromSnapshot({ groupRevision: -1, variantRevision: 0 }), null, '负 revision 必须返回 null');
assert.equal(parseRenderRevisionFromSnapshot('junk'), null);
assert.equal(parseRenderRevisionFromSnapshot(null), null);
const jobsWithRender = workspace.load(group.id).jobs;
const renderJobView = jobsWithRender.find((item) => item.id === renderJob.id);
assert.ok(renderJobView, 'group view 必须包含刚创建的 render job');
assert.deepEqual(
  renderJobView.renderRevision,
  { groupRevision: exportReady.revision, variantRevision: exportReadyVariant.revision },
  'group view 必须投影 render job 创建时的 groupRevision + variantRevision',
);
assert.equal(
  jobsWithRender.find((item) => item.kind === 'prepare')?.renderRevision ?? null,
  null,
  '非 render job 不得携带 renderRevision',
);
db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, createdAt) VALUES ('legacy-render-job', 'p1', ?, ?, 'render', 'succeeded', 'succeeded', 1, 'legacy-render-key', '{}', datetime('now'))`).run(group.id, first.id);
const legacyRenderJobView = workspace.load(group.id).jobs.find((item) => item.id === 'legacy-render-job');
assert.equal(legacyRenderJobView?.renderRevision, null, '缺 revision 的旧 render job 必须按历史产物处理（null）');

// ---- C2：编辑使 revision 变化后允许再次导出；旧 render job 的存在不阻塞新任务，
// 新 job 记录新的双 revision，旧 job 与旧产物原样保留。（上一段已把 missing-bgm
// 置为 failed，这里用 set_bgm null 做一次合法编辑并同时避开失效曲目。） ----
const reexportBase = workspace.load(group.id);
const reexportVariantBefore = reexportBase.variants.find((variant) => variant.id === first.id)!;
const reexportEdit = workspace.apply({
  scope: 'variant', variantId: first.id, expectedRevision: reexportVariantBefore.revision,
  type: 'set_bgm', trackId: null,
}).view as FinalEditVariantView;
db.prepare(`UPDATE final_edit_variants SET coverJson=? WHERE id=?`).run(JSON.stringify({ ...restoredVariant.cover, coverKey: 'image:img-s1', kind: 'storyboard_image', sourceKey: undefined, sourceUrl: '/api/final-edit-groups/test/cover-candidates/image%3Aimg-s1' }), first.id);
const reexportJob = await workspace.enqueueRender({
  groupId: group.id, variantId: first.id,
  expectedGroupRevision: reexportBase.revision,
  expectedVariantRevision: reexportEdit.revision,
  overlayBundleId: 'export-identity-bundle',
});
assert.equal(reexportJob.status, 'queued', '已有旧 render job 时不得阻止当前修订号再次导出');
const reexportJobsView = workspace.load(group.id).jobs;
assert.deepEqual(
  reexportJobsView.find((item) => item.id === reexportJob.id)?.renderRevision,
  { groupRevision: reexportBase.revision, variantRevision: reexportEdit.revision },
  '再次导出的新 job 必须记录新的双 revision',
);
assert.deepEqual(
  reexportJobsView.find((item) => item.id === renderJob.id)?.renderRevision,
  { groupRevision: exportReady.revision, variantRevision: exportReadyVariant.revision },
  '旧 render job 的 revision 身份不得被新任务改写',
);
const reexportSnapshot = JSON.parse((db.prepare(`SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?`).get(reexportJob.id) as { inputSnapshotJson: string }).inputSnapshotJson) as { exportTarget: ReservedProjectExportTarget };
releaseReservedExportTarget(storageRoot, reexportSnapshot.exportTarget);
db.prepare(`UPDATE final_edit_variants SET coverJson=? WHERE id=?`).run(JSON.stringify(restoredVariant.cover), first.id);
db.prepare(`DELETE FROM final_edit_jobs WHERE id='legacy-render-job'`).run();

db.prepare(`INSERT INTO final_edit_bgm_tracks
  (id, relativePath, fileFingerprint, durationUs, format, status, scannedAt)
  VALUES (?, ?, ?, ?, ?, 'ready', ?)`).run(
  'bgm-readable-name',
  'bgm/轻快音乐(1).mp3',
  'fingerprint-readable-name',
  12_500_000,
  'mp3',
  new Date().toISOString(),
);
const groupWithBgm = workspace.load(group.id);
assert.deepEqual(groupWithBgm.bgmTracks, [{
  id: 'bgm-readable-name',
  filename: '轻快音乐(1).mp3',
  relativePath: 'bgm/轻快音乐(1).mp3',
  durationUs: 12_500_000,
  category: '',
}]);

const originalPrimarySize = group.textStyles['3x4'].coverPrimary.fontSizePx;
const styleResult = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: group.revision, type: 'set_text_style', preset: '3x4', target: 'subtitle',
  style: { ...group.textStyles['3x4'].subtitle, fontSizePx: 64 },
});
const styledGroup = styleResult.view as typeof group;
assert.equal(styledGroup.textStyles['3x4'].subtitle.fontSizePx, 64);
assert.equal(styledGroup.textStyles['3x4'].coverPrimary.fontSizePx, originalPrimarySize);

workspace.apply({ scope: 'group', groupId: group.id, expectedRevision: styledGroup.revision, type: 'set_subtitle_cue_text', cueId: styledGroup.subtitleCues[0].id, text: '人工字幕不可覆盖' });
db.prepare(`INSERT INTO final_edit_project_settings (projectId, autoUseLimit, updatedAt) VALUES ('p1', 10, datetime('now')) ON CONFLICT(projectId) DO UPDATE SET autoUseLimit=10`).run();
const regeneratedJob = await workspace.start({ projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4', providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision' });
assert.notEqual(regeneratedJob.groupId, group.id, '每次生成都必须创建独立成片组，不能向旧组继续追加');
assert.equal(workspace.load(regeneratedJob.groupId).variants.length, 1, '生成数量为 1 时，新成片组必须严格只有 1 条');
assert.equal(workspace.load(group.id).variants.length, 2, '再次生成不能改变旧成片组的条数');
assert.equal(workspace.load(group.id).subtitleCues[0].text, '人工字幕不可覆盖');
const restoredAutomatic = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: workspace.load(group.id).revision,
  type: 'restore_automatic_subtitles',
}).view as typeof group;
assert.ok(restoredAutomatic.subtitleCues.every((cue) => cue.textSource === 'script'), '只有显式恢复自动字幕才允许替换 manual Cue');

const exactTwoFrameSplitCue = {
  id: 'exact-two-frame-split', segmentId: 'seg-exact', text: '甲乙',
  startUs: 0, endUs: 83_333, textSource: 'script', timingSource: 'aligned',
};
db.prepare(`UPDATE final_edit_groups SET subtitleStateJson=? WHERE id=?`).run(JSON.stringify([exactTwoFrameSplitCue]), group.id);
const beforeExactFrameSplit = workspace.load(group.id);
const exactFrameSplitGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: beforeExactFrameSplit.revision,
  type: 'split_subtitle_cue', cueId: exactTwoFrameSplitCue.id, splitUs: 41_667, leftText: '甲', rightText: '乙',
}).view as typeof group;
assert.deepEqual(
  exactFrameSplitGroup.subtitleCues.map((cue) => [cue.text, cue.startUs, cue.endUs]),
  [['甲', 0, 41_667], ['乙', 41_667, 83_333]],
  '两帧 Cue 必须能按精确 24fps 中间帧拆分',
);
const exactRightCue = exactFrameSplitGroup.subtitleCues[1];
const exactFrameTrimmedGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: exactFrameSplitGroup.revision,
  type: 'trim_subtitle_cue', cueId: exactRightCue.id, startUs: exactRightCue.startUs, endUs: exactRightCue.endUs,
}).view as typeof group;
assert.equal(exactFrameTrimmedGroup.subtitleCues[1].endUs - exactFrameTrimmedGroup.subtitleCues[1].startUs, 41_666, '合法的相邻帧区间必须能继续修剪保存');

const halfFrameEdgeCue = { ...exactTwoFrameSplitCue, id: 'half-frame-edge', startUs: 20_833, endUs: 62_500 };
db.prepare(`UPDATE final_edit_groups SET subtitleStateJson=? WHERE id=?`).run(JSON.stringify([halfFrameEdgeCue]), group.id);
const beforeHalfFrameSplit = workspace.load(group.id);
assert.throws(
  () => workspace.apply({
    scope: 'group', groupId: group.id, expectedRevision: beforeHalfFrameSplit.revision,
    type: 'split_subtitle_cue', cueId: halfFrameEdgeCue.id, splitUs: 20_834, leftText: '甲', rightText: '乙',
  }),
  (error: unknown) => error instanceof FinalEditError && error.code === 'subtitle_out_of_range',
  '后端不得接受实际任一侧不足一帧的非整帧切割',
);

const legacyAutomaticCues = [
  { id: 'legacy-auto', segmentId: 'seg-1', text: '柔软 承托', startUs: 0, endUs: 1_000_000, textSource: 'script', timingSource: 'aligned' },
  { id: 'manual-text', segmentId: 'seg-1', text: '人工 文本', startUs: 1_000_000, endUs: 2_000_000, textSource: 'manual', timingSource: 'aligned' },
  { id: 'manual-timing', segmentId: 'seg-2', text: '人工 时间', startUs: 2_000_000, endUs: 3_000_000, textSource: 'script', timingSource: 'manual' },
  { id: 'manual-split', segmentId: 'seg-2', text: '人工 拆分', startUs: 3_000_000, endUs: 4_000_000, textSource: 'manual', timingSource: 'manual' },
] as const;
db.prepare(`UPDATE final_edit_groups SET subtitleStateJson=? WHERE id=?`).run(JSON.stringify(legacyAutomaticCues), group.id);
const beforeSubtitleNormalization = workspace.load(group.id);
const normalizedSubtitleGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: beforeSubtitleNormalization.revision,
  type: 'normalize_automatic_subtitles',
}).view as typeof group;
assert.equal(normalizedSubtitleGroup.revision, beforeSubtitleNormalization.revision + 1, '规范化必须作为单个原子 group revision 持久化');
const normalizedAutomaticCues = normalizedSubtitleGroup.subtitleCues.filter((cue) => cue.segmentId === 'seg-1' && cue.textSource === 'script');
assert.equal(normalizedAutomaticCues[0].id, 'legacy-auto', '规范化首段必须保留原 Cue ID');
assert.match(normalizedAutomaticCues[1].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u, '后续 Cue 必须使用 uuidv4');
assert.deepEqual(
  normalizedAutomaticCues.map((cue) => [cue.text, cue.startUs, cue.endUs, cue.timingSource]),
  [
    ['柔软', 0, 500_000, 'proportional'],
    ['承托', 500_000, 1_000_000, 'proportional'],
  ],
  '符合条件的历史自动 Cue 必须保留首段 ID 并按帧边界拆分',
);
for (const manualCue of legacyAutomaticCues.slice(1)) {
  assert.deepEqual(
    normalizedSubtitleGroup.subtitleCues.find((cue) => cue.id === manualCue.id),
    manualCue,
    '人工文字、人工时间及人工拆分 Cue 必须保持不变',
  );
}
assert.deepEqual(workspace.load(group.id).subtitleCues, normalizedSubtitleGroup.subtitleCues, '重新 load 后必须保留规范化结果');
const normalizationRevision = db.prepare(`SELECT commandJson FROM final_edit_revisions WHERE scopeKind='group' AND scopeId=? AND revision=?`).get(group.id, normalizedSubtitleGroup.revision) as { commandJson: string };
assert.equal(JSON.parse(normalizationRevision.commandJson).type, 'normalize_automatic_subtitles', 'revision history 必须记录原子规范化命令');

const duplicateCover = workspace.apply({
  scope: 'variant', variantId: group.variants[1].id, expectedRevision: group.variants[1].revision,
  type: 'set_cover', coverKey: group.variants[0].cover.coverKey!,
}).view as FinalEditVariantView;
assert.ok(duplicateCover.issues.some((issue) => issue.code === 'duplicate_cover' && issue.severity === 'blocking'));
db.prepare(`INSERT INTO final_edit_proposals (id, variantId, baseRevision, kind, proposalJson, issuesJson, status, createdAt) VALUES ('stale-proposal', ?, ?, 'fill_gap', ?, '[]', 'ready', datetime('now'))`).run(duplicateCover.id, duplicateCover.revision, JSON.stringify({ timeline: duplicateCover.timeline }));
const changedAfterProposal = workspace.apply({ scope: 'variant', variantId: duplicateCover.id, expectedRevision: duplicateCover.revision, type: 'set_bgm_gain', gainDb: -20 }).view as FinalEditVariantView;
assert.throws(() => workspace.apply({ scope: 'variant', variantId: duplicateCover.id, expectedRevision: changedAfterProposal.revision, type: 'apply_proposal', proposalId: 'stale-proposal' }), (error: unknown) => error instanceof FinalEditError && error.code === 'proposal_stale');

// 视频分割必须走真实 command、revision 和重新加载链路。
{
  const before = workspace.load(group.id);
  const variant = before.variants.find((item) => item.timeline.clips.some((clip) => clip.timelineOutFrame - clip.timelineInFrame >= 24))!;
  const clip = variant.timeline.clips.find((item) => item.timelineOutFrame - item.timelineInFrame >= 24)!;
  const splitFrame = clip.timelineInFrame + 12;
  const command = { scope: 'variant' as const, variantId: variant.id, expectedRevision: variant.revision, type: 'split_clip' as const, clipId: clip.id, splitFrame };
  for (const invalid of [clip.timelineInFrame, clip.timelineInFrame + 11, clip.timelineOutFrame - 11, NaN, Infinity, splitFrame + 0.5]) {
    assert.throws(() => workspace.apply({ ...command, splitFrame: invalid }), (error: unknown) => error instanceof FinalEditError && error.code === 'invalid_clip_split');
  }
  assert.throws(() => workspace.apply({ ...command, clipId: 'missing-clip' }), (error: unknown) => error instanceof FinalEditError && error.code === 'clip_not_found');
  assert.equal(workspace.load(group.id).variants.find((item) => item.id === variant.id)!.revision, variant.revision, '非法分割不得写入 revision');
  const after = workspace.apply(command).view as FinalEditVariantView;
  assert.equal(after.revision, variant.revision + 1);
  assert.equal(after.timeline.clips.length, variant.timeline.clips.length + 1);
  const left = after.timeline.clips.find((item) => item.id === clip.id)!;
  const right = after.timeline.clips.find((item) => !variant.timeline.clips.some((old) => old.id === item.id))!;
  assert.deepEqual(left, { ...clip, sourceOutFrame: clip.sourceInFrame + 12, timelineOutFrame: splitFrame });
  assert.deepEqual(right, { ...clip, id: right.id, sourceInFrame: clip.sourceInFrame + 12, timelineInFrame: splitFrame });
  assert.notEqual(right.id, clip.id);
  assert.equal(after.timeline.bodyFrames, variant.timeline.bodyFrames);
  assert.deepEqual(after.timeline.clips.filter((item) => item.id !== left.id && item.id !== right.id), variant.timeline.clips.filter((item) => item.id !== clip.id));
  const reloaded = workspace.load(group.id);
  assert.deepEqual(reloaded.variants.find((item) => item.id === variant.id)!.timeline, after.timeline);
  assert.deepEqual(reloaded.subtitleCues, before.subtitleCues);
  assert.deepEqual(reloaded.script, before.script);
  assert.deepEqual(after.bgm, variant.bgm);
  assert.deepEqual(after.cover, variant.cover);
  assert.throws(() => workspace.apply(command), (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict');
  // 恢复本测试的时间轴，避免后面的交换片段用例依赖分割后的段长。
  db.prepare('UPDATE final_edit_variants SET timelineJson=? WHERE id=?').run(JSON.stringify(variant.timeline), variant.id);
}

const beforeManualCommands = workspace.load(group.id);
const commandVariant = beforeManualCommands.variants.find((variant) => variant.id === first.id)!;
assert.ok(commandVariant.timeline.clips.length >= 2);
const [leftClip, rightClip] = commandVariant.timeline.clips;
assert.throws(() => workspace.apply({
  scope: 'variant', variantId: commandVariant.id, expectedRevision: commandVariant.revision,
  type: 'move_clip', clipId: rightClip.id, timelineInFrame: leftClip.timelineInFrame,
}), (error: unknown) => error instanceof FinalEditError && error.code === 'timeline_overlap', '后端必须拒绝覆盖相邻素材的移动命令');
assert.throws(() => workspace.apply({
  scope: 'variant', variantId: commandVariant.id, expectedRevision: commandVariant.revision,
  type: 'trim_clip', clipId: leftClip.id,
  sourceInFrame: leftClip.sourceInFrame,
  sourceOutFrame: leftClip.sourceInFrame + 11,
  timelineInFrame: leftClip.timelineInFrame,
  timelineOutFrame: leftClip.timelineInFrame + 11,
}), (error: unknown) => error instanceof FinalEditError && error.code === 'source_out_of_range', '后端必须拒绝短于 0.5 秒的片段');
const swapped = workspace.apply({
  scope: 'variant', variantId: commandVariant.id, expectedRevision: commandVariant.revision,
  type: 'swap_clips', leftClipId: leftClip.id, rightClipId: rightClip.id,
}).view as FinalEditVariantView;
assert.equal(swapped.timeline.clips.find((clip) => clip.id === leftClip.id)?.timelineInFrame, rightClip.timelineInFrame);
assert.equal(swapped.timeline.clips.find((clip) => clip.id === rightClip.id)?.timelineInFrame, leftClip.timelineInFrame);

const reorderedIds = [...swapped.timeline.clips]
  .sort((left, right) => left.timelineInFrame - right.timelineInFrame)
  .map((clip) => clip.id)
  .reverse();
const reordered = workspace.apply({
  scope: 'variant', variantId: swapped.id, expectedRevision: swapped.revision,
  type: 'reorder_clips', orderedClipIds: reorderedIds,
}).view as FinalEditVariantView;
assert.equal(reordered.revision, swapped.revision + 1, '任意片段排序必须只提交一个原子 revision');
assert.deepEqual(
  [...reordered.timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame).map((clip) => clip.id),
  reorderedIds,
);
assert.deepEqual(
  [...workspace.load(group.id).variants.find((variant) => variant.id === reordered.id)!.timeline.clips]
    .sort((left, right) => left.timelineInFrame - right.timelineInFrame)
    .map((clip) => clip.id),
  reorderedIds,
  '刷新重新 load 后必须保留片段顺序',
);
assert.throws(() => workspace.apply({
  scope: 'variant', variantId: reordered.id, expectedRevision: reordered.revision,
  type: 'reorder_clips', orderedClipIds: [reorderedIds[0], reorderedIds[0]],
}), (error: unknown) => error instanceof FinalEditError && error.code === 'invalid_clip_order');

const framedCover = workspace.apply({
  scope: 'variant', variantId: reordered.id, expectedRevision: reordered.revision,
  type: 'set_cover_framing', scale: 1.25, offsetX: 0.2, offsetY: -0.15,
}).view as FinalEditVariantView;
assert.deepEqual(framedCover.cover.framing, { scale: 1.25, offsetX: 0.2, offsetY: -0.15 });
const fadedBgm = workspace.apply({
  scope: 'variant', variantId: framedCover.id, expectedRevision: framedCover.revision,
  type: 'set_bgm_fades', fadeInSec: 1.25, fadeOutSec: 2.5,
}).view as FinalEditVariantView;
assert.deepEqual(
  { fadeInSec: fadedBgm.bgm.fadeInSec, fadeOutSec: fadedBgm.bgm.fadeOutSec },
  { fadeInSec: 1.25, fadeOutSec: 2.5 },
);
const reloadedFades = workspace.load(group.id).variants.find((variant) => variant.id === fadedBgm.id)!.bgm;
assert.deepEqual(
  { fadeInSec: reloadedFades.fadeInSec, fadeOutSec: reloadedFades.fadeOutSec },
  { fadeInSec: 1.25, fadeOutSec: 2.5 },
  '刷新重新 load 后必须保留 BGM 淡入淡出',
);

const beforeCoverApply = workspace.load(group.id);
const coverVariant = beforeCoverApply.variants.find((variant) => variant.id === fadedBgm.id)!;
const coverSource = beforeCoverApply.assets[0];
const coverApplied = workspace.apply({
  scope: 'group', groupId: beforeCoverApply.id, expectedRevision: beforeCoverApply.revision,
  type: 'apply_cover_editor', variantId: coverVariant.id, expectedVariantRevision: coverVariant.revision,
  draft: {
    sourceKey: coverSource.videoJobId,
    frameTimeUs: 83_333,
    framing: { scale: 1.4, offsetX: 0.2, offsetY: -0.3 },
    coverTitleEnabled: true,
    primary: { text: '主标题\n单行', style: { ...beforeCoverApply.textStyles['3x4'].coverPrimary, italic: true, x: 0.42, stroke: { enabled: true, color: '#ff0000', widthPx: 6 } } },
    secondary: { text: '副标题', style: { ...beforeCoverApply.textStyles['3x4'].coverSecondary, italic: false, x: 0.61, stroke: { enabled: true, color: '#00ff00', widthPx: 2 } } },
  },
}).view as typeof group;
const appliedCoverVariant = coverApplied.variants.find((variant) => variant.id === coverVariant.id)!;
assert.equal(coverApplied.revision, beforeCoverApply.revision + 1, '应用封面必须只增加一次 group revision');
assert.equal(appliedCoverVariant.revision, coverVariant.revision + 1, '应用封面必须在同一事务增加一次 variant revision');
assert.equal(coverApplied.coverTitle.primary.text, '主标题单行', '标题换行必须在服务端清除');
assert.equal(coverApplied.textStyles['3x4'].coverPrimary.italic, true);
assert.equal(appliedCoverVariant.cover.sourceKey, `module4:${coverSource.videoJobId}`);
assert.equal(appliedCoverVariant.cover.frameTimeUs, 83_333, '取整后的第 2 帧时间保存时不能退回第 1 帧');
assert.deepEqual(appliedCoverVariant.cover.framing, { scale: 1.4, offsetX: 0.2, offsetY: -0.3 });
assert.deepEqual(
  appliedCoverVariant.issues.filter((issue) => !['cover_missing', 'duplicate_cover', 'high_overlap'].includes(issue.code)).map((issue) => issue.code),
  coverVariant.issues.filter((issue) => !['cover_missing', 'duplicate_cover', 'high_overlap'].includes(issue.code)).map((issue) => issue.code),
  '应用封面只能更新封面相关诊断，不得清空语义、对齐或素材警告',
);
const afterAtomicCover = workspace.load(group.id);
assert.throws(() => workspace.apply({
  scope: 'group', groupId: beforeCoverApply.id, expectedRevision: beforeCoverApply.revision,
  type: 'apply_cover_editor', variantId: coverVariant.id, expectedVariantRevision: coverVariant.revision,
  draft: {
    sourceKey: coverSource.videoJobId, frameTimeUs: 800_000, framing: { scale: 1, offsetX: 0, offsetY: 0 },
    coverTitleEnabled: true,
    primary: { text: '不应写入', style: beforeCoverApply.textStyles['3x4'].coverPrimary },
    secondary: { text: '不应写入', style: beforeCoverApply.textStyles['3x4'].coverSecondary },
  },
}), (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict');
assert.deepEqual(workspace.load(group.id), afterAtomicCover, '任一 revision 过期时不得产生半写入');

const beforeSubtitleCommands = workspace.load(group.id);
const cueToReplace = beforeSubtitleCommands.subtitleCues.at(-1)!;
const withoutCue = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: beforeSubtitleCommands.revision,
  type: 'delete_subtitle_cue', cueId: cueToReplace.id,
}).view as typeof group;
const insertedCueGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: withoutCue.revision,
  type: 'insert_subtitle_cue', segmentId: cueToReplace.segmentId, text: '补充字幕', startUs: cueToReplace.startUs, endUs: cueToReplace.endUs,
}).view as typeof group;
const insertedCue = insertedCueGroup.subtitleCues.find((cue) => cue.text === '补充字幕')!;
assert.ok(insertedCue);
const trimmedCueGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: insertedCueGroup.revision,
  type: 'trim_subtitle_cue', cueId: insertedCue.id, startUs: insertedCue.startUs + 50_000, endUs: insertedCue.endUs,
}).view as typeof group;
assert.equal(trimmedCueGroup.subtitleCues.find((cue) => cue.id === insertedCue.id)?.startUs, insertedCue.startUs + 50_000);
const resetStyleGroup = workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: trimmedCueGroup.revision,
  type: 'reset_text_style', preset: '3x4', target: 'subtitle',
}).view as typeof group;
assert.equal(resetStyleGroup.textStyles['3x4'].subtitle.fontSizePx, 56);

const beforeChangedCoverSource = workspace.load(group.id);
const changedSourceVariant = beforeChangedCoverSource.variants[0];
fs.writeFileSync(path.join(storageRoot, 'videos', 'v1.mp4'), 'video-v1-has-changed');
assert.throws(() => workspace.apply({
  scope: 'group', groupId: group.id, expectedRevision: beforeChangedCoverSource.revision,
  type: 'apply_cover_editor', variantId: changedSourceVariant.id, expectedVariantRevision: changedSourceVariant.revision,
  draft: {
    sourceKey: 'module4:v1', frameTimeUs: 500_000, framing: { scale: 1, offsetX: 0, offsetY: 0 },
    coverTitleEnabled: true,
    primary: { text: '文件变化后不能保存', style: beforeChangedCoverSource.textStyles['3x4'].coverPrimary },
    secondary: { text: '仍应保持原状态', style: beforeChangedCoverSource.textStyles['3x4'].coverSecondary },
  },
}), (error: unknown) => error instanceof FinalEditError && error.code === 'source_fingerprint_changed', '来源文件变化后 apply 必须复用抽帧级别的完整指纹校验');
assert.deepEqual(workspace.load(group.id), beforeChangedCoverSource, '来源文件失效时不得写入任何 group 或 variant 状态');

// Public music is readable by the submitting member, but is outside the accepted
// task's project root. Exercise start -> durable snapshot -> prepare, not only SQL.
db.exec(`CREATE TABLE team_resource_scopes (resourceType TEXT, resourceId TEXT, ownerUserId TEXT, visibility TEXT, deletedAt TEXT)`);
db.prepare(`INSERT INTO final_edit_bgm_tracks (id, relativePath, fileFingerprint, durationUs, format, status, scannedAt) VALUES ('public-bgm', 'bgm/public.mp3', 'public-music-fingerprint', 10000000, 'mp3', 'ready', datetime('now'))`).run();
db.prepare(`INSERT INTO team_resource_scopes VALUES ('bgm', 'public-bgm', 'admin', 'public', NULL)`).run();
const submittingAccess = {
  ...createLocalAccessContext(), kind: 'team' as const, actor: { userId: 'member', role: 'employee' as const },
  registerFile: () => 'fixture-file',
  authorizeFileRead: (file: string) => ({
    fileId: file, seriesId: file, version: 1, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  }),
  assertAccess(type: string, id: string) { if (type === 'bgm' && id !== 'public-bgm') throw new Error('private music'); },
};
const previousDeploymentMode = process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
synthesizedDurationUs = 18_500_000;
analysisFailures.clear();
failSemanticScore = false;
setTaskAccessContextFactory(() => ({
  ...submittingAccess,
  assertAccess(type: string) { if (type === 'bgm') throw new Error('outside accepted project'); },
}));
try {
  const filtered = runWithAccessContext({
    ...submittingAccess,
    assertAccess(type, id) {
      if (type === 'final_external_asset' && id === 'external-a') throw new Error('private import');
      return submittingAccess.assertAccess(type, id);
    },
  }, () => workspace.load(externalGroup.id));
  assert.ok(!filtered.assets.some(asset => asset.videoJobId === 'external-asset-external-a'));
  const publicMusicJob = await runWithAccessContext(submittingAccess, () => workspace.start({
    projectId: 'p1', scriptDraftId: 'script-1', count: 1, outputPreset: '3x4',
    providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1,
  }));
  assert.equal(publicMusicJob.status, 'succeeded', JSON.stringify(db.prepare('SELECT status, phase, errorMessage FROM final_edit_jobs WHERE id=?').get(publicMusicJob.id)));
  const musicVariant = db.prepare('SELECT bgmJson FROM final_edit_variants WHERE groupId=?').get(publicMusicJob.groupId) as { bgmJson: string };
  assert.equal(JSON.parse(musicVariant.bgmJson).trackId, 'public-bgm', '后台准备任务必须自动采用提交时有权读取的公共音乐');
} finally {
  setTaskAccessContextFactory(null);
  if (previousDeploymentMode === undefined) delete process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE;
  else process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = previousDeploymentMode;
  db.prepare(`DELETE FROM final_edit_bgm_tracks WHERE id='public-bgm'`).run();
  db.exec('DROP TABLE team_resource_scopes');
}

abortAtPrewarm = true;
prewarmObservedAbort = false;
const abortedAtPrewarmJob = await workspace.start({
  projectId: 'p1', scriptDraftId: 'script-1', selectedMaterialKeys: ['module4:v2'], count: 1, outputPreset: '3x4',
  providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1, analysisProviderId: 'vision',
});
assert.equal(prewarmObservedAbort, true, 'prewarm must observe task cancellation through its signal');
assert.equal(abortedAtPrewarmJob.status, 'queued', 'prewarm abort must leave prepare recoverable');
assert.equal((db.prepare(`SELECT status FROM final_edit_jobs WHERE id=?`).get(abortedAtPrewarmJob.id) as { status: string }).status, 'queued');
assert.equal((db.prepare(`SELECT status FROM final_edit_groups WHERE id=?`).get(abortedAtPrewarmJob.groupId) as { status: string }).status, 'queued');

// The public shutdown broadcast must reach prepare work, not only render
// drain. Hold the TTS seam until the controller is registered, broadcast the
// process-wide abort, then let the seam return so workspace can persist the
// recoverable state before the idle wait completes.
holdPrepareSynthesis = true;
releaseHeldPrepareSynthesis = null as (() => void) | null;
const broadcastPreparePromise = workspace.start(durationStartInput);
while (!releaseHeldPrepareSynthesis) {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}
assert.equal(await waitForFinalEditJobsIdle(100), 1, 'prepare 必须登记到 final-edit 停机等待集合');
assert.equal(abortRunningFinalEditJobs(), 1, '停机广播必须命中正在运行的 prepare');
releaseHeldPrepareSynthesis();
const broadcastPrepareJob = await broadcastPreparePromise;
holdPrepareSynthesis = false;
releaseHeldPrepareSynthesis = null;
assert.equal(broadcastPrepareJob.status, 'queued', '停机广播中止 prepare 后必须保持可恢复 queued');
assert.deepEqual(
  db.prepare(`SELECT status, phase, errorCode FROM final_edit_jobs WHERE id=?`).get(broadcastPrepareJob.id),
  { status: 'queued', phase: 'recovered_after_shutdown', errorCode: null },
);
assert.equal(await waitForFinalEditJobsIdle(100), 0, 'prepare 收尾后必须从停机等待集合释放');

// M1/M4：成因 1（尾帧超限 floor+1）与成因 2（指纹不匹配）的坏 clip 不再锁死编辑——
// 删除另一个（好的）clip 必须成功，坏 clip 降级为对应成因的 blocking issue；
// 删除坏 clip 本身成功且 issue 消失；坏 clip 仍存在时渲染闸门必须被拒；
// insert_clip 引入不属于当前分镜组的素材仍被当场拒绝。
// 注：早期测试改写过 v1.mp4 导致旧 clip 指纹过期，这里先把每个 clip 的指纹
// 对齐到分析行的当前指纹，确保唯一故障是尾帧超限（成因 1）。
{
  const variantRow = db.prepare(`SELECT id, timelineJson, revision FROM final_edit_variants WHERE groupId=? ORDER BY indexNum LIMIT 1`).get(group.id) as { id: string; timelineJson: string; revision: number };
  const readTimeline = () => JSON.parse(variantRow.timelineJson) as { clips: Array<{ id: string; videoJobId: string; sourceFingerprint: string; sourceOutFrame: number; sourceInFrame: number; timelineInFrame: number; timelineOutFrame: number }> };
  const normalizeFingerprints = (value: ReturnType<typeof readTimeline>) => {
    for (const clip of value.clips) {
      const analysis = db.prepare(`SELECT fileFingerprint FROM final_edit_asset_analysis WHERE videoJobId=?`).get(clip.videoJobId) as { fileFingerprint: string } | undefined;
      if (analysis) clip.sourceFingerprint = analysis.fileFingerprint;
    }
  };
  const timeline = readTimeline();
  normalizeFingerprints(timeline);
  assert.ok(timeline.clips.length >= 2, 'M4 回归测试需要至少两个 clip 的时间线');
  const [badClip, goodClip] = timeline.clips;
  const analysis = db.prepare(`SELECT mediaJson FROM final_edit_asset_analysis WHERE videoJobId=?`).get(badClip.videoJobId) as { mediaJson: string } | undefined;
  const floor = Math.floor(Number((JSON.parse(analysis?.mediaJson || '{}') as { durationUs?: number }).durationUs || 0) * 24 / 1_000_000);
  badClip.sourceOutFrame = floor + 1; // 尾帧超限（成因 1）
  db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(JSON.stringify(timeline), variantRow.id);

  // 1) 删除另一个（好的）clip 必须成功；坏 clip 降级为 blocking issue。
  const deleteGood = workspace.apply({ scope: 'variant', variantId: variantRow.id, expectedRevision: variantRow.revision, type: 'delete_clip', clipId: goodClip.id }).view as FinalEditVariantView;
  assert.equal(deleteGood.timeline.clips.some((clip) => clip.id === goodClip.id), false, '删除另一个（好的）clip 必须成功');
  const badIssue = deleteGood.issues.find((issue) => issue.code === 'source_out_of_range' && issue.targetId === badClip.id);
  assert.ok(badIssue, '坏 clip 必须降级为细分成因（source_out_of_range）的 issue');
  assert.equal(badIssue.severity, 'blocking', '降级 issue 必须是 blocking');

  // 2) 坏 clip 仍存在时渲染闸门必须被拒（导出期严格，编辑期宽松）。
  const currentGroupRevision = (db.prepare(`SELECT revision FROM final_edit_groups WHERE id=?`).get(group.id) as { revision: number }).revision;
  await assert.rejects(
    workspace.enqueueRender({ groupId: group.id, variantId: deleteGood.id, expectedGroupRevision: currentGroupRevision, expectedVariantRevision: deleteGood.revision, overlayBundleId: 'not-needed' }),
    (error: unknown) => error instanceof FinalEditError,
    '坏 clip 存在时导出必须被 blocking issue 拦住（导出闸门不得放宽）',
  );

  // 3) 删除坏 clip 本身成功，且删完后指向它的 blocking issue 消失。
  const deleteBad = workspace.apply({ scope: 'variant', variantId: deleteGood.id, expectedRevision: deleteGood.revision, type: 'delete_clip', clipId: badClip.id }).view as FinalEditVariantView;
  assert.equal(deleteBad.timeline.clips.some((clip) => clip.id === badClip.id), false, '删除坏 clip 本身必须成功');
  assert.ok(!deleteBad.issues.some((issue) => issue.targetId === badClip.id), '删完坏 clip 后指向它的 issue 必须消失');

  // 4) insert_clip 回归保护：不属于当前分镜组的素材仍被当场拒绝。
  assert.throws(
    () => workspace.apply({ scope: 'variant', variantId: deleteBad.id, expectedRevision: deleteBad.revision, type: 'insert_clip', videoJobId: 'foreign', sourceFingerprint: 'whatever', sourceInFrame: 0, sourceOutFrame: 24, timelineInFrame: 0, timelineOutFrame: 24 }),
    (error: unknown) => error instanceof FinalEditError && error.code === 'shot_set_mismatch',
    'insert_clip 引入不属于当前分镜组的素材必须被当场拒绝',
  );

  // 恢复时间线（供后续 M3 测试使用干净基线）。
  db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(variantRow.timelineJson, variantRow.id);
}

// M4 补充回归：replace_clip 把坏 clip 换成一个好素材必须成功（方案点名的用例）。
{
  const replaceRow = db.prepare(`SELECT id, timelineJson, revision FROM final_edit_variants WHERE groupId=? ORDER BY indexNum LIMIT 1`).get(group.id) as { id: string; timelineJson: string; revision: number };
  const timeline = JSON.parse(replaceRow.timelineJson) as { clips: Array<{ id: string; videoJobId: string; sourceFingerprint: string; sourceOutFrame: number }> };
  for (const clip of timeline.clips) {
    const analysis = db.prepare(`SELECT fileFingerprint FROM final_edit_asset_analysis WHERE videoJobId=?`).get(clip.videoJobId) as { fileFingerprint: string } | undefined;
    if (analysis) clip.sourceFingerprint = analysis.fileFingerprint;
  }
  assert.ok(timeline.clips.length >= 2, 'replace_clip 回归测试需要至少两个 clip 的时间线');
  const [brokenClip, donorClip] = timeline.clips;
  const brokenAnalysis = db.prepare(`SELECT mediaJson FROM final_edit_asset_analysis WHERE videoJobId=?`).get(brokenClip.videoJobId) as { mediaJson: string };
  const brokenFloor = Math.floor(Number((JSON.parse(brokenAnalysis.mediaJson) as { durationUs?: number }).durationUs || 0) * 24 / 1_000_000);
  brokenClip.sourceOutFrame = brokenFloor + 1; // 尾帧超限（成因 1）
  db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(JSON.stringify(timeline), replaceRow.id);
  const donor = db.prepare(`SELECT fileFingerprint, mediaJson FROM final_edit_asset_analysis WHERE videoJobId=?`).get(donorClip.videoJobId) as { fileFingerprint: string; mediaJson: string };
  const donorFloor = Math.floor(Number((JSON.parse(donor.mediaJson) as { durationUs?: number }).durationUs || 0) * 24 / 1_000_000);
  const replaced = workspace.apply({ scope: 'variant', variantId: replaceRow.id, expectedRevision: replaceRow.revision, type: 'replace_clip', clipId: brokenClip.id, videoJobId: donorClip.videoJobId, sourceFingerprint: donor.fileFingerprint, sourceInFrame: 0, sourceOutFrame: donorFloor }).view as FinalEditVariantView;
  assert.equal(replaced.timeline.clips.find((clip) => clip.id === brokenClip.id)?.videoJobId, donorClip.videoJobId, 'replace_clip 必须把坏 clip 换成好素材');
  assert.ok(!replaced.issues.some((issue) => issue.targetId === brokenClip.id), '换成好素材后该 clip 不得再有 blocking issue');
  // 恢复基线（供后续 M3 测试使用干净基线）。
  db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(replaceRow.timelineJson, replaceRow.id);
}

// M3：报错可定位——四类源校验失败必须给出互不相同的 code / details.reason，
// 且 message 点名片段/素材、details 携带 clipId / videoJobId。
{
  const baseRow = db.prepare(`SELECT id, timelineJson, revision FROM final_edit_variants WHERE groupId=? ORDER BY indexNum LIMIT 1`).get(group.id) as { id: string; timelineJson: string; revision: number };
  const baseTimeline = JSON.parse(baseRow.timelineJson) as { clips: Array<{ id: string; videoJobId: string; sourceFingerprint: string; sourceOutFrame: number }> };
  const badClipId = baseTimeline.clips[0].id;
  const mediaRow = db.prepare(`SELECT mediaJson FROM final_edit_asset_analysis WHERE videoJobId=?`).get(baseTimeline.clips[0].videoJobId) as { mediaJson: string } | undefined;
  // 触碰坏 clip 本身（set_framing）才会抛错；M4 之后未触碰的坏 clip 只降级为 issue。
  const runScenario = (mutateTimeline: (clips: typeof baseTimeline.clips) => void, mutateAnalysis?: () => void): InstanceType<typeof FinalEditError> => {
    const timeline = JSON.parse(baseRow.timelineJson) as typeof baseTimeline;
    // 对齐指纹到分析行当前值，确保唯一故障来自场景自身的 mutation
    // （早期测试改写过 v1.mp4，导致旧 clip 指纹过期）。
    for (const clip of timeline.clips) {
      const analysis = db.prepare(`SELECT fileFingerprint FROM final_edit_asset_analysis WHERE videoJobId=?`).get(clip.videoJobId) as { fileFingerprint: string } | undefined;
      if (analysis) clip.sourceFingerprint = analysis.fileFingerprint;
    }
    mutateTimeline(timeline.clips);
    db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(JSON.stringify(timeline), baseRow.id);
    if (mutateAnalysis) mutateAnalysis();
    let error: unknown;
    try {
      workspace.apply({ scope: 'variant', variantId: baseRow.id, expectedRevision: baseRow.revision, type: 'set_framing', clipId: badClipId, scale: 1, offsetX: 0, offsetY: 0 });
    } catch (caught) { error = caught; }
    assert.ok(error instanceof FinalEditError, '触碰坏 clip 时必须抛出 FinalEditError');
    return error;
  };
  const fingerprintError = runScenario((clips) => { clips[0].sourceFingerprint = 'fingerprint-does-not-match'; });
  const unavailableError = runScenario((clips) => { clips[0].videoJobId = 'missing-video'; });
  const tailError = runScenario((clips) => {
    const durationUs = Number((JSON.parse(mediaRow?.mediaJson || '{}') as { durationUs?: number }).durationUs || 0);
    clips[0].sourceOutFrame = Math.floor(durationUs * 24 / 1_000_000) + 1;
  });
  let durationMissingError!: InstanceType<typeof FinalEditError>;
  {
    db.prepare(`UPDATE final_edit_asset_analysis SET mediaJson='{}' WHERE videoJobId=?`).run(baseTimeline.clips[0].videoJobId);
    durationMissingError = runScenario(() => undefined);
    db.prepare(`UPDATE final_edit_asset_analysis SET mediaJson=? WHERE videoJobId=?`).run(mediaRow?.mediaJson || '{}', baseTimeline.clips[0].videoJobId);
  }
  db.prepare(`UPDATE final_edit_variants SET timelineJson=? WHERE id=?`).run(baseRow.timelineJson, baseRow.id);

  assert.equal(fingerprintError.code, 'source_fingerprint_mismatch');
  assert.equal(unavailableError.code, 'source_unavailable');
  assert.equal(tailError.code, 'source_out_of_range');
  assert.equal(durationMissingError.code, 'source_duration_missing');
  const allErrors = [fingerprintError, unavailableError, tailError, durationMissingError];
  const codes = allErrors.map((error) => error.code);
  assert.equal(new Set(codes).size, codes.length, '四类源校验失败的 code 必须互不相同');
  const reasons = allErrors.map((error) => (error.details as { reason?: string }).reason);
  assert.equal(new Set(reasons).size, reasons.length, '四类源校验失败的 details.reason 必须互不相同');
  for (const error of allErrors) {
    assert.match(error.message, /片段「[^」]+」/, '错误文案必须点名片段/素材');
    assert.equal((error.details as { clipId?: string }).clipId, badClipId, 'details 必须含坏 clipId');
    assert.ok((error.details as { videoJobId?: string }).videoJobId, 'details 必须含 videoJobId');
  }
}


// Recovery in the editing page must update usable source metadata without rebuilding edits.
{
  const before = workspace.load(group.id);
  const assetId = before.assets[0].videoJobId;
  db.prepare("UPDATE final_edit_asset_analysis SET status='failed', mediaJson='{}' WHERE videoJobId=?").run(assetId);
  const recovered = await workspace.reanalyzeAsset(group.id, assetId);
  assert.equal(recovered.assets.find(asset => asset.videoJobId === assetId)?.analysisStatus, 'succeeded');
  assert.equal(recovered.assets.find(asset => asset.videoJobId === assetId)?.durationUs, 12_000_000);
  assert.deepEqual(recovered.variants, before.variants, '重新分析不能重排或覆盖手动剪辑');
  assert.deepEqual(recovered.subtitleCues, before.subtitleCues);
  const calls = analyzeVideoCalls;
  await assert.rejects(workspace.reanalyzeAsset(group.id, 'other-project-video'), /不属于当前成片/);
  assert.equal(analyzeVideoCalls, calls, '跨上下文素材不能发出分析请求');
  analysisFailures.add(assetId);
  await assert.rejects(workspace.reanalyzeAsset(group.id, assetId), /模拟素材分析失败/);
  assert.deepEqual(workspace.load(group.id), recovered, '重新分析失败应保留已有结果和编辑');
  analysisFailures.delete(assetId);

  const externalBefore = workspace.load(externalGroup.id);
  const externalRecovered = await workspace.reanalyzeAsset(externalGroup.id, 'external-asset-external-a');
  assert.equal(externalRecovered.assets[0].analysisStatus, 'succeeded');
  assert.deepEqual(externalRecovered.variants, externalBefore.variants);
  const recoveredVariant = externalRecovered.variants[0];
  const recoveredClip = recoveredVariant.timeline.clips[0];
  const deletedVideo = workspace.apply({ scope: 'variant', variantId: recoveredVariant.id, expectedRevision: recoveredVariant.revision, type: 'delete_clip', clipId: recoveredClip.id }).view as FinalEditVariantView;
  const insertedVideo = workspace.apply({ scope: 'variant', variantId: recoveredVariant.id, expectedRevision: deletedVideo.revision, type: 'insert_clip', videoJobId: externalRecovered.assets[0].videoJobId, sourceFingerprint: externalRecovered.assets[0].fingerprint, sourceInFrame: recoveredClip.sourceInFrame, sourceOutFrame: recoveredClip.sourceOutFrame, timelineInFrame: recoveredClip.timelineInFrame, timelineOutFrame: recoveredClip.timelineOutFrame }).view as FinalEditVariantView;
  assert.equal(insertedVideo.timeline.clips.length, recoveredVariant.timeline.clips.length, '重新分析后素材可实际插入时间轴');
  const insertedClip = insertedVideo.timeline.clips.find(clip => clip.timelineInFrame === recoveredClip.timelineInFrame)!;
  assert.doesNotThrow(() => workspace.apply({ scope: 'variant', variantId: recoveredVariant.id, expectedRevision: insertedVideo.revision, type: 'replace_clip', clipId: insertedClip.id, videoJobId: externalRecovered.assets[0].videoJobId, sourceFingerprint: externalRecovered.assets[0].fingerprint, sourceInFrame: insertedClip.sourceInFrame, sourceOutFrame: insertedClip.sourceOutFrame }));
  await assert.rejects(workspace.reanalyzeAsset(externalGroup.id, 'external-asset-external-b'), /不属于当前成片/);

  const cue = recovered.subtitleCues[0];
  assert.ok(cue);
  const deleted = workspace.apply({ scope: 'group', groupId: group.id, expectedRevision: recovered.revision, type: 'delete_subtitle_cue', cueId: cue.id }).view;
  const restored = workspace.apply({ scope: 'group', groupId: group.id, expectedRevision: deleted.revision, type: 'restore_subtitle_revision', revision: recovered.revision }).view;
  assert.deepEqual((restored as typeof recovered).subtitleCues, recovered.subtitleCues, '字幕删除可撤销');
  const redone = workspace.apply({ scope: 'group', groupId: group.id, expectedRevision: restored.revision, type: 'restore_subtitle_revision', revision: deleted.revision }).view;
  assert.deepEqual((redone as typeof recovered).subtitleCues, (deleted as typeof recovered).subtitleCues, '字幕删除可重做');
  assert.throws(() => workspace.apply({ scope: 'group', groupId: group.id, expectedRevision: recovered.revision, type: 'restore_subtitle_revision', revision: deleted.revision }), (error: unknown) => error instanceof FinalEditError && error.code === 'revision_conflict');

  // AI 分析失败（但媒体探测和指纹有效）或尚未 AI 分析的素材，进入预览页后应可直接替换和插入时间轴，无需重新分析。
  const failedAssetId = 'manual-failed';
  const failedFile = path.join(storageRoot, 'videos', 'manual-failed.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=size=32x32:rate=24:duration=6', '-an', '-c:v', 'libx264', '-y', failedFile]);
  db.prepare(`INSERT INTO video_jobs (id,projectId,shotSetId,shotId,status,filename,localVideoPath,durationSec)
    VALUES (?,'p1','set-a','s1','succeeded','manual-failed.mp4',?,12)`).run(failedAssetId, failedFile);
  db.prepare(`INSERT INTO final_edit_asset_analysis (videoJobId,shotSetId,fileFingerprint,providerId,model,analyzerVersion,status,mediaJson,generatedJson,updatedAt)
    VALUES (?,'set-a',?,'vision','fixture','2','failed','{}','{}',datetime('now'))`)
    .run(failedAssetId, createHash('sha256').update(fs.readFileSync(failedFile)).digest('hex'));
  const withFailedAsset = workspace.load(group.id);
  const failedAssetView = withFailedAsset.assets.find((asset) => asset.videoJobId === failedAssetId)!;
  assert.equal(failedAssetView.analysisStatus, 'failed');
  assert.ok(failedAssetView.fingerprint && failedAssetView.durationUs > 0, '分析失败的素材仍应保留有效指纹和时长');
  const manualVariant = withFailedAsset.variants[0];
  const manualClip = manualVariant.timeline.clips[0];
  const manualLength = Math.min(manualClip.sourceOutFrame - manualClip.sourceInFrame, 6 * 24);
  const replacedWithFailed = workspace.apply({
    scope: 'variant', variantId: manualVariant.id, expectedRevision: manualVariant.revision,
    type: 'replace_clip', clipId: manualClip.id,
    videoJobId: failedAssetView.videoJobId, sourceFingerprint: failedAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: manualLength,
  }).view as FinalEditVariantView;
  assert.equal(replacedWithFailed.timeline.clips.find((clip) => clip.id === manualClip.id)?.videoJobId, failedAssetView.videoJobId, '分析失败素材可直接替换时间轴片段');
  const clearedForInsert = workspace.apply({
    scope: 'variant', variantId: manualVariant.id, expectedRevision: replacedWithFailed.revision,
    type: 'delete_clip', clipId: manualClip.id,
  }).view as FinalEditVariantView;
  const insertedWithFailed = workspace.apply({
    scope: 'variant', variantId: manualVariant.id, expectedRevision: clearedForInsert.revision,
    type: 'insert_clip', videoJobId: failedAssetView.videoJobId, sourceFingerprint: failedAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: manualLength,
    timelineInFrame: manualClip.timelineInFrame, timelineOutFrame: manualClip.timelineInFrame + manualLength,
  }).view as FinalEditVariantView;
  assert.ok(insertedWithFailed.timeline.clips.some((clip) => clip.videoJobId === failedAssetView.videoJobId && clip.timelineInFrame === manualClip.timelineInFrame), '分析失败素材可直接插入时间轴空缺');

  // 尚未跑过 AI 分析（无 final_edit_asset_analysis 行）的新增模块 4 素材也应直接可用。
  const pendingVideoPath = path.join(storageRoot, 'videos', 'pending-v3.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:size=32x32:rate=24:duration=2', '-an', '-c:v', 'libx264', '-y', pendingVideoPath]);
  db.prepare(`INSERT INTO video_jobs (id, projectId, shotSetId, shotId, status, filename, localVideoPath, durationSec) VALUES ('v-pending', 'p1', 'set-a', 'shot-1', 'succeeded', 'pending-v3.mp4', ?, 6)`).run(pendingVideoPath);
  const originalOpen = fs.openSync;
  const openVideo = mock.method(fs, 'openSync', originalOpen);
  try {
    workspace.listGroups('p1', { shotSetId: 'set-a' });
    workspace.load(group.id);
    assert.ok(openVideo.mock.calls.every(call => call.arguments[0] !== pendingVideoPath),
      'listing groups must not open pending video bytes');
  } finally { openVideo.mock.restore(); }
  const withPendingAsset = workspace.load(group.id);
  const pendingAssetView = withPendingAsset.assets.find((asset) => asset.videoJobId === 'v-pending')!;
  assert.equal(pendingAssetView.analysisStatus, 'pending');
  assert.ok(pendingAssetView.fingerprint && pendingAssetView.durationUs === 6_000_000, '待分析素材应自动提供文件指纹和时长');
  const insertedClipAfterFailed = insertedWithFailed.timeline.clips.find((clip) => clip.timelineInFrame === manualClip.timelineInFrame)!;
  assert.throws(() => workspace.apply({
    scope: 'variant', variantId: manualVariant.id, expectedRevision: insertedWithFailed.revision,
    type: 'replace_clip', clipId: insertedClipAfterFailed.id, videoJobId: 'v-pending', sourceFingerprint: pendingAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 49,
  }), (e: unknown) => e instanceof FinalEditError && e.code === 'source_out_of_range',
  'a requested six seconds cannot authorize frame 49 of a two-second video');
  const replacedWithPending = workspace.apply({
    scope: 'variant', variantId: manualVariant.id, expectedRevision: insertedWithFailed.revision,
    type: 'replace_clip', clipId: insertedClipAfterFailed.id,
    videoJobId: pendingAssetView.videoJobId, sourceFingerprint: pendingAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: Math.min(insertedClipAfterFailed.sourceOutFrame - insertedClipAfterFailed.sourceInFrame, 24),
  }).view as FinalEditVariantView;
  assert.equal(replacedWithPending.timeline.clips.find((clip) => clip.id === insertedClipAfterFailed.id)?.videoJobId, 'v-pending', '待分析素材可直接替换时间轴片段');
  const verifiedClip = replacedWithPending.timeline.clips.find(clip => clip.id === insertedClipAfterFailed.id)!;
  const digest = createHash('sha256').update(fs.readFileSync(pendingVideoPath)).digest('hex');
  assert.equal(verifiedClip.sourceFingerprint, digest, 'persist a renderable SHA even for a previously unhashed selection');
  const usage = db.prepare(`INSERT INTO final_edit_usage (scopeKind,scopeId,projectId,shotSetId,groupId,variantId,assetKind,assetKey,createdAt)
    VALUES ('draft',?,?,?,'other-group','other-variant','video',?,datetime('now'))`);
  for (const [projectId, setId] of [['p1', 'set-b'], ['p2', 'set-a']]) usage.run(`other-${projectId}`, projectId, setId, digest);
  assert.equal(workspace.load(group.id).assets.find(asset => asset.videoJobId === 'v-pending')!.usageCount, 1);

  const otherClip = replacedWithPending.timeline.clips.find(clip => clip.id !== verifiedClip.id)!;
  workspace.apply({
    scope: 'variant', variantId: replacedWithPending.id, expectedRevision: replacedWithPending.revision,
    type: 'replace_clip', clipId: otherClip.id, videoJobId: failedAssetId, sourceFingerprint: failedAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 24,
  });
  const exportGroup = workspace.load(group.id);
  const exportVariant = exportGroup.variants.find(v => v.id === manualVariant.id)!;
  db.prepare(`INSERT INTO final_edit_overlay_bundles (id,groupId,outputPreset,groupRevision,specHash,manifestJson,relativeDir,status,createdAt)
    VALUES ('manual-export',?,'3x4',?,'manual-export','{}','final-edits/test/manual','ready',datetime('now'))`).run(group.id, exportGroup.revision);
  // Freeze a storyboard cover to exercise only timeline source validation here.
  db.prepare('UPDATE final_edit_variants SET coverJson=? WHERE id=?').run(JSON.stringify({
    ...exportVariant.cover, coverKey: 'image:img-s1', kind: 'storyboard_image', sourceKey: null,
  }), exportVariant.id);
  const renderManual = () => workspace.enqueueRender({ groupId: group.id, variantId: exportVariant.id,
    expectedGroupRevision: exportGroup.revision, expectedVariantRevision: exportVariant.revision, overlayBundleId: 'manual-export' });
  const queued = await renderManual();
  const snapshot = JSON.parse((db.prepare('SELECT inputSnapshotJson FROM final_edit_jobs WHERE id=?').get(queued.id) as { inputSnapshotJson: string }).inputSnapshotJson);
  assert.equal(snapshot.sources.find((source: { videoJobId: string }) => source.videoJobId === 'v-pending').fingerprint, digest);
  assert.equal(snapshot.sources.find((source: { videoJobId: string }) => source.videoJobId === failedAssetId).fingerprint, failedAssetView.fingerprint);
  releaseReservedExportTarget(storageRoot, snapshot.exportTarget);

  const overlong = structuredClone(exportVariant.timeline);
  overlong.clips.find(clip => clip.id === verifiedClip.id)!.sourceOutFrame = 49;
  const setTimeline = db.prepare('UPDATE final_edit_variants SET timelineJson=? WHERE id=?');
  setTimeline.run(JSON.stringify(overlong), exportVariant.id);
  try {
    await assert.rejects(renderManual(), (e: unknown) => e instanceof FinalEditError && e.code === 'source_out_of_range',
      'export must recheck stored clip bounds against the actual video stream');
  } finally { setTimeline.run(JSON.stringify(exportVariant.timeline), exportVariant.id); }

  fs.writeFileSync(pendingVideoPath, 'changed video bytes v3');
  await assert.rejects(renderManual(), (e: unknown) => e instanceof FinalEditError && e.code === 'source_fingerprint_mismatch');
  assert.throws(() => workspace.apply({ scope: 'variant', variantId: exportVariant.id, expectedRevision: exportVariant.revision,
    type: 'replace_clip', clipId: verifiedClip.id, videoJobId: 'v-pending', sourceFingerprint: pendingAssetView.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 24 }), (e: unknown) => e instanceof FinalEditError && e.code === 'shot_set_mismatch');

  const unreadable = workspace.load(group.id).assets.find(asset => asset.videoJobId === 'v-pending')!;
  assert.equal(unreadable.durationUs, 6_000_000);
  assert.throws(() => workspace.apply({ scope: 'variant', variantId: exportVariant.id, expectedRevision: exportVariant.revision,
    type: 'replace_clip', clipId: verifiedClip.id, videoJobId: 'v-pending', sourceFingerprint: unreadable.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 24 }), (e: unknown) => e instanceof FinalEditError,
  'positive requested duration must not admit an unreadable file');

  await runFfmpeg(['-f', 'lavfi', '-i', 'color=size=32x32:rate=24:duration=2', '-an', '-c:v', 'libx264', '-y', pendingVideoPath]);
  db.prepare("UPDATE video_jobs SET durationSec=-1 WHERE id='v-pending'").run();
  const summary = await workspace.listGroupsForPreview('p1', { shotSetId: 'set-a', summaryOnly: true });
  assert.deepEqual(summary.groups, []);
  const coldAuto = workspace.load(group.id).assets.find(asset => asset.videoJobId === 'v-pending')!;
  assert.equal(coldAuto.durationUs, 0, 'a synchronous projection never probes cold automatic durations');
  const scopedPreviews = await workspace.listGroupsForPreview('p1', { shotSetId: 'set-a' });
  assert.ok(scopedPreviews.groups.length > 0 && scopedPreviews.groups.every(item =>
    item.shotSetId === 'set-a' && item.assets.find(asset => asset.videoJobId === 'v-pending')?.durationUs === 2_000_000));
  const autoDuration = (await workspace.loadForPreview(group.id)).assets.find(asset => asset.videoJobId === 'v-pending')!;
  assert.equal(autoDuration.durationUs, 2_000_000, 'automatic generation duration must be measured from the video');
  const autoClip = workspace.apply({ scope: 'variant', variantId: exportVariant.id, expectedRevision: exportVariant.revision,
    type: 'replace_clip', clipId: verifiedClip.id, videoJobId: 'v-pending', sourceFingerprint: autoDuration.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 48 }).view as FinalEditVariantView;
  assert.throws(() => workspace.apply({ scope: 'variant', variantId: exportVariant.id, expectedRevision: autoClip.revision,
    type: 'replace_clip', clipId: verifiedClip.id, videoJobId: 'v-pending', sourceFingerprint: autoDuration.fingerprint,
    sourceInFrame: 0, sourceOutFrame: 49 }), (e: unknown) => e instanceof FinalEditError && e.code === 'source_out_of_range');
  db.prepare(`DELETE FROM video_jobs WHERE id='v-pending'`).run();
  db.prepare('DELETE FROM final_edit_asset_analysis WHERE videoJobId=?').run(failedAssetId);
  db.prepare('DELETE FROM video_jobs WHERE id=?').run(failedAssetId);
}

// A film import can contain only fullScript; selection is a creation snapshot,
// not a filter on the editor's current, same-shot-set material library.
const fullTextScript = { version: 2, shotSetId: 'set-a', title: '导入成片', fullScript: '床边这点空间\n也能收得妥妥当当', segments: [] };
db.prepare(`INSERT INTO script_drafts (id, projectId, provider, model, inputSnapshot, outputJson) VALUES ('film-text', 'p1', 'fake', 'fake', '{}', ?)`).run(JSON.stringify(fullTextScript));
await assert.doesNotReject(workspace.preflight({ projectId: 'p1', shotSetId: 'set-a', scriptDraftId: 'film-text', count: 1, outputPreset: '3x4' }));
const libraryDraft = workspace.ensureMixcutDraft({ projectId: 'p1', shotSetId: 'set-a', editedNarrationText: '文案', selectedMaterialKeys: ['module4:v1'], providerId: 'vapi-qwen3-tts', voice: 'Cherry', speed: 1 });
assert.ok(libraryDraft.assets.some(asset => asset.videoJobId === 'v2'), '未选素材仍应自动进入剪辑素材库');
assert.ok(!libraryDraft.assets.some(asset => asset.videoJobId === 'foreign'), '素材库仍按分镜组隔离');
assert.deepEqual(libraryDraft.script.selectedMaterialKeys, ['module4:v1'], '自动发现不能改变生成选择快照');

db.close();
fs.rmSync(root, { recursive: true, force: true });
console.log('final-edit workspace tests passed');
