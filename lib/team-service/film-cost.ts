/**
 * 团队成本看板「成片产出与单条成本」的读侧聚合（02 号票）。
 *
 * 口径（与规格 §2 一一对应，改这里之前先读工单）：
 * - **归属日** = 项目冻结的北京时间日期 `projects.namingDate`（8 位 `YYYYMMDD`），
 *   缺失时回退 `strftime('%Y%m%d', projects.createdAt, '+8 hours')`。项目整体落到创建月，
 *   跨月追加的返工消耗仍归创建月。
 * - **项目成本** = 该项目与所属分镜组下**全部**尝试的
 *   `chargedMinor`，**不按尝试时间/模块/模型/结果截断**。金额分类口径复用
 *   `attemptCostExpressions()`（`lib/team-service/usage-sql.ts`）——全仓唯一实现，不要在这里另写一套。
 * - **成片条数** = 一键成片按 `one_click_film_exports.entryId` 去重
 *   ＋ 常规项目按渲染任务或导入绑定的变体去重，无变体时按产物 id 去重。
 * - **创作画布**没有 projectId，仅归集项目和有明确项目归属的分镜组，排除画布。
 * - **软删除**（`team_resource_scopes.deletedAt`）不参与 WHERE：留账并标记。
 *
 * 零数据库迁移：全部是只读聚合。可选模块表缺失时降级为零值，**绝不抛错**。
 */
import type Database from 'better-sqlite3';
import { usageDateLabel } from '../usage-date-range.ts';
import {
  FILM_CATEGORIES,
  FILM_CATEGORY_LABELS,
  PRIMARY_FILM_CATEGORIES,
  TEAM_FILM_COST_NOTICE,
  averageFilmCostMinor,
  filmCategoryOf,
  hasExportedFilm,
  type FilmCategory,
  type FilmCostProjectLike,
} from '../team-film-cost.ts';
import type { TeamViewer } from './diagnostics.ts';
import type { TeamUsageQueryFilters } from './usage-request.ts';
import { TeamUsageError } from './usage-error.ts';
import { attemptCostExpressions, tableExists, tableHasColumn } from './usage-sql.ts';

/**
 * 一个项目在筛选账期内的成片产出与全生命周期成本。
 *
 * 结构 = 客户端契约 `FilmCostProjectLike`（`lib/team-film-cost.ts`）+ 服务端才有的金额分项。
 * 客户端筛选/排序只依赖前者，所以两边不可能再各写一份行形状。
 */
export interface TeamFilmCostProject extends FilmCostProjectLike {
  /** `complex_product` | `one_click_film`（缺列时按 `complex_product`）。 */
  workflowType: 'complex_product' | 'one_click_film';
  category: FilmCategory;
  /** `team_resource_scopes.ownerUserId`；无登记时为 null。 */
  ownerUserId: string | null;
  ownerEmployeeId: string | null;
  /** `team_users.displayName` → 回退 `projects.editorName` → `'未分配'`。 */
  ownerDisplayName: string;
  /** 软删除（已进回收站）项目仍保留在统计中并标记。 */
  deleted: boolean;
  /** 去重后的成片条数（一键成片按 entryId、常规按 variantId/产物 id）。 */
  exportedFilmCount: number;
  /** 项目全生命周期已计模型成本（人民币分）。 */
  chargedMinor: number;
  settledMinor: number;
  estimatedMinor: number;
  uncertainCount: number;
  unpricedCount: number;
  /** 最近一次成功导出/发布时间戳；未导出为 null。 */
  lastExportedAt: string | null;
}

/** 一个片型分类的汇总（看板顶部并排卡片）。 */
export interface TeamFilmCostCategorySummary {
  category: FilmCategory;
  label: string;
  exportedProjectCount: number;
  /** 该分类下已导出项目的去重成片条数（单条均价分母）。 */
  exportedFilmCount: number;
  /** 该分类下已导出项目的全周期成本（单条均价分子）。 */
  chargedMinor: number;
  /** `chargedMinor / exportedFilmCount` 四舍五入；0 条 → null。 */
  averageFilmCostMinor: number | null;
  unexportedProjectCount: number;
  /** 该分类下未导出项目的在途成本（不参与单条均价）。 */
  unexportedChargedMinor: number;
}

export interface TeamFilmCostMemberCategory {
  filmCount: number;
  chargedMinor: number;
  averageFilmCostMinor: number | null;
}

/** 一位负责人名下的成片产出汇总（成员用量表新列与成员 CSV 复用）。 */
export interface TeamFilmCostMemberSummary {
  userId: string | null;
  employeeId: string | null;
  displayName: string;
  exportedProjectCount: number;
  exportedFilmCount: number;
  chargedMinor: number;
  averageFilmCostMinor: number | null;
  unexportedProjectCount: number;
  unexportedChargedMinor: number;
  /** 四类片型分项。 */
  byCategory: Record<FilmCategory, TeamFilmCostMemberCategory>;
}

/** 汇总总计（看板顶部总览卡）。 */
export interface TeamFilmCostTotals {
  projectCount: number;
  exportedProjectCount: number;
  unexportedProjectCount: number;
  /** 去重成片总条数（单条均价分母）。 */
  exportedFilmCount: number;
  /** 已导出项目的全周期成本合计（单条均价分子）。 */
  chargedMinor: number;
  /** 0 条 → null。 */
  averageFilmCostMinor: number | null;
  /** 未导出项目的在途成本（不进单条均价）。 */
  unexportedChargedMinor: number;
  deletedProjectCount: number;
  uncertainCount: number;
  unpricedCount: number;
}

/** `TeamUsageSummary.filmCost`：挂在现有摘要响应上的完整聚合。 */
export interface TeamFilmCostSummary {
  /** 回显实际账期（UTC 半开区间 + 换算后的北京时间自然日闭区间）。 */
  range: { from: string; to: string; fromDay: string; toDay: string };
  totals: TeamFilmCostTotals;
  /** 固定 4 类；范围内存在历史缺省类型项目时追加「常规 · 其他」。 */
  categories: TeamFilmCostCategorySummary[];
  /** 管理员全团队/下钻范围；员工只有自己一条。 */
  members: TeamFilmCostMemberSummary[];
  /** 完整项目成本表（客户端筛选/排序，服务端不分页）。 */
  projects: TeamFilmCostProject[];
  /** 口径提示（双口径并存，必须随响应返回）。 */
  costNotice: string;
}

/** 权限与账期之外的一切筛选都不参与本聚合（规格 §2）。 */
export type TeamFilmCostFilters = Pick<TeamUsageQueryFilters, 'from' | 'to' | 'actorUserId'>;

/** 空集合 CTE：可选表缺失时用它替换整段查询，保持 SQL 形状不变。 */
const EMPTY_PROJECT_COST_CTE = `project_cost AS (
  SELECT NULL AS projectId, 0 AS chargedMinor, 0 AS settledMinor, 0 AS estimatedMinor,
    0 AS uncertainCount, 0 AS unpricedCount
  WHERE 0
)`;

const EMPTY_ONE_CLICK_FILM_CTE = `one_click_film AS (
  SELECT NULL AS projectId, 0 AS filmCount, NULL AS lastExportedAt
  WHERE 0
)`;

const EMPTY_REGULAR_FILM_CTE = `regular_film AS (
  SELECT NULL AS projectId, 0 AS filmCount, NULL AS lastExportedAt
  WHERE 0
)`;

interface FilmCostScope {
  sql: string;
  values: string[];
  /** 可选表 `team_resource_scopes` 是否可用（决定 owner 列与降级行为）。 */
  scopesAvailable: boolean;
  usersAvailable: boolean;
}

/**
 * 权限子句：本模块**唯一**的权限来源，在任何聚合之前生效。
 *
 * 员工固定本人（`s.ownerUserId = ?`，INNER 语义：没有登记的项目对员工不可见，fail closed）；
 * 显式请求他人 403。管理员不传 `actorUserId` 即全团队，传了就是成员下钻。
 */
function filmCostScope(db: Database.Database, viewer: TeamViewer, filters: TeamFilmCostFilters): FilmCostScope {
  const scopesAvailable = tableExists(db, 'team_resource_scopes');
  const usersAvailable = scopesAvailable && tableExists(db, 'team_users');
  if (viewer.role !== 'admin') {
    if (filters.actorUserId && filters.actorUserId !== viewer.userId) {
      throw new TeamUsageError(403, 'usage_query_forbidden', '只能查询本人的用量。');
    }
    return {
      sql: scopesAvailable ? 'AND s.ownerUserId = ?' : 'AND 0',
      values: scopesAvailable ? [viewer.userId] : [],
      scopesAvailable,
      usersAvailable,
    };
  }
  if (filters.actorUserId) {
    return {
      sql: scopesAvailable ? 'AND s.ownerUserId = ?' : 'AND 0',
      values: scopesAvailable ? [filters.actorUserId] : [],
      scopesAvailable,
      usersAvailable,
    };
  }
  return { sql: '', values: [], scopesAvailable, usersAvailable };
}

/** `namingDate`（8 位）优先，缺省回退 `createdAt` 的北京时间自然日。两者都归一为 `YYYYMMDD`。 */
function projectDateExpression(hasNamingDate: boolean): string {
  const derived = `COALESCE(strftime('%Y%m%d', p.createdAt, '+8 hours'), '')`;
  return hasNamingDate
    ? `(CASE WHEN p.namingDate GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' THEN p.namingDate
        ELSE ${derived} END)`
    : derived;
}

/** 项目全生命周期已计成本的 CTE。刻意不按尝试时间截断。 */
function projectCostCte(db: Database.Database): string {
  if (!tableExists(db, 'execution_attempts') || !tableExists(db, 'execution_operations')) {
    return EMPTY_PROJECT_COST_CTE;
  }
  const sources = attemptCostExpressions();
  const hasShotSets = tableHasColumn(db, 'shot_sets', 'projectId');
  const projectId = hasShotSets ? 'COALESCE(ss.projectId, o.scopeId)' : 'o.scopeId';
  const shotSetMatch = hasShotSets
    ? `OR (o.scopeType = 'shot_set' AND EXISTS (
      SELECT 1 FROM shot_sets ssx WHERE ssx.id = o.scopeId AND ssx.projectId = tp.projectId
    ))`
    : '';
  // 03 号票：先由 `target_projects` 圈定当前账期 + 权限内的项目，再只用
  // `idx_execution_operations_scope` 定向聚合这些项目（及其下属分镜组）的操作成本，
  // 不再对 `execution_operations` 做全表扫描。软删除项目仍留账（`target_projects` 不过滤已删）。
  return `project_cost AS (
  SELECT ${projectId} AS projectId,
    COALESCE(SUM(${sources.chargedMinor}), 0) AS chargedMinor,
    COALESCE(SUM(${sources.settledMinor}), 0) AS settledMinor,
    COALESCE(SUM(${sources.estimatedMinor}), 0) AS estimatedMinor,
    COALESCE(SUM(${sources.uncertainCount}), 0) AS uncertainCount,
    COALESCE(SUM(${sources.unpricedCount}), 0) AS unpricedCount
  FROM target_projects tp
  JOIN execution_operations o ON (
    (o.scopeType = 'project' AND o.scopeId = tp.projectId)
    ${shotSetMatch}
  )
  JOIN execution_attempts a ON a.operationId = o.id
  ${hasShotSets ? "LEFT JOIN shot_sets ss ON o.scopeType = 'shot_set' AND ss.id = o.scopeId" : ''}
  GROUP BY ${projectId}
)`;
}

function oneClickFilmCte(db: Database.Database): string {
  if (!tableExists(db, 'one_click_film_exports')) return EMPTY_ONE_CLICK_FILM_CTE;
  // 去重键必须是 entryId：改包装/重渲会换 requestKey 生成新行，但同一条成片只算 1 条。
  // 最近发布时间直接取导出行的 `createdAt`：内容相同的重发会复用同一行（`exports.ts` 先查
  // requestKey 再插入），内容变化会追加新行且自带新的 `createdAt`，所以 MAX 就是最近一次发布。
  // 03 号票：只统计当前账期目标项目集合（`target_projects`）。
  return `one_click_film AS (
  SELECT e.projectId AS projectId,
    COUNT(DISTINCT e.entryId) AS filmCount,
    MAX(e.createdAt) AS lastExportedAt
  FROM one_click_film_exports e
  JOIN target_projects tp ON tp.projectId = e.projectId
  GROUP BY e.projectId
)`;
}

function regularFilmCte(db: Database.Database): string {
  if (!tableExists(db, 'project_artifacts')) return EMPTY_REGULAR_FILM_CTE;
  const hasJobs = tableHasColumn(db, 'final_edit_jobs', 'variantId');
  const hasBindings = tableHasColumn(db, 'final_edit_film_bindings', 'variantId');
  const keys = [...(hasJobs ? ['j.variantId'] : []), ...(hasBindings ? ['b.variantId'] : []), 'pa.id'];
  const filmId = keys.length > 1 ? `COALESCE(${keys.join(', ')})` : 'pa.id';
  // 03 号票：只统计当前账期目标项目集合的去重成片条数。
  return `regular_film AS (
  SELECT pa.projectId AS projectId,
    COUNT(DISTINCT ${filmId}) AS filmCount,
    MAX(${hasJobs ? 'MAX(COALESCE(j.finishedAt, pa.createdAt), pa.createdAt)' : 'pa.createdAt'}) AS lastExportedAt
  FROM project_artifacts pa
  JOIN target_projects tp ON tp.projectId = pa.projectId
  ${hasJobs ? 'LEFT JOIN final_edit_jobs j ON j.id = pa.sourceJobId' : ''}
  ${hasBindings ? `LEFT JOIN final_edit_film_bindings b ON pa.sourceJobId LIKE 'import:%'
    AND b.id = substr(pa.sourceJobId, 8) AND b.projectId = pa.projectId` : ''}
  WHERE pa.kind IN ('final_video', 'packaged_video')
    ${hasJobs ? "AND (j.id IS NULL OR j.status = 'succeeded')" : ''}
  GROUP BY pa.projectId
)`;
}

interface ProjectRow {
  projectId: string;
  projectName: string;
  workflowType: string | null;
  productionType: string | null;
  projectDateKey: string;
  storeCode: string | null;
  productCode: string | null;
  productSubmodel: string | null;
  editorName: string | null;
  ownerUserId: string | null;
  ownerEmployeeId: string | null;
  ownerDisplayName: string | null;
  deletedAt: string | null;
  chargedMinor: number;
  settledMinor: number;
  estimatedMinor: number;
  uncertainCount: number;
  unpricedCount: number;
  exportedFilmCount: number;
  lastExportedAt: string | null;
}

function emptySummary(from: string, to: string): TeamFilmCostSummary {
  return {
    range: { from, to, fromDay: usageDateLabel(new Date(from)), toDay: usageDateLabel(new Date(Date.parse(to) - 1)) },
    totals: {
      projectCount: 0,
      exportedProjectCount: 0,
      unexportedProjectCount: 0,
      exportedFilmCount: 0,
      chargedMinor: 0,
      averageFilmCostMinor: null,
      unexportedChargedMinor: 0,
      deletedProjectCount: 0,
      uncertainCount: 0,
      unpricedCount: 0,
    },
    categories: PRIMARY_FILM_CATEGORIES.map((category) => emptyCategory(category)),
    members: [],
    projects: [],
    costNotice: TEAM_FILM_COST_NOTICE,
  };
}

function emptyCategory(category: FilmCategory): TeamFilmCostCategorySummary {
  return {
    category,
    label: FILM_CATEGORY_LABELS[category],
    exportedProjectCount: 0,
    exportedFilmCount: 0,
    chargedMinor: 0,
    averageFilmCostMinor: null,
    unexportedProjectCount: 0,
    unexportedChargedMinor: 0,
  };
}

function emptyMemberCategory(): TeamFilmCostMemberCategory {
  return { filmCount: 0, chargedMinor: 0, averageFilmCostMinor: null };
}

function mapProjectRow(row: ProjectRow): TeamFilmCostProject {
  const filmCount = Number(row.exportedFilmCount ?? 0);
  const chargedMinor = Number(row.chargedMinor ?? 0);
  const category = filmCategoryOf({
    workflowType: row.workflowType ?? 'complex_product',
    productionType: row.productionType ?? '',
  });
  const projectDateKey = String(row.projectDateKey ?? '');
  const displayName = (row.ownerDisplayName ?? '').trim() || (row.editorName ?? '').trim() || '未分配';
  return {
    projectId: row.projectId,
    projectName: row.projectName,
    workflowType: row.workflowType === 'one_click_film' ? 'one_click_film' : 'complex_product',
    productionType: row.productionType ?? '',
    category,
    categoryLabel: FILM_CATEGORY_LABELS[category],
    projectDate: projectDateKey.length === 8
      ? `${projectDateKey.slice(0, 4)}-${projectDateKey.slice(4, 6)}-${projectDateKey.slice(6, 8)}`
      : projectDateKey,
    storeCode: row.storeCode ?? '',
    productCode: row.productCode ?? '',
    productSubmodel: row.productSubmodel ?? '',
    editorName: row.editorName ?? '',
    ownerUserId: row.ownerUserId ?? null,
    ownerEmployeeId: row.ownerEmployeeId ?? null,
    ownerDisplayName: displayName,
    deleted: Boolean(row.deletedAt),
    exportedFilmCount: filmCount,
    chargedMinor,
    settledMinor: Number(row.settledMinor ?? 0),
    estimatedMinor: Number(row.estimatedMinor ?? 0),
    uncertainCount: Number(row.uncertainCount ?? 0),
    unpricedCount: Number(row.unpricedCount ?? 0),
    averageFilmCostMinor: averageFilmCostMinor(chargedMinor, filmCount),
    lastExportedAt: row.lastExportedAt || null,
  };
}

function summarizeCategory(
  category: FilmCategory,
  projects: readonly TeamFilmCostProject[],
): TeamFilmCostCategorySummary {
  const summary = emptyCategory(category);
  for (const project of projects) {
    if (project.category !== category) continue;
    if (hasExportedFilm(project.exportedFilmCount)) {
      summary.exportedProjectCount += 1;
      summary.exportedFilmCount += project.exportedFilmCount;
      summary.chargedMinor += project.chargedMinor;
    } else {
      summary.unexportedProjectCount += 1;
      summary.unexportedChargedMinor += project.chargedMinor;
    }
  }
  summary.averageFilmCostMinor = averageFilmCostMinor(summary.chargedMinor, summary.exportedFilmCount);
  return summary;
}

/** 成员桶：负责人身份来自 `team_users` 或项目剪辑师，**不取**桶内第一个项目的名字。 */
interface MemberBucket {
  userId: string | null;
  employeeId: string | null;
  displayName: string;
  projects: TeamFilmCostProject[];
}

/**
 * 把项目归到成员桶。键必须能区分「不同剪辑师的无归属项目」：
 * 有归属用户时按 userId，无归属时按 `editorName`，两者都没有才落「未分配」
 * （规格 §2 归属回退链：归属用户显示名 → 项目剪辑师字段 → 未分配）。
 */
function memberBucketKey(project: TeamFilmCostProject): string {
  if (project.ownerUserId) return `user:${project.ownerUserId}`;
  if (project.editorName) return `editor:${project.editorName}`;
  return 'unassigned';
}

function bucketFromProject(project: TeamFilmCostProject): MemberBucket {
  return {
    userId: project.ownerUserId,
    employeeId: project.ownerEmployeeId,
    // 无归属桶借用的是**该桶**的剪辑师，而不是桶内第一个项目的显示名。
    displayName: project.ownerUserId ? project.ownerDisplayName : (project.editorName || '未分配'),
    projects: [],
  };
}

interface MemberSeedRow {
  userId: string;
  employeeId: string;
  displayName: string;
}

/**
 * 范围内**应当出现**的成员：`team_users` 中未软删除的账号，与 `listTeamMembers` 同口径。
 * 管理员看全团队（传了 `actorUserId` 就只看该成员），员工固定本人。
 * 本账期没有项目的成员也要产出一行零值，否则成员表与成员成本 CSV 会少人。
 */
function memberSeedRows(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamFilmCostFilters,
): MemberSeedRow[] {
  if (!tableExists(db, 'team_users')) return [];
  const clauses = ['deletedAt IS NULL'];
  const values: string[] = [];
  const onlyUserId = viewer.role === 'admin' ? filters.actorUserId : viewer.userId;
  if (onlyUserId) {
    clauses.push('id = ?');
    values.push(onlyUserId);
  }
  try {
    return db.prepare(`SELECT id AS userId, employeeId, displayName FROM team_users
      WHERE ${clauses.join(' AND ')} ORDER BY employeeId`).all(...values) as MemberSeedRow[];
  } catch {
    return [];
  }
}

function summarizeMember(bucket: MemberBucket): TeamFilmCostMemberSummary {
  const byCategory = Object.fromEntries(
    FILM_CATEGORIES.map((category) => [category, emptyMemberCategory()]),
  ) as Record<FilmCategory, TeamFilmCostMemberCategory>;
  const summary: TeamFilmCostMemberSummary = {
    userId: bucket.userId,
    employeeId: bucket.employeeId,
    displayName: bucket.displayName,
    exportedProjectCount: 0,
    exportedFilmCount: 0,
    chargedMinor: 0,
    averageFilmCostMinor: null,
    unexportedProjectCount: 0,
    unexportedChargedMinor: 0,
    byCategory,
  };
  for (const project of bucket.projects) {
    if (hasExportedFilm(project.exportedFilmCount)) {
      summary.exportedProjectCount += 1;
      summary.exportedFilmCount += project.exportedFilmCount;
      summary.chargedMinor += project.chargedMinor;
      const bucket = byCategory[project.category];
      bucket.filmCount += project.exportedFilmCount;
      bucket.chargedMinor += project.chargedMinor;
    } else {
      summary.unexportedProjectCount += 1;
      summary.unexportedChargedMinor += project.chargedMinor;
    }
  }
  summary.averageFilmCostMinor = averageFilmCostMinor(summary.chargedMinor, summary.exportedFilmCount);
  for (const category of FILM_CATEGORIES) {
    const bucket = byCategory[category];
    bucket.averageFilmCostMinor = averageFilmCostMinor(bucket.chargedMinor, bucket.filmCount);
  }
  return summary;
}

/**
 * 读侧聚合入口。权限、账期归属与去重口径全部在这里实现；
 * 调用方（`queryTeamUsageSummary`）负责放进同一个延迟只读事务。
 */
export function queryTeamFilmCost(
  db: Database.Database,
  viewer: TeamViewer,
  filters: TeamFilmCostFilters,
): TeamFilmCostSummary {
  const fromDay = usageDateLabel(new Date(filters.from));
  const toDay = usageDateLabel(new Date(Date.parse(filters.to) - 1));
  // 老库/最小测试库：没有 projects 表时直接返回零值形状，绝不抛错。
  if (!tableExists(db, 'projects')) return emptySummary(filters.from, filters.to);

  const scope = filmCostScope(db, viewer, filters);
  const scopeJoin = scope.scopesAvailable
    ? "LEFT JOIN team_resource_scopes s ON s.resourceType = 'project' AND s.resourceId = p.id"
    : '';
  const usersJoin = scope.usersAvailable ? 'LEFT JOIN team_users u ON u.id = s.ownerUserId' : '';

  const has = (column: string) => tableHasColumn(db, 'projects', column);
  const workflowTypeExpr = has('workflowType') ? "p.workflowType" : "'complex_product'";
  const textExpr = (column: string) => (has(column) ? `p.${column}` : "''");
  const dateExpr = projectDateExpression(has('namingDate'));

  // 口径与性能取舍（有意为之，改之前先确认还成立）：
  // 1. `target_projects` 先按北京时间归属日（冻结命名日优先，回退创建日）与成员权限圈定
  //    当前账期的目标项目集合；下游 `project_cost` / `one_click_film` / `regular_film`
  //    一律只针对这个集合聚合，走 v14 的 `(scopeType, scopeId)` 索引，
  //    不再对 `execution_operations` 做全表扫描（03 号票）。软删除项目不参与过滤，留账并标记。
  // 2. `projects` 数组**有意整表下发**（服务端不分页）：项目成本区块的导出状态/片型/
  //    关键词筛选与四字段排序都在客户端完成，避免第三次请求与服务端排序口径分裂。
  // 3. 成片条数与最近发布时间分别来自两张可选表，缺表时用空 CTE 降级，绝不抛错。
  const targetProjectsCte = `
    target_projects AS (
      SELECT p.id AS projectId
      FROM projects p
      ${scopeJoin}
      WHERE ${dateExpr} >= ? AND ${dateExpr} <= ?
        ${scope.sql}
    )`;
  const rows = db.prepare(`
    WITH ${targetProjectsCte},
    ${projectCostCte(db)},
    ${oneClickFilmCte(db)},
    ${regularFilmCte(db)}
    SELECT p.id AS projectId,
      p.name AS projectName,
      ${workflowTypeExpr} AS workflowType,
      ${textExpr('productionType')} AS productionType,
      ${dateExpr} AS projectDateKey,
      ${textExpr('storeCode')} AS storeCode,
      ${textExpr('productCode')} AS productCode,
      ${textExpr('productSubmodel')} AS productSubmodel,
      ${textExpr('editorName')} AS editorName,
      ${scope.scopesAvailable ? 's.ownerUserId' : 'NULL'} AS ownerUserId,
      ${scope.usersAvailable ? 'u.employeeId' : 'NULL'} AS ownerEmployeeId,
      ${scope.usersAvailable ? 'u.displayName' : 'NULL'} AS ownerDisplayName,
      ${scope.scopesAvailable ? 's.deletedAt' : 'NULL'} AS deletedAt,
      COALESCE(pc.chargedMinor, 0) AS chargedMinor,
      COALESCE(pc.settledMinor, 0) AS settledMinor,
      COALESCE(pc.estimatedMinor, 0) AS estimatedMinor,
      COALESCE(pc.uncertainCount, 0) AS uncertainCount,
      COALESCE(pc.unpricedCount, 0) AS unpricedCount,
      CASE WHEN ${workflowTypeExpr} = 'one_click_film'
        THEN COALESCE(oc.filmCount, 0) ELSE COALESCE(rg.filmCount, 0) END AS exportedFilmCount,
      CASE WHEN ${workflowTypeExpr} = 'one_click_film'
        THEN oc.lastExportedAt ELSE rg.lastExportedAt END AS lastExportedAt
    FROM target_projects tp
    JOIN projects p ON p.id = tp.projectId
    ${scopeJoin}
    ${usersJoin}
    LEFT JOIN project_cost pc ON pc.projectId = p.id
    LEFT JOIN one_click_film oc ON oc.projectId = p.id
    LEFT JOIN regular_film rg ON rg.projectId = p.id
    ORDER BY projectDateKey DESC, chargedMinor DESC, projectId ASC
  `).all(
    ...[fromDay.replaceAll('-', ''), toDay.replaceAll('-', ''), ...scope.values],
  ) as ProjectRow[];

  const projects = rows.map(mapProjectRow);
  const hasOther = projects.some((project) => project.category === 'regular_other');
  const categoryList: FilmCategory[] = hasOther
    ? [...PRIMARY_FILM_CATEGORIES, 'regular_other']
    : [...PRIMARY_FILM_CATEGORIES];
  const categories = categoryList.map((category) => summarizeCategory(category, projects));

  // 先播种范围内每一位成员（零值），再把项目聚合并进来；
  // 没有 `team_users` 行可播种时才退化为「按项目聚合」。
  const seeded = new Map<string, MemberBucket>();
  for (const row of memberSeedRows(db, viewer, filters)) {
    seeded.set(`user:${row.userId}`, {
      userId: row.userId,
      employeeId: row.employeeId,
      displayName: row.displayName,
      projects: [],
    });
  }
  const byMember = new Map<string, MemberBucket>(seeded);
  for (const project of projects) {
    const key = memberBucketKey(project);
    const bucket = byMember.get(key) ?? bucketFromProject(project);
    bucket.projects.push(project);
    byMember.set(key, bucket);
  }
  const summaries = [...byMember.entries()].map(([key, bucket]) => ({
    seededMember: seeded.has(key),
    summary: summarizeMember(bucket),
  }));
  const byCost = (left: { summary: TeamFilmCostMemberSummary }, right: { summary: TeamFilmCostMemberSummary }) =>
    right.summary.chargedMinor - left.summary.chargedMinor
    || right.summary.exportedFilmCount - left.summary.exportedFilmCount;
  // 团队成员行在前（按成本、条数、工号），无归属/剪辑师桶始终排在最后。
  const members = [
    ...summaries.filter((entry) => entry.seededMember)
      .sort((left, right) => byCost(left, right)
        || (left.summary.employeeId ?? '').localeCompare(right.summary.employeeId ?? '')),
    ...summaries.filter((entry) => !entry.seededMember)
      .sort((left, right) => byCost(left, right)
        || left.summary.displayName.localeCompare(right.summary.displayName)),
  ].map((entry) => entry.summary);

  const exported = projects.filter((project) => hasExportedFilm(project.exportedFilmCount));
  const unexported = projects.filter((project) => !hasExportedFilm(project.exportedFilmCount));
  const exportedFilmCount = exported.reduce((sum, project) => sum + project.exportedFilmCount, 0);
  const chargedMinor = exported.reduce((sum, project) => sum + project.chargedMinor, 0);
  return {
    range: { from: filters.from, to: filters.to, fromDay, toDay },
    totals: {
      projectCount: projects.length,
      exportedProjectCount: exported.length,
      unexportedProjectCount: unexported.length,
      exportedFilmCount,
      chargedMinor,
      averageFilmCostMinor: averageFilmCostMinor(chargedMinor, exportedFilmCount),
      unexportedChargedMinor: unexported.reduce((sum, project) => sum + project.chargedMinor, 0),
      deletedProjectCount: projects.filter((project) => project.deleted).length,
      uncertainCount: projects.reduce((sum, project) => sum + project.uncertainCount, 0),
      unpricedCount: projects.reduce((sum, project) => sum + project.unpricedCount, 0),
    },
    categories,
    members,
    projects,
    costNotice: TEAM_FILM_COST_NOTICE,
  };
}
