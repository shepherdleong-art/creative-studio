/**
 * 团队用量尝试查询的共享 SQL 表达式（04 号票）。
 *
 * 金额、费用状态、模型归一化的语义只在 `unified-usage-contract.ts`（纯函数）里定义；
 * 这里是把同一份口径翻译成 SQL 的**唯一**位置，供列表、计数与聚合共用，避免每个
 * section 各写一套含义。所有表达式都不拼接用户输入，筛选值一律由调用方绑定。
 *
 * 分类口径（互斥）：
 * - `channels`：有真实统一制作任务父行（`execution_media_tasks`）的已关联尝试；
 * - `standalone`：归属一键成片或创作画布的独立制作操作；
 * - `legacy`：其余没有统一任务身份的调用；
 * - `unmapped`：声称统一任务身份（`mediaTaskId` 或统一模型）但父行不可用的记录。
 *
 * 父任务存在性只按数据库身份判断，与本页 ID 集合、父任务创建账期无关：父任务在
 * 另一页或创建于筛选日期之前都不是「未映射」。员工范围下额外要求父行属于同一
 * 执行人（与「员工只统计本人任务」的既有口径一致）。
 */
import type Database from 'better-sqlite3';
import { unifiedMediaDisplayName } from '../media-core/unified-media/catalog.ts';

export interface UsageAttemptSqlSources {
  /** FROM 子句：attempts + operations + users（+ 统一列 LEFT JOIN + 分类用父任务 LEFT JOIN）。 */
  from: string;
  /** 展示模型：真实通道/模型标识。 */
  model: string;
  /** 统一模型 key：jobs / video_jobs / providerSnapshot 三者按列存在情况回退。 */
  unifiedModel: string;
  mappedUnifiedModel: string;
  standaloneOperation: string;
  quoteKind: string;
  /** 与 `TeamUsageAttempt['costStatus']` 同口径。 */
  costStatus: string;
  /** 与 `attemptChargedMinor` 同口径的人民币分。 */
  chargedMinor: string;
  /** 金额分类合计的逐行贡献（SUM 后即 `TeamUsageTotals`）。 */
  settledMinor: string;
  estimatedMinor: string;
  unpricedCount: string;
  uncertainCount: string;
  /** 互斥分类条件（可直接放进 WHERE 或 CASE）。 */
  channels: string;
  standalone: string;
  legacy: string;
  unmapped: string;
}

/**
 * 表/列存在性探测（零迁移的降级入口）。可选模块表在旧库/最小测试库里可能不存在，
 * 所有读侧聚合都靠这一对函数判断要不要拼某段 SQL，不要各处再写一份。
 */
export function tableExists(db: Database.Database, table: string): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } catch {
    return false;
  }
}

export function tableHasColumn(db: Database.Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  try {
    return (db.prepare(`PRAGMA table_xinfo(${table})`).all() as Array<{ name: string }>)
      .some((item) => item.name === column);
  } catch {
    return false;
  }
}

/**
 * 索引存在性探测（与 `tableExists` 同风格）。
 *
 * v14 的部分索引对「只扫活跃集合」的读路径是决定性的：没有提示时 SQLite 在缺统计信息
 * （未 `ANALYZE`）的情况下会挑错索引，把 10 万条历史已释放预留也扫进来。这里只用于
 * 生成**可选**的 `INDEXED BY` 提示——索引不存在时退回不带提示的 SQL，绝不因为旧库而报错。
 */
export function hasIndex(db: Database.Database, index: string): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index));
  } catch {
    return false;
  }
}

/** 索引存在时返回 `INDEXED BY <name>`，否则返回空串。名字只能是本文件内的常量。 */
export function indexHint(db: Database.Database, index: string): string {
  return hasIndex(db, index) ? `INDEXED BY ${index}` : '';
}

export function attemptCostExpressions() {
  const quoteKind = `CASE WHEN json_valid(o.quoteJson) THEN json_extract(o.quoteJson, '$.kind') ELSE 'unpriced' END`;
  const costStatus = `CASE
    WHEN a.costState = 'released' THEN 'released'
    WHEN a.actualMinor IS NOT NULL AND a.costState = 'settled' THEN 'settled'
    WHEN a.costState = 'unknown' AND a.terminalState IS NOT NULL THEN 'uncertain'
    WHEN ${quoteKind} = 'unpriced' THEN 'unpriced'
    WHEN a.costState = 'unknown' THEN 'uncertain'
    ELSE 'estimated' END`;
  const chargedMinor = `CASE ${costStatus}
    WHEN 'settled' THEN COALESCE(a.actualMinor, 0)
    WHEN 'estimated' THEN a.reservedMinor
    WHEN 'uncertain' THEN a.reservedMinor
    ELSE 0 END`;
  const settledMinor = `CASE ${costStatus} WHEN 'settled' THEN COALESCE(a.actualMinor, 0) ELSE 0 END`;
  const estimatedMinor = `CASE ${costStatus} WHEN 'estimated' THEN a.reservedMinor ELSE 0 END`;
  const unpricedCount = `CASE ${costStatus} WHEN 'unpriced' THEN 1 ELSE 0 END`;
  const uncertainCount = `CASE ${costStatus} WHEN 'uncertain' THEN 1 ELSE 0 END`;
  return { quoteKind, costStatus, chargedMinor, settledMinor, estimatedMinor, unpricedCount, uncertainCount };
}

/**
 * 生成尝试查询的共享来源。`parentScopedToAttemptActor` = true 时（员工范围），
 * 只有属于同一执行人的父任务算「已关联」；管理员看全团队，不受父任务归属限制。
 */
export function attemptSqlSources(
  db: Database.Database,
  options: { parentScopedToAttemptActor: boolean; standaloneFirst?: boolean },
): UsageAttemptSqlSources {
  const hasImageUnifiedModel = tableHasColumn(db, 'jobs', 'unifiedModel');
  const hasVideoUnifiedModel = tableHasColumn(db, 'video_jobs', 'unifiedModel');
  const snapshotUnified = `CASE WHEN json_valid(a.providerSnapshotJson)
    THEN json_extract(a.providerSnapshotJson, '$.unifiedModel') END`;
  const mappedUnifiedModel = `COALESCE(${hasImageUnifiedModel ? 'j.unifiedModel' : 'NULL'},
    ${hasVideoUnifiedModel ? 'v.unifiedModel' : 'NULL'})`;
  const unifiedModel = `COALESCE(${mappedUnifiedModel}, ${snapshotUnified})`;
  const model = `COALESCE(
    CASE WHEN json_valid(a.pricingSnapshotJson) THEN json_extract(a.pricingSnapshotJson, '$.coreModelKey') END,
    CASE WHEN json_valid(a.providerSnapshotJson) THEN json_extract(a.providerSnapshotJson, '$.coreModelKey') END,
    CASE WHEN json_valid(a.providerSnapshotJson) THEN json_extract(a.providerSnapshotJson, '$.requestModel') END,
    CASE WHEN json_valid(a.providerSnapshotJson) THEN json_extract(a.providerSnapshotJson, '$.model') END,
    CASE WHEN json_valid(a.providerSnapshotJson) THEN json_extract(a.providerSnapshotJson, '$.modelAlias') END,
    CASE WHEN json_valid(a.providerSnapshotJson) THEN json_extract(a.providerSnapshotJson, '$.resourceId') END
  )`;
  const costs = attemptCostExpressions();
  const parentJoin = options.parentScopedToAttemptActor
    ? 'LEFT JOIN execution_media_tasks pt ON pt.id = o.mediaTaskId AND pt.actorId = a.actorId'
    : 'LEFT JOIN execution_media_tasks pt ON pt.id = o.mediaTaskId';
  const filmProject = tableHasColumn(db, 'projects', 'workflowType')
    ? `EXISTS (SELECT 1 FROM projects p WHERE p.id = o.scopeId AND p.workflowType = 'one_click_film')`
    : '0';
  const standaloneSource = `((o.scopeType = 'canvas' AND o.module = 'canvas') OR
    (o.scopeType = 'project' AND (${filmProject}
      OR o.module = 'one-click-film-cover'
      OR (o.module = 'alignment' AND o.step GLOB 'one-click-film-subtitles:*'))))`;
  const noUnifiedIdentity = `o.mediaTaskId IS NULL AND ${unifiedModel} IS NULL`;
  const productionOperation = `a.actorId = o.actorId AND ${standaloneSource}`;
  const standaloneIndex = options.standaloneFirst && indexHint(db, 'idx_execution_operations_standalone_scope');
  const operationsAndAttempts = standaloneIndex
    ? `FROM execution_operations o ${standaloneIndex}
      CROSS JOIN team_users u ON u.id = o.actorId
      CROSS JOIN execution_attempts a ${indexHint(db, 'idx_execution_attempts_operation')} ON a.operationId = o.id`
    : `FROM execution_attempts a
      JOIN execution_operations o ON o.id = a.operationId
      JOIN team_users u ON u.id = a.actorId`;
  return {
    from: `${operationsAndAttempts}
      ${hasImageUnifiedModel ? "LEFT JOIN jobs j ON o.module = 'image' AND j.id = o.taskId" : ''}
      ${hasVideoUnifiedModel ? "LEFT JOIN video_jobs v ON o.module = 'video' AND v.id = o.taskId" : ''}
      ${parentJoin}`,
    model,
    unifiedModel,
    mappedUnifiedModel,
    standaloneOperation: productionOperation,
    ...costs,
    channels: 'pt.id IS NOT NULL',
    standalone: `${noUnifiedIdentity} AND (${productionOperation})`,
    legacy: `${noUnifiedIdentity} AND NOT (${productionOperation})`,
    unmapped: `pt.id IS NULL AND (o.mediaTaskId IS NOT NULL OR ${unifiedModel} IS NOT NULL)`,
  };
}

/** 展示模型：统一模型用显示名（如 `Image 2`），否则保留真实模型标识。 */
export function reportingModelName(unifiedModel: string | null, model: string): string {
  return unifiedMediaDisplayName(unifiedModel) ?? model;
}
