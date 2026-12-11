import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { runFfmpeg } from '../lib/ffmpeg.ts';

// dataRoot 必须指向独立测试根,并在动态导入依赖模块前设置
const externalDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-prepare-root-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = externalDataRoot;

const mediaCatalog = await import('../lib/batch-production/media-catalog.ts');
const schemaModule = await import('../lib/batch-production/schema.ts');
const prepareModule = await import('../lib/batch-production/prepare.ts');
const assetsModule = await import('../lib/batch-production/assets.ts');
const { stopAssetThumbnailWarmup } = await import('../lib/batch-production/thumbnail-warmup.ts');

function createLegacyDatabase(root: string, name: string): Database.Database {
  const db = new Database(path.join(root, name));
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      productCode TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE shot_sets (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      name TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE script_drafts (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'gemini',
      model TEXT,
      inputSnapshot TEXT NOT NULL,
      outputJson TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE TABLE video_jobs (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      shotSetId TEXT,
      shotId TEXT,
      sourceImageId TEXT NOT NULL,
      providerId TEXT NOT NULL,
      model TEXT NOT NULL,
      templateId TEXT,
      displayName TEXT,
      prompt TEXT NOT NULL,
      durationSec INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'pending',
      remoteVideoUrl TEXT,
      localVideoPath TEXT,
      filename TEXT,
      attempt INTEGER NOT NULL DEFAULT 0,
      maxAttempts INTEGER NOT NULL DEFAULT 1,
      errorMessage TEXT,
      startedAt TEXT,
      finishedAt TEXT,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (projectId) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (shotSetId) REFERENCES shot_sets(id) ON DELETE SET NULL
    );
    CREATE TABLE image_assets (
      id TEXT PRIMARY KEY, projectId TEXT, filename TEXT NOT NULL, path TEXT NOT NULL
    );
    INSERT INTO projects (id, name, productCode) VALUES ('project-1', '项目一', 'RQ5A');
    INSERT INTO projects (id, name) VALUES ('project-2', '项目二');
    INSERT INTO image_assets (id, projectId, filename, path) VALUES ('img-1', 'project-1', 'RQ5A-主图.png', '/tmp/img-1.png');
    INSERT INTO shot_sets (id, projectId, name, createdAt) VALUES ('ss-1', 'project-1', '分镜组A', '2026-08-02T00:00:00.000Z');
    INSERT INTO shot_sets (id, projectId, name, createdAt) VALUES ('ss-2', 'project-2', '分镜组B', '2026-08-02T00:00:00.000Z');
  `);
  return db;
}

function insertDraft(db: Database.Database, id: string, projectId: string, outputJson: string): void {
  db.prepare(`
    INSERT INTO script_drafts (id, projectId, inputSnapshot, outputJson, createdAt)
    VALUES (?, ?, '{}', ?, '2026-08-02T09:00:00.000Z')
  `).run(id, projectId, outputJson);
}

function validV2Script(title: string, narration: string[], shotSetId: string): string {
  return JSON.stringify({
    version: 2,
    title,
    shotSetId,
    targetDurationSec: 30,
    coverTitleParts: { primary: `主:${title}`, secondary: '副标题' },
    segments: narration.map((n) => ({ narration: n, subtitle: n })),
    fullScript: narration.join('\n'),
  });
}

function insertVideoJob(db: Database.Database, id: string, projectId: string, shotSetId: string, status: string, localVideoPath: string | null): void {
  db.prepare(`
    INSERT INTO video_jobs (id, projectId, shotSetId, sourceImageId, providerId, model, prompt, durationSec, status, localVideoPath, filename)
    VALUES (?, ?, ?, 'img-1', 'provider-1', 'model-a', 'prompt', 5, ?, ?, 'clip.mp4')
  `).run(id, projectId, shotSetId, status, localVideoPath);
}

function instrumentPrepareQueries(db: Database.Database) {
  const counts = { module4Index: 0, sourceBatch: 0, currentAnalyses: 0 };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized.includes("s.sourceKind = 'module4'") && normalized.includes('JOIN batch_assets a')) {
            counts.module4Index += 1;
          }
          if (normalized.includes('FROM batch_asset_sources s') && normalized.includes('WHERE s.assetId IN')) {
            counts.sourceBatch += 1;
          }
          if (normalized.includes('FROM batch_assets a') && normalized.includes('LEFT JOIN batch_asset_analysis')) {
            counts.currentAnalyses += 1;
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Database.Database;
  return { db: proxy, counts };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-batch-prepare-'));
let cleanupDb: Database.Database | null = null;

try {
  const dbRoot = path.join(root, 'db');
  fs.mkdirSync(dbRoot, { recursive: true });
  const db = createLegacyDatabase(dbRoot, 'workbench.db');
  cleanupDb = db;

  const migrated = await schemaModule.ensureBatchSchemaReady({
    db,
    backupRoot: path.join(dbRoot, 'backups'),
    now: () => new Date('2026-08-02T08:00:00.000Z'),
  });
  assert.equal(migrated.state, 'ready');

  // 第 3 步有效脚本 + 第 4 步成功视频(project-1)
  insertDraft(db, 'draft-a', 'project-1', validV2Script('口播A', ['第一段'], 'ss-1'));
  insertDraft(db, 'draft-bad', 'project-1', '{not json');
  insertDraft(db, 'draft-p2', 'project-2', validV2Script('项目二脚本', ['项目二正文'], 'ss-2'));
  const videosDir = path.join(mediaCatalog.storageRootOf(), 'videos');
  fs.mkdirSync(videosDir, { recursive: true });
  const videoFile = path.join(videosDir, 'module4-a.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=red:duration=0.3:size=64x64:rate=12',
    '-pix_fmt', 'yuv420p', '-y', videoFile,
  ]);
  insertVideoJob(db, 'video-job-1', 'project-1', 'ss-1', 'succeeded', 'videos/module4-a.mp4');
  insertVideoJob(db, 'video-job-p2', 'project-2', 'ss-2', 'succeeded', 'videos/module4-a.mp4');
  insertVideoJob(db, 'video-job-pending', 'project-1', 'ss-1', 'queued', 'videos/module4-a.mp4');
  // 产物文件已缺失的成功任务(应产生 warning,不阻塞)
  insertVideoJob(db, 'video-job-missing-file', 'project-1', 'ss-1', 'succeeded', 'videos/gone.mp4');

  // --- 从业务入口进入:脚本和素材自动出现在批量准备区 ---
  const preparation = await prepareModule.prepareBatchProductionInputs(db, 'project-1');
  assert.equal(preparation.project.id, 'project-1');
  // productCode 参与正式导出的文件名;导出页据此提前挡住空编码,不能丢
  assert.equal(preparation.project.productCode, 'RQ5A', '准备区带出产品编码');
  const preparation2 = await prepareModule.prepareBatchProductionInputs(db, 'project-2');
  assert.equal(preparation2.project.productCode, '', '未填写产品编码时归一化为空串而不是 null');

  // 脚本:只有项目 1 的有效草稿;无效草稿跳过;项目 2 的脚本不出现
  assert.deepEqual(preparation.scripts.map(({ title }) => title), ['口播A'], '有效脚本自动进入准备区');
  assert.ok(preparation.scripts[0]?.shotSetId === 'ss-1', '脚本保留分镜组归属');
  assert.ok(preparation.scripts[0]?.coverTitle, '脚本带结构化封面标题');
  assert.match(preparation.scripts[0]?.contentRevision ?? '', /^[a-f0-9]{64}$/, '脚本带内容修订身份');

  // 素材:成功视频自动登记;失败任务不阻塞但给出 warning
  assert.equal(preparation.assets.length, 1, '成功视频自动登记为素材');
  assert.equal(preparation.assets[0]?.status, 'online');
  const module4Source = preparation.assets[0]?.sources.find(({ sourceKind }) => sourceKind === 'module4');
  assert.ok(module4Source, '素材带模块 4 来源');
  assert.equal(module4Source?.health, 'healthy');
  // C5（D5）：旧视频任务（displayName NULL）在批量目录中展示派生友好名，
  // 与视频生成 API、Mixcut context 使用同一命名契约；物理 filename 不变。
  assert.equal(
    preparation.assets[0]?.media.displayName,
    '素材-RQ5A-主图-自定义-V01.mp4',
    '批量素材标题必须使用派生友好名（shotId 缺失回退「素材」前缀）',
  );
  assert.equal(module4Source?.displayName, '素材-RQ5A-主图-自定义-V01.mp4', '来源展示名与素材标题一致，且只返回安全展示名');
  assert.equal('location' in module4Source!, false, '准备接口不得泄漏本地来源路径');
  const currentAnalysisId = assetsModule.createAnalysisVersion(db, {
    assetId: preparation.assets[0]!.id,
    analyzerVersion: 'prepare-test-v1',
    providerId: 'provider-1',
    model: 'model-a',
    analysisJson: { usable: true },
  });
  assetsModule.setAssetCurrentAnalysis(db, 'project-1', preparation.assets[0]!.id, currentAnalysisId);
  db.prepare(`UPDATE batch_assets SET mediaJson = ? WHERE id = ?`).run(
    JSON.stringify({ displayName: '/Users/secret/clip.mp4', durationSec: 0.3, width: 64, height: 64 }),
    preparation.assets[0]!.id,
  );
  const preparedWithAnalysis = await prepareModule.prepareBatchProductionInputs(db, 'project-1');
  assert.equal(
    preparedWithAnalysis.assets[0]?.currentAnalysisId,
    currentAnalysisId,
    '准备区必须暴露素材当前分析版本，UI 不得伪造 analysisId',
  );
  assert.equal(
    preparedWithAnalysis.assets[0]?.sources[0]?.displayName,
    'clip.mp4',
    '即使历史展示名包含路径也只能返回 basename',
  );
  assert.equal(
    preparation.warnings.some((warning) => warning.includes('video-job-missing-file')),
    true,
    '产物缺失的成功任务登记失败必须给出 warning,不阻塞整体',
  );
  assert.equal(
    preparation.warnings.some((warning) => warning.includes('video-job-pending')),
    false,
    '未成功任务不进入登记流程,不产生 warning',
  );

  // 项目隔离:project-2 的入口只看到自己的数据
  const preparationP2 = await prepareModule.prepareBatchProductionInputs(db, 'project-2');
  assert.deepEqual(preparationP2.scripts.map(({ title }) => title), ['项目二脚本']);
  assert.equal(preparationP2.assets.length, 1, 'project-2 只登记自己的成功视频');
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM batch_assets WHERE projectId = 'project-1'`).get() as { n: number }).n,
    1,
    'project-2 的登记不得污染 project-1 的素材',
  );

  // 再次进入:幂等,不产生重复来源
  const again = await prepareModule.prepareBatchProductionInputs(db, 'project-1');
  assert.equal(again.assets.length, 1, '重复进入准备区不新增素材身份');
  assert.equal(
    mediaCatalog.listAssetSources(db, again.assets[0]!.id).filter(({ sourceKind }) => sourceKind === 'module4').length,
    1,
    '重复进入准备区不新增来源行',
  );

  // P0-a 快速路径:登记时持久化文件身份,stat 未变时重复 prepare 直接复用
  // (不重复 ffprobe/全量哈希);stat 变化后重新完整核验并刷新身份。
  const module4SourceRow = (() => {
    const rows = db.prepare(`
      SELECT s.id, s.lastVerifiedIdentityJson
      FROM batch_asset_sources s
      JOIN batch_assets a ON a.id = s.assetId
      WHERE s.sourceKind = 'module4' AND a.projectId = 'project-1'
    `).all() as Array<{ id: string; lastVerifiedIdentityJson: string | null }>;
    assert.equal(rows.length, 1, 'project-1 的 module4 来源只有一行');
    assert.ok(rows[0]?.lastVerifiedIdentityJson, '登记后必须持久化最近核验身份');
    return rows[0]!;
  })();
  await prepareModule.prepareBatchProductionInputs(db, 'project-1');
  const afterFastPath = db.prepare(`
    SELECT lastVerifiedIdentityJson FROM batch_asset_sources WHERE id = ?
  `).get(module4SourceRow.id) as { lastVerifiedIdentityJson: string | null };
  assert.equal(
    afterFastPath.lastVerifiedIdentityJson,
    module4SourceRow.lastVerifiedIdentityJson,
    'stat 未变时快速路径必须命中,不重写核验身份',
  );
  const touchedAt = new Date(Date.now() + 5_000);
  fs.utimesSync(videoFile, touchedAt, touchedAt);
  await prepareModule.prepareBatchProductionInputs(db, 'project-1');
  const afterTouch = db.prepare(`
    SELECT lastVerifiedIdentityJson FROM batch_asset_sources WHERE id = ?
  `).get(module4SourceRow.id) as { lastVerifiedIdentityJson: string | null };
  assert.notEqual(
    afterTouch.lastVerifiedIdentityJson,
    module4SourceRow.lastVerifiedIdentityJson,
    'stat 变化后必须重新完整核验并刷新身份',
  );

  // 11：40 条视频 + 大量其他项目。来源索引必须按项目一次建立，
  // 其他项目的任务不得被登记，也不得让查询次数随项目数量增长。
  const bulkVideoFiles: string[] = [];
  for (let index = 0; index < 40; index += 1) {
    const bulkPath = path.join(videosDir, `bulk-${String(index).padStart(2, '0')}.mp4`);
    fs.copyFileSync(videoFile, bulkPath);
    fs.appendFileSync(bulkPath, Buffer.from([index]));
    bulkVideoFiles.push(bulkPath);
    insertVideoJob(db, `video-job-bulk-${index}`, 'project-1', 'ss-1', 'succeeded', `videos/${path.basename(bulkPath)}`);
  }
  for (let index = 0; index < 60; index += 1) {
    const projectId = `other-project-${index}`;
    const shotSetId = `other-shot-set-${index}`;
    db.prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`).run(projectId, `其他项目 ${index}`);
    db.prepare(`INSERT INTO shot_sets (id, projectId, name, createdAt) VALUES (?, ?, ?, ?)`)
      .run(shotSetId, projectId, `其他分镜组 ${index}`, '2026-08-02T00:00:00.000Z');
    insertVideoJob(db, `other-video-job-${index}`, projectId, shotSetId, 'succeeded', 'videos/module4-a.mp4');
  }
  await stopAssetThumbnailWarmup();
  const instrumented = instrumentPrepareQueries(db);
  const bulkPreparation = await prepareModule.prepareBatchProductionInputs(instrumented.db, 'project-1');
  assert.equal(bulkPreparation.assets.length, 41, '当前项目 40 条视频都应登记，其他项目不混入');
  assert.equal(instrumented.counts.module4Index, 1, 'module4 来源索引每个项目只建立一次');
  assert.equal(instrumented.counts.sourceBatch, 1, '素材来源按项目一次取回，不逐条扫描');
  assert.equal(instrumented.counts.currentAnalyses, 1, '当前分析版本按项目一次取回');
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM batch_assets WHERE projectId LIKE 'other-project-%'`).get() as { n: number }).n,
    0,
    '其他项目的视频任务不得登记到当前项目',
  );

  // 离线素材：删除一条已登记原片后，准备区必须如实标记离线来源。
  const offlineFile = bulkVideoFiles[0]!;
  const offlineHash = await mediaCatalog.computeFileSha256(offlineFile);
  const offlineAsset = db.prepare(`
    SELECT id FROM batch_assets WHERE projectId = 'project-1' AND contentFingerprint = ?
  `).get(`sha256:${offlineHash}`) as { id: string } | undefined;
  assert.ok(offlineAsset, '批量登记后必须能按内容指纹找到素材');
  fs.unlinkSync(offlineFile);
  const afterOffline = await prepareModule.prepareBatchProductionInputs(instrumented.db, 'project-1');
  const offlineView = afterOffline.assets.find(({ id }) => id === offlineAsset.id);
  assert.equal(offlineView?.status, 'offline', '原片删除后素材必须显示离线');
  assert.equal(
    offlineView?.sources.every(({ health }) => health !== 'healthy'),
    true,
    '原片删除后所有来源都不得继续标健康',
  );
  assert.equal(
    afterOffline.warnings.some((warning) => warning.includes('video-job-bulk-0')),
    true,
    '离线原片登记失败必须给出可定位的 warning',
  );
  assert.equal(instrumented.counts.module4Index, 2, '第二次准备仍只建立一次来源索引');
  assert.equal(instrumented.counts.sourceBatch, 2, '第二次准备仍只取一次来源');

  // 不存在的项目
  await assert.rejects(
    () => prepareModule.prepareBatchProductionInputs(db, 'no-such-project'),
    /项目不存在/,
    '不存在的项目必须报错(API 层转 404)',
  );

  db.close();
  cleanupDb = null;
  console.log('batch prepare tests passed');
} finally {
  try { cleanupDb?.close(); } catch { /* 断言失败时仍要释放文件锁 */ }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(externalDataRoot, { recursive: true, force: true });
}
