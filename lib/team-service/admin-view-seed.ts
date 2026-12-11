import type Database from 'better-sqlite3';
import type { AuthPrincipal } from './auth/types.ts';
import { getDb } from '../db.ts';
import { waitForTeamReadTurn } from './read-turn.ts';
import { readPoolAdminState, type PoolAdminState } from './pools.ts';
import { readTeamChannelHealth } from './channel-health.ts';
import { listTeamModelOptions, type TeamModelOption } from './model-permissions.ts';
import { listTeamMembers, type TeamMemberSummary } from './usage.ts';
import { readTeamConcurrencyPolicy } from '../media-core/execution/team-policy.ts';
import { listPublicResourceCandidates, type PublicResourceCandidate } from './resource-candidates.ts';
import { readTeamUsageSummaryResponse, readTeamUsageTasksResponse } from './usage-request.ts';
import { DEFAULT_TEAM_PAGE_SIZE } from './pagination.ts';
import { getShanghaiUsagePeriods } from '../usage-query.ts';
import type { TeamChannelHealthView } from './channel-health.ts';

/** 管理页首屏读数使用统一读轮次。读取失败时由客户端重试。 */
async function readAdminSeed<T>(read: (db: Database.Database) => T | Promise<T>): Promise<T | undefined> {
  await waitForTeamReadTurn({ category: 'admin', priority: 'heavy' });
  try {
    return await read(getDb());
  } catch {
    return undefined;
  }
}

export type PoolsAdminSeed = {
  pools?: PoolAdminState;
  channelHealth?: { items: TeamChannelHealthView[]; failureThreshold: number };
}

export async function readPoolsAdminSeed(principal: AuthPrincipal): Promise<PoolsAdminSeed> {
  const viewer = { userId: principal.userId, role: principal.role };
  const [pools, channelHealth] = await Promise.all([
    readAdminSeed((db) => readPoolAdminState(db, viewer)),
    readAdminSeed((db) => readTeamChannelHealth(db, viewer)),
  ]);
  return { pools, channelHealth };
}

export type MembersAdminSeed = {
  members?: { items: TeamMemberSummary[] };
  modelOptions?: TeamModelOption[];
  concurrencyPolicy?: ReturnType<typeof readTeamConcurrencyPolicy>;
}

export async function readMembersAdminSeed(principal: AuthPrincipal): Promise<MembersAdminSeed> {
  const viewer = { userId: principal.userId, role: principal.role };
  const [members, modelOptions, concurrencyPolicy] = await Promise.all([
    readAdminSeed((db) => listTeamMembers(db, viewer)),
    readAdminSeed((db) => listTeamModelOptions(db)),
    readAdminSeed((db) => readTeamConcurrencyPolicy(db)),
  ]);
  return { members, modelOptions, concurrencyPolicy };
}

export type ResourcesAdminSeed = {
  candidates?: PublicResourceCandidate[];
}

export async function readResourcesAdminSeed(principal: AuthPrincipal): Promise<ResourcesAdminSeed> {
  const candidates = await readAdminSeed(async (db) => listPublicResourceCandidates(db, principal));
  return { candidates };
}

export type UsageAdminSeed = {
  range: { from: string; to: string };
  summary?: ReturnType<typeof readTeamUsageSummaryResponse>;
  tasks?: ReturnType<typeof readTeamUsageTasksResponse>;
}

/** 首屏展示当前成员的本月用量和第一页制作任务。 */
export async function readUsageAdminSeed(principal: AuthPrincipal, now = new Date()): Promise<UsageAdminSeed> {
  const viewer = { userId: principal.userId, role: principal.role };
  const range = getShanghaiUsagePeriods(now).month;
  const filters = { from: range.from, to: range.to, actorUserId: principal.userId };
  const scope = { filters, teamScope: false, memberId: principal.userId };
  const [summary, tasks] = await Promise.all([
    readAdminSeed((db) => readTeamUsageSummaryResponse(db, viewer, scope, now)),
    readAdminSeed((db) => readTeamUsageTasksResponse(db, viewer, scope, {
      page: 1, pageSize: DEFAULT_TEAM_PAGE_SIZE,
    })),
  ]);
  return { range, summary, tasks };
}
