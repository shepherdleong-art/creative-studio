import type Database from 'better-sqlite3';
import type { ResourceAccessContext } from './media-core/access-context';
import { toStorageImageUrl } from './storage-url';
import { getUsageSchemaReadiness } from './usage-schema';
import { reconcileUsageLedger } from './usage-ledger';
import { sumUsageCostByProject } from './usage-query';

export interface ProjectListItem {
  id: string;
  name: string;
  workflowType?: string;
  createdAt: string;
  lastOpenedAt?: string | null;
  model: string;
  status: string;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  totalUsageCostMicros: number;
  thumbnailImageUrl?: string;
}

export type ProjectsListViewer = Pick<ResourceAccessContext, 'kind' | 'actor'>;

export function readProjectsList(db: Database.Database, access: ProjectsListViewer): ProjectListItem[] {
  // 项目总成本以 usage ledger 为准（覆盖图片/视频/脚本/TTS 的核心模型用量）；
  // ledger 不可用或项目无 ledger 记录时回退旧的 jobs.estimatedCost 图片成本，
  // 消耗统计故障不得拖垮项目列表。
  let usageCostByProject: Map<string, number> | null = null;
  try {
    if (getUsageSchemaReadiness(db).available
        && (access.kind === 'team' || reconcileUsageLedger(db).reason !== 'schema_unavailable')) {
      usageCostByProject = sumUsageCostByProject(db);
    }
  } catch {
    usageCostByProject = null;
  }
  const visibility = access.kind === 'local'
    ? { sql: '', params: [] }
    : {
        sql: `WHERE EXISTS (
          SELECT 1 FROM team_resource_scopes scope
          WHERE scope.resourceType = 'project' AND scope.resourceId = p.id
            AND scope.deletedAt IS NULL ${access.actor.role === 'admin' ? '' : 'AND scope.ownerUserId = ?'}
        )`,
        params: access.actor.role === 'admin' ? [] : [access.actor.userId],
      };
  const thumbnailLifecycle = access.kind === 'local' ? '' : `AND EXISTS (
    SELECT 1 FROM team_resource_scopes scope
    WHERE scope.resourceType = 'image' AND scope.resourceId = image_assets.id
      AND scope.deletedAt IS NULL
  )`;
  return (db.prepare(`
    SELECT p.*,
      -- 任务计数 = 图片任务 + 视频任务，与下方金额的全口径（usage ledger 含视频/LLM/TTS）保持一致
      (SELECT COUNT(*) FROM jobs WHERE projectId = p.id)
        + (SELECT COUNT(*) FROM video_jobs WHERE projectId = p.id) as totalJobs,
      (SELECT COUNT(*) FROM jobs WHERE projectId = p.id AND status = 'succeeded')
        + (SELECT COUNT(*) FROM video_jobs WHERE projectId = p.id AND status = 'succeeded') as completedJobs,
      (SELECT COUNT(*) FROM jobs WHERE projectId = p.id AND status = 'failed')
        + (SELECT COUNT(*) FROM video_jobs WHERE projectId = p.id AND status = 'failed') as failedJobs,
      (SELECT COALESCE(SUM(estimatedCost), 0) FROM jobs WHERE projectId = p.id) as totalCost,
      thumb.path as thumbnailPath
    FROM projects p
    LEFT JOIN (
      SELECT projectId, path
      FROM (
        SELECT
          projectId,
          path,
          ROW_NUMBER() OVER (PARTITION BY projectId ORDER BY createdAt ASC) as rn
        FROM image_assets
        WHERE role = 'output' AND usage = 'scene_gen'
        ${thumbnailLifecycle}
      )
      WHERE rn = 1
    ) thumb ON thumb.projectId = p.id
    ${visibility.sql}
    ORDER BY COALESCE(p.lastOpenedAt, p.createdAt) DESC
  `).all(...visibility.params) as Array<ProjectListItem & Record<string, unknown>>).map((project) => {
    const thumbnailPath = typeof project.thumbnailPath === 'string' ? project.thumbnailPath : '';
    const legacyCostMicros = Math.round(Number(project.totalCost || 0) * 1_000_000);
    const usageCostMicros = usageCostByProject?.get(String(project.id));
    const totalUsageCostMicros = access.kind === 'local' && (usageCostMicros ?? 0) <= 0
      ? legacyCostMicros
      : usageCostMicros ?? legacyCostMicros;
    const rest = { ...project };
    delete rest.thumbnailPath;
    return {
      ...rest,
      totalUsageCostMicros,
      thumbnailImageUrl: toStorageImageUrl(thumbnailPath),
    };
  });
}

export function projectListItem({
  id, name, workflowType, createdAt, lastOpenedAt, model, status,
  totalJobs, completedJobs, failedJobs, totalUsageCostMicros, thumbnailImageUrl,
}: ProjectListItem): ProjectListItem {
  return {
    id, name, workflowType, createdAt, lastOpenedAt, model, status,
    totalJobs, completedJobs, failedJobs, totalUsageCostMicros, thumbnailImageUrl,
  };
}
