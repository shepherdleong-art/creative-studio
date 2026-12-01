import type Database from 'better-sqlite3';
import type { SceneReferenceRecord } from './result-gallery-jobs';

export function readProjectSceneReferences(db: Database.Database, projectId: string, team: boolean): SceneReferenceRecord[] {
  const lifecycle = team ? `AND EXISTS (
    SELECT 1 FROM team_resource_scopes scope
    WHERE scope.resourceType = 'scene_reference' AND scope.resourceId = sr.id
      AND scope.deletedAt IS NULL
  )` : '';
  return db.prepare(`
    SELECT sr.*, ia.filename as imageFilename
    FROM scene_references sr
    LEFT JOIN image_assets ia ON sr.imageAssetId = ia.id
    WHERE sr.projectId = ? ${lifecycle}
    ORDER BY sr.createdAt DESC
  `).all(projectId) as SceneReferenceRecord[];
}
