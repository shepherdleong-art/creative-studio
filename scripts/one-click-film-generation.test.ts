// 一键成片 05–08：生成闸门、TTS 版本绑定、切点审片与合并规则。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { installVideoRetryLedger, recordVideoSubmitAttempt } from './fixtures/video-retry-ledger.ts';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocf-generation-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = dataRoot;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';

const { ONE_CLICK_FILM_MIGRATIONS, ensureOneClickFilmSchemaReady } = await import('../lib/one-click-film/schema.ts');
const {
  applyScriptPlan, confirmAnalysis, confirmEntry, createAnalysisVersion, getOrCreateRun,
  listEntries, listSellingPoints, markAnalysisSucceeded, updateEntryDraft,
} = await import('../lib/one-click-film/store.ts');
const {
  assertEntriesReadyForGeneration,
  assertEntriesReadyWithNarration,
  listActiveReferenceImages,
  listVideoJobs,
  submitOneClickFilmGeneration,
} = await import('../lib/one-click-film/generation.ts');
const { oneClickFilmReferenceImageScopeSql } = await import('../lib/one-click-film/reference-image-scope.ts');
const { filmRetryReplacement } = await import('../lib/one-click-film/reference-images.ts');
const { runningVideoQueues } = await import('../lib/video-queue.ts');
const { narrationGate, narrationSignature, confirmNarration } = await import('../lib/one-click-film/tts.ts');
const { splitShot, mergeShots, undoMerge, undoableMergeId, approveReview,
  upsertReviewFromDetection, listReviews, markShotReview } = await import('../lib/one-click-film/review.ts');
const { validateGenerationSettings } = await import('../lib/one-click-film/video-models.ts');
const {
  classifyVideoSubmissionFailure,
  providerHttpError,
  VIDEO_REFERENCE_CONTENT_FILTER_HINT,
} = await import('../lib/media-core/submission-evidence.ts');
const { providerErrorDiagnostic } = await import('../lib/script-providers/error-diagnostics.ts');
const { LegacyMediaNotCreatedError } = await import('../lib/legacy-media-execution.ts');
const { videoSubmissionFailureDisposition } = await import('../lib/video-queue.ts');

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
  CREATE TABLE image_assets (
    id TEXT PRIMARY KEY, projectId TEXT, role TEXT NOT NULL, filename TEXT NOT NULL, path TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now')), usage TEXT DEFAULT '', originalPath TEXT, processedPath TEXT
  );
  CREATE TABLE team_resource_scopes (
    resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, deletedAt TEXT
  );
`);
await ensureOneClickFilmSchemaReady({ db, backupRoot: path.join(dataRoot, 'data', 'backups', 'schema-upgrades') });

const activeScenePath = path.join(dataRoot, 'active-scene.png');
const activeDetailPath = path.join(dataRoot, 'active-detail.png');
const deletedScenePath = path.join(dataRoot, 'deleted-scene.png');
const unscopedScenePath = path.join(dataRoot, 'unscoped-scene.png');
fs.writeFileSync(activeScenePath, 'scene');
fs.writeFileSync(activeDetailPath, 'detail');
fs.writeFileSync(deletedScenePath, 'deleted');
fs.writeFileSync(unscopedScenePath, 'unscoped');
db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path, createdAt, usage) VALUES
  ('img-detail', 'proj-1', 'input', 'detail.png', ?, '2026-08-01T00:00:00.000Z', 'detail_page'),
  ('img-deleted', 'proj-1', 'input', 'deleted.png', ?, '2026-07-01T00:00:00.000Z', 'scene_seed'),
  ('img-unreadable', 'proj-1', 'input', 'missing.png', ?, '2026-07-02T00:00:00.000Z', 'scene_seed'),
  ('img-unscoped', 'proj-1', 'input', 'unscoped.png', ?, '2026-07-03T00:00:00.000Z', 'scene_seed'),
  ('img-scene', 'proj-1', 'input', 'scene.png', ?, '2026-08-02T00:00:00.000Z', 'scene_seed')`)
  .run(activeDetailPath, deletedScenePath, path.join(dataRoot, 'missing.png'), unscopedScenePath, activeScenePath);
db.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, deletedAt)
  VALUES ('image', 'img-deleted', '2026-08-03T00:00:00.000Z'),
         ('image', 'img-detail', NULL),
         ('image', 'img-scene', NULL)`).run();
assert.deepEqual(
  listActiveReferenceImages(db, 'proj-1').map((image) => image.id),
  ['img-scene'],
  '生成视频参考图只返回有有效 scope、未软删且可读的场景图，不包含详情页',
);
const acceptedCount = (imageId: string) => (db.prepare(`
  SELECT COUNT(*) FROM image_assets a
  WHERE a.projectId = ? AND a.role = 'input' AND a.usage IN ('scene_seed', 'detail_page')
    ${oneClickFilmReferenceImageScopeSql({ team: true })}
    AND a.id = ?
`).pluck().get('proj-1', imageId) as number);
assert.equal(acceptedCount('img-unscoped'), 0, '团队模式下无 scope 的孤儿图必须被拒绝');
assert.equal(acceptedCount('img-deleted'), 0, '团队模式下软删图必须被拒绝');
assert.equal(acceptedCount('img-scene'), 1, '有效 scope 的图可以通过');

const run = getOrCreateRun(db, 'proj-1');
const analysis = createAnalysisVersion(db, { run, sourceImageIds: ['img-1'], status: 'running' });
markAnalysisSucceeded(db, {
  analysisId: analysis.id, productName: '云朵床', appearance: '卧室', sceneClues: '卧室',
  providerId: 'vision', model: 'vision-model', raw: {},
  points: [{
    text: '卧室放松体验', originalText: '卧室放松体验', sourceImageId: 'img-1', sourceLabel: '场景图',
    evidenceRefs: [{ imageId: 'img-1', label: '场景图' }], kind: 'usage', selected: true,
  }],
});
confirmAnalysis(db, { analysisId: analysis.id, productName: '云朵床', points: listSellingPoints(db, analysis.id) });
const applied = applyScriptPlan(db, {
  run,
  analysis: { ...analysis, confirmedProductName: '云朵床', confirmedAt: new Date().toISOString() },
  points: listSellingPoints(db, analysis.id),
  plan: { count: 2, plan: { mode: 'auto' }, soundMode: 'native' },
});

// ── 生成闸门：待确认条目被逐条指出 ──
assert.throws(
  () => assertEntriesReadyForGeneration(applied.entries),
  /F01、F02/,
  '待确认条目必须被指出',
);
confirmEntry(db, { run, code: 'F01' });
assert.throws(() => assertEntriesReadyForGeneration(applied.entries), /F02/);
confirmEntry(db, { run, code: 'F02' });
assert.doesNotThrow(() => assertEntriesReadyForGeneration(listEntries(db, run.id)), '两条都确认后闸门放行');

// ── 删图重生成、本批默认图与单条覆写 ──
{
  const recoveryDb = new Database(':memory:');
  recoveryDb.pragma('foreign_keys = ON');
  recoveryDb.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      providerId TEXT NOT NULL DEFAULT 'p', model TEXT NOT NULL DEFAULT 'm', prompt TEXT NOT NULL DEFAULT '',
      storeCode TEXT NOT NULL DEFAULT '', productCode TEXT NOT NULL DEFAULT '',
      productSubmodel TEXT NOT NULL DEFAULT '', productionType TEXT NOT NULL DEFAULT '',
      editorName TEXT NOT NULL DEFAULT '', size TEXT NOT NULL DEFAULT '1024x1024'
    );
    CREATE TABLE image_assets (
      id TEXT PRIMARY KEY, projectId TEXT, role TEXT NOT NULL, filename TEXT NOT NULL, path TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')), usage TEXT DEFAULT '', originalPath TEXT, processedPath TEXT
    );
    CREATE TABLE team_resource_scopes (
      resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, deletedAt TEXT
    );
    CREATE TABLE shot_sets (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL, name TEXT, productCode TEXT, category TEXT, status TEXT
    );
    CREATE TABLE shots (
      id TEXT PRIMARY KEY, shotSetId TEXT NOT NULL, indexNum INTEGER NOT NULL,
      sourceImageId TEXT NOT NULL, latestGeneratedImageId TEXT
    );
    CREATE TABLE video_providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
      baseUrlEnv TEXT DEFAULT '', apiKeyEnv TEXT DEFAULT '', modelEnv TEXT DEFAULT '',
      defaultModel TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      baseUrl TEXT DEFAULT '', apiKey TEXT DEFAULT '', accessKey TEXT DEFAULT '', secretKey TEXT DEFAULT ''
    );
    CREATE TABLE video_jobs (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL, shotSetId TEXT, shotId TEXT, sourceImageId TEXT NOT NULL,
      tailImageId TEXT, providerId TEXT NOT NULL, model TEXT NOT NULL, templateId TEXT, prompt TEXT NOT NULL,
      durationSec INTEGER NOT NULL, generationMode TEXT NOT NULL, aspectRatio TEXT, resolution TEXT,
      multiShot INTEGER, status TEXT NOT NULL DEFAULT 'pending', providerTaskId TEXT, providerStatus TEXT,
      providerRawResponse TEXT, lastPolledAt TEXT, pollCount INTEGER DEFAULT 0, remoteVideoUrl TEXT,
      localVideoPath TEXT, filename TEXT, displayName TEXT, attempt INTEGER NOT NULL DEFAULT 0,
      maxAttempts INTEGER NOT NULL DEFAULT 2, errorMessage TEXT, startedAt TEXT, finishedAt TEXT,
      createdAt TEXT NOT NULL, openingCode TEXT, unifiedModel TEXT, unifiedRuleVersion TEXT,
      unifiedTaskId TEXT, unifiedGenerationId TEXT, unifiedRequestJson TEXT, cancelRequestedAt TEXT,
      filmGenerationStage TEXT, filmDraftSourceJobId TEXT, filmCredentialRef TEXT, filmAccountProviderId TEXT,
      executionRevision INTEGER NOT NULL DEFAULT 0, rejectedAt TEXT, rejectReason TEXT, usageSnapshotJson TEXT
    );
    CREATE TABLE video_job_references (jobId TEXT NOT NULL, orderIndex INTEGER NOT NULL, assetId TEXT NOT NULL);
    INSERT INTO projects (id, name, providerId, model, prompt)
      VALUES ('proj-recovery', '恢复测试', 'p', 'm', 'prompt');
    INSERT INTO video_providers
      (id, name, type, defaultModel, enabled, baseUrl, accessKey, secretKey)
      VALUES ('recovery-provider', '测试通道', 'kling', 'kling-v3', 1, 'http://fixture.invalid', 'ak', 'sk');
  `);
  for (const migration of ONE_CLICK_FILM_MIGRATIONS.filter(item => item.version !== 20)) recoveryDb.exec(migration.sql);

  const recoveryRun = getOrCreateRun(recoveryDb, 'proj-recovery');
  const recoveryAnalysis = createAnalysisVersion(recoveryDb, {
    run: recoveryRun, sourceImageIds: ['human-scene', 'product-detail'], status: 'running',
  });
  markAnalysisSucceeded(recoveryDb, {
    analysisId: recoveryAnalysis.id, productName: '云朵床', appearance: '卧室', sceneClues: '卧室',
    providerId: 'vision', model: 'vision-model', raw: {},
    points: [{
      text: '卧室放松体验', originalText: '卧室放松体验', sourceImageId: 'human-scene', sourceLabel: '场景图',
      evidenceRefs: [{ imageId: 'human-scene', label: '场景图' }], kind: 'usage', selected: true,
    }],
  });
  applyScriptPlan(recoveryDb, {
    run: recoveryRun,
    analysis: { ...recoveryAnalysis, productName: '云朵床', confirmedProductName: '云朵床' },
    points: listSellingPoints(recoveryDb, recoveryAnalysis.id),
    plan: { count: 1, plan: { mode: 'auto' }, soundMode: 'native' },
  });
  confirmEntry(recoveryDb, { run: recoveryRun, code: 'F01' });

  // 升级前，失败的重分析覆盖了当前指针；原来确认的 F01 应能直接提交。
  const failedAnalysis = createAnalysisVersion(recoveryDb, {
    run: recoveryRun, sourceImageIds: ['product-detail'], status: 'failed',
  });
  recoveryDb.prepare('UPDATE one_click_film_runs SET currentAnalysisId=? WHERE id=?').run(failedAnalysis.id, recoveryRun.id);
  for (const migration of ONE_CLICK_FILM_MIGRATIONS.filter(item => item.version === 20)) recoveryDb.exec(migration.sql);

  const humanPath = path.join(dataRoot, 'recovery-human.png');
  const productPath = path.join(dataRoot, 'recovery-product.png');
  const overridePath = path.join(dataRoot, 'recovery-override.png');
  fs.writeFileSync(humanPath, 'human');
  const sharp = (await import('sharp')).default;
  await sharp({ create: { width: 48, height: 64, channels: 3, background: 'white' } }).png().toFile(overridePath);
  fs.copyFileSync(overridePath, productPath);
  recoveryDb.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path, createdAt, usage) VALUES
    ('human-scene', 'proj-recovery', 'input', 'human.png', ?, '2026-08-01T00:00:00.000Z', 'scene_seed'),
    ('product-detail', 'proj-recovery', 'input', 'product.png', ?, '2026-08-02T00:00:00.000Z', 'scene_seed'),
    ('product-override', 'proj-recovery', 'input', 'override.png', ?, '2026-08-03T00:00:00.000Z', 'scene_seed'),
    ('long-detail-page', 'proj-recovery', 'input', 'detail-page.png', ?, '2026-08-04T00:00:00.000Z', 'detail_page')`)
    .run(humanPath, productPath, overridePath, overridePath);
  recoveryDb.prepare(`INSERT INTO team_resource_scopes (resourceType, resourceId, deletedAt)
    VALUES ('image', 'human-scene', NULL),
           ('image', 'product-detail', NULL),
           ('image', 'product-override', NULL),
           ('image', 'long-detail-page', NULL)`).run();

  const fakeQueue = {
    abort: new AbortController(), status: 'running' as const,
    done: Promise.resolve(), finish: () => undefined,
  };
  runningVideoQueues.set('proj-recovery', fakeQueue);
  try {
    const settings = {
      run: recoveryRun, providerId: 'recovery-provider', durationSec: 15, aspectRatio: '3:4',
      codes: ['F01'], db: recoveryDb,
    };
    const first = await submitOneClickFilmGeneration(settings);
    assert.deepEqual(first.submitted, ['F01']);
    const firstRow = recoveryDb.prepare(`
      SELECT v.videoJobId, j.sourceImageId, v.requestKey
      FROM one_click_film_video_jobs v JOIN video_jobs j ON j.id = v.videoJobId
      WHERE v.runId = ? ORDER BY v.createdAt LIMIT 1
    `).get(recoveryRun.id) as { videoJobId: string; sourceImageId: string; requestKey: string };
    assert.equal(firstRow.sourceImageId, 'human-scene', '首批默认使用场景图');

    recoveryDb.prepare("UPDATE video_jobs SET status = 'failed', errorMessage = 'content rejected' WHERE id = ?")
      .run(firstRow.videoJobId);
    recoveryDb.prepare(`UPDATE team_resource_scopes SET deletedAt = '2026-08-04T00:00:00.000Z'
      WHERE resourceType = 'image' AND resourceId = 'human-scene'`).run();
    const retried = await submitOneClickFilmGeneration({
      ...settings, sourceImageId: 'human-scene', retryJobId: firstRow.videoJobId,
    });
    assert.deepEqual(retried.submitted, ['F01'], '已删图失败任务必须按新参考图重新提交');
    const retryRow = recoveryDb.prepare(`
      SELECT v.videoJobId, j.sourceImageId, v.requestKey
      FROM one_click_film_video_jobs v JOIN video_jobs j ON j.id = v.videoJobId
      WHERE v.runId = ? ORDER BY v.createdAt DESC LIMIT 1
    `).get(recoveryRun.id) as { videoJobId: string; sourceImageId: string; requestKey: string };
    assert.equal(retryRow.sourceImageId, 'product-detail', '原参考图软删后自动切换至当前有效图');
    assert.notEqual(retryRow.requestKey, firstRow.requestKey, '换图重试必须派生新的请求键');

    const [retryBase] = JSON.parse(retryRow.requestKey);
    recoveryDb.prepare('UPDATE one_click_film_video_jobs SET requestKey=? WHERE videoJobId=?')
      .run(JSON.stringify([retryBase, 'retry-rejected', firstRow.videoJobId]), retryRow.videoJobId);
    const replay = await submitOneClickFilmGeneration({ ...settings, retryRejectedJobId: firstRow.videoJobId });
    assert.deepEqual(replay.reused, ['F01']);
    assert.deepEqual(replay.submitted, []);
    assert.equal(recoveryDb.prepare('SELECT count(*) FROM video_jobs').pluck().get(), 2);

    const overridden = await submitOneClickFilmGeneration({
      ...settings, sourceImageOverrides: { F01: 'product-override' },
    });
    assert.deepEqual(overridden.submitted, ['F01']);
    const overrideRow = recoveryDb.prepare(`
      SELECT v.videoJobId, j.sourceImageId
      FROM one_click_film_video_jobs v JOIN video_jobs j ON j.id = v.videoJobId
      WHERE v.runId = ? ORDER BY v.createdAt DESC LIMIT 1
    `).get(recoveryRun.id) as { videoJobId: string; sourceImageId: string };
    assert.equal(overrideRow.sourceImageId, 'product-override', '单条参考图覆写优先于本批默认图');

    recoveryDb.prepare(`INSERT INTO video_providers (id,name,type,defaultModel,baseUrl,apiKey)
      VALUES ('draft-provider','样片测试','jimeng','doubao-seedance-2-5-260628','http://fixture.invalid','fixture')`).run();
    const draftSettings = { ...settings, providerId: 'draft-provider', mode: 'draft' as const };
    const draftJobs = await submitOneClickFilmGeneration(draftSettings);
    const originalDraft = draftJobs.jobs.find(job => job.providerId === 'draft-provider')!.videoJobId!;
    recoveryDb.prepare("UPDATE video_jobs SET status='canceled' WHERE id=?").run(originalDraft);
    const withNewImage = { ...draftSettings, retryJobId: originalDraft, sourceImageId: 'product-override' };
    assert.deepEqual((await submitOneClickFilmGeneration(withNewImage)).submitted, ['F01']);
    assert.deepEqual((await submitOneClickFilmGeneration({ ...withNewImage, resolution: '480p' })).reused, ['F01']);
    const draftReceipt = recoveryDb.prepare(`SELECT requestKey FROM one_click_film_video_jobs
      WHERE providerId='draft-provider' AND videoJobId<>?`).pluck().get(originalDraft) as string;
    const [key, tag, parent] = JSON.parse(draftReceipt);
    const legacyParts = JSON.parse(key);
    for (const oldResolution of ['', '4k', 'provider-specific-tier']) {
      legacyParts[8] = oldResolution;
      recoveryDb.prepare("UPDATE one_click_film_video_jobs SET requestKey=? WHERE providerId='draft-provider' AND videoJobId<>?")
        .run(JSON.stringify([JSON.stringify(legacyParts), tag, parent]), originalDraft);
      assert.deepEqual((await submitOneClickFilmGeneration({ ...withNewImage, resolution: '480p' })).reused, ['F01']);
    }
    assert.equal(recoveryDb.prepare("SELECT count(*) FROM video_jobs WHERE providerId='draft-provider'").pluck().get(), 2);
    recoveryDb.prepare("UPDATE video_jobs SET providerTaskId='accepted' WHERE id=?").run(originalDraft);
    assert.deepEqual((await submitOneClickFilmGeneration(withNewImage)).reused, ['F01']);
    await assert.rejects(submitOneClickFilmGeneration({ ...withNewImage, sourceImageId: 'product-detail' }), /恢复原视频任务/);

    const listed = listVideoJobs(recoveryDb, recoveryRun);
    assert.equal(listed.find((job) => job.videoJobId === firstRow.videoJobId)?.sourceImageDeleted, true);
    assert.equal(listed.find((job) => job.videoJobId === retryRow.videoJobId)?.sourceImageDeleted, false);

    installVideoRetryLedger(recoveryDb);
    recoveryDb.prepare(`INSERT INTO video_providers (id,name,type,defaultModel,baseUrl,apiKey)
      VALUES ('reference-provider','参考图测试','openai-video','qiniuyun/kling-4.0','http://fixture.invalid','fixture')`).run();
    const parentId = firstRow.videoJobId;
    const replacement = { ...settings, retryJobId: parentId, providerId: 'reference-provider', sourceImageId: 'product-override' };
    const jobCounts = () => [
      recoveryDb.prepare('SELECT COUNT(*) FROM video_jobs').pluck().get(),
      recoveryDb.prepare('SELECT COUNT(*) FROM one_click_film_video_jobs').pluck().get(),
    ];
    const initialCounts = jobCounts();
    const mustRecover = () => listVideoJobs(recoveryDb, recoveryRun).find(job => job.videoJobId === parentId)!.recoverExistingTask;
    recoveryDb.prepare("UPDATE video_jobs SET status='running', unifiedModel='kling', providerTaskId=NULL WHERE id=?").run(parentId);
    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'accepted', submissionState: 'accepted', remoteId: 'paid-id' });
    const { applyUnifiedKlingJobCancel } = await import('../lib/media-core/unified-media/cancel-intent.ts');
    assert.equal(applyUnifiedKlingJobCancel(recoveryDb, parentId)?.status, 'canceled');
    for (const canceledAt of ['cancel-intent', null]) {
      recoveryDb.prepare('UPDATE video_jobs SET cancelRequestedAt=? WHERE id=?').run(canceledAt, parentId);
      assert.equal(mustRecover(), true);
      await assert.rejects(submitOneClickFilmGeneration(replacement), /恢复原视频任务/);
      assert.deepEqual(jobCounts(), initialCounts);
    }
    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'unknown', submissionState: 'maybe_sent' });
    assert.equal(mustRecover(), true);
    await assert.rejects(submitOneClickFilmGeneration(replacement), /待核实/);
    assert.deepEqual(jobCounts(), initialCounts);

    // All mutations below happen after the initial read, while sharp is reading the file,
    // before createVideoJobsForShot takes its immediate write transaction.
    const markUnsent = () => recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'admitted', submissionState: 'not_sent' });
    markUnsent();
    assert.equal(mustRecover(), false);
    const lateAcceptance = submitOneClickFilmGeneration(replacement);
    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'accepted', submissionState: 'accepted', remoteId: 'late-id' });
    await assert.rejects(lateAcceptance, /恢复原视频任务/);
    assert.deepEqual(jobCounts(), initialCounts);

    markUnsent();
    const lateUncertainty = submitOneClickFilmGeneration(replacement);
    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'maybe_sent', submissionState: 'maybe_sent' });
    await assert.rejects(lateUncertainty, /待核实/);
    assert.deepEqual(jobCounts(), initialCounts);

    markUnsent();
    const alreadyRecovering = submitOneClickFilmGeneration(replacement);
    recoveryDb.prepare("UPDATE video_jobs SET status='pending', providerTaskId='recovering' WHERE id=?").run(parentId);
    await assert.rejects(alreadyRecovering, /只有已失败或已取消/);
    assert.deepEqual(jobCounts(), initialCounts);

    recoveryDb.prepare("UPDATE video_jobs SET status='canceled', providerTaskId=NULL WHERE id=?").run(parentId);
    const alreadyRetried = submitOneClickFilmGeneration(replacement);
    recoveryDb.prepare("UPDATE video_jobs SET executionRevision=1 WHERE id=?").run(parentId);
    await assert.rejects(alreadyRetried, /原视频任务已重试/);
    assert.deepEqual(jobCounts(), initialCounts);

    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'failed', submissionState: 'terminal',
      terminalState: 'failed', remoteId: 'failed-id', revision: 1 });
    recordVideoSubmitAttempt(recoveryDb, parentId, { status: 'accepted', submissionState: 'accepted', remoteId: 'old-revision' });
    assert.equal(mustRecover(), false);
    // Both requests start eligible. Once the winner has a receipt, change the source status
    // before the second writer runs: it must replay that receipt even though the source is now busy.
    recoveryDb.exec(`CREATE TEMP TRIGGER source_recovered_after_replacement AFTER INSERT ON one_click_film_video_jobs
      WHEN NEW.providerId='reference-provider' BEGIN
        UPDATE video_jobs SET status='running' WHERE id=json_extract(NEW.requestKey,'$[2]');
      END`);
    const replacements = await Promise.all([submitOneClickFilmGeneration(replacement), submitOneClickFilmGeneration(replacement)]);
    assert.equal(replacements.flatMap(result => result.submitted).length, 1);
    assert.equal(replacements.flatMap(result => result.reused).length, 1);
    assert.equal(recoveryDb.prepare('SELECT status FROM video_jobs WHERE id=?').pluck().get(parentId), 'running');
    assert.deepEqual(jobCounts(), initialCounts.map(count => Number(count) + 1));
    recoveryDb.exec('DROP TRIGGER source_recovered_after_replacement');

    // The selected replacement disappears while sharp reads it. Both callers must converge
    // on the remaining image's receipt, including when only the physical source file disappears.
    const setOverrideDeleted = recoveryDb.prepare("UPDATE team_resource_scopes SET deletedAt=? WHERE resourceId='product-override'");
    const originalOverridePath = path.join(dataRoot, 'override-original.png');
    for (const [sourceJobId, softDelete] of [[retryRow.videoJobId, true], [overrideRow.videoJobId, false]] as const) {
      setOverrideDeleted.run(null);
      fs.copyFileSync(overridePath, originalOverridePath);
      recoveryDb.prepare("UPDATE image_assets SET originalPath=? WHERE id='product-override'").run(originalOverridePath);
      recoveryDb.prepare("UPDATE video_jobs SET status='failed' WHERE id=?").run(sourceJobId);
      const counts = jobCounts();
      const retry = { ...replacement, retryJobId: sourceJobId };
      const inFlight = submitOneClickFilmGeneration(retry);
      const other = submitOneClickFilmGeneration(softDelete ? retry : { ...retry, sourceImageId: 'product-detail' });
      if (softDelete) setOverrideDeleted.run('removed-while-reading');
      else fs.unlinkSync(originalOverridePath);
      assert.equal(listVideoJobs(recoveryDb, recoveryRun).find(job => job.videoJobId === overrideRow.videoJobId)?.sourceImageDeleted, true);
      assert.equal(filmRetryReplacement(recoveryDb, {
        id: overrideRow.videoJobId, projectId: recoveryRun.projectId, sourceImageId: 'product-override',
      })?.retryJobId, overrideRow.videoJobId);
      const publicImages = listActiveReferenceImages(recoveryDb, recoveryRun.projectId);
      assert.deepEqual(publicImages.map(image => image.id), ['product-detail']);
      assert.equal('videoPath' in publicImages[0], false);
      const results = await Promise.all([inFlight, other]);
      assert.equal(results.flatMap(result => result.submitted).length, 1);
      assert.equal(results.flatMap(result => result.reused).length, 1);
      assert.deepEqual(jobCounts(), counts.map(count => Number(count) + 1));
      const saved = recoveryDb.prepare(`SELECT j.sourceImageId, s.sourceImageId AS shotImage,
        json_extract(v.scriptSnapshotJson,'$.sourceImageId') AS snapshotImage,
        json_extract(json_extract(v.requestKey,'$[0]'),'$[9]') AS keyImage
        FROM one_click_film_video_jobs v JOIN video_jobs j ON j.id=v.videoJobId JOIN shots s ON s.id=j.shotId
        WHERE v.providerId='reference-provider' AND json_extract(v.requestKey,'$[2]')=?`).all(sourceJobId);
      assert.deepEqual(saved, [{ sourceImageId: 'product-detail', shotImage: 'product-detail',
        snapshotImage: 'product-detail', keyImage: 'product-detail' }]);
    }

    fs.copyFileSync(overridePath, originalOverridePath);
    const countsBeforeLastImage = jobCounts();
    recoveryDb.prepare("UPDATE video_jobs SET status='failed', providerTaskId=NULL WHERE id=?").run(originalDraft);
    const lastImage = submitOneClickFilmGeneration({ ...replacement, retryJobId: originalDraft });
    setOverrideDeleted.run('removed-last-image');
    fs.unlinkSync(productPath);
    await assert.rejects(lastImage, /没有可用的参考图/);
    assert.deepEqual(jobCounts(), countsBeforeLastImage);
  } finally {
    runningVideoQueues.delete('proj-recovery');
    recoveryDb.close();
  }
}

// ── TTS 版本绑定 ──
const ttsEntry = db.prepare(`SELECT * FROM one_click_film_entries WHERE runId = ? AND code = 'F01'`).get(run.id) as {
  id: string; narration: string;
};
db.prepare(`UPDATE one_click_film_entries SET soundMode = 'tts', ttsProviderId = 'doubao-seed-tts-2',
  ttsVoice = 'zh_female_vv_uranus_bigtts', ttsSpeed = 1 WHERE id = ?`).run(ttsEntry.id);
const entries = db.prepare(`SELECT * FROM one_click_film_entries WHERE runId = ? ORDER BY ordinal`).all(run.id) as Array<{
  id: string; code: string; title: string; subtitle: string; narration: string; soundMode: string; ttsProviderId: string; ttsVoice: string;
  ttsSpeed: number; promptDurationSec: number;
}>;
const signature = narrationSignature({
  text: entries[0]!.narration, providerId: entries[0]!.ttsProviderId,
  voice: entries[0]!.ttsVoice, speed: entries[0]!.ttsSpeed,
});
const now = new Date().toISOString();
db.prepare(`
  INSERT INTO one_click_film_narrations
    (id, runId, projectId, entryId, entryCode, signature, providerId, voice, speed, text, relativePath,
     durationUs, status, createdAt, updatedAt)
  VALUES ('nar-1', ?, 'proj-1', ?, 'F01', ?, 'doubao-seed-tts-2', 'zh_female_vv_uranus_bigtts', 1, ?, 'narration/f01.mp3', 14500000, 'ready', ?, ?)
`).run(run.id, entries[0]!.id, signature, entries[0]!.narration, now, now);

const gateEntries = entries.map((entry) => ({
  ...entry,
  soundMode: entry.soundMode as 'native' | 'tts' | 'none',
  structure: 'scene' as const,
  structureSource: 'auto' as const,
  modelPreset: 'auto' as const,
  modelCustom: '',
  modelSource: 'batch' as const,
  status: 'confirmed' as const,
  title: '', subtitle: '', outline: '', promptText: '', promptBaseline: [], promptAspectRatio: '3:4',
  scriptRevision: 0, scriptConfirmedAt: now, analysisId: analysis.id,
  productNameSnapshot: '云朵床', sellingPointsSnapshot: ['卧室放松体验'],
  runId: run.id, projectId: 'proj-1', ordinal: 1, createdAt: now, updatedAt: now,
  promptDurationSec: entry.promptDurationSec,
}));
assert.match(narrationGate(db, gateEntries)[0] ?? '', /需要重新生成并确认配音/);
assert.throws(
  () => assertEntriesReadyWithNarration(db, gateEntries),
  /需要重新生成并确认配音/,
  'TTS 条目缺确认配音时整批提交必须被拦',
);

assert.throws(() => confirmNarration(db, { run, narrationId: 'nar-1', listened: true }), /请先试听/);
db.prepare("UPDATE one_click_film_narrations SET listenedAt=? WHERE id='nar-1'").run(now);
confirmNarration(db, { run, narrationId: 'nar-1', listened: false });
assert.deepEqual(narrationGate(db, gateEntries), [], '试听确认后配音闸门放行');

// An active owner retains its running narration. An interrupted row is retried using the same id.
const { synthesizeNarrations } = await import('../lib/one-click-film/tts.ts');
const { tryFilmRequestLock } = await import('../lib/one-click-film/request-lock.ts');
db.exec(`CREATE TABLE final_edit_tts_providers(id TEXT, name TEXT, type TEXT, baseUrl TEXT,
  apiKey TEXT, keyEnv TEXT, model TEXT, enabled INTEGER)`);
db.prepare("UPDATE one_click_film_narrations SET status='running', confirmedAt=NULL WHERE id='nar-1'").run();
const held = await tryFilmRequestLock('narration', [ttsEntry.id, signature]);
assert.ok(held);
try {
  await synthesizeNarrations({ db, run, codes: ['F01'] });
  assert.equal(db.prepare('SELECT status FROM one_click_film_narrations').pluck().get(), 'running');
} finally { held.release(); }
await synthesizeNarrations({ db, run, codes: ['F01'] });
const recovered = db.prepare('SELECT id,status,errorMessage FROM one_click_film_narrations').get() as Record<string,string>;
assert.equal(recovered.id, 'nar-1');
assert.equal(recovered.status, 'failed');
assert.match(recovered.errorMessage, /供应商未启用/);

const { filmAccountRef } = await import('../lib/one-click-film/film-account.ts');
const proxy = { id: 'company', baseUrl: 'http://127.0.0.1:4000', apiKey: 'local-proxy',
  baseUrlEnv: 'COMPANY_VIDEO_BASE_URL', apiKeyEnv: '', type: 'openai-video' };
const config = (account: string) => fs.writeFileSync(path.join(dataRoot, 'config.yaml'), JSON.stringify({
  model_list: [{ model_name: 'film', litellm_params: { model: 'remote-film', api_base: 'https://fixture.invalid', api_key: account } }],
}));
config('fixture-account-one');
const firstAccount = filmAccountRef(proxy, 'film');
assert.ok(firstAccount);
config('fixture-account-two');
assert.notEqual(filmAccountRef(proxy, 'film'), firstAccount);
assert.equal(filmAccountRef(proxy, 'absent'), null);
const { videoJobFileUrl } = await import('../lib/one-click-film/generation.ts');
assert.equal(videoJobFileUrl('/storage/videos/original.mp4'), '/api/videos/videos/original.mp4?preview=1');
assert.equal(videoJobFileUrl('/storage/one-click-film/previews/body.mp4'), '/api/videos/one-click-film/previews/body.mp4');

// 口播变化后旧配音不再属于新版本。
updateEntryDraft(db, { run, code: 'F01', narration: '改过的一句口播。' });
const refreshedEntries = listEntries(db, run.id);
assert.match(narrationGate(db, refreshedEntries)[0] ?? '', /需要重新生成并确认配音/);

// ── 生成参数校验 ──
const option = {
  key: 'seedance-2.5' as const,
  label: 'Seedance 2.5',
  providerId: 'p', providerName: 'P', providerType: 'openai-video', model: 'doubao-seedance-2-5',
  durations: [4, 5, 6, 15, 30], durationLabel: '4–30 秒',
  aspectRatios: ['3:4', '9:16', '16:9'], resolutions: ['720p'],
  modes: ['draft', 'direct'] as Array<'draft' | 'direct'>, hasApiKey: true,
};
assert.equal(validateGenerationSettings({ option, durationSec: 15, aspectRatio: '3:4', mode: 'draft' }).ok, true);
assert.match(validateGenerationSettings({ option, durationSec: 31, aspectRatio: '3:4', mode: 'draft' }).message, /4–30 秒/);
assert.match(validateGenerationSettings({ option, durationSec: 15, aspectRatio: '21:9', mode: 'draft' }).message, /不支持 21:9/);
assert.match(
  validateGenerationSettings({ option: { ...option, modes: ['direct'] }, durationSec: 15, aspectRatio: '3:4', mode: 'draft' }).message,
  /只能直接生成/,
);

// ── HTTP 400 内容拒绝：安全提示 + 不自动二次提交 ──
{
  const rejection = 'InputImageSensitiveContentDetected.PrivacyInformation: input image content[1] may contain real person';
  const providerError = providerHttpError(400, rejection);
  const direct = videoSubmissionFailureDisposition(providerError);
  assert.equal(direct?.retry, false, 'HTTP 400 必须直接终态失败，不进入第二次自动提交');
  assert.match(direct?.message ?? '', /参考图触发视频模型内容限制/);
  assert.match(direct?.message ?? '', /更换不含真人的图片/);

  const evidence = classifyVideoSubmissionFailure({
    taskId: 'job-400', businessAttemptNo: 1, adapterId: 'openai-video',
    stage: 'submit', source: 'adapter', error: providerError,
  });
  const legacy = new LegacyMediaNotCreatedError({
    evidence, attemptId: 'attempt-400', operationId: 'operation-400',
  });
  const terminal = videoSubmissionFailureDisposition(legacy);
  assert.equal(terminal?.retry, false);
  assert.equal(terminal?.message, VIDEO_REFERENCE_CONTENT_FILTER_HINT);
  assert.equal(JSON.stringify(evidence).includes('content[1]'), false, '安全证据不得保存上游原文');

  const transient = providerHttpError(503, 'temporary unavailable');
  assert.equal(videoSubmissionFailureDisposition(transient), null, '非确定性的 5xx 仍沿用原重试策略');

  assert.deepEqual(providerErrorDiagnostic(new Error(
    'The response was filtered due to the prompt triggering Azure OpenAI content management policy.',
  )), {
    code: 'provider_prompt_content_policy',
    category: 'content_policy',
    direction: 'prompt',
  }, '分析失败日志只保留固定的拦截方向与类别');
}

// ── 切点审片 ──
upsertReviewFromDetection(db, {
  run, jobId: 'job-1', entryId: entries[0]!.id, entryCode: 'F01',
  durationUs: 15_000_000, fps: 24, cutsUs: [6_000_000, 9_000_000], detection: 'cuts',
});
const firstReview = listReviews(db, run)[0]!;
assert.equal(firstReview.shots.length, 3, '6 秒、9 秒两个切点应形成 3 个镜头');
assert.deepEqual(firstReview.shots.map((shot) => [shot.startUs, shot.endUs]), [
  [0, 6_000_000], [6_000_000, 9_000_000], [9_000_000, 15_000_000],
]);

const split = splitShot(db, { run, jobId: 'job-1', shotId: 's2', atUs: 7_500_000 });
assert.equal(split.length, 4, '切分后多一个镜头');
assert.deepEqual(split.map((shot) => [shot.startUs, shot.endUs]), [
  [0, 6_000_000], [6_000_000, 7_500_000], [7_500_000, 9_000_000], [9_000_000, 15_000_000],
]);
assert.throws(() => splitShot(db, { run, jobId: 'job-1', shotId: 's2', atUs: 6_050_000 }), /至少保留 0.1 秒/);

const merged = mergeShots(db, { run, jobId: 'job-1', shotIds: ['s2', 's3'] });
assert.deepEqual(merged.map((shot) => [shot.startUs, shot.endUs]), [
  [0, 6_000_000], [6_000_000, 9_000_000], [9_000_000, 15_000_000],
]);
assert.throws(() => mergeShots(db, { run, jobId: 'job-1', shotIds: ['s1', 's3'] }), /只能合并相邻镜头/);

markShotReview(db, { run, jobId: 'job-1', shotId: 's1', mark: 'ok' });
const mergeId = undoableMergeId(db, listReviews(db, run)[0]!);
assert.ok(mergeId);
const restored = undoMerge(db, { run, jobId: 'job-1', mergeId });
assert.deepEqual(restored, split.map((shot) => shot.id === 's1' ? { ...shot, reviewMark: 'ok' } : shot));
assert.equal(undoableMergeId(db, listReviews(db, run)[0]!), null);
assert.throws(() => undoMerge(db, { run, jobId: 'job-1', mergeId }), /无法撤回/);
approveReview(db, { run, jobId: 'job-1' });
assert.equal(listReviews(db, run)[0]!.approved, true);

// 识别失败仍保留整条原片。
upsertReviewFromDetection(db, {
  run, jobId: 'job-2', entryId: entries[1]!.id, entryCode: 'F02',
  durationUs: 12_000_000, fps: 24, cutsUs: [], detection: 'failed', detectionError: 'scene detect timeout',
});
const failed = listReviews(db, run).find((review) => review.jobId === 'job-2')!;
assert.equal(failed.detection, 'failed');
assert.deepEqual(failed.shots.map((shot) => [shot.startUs, shot.endUs]), [[0, 12_000_000]]);

// Legacy reviews used the container duration: 25 pictures with audio through frame 26.
const { runFfmpeg, probeVideoMedia } = await import('../lib/ffmpeg.ts');
const { availableFilmPreview, bodyFrame, getFilmPreview, playableFilmBody, renderFilmBody } = await import('../lib/one-click-film/composition.ts');
const { countFilmFrames } = await import('../lib/one-click-film/frames.ts');
const original = path.join(dataRoot, 'audio-tail.mp4');
await runFfmpeg(['-f', 'lavfi', '-i', 'color=s=64x64:r=24:d=1.04', '-f', 'lavfi', '-i', 'anullsrc=r=48000:d=1.072',
  '-c:v', 'libx264', '-c:a', 'aac', original]);
const reviewDurationUs = (await probeVideoMedia(original)).durationUs;
const frames = bodyFrame(reviewDurationUs);
assert.equal(frames, 26);
const tail = { id: 'take', videoJobId: 'take', file: original, start: 20, end: frames, trim: 0, whole: false };
const saved = { entryCode: 'F01', entryId: 'entry', jobId: 'job', originalVideoJobId: 'original',
  originalPath: original, reviewDurationUs, frames, snapshot: {}, draft: true, approved: true, hdApproved: false,
  signature: 'reviewed-edit', edits: [tail] };
const playable = await playableFilmBody(saved);
assert.equal(playable.frames, 25);
assert.equal(playable.edits[0]!.end, 25);
assert.equal(playable.signature, saved.signature);
assert.equal(saved.edits[0]!.end, 26);
assert.equal(await availableFilmPreview(db, run, { ...saved, edits: [] }, false), videoJobFileUrl(original));
assert.equal(await availableFilmPreview(db, run, saved, false), null, '未合成时先返回时间轴，不得回退到原片');
const composedUrl = await getFilmPreview(db, run, saved);
assert.equal(await availableFilmPreview(db, run, playable, false), composedUrl, '已校验的预览立即可播');
assert.equal(await availableFilmPreview(db, run, saved, true), null, '高清预览不能复用样片');
assert.equal(await availableFilmPreview(db, run, { ...saved, signature: 'new-edit' }, false), null, '换剪辑不复用旧视频');
const preview = path.join(dataRoot, 'preview.mp4');
await renderFilmBody(saved, preview);
assert.equal(await countFilmFrames(preview), 25);
assert.ok((await probeVideoMedia(preview)).hasAudio);
await assert.rejects(renderFilmBody({ ...saved, edits: [{ ...tail, trim: 24 }] }, preview), /校验失败/);

db.close();
fs.rmSync(dataRoot, { recursive: true, force: true });
console.log('one-click-film generation tests passed');
