import type Database from 'better-sqlite3';
import {
  chargedCostExpression,
  DEFAULT_ACTOR_POLICY,
  monthlyCostUsage,
  personalConcurrencyPoolKey,
  readActorPolicy,
  shanghaiAccountingPeriod,
  updateActorPolicy,
  type ActorConcurrencyMode,
  type ActorPolicy,
} from '../media-core/execution/pools.ts';
import { readTeamConcurrencyPolicy } from '../media-core/execution/team-policy.ts';
import { getShanghaiUsagePeriods } from '../usage-query.ts';
import { addUsageDays, usageDateLabel } from '../usage-date-range.ts';
import type { TeamViewer } from './diagnostics.ts';
import {
  UNIFIED_KLING3_MODEL_KEY,
  unifiedMediaDisplayName,
} from '../media-core/unified-media/catalog.ts';
import { parseTeamPage, resolveTeamPage, type TeamPageParamInput, type TeamPagination } from './pagination.ts';
import {
  countTeamProductionUsageTasks,
  countProductionUsageTasksByModel,
  listTeamProductionUsageTasks,
  type TeamProductionTaskView,
} from './unified-usage.ts';
import {
  isAdminOnlyUsageSection,
  type TeamUsageAttemptSection,
} from './usage-sections.ts';
import {
  attemptSqlSources,
  indexHint,
  reportingModelName,
  type UsageAttemptSqlSources,
} from './usage-sql.ts';
import { queryTeamFilmCost, type TeamFilmCostMemberSummary, type TeamFilmCostProject, type TeamFilmCostSummary } from './film-cost.ts';
import { PRIMARY_FILM_CATEGORIES, filmWorkflowLabel, formatShanghaiTimestamp, hasExportedFilm, unitCostValue } from '../team-film-cost.ts';
import type { TeamUsageCostExportView } from './usage-request.ts';
import { TeamUsageError } from './usage-error.ts';
import { readAttemptAggregatesCached, readUsageModelOptionsCached } from './model-option-cache.ts';

// `TeamUsageError` 的定义已下沉到 `usage-error.ts` 以打断与 `film-cost.ts` 的循环依赖。
// 这里 re-export，保证既有 `from './usage.ts'` 的导入与 `instanceof` 全部不变。
export { TeamUsageError } from './usage-error.ts';

export interface TeamUsageFilters {
  from?: string;
  to?: string;
  actorUserId?: string;
  module?: string;
  model?: string;
  outcome?: 'succeeded' | 'failed';
}

export type TeamCostStatus = 'estimated' | 'settled' | 'released' | 'unpriced' | 'uncertain';

export interface TeamUsageAttempt {
  attemptId: string;
  operationId: string;
  mediaTaskId: string | null;
  taskId: string;
  businessAttemptId: string;
  businessAttemptNo: number;
  submitRound: number;
  transportSeq: number;
  actorUserId: string;
  employeeId: string;
  actorDisplayName: string;
  scope: { resourceType: string; resourceId: string };
  module: string;
  step: string;
  model: string;
  reportingModel: string;
  unifiedModel: string | null;
  submissionState: string;
  outcome: string | null;
  remoteId: string | null;
  reservedMinor: number;
  actualMinor: number | null;
  costStatus: TeamCostStatus;
  policyVersion: number;
  accountingPeriod: string;
  configVersion: string | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  errorId: string | null;
  usageMirrorStatus: 'recorded' | 'missing';
  createdAt: string;
}

export interface TeamModelUsage {
  model: string;
  modules: string[];
  taskCount: number;
  callCount: number;
  chargedMinor: number;
  settledMinor: number;
  estimatedMinor: number;
  unpricedCount: number;
  uncertainCount: number;
  percentage: number;
}

export interface TeamUsageTrendPoint {
  date: string;
  chargedMinor: number;
  byModel: Record<string, number>;
}

export interface TeamQuotaSummary {
  accountingPeriod: string;
  chargedMinor: number;
  settledMinor: number;
  heldMinor: number;
  limitedCount: number;
  limitedTotalMinor: number;
  limitedRemainingMinor: number;
  unlimitedCount: number;
}

export interface TeamUsageMember extends TeamMemberSummary {
  taskCount: number;
  callCount: number;
  rangeChargedMinor: number;
}

/** 完整筛选范围的金额分类合计（人民币分）。 */
export interface TeamUsageTotals {
  settledMinor: number;
  estimatedMinor: number;
  unpricedCount: number;
  uncertainCount: number;
}

/**
 * 完整筛选范围的明细计数。独立制作操作的尝试计入制作任务的费用与详情；
 * `generationTasks` 是制作任务数（分页单位）。
 */
export interface TeamUsageCounts {
  generationTasks: number;
  channelCalls: number;
  legacyAttempts: number;
  unmappedAttempts: number;
}

/**
 * `section=summary` 的完整摘要：额度、金额、计数、模型排行、趋势、成员统计与
 * 模型选项。**不携带**任何全量任务/尝试数组；`totals`/`counts`/排行/趋势/成员/
 * 模型选项都对完整筛选范围求值，不随页码或 section 变化。
 */
export interface TeamUsageSummary {
  totals: TeamUsageTotals;
  counts: TeamUsageCounts;
  models: TeamModelUsage[];
  trend: TeamUsageTrendPoint[];
  members: TeamUsageMember[];
  teamQuota: TeamQuotaSummary | null;
  modelOptions: string[];
  taskCount: number;
  attemptCount: number;
  /**
   * 成片产出与单条成本（02 号票）。与 `totals`/`models`/`trend` 是**两套口径**：
   * 这里按项目创建日期归集项目全周期成本，不受明细区模型/结果筛选影响。
   */
  filmCost: TeamFilmCostSummary;
  localAgentIncluded: false;
  costNotice: string;
}

export const TEAM_USAGE_COST_NOTICE = '金额为工作台预估与结算口径，不等于供应商最终账单；本地 Agent 不计入。';

interface AttemptRow {
  attemptId: string;
  operationId: string;
  mediaTaskId: string | null;
  taskId: string;
  businessAttemptId: string;
  businessAttemptNo: number;
  submitRound: number;
  transportSeq: number;
  actorUserId: string;
  employeeId: string;
  actorDisplayName: string;
  scopeType: string;
  scopeId: string;
  module: string;
  step: string;
  model: string | null;
  quoteKind: string;
  submissionState: string;
  outcome: string | null;
  remoteId: string | null;
  reservedMinor: number;
  actualMinor: number | null;
  costState: string;
  policyVersion: number;
  accountingPeriod: string;
  configVersion: string | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  errorId: string | null;
  usageMirrorCount: number;
  unifiedModel: string | null;
  createdAt: string;
}

function scopedActor(viewer: TeamViewer, requested?: string): string | undefined {
  if (viewer.role === 'admin') return requested;
  if (requested && requested !== viewer.userId) {
    throw new TeamUsageError(403, 'usage_query_forbidden', '只能查询本人的用量。');
  }
  return viewer.userId;
}

function mapAttempt(row: AttemptRow): TeamUsageAttempt {
  const costStatus: TeamCostStatus = row.costState === 'released'
    ? 'released'
    : row.actualMinor !== null && row.costState === 'settled'
      ? 'settled'
      : row.costState === 'unknown' && row.outcome !== null
        ? 'uncertain'
        : row.quoteKind === 'unpriced'
          ? 'unpriced'
          : row.costState === 'unknown'
            ? 'uncertain'
            : 'estimated';
  const model = row.model || '未定价模型';
  return {
    attemptId: row.attemptId,
    operationId: row.operationId,
    mediaTaskId: row.mediaTaskId,
    taskId: row.taskId,
    businessAttemptId: row.businessAttemptId,
    businessAttemptNo: row.businessAttemptNo,
    submitRound: row.submitRound,
    transportSeq: row.transportSeq,
    actorUserId: row.actorUserId,
    employeeId: row.employeeId,
    actorDisplayName: row.actorDisplayName,
    scope: { resourceType: row.scopeType, resourceId: row.scopeId },
    module: row.module,
    step: row.step,
    model,
    reportingModel: reportingModelName(row.unifiedModel, model),
    submissionState: row.submissionState,
    outcome: row.outcome,
    remoteId: row.remoteId,
    reservedMinor: row.reservedMinor,
    actualMinor: row.actualMinor,
    costStatus,
    policyVersion: row.policyVersion,
    accountingPeriod: row.accountingPeriod,
    configVersion: row.configVersion,
    clientVersion: row.clientVersion,
    serverReleaseId: row.serverReleaseId,
    errorId: row.errorId,
    usageMirrorStatus: row.usageMirrorCount > 0 ? 'recorded' : 'missing',
    unifiedModel: row.unifiedModel,
    createdAt: row.createdAt,
  };
}

/** 员工投影把统一模型的真实通道模型收敛为统一模型名；管理员保留真实身份。 */
function projectAttempt(viewer: TeamViewer, item: TeamUsageAttempt): TeamUsageAttempt {
  return viewer.role === 'admin' || item.unifiedModel === null
    ? item
    : { ...item, model: item.reportingModel };
}

const ATTEMPT_SELECT = (sources: UsageAttemptSqlSources) => `a.id AS attemptId, o.id AS operationId,
  o.mediaTaskId, o.taskId, o.businessAttemptId,
  a.businessAttemptNo, a.submitRound, a.transportSeq, a.actorId AS actorUserId,
  u.employeeId, u.displayName AS actorDisplayName, o.scopeType, o.scopeId,
  o.module, o.step, ${sources.model} AS model,
  ${sources.unifiedModel} AS unifiedModel,
  ${sources.quoteKind} AS quoteKind,
  a.submissionState, a.terminalState AS outcome, a.remoteId, a.reservedMinor, a.actualMinor,
  a.costState, a.policyVersion, a.accountingPeriod, o.configVersion, o.clientVersion,
  o.serverReleaseId,
  (SELECT e.id FROM team_error_records e WHERE e.attemptId = a.id ORDER BY e.createdAt DESC LIMIT 1) AS errorId,
  (SELECT COUNT(*) FROM usage_ledger l WHERE l.executionAttemptId = a.id) AS usageMirrorCount,
  a.createdAt`;

interface AttemptQuery {
  sources: UsageAttemptSqlSources;
  clauses: string[];
  values: Array<string | number>;
  dateClauseCount: number;
}

function attemptWhere(clauses: readonly string[]): string {
  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

/** 权限 + 业务筛选的唯一拼装处：授权总是在计数/选页之前生效。 */
function attemptQuery(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters,
): AttemptQuery {
  const actorUserId = scopedActor(viewer, filters.actorUserId);
  const sources = attemptSqlSources(db, { parentScopedToAttemptActor: viewer.role !== 'admin' });
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  if (filters.from) { clauses.push('a.createdAt >= ?'); values.push(filters.from); }
  if (filters.to) { clauses.push('a.createdAt < ?'); values.push(filters.to); }
  const dateClauseCount = actorUserId ? 0 : clauses.length;
  if (actorUserId) { clauses.push('a.actorId = ?'); values.push(actorUserId); }
  if (filters.module) { clauses.push('o.module = ?'); values.push(filters.module); }
  if (filters.outcome) { clauses.push('a.terminalState = ?'); values.push(filters.outcome); }
  if (filters.model) {
    const unifiedFilter = ['image2', UNIFIED_KLING3_MODEL_KEY]
      .find((key) => filters.model === key || filters.model === unifiedMediaDisplayName(key));
    const displayModel = unifiedFilter ?? filters.model;
    clauses.push(`(COALESCE(${sources.model}, '未定价模型') = ? OR ${sources.unifiedModel} = ?)`);
    values.push(filters.model, displayModel);
  }
  return { sources, clauses, values, dateClauseCount };
}

/**
 * 全范围真实尝试投影（不分页）。接口列表必须走 `listTeamUsageAttempts`；
 * 本函数供 CSV 导出与回归测试使用，不做隐式截断。
 */
export function queryTeamUsage(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
): {
  items: TeamUsageAttempt[];
  totals: TeamUsageTotals;
  localAgentIncluded: false;
  costNotice: string;
} {
  const { sources, clauses, values } = attemptQuery(db, viewer, filters);
  const rows = db.prepare(`
    SELECT ${ATTEMPT_SELECT(sources)}
    ${sources.from}
    ${attemptWhere(clauses)}
    ORDER BY a.createdAt DESC, a.id DESC
  `).all(...values) as AttemptRow[];
  const items = rows.map((row) => projectAttempt(viewer, mapAttempt(row)));
  return {
    items,
    totals: {
      settledMinor: items.reduce((sum, item) => sum + (item.costStatus === 'settled' ? item.actualMinor ?? 0 : 0), 0),
      estimatedMinor: items.reduce((sum, item) => sum + (item.costStatus === 'estimated' ? item.reservedMinor : 0), 0),
      unpricedCount: items.filter((item) => item.costStatus === 'unpriced').length,
      uncertainCount: items.filter((item) => item.costStatus === 'uncertain').length,
    },
    localAgentIncluded: false,
    costNotice: TEAM_USAGE_COST_NOTICE,
  };
}

/** 完整筛选范围的金额分类合计（SQL 聚合，不加载尝试对象）。 */
export function queryTeamUsageTotals(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
): TeamUsageTotals {
  const { sources, clauses, values } = attemptQuery(db, viewer, filters);
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(${sources.settledMinor}), 0) AS settledMinor,
      COALESCE(SUM(${sources.estimatedMinor}), 0) AS estimatedMinor,
      COALESCE(SUM(${sources.unpricedCount}), 0) AS unpricedCount,
      COALESCE(SUM(${sources.uncertainCount}), 0) AS uncertainCount
    ${sources.from}
    ${attemptWhere(clauses)}
  `).get(...values) as TeamUsageTotals | undefined;
  return {
    settledMinor: Number(row?.settledMinor ?? 0),
    estimatedMinor: Number(row?.estimatedMinor ?? 0),
    unpricedCount: Number(row?.unpricedCount ?? 0),
    uncertainCount: Number(row?.uncertainCount ?? 0),
  };
}

/**
 * 完整筛选范围的互斥分类计数（SQL 聚合）。
 * `channelCalls` / `legacyAttempts` / `unmappedAttempts` 与三个明细 section 的
 * `pagination.total` 同口径；`generationTasks` 与 `section=tasks` 的总数同口径。
 */
export function queryTeamUsageCounts(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
): TeamUsageCounts {
  const generationTasks = countTeamProductionUsageTasks(db, viewer, filters);
  const { sources, clauses, values } = attemptQuery(db, viewer, filters);
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN ${sources.channels} THEN 1 ELSE 0 END), 0) AS channelCalls,
      COALESCE(SUM(CASE WHEN ${sources.legacy} THEN 1 ELSE 0 END), 0) AS legacyAttempts,
      COALESCE(SUM(CASE WHEN ${sources.unmapped} THEN 1 ELSE 0 END), 0) AS unmappedAttempts
    ${sources.from}
    ${attemptWhere(clauses)}
  `).get(...values) as { channelCalls: number; legacyAttempts: number; unmappedAttempts: number } | undefined;
  return {
    generationTasks,
    channelCalls: Number(row?.channelCalls ?? 0),
    legacyAttempts: Number(row?.legacyAttempts ?? 0),
    unmappedAttempts: Number(row?.unmappedAttempts ?? 0),
  };
}

interface ModelGroupRow {
  unifiedModel: string | null;
  model: string | null;
  module: string;
  callCount: number;
  chargedMinor: number;
  settledMinor: number;
  estimatedMinor: number;
  unpricedCount: number;
  uncertainCount: number;
}

interface RangeMemberRow {
  userId: string;
  taskCount: number;
  callCount: number;
  rangeChargedMinor: number;
}

interface TrendGroupRow {
  day: string;
  unifiedModel: string | null;
  model: string | null;
  chargedMinor: number;
}

function usageTrend(
  from: string,
  to: string,
  rows: readonly TrendGroupRow[],
): TeamUsageTrendPoint[] {
  const firstDay = usageDateLabel(new Date(from));
  const endDay = usageDateLabel(new Date(to));
  const points: TeamUsageTrendPoint[] = [];
  for (let date = firstDay; date < endDay; date = addUsageDays(date, 1)) {
    points.push({ date, chargedMinor: 0, byModel: {} });
  }
  const byDate = new Map(points.map((point) => [point.date, point]));
  for (const row of rows) {
    const point = byDate.get(row.day);
    if (!point) continue;
    const model = reportingModelName(row.unifiedModel, row.model ?? '未定价模型');
    point.chargedMinor += Number(row.chargedMinor);
    point.byModel[model] = (point.byModel[model] ?? 0) + Number(row.chargedMinor);
  }
  return points;
}

function buildModelUsage(
  rows: readonly ModelGroupRow[],
  productionTaskCounts: ReadonlyMap<string, number>,
  legacyTaskCounts: ReadonlyMap<string, number>,
): TeamModelUsage[] {
  const modelMap = new Map<string, TeamModelUsage>();
  for (const row of rows) {
    const model = reportingModelName(row.unifiedModel, row.model ?? '未定价模型');
    const current = modelMap.get(model) ?? {
      model, modules: [], taskCount: 0, callCount: 0, chargedMinor: 0,
      settledMinor: 0, estimatedMinor: 0, unpricedCount: 0, uncertainCount: 0, percentage: 0,
    };
    current.callCount += Number(row.callCount);
    current.chargedMinor += Number(row.chargedMinor);
    current.settledMinor += Number(row.settledMinor);
    current.estimatedMinor += Number(row.estimatedMinor);
    current.unpricedCount += Number(row.unpricedCount);
    current.uncertainCount += Number(row.uncertainCount);
    if (!current.modules.includes(row.module)) current.modules.push(row.module);
    modelMap.set(model, current);
  }
  for (const [model, taskCount] of productionTaskCounts) {
    const current = modelMap.get(model) ?? {
      model, modules: [], taskCount: 0, callCount: 0, chargedMinor: 0,
      settledMinor: 0, estimatedMinor: 0, unpricedCount: 0, uncertainCount: 0, percentage: 0,
    };
    current.taskCount += taskCount;
    modelMap.set(model, current);
  }
  for (const [model, taskCount] of legacyTaskCounts) {
    const current = modelMap.get(model) ?? {
      model, modules: [], taskCount: 0, callCount: 0, chargedMinor: 0,
      settledMinor: 0, estimatedMinor: 0, unpricedCount: 0, uncertainCount: 0, percentage: 0,
    };
    current.taskCount += taskCount;
    modelMap.set(model, current);
  }
  const chargedTotal = [...modelMap.values()].reduce((sum, model) => sum + model.chargedMinor, 0);
  return [...modelMap.values()].map((model) => ({
    ...model,
    modules: model.modules.sort((left, right) => left.localeCompare(right)),
    percentage: chargedTotal > 0 ? model.chargedMinor / chargedTotal * 100 : 0,
  })).sort((left, right) => right.chargedMinor - left.chargedMinor
    || right.callCount - left.callCount
    || left.model.localeCompare(right.model));
}

/**
 * 授权范围内**完整候选**模型选项（不受日期/结果/模型筛选与分页影响）。
 * 管理员看全团队，员工只看本人；选中一个模型后仍能换选其它模型。
 *
 * 03 号票：候选集按「连接 + 授权范围」缓存，指纹不一致时立即回退实时查询
 * （见 `model-option-cache.ts`），不会返回无法证明仍然有效的清单。
 */
function queryModelOptions(db: Database.Database, viewer: TeamViewer, ownReadTransaction = false): string[] {
  const actorUserId = scopedActor(viewer);
  return readUsageModelOptionsCached(db, `usage:${viewer.role}:${actorUserId ?? 'all'}`, () => {
    const sources = attemptSqlSources(db, { parentScopedToAttemptActor: viewer.role !== 'admin' });
    const attemptRows = db.prepare(`
      SELECT DISTINCT ${sources.unifiedModel} AS unifiedModel, ${sources.model} AS model
      ${sources.from}
      ${actorUserId ? 'WHERE a.actorId = ?' : ''}
    `).all(...(actorUserId ? [actorUserId] : [])) as Array<{ unifiedModel: string | null; model: string | null }>;
    const taskRows = db.prepare(`
      SELECT DISTINCT t.unifiedModel AS unifiedModel
      FROM execution_media_tasks t
      ${actorUserId ? 'WHERE t.actorId = ?' : ''}
    `).all(...(actorUserId ? [actorUserId] : [])) as Array<{ unifiedModel: string }>;
    const names = new Set<string>();
    for (const row of attemptRows) names.add(reportingModelName(row.unifiedModel, row.model ?? '未定价模型'));
    for (const row of taskRows) names.add(reportingModelName(row.unifiedModel, row.unifiedModel));
    return [...names].sort();
  }, ownReadTransaction);
}

/**
 * 单遍索引流式聚合（03 号票）。
 *
 * 汇总原先对同一批日期筛选的尝试表跑了 7 条独立 SQL（金额分类合计、分类计数、模型排行、
 * 按日趋势、尝试总数、非统一模型任务数、按成员范围统计）。这里只扫一遍
 * `execution_attempts`（走 v14 的时间/成员索引），把每行的必要列取回来后在内存里一次算出
 * 上述全部指标：
 *
 * - 金额分类沿用 `attemptCostExpressions()` 的优先级，操作归属条件来自共享 SQL；
 * - 报价快照（`o.quoteJson`）**按需**解析：已释放、已结算、已终结未知三种状态根本不需要它，
 *   这也正是原 CASE 的短路顺序；
 * - 同一份快照字符串在一次扫描内做有界 memoization，重复模型/报价不再反复 JSON.parse；
 * - 按日归桶仍交给 SQLite 的 `date(createdAt,'+8 hours')`，逐日语义与趋势 SQL 一致。
 */
const SNAPSHOT_MEMO_LIMIT = 1024;

type StreamedAttemptRow = [
  actorUserId: string, operationId: string, taskId: string | null, module: string,
  costState: string, actualMinor: number | null, terminalState: string | null,
  reservedMinor: number, quoteJson: string | null, mappedUnifiedModel: string | null,
  providerJson: string | null, pricingJson: string | null, parentState: number,
  day: string | null,
];

/** 与 `attemptCostExpressions()` 逐项等价的 JS 版本；只在需要时才解析报价快照。 */
function streamedCostStatus(costState: string, actualMinor: number | null, terminalState: string | null,
  quoteJson: string | null, quoteKind: (json: string | null) => string | null): string {
  if (costState === 'released') return 'released';
  if (actualMinor !== null && costState === 'settled') return 'settled';
  if (costState === 'unknown' && terminalState !== null) return 'uncertain';
  if (quoteKind(quoteJson) === 'unpriced') return 'unpriced';
  if (costState === 'unknown') return 'uncertain';
  return 'estimated';
}

interface StreamedAggregates {
  totals: TeamUsageTotals;
  channelCalls: number;
  legacyAttempts: number;
  unmappedAttempts: number;
  attemptCount: number;
  modelRows: ModelGroupRow[];
  trendRows: TrendGroupRow[];
  legacyTaskRows: Array<{ model: string | null; taskCount: number }>;
  rangeRows: RangeMemberRow[];
}

interface AttemptModelGroups {
  modules: Map<string, ModelGroupRow>;
  days: Map<string, TrendGroupRow>;
}

function streamAttemptAggregates(db: Database.Database, query: AttemptQuery): StreamedAggregates {
  if (query.dateClauseCount && !db.inTransaction) {
    return db.transaction(() => streamAttemptAggregates(db, query)).deferred();
  }
  const { sources, clauses, values, dateClauseCount } = query;
  let scan = clauses;
  let scanValues = values;
  if (dateClauseCount) {
    const dates = clauses.slice(0, dateClauseCount).join(' AND ');
    const bounds = db.prepare(`SELECT MIN(a.rowid) AS first, MAX(a.rowid) AS last, COUNT(*) AS hits
      FROM execution_attempts a WHERE ${dates}`).get(...values.slice(0, dateClauseCount)) as {
      first: number | null; last: number | null; hits: number;
    };
    // 连续写入的账期通常覆盖相邻物理行。密集时顺序扫描，并逐行保留日期筛选。
    if (bounds.first !== null && bounds.last !== null && bounds.last - bounds.first + 1 <= 2 * bounds.hits) {
      scan = ['a.rowid BETWEEN ? AND ?', ...clauses];
      scanValues = [bounds.first, bounds.last, ...values];
    } else {
      scan = [`a.rowid IN (SELECT a.rowid FROM execution_attempts a WHERE ${dates})`, ...clauses.slice(dateClauseCount)];
    }
  }
  const from = dateClauseCount ? sources.from
    .replace('FROM execution_attempts a', 'FROM execution_attempts a NOT INDEXED')
    .replace('JOIN execution_operations', 'CROSS JOIN execution_operations')
    .replace('JOIN team_users', 'CROSS JOIN team_users') : sources.from;
  const rows = db.prepare(`
    SELECT a.actorId, o.id, o.taskId, o.module, a.costState, a.actualMinor, a.terminalState,
      a.reservedMinor, CASE WHEN a.costState = 'released'
        OR (a.costState = 'settled' AND a.actualMinor IS NOT NULL)
        OR (a.costState = 'unknown' AND a.terminalState IS NOT NULL) THEN NULL ELSE o.quoteJson END,
      ${sources.mappedUnifiedModel}, a.providerSnapshotJson, a.pricingSnapshotJson,
      CASE WHEN pt.id IS NOT NULL THEN 1 WHEN o.mediaTaskId IS NOT NULL THEN 2
        WHEN ${sources.standaloneOperation} THEN 3 ELSE 4 END,
      date(a.createdAt, '+8 hours')
    ${from}
    ${attemptWhere(scan)}
  `).raw().iterate(...scanValues) as Iterable<StreamedAttemptRow>;

  // 许多尝试复用同一份供应商、定价或报价快照。只保留本次扫描的一小批解析结果。
  const snapshots = new Map<string, Record<string, string | null>>();
  const empty = {};
  const invalid = { kind: 'unpriced' };
  function snapshot(json: string | null): Record<string, string | null> {
    if (json === null) return invalid;
    const cached = snapshots.get(json);
    if (cached) return cached;
    let parsed;
    try { parsed = JSON.parse(json) ?? empty; } catch { parsed = invalid; }
    const fields = typeof parsed === 'object' ? parsed : empty;
    if (json.length <= 4096) {
      if (snapshots.size >= SNAPSHOT_MEMO_LIMIT) snapshots.clear();
      snapshots.set(json, fields);
    }
    return fields;
  }
  const quoteKind = (json: string | null) => snapshot(json).kind ?? null;

  let settledMinor = 0;
  let estimatedMinor = 0;
  let unpricedCount = 0;
  let uncertainCount = 0;
  let attemptCount = 0;
  let channelCalls = 0;
  let legacyAttempts = 0;
  let unmappedAttempts = 0;

  const modelsByIdentity = new Map<string | null, Map<string | null, AttemptModelGroups>>();
  const modelRows: ModelGroupRow[] = [];
  const trendRows: TrendGroupRow[] = [];
  const legacyTasks = new Map<string, Set<string>>();
  const ranges = new Map<string, { tasks: Set<string | null>; standalone: Set<string>; callCount: number; rangeChargedMinor: number }>();
  for (const [actorUserId, operationId, taskId, moduleKey, costState, actualMinor, terminalState,
    reservedMinor, quoteJson, mappedUnifiedModel, providerJson, pricingJson, parentState, attemptDay] of rows) {
    const provider = snapshot(providerJson);
    const unifiedModel = mappedUnifiedModel ?? provider.unifiedModel ?? null;
    const model = snapshot(pricingJson).coreModelKey ?? provider.coreModelKey ?? provider.requestModel
      ?? provider.model ?? provider.modelAlias ?? provider.resourceId ?? null;
    const classification = parentState >= 3 && unifiedModel !== null ? 2 : parentState;
    attemptCount++;
    const costStatus = streamedCostStatus(costState, actualMinor, terminalState, quoteJson, quoteKind);
    const chargedMinor = costStatus === 'settled'
      ? (actualMinor ?? 0)
      : costStatus === 'estimated' || costStatus === 'uncertain' ? reservedMinor : 0;
    if (costStatus === 'settled') settledMinor += actualMinor ?? 0;
    else if (costStatus === 'estimated') estimatedMinor += reservedMinor;
    else if (costStatus === 'unpriced') unpricedCount += 1;
    else if (costStatus === 'uncertain') uncertainCount += 1;
    if (classification === 1) channelCalls += 1;
    if (classification === 2) unmappedAttempts += 1;
    if (classification === 4) legacyAttempts += 1;

    let byModel = modelsByIdentity.get(unifiedModel);
    if (!byModel) {
      byModel = new Map();
      modelsByIdentity.set(unifiedModel, byModel);
    }
    let groups = byModel.get(model);
    if (!groups) {
      groups = { modules: new Map(), days: new Map() };
      byModel.set(model, groups);
    }

    let modelGroup = groups.modules.get(moduleKey);
    if (!modelGroup) {
      modelGroup = {
        unifiedModel, model, module: moduleKey,
        callCount: 0, chargedMinor: 0, settledMinor: 0, estimatedMinor: 0, unpricedCount: 0, uncertainCount: 0,
      };
      groups.modules.set(moduleKey, modelGroup);
      modelRows.push(modelGroup);
    }
    modelGroup.callCount += 1;
    modelGroup.chargedMinor += chargedMinor;
    if (costStatus === 'settled') modelGroup.settledMinor += actualMinor ?? 0;
    else if (costStatus === 'estimated') modelGroup.estimatedMinor += reservedMinor;
    else if (costStatus === 'unpriced') modelGroup.unpricedCount += 1;
    else if (costStatus === 'uncertain') modelGroup.uncertainCount += 1;

    const day = attemptDay ?? '0000-01-01';
    let trendGroup = groups.days.get(day);
    if (!trendGroup) {
      trendGroup = { day, unifiedModel, model, chargedMinor: 0 };
      groups.days.set(day, trendGroup);
      trendRows.push(trendGroup);
    }
    trendGroup.chargedMinor += chargedMinor;

    if (classification === 4 && taskId !== null) {
      const name = model ?? '未定价模型';
      const tasks = legacyTasks.get(name) ?? new Set<string>();
      tasks.add(taskId);
      legacyTasks.set(name, tasks);
    }

    let range = ranges.get(actorUserId);
    if (!range) {
      range = { tasks: new Set(), standalone: new Set(), callCount: 0, rangeChargedMinor: 0 };
      ranges.set(actorUserId, range);
    }
    if (classification === 3) range.standalone.add(operationId);
    else range.tasks.add(taskId);
    range.callCount += 1;
    range.rangeChargedMinor += chargedMinor;
  }

  return {
    totals: { settledMinor, estimatedMinor, unpricedCount, uncertainCount },
    channelCalls,
    legacyAttempts,
    unmappedAttempts,
    attemptCount,
    modelRows,
    trendRows,
    legacyTaskRows: [...legacyTasks.entries()].map(([model, tasks]) => ({ model, taskCount: tasks.size })),
    rangeRows: [...ranges.entries()].map(([userId, range]) => ({
      userId, taskCount: range.tasks.size + range.standalone.size, callCount: range.callCount, rangeChargedMinor: range.rangeChargedMinor,
    })),
  };
}

function teamQuotaFromMembers(
  memberRows: ReadonlyArray<Pick<TeamMemberSummary,
    'monthChargedMinor' | 'monthSettledMinor' | 'heldMinor' | 'monthlyLimitMinor' | 'remainingMinor'>>,
  now: Date,
): TeamQuotaSummary {
  const limited = memberRows.filter((member) => member.monthlyLimitMinor !== null);
  return {
    accountingPeriod: shanghaiAccountingPeriod(now),
    chargedMinor: memberRows.reduce((sum, member) => sum + member.monthChargedMinor, 0),
    settledMinor: memberRows.reduce((sum, member) => sum + member.monthSettledMinor, 0),
    heldMinor: memberRows.reduce((sum, member) => sum + member.heldMinor, 0),
    limitedCount: limited.length,
    limitedTotalMinor: limited.reduce((sum, member) => sum + (member.monthlyLimitMinor ?? 0), 0),
    limitedRemainingMinor: limited.reduce((sum, member) => sum + (member.remainingMinor ?? 0), 0),
    unlimitedCount: memberRows.length - limited.length,
  };
}

/**
 * The self view still renders the team quota header, but it must not build all
 * per-member policy/attention/module details. Read only the fields that feed
 * that header.
 */
function readTeamQuotaSummary(db: Database.Database, now: Date): TeamQuotaSummary {
  const period = shanghaiAccountingPeriod(now);
  const memberIds = db.prepare('SELECT id FROM team_users WHERE deletedAt IS NULL ORDER BY employeeId')
    .pluck().all() as string[];
  if (memberIds.length === 0) {
    return {
      accountingPeriod: period,
      chargedMinor: 0,
      settledMinor: 0,
      heldMinor: 0,
      limitedCount: 0,
      limitedTotalMinor: 0,
      limitedRemainingMinor: 0,
      unlimitedCount: 0,
    };
  }
  const placeholders = memberIds.map(() => '?').join(',');
  const policies = new Map(
    (db.prepare(`SELECT actorId, monthlyLimitMinor FROM execution_actor_policies
      WHERE actorId IN (${placeholders})`).all(...memberIds) as Array<{
        actorId: string;
        monthlyLimitMinor: number | null;
      }>).map((row) => [row.actorId, row.monthlyLimitMinor]),
  );
  const costs = new Map(
    (db.prepare(`
      SELECT r.actorId,
        COALESCE(SUM(${chargedCostExpression()}), 0) AS chargedMinor,
        COALESCE(SUM(CASE WHEN r.state = 'settled' AND r.costState = 'settled'
          THEN r.actualMinor ELSE 0 END), 0) AS settledMinor,
        COALESCE(SUM(CASE WHEN r.state = 'held' THEN r.reservedMinor ELSE 0 END), 0) AS heldMinor
      FROM execution_reservations r ${indexHint(db, 'idx_execution_cost_month_attempt')}
      WHERE r.kind = 'cost' AND r.accountingPeriod = ?
      GROUP BY r.actorId
    `).all(period) as Array<{
      actorId: string;
      chargedMinor: number;
      settledMinor: number;
      heldMinor: number;
    }>).map((row) => [row.actorId, row]),
  );
  return teamQuotaFromMembers(memberIds.map((userId) => {
    const cost = costs.get(userId);
    const monthlyLimitMinor = policies.has(userId)
      ? policies.get(userId)!
      : DEFAULT_ACTOR_POLICY.monthlyLimitMinor;
    const monthChargedMinor = Number(cost?.chargedMinor ?? 0);
    return {
      monthChargedMinor,
      monthSettledMinor: Number(cost?.settledMinor ?? 0),
      heldMinor: Number(cost?.heldMinor ?? 0),
      monthlyLimitMinor,
      remainingMinor: monthlyLimitMinor === null
        ? null : Math.max(0, monthlyLimitMinor - monthChargedMinor),
    };
  }), now);
}

/**
 * 完整筛选范围的模型排行、趋势、成员统计、额度卡与模型选项。
 * 全部通过 SQL 聚合/定向查询求值，不依赖当前页或 section。
 */
export function queryTeamUsageAnalytics(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
  now = new Date(),
  precomputed?: {
    ownReadTransaction?: boolean;
    aggregates?: StreamedAggregates;
    productionRows?: Array<{ unifiedModel: string | null; model: string; taskCount: number }>;
    generationTasks?: number;
  },
): {
  models: TeamModelUsage[];
  trend: TeamUsageTrendPoint[];
  members: TeamUsageMember[];
  teamQuota: TeamQuotaSummary | null;
  modelOptions: string[];
  taskCount: number;
  attemptCount: number;
} {
  const aggregates = precomputed?.aggregates ?? streamAttemptAggregates(db, attemptQuery(db, viewer, filters));
  const productionRows = precomputed?.productionRows ?? countProductionUsageTasksByModel(db, viewer, filters);
  const productionTaskCounts = new Map<string, number>();
  for (const row of productionRows) {
    const model = reportingModelName(row.unifiedModel, row.model);
    productionTaskCounts.set(model, (productionTaskCounts.get(model) ?? 0) + Number(row.taskCount));
  }
  const legacyTaskCounts = new Map<string, number>();
  for (const row of aggregates.legacyTaskRows) {
    const model = reportingModelName(null, row.model ?? '未定价模型');
    legacyTaskCounts.set(model, (legacyTaskCounts.get(model) ?? 0) + Number(row.taskCount));
  }
  const models = buildModelUsage(aggregates.modelRows, productionTaskCounts, legacyTaskCounts);
  const taskCount = [...productionTaskCounts.values(), ...legacyTaskCounts.values()]
    .reduce((sum, count) => sum + count, 0);
  const defaults = getShanghaiUsagePeriods(now).month;
  const trend = usageTrend(filters.from ?? defaults.from, filters.to ?? defaults.to, aggregates.trendRows);
  const modelOptions = queryModelOptions(db, viewer, precomputed?.ownReadTransaction);
  if (viewer.role !== 'admin') {
    return {
      models, trend, members: [], teamQuota: null, modelOptions, taskCount,
      attemptCount: aggregates.attemptCount,
    };
  }

  const selfOnly = filters.actorUserId === viewer.userId;
  const memberRows = selfOnly
    ? [readTeamMemberSummary(db, viewer, viewer.userId, now)]
    : listTeamMembers(db, viewer, { now }).items;
  const byActor = new Map(aggregates.rangeRows.map((row) => [row.userId, row]));
  const members = memberRows.map((member) => {
    const row = byActor.get(member.userId);
    return {
      ...member,
      taskCount: Number(row?.taskCount ?? 0),
      callCount: Number(row?.callCount ?? 0),
      rangeChargedMinor: Number(row?.rangeChargedMinor ?? 0),
    };
  }).sort((left, right) => right.rangeChargedMinor - left.rangeChargedMinor
    || left.employeeId.localeCompare(right.employeeId));
  const teamQuota = selfOnly ? readTeamQuotaSummary(db, now) : teamQuotaFromMembers(memberRows, now);
  return { models, trend, members, teamQuota, modelOptions, taskCount, attemptCount: aggregates.attemptCount };
}

/**
 * `section=summary`：把完整范围的金额合计、分类计数与分析摘要合在一起。
 * 不加载全量任务/尝试数组，翻页与切 section 不会改变这里的任何金额或排名。
 *
 * 03 号票：同一筛选范围的尝试表只扫一遍（`streamAttemptAggregates`），金额、分类计数、
 * 排行、趋势、尝试总数、非统一模型任务数与按成员统计全部从这一遍里出；制作任务按模型
 * 只统计一次，总制作任务数直接由其各模型计数求和，不再额外调一次总计数。
 */
function attemptAggregateCacheScope(viewer: TeamViewer, filters: TeamUsageFilters): string {
  return JSON.stringify({
    view: viewer.role === 'admin' ? 'team' : 'self',
    viewerUserId: viewer.userId,
    actorUserId: filters.actorUserId ?? null,
    period: [filters.from ?? null, filters.to ?? null],
    module: filters.module ?? null,
    model: filters.model ?? null,
    outcome: filters.outcome ?? null,
  });
}

export function queryTeamUsageSummary(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
  now = new Date(),
  options: { reuseAttemptAggregates?: boolean } = {},
): TeamUsageSummary {
  // 成片汇总只认账期与成员范围；缺省账期与趋势图同源（`getShanghaiUsagePeriods()`）。
  const defaultPeriods = getShanghaiUsagePeriods(now).month;
  const query = attemptQuery(db, viewer, filters);
  // 摘要包含多个聚合查询：放进同一个延迟读事务，保证响应内金额/计数/排行的读视图一致。
  const ownReadTransaction = !db.inTransaction;
  const run = db.transaction((): TeamUsageSummary => {
    const load = () => streamAttemptAggregates(db, query);
    // 连续刷新只复用同一视角、账期和筛选的尝试统计；业务域版本变化会即刻失效。
    // 成员策略、额度与成片仍按当前账期实时读取。
    const aggregates = options.reuseAttemptAggregates
      ? readAttemptAggregatesCached(
        db,
        attemptAggregateCacheScope(viewer, filters),
        load,
        ownReadTransaction,
      )
      : load();
    const productionRows = countProductionUsageTasksByModel(db, viewer, filters, { ownReadTransaction });
    const generationTasks = productionRows.reduce((sum, row) => sum + Number(row.taskCount), 0);
    return {
      totals: { ...aggregates.totals },
      counts: {
        generationTasks,
        channelCalls: aggregates.channelCalls,
        legacyAttempts: aggregates.legacyAttempts,
        unmappedAttempts: aggregates.unmappedAttempts,
      },
      ...queryTeamUsageAnalytics(db, viewer, filters, now, {
        aggregates, productionRows, generationTasks, ownReadTransaction,
      }),
      filmCost: queryTeamFilmCost(db, viewer, {
        from: filters.from ?? defaultPeriods.from,
        to: filters.to ?? defaultPeriods.to,
        actorUserId: filters.actorUserId,
      }),
      localAgentIncluded: false,
      costNotice: TEAM_USAGE_COST_NOTICE,
    };
  });
  return run.deferred();
}

/**
 * 读取 `channels` / `legacy` / `unmapped` 明细分区（每 attempt 一条）。
 *
 * 分类用数据库真实父任务身份判断（不依赖本页 ID 集合或父任务账期）；员工请求
 * `channels`/`unmapped` 直接 403，不能只在 UI 隐藏。分页单位是真实尝试。
 */
export function listTeamUsageAttempts(
  db: Database.Database,
  viewer: TeamViewer,
  section: TeamUsageAttemptSection,
  filters: TeamUsageFilters = {},
  page: TeamPageParamInput = {},
): { items: TeamUsageAttempt[]; pagination: TeamPagination } {
  if (isAdminOnlyUsageSection(section) && viewer.role !== 'admin') {
    throw new TeamUsageError(403, 'usage_section_forbidden', '只有管理员可以查看该用量明细分类。');
  }
  const { sources, clauses, values } = attemptQuery(db, viewer, filters);
  const classification = section === 'channels'
    ? sources.channels
    : section === 'legacy'
      ? sources.legacy
      : sources.unmapped;
  const allClauses = [...clauses, classification];
  const request = parseTeamPage(page);
  // 计数与选页在同一读事务里（一致读视图），避免并发写入让 total 与当前页错位。
  const run = db.transaction(() => {
    const total = Number(db.prepare(`
      SELECT COUNT(*) FROM (
        SELECT 1 ${sources.from} ${attemptWhere(allClauses)}
      )
    `).pluck().get(...values) ?? 0);
    const { pagination, offset } = resolveTeamPage(request, total);
    if (total === 0) return { items: [], pagination };
    const rows = db.prepare(`
      SELECT ${ATTEMPT_SELECT(sources)}
      ${sources.from}
      ${attemptWhere(allClauses)}
      ORDER BY a.createdAt DESC, a.id DESC
      LIMIT ? OFFSET ?
    `).all(...values, pagination.pageSize, offset) as AttemptRow[];
    return {
      items: rows.map((row) => projectAttempt(viewer, mapAttempt(row))),
      pagination,
    };
  });
  return run.deferred();
}

/**
 * `section=tasks`：统一制作任务及独立制作操作分页。
 */
export function listTeamUsageTasks(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters = {},
  page: TeamPageParamInput = {},
): { items: TeamProductionTaskView[]; pagination: TeamPagination } {
  return listTeamProductionUsageTasks(db, viewer, filters, page);
}

interface MemberRow {
  userId: string;
  employeeId: string;
  displayName: string;
  role: 'employee' | 'admin';
  accountStatus: 'active' | 'disabled';
  mustChangePassword: number;
}

/** `execution_actor_policies` 的原始行（批量聚合直接读，不逐人调 `readActorPolicy`）。 */
interface StoredActorPolicyRow {
  actorId: string;
  monthlyLimitMinor: number | null;
  currency: 'CNY';
  personalConcurrency: number;
  paused: number;
  allowedModelsJson: string | null;
  concurrencyMode: 'inherit' | 'fixed' | null;
  timezone: 'Asia/Shanghai';
  version: number;
}

export interface TeamMemberSummary {
  userId: string;
  employeeId: string;
  displayName: string;
  role: 'employee' | 'admin';
  accountStatus: 'active' | 'disabled';
  mustChangePassword: boolean;
  todayChargedMinor: number;
  monthChargedMinor: number;
  monthSettledMinor: number;
  heldMinor: number;
  monthlyLimitMinor: number | null;
  remainingMinor: number | null;
  currentConcurrency: number;
  concurrencyLimit: number | null;
  concurrencyMode: ActorPolicy['concurrencyMode'];
  concurrencySource: ActorPolicy['concurrencySource'];
  paused: boolean;
  allowedModels: string[] | null;
  policyVersion: number;
  waitingReason: string | null;
  attention: boolean;
  modules: Array<{ module: string; chargedMinor: number }>;
}

function memberSummary(db: Database.Database, row: MemberRow, now: Date): TeamMemberSummary {
  const policy = readActorPolicy(db, row.userId);
  const period = shanghaiAccountingPeriod(now);
  const periods = getShanghaiUsagePeriods(now);
  const monthChargedMinor = monthlyCostUsage(db, row.userId, period);
  const todayChargedMinor = Number(db.prepare(`
    SELECT COALESCE(SUM(${chargedCostExpression()}), 0) AS amount
    FROM execution_reservations r JOIN execution_attempts a ON a.id = r.attemptId
    WHERE r.kind = 'cost' AND r.actorId = ? AND a.createdAt >= ? AND a.createdAt < ?
  `).pluck().get(row.userId, periods.today.from, periods.today.to) ?? 0);
  const monthSettledMinor = Number(db.prepare(`
    SELECT COALESCE(SUM(actualMinor), 0) FROM execution_reservations
    WHERE kind = 'cost' AND actorId = ? AND accountingPeriod = ? AND state = 'settled' AND costState = 'settled'
  `).pluck().get(row.userId, period) ?? 0);
  const heldMinor = Number(db.prepare(`
    SELECT COALESCE(SUM(reservedMinor), 0) FROM execution_reservations
    WHERE kind = 'cost' AND actorId = ? AND accountingPeriod = ? AND state = 'held'
  `).pluck().get(row.userId, period) ?? 0);
  const currentConcurrency = Number(db.prepare(`
    SELECT COUNT(*) FROM execution_reservations
    WHERE kind = 'concurrency' AND poolKey = ? AND state = 'held'
  `).pluck().get(personalConcurrencyPoolKey(row.userId)) ?? 0);
  const waitingReason = db.prepare(`
    SELECT waitReason FROM execution_operations
    WHERE actorId = ? AND status IN ('pending', 'deferred') AND waitReason IS NOT NULL
    ORDER BY updatedAt DESC LIMIT 1
  `).pluck().get(row.userId) as string | undefined;
  const hasUnknown = Boolean(db.prepare(`
    SELECT 1 FROM execution_reservations
    WHERE kind = 'cost' AND actorId = ? AND state IN ('held', 'settled') AND costState = 'unknown' LIMIT 1
  `).get(row.userId));
  const modules = db.prepare(`
    SELECT o.module, COALESCE(SUM(${chargedCostExpression()}), 0) AS chargedMinor
    FROM execution_reservations r
    JOIN execution_attempts a ON a.id = r.attemptId
    JOIN execution_operations o ON o.id = a.operationId
    WHERE r.kind = 'cost' AND r.actorId = ? AND r.accountingPeriod = ?
    GROUP BY o.module ORDER BY chargedMinor DESC, o.module
  `).all(row.userId, period) as Array<{ module: string; chargedMinor: number }>;
  return assembleMemberSummary(row, {
    policy, monthChargedMinor, todayChargedMinor, monthSettledMinor, heldMinor,
    currentConcurrency, waitingReason: waitingReason ?? null, hasUnknown, modules,
  });
}

/**
 * 02 号票：把「每个成员约 9 条查询」的 N+1 聚合改为按成员分组的一批索引查询。
 *
 * 每次都一次读全：团队并发默认 + 全部成员策略，以及按 `actorId` 分组的当月费用/结算/预留、
 * 今日费用（由尝试时间索引驱动）、活跃个人并发、排队等待原因、待核账标记与当月模块分布。
 * 口径与 `memberSummary` 逐项一致，只是把循环搬进了 SQL。
 */
function memberSummariesBatch(
  db: Database.Database,
  rows: readonly MemberRow[],
  now: Date,
): TeamMemberSummary[] {
  if (rows.length === 0) return [];
  const period = shanghaiAccountingPeriod(now);
  const periods = getShanghaiUsagePeriods(now);
  const teamPolicy = readTeamConcurrencyPolicy(db);
  const ids = rows.map((row) => row.userId);
  const placeholders = ids.map(() => '?').join(',');
  const idSet = new Set(ids);
  const policyRows = db.prepare(`
    SELECT * FROM execution_actor_policies WHERE actorId IN (${placeholders})
  `).all(...ids) as StoredActorPolicyRow[];
  const policies = new Map<string, StoredActorPolicyRow>(policyRows.map((row) => [row.actorId, row]));

  // 总额包含孤立预留；只有经尝试找到操作时才有模块归属。
  const monthRows = db.prepare(`
    SELECT r.actorId, o.module,
      SUM(${chargedCostExpression()}) AS chargedMinor,
      SUM(CASE WHEN r.state = 'settled' AND r.costState = 'settled' THEN r.actualMinor END) AS settledMinor,
      SUM(CASE WHEN r.state = 'held' THEN r.reservedMinor END) AS heldMinor
    FROM execution_reservations r ${indexHint(db, 'idx_execution_cost_month_attempt')}
    LEFT JOIN execution_attempts a ${indexHint(db, 'idx_execution_attempt_id_operation')} ON a.id = r.attemptId
    LEFT JOIN execution_operations o ${indexHint(db, 'idx_execution_operation_id_module')} ON o.id = a.operationId
    WHERE r.kind = 'cost' AND r.accountingPeriod = ?
    GROUP BY r.actorId, o.module
    ORDER BY r.actorId, chargedMinor DESC, o.module
  `).all(period) as Array<{
    actorId: string; module: string | null; chargedMinor: number; settledMinor: number | null; heldMinor: number | null;
  }>;

  const month = new Map<string, { chargedMinor: number; settledMinor: number; heldMinor: number }>();
  const modules = new Map<string, Array<{ module: string; chargedMinor: number }>>();
  for (const row of monthRows) {
    if (!idSet.has(row.actorId)) continue;
    const bucket = month.get(row.actorId) ?? { chargedMinor: 0, settledMinor: 0, heldMinor: 0 };
    bucket.chargedMinor += row.chargedMinor;
    bucket.settledMinor += row.settledMinor ?? 0;
    bucket.heldMinor += row.heldMinor ?? 0;
    month.set(row.actorId, bucket);
    if (row.module !== null) {
      const items = modules.get(row.actorId) ?? [];
      items.push({ module: row.module, chargedMinor: row.chargedMinor });
      modules.set(row.actorId, items);
    }
  }

  // 今日已计：由尝试时间索引筛出当日尝试，再按唯一索引关联费用预留，不再扫个人全历史。
  const todayRows = db.prepare(`
    SELECT r.actorId AS actorId, COALESCE(SUM(${chargedCostExpression()}), 0) AS amount
    FROM (SELECT a.id AS id FROM execution_attempts a ${indexHint(db, 'idx_execution_attempts_created')}
      WHERE a.createdAt >= ? AND a.createdAt < ?) t
    JOIN execution_reservations r ON r.attemptId = t.id
    WHERE r.kind = 'cost' AND r.actorId IN (${placeholders})
    GROUP BY r.actorId
  `).all(periods.today.from, periods.today.to, ...ids) as Array<{ actorId: string; amount: number }>;
  const today = new Map(todayRows.map((row) => [row.actorId, Number(row.amount)]));

  // 当前并发：个人并发池的持仓预留，走活跃并发部分索引。
  const concurrencyRows = db.prepare(`
    SELECT r.actorId AS actorId, COUNT(*) AS held
    FROM execution_reservations r ${indexHint(db, 'idx_execution_reservations_active_concurrency')}
    WHERE r.kind = 'concurrency' AND r.state = 'held'
      AND r.poolKey = 'actor:' || r.actorId || ':remote'
      AND r.actorId IN (${placeholders})
    GROUP BY r.actorId
  `).all(...ids) as Array<{ actorId: string; held: number }>;
  const concurrency = new Map(concurrencyRows.map((row) => [row.actorId, Number(row.held)]));

  // 排队等待原因：每位成员取最近一条带原因的排队/延迟操作。
  const waitingRows = db.prepare(`
    SELECT u.id AS actorId, (
      SELECT o.waitReason FROM execution_operations o
        ${indexHint(db, 'idx_execution_member_wait_reason')}
      WHERE o.actorId = u.id AND o.status IN ('pending', 'deferred') AND o.waitReason IS NOT NULL
      ORDER BY o.updatedAt DESC LIMIT 1
    ) AS waitReason FROM team_users u WHERE u.id IN (${placeholders})
  `).all(...ids) as Array<{ actorId: string; waitReason: string | null }>;
  const waiting = new Map(waitingRows.map((row) => [row.actorId, row.waitReason]));

  // 待核账标记：受理不明的费用预留（待核账部分索引）。
  const unknownRows = db.prepare(`
    SELECT DISTINCT r.actorId AS actorId FROM execution_reservations r
      ${indexHint(db, 'idx_execution_reservations_unknown_cost')}
    WHERE r.kind = 'cost' AND r.costState = 'unknown' AND r.state IN ('held', 'settled')
      AND r.actorId IN (${placeholders})
  `).all(...ids) as Array<{ actorId: string }>;
  const unknown = new Set(unknownRows.map((row) => row.actorId));

  return rows.map((row) => {
    const stored = policies.get(row.userId);
    const mode: ActorConcurrencyMode = stored?.concurrencyMode ?? 'legacy';
    const personalConcurrency = stored?.personalConcurrency ?? DEFAULT_ACTOR_POLICY.personalConcurrency;
    const policy: ActorPolicy = {
      actorId: row.userId,
      ...(stored ? {
        monthlyLimitMinor: stored.monthlyLimitMinor,
        currency: stored.currency,
        paused: Boolean(stored.paused),
        allowedModels: stored.allowedModelsJson == null ? null : JSON.parse(stored.allowedModelsJson) as string[],
        timezone: stored.timezone,
        version: stored.version,
      } : { ...DEFAULT_ACTOR_POLICY, version: 0 }),
      personalConcurrency,
      concurrencyMode: mode,
      concurrencySource: mode === 'inherit' ? 'team_default' : mode === 'fixed' ? 'personal_fixed' : 'legacy_fixed',
      effectiveConcurrency: mode === 'inherit'
        ? teamPolicy.mode === 'auto' ? null : teamPolicy.manualDefaultConcurrency
        : personalConcurrency,
    };
    const monthRow = month.get(row.userId);
    return assembleMemberSummary(row, {
      policy,
      monthChargedMinor: Number(monthRow?.chargedMinor ?? 0),
      todayChargedMinor: today.get(row.userId) ?? 0,
      monthSettledMinor: Number(monthRow?.settledMinor ?? 0),
      heldMinor: Number(monthRow?.heldMinor ?? 0),
      currentConcurrency: concurrency.get(row.userId) ?? 0,
      waitingReason: waiting.get(row.userId) ?? null,
      hasUnknown: unknown.has(row.userId),
      modules: modules.get(row.userId) ?? [],
    });
  });
}

/** 单个成员与批量聚合并用的唯一装配点：关注判定与字段顺序只在这里出现一次。 */
function assembleMemberSummary(row: MemberRow, input: {
  policy: ActorPolicy;
  monthChargedMinor: number;
  todayChargedMinor: number;
  monthSettledMinor: number;
  heldMinor: number;
  currentConcurrency: number;
  waitingReason: string | null;
  hasUnknown: boolean;
  modules: Array<{ module: string; chargedMinor: number }>;
}): TeamMemberSummary {
  const { policy } = input;
  const nearLimit = policy.monthlyLimitMinor !== null
    && (input.monthChargedMinor >= policy.monthlyLimitMinor
      || (policy.monthlyLimitMinor > 0 && input.monthChargedMinor / policy.monthlyLimitMinor >= 0.8));
  return {
    ...row,
    mustChangePassword: Boolean(row.mustChangePassword),
    todayChargedMinor: input.todayChargedMinor,
    monthChargedMinor: input.monthChargedMinor,
    monthSettledMinor: input.monthSettledMinor,
    heldMinor: input.heldMinor,
    monthlyLimitMinor: policy.monthlyLimitMinor,
    remainingMinor: policy.monthlyLimitMinor === null
      ? null : Math.max(0, policy.monthlyLimitMinor - input.monthChargedMinor),
    currentConcurrency: input.currentConcurrency,
    concurrencyLimit: policy.effectiveConcurrency,
    concurrencyMode: policy.concurrencyMode,
    concurrencySource: policy.concurrencySource,
    paused: policy.paused,
    allowedModels: policy.allowedModels,
    policyVersion: policy.version,
    waitingReason: input.waitingReason,
    attention: row.accountStatus === 'disabled' || policy.paused || Boolean(input.waitingReason) || input.hasUnknown || nearLimit
      || (policy.effectiveConcurrency !== null && input.currentConcurrency > policy.effectiveConcurrency),
    modules: input.modules.map((module) => ({ module: module.module, chargedMinor: Number(module.chargedMinor) })),
  };
}

export function listTeamMembers(
  db: Database.Database,
  viewer: TeamViewer,
  filters: { now?: Date; search?: string; attentionOnly?: boolean } = {},
): { items: TeamMemberSummary[] } {
  if (viewer.role !== 'admin') throw new TeamUsageError(403, 'members_forbidden', '只有管理员可以查看成员汇总。');
  const now = filters.now ?? new Date();
  const search = filters.search?.trim();
  const run = db.transaction(() => {
    const rows = db.prepare(`
      SELECT id AS userId, employeeId, displayName, role, status AS accountStatus, mustChangePassword FROM team_users
      WHERE deletedAt IS NULL ${search ? 'AND (employeeId LIKE ? OR displayName LIKE ?)' : ''}
      ORDER BY employeeId
    `).all(...(search ? [`%${search}%`, `%${search}%`] : [])) as MemberRow[];
    const items = memberSummariesBatch(db, rows, now);
    return { items: filters.attentionOnly ? items.filter((item) => item.attention) : items };
  });
  return run();
}

export function readTeamMemberSummary(
  db: Database.Database,
  viewer: TeamViewer,
  targetUserId: string,
  now = new Date(),
): TeamMemberSummary {
  if (viewer.role !== 'admin' && viewer.userId !== targetUserId) {
    throw new TeamUsageError(403, 'member_forbidden', '只能查看本人的用量汇总。');
  }
  const row = db.prepare(`
    SELECT id AS userId, employeeId, displayName, role, status AS accountStatus, mustChangePassword FROM team_users WHERE id = ?
  `).get(targetUserId) as MemberRow | undefined;
  if (!row) throw new TeamUsageError(404, 'user_not_found', '成员不存在。');
  return memberSummary(db, row, now);
}

export function readTeamMemberPolicy(
  db: Database.Database,
  viewer: TeamViewer,
  targetUserId: string,
): ActorPolicy & { accountStatus: string; waitingReason: string | null } {
  if (viewer.role !== 'admin' && viewer.userId !== targetUserId) {
    throw new TeamUsageError(403, 'policy_forbidden', '只能查看本人的费用与并发策略。');
  }
  const user = db.prepare('SELECT status FROM team_users WHERE id = ?').pluck().get(targetUserId) as string | undefined;
  if (!user) throw new TeamUsageError(404, 'user_not_found', '成员不存在。');
  const waitingReason = db.prepare(`
    SELECT waitReason FROM execution_operations
    WHERE actorId = ? AND status IN ('pending', 'deferred') AND waitReason IS NOT NULL
    ORDER BY updatedAt DESC LIMIT 1
  `).pluck().get(targetUserId) as string | undefined;
  return { ...readActorPolicy(db, targetUserId), accountStatus: user, waitingReason: waitingReason ?? null };
}

export function updateTeamMemberPolicy(
  db: Database.Database,
  viewer: TeamViewer,
  input: {
    targetUserId: string;
    monthlyLimitMinor: number | null;
    personalConcurrency: number;
    concurrencyMode?: 'inherit' | 'fixed';
    paused: boolean;
    expectedVersion: number;
    allowedModels?: string[] | null;
  },
): ActorPolicy {
  if (viewer.role !== 'admin') {
    throw new TeamUsageError(403, 'policy_forbidden', '员工策略为只读，只有管理员可以修改。');
  }
  if (!db.prepare('SELECT 1 FROM team_users WHERE id = ?').get(input.targetUserId)) {
    throw new TeamUsageError(404, 'user_not_found', '成员不存在。');
  }
  return updateActorPolicy(db, {
    actorId: input.targetUserId,
    monthlyLimitMinor: input.monthlyLimitMinor,
    personalConcurrency: input.personalConcurrency,
    concurrencyMode: input.concurrencyMode,
    paused: input.paused,
    expectedVersion: input.expectedVersion,
    allowedModels: input.allowedModels,
  });
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** 通用 CSV 拼装：同一套公式注入转义 + UTF-8 BOM + CRLF + 结尾换行。 */
export function toCsv(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** 调用明细 CSV 的列顺序是对外契约（测试逐字节钉住），不要重排。 */
const TEAM_USAGE_CSV_COLUMNS = [
  'attemptId', 'operationId', 'taskId', 'actorUserId', 'employeeId', 'actorDisplayName',
  'module', 'step', 'model', 'businessAttemptNo', 'submitRound', 'transportSeq',
  'submissionState', 'outcome', 'remoteId', 'accountingPeriod', 'policyVersion',
  'configVersion', 'clientVersion', 'serverReleaseId', 'errorId', 'costStatus',
  'reservedMinor', 'actualMinor', 'usageMirrorStatus', 'createdAt',
  'unifiedModel', 'reportingModel',
] as const satisfies ReadonlyArray<keyof TeamUsageAttempt>;

export function teamUsageCsv(items: TeamUsageAttempt[]): string {
  // 逐格空值规则：预留/实际金额只在估算与已结算两种状态下有意义，其余留空。
  const rows = items.map((item) => TEAM_USAGE_CSV_COLUMNS.map((column) => {
    if ((column === 'reservedMinor' || column === 'actualMinor')
      && item.costStatus !== 'estimated' && item.costStatus !== 'settled') return '';
    return item[column];
  }));
  return toCsv(TEAM_USAGE_CSV_COLUMNS, rows);
}

export function exportTeamUsageCsv(db: Database.Database, viewer: TeamViewer, filters: TeamUsageFilters = {}): string {
  if (viewer.role !== 'admin') throw new TeamUsageError(403, 'usage_export_forbidden', '只有管理员可以导出团队 CSV。');
  return teamUsageCsv(queryTeamUsage(db, viewer, filters).items);
}

// ── 成片成本 CSV（04 号票）：项目维度 / 成员维度 ──────────────────────────────
// 列顺序与空值规则见工单 04 与调研笔记 §d.3。金额一律裸两位小数（列名已带「（元）」），
// 不复用界面的 `usageMoney()`（会带 `¥` 与千分位）。单条成本的空值判据、北京时间
// 时间戳与流程标签都走 `lib/team-film-cost.ts` 的单一实现。

export const PROJECT_COST_CSV_COLUMNS = [
  '项目日期', '项目名称', '流程', '生产类型', '片型分类', '店铺', '型号',
  '剪辑师', '负责人', '工号', '导出状态', '是否已删除',
  '导出成片条数', '项目总成本（元）', '单条成本（元）', '最近导出时间',
] as const;

/** 固定 8 列 + 四类片型 × 3 列；「常规 · 其他」只进合计，绝不变成动态列。 */
export const MEMBER_COST_CSV_COLUMNS = [
  '负责人', '工号', '已导出项目数', '导出成片条数', '交付总成本（元）', '单条平均成本（元）',
  '未导出项目数', '未导出在途成本（元）',
  '一键成片条数', '一键成片总成本（元）', '一键成片单条成本（元）',
  '常规 · AI种草条数', '常规 · AI种草总成本（元）', '常规 · AI种草单条成本（元）',
  '常规 · 新品种草条数', '常规 · 新品种草总成本（元）', '常规 · 新品种草单条成本（元）',
  '常规 · AI主图条数', '常规 · AI主图总成本（元）', '常规 · AI主图单条成本（元）',
] as const;

function csvAmount(minor: number | null | undefined): string {
  const value = Number(minor ?? 0);
  return (Number.isFinite(value) ? value / 100 : 0).toFixed(2);
}

/** 单条成本：成片 0 条时留空（规格 §2：不得显示为 0 元）。空值判据复用 `unitCostValue`。 */
function csvUnitCost(averageMinor: number | null | undefined, filmCount: number): string {
  const value = unitCostValue(averageMinor, filmCount);
  return value === null ? '' : csvAmount(value);
}

function projectCostCsvRow(project: TeamFilmCostProject): readonly unknown[] {
  return [
    project.projectDate,
    project.projectName,
    filmWorkflowLabel(project.workflowType),
    project.productionType,
    project.categoryLabel,
    project.storeCode,
    project.productCode,
    project.editorName,
    project.ownerDisplayName,
    project.ownerEmployeeId ?? '',
    hasExportedFilm(project.exportedFilmCount) ? '已导出' : '未导出',
    project.deleted ? '是' : '否',
    project.exportedFilmCount,
    csvAmount(project.chargedMinor),
    csvUnitCost(project.averageFilmCostMinor, project.exportedFilmCount),
    formatShanghaiTimestamp(project.lastExportedAt) ?? '',
  ];
}

function memberCostCsvRow(member: TeamFilmCostMemberSummary): readonly unknown[] {
  const row: unknown[] = [
    member.displayName,
    member.employeeId ?? '',
    member.exportedProjectCount,
    member.exportedFilmCount,
    csvAmount(member.chargedMinor),
    csvUnitCost(member.averageFilmCostMinor, member.exportedFilmCount),
    member.unexportedProjectCount,
    csvAmount(member.unexportedChargedMinor),
  ];
  for (const category of PRIMARY_FILM_CATEGORIES) {
    const bucket = member.byCategory[category];
    row.push(
      bucket.filmCount,
      csvAmount(bucket.chargedMinor),
      csvUnitCost(bucket.averageFilmCostMinor, bucket.filmCount),
    );
  }
  return row;
}

/**
 * 成片成本 CSV。权限在**服务层**强制（员工请求任意视角一律 403）：
 * 路由只负责解出视角与文件名，不重复判定角色。
 */
export function exportTeamCostCsv(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamUsageFilters & { from: string; to: string },
  view: TeamUsageCostExportView,
): string {
  if (viewer.role !== 'admin') throw new TeamUsageError(403, 'usage_export_forbidden', '只有管理员可以导出团队 CSV。');
  const cost = queryTeamFilmCost(db, viewer, {
    from: filters.from,
    to: filters.to,
    actorUserId: filters.actorUserId,
  });
  return view === 'project'
    ? toCsv(PROJECT_COST_CSV_COLUMNS, cost.projects.map(projectCostCsvRow))
    : toCsv(MEMBER_COST_CSV_COLUMNS, cost.members.map(memberCostCsvRow));
}
