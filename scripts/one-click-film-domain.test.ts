// 一键成片 01–04：数量/结构契约、卖点来源校验、条目身份与单条重做隔离。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocf-domain-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = dataRoot;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
register('./typescript-extension-loader.mjs', import.meta.url);

const { ONE_CLICK_FILM_MIGRATIONS, ensureOneClickFilmSchemaReady } = await import('../lib/one-click-film/schema.ts');
const {
  parseEntryCount, parseStructurePlan, structureAt, entryCode, parseSoundMode,
  parseModelPreset, parseModelSelection, inferModelFromContext, resolveModelSelection, formatModelLabel,
} = await import('../lib/one-click-film/contract.ts');
const { buildPrompt, retimePromptText, replaceVoiceSection, replaceModelLine } = await import('../lib/one-click-film/prompt.ts');
const { validateConfirmation } = await import('../lib/one-click-film/selling-points.ts');
const {
  applyScriptPlan, confirmAnalysis, confirmEntry, createAnalysisVersion, getEntry,
  getCurrentAnalysis, getLatestFailedAnalysis, getOrCreateRun, listEntries, listScriptRevisions, listSellingPoints,
  markAnalysisFailed, markAnalysisSucceeded, redraftEntry,
  replaceSellingPoints, restoreRetiredScripts, updateEntryDraft,
} = await import('../lib/one-click-film/store.ts');
const { resolveFilmCoverTitleParts, splitFilmCoverTitle } = await import('../lib/one-click-film/packaging-edit.ts');
const v18 = ONE_CLICK_FILM_MIGRATIONS.find(migration => migration.version === 18);
assert.ok(v18, '一键成片迁移流必须包含 v18');
assert.match(v18.sql, /one_click_film_entries ADD COLUMN subtitle TEXT NOT NULL DEFAULT ''/);
assert.match(v18.sql, /one_click_film_script_revisions ADD COLUMN subtitle TEXT NOT NULL DEFAULT ''/);
const v22 = ONE_CLICK_FILM_MIGRATIONS.find(migration => migration.version === 22);
assert.ok(v22, '一键成片迁移流必须包含 v22');
assert.match(v22.sql, /one_click_film_packaging ADD COLUMN soundMode TEXT NOT NULL DEFAULT 'native'/);
assert.match(v22.sql, /UPDATE one_click_film_packaging\s+SET soundMode/);

// ── 契约边界 ──
assert.equal(parseEntryCount(1), 1);
assert.equal(parseEntryCount(12), 12);
for (const bad of [0, 13, 1.5, 'x', null]) {
  assert.throws(() => parseEntryCount(bad), /1-12/, `数量 ${String(bad)} 必须被拒绝`);
}
assert.equal(parseSoundMode('tts'), 'tts');
assert.throws(() => parseSoundMode('voice'), /配音方式/);
assert.equal(entryCode(1), 'F01');
assert.equal(entryCode(12), 'F12');

// ── 封面主副标题：旧单字段按标点拆行，手改草稿保持原样 ──
assert.deepEqual(splitFilmCoverTitle('下班后的放松角落：每天十分钟就够'), {
  title: '下班后的放松角落', subtitle: '每天十分钟就够',
});
assert.deepEqual(splitFilmCoverTitle('卧室焕新\n给自己一个松弛的角落'), {
  title: '卧室焕新', subtitle: '给自己一个松弛的角落',
});
assert.deepEqual(splitFilmCoverTitle('柔软承托｜久坐也不累'), {
  title: '柔软承托', subtitle: '久坐也不累',
});
assert.deepEqual(splitFilmCoverTitle('小而稳——儿童房里的安心选择'), {
  title: '小而稳', subtitle: '儿童房里的安心选择',
});
assert.deepEqual(splitFilmCoverTitle('一坐就放松，卧室里的私人角落'), {
  title: '一坐就放松', subtitle: '卧室里的私人角落',
});
assert.deepEqual(splitFilmCoverTitle('下班回家 给自己留十分钟'), {
  title: '下班回家', subtitle: '给自己留十分钟',
});
assert.deepEqual(splitFilmCoverTitle('好：'), { title: '好：', subtitle: '' });
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '新脚本主标题', subtitle: '新脚本副标题' },
), { title: '新脚本主标题', subtitle: '新脚本副标题' });
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '手改主标题', subtitle: '' },
  { title: '已保存主标题', options: { coverText: { subtitle: '已保存副标题' } } },
), { title: '已保存主标题', subtitle: '已保存副标题' });
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '下班后的放松角落：每天十分钟就够', subtitle: '' },
  { title: '下班后的放松角落', options: { coverText: { subtitle: '' } } },
), { title: '下班后的放松角落', subtitle: '每天十分钟就够' },
'旧自动稿的空副标题不得误判为人工清空，仍按标点拆行');
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '主标题：副标题', subtitle: '' },
  { title: 'F01', options: {} },
), { title: '主标题', subtitle: '副标题' },
'代码兜底标题不得误判为人工主标题');
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '新脚本主标题', subtitle: '新脚本副标题' },
  { title: '人工主标题', options: { coverTextMode: 'manual', coverText: { subtitle: '' } } },
), { title: '人工主标题', subtitle: '' },
'显式人工稿保留空副标题，不得自动回填');
assert.deepEqual(resolveFilmCoverTitleParts(
  { code: 'F01', title: '主标题：自动副标题' },
  { title: '主标题', options: { coverText: { subtitle: '人工副标题' } } },
), { title: '主标题', subtitle: '人工副标题' },
'确实改过副标题的旧稿仍按人工稿保留');
const { normalizeFilmScriptTitleFields } = await import('../lib/one-click-film/script-generation.ts');
const { listPackaging, updatePackagingDraft } = await import('../lib/one-click-film/packaging.ts');
assert.deepEqual(
  normalizeFilmScriptTitleFields('下班后的放松角落\n每天十分钟就够', '', '卧室里的松弛感'),
  { title: '下班后的放松角落', subtitle: '每天十分钟就够' },
);
assert.deepEqual(
  normalizeFilmScriptTitleFields('给孩子的安心角落', '柔软承托，久坐也不累', '卧室里的松弛感'),
  { title: '给孩子的安心角落', subtitle: '柔软承托，久坐也不累' },
);
assert.deepEqual(
  normalizeFilmScriptTitleFields('给孩子的安心角落', '', '柔软承托'),
  { title: '给孩子的安心角落', subtitle: '柔软承托' },
);

const auto = parseStructurePlan({ mode: 'auto' });
assert.deepEqual([0, 1, 2, 3].map((index) => structureAt(auto, index)), ['scene', 'result', 'problem', 'scene']);
const batch = parseStructurePlan({ mode: 'batch', structure: 'problem' });
assert.deepEqual([0, 1].map((index) => structureAt(batch, index)), ['problem', 'problem']);
const individual = parseStructurePlan({ mode: 'individual', choices: ['scene', 'auto', 'problem'] });
assert.deepEqual([0, 1, 2].map((index) => structureAt(individual, index)), ['scene', 'result', 'problem']);

// ── 出镜人物契约与自动识别 ──
assert.equal(parseModelPreset(undefined), 'auto');
assert.equal(parseModelPreset('child'), 'child');
assert.throws(() => parseModelPreset('alien'), /出镜人物/);
assert.throws(() => parseModelSelection('custom', '   '), /出镜人物描述/);
assert.deepEqual(parseModelSelection('custom', ' 5岁小女孩，穿米色家居服 '), {
  preset: 'custom',
  custom: '5岁小女孩，穿米色家居服',
});
assert.equal(inferModelFromContext({ product: '米氏家居儿童小沙发' }), 'child');
assert.equal(inferModelFromContext({ product: '小沙发', points: ['适合亲子阅读陪读'] }), 'parent_child');
assert.equal(inferModelFromContext({ suggestedModel: 'adult_male', product: '儿童沙发' }), 'adult_male');
assert.deepEqual(
  resolveModelSelection({ preset: 'auto' }, { product: '儿童小沙发' }),
  { preset: 'child', custom: '' },
);
assert.deepEqual(
  resolveModelSelection({ preset: 'adult_female' }, { suggestedModel: 'child', product: '儿童小沙发' }),
  { preset: 'adult_female', custom: '' },
);
assert.equal(formatModelLabel({ preset: 'auto' }, 'child'), '自动匹配（儿童）');
assert.equal(formatModelLabel({ preset: 'custom', custom: '4岁小男孩' }), '4岁小男孩');

// ── 卖点来源校验 ──
assert.throws(
  () => validateConfirmation({ productName: '云朵床', points: [{ text: '面料亲肤', selected: true, sourceImageId: null, evidenceRefs: [] }] }),
  /缺少来源/,
  '勾选但无来源的卖点必须拒绝',
);
assert.throws(
  () => validateConfirmation({ productName: '  ', points: [] }),
  /产品名称/,
);
const confirmedContent = validateConfirmation({
  productName: '云朵床',
  points: [
    { text: '卧室放松体验', selected: true, sourceImageId: 'img-1', evidenceRefs: [] },
    { text: '面料触感', selected: false, sourceImageId: 'img-1', evidenceRefs: [] },
  ],
});
assert.deepEqual(confirmedContent, { productName: '云朵床', points: ['卧室放松体验'] });

// ── 提示词：时间码覆盖正文、声音段可独立替换 ──
const promptText = buildPrompt({
  subject: { product: '云朵床', appearance: '卧室，软包靠背', points: ['卧室放松体验'], genre: '淘系种草' },
  structure: 'scene', sound: 'native', title: '下班后，用上云朵床的那一刻',
  angle: '日常场景 → 使用体验', story: '人物走近床边坐下。',
  narration: '我给自己留了几分钟。我用上云朵床，试了试。', durationSec: 15, aspectRatio: '3:4',
});
assert.match(promptText, /【15 秒 · 淘系种草 · 3:4 画幅】/);
assert.match(promptText, /【分镜 · 6 镜】/);
assert.match(promptText, /镜1｜0\.0–/);
assert.match(promptText, /【配音安排】/);
assert.doesNotMatch(promptText, /15\.0–15\.0s/);

const retimed = retimePromptText(promptText, 15, 12);
assert.match(retimed, /【12 秒 ·/);
assert.match(retimed, /镜1｜0\.0–/);
const silent = replaceVoiceSection(retimed, { sound: 'none', narration: '', durationSec: 12 });
assert.match(silent, /【声音要求】/);
assert.doesNotMatch(silent, /【配音安排】/);
assert.match(silent, /【分镜 · 6 镜】/, '换声音方式不得重写分镜');

const childPrompt = buildPrompt({
  subject: {
    product: '儿童小沙发',
    appearance: '客厅儿童角，米白色皮面',
    points: ['皮面耐折约五万次'],
    genre: '淘系种草',
    model: { preset: 'child', custom: '' },
  },
  structure: 'scene', sound: 'native', title: '家里总怕沙发掉皮',
  angle: '日常场景 → 使用体验', story: '小朋友坐上小沙发翻看绘本。',
  narration: '给娃买的小沙发，皮面很耐折。', durationSec: 15, aspectRatio: '3:4',
});
assert.match(childPrompt, /人物：同一位约 4–7 岁儿童（小朋友）/);
assert.match(childPrompt, /小朋友走进客厅儿童角/);

const productOnlyPrompt = buildPrompt({
  subject: {
    product: '米白色小沙发',
    appearance: '客厅一角',
    points: ['皮面细腻'],
    genre: '淘系种草',
    model: { preset: 'none', custom: '' },
  },
  structure: 'scene', sound: 'native', title: '质感细节',
  angle: '纯产品展示', story: '环绕展示皮面纹理。',
  narration: '看这个皮面纹理很细腻。', durationSec: 15, aspectRatio: '3:4',
});
assert.match(productOnlyPrompt, /人物：无出镜人物/);
assert.doesNotMatch(productOnlyPrompt, /人物走进/);

const replacedCustomPrompt = replaceModelLine(childPrompt, { preset: 'custom', custom: '5岁穿米色家居服的小女孩' });
assert.match(replacedCustomPrompt, /人物：5岁穿米色家居服的小女孩/);

// ── 数据库与条目身份 ──
// 共享升级 gate 会为迁移创建已验证备份，内存库无法备份，因此用临时文件库。
const dbPath = path.join(dataRoot, 'workbench.db');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    providerId TEXT NOT NULL DEFAULT 'p', model TEXT NOT NULL DEFAULT 'm', prompt TEXT NOT NULL DEFAULT '',
    storeCode TEXT NOT NULL DEFAULT '', productCode TEXT NOT NULL DEFAULT '',
    productSubmodel TEXT NOT NULL DEFAULT '', productionType TEXT NOT NULL DEFAULT '',
    editorName TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO projects (id, name) VALUES ('proj-1', '20261120-X店-XQ9A-AI种草-紫菜卷');
`);
const backupRoot = path.join(dataRoot, 'data', 'backups', 'schema-upgrades');
const initialSchema = await ensureOneClickFilmSchemaReady({ db, backupRoot });
assert.equal(initialSchema.state, 'ready');
assert.ok(initialSchema.appliedVersions.includes(18), '新建数据库必须应用 v18');
assert.ok(initialSchema.appliedVersions.includes(22), '新建数据库必须应用 v22');
for (const table of ['one_click_film_entries', 'one_click_film_script_revisions']) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    cid: number; name: string; type: string; notnull: number; dflt_value: string; pk: number;
  }>;
  const subtitle = columns.find(column => column.name === 'subtitle');
  assert.ok(subtitle);
  assert.equal(subtitle.type, 'TEXT');
  assert.equal(subtitle.notnull, 1);
  assert.equal(subtitle.dflt_value, "''");
}
const packagingSoundMode = db.prepare(`PRAGMA table_info(one_click_film_packaging)`).all() as Array<{
  name: string; type: string; notnull: number; dflt_value: string;
}>;
const soundMode = packagingSoundMode.find(column => column.name === 'soundMode');
assert.ok(soundMode, '新建数据库的包装记录必须带配音方式');
assert.equal(soundMode.type, 'TEXT');
assert.equal(soundMode.notnull, 1);
assert.equal(soundMode.dflt_value, "'native'");

const legacyDb = new Database(path.join(dataRoot, 'legacy-upgrade.db'));
legacyDb.pragma('foreign_keys = ON');
legacyDb.exec(`
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')),
    providerId TEXT NOT NULL DEFAULT 'p', model TEXT NOT NULL DEFAULT 'm', prompt TEXT NOT NULL DEFAULT '',
    storeCode TEXT NOT NULL DEFAULT '', productCode TEXT NOT NULL DEFAULT '',
    productSubmodel TEXT NOT NULL DEFAULT '', productionType TEXT NOT NULL DEFAULT '',
    editorName TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO projects (id, name) VALUES ('legacy-proj', '旧版项目');
  CREATE TABLE one_click_film_schema_migrations (version INTEGER PRIMARY KEY, appliedAt TEXT NOT NULL);
`);
for (const migration of ONE_CLICK_FILM_MIGRATIONS.filter(item => item.version <= 15)) {
  legacyDb.exec(migration.sql);
  legacyDb.prepare("INSERT INTO one_click_film_schema_migrations VALUES (?, datetime('now'))").run(migration.version);
}
legacyDb.exec(`
  INSERT INTO one_click_film_runs (id, projectId, createdAt, updatedAt)
    VALUES ('legacy-run', 'legacy-proj', datetime('now'), datetime('now'));
  INSERT INTO one_click_film_analyses
    (id, runId, projectId, versionNumber, sourceFingerprint, status, createdAt, updatedAt)
    VALUES
      ('legacy-first', 'legacy-run', 'legacy-proj', 1, 'a', 'succeeded', datetime('now'), datetime('now')),
      ('legacy-analysis', 'legacy-run', 'legacy-proj', 2, 'b', 'succeeded', datetime('now'), datetime('now')),
      ('legacy-failed', 'legacy-run', 'legacy-proj', 3, 'c', 'failed', datetime('now'), datetime('now'));
  UPDATE one_click_film_runs SET currentAnalysisId = 'legacy-failed' WHERE id = 'legacy-run';
  INSERT INTO one_click_film_entries
    (id, runId, projectId, ordinal, code, structure, soundMode, analysisId, createdAt, updatedAt)
    VALUES
      ('legacy-f01', 'legacy-run', 'legacy-proj', 1, 'F01', 'scene', 'native', 'legacy-analysis', datetime('now'), datetime('now')),
      ('legacy-f02', 'legacy-run', 'legacy-proj', 2, 'F02', 'problem', 'none', 'legacy-analysis', datetime('now'), datetime('now'));
  INSERT INTO one_click_film_packaging
    (id, runId, entryId, entryCode, status, optionsJson, relativePath, createdAt, updatedAt)
    VALUES
      ('legacy-p01', 'legacy-run', 'legacy-f01', 'F01', 'ready', '{"cover":true}', 'old.mp4', datetime('now'), datetime('now')),
      ('legacy-p02', 'legacy-run', 'legacy-f02', 'F02', 'ready', '{"cover":false,"decoration":false}', 'old.mp4', datetime('now'), datetime('now'));
`);
const legacyCover = legacyDb.prepare(`INSERT INTO one_click_film_cover_assets
  (id,runId,projectId,entryId,entryCode,status,requestKey,requestHash,providerId,model,referenceImagesJson,
    prompt,requestedSize,providerFingerprint,remoteId,errorCode,operationId,createdAt,updatedAt)
  VALUES (?, 'legacy-run', 'legacy-proj', 'legacy-f01', 'F01', 'failed', ?,'hash','p','m','[]','','1024x1024','fp',?,?,?,datetime('now'),datetime('now'))`);
for (const [id, remoteId, reason, operationId] of [
  ['timed-out', 'opaque/id', 'poll_timeout', null],
  ['rejected', null, 'policy', null],
  ['unconfirmed-team', null, 'submission_unknown', 'team-operation'],
  ['unconfirmed-local', null, 'submission_unknown', null],
]) {
  legacyCover.run(id, id, remoteId, reason, operationId);
}
const legacyReady = await ensureOneClickFilmSchemaReady({ db: legacyDb, backupRoot });
assert.equal(legacyReady.state, 'ready');
assert.ok(legacyReady.appliedVersions.includes(20));
const repairedRun = getOrCreateRun(legacyDb, 'legacy-proj');
assert.equal(repairedRun.currentAnalysisId, 'legacy-analysis');
assert.equal(getLatestFailedAnalysis(legacyDb, repairedRun.id)?.id, 'legacy-failed');
assert.equal(confirmAnalysis(legacyDb, { analysisId: 'legacy-analysis', productName: '旧版产品', points: [] }).id, 'legacy-analysis');
assert.ok(listEntries(legacyDb, repairedRun.id).every(entry => entry.analysisId === repairedRun.currentAnalysisId));
const migratedPackaging = legacyDb.prepare('SELECT status,revision FROM one_click_film_packaging WHERE entryCode=?');
assert.deepEqual(migratedPackaging.get('F01'), { status: 'pending', revision: 2 });
assert.deepEqual(migratedPackaging.get('F02'), { status: 'ready', revision: 1 });
assert.deepEqual(
  legacyDb.prepare('SELECT entryCode,soundMode FROM one_click_film_packaging ORDER BY entryCode').all(),
  [{ entryCode: 'F01', soundMode: 'native' }, { entryCode: 'F02', soundMode: 'none' }],
  '旧包装记录升级时按条目配音方式回填',
);
const migratedCover = legacyDb.prepare('SELECT status, remoteId, nextAttemptAt FROM one_click_film_cover_assets WHERE id=?');
assert.deepEqual(migratedCover.get('rejected'), { status: 'failed', remoteId: null, nextAttemptAt: null });
const timedOut = migratedCover.get('timed-out') as { status: string; remoteId: string; nextAttemptAt: string };
assert.equal(timedOut.status, 'running');
assert.equal(timedOut.remoteId, 'opaque/id');
assert.ok(Date.parse(timedOut.nextAttemptAt) <= Date.now());
const unconfirmed = migratedCover.get('unconfirmed-team') as { status: string; nextAttemptAt: string };
assert.equal(unconfirmed.status, 'running');
assert.ok(Date.parse(unconfirmed.nextAttemptAt) <= Date.now());
assert.deepEqual(migratedCover.get('unconfirmed-local'), { status: 'failed', remoteId: null, nextAttemptAt: null });
const legacySubtitle = legacyDb.prepare(`PRAGMA table_info(one_click_film_entries)`).all() as Array<{ name: string }>;
assert.ok(legacySubtitle.some(column => column.name === 'subtitle'), '旧库升级后条目表带 subtitle');
legacyDb.close();

const run = getOrCreateRun(db, 'proj-1');
assert.equal(getOrCreateRun(db, 'proj-1').id, run.id, '同一项目复用同一个 run');

// ── 分析版本：运行/失败不顶掉最后成功版本，可选部分素材 ──
db.prepare("INSERT INTO projects (id, name) VALUES ('proj-versioning', '分析版本测试')").run();
const versionRun = getOrCreateRun(db, 'proj-versioning');
const readVersionRun = () => getOrCreateRun(db, 'proj-versioning');
const analysisV1 = createAnalysisVersion(db, {
  run: versionRun, sourceImageIds: ['img-1', 'img-2'], status: 'running',
});
assert.equal(getCurrentAnalysis(db, readVersionRun()), null, '新分析运行中不得提前成为当前版本');
markAnalysisSucceeded(db, {
  analysisId: analysisV1.id, productName: '云朵床', appearance: '卧室', sceneClues: '卧室',
  providerId: 'vision', model: 'vision-model', raw: {}, points: [],
});
assert.equal(getCurrentAnalysis(db, readVersionRun())?.id, analysisV1.id, '分析成功后才推进当前版本');
createAnalysisVersion(db, { run: versionRun, sourceImageIds: ['img-2'] });
assert.equal(getCurrentAnalysis(db, readVersionRun())?.id, analysisV1.id, '旧调用默认创建的排队版本不能取代成功版本');

const analysisV2 = createAnalysisVersion(db, {
  run: versionRun, sourceImageIds: ['img-2'], status: 'running',
});
assert.equal(getCurrentAnalysis(db, readVersionRun())?.id, analysisV1.id, '重新分析运行中仍保留上次成功版本');
markAnalysisFailed(db, { analysisId: analysisV2.id, code: 'analysis_failed', message: '上游内容审核拒绝' });
assert.equal(getCurrentAnalysis(db, readVersionRun())?.id, analysisV1.id, '重新分析失败不得顶掉上次成功版本');
assert.equal(getLatestFailedAnalysis(db, versionRun.id)?.id, analysisV2.id, '保留最近一次失败记录供界面提示');
assert.deepEqual(analysisV2.sourceImageIds, ['img-2'], '只分析本次勾选的部分素材');

const analysisV3 = createAnalysisVersion(db, {
  run: versionRun, sourceImageIds: ['img-2'], status: 'running',
});
markAnalysisSucceeded(db, {
  analysisId: analysisV3.id, productName: '云朵床', appearance: '卧室', sceneClues: '卧室',
  providerId: 'vision', model: 'vision-model', raw: {}, points: [],
});
assert.equal(getCurrentAnalysis(db, readVersionRun())?.id, analysisV3.id, '新的成功版本完成后才切换');
assert.equal(getLatestFailedAnalysis(db, versionRun.id)?.id, analysisV2.id, '成功重试后仍可展示最近失败记录');

const analysis = createAnalysisVersion(db, {
  run, sourceImageIds: ['img-1', 'img-2'], status: 'running',
});
markAnalysisSucceeded(db, {
  analysisId: analysis.id,
  productName: '云朵床',
  appearance: '卧室，软包靠背，正面与斜侧面',
  sceneClues: '卧室',
  providerId: 'vision',
  model: 'vision-model',
  raw: {},
  points: [
    {
      text: '卧室放松体验', originalText: '卧室放松体验', sourceImageId: 'img-1', sourceLabel: '场景图',
      evidenceRefs: [{ imageId: 'img-1', label: '场景图' }], kind: 'usage', selected: true,
    },
    {
      text: '面料触感细节', originalText: '面料触感细节', sourceImageId: 'img-2', sourceLabel: '详情页',
      evidenceRefs: [{ imageId: 'img-2', label: '详情页', locator: 'tile_1' }], kind: 'claim', selected: true,
    },
  ],
});
confirmAnalysis(db, { analysisId: analysis.id, productName: '云朵床', points: listSellingPoints(db, analysis.id) });

const applied = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'individual', choices: ['scene', 'problem'] }, soundMode: 'native' },
});
assert.deepEqual(applied.added, ['F01', 'F02']);
assert.deepEqual(applied.entries.map((entry) => entry.code), ['F01', 'F02']);
assert.deepEqual(applied.entries.map((entry) => entry.structure), ['scene', 'problem']);
assert.ok(applied.entries.every((entry) => entry.sellingPointsSnapshot.length === 2));
assert.ok(applied.entries.every((entry) => entry.title && entry.subtitle && entry.title !== entry.subtitle),
  '确定性兜底脚本必须分开输出主标题与副标题');
const packagingInsert = db.prepare(`INSERT INTO one_click_film_packaging
  (id,runId,entryId,entryCode,status,optionsJson,title,createdAt,updatedAt)
  VALUES (?,?,?,?,'pending',?,?,datetime('now'),datetime('now'))`);
db.exec(`CREATE TABLE video_jobs (
  id TEXT PRIMARY KEY, localVideoPath TEXT, filmGenerationStage TEXT, status TEXT
)`);
updateEntryDraft(db, { run, code: 'F01', title: '一坐就放松，卧室里的私人角落', subtitle: '' });
packagingInsert.run('pack-cover-map', run.id, applied.entries[0].id, 'F01', '{"titleMode":"auto"}', '一坐就放松，卧室里的私人角落');
let mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.soundMode, 'native');
assert.equal(mappedPackaging.title, '一坐就放松，卧室里的私人角落');
assert.equal(mappedPackaging.options.coverText?.subtitle, '', '脚本中明确清空的副标题必须保留');
// A pre-upgrade single-field draft still splits on punctuation.
db.prepare('UPDATE one_click_film_entries SET subtitleExplicit=0 WHERE id=?').run(applied.entries[0].id);
updateEntryDraft(db, { run, code: 'F01', subtitle: '', narration: '只改口播，保留旧封面自动拆分。' });
mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.title, '一坐就放松');
assert.equal(mappedPackaging.options.coverText?.subtitle, '卧室里的私人角落');
updateEntryDraft(db, { run, code: 'F01', subtitle: '', subtitleEdited: true });
assert.equal(listPackaging(db, run)[0]?.options.coverText?.subtitle, '');
db.prepare('UPDATE one_click_film_packaging SET title=?, optionsJson=? WHERE id=?').run(
  '人工主标题', JSON.stringify({ titleMode: 'auto', coverText: { subtitle: '人工副标题' }, coverTextMode: 'manual' }),
  'pack-cover-map',
);
mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.title, '人工主标题', '人工草稿主标题不被旧稿拆行覆盖');
assert.equal(mappedPackaging.options.coverText?.subtitle, '人工副标题', '人工草稿副标题不被旧稿拆行覆盖');
updateEntryDraft(db, { run, code: 'F01', title: '新脚本主标题', subtitle: '新脚本副标题' });
mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.title, '人工主标题', '脚本更新也不能覆盖人工草稿主标题');
assert.equal(mappedPackaging.options.coverText?.subtitle, '人工副标题', '脚本更新也不能覆盖人工草稿副标题');
db.prepare('UPDATE one_click_film_packaging SET optionsJson=? WHERE id=?').run(
  JSON.stringify({ titleMode: 'auto', coverText: { subtitle: '' }, coverTextMode: 'manual' }),
  'pack-cover-map',
);
mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.options.coverText?.subtitle, '', '人工清空副标题后不得用脚本副标题回填');
db.prepare('UPDATE one_click_film_packaging SET title=?, optionsJson=? WHERE id=?').run(
  '新脚本主标题', '{"titleMode":"auto"}', 'pack-cover-map',
);
mappedPackaging = listPackaging(db, run).find(record => record.entryCode === 'F01')!;
assert.equal(mappedPackaging.title, '新脚本主标题');
assert.equal(mappedPackaging.options.coverText?.subtitle, '新脚本副标题');
db.prepare('UPDATE one_click_film_entries SET soundMode=? WHERE id=?').run('none', applied.entries[1].id);
packagingInsert.run('pack-no-voice', run.id, applied.entries[1].id, 'F02', '{}', '不配音成片');
assert.equal(listPackaging(db, run).find(record => record.entryCode === 'F02')?.soundMode, 'none',
  '包装记录必须向编辑器暴露当前配音方式');
const updatedNoVoice = updatePackagingDraft(db, {
  run, entryCode: 'F02', options: { subtitles: true },
}).find(record => record.entryCode === 'F02')!;
assert.equal(updatedNoVoice.soundMode, 'none');
assert.equal(db.prepare(`SELECT soundMode FROM one_click_film_packaging WHERE entryCode='F02'`).pluck().get(), 'none');

const second = await ensureOneClickFilmSchemaReady({ db, backupRoot });
assert.equal(second.state, 'current', '重复执行迁移必须幂等');

// 手改并确认 F01，只重做 F02。
const f01Before = getEntry(db, run.id, 'F01');
const f01HandEdited = updateEntryDraft(db, {
  run, code: 'F01',
  title: '手改封面主标题',
  subtitle: '手改封面副标题',
  outline: '手改大纲：下班回家先坐一会儿',
  narration: '手改口播：我把手机放到一边，在床边坐了一会儿。',
});
assert.equal(f01HandEdited.title, '手改封面主标题');
assert.equal(f01HandEdited.subtitle, '手改封面副标题');
const f01Confirmed = confirmEntry(db, { run, code: 'F01' });
assert.equal(f01Confirmed.status, 'confirmed');
assert.ok(f01Confirmed.scriptConfirmedAt, '确认时写入确认记录');
assert.equal((JSON.parse(db.prepare('SELECT scriptConfirmedJson FROM one_click_film_entries WHERE id = ?')
  .pluck().get(f01Before.id) as string) as { subtitle: string }).subtitle, '手改封面副标题', '确认快照保存副标题');
const f01Revisions = db.prepare(`SELECT COUNT(*) AS n FROM one_click_film_script_revisions WHERE entryId = ?`)
  .get(f01Before.id) as { n: number };
assert.ok(f01Revisions.n >= 1, '确认时写入脚本修订历史');
assert.equal(listScriptRevisions(db, run.id, 'F01')[0]!.subtitle, '手改封面副标题', '历史稿件保存副标题');

const f02Before = getEntry(db, run.id, 'F02');
const f02Edited = updateEntryDraft(db, {
  run, code: 'F02', title: '未确认主标题', subtitle: '未确认副标题', outline: '未确认的手改大纲',
});
const f02Redrafted = redraftEntry(db, { run, code: 'F02' });
const history = listScriptRevisions(db, run.id, 'F02');
assert.deepEqual(history.map(record => record.outline), [f02Redrafted.outline, f02Edited.outline, f02Before.outline]);
assert.equal(history[1]!.subtitle, '未确认副标题');
assert.ok(f02Redrafted.subtitle, '单条重做继续输出副标题');
assert.deepEqual(listScriptRevisions(db, 'another-run', 'F02'), []);
assert.equal(f02Redrafted.status, 'pending', '重做后回到待确认');
assert.equal(f02Redrafted.structure, 'problem', '重做沿用原结构');
assert.deepEqual(f02Redrafted.sellingPointsSnapshot, f02Before.sellingPointsSnapshot, '重做沿用已选卖点');
assert.notEqual(f02Redrafted.narration, f02Before.narration, '重做产生可区分的新稿');
assert.equal(f02Redrafted.scriptRevision, f02Before.scriptRevision + 1);

const f01After = getEntry(db, run.id, 'F01');
assert.equal(f01After.id, f01Before.id, 'F01 条目标识不变');
assert.equal(f01After.outline, f01HandEdited.outline, 'F01 手改全文逐字保留');
assert.equal(f01After.scriptConfirmedAt, f01Confirmed.scriptConfirmedAt, 'F01 确认记录不变');

// 减少数量只删尾部，F01 身份与内容保留。
const reduced = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 1, plan: { mode: 'auto' }, soundMode: 'native' },
});
assert.deepEqual(reduced.removed, ['F02']);
assert.deepEqual(listEntries(db, run.id, 'retired').map(entry => entry.id), [f02Before.id]);
assert.equal(listEntries(db, run.id, 'all')[1]?.promptText, f02Redrafted.promptText);
const { generatePlanCopies } = await import('../lib/one-click-film/script-generation.ts');
const reusable = await generatePlanCopies(db, {
  run, analysis: { ...analysis, confirmedProductName: '云朵床' }, points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'individual', choices: ['auto', 'problem'] }, soundMode: 'native' },
});
assert.equal(reusable.size, 0, '按原结构加回条目不重新调用模型');

// F01 的 DeepSeek 回执把完整脚本放在 output 中；同批 F02 可直接返回脚本字段。
const { getDb, closeDb } = await import('../lib/db.ts');
const { seedScriptProviders } = await import('../lib/seed.ts');
seedScriptProviders();
getDb().prepare(`UPDATE script_providers SET apiStyle = 'openai-compatible', executionScope = 'external',
  apiKey = 'fixture', baseUrl = 'https://script.test', model = 'fixture-model' WHERE id = 'gpt'`).run();
const scriptInput = {
  run, analysis: { ...analysis, providerId: 'gpt', confirmedProductName: '脚本解析测试产品' },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'auto' }, soundMode: 'native' },
};
const shots = Array.from({ length: 6 }, (_, index) => `中景｜侧跟｜动作 ${index + 1}`);
const scriptFields = { title: '主标题', subtitle: '副标题', angle: '日常使用', outline: '进门后试坐', narration: '回家先坐下。', shots };
const originalFetch = globalThis.fetch;
try {
  const replies = [{ output: scriptFields }, { ...scriptFields, narration: '靠背轻轻托住肩膀。' },
    { output: { ...scriptFields, shots: shots.slice(0, 5) } }];
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://script.test/v1/chat/completions');
    assert.ok(replies.length, '每条有效回执只调用一次模型');
    return Response.json({ choices: [{ message: { content: JSON.stringify(replies.shift()) } }] });
  };
  const copies = await generatePlanCopies(db, scriptInput);
  assert.deepEqual(copies.get(1), { title: '主标题', subtitle: '副标题', angle: '日常使用', story: '进门后试坐',
    narration: scriptFields.narration, directions: shots });
  assert.equal(copies.get(2)?.narration, '靠背轻轻托住肩膀。');
  await assert.rejects(generatePlanCopies(db, scriptInput), /F01.*完整分镜/, '包装在 output 内的脚本仍须至少六镜');
  assert.equal(replies.length, 0);
} finally {
  globalThis.fetch = originalFetch;
  closeDb();
}

assert.deepEqual(reduced.kept, ['F01']);
assert.equal(getEntry(db, run.id, 'F01').id, f01Before.id);
assert.equal(getEntry(db, run.id, 'F01').outline, f01HandEdited.outline);

// Restore the original per-entry structure even when the active batch now uses auto.
const originalBatch = restoreRetiredScripts(db, run, 'F02');
assert.deepEqual(originalBatch[1], f02Redrafted);
assert.equal(originalBatch[0]!.scriptConfirmedAt, f01Confirmed.scriptConfirmedAt);
assert.deepEqual(restoreRetiredScripts(db, run, 'F02'), originalBatch);
applyScriptPlan(db, { run, analysis: { ...analysis, confirmedProductName: '云朵床' }, points: listSellingPoints(db, analysis.id),
  plan: { count: 1, plan: { mode: 'auto' }, soundMode: 'native' } });

// 再增回两条：新条目结构按自动搭配，F01 仍不动。
const restored = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'auto' }, soundMode: 'native' },
});
assert.deepEqual(restored.added, ['F02']);
assert.deepEqual(restored.kept, ['F01']);
assert.equal(restored.entries[1]!.structure, 'result');
assert.equal(restored.entries[1]!.id, f02Before.id);
assert.equal(restored.entries[1]!.scriptRevision, f02Redrafted.scriptRevision + 1);
assert.ok(listScriptRevisions(db, run.id, 'F02').some(record => record.promptText === f02Redrafted.promptText));

// 改整批结构：只重写结构变化的条目。F01 本来就是「场景体验」，整批也设为场景体验时保留。
const structureChange = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'batch', structure: 'scene' }, soundMode: 'native' },
});
assert.deepEqual(structureChange.kept, ['F01'], '结构未变的条目保留');
assert.deepEqual(structureChange.rewritten, ['F02'], '只重写结构变化的条目');
assert.equal(structureChange.entries[1]!.structure, 'scene');

// 换声音方式：只替换声音段，手改分镜与叙事保留。
const beforeSound = getEntry(db, run.id, 'F01');
applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'batch', structure: 'scene' }, soundMode: 'none' },
});
const afterSound = getEntry(db, run.id, 'F01');
assert.equal(afterSound.soundMode, 'none');
assert.equal(afterSound.status, 'pending', '换声音后回到待确认');
assert.match(afterSound.promptText, /【声音要求】/);
assert.match(afterSound.promptText, /【分镜 · 6 镜】/);
assert.equal(afterSound.outline, beforeSound.outline, '换声音不得重写大纲');

// 卖点改写落库，确认时使用改写后的文字。
const points = listSellingPoints(db, analysis.id);
points[0] = { ...points[0]!, text: '卧室里的放松片刻', edited: true };
replaceSellingPoints(db, analysis.id, points);
assert.equal(listSellingPoints(db, analysis.id)[0]!.text, '卧室里的放松片刻');

// 出镜人物：整批设置、逐条覆盖与保留单条设置。
const batchChild = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'batch', structure: 'scene' }, soundMode: 'none', modelPreset: 'child' },
});
assert.deepEqual(batchChild.rewritten, ['F01', 'F02']);
assert.equal(batchChild.entries[0]!.modelPreset, 'child');
assert.match(batchChild.entries[0]!.promptText, /人物：同一位约 4–7 岁儿童（小朋友）/);

// 仅给 F02 单独换为自定义人物重做，F01 不受影响。
const f02Custom = redraftEntry(db, {
  run,
  code: 'F02',
  model: { preset: 'custom', custom: '年轻妈妈和4岁宝宝' },
});
assert.equal(f02Custom.modelPreset, 'custom');
assert.equal(f02Custom.modelCustom, '年轻妈妈和4岁宝宝');
assert.equal(f02Custom.modelSource, 'individual');
assert.match(f02Custom.promptText, /人物：年轻妈妈和4岁宝宝/);
assert.equal(getEntry(db, run.id, 'F01').modelPreset, 'child');

// 新增第 3 条并保持单条覆盖：F02 保持自定义，F01 保留儿童，F03 跟随整批儿童。
const expandedKeepIndividual = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: {
    count: 3,
    plan: { mode: 'batch', structure: 'scene' },
    soundMode: 'none',
    modelPreset: 'child',
    preserveIndividualModel: true,
  },
});
assert.deepEqual(expandedKeepIndividual.kept, ['F01', 'F02']);
assert.deepEqual(expandedKeepIndividual.added, ['F03']);
assert.equal(getEntry(db, run.id, 'F02').modelPreset, 'custom');
assert.equal(getEntry(db, run.id, 'F03').modelPreset, 'child');

// 单条保存草稿切人物时，自动同步提示词中的「人物：」行。
const f03Saved = updateEntryDraft(db, {
  run,
  code: 'F03',
  modelPreset: 'none',
});
assert.equal(f03Saved.modelPreset, 'none');
assert.equal(f03Saved.modelSource, 'individual');
assert.match(f03Saved.promptText, /人物：无出镜人物/);

assert.equal(listEntries(db, run.id).length, 3);
const { checkOneClickFilmReadiness } = await import('../lib/one-click-film/readiness.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
db.exec('DROP TABLE one_click_film_cover_assets');
const missingCoverAssetTable = await checkOneClickFilmReadiness({ db, ...schemaUpgradeRuntimePaths(dataRoot) });
assert.equal(missingCoverAssetTable.available, false, '数据库缺少已迁移的封面资产表时，一键成片暂停受理');
if (!missingCoverAssetTable.available) assert.equal(missingCoverAssetTable.code, 'schema_history_invalid');
db.close();
fs.rmSync(dataRoot, { recursive: true, force: true });
console.log('one-click-film domain tests passed');
