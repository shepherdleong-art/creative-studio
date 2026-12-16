import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import Database from 'better-sqlite3';
import type { FinalEditPackagingConfig } from '../lib/media-core/packaging-vars.ts';
import type { resolvePackagingAutoLayout } from '../lib/media-core/packaging-auto-layout-service.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-batch-allocation-store-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
process.env.CREATIVE_STUDIO_MEDIA_CONCURRENCY = '2';
register('./typescript-extension-loader.mjs', import.meta.url);
const { ensureBatchSchemaReady } = await import('../lib/batch-production/schema.ts');
const { createAsset, createAnalysisVersion } = await import('../lib/batch-production/assets.ts');
const { createBatchProduction, createBatchProductionVersion, addAssetToPool } = await import('../lib/batch-production/versions.ts');
const { createProjectScript, snapshotScriptIntoBatch } = await import('../lib/batch-production/scripts.ts');
const { createOutputPlansForSnapshot } = await import('../lib/batch-production/plans.ts');
const { FINAL_EDIT_FPS, FINAL_EDIT_INTRO_FRAMES } = await import('../lib/media-core/render-contract.ts');
const {
  clearBatchAssetExclusion,
  listBatchAssetExclusions,
  persistBatchAllocation,
  persistOutputReallocation,
  setBatchAssetExclusion,
} = await import('../lib/batch-production/allocation-store.ts');

const { initializeBatchOutputStickers, prepareBatchOutputStickers, readBatchInitialStickerState } = await import('../lib/batch-production/packaging.ts');
const { packagingAutoLayoutInputHash } = await import('../lib/media-core/packaging-auto-layout-service.ts');
const { editBatchOutput } = await import('../lib/batch-production/output-editing.ts');
const { getBatchOutputArrangementView } = await import('../lib/batch-production/output-arrangement.ts');
const { scheduleRenderAfterCoverChange } = await import('../lib/batch-production/phase-e.ts');
const { createBatchRenderExecutor } = await import('../lib/batch-production/batch-render-executor.ts');
const { registerManagedCopy } = await import('../lib/batch-production/media-catalog.ts');
const { runFfmpeg } = await import('../lib/ffmpeg.ts');
const { runPendingOnce } = await import('../lib/batch-production/runner.ts');
const { listBatchTasks, listTaskAttempts } = await import('../lib/batch-production/tasks.ts');
const { setBatchPlanReviews } = await import('../lib/batch-production/review.ts');
const { restoreBatchOutputStickers } = await import('../lib/batch-production/sticker-copy.ts');
const { cancelTask, recoverInterruptedWork, stopBatch } = await import('../lib/batch-production/scheduler.ts');
const { createLocalAccessContext, runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const db = new Database(path.join(root, 'workbench.db'));
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, productName TEXT, sellingPointsJson TEXT, name TEXT NOT NULL); INSERT INTO projects (id, name) VALUES ('project-1', '测试项目');`);

try {
  const ready = await ensureBatchSchemaReady({ db, backupRoot: path.join(root, 'backups'), now: () => new Date('2026-08-03T00:00:00.000Z') });
  assert.equal(ready.state, 'ready');
  const batchId = createBatchProduction(db, 'project-1', 'E1');
  const versionId = createBatchProductionVersion(db, batchId, { copyCount: 2 });
  const scriptId = createProjectScript(db, 'project-1', {
    sourceKind: 'script_draft',
    sourceId: 'script-1',
    title: '稳定标题',
    bodyText: JSON.stringify({ segments: [
      { id: 'segment-1', text: '开场', startUs: 0, endUs: 3_000_000, semanticScores: { 'asset-1': 0.9, 'asset-2': 0.7 } },
      { id: 'segment-2', text: '细节', startUs: 3_000_000, endUs: 6_000_000, semanticScores: { 'asset-2': 0.9, 'asset-1': 0.7 } },
    ] }),
    sourceVersion: 'v1',
  });
  const snapshotId = snapshotScriptIntoBatch(db, versionId, { scriptId, copyCount: 2 });
  const plans = createOutputPlansForSnapshot(db, versionId, snapshotId);
  const testSource = async (color: string) => {
    const sourcePath = path.join(root, color + '.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=' + color + ':s=96x128:r=24:d=8',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', sourcePath]);
    return registerManagedCopy(db, 'project-1', { sourcePath, warmupSignal: AbortSignal.abort() });
  };
  const asset1 = await testSource('red');
  const analysis1 = createAnalysisVersion(db, { assetId: asset1, analyzerVersion: 'test', providerId: 'test', model: 'test', analysisJson: { durationUs: 8_000_000, usableRanges: [{ startUs: 0, endUs: 8_000_000, qualityScore: 1 }] } });
  const asset2 = await testSource('blue');
  const analysis2 = createAnalysisVersion(db, { assetId: asset2, analyzerVersion: 'test', providerId: 'test', model: 'test', analysisJson: { durationUs: 8_000_000, usableRanges: [{ startUs: 0, endUs: 8_000_000, qualityScore: 1 }] } });
  addAssetToPool(db, versionId, { assetId: asset1, analysisId: analysis1 });
  addAssetToPool(db, versionId, { assetId: asset2, analysisId: analysis2 });
  db.prepare(`UPDATE batch_production_versions SET inputState = 'frozen', frozenAt = '2026-08-03T00:00:00.000Z' WHERE id = ?`).run(versionId);
  db.prepare(`UPDATE batch_productions SET status = 'running', currentVersionId = ? WHERE id = ?`).run(versionId, batchId);
  db.prepare(`UPDATE batch_output_plans SET currentArtifactId = 'artifact-sentinel' WHERE id = ?`).run(plans[0]);

  const first = persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T01:00:00.000Z') });
  assert.equal(first.created, true);
  const readPackaging = (outputVersionId: string): FinalEditPackagingConfig => {
    const row = db.prepare('SELECT arrangementJson FROM batch_output_versions WHERE id=?').get(outputVersionId) as { arrangementJson: string };
    return JSON.parse(row.arrangementJson).packaging;
  };
  const firstVersion = first.outputVersionIds[plans[0]];
  const initial = readPackaging(firstVersion);
  assert.equal(initial.enabled, true, '新分配成片默认开启包装');
  assert.equal(initial.varsOverrides.title, '稳定', '包装封面读取冻结脚本主标题');
  assert.equal(initial.varsOverrides.subtitle, '标题', '包装副标题联动');
  assert.ok(Array.isArray(initial.pointCues), '默认包装卖点已持久化，预览和导出共用');
  assert.equal(initial.stickers, undefined, '求解完成前不能写入自动贴纸');
  const infeasible = await initializeBatchOutputStickers({ db, outputVersionId: firstVersion,
    resolveLayout: async () => ({ status: 'infeasible' }), });
  assert.equal(infeasible.status, 'failed');
  assert.equal(infeasible.retryable, false, '确定无解不应自动重试');
  const recoverable = await initializeBatchOutputStickers({ db, outputVersionId: firstVersion,
    resolveLayout: async () => { throw new Error('fixture layout timeout'); }, });
  assert.deepEqual(recoverable, { ...infeasible, retryable: true }, '同一有效输入报告可恢复故障');
  assert.deepEqual(readPackaging(firstVersion), initial, '求解失败时保留基础包装配置');
  const resolveLayout: typeof resolvePackagingAutoLayout = async (input) => ({
    schemaVersion: 1, status: 'resolved', runtimeBundleVersion: 2,
    inputHash: packagingAutoLayoutInputHash(input), geometryManifestHash: 'a'.repeat(64),
    outputWidth: input.outputWidth, outputHeight: input.outputHeight, elements: {},
    validation: { frameCount: 1, digest: 'fixture' },
  });
  const secondVersion = first.outputVersionIds[plans[1]];
  assert.deepEqual(await initializeBatchOutputStickers({ db, outputVersionId: secondVersion, async resolveLayout(input) {
    db.prepare(`UPDATE batch_output_versions SET arrangementJson=json_set(arrangementJson, '$.review', json('{"decision":"approved"}')) WHERE id=?`)
      .run(secondVersion);
    return resolveLayout(input);
  } }), { status: 'skipped', reason: 'reviewed' }, '审核先提交时不得写入迟到的贴纸');
  assert.equal(readPackaging(secondVersion).stickers, undefined);
  db.prepare(`UPDATE batch_output_versions SET arrangementJson=json_remove(arrangementJson, '$.review') WHERE id=?`).run(secondVersion);
  assert.deepEqual(await initializeBatchOutputStickers({ db, outputVersionId: secondVersion, async resolveLayout(input) {
    const resolution = await resolveLayout(input);
    db.prepare(`UPDATE batch_output_versions SET arrangementJson=json_set(arrangementJson, '$.packaging.layoutResolution', json(?)) WHERE id=?`)
      .run(JSON.stringify({ ...resolution, status: 'stale' }), secondVersion);
    return resolution;
  } }), { status: 'completed' }, '同内容的派生缓存更新不得拒绝已验证贴纸');

  const readView = (planId: string) => getBatchOutputArrangementView(db, 'project-1', batchId, planId);
  const otherBeforeEdit = readView(plans[1]);
  const beforeEdit = readView(plans[0]);
  const originalTask = scheduleRenderAfterCoverChange(db, 'project-1', batchId, plans[0]);
  assert.ok(originalTask && beforeEdit.coverAssetId);
  const oldSolveEntered = Promise.withResolvers<void>();
  const releaseOldSolve = Promise.withResolvers<void>();
  const framing = { scale: 1.2, offsetX: 0.1, offsetY: -0.1 };
  const titlePosition = { x: 47, y: 18, scale: 0.9 };
  let latestResolutionInput: Parameters<typeof resolvePackagingAutoLayout>[0] | undefined;
  let solverCalls = 0;
  const testCoverExecutor = createBatchRenderExecutor({
    async resolveStickerLayout(input) {
      solverCalls += 1;
      if (solverCalls === 1) {
        oldSolveEntered.resolve();
        await releaseOldSolve.promise;
      } else {
        latestResolutionInput = input;
      }
      return resolveLayout(input);
    },
  });
  const worker = { db, executors: [testCoverExecutor], concurrency: 1, log: () => {} };
  const oldWork = runPendingOnce({ ...worker, workerId: 'old-cover' });
  try {
    await Promise.race([oldSolveEntered.promise, oldWork.then(() => assert.fail('旧封面任务没有进入求解'))]);
    const edited = await editBatchOutput(db, 'project-1', batchId, plans[0], {
      type: 'set_cover', assetId: beforeEdit.coverAssetId, timeUs: beforeEdit.coverTimeUs + 250_000, framing,
      packaging: { ...initial, layouts: { [initial.template]: { cover: { title: titlePosition } } } },
      expectedOutputVersionId: firstVersion, expectedEditRevision: beforeEdit.editRevision,
    }, { wakeScheduler: () => {} });
    assert.ok(edited.coverTaskId && edited.coverTaskId !== originalTask, '真实编辑入口应排入新契约任务');
    assert.equal(await runPendingOnce({ ...worker, workerId: 'new-cover' }), 1);
    assert.equal(listBatchTasks(db, batchId).find(task => task.id === edited.coverTaskId)?.status, 'succeeded');
    const accepted = JSON.parse(listTaskAttempts(db, edited.coverTaskId)[0].resultJson!);
    assert.deepEqual(accepted.initialStickers, { status: 'completed' });
    assert.ok(fs.statSync(path.join(root, 'storage', accepted.coverRelativePath)).size > 0, '当前封面候选真实落盘');
  } finally {
    releaseOldSolve.resolve();
    await oldWork;
  }
  assert.equal(listBatchTasks(db, batchId).find(task => task.id === originalTask)?.status, 'cancelled');
  assert.equal(listTaskAttempts(db, originalTask)[0].resultJson, null, '旧封面不能落成成功结果');
  assert.equal(fs.readdirSync(path.join(root, 'storage', 'batch-renders')).length, 1, '旧封面候选必须丢弃');
  assert.equal(solverCalls, 2, '只求解旧、新各一次');
  const afterEdit = readView(plans[0]);
  assert.equal(afterEdit.coverTimeUs, beforeEdit.coverTimeUs + 250_000);
  assert.equal(afterEdit.packaging?.enabled, true, '精调后包装仍开启');
  assert.equal(afterEdit.packaging?.varsOverrides.title, initial.varsOverrides.title, '精调后标题仍在');
  assert.deepEqual(afterEdit.coverFraming, framing);
  assert.deepEqual(afterEdit.packaging?.layouts?.[initial.template]?.cover?.title, titlePosition, '保留手动标题位置');
  assert.equal(afterEdit.packaging?.stickers?.length, 6, '新封面任务成功后应补齐六张首次贴纸');
  assert.ok(latestResolutionInput && afterEdit.packaging);
  assert.equal(afterEdit.packaging.layoutResolution?.inputHash,
    packagingAutoLayoutInputHash({ ...latestResolutionInput, config: afterEdit.packaging }), '布局必须匹配当前有效输入');
  assert.equal(afterEdit.editRevision, beforeEdit.editRevision + 2, '封面与贴纸各前进一次修订');
  assert.deepEqual(readView(plans[1]), otherBeforeEdit, '同批另一条的内容与修订不受影响');

  const stickerIds = new Set<string>();
  for (const plan of plans) {
    const outputVersionId = first.outputVersionIds[plan];
    const { stickers, layoutResolution } = readPackaging(outputVersionId);
    assert.equal(layoutResolution?.status, 'resolved');
    assert.equal(stickers?.length, 6, '首次封面任务应原子保存六张贴纸与规范布局');
    assert.deepEqual(await initializeBatchOutputStickers({ db, outputVersionId, resolveLayout: () => assert.fail('已完成不得重复求解') }),
      { status: 'completed' });
    const output = first.result.outputs.find((item) => item.planId === plan)!;
    const bodyFrames = Math.floor(output.arrangement.targetDurationUs / 1e6 * FINAL_EDIT_FPS + 1e-6);
    for (const sticker of stickers) {
      assert.equal(sticker.origin.kind, 'auto');
      assert.ok(sticker.startFrame >= FINAL_EDIT_INTRO_FRAMES && sticker.endFrame <= FINAL_EDIT_INTRO_FRAMES + bodyFrames);
      assert.ok(!stickerIds.has(sticker.id), '不同成片各自保存独立贴纸实例');
      stickerIds.add(sticker.id);
    }
  }
  // 布置先完成后连续精调：已保存的贴纸不能重抽。
  const secondEdit = await editBatchOutput(db, 'project-1', batchId, plans[0], {
    type: 'set_cover', assetId: beforeEdit.coverAssetId, timeUs: beforeEdit.coverTimeUs + 300_000,
  }, { wakeScheduler: () => {} });
  const thirdEdit = await editBatchOutput(db, 'project-1', batchId, plans[0], {
    type: 'set_cover', assetId: beforeEdit.coverAssetId, timeUs: beforeEdit.coverTimeUs + 350_000,
  }, { wakeScheduler: () => {} });
  assert.ok(secondEdit.coverTaskId && thirdEdit.coverTaskId);
  await runPendingOnce({ ...worker, workerId: 'second-edit' });
  await runPendingOnce({ ...worker, workerId: 'third-edit' });
  assert.equal(listBatchTasks(db, batchId).find(task => task.id === thirdEdit.coverTaskId)?.status, 'succeeded');
  assert.equal(solverCalls, 2, '已经布置完成的成片不重复求解');
  assert.deepEqual(readView(plans[0]).packaging?.stickers, afterEdit.packaging.stickers);
  assert.equal(readView(plans[0]).editRevision, afterEdit.editRevision + 2);


  const packaged = readPackaging(firstVersion);
  assert.equal(Object.keys(first.outputVersionIds).length, 2);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM batch_output_versions`).get() as { n: number }).n, 2);
  assert.equal((db.prepare(`SELECT currentArtifactId FROM batch_output_plans WHERE id = ?`).get(plans[0]) as { currentArtifactId: string }).currentArtifactId, 'artifact-sentinel');
  const traced = db.prepare(`SELECT allocationRunId FROM batch_output_versions WHERE planId = ?`).get(plans[0]) as { allocationRunId: string };
  assert.equal(traced.allocationRunId, first.runId);

  const idempotent = persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T02:00:00.000Z') });
  assert.equal(idempotent.created, false);
  assert.equal(idempotent.runId, first.runId);
  assert.deepEqual(readPackaging(idempotent.outputVersionIds[plans[0]]).stickers, packaged.stickers, '重试使用已保存贴纸');
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM batch_output_versions`).get() as { n: number }).n, 2, '同一冻结输入不得重复增加版本');

  setBatchAssetExclusion(db, 'project-1', versionId, asset2, '用户排除');
  assert.deepEqual(listBatchAssetExclusions(db, 'project-1', versionId).map(({ assetId, reason }) => ({ assetId, reason })), [{ assetId: asset2, reason: '用户排除' }]);
  const changed = persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T03:00:00.000Z') });
  assert.notEqual(changed.runId, first.runId);
  assert.deepEqual(changed.result.exclusions, [{ assetId: asset2, reason: '用户排除' }]);
  clearBatchAssetExclusion(db, 'project-1', versionId, asset2);
  const restored = persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T03:30:00.000Z') });
  assert.equal(restored.created, false);
  assert.equal((db.prepare(`SELECT currentVersionId FROM batch_output_plans WHERE id = ?`).get(plans[0]) as { currentVersionId: string | null }).currentVersionId, first.outputVersionIds[plans[0]], '命中历史幂等运行时恢复当前候选指针');

  const beforeOther = (db.prepare(`SELECT COUNT(*) AS n FROM batch_output_versions WHERE planId = ?`).get(plans[1]) as { n: number }).n;
  const beforeOtherPointer = (db.prepare(`SELECT currentVersionId FROM batch_output_plans WHERE id = ?`).get(plans[1]) as { currentVersionId: string | null }).currentVersionId;
  const reallocated = persistOutputReallocation(db, 'project-1', versionId, plans[0], '换一种分配', { seed: 'reallocate-seed', now: () => new Date('2026-08-03T04:00:00.000Z') });
  assert.ok(reallocated.runId);
  assert.deepEqual(readBatchInitialStickerState(db, firstVersion), { status: 'skipped', reason: 'inactive' });
  assert.deepEqual(readPackaging(reallocated.outputVersionIds[plans[0]]).stickers, packaged.stickers, '换画面沿用已有贴纸');
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM batch_output_versions WHERE planId = ?`).get(plans[1]) as { n: number }).n, beforeOther, '单条重分配不得增加其他计划版本');
  assert.equal((db.prepare(`SELECT currentVersionId FROM batch_output_plans WHERE id = ?`).get(plans[1]) as { currentVersionId: string | null }).currentVersionId, beforeOtherPointer, '单条重分配不得改变其他计划当前指针');

  setBatchAssetExclusion(db, 'project-1', versionId, asset2, '临时排除');
  persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T04:00:30.000Z') });
  clearBatchAssetExclusion(db, 'project-1', versionId, asset2);
  const reactivatedInitial = persistBatchAllocation(db, 'project-1', versionId, { seed: 'store-seed', now: () => new Date('2026-08-03T04:00:45.000Z') });
  assert.equal(reactivatedInitial.runId, first.runId, '恢复原输入后应重新激活初始联合分配');
  assert.equal(
    (db.prepare(`SELECT currentAllocationRunId FROM batch_production_versions WHERE id = ?`).get(versionId) as { currentAllocationRunId: string | null }).currentAllocationRunId,
    first.runId,
  );
  const repeatedReallocation = persistOutputReallocation(db, 'project-1', versionId, plans[0], '换一种分配', { seed: 'reallocate-seed', now: () => new Date('2026-08-03T04:01:00.000Z') });
  assert.equal(repeatedReallocation.created, false, '相同目标、原因和 seed 的重试必须命中同一分配运行');
  assert.equal(repeatedReallocation.runId, reallocated.runId);
  assert.equal(
    (db.prepare(`SELECT currentAllocationRunId FROM batch_production_versions WHERE id = ?`).get(versionId) as { currentAllocationRunId: string | null }).currentAllocationRunId,
    reallocated.runId,
    '命中历史重分配运行时必须同步激活联合分配指针',
  );
  const automatic = persistOutputReallocation(db, 'project-1', versionId, plans[0], '自动重试', { now: () => new Date('2026-08-03T04:02:00.000Z') });
  const repeatedAutomatic = persistOutputReallocation(db, 'project-1', versionId, plans[0], '自动重试', { now: () => new Date('2026-08-03T04:03:00.000Z') });
  assert.equal(repeatedAutomatic.created, true, '换一批成功后再次点击必须产生新运行,画面必须继续变化');
  assert.notEqual(repeatedAutomatic.runId, automatic.runId);
  const repeatedSameState = persistOutputReallocation(db, 'project-1', versionId, plans[0], '自动重试', { seed: repeatedAutomatic.result.seed, now: () => new Date('2026-08-03T04:04:00.000Z') });
  assert.equal(repeatedSameState.created, false, '同一状态下显式同 seed 的重试仍必须幂等');
  assert.equal(repeatedSameState.runId, repeatedAutomatic.runId);

  db.prepare(`UPDATE batch_output_versions SET arrangementJson=json_set(arrangementJson,
    '$.packaging.stickers', json('[]'), '$.packaging.enabled', json('false')) WHERE id=?`)
    .run(repeatedAutomatic.outputVersionIds[plans[0]]);
  const afterClear = persistOutputReallocation(db, 'project-1', versionId, plans[0], '清空贴纸后换画面', { seed: 'after-clear' });
  const afterClearPackaging = readPackaging(afterClear.outputVersionIds[plans[0]]);
  assert.deepEqual(afterClearPackaging.stickers, [], '换画面保留用户清空的贴纸');
  assert.equal(afterClearPackaging.enabled, false, '换画面保留用户关闭包装的选择');

  // 历史避让端到端:7 素材 1 计划,连续「换一批画面」必须持续换新素材与封面,
  // 不会在两批画面之间来回切换(素材池耗尽才回退复用,由单测覆盖)。
  // 注:封面与画面共用同一素材池。3 批画面占 6 个素材位,若前两批封面又各占 1 个
  // 非画面素材,第 3 批封面必然撞上耗尽回退(设计如此)——6 素材时本断言等价于
  // 抽签(取决于随机素材 id 排序),7 素材才能在任何 id 排序下保证封面也避得开。
  const histBatchId = createBatchProduction(db, 'project-1', 'E2');
  const histVersionId = createBatchProductionVersion(db, histBatchId, { copyCount: 1 });
  const histScriptId = createProjectScript(db, 'project-1', {
    sourceKind: 'script_draft',
    sourceId: 'script-hist',
    title: '历史避让',
    bodyText: JSON.stringify({ segments: [
      { id: 'segment-1', text: '开场', startUs: 0, endUs: 2_000_000 },
      { id: 'segment-2', text: '细节', startUs: 2_000_000, endUs: 4_000_000 },
    ] }),
    sourceVersion: 'v1',
  });
  const histSnapshotId = snapshotScriptIntoBatch(db, histVersionId, { scriptId: histScriptId, copyCount: 1 });
  const histPlans = createOutputPlansForSnapshot(db, histVersionId, histSnapshotId);
  for (let index = 0; index < 7; index += 1) {
    const histAsset = createAsset(db, { projectId: 'project-1', sourceKind: 'managed', locationJson: { key: `hist-${index}` }, contentFingerprint: `sha256:hist-${index}`, mediaKind: 'video' });
    const histAnalysis = createAnalysisVersion(db, { assetId: histAsset, analyzerVersion: 'test', providerId: 'test', model: 'test', analysisJson: { durationUs: 8_000_000, usableRanges: [{ startUs: 0, endUs: 8_000_000, qualityScore: 1 }], coverFrameTimesUs: [500_000] } });
    addAssetToPool(db, histVersionId, { assetId: histAsset, analysisId: histAnalysis });
  }
  db.prepare(`UPDATE batch_production_versions SET inputState = 'frozen', frozenAt = '2026-08-03T04:30:00.000Z' WHERE id = ?`).run(histVersionId);
  db.prepare(`UPDATE batch_productions SET status = 'running', currentVersionId = ? WHERE id = ?`).run(histVersionId, histBatchId);
  const currentArrangementOf = (planId: string) => {
    const row = db.prepare(`
      SELECT ov.arrangementJson FROM batch_output_plans p
      JOIN batch_output_versions ov ON ov.id = p.currentVersionId WHERE p.id = ?
    `).get(planId) as { arrangementJson: string };
    return JSON.parse(row.arrangementJson) as { clips: Array<{ assetId: string }>; cover: { assetId: string | null } };
  };
  const histFirst = persistBatchAllocation(db, 'project-1', histVersionId, { seed: 'hist-seed', now: () => new Date('2026-08-03T05:00:00.000Z') });
  assert.equal(histFirst.created, true);
  assert.equal(readPackaging(histFirst.outputVersionIds[histPlans[0]]).enabled, true, '短成片也应默认开启包装');
  assert.equal(readPackaging(histFirst.outputVersionIds[histPlans[0]]).stickers, undefined, '短于六秒的正文不自动布置');
  const histV1 = currentArrangementOf(histPlans[0]);
  const histRealloc2 = persistOutputReallocation(db, 'project-1', histVersionId, histPlans[0], '换一批画面', { now: () => new Date('2026-08-03T05:01:00.000Z') });
  assert.equal(histRealloc2.created, true);
  const histV2 = currentArrangementOf(histPlans[0]);
  const histRealloc3 = persistOutputReallocation(db, 'project-1', histVersionId, histPlans[0], '换一批画面', { now: () => new Date('2026-08-03T05:02:00.000Z') });
  assert.equal(histRealloc3.created, true);
  const histV3 = currentArrangementOf(histPlans[0]);
  const histSet1 = new Set(histV1.clips.map((clip) => clip.assetId));
  const histSet2 = new Set(histV2.clips.map((clip) => clip.assetId));
  assert.ok([...histSet2].every((assetId) => !histSet1.has(assetId)), '第一次换一批避开 v1 素材');
  assert.ok(
    histV3.clips.every((clip) => !histSet1.has(clip.assetId) && !histSet2.has(clip.assetId)),
    '第二次换一批必须避开 v1+v2 历史素材,不再来回切换',
  );
  assert.ok(
    v1CoverNotRepeated(histV1, histV2, histV3),
    '换一批画面时封面同样逐次避开历史封面素材',
  );
  function v1CoverNotRepeated(...arrangements: Array<{ cover: { assetId: string | null } }>): boolean {
    return new Set(arrangements.map((arrangement) => arrangement.cover.assetId)).size === arrangements.length;
  }

  // 存量不同分镜组的视频补齐权威同源来源后，「换一批」也只能自动选一个版本。
  db.exec(`
    CREATE TABLE shot_sets (id TEXT, projectId TEXT);
    CREATE TABLE shots (id TEXT, shotSetId TEXT, sourceImageId TEXT);
    CREATE TABLE video_jobs (id TEXT, shotId TEXT);
  `);
  const sameSourcePool = db.prepare('SELECT assetId, analysisId FROM batch_asset_pool_items WHERE batchVersionId = ?')
    .all(histVersionId) as Array<{ assetId: string; analysisId: string }>;
  for (const [index, item] of sameSourcePool.entries()) {
    const setId = `same-source-set-${index}`;
    const shotId = `same-source-shot-${index}`;
    const jobId = `same-source-job-${index}`;
    db.prepare('INSERT INTO shot_sets VALUES (?, ?)').run(setId, 'project-1');
    db.prepare('INSERT INTO shots VALUES (?, ?, ?)').run(shotId, setId, 'original-image');
    db.prepare('INSERT INTO video_jobs VALUES (?, ?)').run(jobId, shotId);
    db.prepare(`INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt)
      VALUES (?,?,'module4',?,'healthy',?)`).run(jobId, item.assetId,
        JSON.stringify({ kind: 'module4', videoJobId: jobId, shotSetId: setId, relativePath: `videos/${jobId}.mp4` }), '2026-09-29');
  }
  const sourceReallocation = persistOutputReallocation(db, 'project-1', histVersionId, histPlans[0], '同源排片');
  assert.equal(sourceReallocation.ruleVersion, 'batch-allocation-v5');
  assert.equal(sourceReallocation.result.outputs.find(o => o.planId === histPlans[0])?.status, 'available');
  assert.equal(new Set(currentArrangementOf(histPlans[0]).clips.map(c => c.assetId)).size, 1,
    '跨组同原图的视频不能被自动放入同一成片');
  const pointerBeforeShortage = (db.prepare('SELECT currentVersionId FROM batch_output_plans WHERE id = ?')
    .get(histPlans[0]) as { currentVersionId: string }).currentVersionId;
  const countBeforeShortage = (db.prepare('SELECT count(*) AS n FROM batch_output_versions WHERE planId = ?')
    .get(histPlans[0]) as { n: number }).n;
  for (const item of sameSourcePool) {
    db.prepare('UPDATE batch_asset_analysis SET analysisJson = ? WHERE id = ?').run(JSON.stringify({
      durationUs: 2_000_000, usableRanges: [{ startUs: 0, endUs: 2_000_000, qualityScore: 1 }],
    }), item.analysisId);
  }
  const shortage = persistOutputReallocation(db, 'project-1', histVersionId, histPlans[0], '素材不足');
  assert.equal(shortage.result.outputs.find(o => o.planId === histPlans[0])?.status, 'blocked');
  assert.ok(shortage.result.blockers.some(message => message.includes('不同原图')));
  assert.equal((db.prepare('SELECT currentVersionId FROM batch_output_plans WHERE id = ?')
    .get(histPlans[0]) as { currentVersionId: string }).currentVersionId, pointerBeforeShortage,
    '自动排不满时保留用户原有成片');
  assert.equal((db.prepare('SELECT count(*) AS n FROM batch_output_versions WHERE planId = ?')
    .get(histPlans[0]) as { n: number }).n, countBeforeShortage, '不得保存缺画面的半成品');

  const freshOutput = (label: string, endUs = 6_000_000) => {
    const fixtureBatch = createBatchProduction(db, 'project-1', label);
    const fixtureVersion = createBatchProductionVersion(db, fixtureBatch, { copyCount: 1 });
    const fixtureScript = createProjectScript(db, 'project-1', {
      sourceKind: 'script_draft', sourceId: label, sourceVersion: 'v1', title: '首次贴纸保护',
      bodyText: JSON.stringify({ segments: [{ id: 'body', text: '正文', startUs: 0, endUs }] }),
    });
    const fixtureSnapshot = snapshotScriptIntoBatch(db, fixtureVersion, { scriptId: fixtureScript, copyCount: 1 });
    const [planId] = createOutputPlansForSnapshot(db, fixtureVersion, fixtureSnapshot);
    addAssetToPool(db, fixtureVersion, { assetId: asset1, analysisId: analysis1 });
    addAssetToPool(db, fixtureVersion, { assetId: asset2, analysisId: analysis2 });
    db.prepare("UPDATE batch_production_versions SET inputState='frozen', frozenAt='2026-08-03' WHERE id=?").run(fixtureVersion);
    db.prepare("UPDATE batch_productions SET status='running', currentVersionId=? WHERE id=?").run(fixtureVersion, fixtureBatch);
    const outputVersionId = persistBatchAllocation(db, 'project-1', fixtureVersion, { seed: label }).outputVersionIds[planId];
    assert.ok(outputVersionId);
    const read = () => getBatchOutputArrangementView(db, 'project-1', fixtureBatch, planId);
    const savePackaging = (patch: Partial<FinalEditPackagingConfig>) => editBatchOutput(db, 'project-1', fixtureBatch, planId, {
      type: 'set_packaging', config: { ...read().packaging!, ...patch },
      expectedOutputVersionId: outputVersionId, expectedEditRevision: read().editRevision,
    }, { wakeScheduler: () => {} });
    return { batchId: fixtureBatch, planId, outputVersionId, read, savePackaging };
  };
  const recovery = freshOutput('cover-failure-recovery');
  const recoveryCover = scheduleRenderAfterCoverChange(db, 'project-1', recovery.batchId, recovery.planId);
  assert.ok(recoveryCover);
  let recoveryCalls = 0;
  const recoveryExecutor = createBatchRenderExecutor({
    async resolveStickerLayout(input) {
      if (++recoveryCalls === 1) throw new Error('fixture layout timeout');
      return resolveLayout(input);
    },
  });
  const recoveryWorker = { ...worker, executors: [recoveryExecutor] };
  const exitAfterCover = new AbortController();
  const coverOnlyExecutor: typeof recoveryExecutor = {
    ...recoveryExecutor,
    async execute(context) {
      const result = await recoveryExecutor.execute(context);
      assert.equal(context.claim.task.targetKind, 'output_version_cover');
      return { ...result, afterSucceeded: () => { exitAfterCover.abort(); } };
    },
  };
  assert.equal(await runPendingOnce({ ...recoveryWorker, executors: [coverOnlyExecutor],
    signal: exitAfterCover.signal, workerId: 'cover-before-restart' }), 1);
  const originalCoverResult = listTaskAttempts(db, recoveryCover)[0];
  assert.equal(originalCoverResult.status, 'succeeded');
  assert.equal(JSON.parse(originalCoverResult.resultJson!).initialStickers.status, 'failed');
  assert.equal(recovery.read().packaging?.stickers, undefined);
  const coverFiles = fs.readdirSync(path.join(root, 'storage', 'batch-renders')).sort();
  assert.equal(scheduleRenderAfterCoverChange(db, 'project-1', recovery.batchId, recovery.planId), recoveryCover);
  assert.equal(await runPendingOnce({ ...recoveryWorker, workerId: 'layout-after-restart' }), 1,
    '封面成功后应有独立的持久布局工作');
  assert.equal(recoveryCalls, 2);
  assert.equal(recovery.read().packaging?.stickers?.length, 6);
  assert.deepEqual(listTaskAttempts(db, recoveryCover), [originalCoverResult]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'storage', 'batch-renders')).sort(), coverFiles,
    '布局补试复用封面产物，不抽帧或渲染整片');

  const coverRace = freshOutput('three-cover-contracts');
  const firstRaceCover = scheduleRenderAfterCoverChange(db, 'project-1', coverRace.batchId, coverRace.planId);
  assert.ok(firstRaceCover);
  let raceCalls = 0;
  const raceEdit = (timeUs: number, opened = coverRace.read()) => editBatchOutput(db, 'project-1', coverRace.batchId, coverRace.planId, {
    type: 'set_cover', assetId: opened.coverAssetId!, timeUs,
    expectedOutputVersionId: opened.outputVersionId!, expectedEditRevision: opened.editRevision,
  }, { wakeScheduler: () => {} });
  const raceWorker = { ...worker, executors: [createBatchRenderExecutor({
    async resolveStickerLayout(input) {
      const call = ++raceCalls;
      const result = await resolveLayout(input);
      if (call === 1 || call === 2) await raceEdit(200_000 + call * 200_000);
      return result;
    },
  })] };
  await runPendingOnce({ ...raceWorker, workerId: 'frame-superseded-twice' });
  assert.equal(coverRace.read().coverTimeUs, 600_000);
  assert.equal(listTaskAttempts(db, firstRaceCover)[0].status, 'interrupted');
  assert.equal(raceCalls, 3, '两次封面换帧作废不应耗尽当前布局的自动预算');
  assert.equal(coverRace.read().packaging?.stickers?.length, 6);

  for (const status of ['budget_exceeded', 'infeasible'] as const) {
    const failedAcrossCover = freshOutput('failed-layout-superseded-cover-' + status);
    assert.ok(scheduleRenderAfterCoverChange(db, 'project-1', failedAcrossCover.batchId, failedAcrossCover.planId));
    let failedSolveCalls = 0;
    await runPendingOnce({ ...worker, workerId: 'failed-layout-superseded-cover-' + status, executors: [createBatchRenderExecutor({
      async resolveStickerLayout() {
        if (++failedSolveCalls === 1) {
          const view = failedAcrossCover.read();
          await editBatchOutput(db, 'project-1', failedAcrossCover.batchId, failedAcrossCover.planId, {
            type: 'set_cover', assetId: view.coverAssetId!, timeUs: 600_000,
            expectedOutputVersionId: failedAcrossCover.outputVersionId, expectedEditRevision: view.editRevision,
          }, { wakeScheduler: () => {} });
        }
        return { status };
      },
    })] });
    assert.equal(failedSolveCalls, status === 'infeasible' ? 1 : 2, '封面作废不能重置真实的求解失败');
    assert.equal(failedAcrossCover.read().packaging?.stickers, undefined);
    assert.equal(failedAcrossCover.read().stickerRecovery?.action, 'recover_initial_stickers');
    assert.equal(failedAcrossCover.read().stickerRecovery?.reason, status === 'infeasible' ? 'infeasible' : 'failed');
  }

  // 两个 worker 同时处理同一成片的不同截帧。布局输入相同时，首轮没结束前不能抢用补试。
  for (const outcome of ['infeasible', 'budget_exceeded', 'resolved'] as const) {
    const f = freshOutput('parallel-covers-' + outcome);
    scheduleRenderAfterCoverChange(db, 'project-1', f.batchId, f.planId);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const executors = [createBatchRenderExecutor({
      async resolveStickerLayout(input) {
        if (++calls === 1) {
          entered.resolve();
          await release.promise;
          if (outcome !== 'resolved') return { status: outcome };
        }
        return resolveLayout(input);
      },
    })];
    const original = runPendingOnce({ ...worker, workerId: 'first-' + outcome, executors });
    try {
      await Promise.race([entered.promise, original.then(() => assert.fail('首次布局没有开始'))]);
      const view = f.read();
      await editBatchOutput(db, 'project-1', f.batchId, f.planId, {
        type: 'set_cover', assetId: view.coverAssetId!, timeUs: view.coverTimeUs + 250_000,
        expectedOutputVersionId: f.outputVersionId, expectedEditRevision: view.editRevision,
      }, { wakeScheduler() {} });
      await runPendingOnce({ ...worker, workerId: 'next-' + outcome, executors });
      assert.equal(calls, 1, '同一输入只能有一次在途求解');
      assert.equal(f.read().stickerRecovery?.status, 'waiting');
    } finally {
      release.resolve();
      await original;
    }
    assert.equal(calls, outcome === 'infeasible' ? 1 : 2);
    assert.equal(f.read().packaging?.stickers?.length, outcome === 'infeasible' ? undefined : 6);
  }

  const packagingOnly = freshOutput('packaging-only-recovery');
  await packagingOnly.savePackaging({ enabled: false });
  const disabledCover = scheduleRenderAfterCoverChange(db, 'project-1', packagingOnly.batchId, packagingOnly.planId);
  assert.ok(disabledCover);
  assert.equal(await runPendingOnce({ ...recoveryWorker, workerId: 'disabled-cover' }), 1);
  assert.equal(recoveryCalls, 2, '包装关闭时只产生普通封面');
  const disabledCoverAttempts = listTaskAttempts(db, disabledCover);
  assert.equal(disabledCoverAttempts[0].status, 'succeeded');
  const enabledPackaging = await packagingOnly.savePackaging({ enabled: true });
  assert.equal(enabledPackaging.coverTaskId, null, '只开启包装不应抽取新封面');
  assert.equal(await runPendingOnce({ ...recoveryWorker, workerId: 'packaging-only' }), 1,
    '已保存封面且只改包装时也应排入首次布局');
  assert.equal(recoveryCalls, 3);
  assert.equal(packagingOnly.read().packaging?.stickers?.length, 6);
  assert.deepEqual(listTaskAttempts(db, disabledCover), disabledCoverAttempts);

  const exhausted = freshOutput('exhausted-layout');
  let exhaustedCalls = 0;
  const failingWorker = { ...worker, executors: [createBatchRenderExecutor({
    async resolveStickerLayout() {
      exhaustedCalls += 1;
      return { status: 'budget_exceeded' };
    },
  })] };
  await exhausted.savePackaging({
    varsOverrides: { ...exhausted.read().packaging!.varsOverrides, title: '自定义标题' },
    layoutRuntimeBundleVersion: 2, pointCues: [{ id: 'stale-point', text: '取放便利', startSec: 1, endSec: 3 }],
  });
  assert.deepEqual(exhausted.read().stickerRecovery, { status: 'waiting' }, '长片的排队状态优先于卖点缓存过期');
  assert.equal(await runPendingOnce({ ...failingWorker, workerId: 'two-layout-attempts' }), 2);
  assert.equal(exhaustedCalls, 2);
  assert.equal(exhausted.read().stickerRecovery?.status, 'manual');
  assert.equal(exhausted.read().stickerRecovery?.action, 'recover_initial_stickers');
  assert.equal(recovery.read().stickerRecovery?.status, 'completed', '两个成片各自展示当前状态');
  const exhaustedCover = scheduleRenderAfterCoverChange(db, 'project-1', exhausted.batchId, exhausted.planId);
  assert.ok(exhaustedCover);
  const reopened = new Database(path.join(root, 'workbench.db'));
  try {
    assert.equal(await runPendingOnce({ ...failingWorker, db: reopened, workerId: 'layout-budget-after-restart' }), 1);
    assert.equal(exhaustedCalls, 2, '持久预算耗尽后，换 worker 和再生成一次合法封面均不重复求解');
    assert.equal(await runPendingOnce({ ...failingWorker, db: reopened, workerId: 'empty-after-restart' }), 0);
  } finally { reopened.close(); }
  assert.equal(exhausted.read().packaging?.stickers, undefined);
  assert.equal(exhausted.read().packaging?.varsOverrides.title, '自定义标题');

  const infeasibleWork = freshOutput('infeasible-layout');
  let infeasibleCalls = 0;
  const infeasibleWorker = { ...worker, executors: [createBatchRenderExecutor({
    async resolveStickerLayout() {
      infeasibleCalls += 1;
      return { status: 'infeasible' };
    },
  })] };
  await infeasibleWork.savePackaging({ varsOverrides: { ...infeasibleWork.read().packaging!.varsOverrides, title: '空间已满' } });
  assert.equal(await runPendingOnce({ ...infeasibleWorker, workerId: 'infeasible-layout' }), 1);
  assert.equal(infeasibleCalls, 1);
  assert.equal(infeasibleWork.read().stickerRecovery?.reason, 'infeasible');

  // 无解已持久化，随后在封面抽帧前停机。重启只需继续封面任务。
  const noRoom = freshOutput('shutdown-after-infeasible');
  const noRoomCover = scheduleRenderAfterCoverChange(db, 'project-1', noRoom.batchId, noRoom.planId)!;
  const shutdown = new AbortController();
  const stopAfterSolve: typeof recoveryExecutor = {
    ...infeasibleWorker.executors[0],
    execute(context) {
      return infeasibleWorker.executors[0].execute({
        ...context,
        reportProgress(progress, options) {
          context.reportProgress(progress, options);
          if (progress.initialStickerSolveOutcome === 'infeasible') shutdown.abort();
        },
      });
    },
  };
  await runPendingOnce({ ...worker, executors: [stopAfterSolve], workerId: 'stop-before-cover', shutdownSignal: shutdown.signal });
  assert.equal(listTaskAttempts(db, noRoomCover)[0].status, 'interrupted');
  const callsAtShutdown = infeasibleCalls;
  await runPendingOnce({ ...infeasibleWorker, workerId: 'resume-cover-only' });
  assert.equal(infeasibleCalls, callsAtShutdown, '同一输入已判无解，重启不能再求解');
  assert.equal(noRoom.read().stickerRecovery?.reason, 'infeasible');
  assert.ok(listTaskAttempts(db, noRoomCover).some(attempt => attempt.status === 'succeeded'));

  const atomic = freshOutput('atomic-layout-edit');
  const beforeAtomicEdit = atomic.read();
  db.exec(`CREATE TEMP TRIGGER reject_layout_enqueue BEFORE INSERT ON batch_tasks
    WHEN NEW.targetKind='output_version_stickers' BEGIN SELECT RAISE(ABORT, 'fixture queue rollback'); END`);
  try {
    await assert.rejects(atomic.savePackaging({ varsOverrides: { ...beforeAtomicEdit.packaging!.varsOverrides, title: '还未提交' } }),
      /fixture queue rollback/);
  } finally { db.exec('DROP TRIGGER reject_layout_enqueue'); }
  assert.deepEqual(atomic.read(), beforeAtomicEdit, '排队写入失败时编辑未提交');
  await assert.rejects(editBatchOutput(db, 'project-1', atomic.batchId, atomic.planId, {
    type: 'set_packaging', config: { ...beforeAtomicEdit.packaging!, varsOverrides: { title: '已提交' } },
    expectedOutputVersionId: atomic.outputVersionId, expectedEditRevision: beforeAtomicEdit.editRevision,
  }, { wakeScheduler() { throw new Error('fixture worker exits before wake'); }, log() {} }), /已保存/);
  assert.equal(atomic.read().stickerRecovery?.status, 'waiting');
  const nextProcess = new Database(path.join(root, 'workbench.db'));
  try {
    assert.equal(await runPendingOnce({ ...recoveryWorker, db: nextProcess, workerId: 'worker-after-edit-commit' }), 1);
  } finally { nextProcess.close(); }
  assert.equal(atomic.read().packaging?.stickers?.length, 6, '提交后未能唤醒的任务由下一 worker 恢复');

  for (const action of ['disable', 'clear', 'manual', 'review', 'title', 'reallocate'] as const) {
    const controlled = freshOutput('controlled-layout-' + action);
    const enteredRetry = Promise.withResolvers<void>();
    const finishRetry = Promise.withResolvers<void>();
    let calls = 0;
    const controlledWorker = { ...worker, executors: [createBatchRenderExecutor({
      async resolveStickerLayout(input) {
        if (++calls === 1) return { status: 'budget_exceeded' };
        if (calls === 2) { enteredRetry.resolve(); await finishRetry.promise; }
        return resolveLayout(input);
      },
    })] };
    const title = '等待补试';
    await controlled.savePackaging({ varsOverrides: { ...controlled.read().packaging!.varsOverrides, title } });
    const running = runPendingOnce({ ...controlledWorker, workerId: 'layout-control-' + action });
    try {
      await Promise.race([enteredRetry.promise, running.then(() => assert.fail('补试没有启动'))]);
      if (action === 'disable') await controlled.savePackaging({ enabled: false });
      if (action === 'clear') await controlled.savePackaging({ stickers: [] });
      if (action === 'manual') {
        const sticker = { ...readPackaging(firstVersion).stickers![0], origin: { kind: 'manual' } as const, centerXPct: 20 };
        await controlled.savePackaging({ stickers: [sticker] });
      }
      if (action === 'review') setBatchPlanReviews(db, 'project-1', controlled.batchId, {
        planIds: [controlled.planId], decision: 'approved',
      });
      if (action === 'title') await controlled.savePackaging({ varsOverrides: { title: '最新标题' } });
      if (action === 'reallocate') persistOutputReallocation(db, 'project-1', controlled.read().batchVersionId, controlled.planId, '测试换片');
    } finally {
      finishRetry.resolve();
      await running;
    }
    const current = controlled.read();
    assert.equal(calls, action === 'title' ? 3 : 2, '只对最新有效包装输入求解');
    assert.equal(current.packaging?.stickers?.length, action === 'title' ? 6 : action === 'clear' ? 0 : action === 'manual' ? 1 : undefined);
    if (action === 'title') assert.equal(current.packaging?.varsOverrides.title, '最新标题');
    if (action === 'manual') assert.equal(current.packaging?.stickers?.[0].centerXPct, 20);
    if (action === 'review') assert.equal(current.stickerRecovery?.reason, 'reviewed');
    if (action === 'disable') {
      assert.equal(current.packaging?.enabled, false);
      await controlled.savePackaging({ enabled: true });
      assert.equal(await runPendingOnce({ ...controlledWorker, workerId: 'same-input-after-toggle' }), 0);
      assert.equal(calls, 2, '重新启用相同配置不会重置已用完的预算');
    }
    if (action === 'reallocate') assert.notEqual(current.outputVersionId, controlled.outputVersionId);
  }

  const interrupted = freshOutput('restart-during-layout-retry');
  const retryStarted = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  let interruptedCalls = 0;
  await interrupted.savePackaging({ varsOverrides: { title: '重启时已经开始补试' } });
  const retryWorker = { ...worker, executors: [createBatchRenderExecutor({
    async resolveStickerLayout(input) {
      if (++interruptedCalls === 1) return { status: 'budget_exceeded' };
      retryStarted.resolve();
      await releaseRetry.promise;
      return resolveLayout(input);
    },
  })] };
  const interruptedRun = runPendingOnce({ ...retryWorker, workerId: 'interrupted-mid-solve' });
  try {
    await Promise.race([retryStarted.promise, interruptedRun.then(() => assert.fail('未进入补试'))]);
    const restarted = new Database(path.join(root, 'workbench.db'));
    try {
      assert.equal(recoverInterruptedWork(restarted), 1);
      assert.equal(await runPendingOnce({ ...retryWorker, db: restarted, workerId: 'claim-after-interruption' }), 1);
    } finally { restarted.close(); }
  } finally {
    releaseRetry.resolve();
    await interruptedRun;
  }
  assert.equal(interruptedCalls, 2, '求解已经启动的补试在进程恢复后不能再次计算');
  assert.equal(interrupted.read().stickerRecovery?.action, 'recover_initial_stickers');
  assert.equal(interrupted.read().packaging?.stickers, undefined, '已丢失租约的旧求解不能提交');

  const unexpectedLayout = () => assert.fail('明确跳过时不得求解');
  const short = freshOutput('143-frames', 5_958_334);
  assert.equal(Math.floor(short.read().visualDurationUs * FINAL_EDIT_FPS / 1e6), 143);
  assert.deepEqual(await initializeBatchOutputStickers({ db, outputVersionId: short.outputVersionId, resolveLayout: unexpectedLayout }),
    { status: 'skipped', reason: 'short' });

  const simultaneous = freshOutput('144-frames');
  assert.equal(simultaneous.read().visualDurationUs * FINAL_EDIT_FPS / 1e6, 144);
  const concurrentOptions = { db, outputVersionId: simultaneous.outputVersionId, resolveLayout };
  const [left, right] = await Promise.all([
    prepareBatchOutputStickers(concurrentOptions), prepareBatchOutputStickers(concurrentOptions),
  ]);
  await editBatchOutput(db, 'project-1', simultaneous.batchId, simultaneous.planId,
    { type: 'set_narration_gain', gainDb: 3 }, { wakeScheduler: () => {} });
  assert.deepEqual(right.commit(), { status: 'completed' });
  const afterOneCommit = simultaneous.read();
  assert.deepEqual(left.commit(), { status: 'completed' });
  assert.deepEqual(simultaneous.read(), afterOneCommit, '两个已求解候选只提交一次');
  assert.equal(afterOneCommit.narration.gainDb, 3);
  assert.equal(afterOneCommit.editRevision, 2);

  const manualFixture = freshOutput('changed-input-and-manual');
  const prepared = await prepareBatchOutputStickers({ db, outputVersionId: manualFixture.outputVersionId, resolveLayout });
  await manualFixture.savePackaging({ varsOverrides: { ...manualFixture.read().packaging!.varsOverrides, title: '手动标题' } });
  const changedInput = prepared.commit();
  assert.equal(changedInput.status, 'pending', '输入变化应留下按当前身份重新求解的机会');
  assert.equal(manualFixture.read().packaging?.stickers, undefined);
  const pendingManual = await prepareBatchOutputStickers({
    db, outputVersionId: manualFixture.outputVersionId, resolveLayout,
  });
  const manual = { ...afterOneCommit.packaging!.stickers![0], origin: { kind: 'manual' as const } };
  await manualFixture.savePackaging({ stickers: [manual] });
  assert.deepEqual(pendingManual.commit(), { status: 'skipped', reason: 'handled' });
  assert.deepEqual(manualFixture.read().packaging?.stickers, [manual]);
  await manualFixture.savePackaging({ stickers: [] });
  assert.deepEqual(await initializeBatchOutputStickers({ db, outputVersionId: manualFixture.outputVersionId, resolveLayout: unexpectedLayout }),
    { status: 'skipped', reason: 'handled' });
  assert.deepEqual(manualFixture.read().packaging?.stickers, []);

  const restoredStickers = freshOutput('restore-sticker-snapshot');
  const beforeRestore = await prepareBatchOutputStickers({ db, outputVersionId: restoredStickers.outputVersionId, resolveLayout });
  const restoreStickers = (snapshot: { stickers?: FinalEditPackagingConfig['stickers'] }) => restoreBatchOutputStickers(
    db, 'project-1', restoredStickers.batchId, { targets: [{
      planId: restoredStickers.planId, expectedOutputVersionId: restoredStickers.outputVersionId,
      expectedEditRevision: restoredStickers.read().editRevision, snapshot,
    }] },
  );
  const saved = restoreStickers({ stickers: [manual] });
  restoreStickers(saved.targets[0].before);
  assert.equal(restoredStickers.read().packaging?.stickers, undefined);
  assert.deepEqual(beforeRestore.commit(), { status: 'skipped', reason: 'handled' }, '复制撤销恢复无字段时保留已处理意图');

  const disabled = freshOutput('explicit-disable');
  const disabledWork = await prepareBatchOutputStickers({ db, outputVersionId: disabled.outputVersionId, resolveLayout });
  await disabled.savePackaging({ enabled: false });
  assert.deepEqual(disabledWork.commit(), { status: 'skipped', reason: 'disabled' });
  assert.equal(disabled.read().packaging?.stickers, undefined);

  const reviewed = freshOutput('reviewed-before-result');
  const reviewedWork = await prepareBatchOutputStickers({ db, outputVersionId: reviewed.outputVersionId, resolveLayout });
  for (const decision of ['approved', null, 'rework'] as const) {
    setBatchPlanReviews(db, 'project-1', reviewed.batchId, { planIds: [reviewed.planId], decision });
    assert.deepEqual(reviewedWork.commit(), { status: 'skipped', reason: 'reviewed' });
    assert.equal(reviewed.read().packaging?.stickers, undefined);
  }

  for (const decision of [null, 'rework'] as const) {
    const unreviewed = freshOutput('review-then-edit-' + decision);
    setBatchPlanReviews(db, 'project-1', unreviewed.batchId, { planIds: [unreviewed.planId], decision: 'approved' });
    setBatchPlanReviews(db, 'project-1', unreviewed.batchId, { planIds: [unreviewed.planId], decision });
    const before = unreviewed.read();
    await editBatchOutput(db, 'project-1', unreviewed.batchId, unreviewed.planId, {
      type: 'set_cover', assetId: before.coverAssetId!, timeUs: 400_000,
      expectedOutputVersionId: unreviewed.outputVersionId, expectedEditRevision: before.editRevision,
    }, { wakeScheduler: () => {} });
    await runPendingOnce({ ...recoveryWorker, workerId: 'review-then-edit-' + decision });
    assert.equal(unreviewed.read().packaging?.stickers, undefined, '清除审核展示后仍需显式补齐');
    assert.equal(unreviewed.read().stickerRecovery?.action, 'recover_initial_stickers');
  }

  const reverse = freshOutput('auto-layout-before-cover-save');
  const drawerOpened = reverse.read();
  assert.ok(scheduleRenderAfterCoverChange(db, 'project-1', reverse.batchId, reverse.planId));
  await runPendingOnce({ ...recoveryWorker, workerId: 'auto-layout-before-cover-save' });
  const autoSaved = reverse.read();
  assert.equal(autoSaved.packaging?.stickers?.length, 6);
  const frozenEdit = {
    type: 'set_cover' as const, assetId: drawerOpened.coverAssetId!, timeUs: 400_000,
    expectedOutputVersionId: reverse.outputVersionId, expectedEditRevision: drawerOpened.editRevision,
    expectedCoverEditBasis: drawerOpened.coverEditBasis,
  };
  // 审核和派生变化可能不增加内容修订，不能借用首次贴纸的合并例外。
  const reviewedReverse = freshOutput('auto-layout-then-review');
  const beforeReviewedReverse = reviewedReverse.read();
  assert.ok(scheduleRenderAfterCoverChange(db, 'project-1', reviewedReverse.batchId, reviewedReverse.planId));
  await runPendingOnce({ ...recoveryWorker, workerId: 'auto-layout-then-review' });
  setBatchPlanReviews(db, 'project-1', reviewedReverse.batchId, { planIds: [reviewedReverse.planId], decision: 'approved' });
  await assert.rejects(editBatchOutput(db, 'project-1', reviewedReverse.batchId, reviewedReverse.planId, {
    ...frozenEdit, assetId: beforeReviewedReverse.coverAssetId!, expectedOutputVersionId: reviewedReverse.outputVersionId,
    expectedCoverEditBasis: beforeReviewedReverse.coverEditBasis,
  }, { wakeScheduler: () => {} }), /成片已被修改/);
  await assert.rejects(editBatchOutput(db, 'project-1', reverse.batchId, reverse.planId,
    { ...frozenEdit, packaging: drawerOpened.packaging! }, { wakeScheduler: () => {} }), /成片已被修改/);
  await assert.rejects(editBatchOutput(db, 'project-1', reverse.batchId, reverse.planId,
    { ...frozenEdit, expectedCoverEditBasis: undefined }, { wakeScheduler: () => {} }), /成片已被修改/);
  const rebasedCover = await editBatchOutput(db, 'project-1', reverse.batchId, reverse.planId, frozenEdit, { wakeScheduler: () => {} });
  assert.deepEqual(rebasedCover.coverRebase, { beforeEditRevision: autoSaved.editRevision, packaging: autoSaved.packaging });
  assert.equal(reverse.read().coverTimeUs, frozenEdit.timeUs);
  assert.deepEqual(reverse.read().packaging, autoSaved.packaging);
  await assert.rejects(editBatchOutput(db, 'project-1', reverse.batchId, reverse.planId, frozenEdit,
    { wakeScheduler: () => {} }), /成片已被修改/);
  await runPendingOnce({ ...recoveryWorker, workerId: 'cover-after-auto-layout' });

  const stopped = freshOutput('stopped-before-result');
  const stoppedWork = await prepareBatchOutputStickers({ db, outputVersionId: stopped.outputVersionId, resolveLayout });
  stopBatch(db, 'project-1', stopped.batchId);
  assert.deepEqual(stoppedWork.commit(), { status: 'skipped', reason: 'inactive' });
  assert.equal(stopped.read().packaging?.stickers, undefined);

  const revoked = freshOutput('permission-revoked');
  let hasAccess = true;
  const access = { ...createLocalAccessContext(), assertAccess() {
    if (!hasAccess) throw new Error('fixture access revoked');
  } };
  await runWithAccessContext(access, async () => {
    const work = await prepareBatchOutputStickers({ db, outputVersionId: revoked.outputVersionId, resolveLayout });
    hasAccess = false;
    assert.throws(work.commit, /fixture access revoked/);
  });
  assert.equal(revoked.read().packaging?.stickers, undefined);

  // 真实封面任务的取消和成功落账回滚均不能留下贴纸、文件或完成结果。
  for (const failure of ['cancel', 'rollback'] as const) {
    const guarded = freshOutput(failure + '-cover');
    const taskId = scheduleRenderAfterCoverChange(db, 'project-1', guarded.batchId, guarded.planId);
    assert.ok(taskId);
    const renderRoot = path.join(root, 'storage', 'batch-renders');
    const filesBefore = fs.readdirSync(renderRoot).sort();
    const executor = createBatchRenderExecutor({
      async resolveStickerLayout(input) {
        if (failure === 'cancel') cancelTask(db, 'project-1', taskId);
        return resolveLayout(input);
      },
    });
    if (failure === 'rollback') {
      db.exec(`CREATE TEMP TRIGGER reject_sticker_cover_commit BEFORE UPDATE OF status ON batch_task_attempts
        WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT, 'fixture success rollback'); END`);
    }
    await runPendingOnce({ ...worker, workerId: failure, executors: [executor] });
    if (failure === 'rollback') db.exec('DROP TRIGGER reject_sticker_cover_commit');
    const attempt = listTaskAttempts(db, taskId)[0];
    assert.equal(attempt.status, failure === 'cancel' ? 'interrupted' : 'failed');
    assert.equal(listBatchTasks(db, guarded.batchId).find(task => task.id === taskId)?.status,
      failure === 'cancel' ? 'cancelled' : 'failed');
    if (failure === 'rollback') assert.match(attempt.errorMessage ?? '', /fixture success rollback/);
    assert.equal(attempt.resultJson, null);
    assert.equal(guarded.read().packaging?.stickers, undefined);
    assert.equal(guarded.read().editRevision, 0);
    assert.deepEqual(fs.readdirSync(renderRoot).sort(), filesBefore);
  }

  console.log('batch allocation store tests passed');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
