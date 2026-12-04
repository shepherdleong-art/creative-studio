import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-auto-proxy-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const { ensureBatchSchemaReady } = await import('../lib/batch-production/schema.ts');
const { createAsset, createAnalysisVersion } = await import('../lib/batch-production/assets.ts');
const { createBatchProduction, createBatchProductionVersion, addAssetToPool } = await import('../lib/batch-production/versions.ts');
const { createBatchTask } = await import('../lib/batch-production/tasks.ts');
const scheduler = await import('../lib/batch-production/scheduler.ts');
const cache = await import('../lib/batch-production/proxy-cache.ts');
const { setResourceAccessContext, createLocalAccessContext } = await import('../lib/media-core/access-context.ts');
const db = new Database(path.join(root, 'test.db'));
db.pragma('foreign_keys = ON');
db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO projects VALUES ('p', '测试');");
assert.equal((await ensureBatchSchemaReady({ db, backupRoot: path.join(root, 'backups') })).state, 'ready');
let serial = 0;
function asset(mediaJson: unknown = {}, mediaKind: 'video' | 'image' = 'video') {
  return createAsset(db, { projectId: 'p', sourceKind: 'linked', locationJson: { kind: 'linked', absolutePath: path.join(root, `${++serial}.mp4`) }, contentFingerprint: `sha256:${serial.toString(16).padStart(64, '0')}`, mediaKind, mediaJson });
}
function request(assetId = asset()) {
  const row = db.prepare('SELECT contentFingerprint FROM batch_assets WHERE id = ?').get(assetId) as { contentFingerprint: string };
  return cache.requestProxy(db, 'p', null, { assetId, contentFingerprint: row.contentFingerprint, profileVersion: 'proxy-v1' });
}
function clearTasks() { db.exec('DELETE FROM batch_tasks'); }
try {
  // The public claim boundary must respect priority across the independent lanes.
  const proxy = request();
  const batchId = createBatchProduction(db, 'p', '优先级');
  db.prepare("UPDATE batch_productions SET controlState = 'running' WHERE id = ?").run(batchId);
  const analysis = createBatchTask(db, 'p', { batchId, workType: 'asset_prepare', targetKind: 'asset', targetId: asset() });
  db.prepare("UPDATE batch_tasks SET createdAt = '2000-01-01' WHERE id = ?").run(proxy.taskId);
  assert.equal(scheduler.claimNextTask(db, { workerId: 'general', lane: 'general' }), null, '通用 lane 不得越过排队中的分析抢跑代理');
  assert.equal(scheduler.claimNextTask(db, { workerId: 'analysis', lane: 'analysis' })?.task.id, analysis);
  clearTasks();
  console.log('PASS cross-lane main production priority');
  const { shouldSkipAutoProxyForMedia } = await import('../lib/batch-production/proxy-executor.ts');
  const light = { width: 1280, height: 720, videoCodec: 'h264', pixelFormat: 'yuv420p', bitRate: 2_500_000, format: 'mov,mp4,m4a,3gp,3g2,mj2', fastStart: true, hasAudio: true, audioCodec: 'aac' };
  assert.equal(shouldSkipAutoProxyForMedia(light), true, '兼容轻量原片自动跳过');
  assert.equal(shouldSkipAutoProxyForMedia({ ...light, width: 720, height: 1280 }), true, '竖片同样按长短边');
  for (const patch of [{ bitRate: 2_500_001 }, { fastStart: false }, { videoCodec: 'hevc' }, { pixelFormat: 'yuv420p10le' }, { audioCodec: 'pcm_s16le' }, { format: 'matroska' }, { width: 1920 }, { bitRate: undefined }, { width: 0 }]) {
    assert.equal(shouldSkipAutoProxyForMedia({ ...light, ...patch }), false, JSON.stringify(patch));
  }
  console.log('PASS conservative lightweight media skip');
  const auto = await import('../lib/batch-production/auto-proxy.ts');
  const autoBatch = createBatchProduction(db, 'p', '自动代理');
  const autoVersion = createBatchProductionVersion(db, autoBatch, { copyCount: 1 });
  const heavy = asset();
  const lightweight = asset({ autoProxyMedia: light });
  const image = asset({}, 'image');
  const offline = asset();
  const idle = asset();
  for (const assetId of [heavy, lightweight, image, offline]) {
    const analysisId = createAnalysisVersion(db, { assetId, analyzerVersion: 'test', providerId: 'test', model: 'test' });
    addAssetToPool(db, autoVersion, { assetId, analysisId });
  }
  db.prepare("UPDATE batch_assets SET status = 'offline' WHERE id = ?").run(offline);
  db.prepare("UPDATE batch_production_versions SET inputState = 'frozen' WHERE id = ?").run(autoVersion);
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', autoBatch).enqueued, 0, '个人版默认关闭');
  Object.assign(process.env, { CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server', CREATIVE_STUDIO_PORT: '3199', CREATIVE_STUDIO_DEPLOYMENT_ID: 'test', CREATIVE_STUDIO_TRUSTED_ORIGIN: 'http://127.0.0.1:3199', CREATIVE_STUDIO_TEAM_AUTO_PROXY: '0' });
  // 本测试隔离运行模式开关；授权由既有真实团队路由回归覆盖。
  setResourceAccessContext(createLocalAccessContext());
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', autoBatch).enqueued, 0, 'ENV 可关闭');
  delete process.env.CREATIVE_STUDIO_TEAM_AUTO_PROXY;
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', autoBatch).enqueued, 1, '仅池中在线重视频入队');
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', autoBatch).enqueued, 0, 'workspace 轮询幂等');
  assert.equal(cache.listProjectProxyCacheItems(db, 'p').some((item) => item.assetId === idle), false);
  cache.cleanupProxyCache(db, 'p', { assetIds: [heavy] });
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', autoBatch).enqueued, 0, '手动清理后轮询不能复活');
  assert.ok(request(heavy).taskId, '显式请求仍可重建');
  assert.ok(request(lightweight).taskId, '手动意图不受轻量过滤');
  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
  clearTasks();
  console.log('PASS server-only selected-pool automatic requests and cleanup compatibility');
  const { runFfmpeg } = await import('../lib/ffmpeg.ts');
  const catalog = await import('../lib/batch-production/media-catalog.ts');
  const source = path.join(root, 'light.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', source]);
  const imported = await catalog.registerLinkedSource(db, 'p', { filePath: source });
  const { getAsset } = await import('../lib/batch-production/assets.ts');
  const importedMedia = getAsset(db, 'p', imported)!.mediaJson as unknown as { autoProxyMedia: Parameters<typeof shouldSkipAutoProxyForMedia>[0] };
  assert.equal(shouldSkipAutoProxyForMedia(importedMedia.autoProxyMedia), true, '真实导入的已核验轻片应有足够元数据自动跳过');
  console.log('PASS verified import persists streamable lightweight metadata');
  function ready(name: string) {
    const requested = request();
    const row = cache.getProxyCacheItem(db, 'p', requested.cacheItemId)!;
    const absolute = cache.resolveControlledProxyPath(row.relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, Buffer.alloc(8, name));
    const old = new Date('2001-01-01');
    fs.utimesSync(absolute, old, old);
    db.prepare("UPDATE batch_proxy_cache_items SET status = 'ready', fileSizeBytes = 99999 WHERE id = ?").run(row.id);
    db.prepare("UPDATE batch_proxy_requests SET status = 'ready' WHERE id = ?").run(requested.requestId);
    return { ...requested, absolute };
  }
  const oldest = ready('a');
  const touched = ready('b');
  const reading = ready('c');
  const writing = ready('d');
  const protectedItem = ready('e');
  // Duplicate ESM evaluation models independent Next route/executor chunks.
  const otherChunk = await import(new URL('../lib/batch-production/proxy-cache.ts?route-chunk', import.meta.url).href);
  const releaseRead = otherChunk.acquireProxyReadLease(reading.cacheItemId, db);
  const releaseWrite = otherChunk.acquireProxyWriteLease(writing.cacheItemId, db);
  const beforeMtime = fs.statSync(touched.absolute).mtimeMs;
  cache.acquireProxyReadLease(touched.cacheItemId, db)();
  assert.equal(fs.statSync(touched.absolute).mtimeMs, beforeMtime, 'touch 不修改视频 mtime');
  const accessAt = fs.statSync(`${touched.absolute}.access`).mtimeMs;
  cache.acquireProxyReadLease(touched.cacheItemId, db)();
  assert.equal(fs.statSync(`${touched.absolute}.access`).mtimeMs, accessAt, '短时间多次读取节流写侧车');
  process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES = '32';
  const evicted = cache.evictProxyCacheToBudget(db, { protectCacheItemIds: [protectedItem.cacheItemId] });
  assert.equal(evicted.freedBytes, 8, '预算按真实文件大小');
  assert.equal(fs.existsSync(oldest.absolute), false, '最久未访问首先淘汰');
  for (const kept of [touched, reading, writing, protectedItem]) assert.equal(fs.existsSync(kept.absolute), true);
  assert.equal(cache.getProxyRequest(db, 'p', oldest.requestId)?.status, 'cancelled', '淘汰收口稳定请求，防止自动轮询重排');
  // Force eviction to consider the leased entries, rather than merely evicting
  // one older unleased entry and stopping before the leases matter.
  process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES = '16';
  const constrained = cache.evictProxyCacheToBudget(db, { protectCacheItemIds: [protectedItem.cacheItemId] });
  assert.equal(constrained.totalBytes, 24, '真实活跃租约与新建保护项超预算时保留');
  assert.equal(fs.existsSync(touched.absolute), false);
  assert.equal(fs.existsSync(`${touched.absolute}.access`), false, '淘汰同时清理访问侧车');
  for (const kept of [reading, writing, protectedItem]) assert.equal(fs.existsSync(kept.absolute), true, '另一 chunk 的真实读写租约绝不被预算清理删除');
  // Manual pending deletion shares the same process-wide leases too.
  cache.cleanupProxyCache(db, 'p', { assetIds: [cache.getProxyCacheItem(db, 'p', reading.cacheItemId)!.assetId] });
  assert.equal(fs.existsSync(reading.absolute), true);
  releaseRead(); releaseRead();
  assert.equal(fs.existsSync(reading.absolute), false, '跨 chunk 最后读租约释放后完成手动清理');
  releaseWrite();
  delete process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES;
  console.log('PASS actual-size LRU, cross-chunk read/write leases, sidecar touch and manual deletion');
  clearTasks();
  const realRequest = request(imported);
  const { runPendingOnce } = await import('../lib/batch-production/runner.ts');
  const { proxyGenerateExecutor } = await import('../lib/batch-production/proxy-executor.ts');
  process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES = '16';
  await runPendingOnce({ db, workerId: 'real-proxy', executors: [proxyGenerateExecutor], concurrency: 1 });
  assert.equal(cache.getProxyCacheItem(db, 'p', realRequest.cacheItemId)?.status, 'ready', '新发布项保护');
  for (const item of [writing, protectedItem]) assert.equal(fs.existsSync(item.absolute), false, '真实发布触发预算淘汰旧项');
  delete process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES;
  console.log('PASS real executor publication automatically enforces budget');
  clearTasks();
  const legacySource = path.join(root, 'legacy-light.mp4');
  const heavySource = path.join(root, 'legacy-heavy.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', legacySource]);
  await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=0.5', '-c:v', 'mpeg4', '-movflags', '+faststart', '-y', heavySource]);
  const legacyLight = await catalog.registerLinkedSource(db, 'p', { filePath: legacySource });
  const legacyHeavy = await catalog.registerLinkedSource(db, 'p', { filePath: heavySource });
  db.prepare("UPDATE batch_assets SET mediaJson = json_remove(mediaJson, '$.autoProxyMedia') WHERE id IN (?, ?)").run(legacyLight, legacyHeavy);
  db.exec("CREATE TABLE script_drafts (id TEXT PRIMARY KEY, projectId TEXT, outputJson TEXT, createdAt TEXT); CREATE TABLE shot_sets (id TEXT PRIMARY KEY, projectId TEXT, name TEXT, createdAt TEXT);");
  const { createProjectScript } = await import('../lib/batch-production/scripts.ts');
  const { createBatchSnapshot, startBatchProduction } = await import('../lib/batch-production/batch-flow.ts');
  const startBatch = createBatchProduction(db, 'p', '真实冻结输入自动代理');
  const scriptId = createProjectScript(db, 'p', { sourceKind: 'script_draft', sourceId: 'fixture-script', title: '脚本', bodyText: '测试口播', sourceVersion: '1' });
  createBatchSnapshot(db, 'p', startBatch, {
    scriptSelections: [{ scriptId, copyCount: 1 }],
    assetSelections: [legacyLight, legacyHeavy].map((assetId) => ({ assetId, analysisId: createAnalysisVersion(db, { assetId, analyzerVersion: 'fixture', providerId: 'test', model: 'test' }) })),
  });
  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
  startBatchProduction(db, 'p', startBatch);
  assert.equal(auto.enqueueAutoProxiesForBatchPool(db, 'p', startBatch).enqueued, 0, '真实 start 已补齐，工作区不重复入队');
  const startItems = cache.listProjectProxyCacheItems(db, 'p');
  assert.equal(startItems.filter((item) => [legacyLight, legacyHeavy].includes(item.assetId)).length, 2);
  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
  await runPendingOnce({ db, workerId: 'legacy-auto', executors: [proxyGenerateExecutor], concurrency: 1 });
  assert.equal(cache.listProjectProxyCacheItems(db, 'p').some((item) => item.assetId === legacyLight), false, '历史轻片执行前探测后跳过，不生成代理');
  assert.equal(cache.listProjectProxyCacheItems(db, 'p').find((item) => item.assetId === legacyHeavy)?.status, 'ready', '历史非 H264 仍真实生成代理');
  const manualLegacy = request(legacyLight);
  await runPendingOnce({ db, workerId: 'legacy-manual', executors: [proxyGenerateExecutor], concurrency: 1 });
  assert.equal(cache.getProxyCacheItem(db, 'p', manualLegacy.cacheItemId)?.status, 'ready', '同一历史轻片手动请求仍转码');
  console.log('PASS real start freezes inputs; legacy automatic light skip and explicit manual transcode');
  const { getBatchSnapshotDetail } = await import('../lib/batch-production/batch-flow.ts');
  const { createOutputVersion } = await import('../lib/batch-production/plans.ts');
  const snapshot = getBatchSnapshotDetail(db, 'p', startBatch);
  assert.equal(snapshot.version.inputState, 'frozen', '专用 E2E 必须走真实冻结输入');
  clearTasks();
  const earlyProxy = request();
  db.prepare("UPDATE batch_tasks SET createdAt = '1999-01-01' WHERE id = ?").run(earlyProxy.taskId);
  const outputVersion = createOutputVersion(db, snapshot.outputPlans[0]!.id, {});
  const narrative = createBatchTask(db, 'p', { batchId: startBatch, workType: 'narration', targetKind: 'script_snapshot', targetId: snapshot.scriptSnapshots[0]!.id, now: () => new Date('2025-01-01') });
  const semantic = createBatchTask(db, 'p', { batchId: startBatch, workType: 'semantic_score', targetKind: 'script_snapshot', targetId: snapshot.scriptSnapshots[0]!.id, now: () => new Date('2025-01-02') });
  const render = createBatchTask(db, 'p', { batchId: startBatch, workType: 'render', targetKind: 'output_version', targetId: outputVersion, now: () => new Date('2025-01-03') });
  for (const expected of [narrative, semantic, render, earlyProxy.taskId]) {
    const claimed = scheduler.claimNextTask(db, { workerId: 'priority-general', lane: 'general' })!;
    assert.equal(claimed.task.id, expected, '口播、语义、正式渲染全部先于更早代理，同级保持 FIFO');
    scheduler.completeTaskAttempt(db, claimed.attempt.id, { workerId: 'priority-general', status: 'succeeded' });
  }
  clearTasks();
  const backoffProxy = request();
  const backoffMain = createBatchTask(db, 'p', { batchId: startBatch, workType: 'asset_prepare', targetKind: 'asset', targetId: legacyHeavy });
  assert.equal(scheduler.claimNextTask(db, { workerId: 'blocked-general', lane: 'general' }), null);
  const deferred = scheduler.claimNextTask(db, { workerId: 'deferred-analysis', lane: 'analysis' })!;
  scheduler.deferTaskAttempt(db, deferred.attempt.id, { workerId: 'deferred-analysis', waitReason: 'media_capacity' });
  const fallback = scheduler.claimNextTask(db, { workerId: 'backoff-general', lane: 'general', excludeTaskIds: [backoffMain] })!;
  assert.equal(fallback.task.id, backoffProxy.taskId, '退避中的跨 lane 主任务不阻塞可执行代理');
  const resumed = scheduler.claimNextTask(db, { workerId: 'resumed-analysis', lane: 'analysis' })!;
  assert.equal(resumed.attempt.id, deferred.attempt.id, '延期恢复仍复用原 attempt');
  assert.equal(resumed.businessAttempt?.id, deferred.businessAttempt?.id, '业务尝试身份不变');
  assert.equal(scheduler.renewLease(db, resumed.attempt.id, { workerId: 'stale-worker' }), false, '不能跨持有者续租');
  clearTasks();
  console.log('PASS narration/semantic/render FIFO, cross-lane backoff and original lease semantics');
  const { checkFormalExportPreflight } = await import('../lib/batch-production/export-preflight.ts');
  assert.equal((await checkFormalExportPreflight(db, snapshot.version.id)).ready, true, '已有代理时正式前检仍核验完整原片');
  const originalBytes = fs.readFileSync(legacySource);
  const statBeforeTamper = fs.statSync(legacySource);
  const tampered = Buffer.from(originalBytes);
  tampered[Math.floor(tampered.length / 2)] ^= 1;
  fs.writeFileSync(legacySource, tampered);
  fs.utimesSync(legacySource, statBeforeTamper.atime, statBeforeTamper.mtime);
  const blocked = await checkFormalExportPreflight(db, snapshot.version.id);
  assert.equal(blocked.ready, false, '同尺寸/mtime原片中部篡改不能被就绪代理掩盖');
  if (!blocked.ready) assert.ok(blocked.blockers.some((item) => item.assetId === legacyLight && item.code === 'source_content_changed'));
  cache.cleanupProxyCache(db, 'p', { assetIds: [legacyLight] });
  const rejectedProxy = request(legacyLight);
  await runPendingOnce({ db, workerId: 'tamper-check', executors: [proxyGenerateExecutor], concurrency: 1 });
  assert.equal(cache.getProxyRequest(db, 'p', rejectedProxy.requestId)?.status, 'failed', '代理生成也必须核验完整原片');
  fs.writeFileSync(legacySource, originalBytes);
  scheduler.retryTask(db, 'p', rejectedProxy.taskId);
  await runPendingOnce({ db, workerId: 'explicit-retry', executors: [proxyGenerateExecutor], concurrency: 1 });
  assert.equal(cache.getProxyRequest(db, 'p', rejectedProxy.requestId)?.status, 'ready', '修复原片后显式重试保持兼容');
  console.log('PASS full original hash for formal preflight and proxy generation, explicit retry');
  for (const invalid of ['', '0', '-1', 'broken', 'Infinity', '1.5']) {
    process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES = invalid;
    assert.equal(cache.proxyCacheMaxBytes(), 10_737_418_240, '非法预算回退 10 GiB');
  }
  delete process.env.CREATIVE_STUDIO_PROXY_CACHE_MAX_BYTES;
  // A historical v27 copy must retain stable requests and upgrade through the public gate.
  const oldPath = path.join(root, 'v27.db');
  await db.backup(oldPath);
  const oldDb = new Database(oldPath);
  try {
    oldDb.exec('ALTER TABLE batch_proxy_requests DROP COLUMN automatic; DELETE FROM batch_schema_migrations WHERE version = 28;');
    const { checkBatchProductionReadiness } = await import('../lib/batch-production/readiness.ts');
    const upgraded = await checkBatchProductionReadiness({ db: oldDb, backupRoot: path.join(root, 'v28-backups'), lockDatabasePath: path.join(root, 'upgrade-lock.db'), auditFilePath: path.join(root, 'upgrade-audit.jsonl') });
    assert.equal(upgraded.schemaState, 'ready');
    assert.equal(upgraded.available, true);
    assert.equal(cache.getProxyRequest(oldDb, 'p', rejectedProxy.requestId)?.automatic, 0, '历史请求一律按手动保留');
    assert.equal(cache.getProxyRequest(oldDb, 'p', rejectedProxy.requestId)?.status, 'ready', '原请求状态保留');
    assert.ok(fs.existsSync(path.join(root, 'upgrade-audit.jsonl')), '升级经过共享审计 gate');
  } finally { oldDb.close(); }
  console.log('PASS default 10 GiB budget and non-destructive v27 upgrade via backup/lock/audit gate');
} finally {
  setResourceAccessContext(null);
  db.close();
  const { closeDb } = await import('../lib/db.ts');
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
}
