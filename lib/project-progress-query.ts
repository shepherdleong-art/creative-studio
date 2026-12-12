import type Database from 'better-sqlite3';
import { deriveProjectProgress, type ProjectProgress, type ProjectProgressCounts } from './project-progress.ts';
import { videoJobNotRejectedSql } from './media-core/video-job-rejection.ts';

/**
 * 项目进度的取数（06 号票）。
 *
 * 判断规则在 `project-progress.ts` 的纯函数里；这里只负责把五个「有没有产出」的
 * 数字数出来。老库/本地版可能没有 `project_scripts`、`final_edit_groups` 这些表
 * （它们是独立模块的迁移流），所以先看表在不在，缺表按 0 处理——
 * 不能因为混剪模块没启用就把首页整块打挂。
 */

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function visibleResource(teamMode: boolean, resourceType: string, idColumn: string): string {
  return teamMode ? `AND EXISTS (
    SELECT 1 FROM team_resource_scopes scope
    WHERE scope.resourceType = '${resourceType}' AND scope.resourceId = ${idColumn}
      AND scope.deletedAt IS NULL
  )` : '';
}

export interface WorkbenchProgress {
  sceneRefs: number;
  shotSets: number;
  scripts: number;
  videos: number;
  mixcuts: number;
}

export function readWorkbenchProgress(
  db: Database.Database,
  projectId: string,
  teamMode = false,
): WorkbenchProgress {
  const count = (table: string, resourceType: string, condition = '') =>
    `(SELECT COUNT(*) FROM ${table} item WHERE item.projectId = @projectId ${condition}
      ${visibleResource(teamMode, resourceType, 'item.id')})`;

  const scriptCount = tableExists(db, 'project_scripts')
    ? count('project_scripts', 'project_script', 'AND item.archivedAt IS NULL') : '0';
  const mixcutCount = tableExists(db, 'final_edit_groups') ? count('final_edit_groups', 'final_group') : '0';
  return db.prepare(`
    SELECT
      ${count('scene_references', 'scene_reference', "AND item.status = 'active'")} AS sceneRefs,
      ${count('shot_sets', 'shot_set', "AND item.kind != 'free'")} AS shotSets,
      ${scriptCount} AS scripts,
      ${count('video_jobs', 'video_job', `AND item.status = 'succeeded' AND ${videoJobNotRejectedSql(db, 'item')}`)} AS videos,
      ${mixcutCount} AS mixcuts
  `).get({ projectId }) as WorkbenchProgress;
}

/** 一次查询为项目列表计算续做步骤，兼容旧库缺少可选模块。 */
export function readProjectProgress(
  db: Database.Database,
  projectIds: string[],
  teamMode = false,
): Map<string, ProjectProgress> {
  if (projectIds.length === 0) return new Map();
  const count = (table: string, resourceType: string, condition = '') =>
    `(SELECT COUNT(*) FROM ${table} item WHERE item.projectId = project.value ${condition}
      ${visibleResource(teamMode, resourceType, 'item.id')})`;
  const scriptCount = tableExists(db, 'project_scripts')
    ? count('project_scripts', 'project_script', 'AND item.archivedAt IS NULL') : 0;
  const finalGroupCount = tableExists(db, 'final_edit_groups') ? count('final_edit_groups', 'final_group') : 0;
  const rows = db.prepare(`
    SELECT project.value AS projectId,
      ${count('image_assets', 'image', "AND item.role = 'output' AND item.usage = 'scene_gen'")} AS sceneCandidateCount,
      ${count('scene_references', 'scene_reference', "AND item.status = 'active'")} AS sceneReferenceCount,
      ${count('shot_sets', 'shot_set', "AND item.kind != 'free'")} AS shotSetCount,
      (SELECT COUNT(*) FROM shot_result_candidates c JOIN shots s ON s.id = c.shotId
        JOIN shot_sets set_ ON set_.id = s.shotSetId WHERE set_.projectId = project.value
          ${visibleResource(teamMode, 'shot_set', 'set_.id')}
          ${visibleResource(teamMode, 'image', 'c.imageAssetId')}) AS shotResultCount,
      ${count('shot_sets', 'shot_set', "AND item.status IN ('approved', 'video_ready')")} AS approvedShotSetCount,
      ${scriptCount} AS scriptCount,
      ${count('video_jobs', 'video_job')} AS videoJobCount,
      ${count('video_jobs', 'video_job', `AND item.status = 'succeeded' AND ${videoJobNotRejectedSql(db, 'item')}`)} AS succeededVideoCount,
      ${finalGroupCount} AS finalGroupCount
    FROM json_each(?) project
  `).all(JSON.stringify(projectIds)) as Array<ProjectProgressCounts & { projectId: string }>;
  return new Map(rows.map((row) => [row.projectId, deriveProjectProgress(row)]));
}
