import type Database from 'better-sqlite3';
import type { AuthPrincipal } from './auth/types.ts';
import { getDb } from '../db.ts';
import { waitForTeamReadTurn } from './read-turn.ts';
import { readPoolAdminState, type PoolAdminState } from './pools.ts';
import { readTeamChannelHealth } from './channel-health.ts';
import { listTeamModelOptions, type TeamModelOption } from './model-permissions.ts';
import { listTeamMembers, queryTeamUsageSummary, type TeamMemberSummary, type TeamUsageSummary } from './usage.ts';
import { readTeamConcurrencyPolicy } from '../media-core/execution/team-policy.ts';
import { listPublicResourceCandidates, type PublicResourceCandidate } from './resource-candidates.ts';
import { listTeamProductionUsageTasks } from './unified-usage.ts';
import type { TeamProductionTaskView } from './unified-usage.ts';
import type { TeamPagination } from './pagination.ts';
import { DEFAULT_TEAM_PAGE_SIZE } from './pagination.ts';
import { getShanghaiUsagePeriods } from '../usage-query.ts';
import type { TeamChannelHealthView } from './channel-health.ts';

/**
 * 绠＄悊鍛樹簲涓澘鍧楃殑鏈嶅姟绔灞忔暟鎹紙01 鍙风エ鐨勫叕鍏卞叆鍙ｏ紝02鈥?6 鍚勯〉澶嶇敤锛夈€? *
 * 姣忎釜璇诲彇鍣ㄩ兘鍦?`waitForTeamReadTurn()` 涔嬪唴鎵ц锛屽苟涓庨椤?椤圭洰绌洪棿涓€鑷寸殑闄嶇骇绛栫暐锛? * **浠讳綍鑱氬悎寮傚父閮戒笉鎶涚粰椤甸潰**锛岃繑鍥?`undefined`锛岀敱瀹㈡埛绔寜鍘熸湁鐨勬媺鍙栬矾寰勮ˉ鍙栥€? * 杩欐牱鏈嶅姟绔彁閫熸案杩滀笉浼氭垚涓鸿繘鍏ラ〉闈㈢殑闃诲鏉′欢銆? */
async function readAdminSeed<T>(read: (db: Database.Database) => T): Promise<T | undefined> {
  await waitForTeamReadTurn();
  try {
    return read(getDb());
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
  const candidates = await readAdminSeed((db) => listPublicResourceCandidates(db, principal));
  return { candidates };
}

export type UsageAdminSeed = {
  range: { from: string; to: string };
  summary?: TeamUsageSummary;
  tasks?: { items: TeamProductionTaskView[]; pagination: TeamPagination };
}

/**
 * 鍥㈤槦鐢ㄩ噺榛樿瑙嗚锛歚period=month`銆乣scope=self`銆乣section=summary` 涓?`section=tasks` 绗?1 椤碉紝
 * 娌跨敤鏃㈡湁榛樿椤靛ぇ灏忋€傚彧鍙栨湰浜烘憳瑕侊紙绠＄悊鍛樹篃鐪嬭嚜宸憋級锛屽垏銆屽叏鍥㈤槦銆嶆垨涓嬮捇鏃跺鎴风鎸夐渶瀹炴椂鎷夊彇銆? */
export async function readUsageAdminSeed(principal: AuthPrincipal, now = new Date()): Promise<UsageAdminSeed> {
  const viewer = { userId: principal.userId, role: principal.role };
  const range = getShanghaiUsagePeriods(now).month;
  const filters = { from: range.from, to: range.to, actorUserId: principal.userId };
  const [summary, tasks] = await Promise.all([
    readAdminSeed((db) => queryTeamUsageSummary(db, viewer, filters, now)),
    readAdminSeed((db) => listTeamProductionUsageTasks(db, viewer, filters, {
      page: 1, pageSize: DEFAULT_TEAM_PAGE_SIZE,
    })),
  ]);
  return { range, summary, tasks };
}


