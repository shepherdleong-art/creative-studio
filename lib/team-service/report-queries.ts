import type Database from 'better-sqlite3';
import type { TeamViewer } from './diagnostics.ts';
import type { TeamPageRequest } from './pagination.ts';
import type { TeamUsageScope } from './usage-request.ts';
import type { TeamUsageAttemptSection } from './usage-sections.ts';
import { readConsoleOverview, type ConsoleOverviewInput } from './console-overview.ts';
import { listTeamTasks, type TeamTaskListFilters } from './tasks.ts';
import { readTeamUsageSummaryResponse, readTeamUsageTasksResponse } from './usage-request.ts';
import { listTeamMembers, listTeamUsageAttempts, TeamUsageError } from './usage.ts';
import { listTeamModelOptions } from './model-permissions.ts';
import { readPoolAdminState } from './pools.ts';
import { listPublicResourceCandidates } from './resource-candidates.ts';

type Db = Database.Database;
type Page = { page: TeamPageRequest };
type UsagePage = Page & { scope: TeamUsageScope };

// 主线程与只读工作线程共用业务查询和权限判断。消息只允许这些具名操作。
const queries = {
  tasks: (db: Db, actor: TeamViewer, input: Page & { filters: TeamTaskListFilters }) =>
    listTeamTasks(db, actor, input.filters, input.page),
  overview: (db: Db, actor: TeamViewer, input: ConsoleOverviewInput) =>
    readConsoleOverview(db, actor, input),
  usageSummary: (db: Db, actor: TeamViewer, input: { scope: TeamUsageScope; now?: Date }) =>
    readTeamUsageSummaryResponse(db, actor, input.scope, input.now),
  usageTasks: (db: Db, actor: TeamViewer, input: UsagePage) =>
    readTeamUsageTasksResponse(db, actor, input.scope, input.page),
  usageAttempts: (db: Db, actor: TeamViewer, input: UsagePage & { section: TeamUsageAttemptSection }) =>
    listTeamUsageAttempts(db, actor, input.section, input.scope.filters, input.page),
  members: (db: Db, actor: TeamViewer, input: { search?: string; attentionOnly?: boolean }) =>
    listTeamMembers(db, actor, input),
  models: (db: Db) => listTeamModelOptions(db),
  pools: (db: Db, actor: TeamViewer) => readPoolAdminState(db, actor),
  resources: (db: Db, actor: TeamViewer) => listPublicResourceCandidates(db, actor),
};

export type ReportKind = keyof typeof queries;
export type ReportInput<K extends ReportKind> = Parameters<typeof queries[K]>[2];
export type ReportResult<K extends ReportKind> = Awaited<ReturnType<typeof queries[K]>>;

export function assertReportActor(db: Db, actor: TeamViewer) {
  if (!db.prepare(`SELECT 1 FROM team_users WHERE id = ? AND role = ?
    AND status = 'active' AND deletedAt IS NULL AND mustChangePassword = 0`).get(actor.userId, actor.role)) {
    throw new TeamUsageError(403, 'report_access_denied', '账号权限已变化，请重新登录。');
  }
}

export function executeReport<K extends ReportKind>(db: Db, actor: TeamViewer, kind: K, input: ReportInput<K>) {
  if (!Object.hasOwn(queries, kind)) throw new Error('未知报表');
  if (['overview', 'members', 'models', 'pools', 'resources'].includes(kind) && actor.role !== 'admin') {
    throw new TeamUsageError(403, 'admin_required', '需要管理员权限。');
  }
  const run = queries[kind] as (db: Db, actor: TeamViewer, input: ReportInput<K>) => ReturnType<typeof queries[K]>;
  return run(db, actor, input);
}
