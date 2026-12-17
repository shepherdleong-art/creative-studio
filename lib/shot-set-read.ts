import type Database from 'better-sqlite3';
import path from 'node:path';
import { dataRoot } from './data-root.ts';
import { requireAccessContext } from './media-core/access-context.ts';
import { readProjectShotSetStatuses, resolveShotSetStatus } from './shot-set-status.ts';
import { toStorageImageUrl } from './storage-url.ts';
import { resolveVideoJobDisplayNames } from './video-output-filenames.ts';
import { videoJobForClient } from './client-media-dto.ts';
import { imageFailureForClient } from './image-safety-rejection.ts';

export interface ProjectShotSetSummary extends Record<string, unknown> {
  id: string;
  status: string;
  kind?: string;
}

type ShotSetDetailSet = {
  id: string;
  status: string;
  kind?: string;
  sceneReferenceId?: string | null;
};

function toImageUrl(storageRoot: string, imagePath: string | null | undefined): string {
  return imagePath ? `/api/images/${path.relative(storageRoot, path.resolve(imagePath)).split(path.sep).join('/')}` : '';
}

export function listProjectShotSets(db: Database.Database, projectId: string): ProjectShotSetSummary[] {
  const lifecycle = requireAccessContext().kind === 'local' ? '' : `AND EXISTS (
    SELECT 1 FROM team_resource_scopes scope
    WHERE scope.resourceType = 'shot_set' AND scope.resourceId = ss.id
      AND scope.deletedAt IS NULL
  )`;
  const sets = db.prepare(`
    SELECT ss.*,
      (SELECT COUNT(*) FROM shots WHERE shotSetId = ss.id) as shotCount,
      (SELECT COUNT(*) FROM shots WHERE shotSetId = ss.id AND latestGeneratedImageId IS NOT NULL) as generatedCount,
      (SELECT COUNT(*) FROM shots WHERE shotSetId = ss.id AND reviewMark = 'available') as approvedCount
    FROM shot_sets ss
    WHERE ss.projectId = ? ${lifecycle}
    ORDER BY ss.createdAt DESC
  `).all(projectId) as ProjectShotSetSummary[];
  const statuses = readProjectShotSetStatuses(db, projectId);
  return sets.map((set) => ({ ...set, status: statuses.get(set.id) ?? set.status }));
}

export function readShotSetDetail(
  db: Database.Database,
  shotSetId: string,
): Record<string, unknown> | null {
  const set = db.prepare(`SELECT * FROM shot_sets WHERE id = ?`).get(shotSetId) as ShotSetDetailSet | undefined;
  if (!set) return null;

  const shots = db.prepare(`
    SELECT s.*,
      sia.filename as sourceFilename,
      gia.filename as generatedFilename,
      sia.path as sourcePath,
      gia.path as generatedPath,
      j.status as jobStatus,
      j.errorMessage as jobErrorMessage,
      j.outputImageId,
      j.prompt as jobPrompt,
      j.referenceImageIds,
      j.providerId,
      j.model,
      j.unifiedModel,
      j.size,
      j.quality
    FROM shots s
    LEFT JOIN image_assets sia ON s.sourceImageId = sia.id
    LEFT JOIN image_assets gia ON s.latestGeneratedImageId = gia.id
    LEFT JOIN jobs j ON s.latestJobId = j.id
    WHERE s.shotSetId = ?
    ORDER BY s.indexNum
  `).all(shotSetId) as Array<Record<string, unknown> & {
    latestJobId?: string | null;
    latestGeneratedImageId?: string | null;
    jobStatus?: string | null;
  }>;

  const storageRoot = path.resolve(dataRoot(), 'storage');
  let sceneRefName: string | null = null;
  let sceneRefImageUrl: string | null = null;
  if (set.sceneReferenceId) {
    const sceneRef = db.prepare(`
      SELECT sr.name, ia.path as imagePath
      FROM scene_references sr
      LEFT JOIN image_assets ia ON sr.imageAssetId = ia.id
      WHERE sr.id = ?
    `).get(set.sceneReferenceId) as { name?: string; imagePath?: string } | undefined;
    if (sceneRef?.imagePath) {
      sceneRefName = sceneRef.name || null;
      sceneRefImageUrl = toImageUrl(storageRoot, sceneRef.imagePath);
    }
  }

  const candidateRows = db.prepare(`
    SELECT
      c.shotId,
      c.jobId,
      c.imageAssetId,
      c.createdAt,
      ia.filename,
      ia.path as candidatePath,
      j.status as jobStatus,
      j.prompt as jobPrompt,
      j.referenceImageIds,
      j.providerId,
      j.model,
      j.unifiedModel,
      j.size,
      j.quality
    FROM shot_result_candidates c
    JOIN image_assets ia ON ia.id = c.imageAssetId
    LEFT JOIN jobs j ON j.id = c.jobId
    WHERE c.shotId IN (${shots.map(() => '?').join(',') || "''"})
    ORDER BY c.createdAt ASC
  `).all(...shots.map((shot) => shot.id)) as Array<Record<string, unknown>>;

  const candidatesByShotId = new Map<string, Array<Record<string, unknown>>>();
  for (const { candidatePath, ...row } of candidateRows) {
    const shotId = String(row.shotId || '');
    if (!shotId) continue;
    const list = candidatesByShotId.get(shotId) || [];
    list.push({
      ...row,
      imageUrl: toImageUrl(storageRoot, typeof candidatePath === 'string' ? candidatePath : null),
    });
    candidatesByShotId.set(shotId, list);
  }

  const shotsWithUrls = shots.map(({ sourcePath, generatedPath, ...shot }) => ({
    ...shot,
    jobErrorMessage: imageFailureForClient(shot.jobStatus, shot.jobErrorMessage),
    sourceImageUrl: toImageUrl(storageRoot, typeof sourcePath === 'string' ? sourcePath : null),
    generatedImageUrl: toImageUrl(storageRoot, typeof generatedPath === 'string' ? generatedPath : null),
    resultCandidates: candidatesByShotId.get(String(shot.id)) || [],
  }));

  return {
    ...set,
    status: resolveShotSetStatus(set, shots),
    shots: shotsWithUrls,
    sceneRefName,
    sceneRefImageUrl,
  };
}

export function readShotSetVideoShots(
  db: Database.Database,
  shotSetId: string,
): Array<Record<string, unknown>> {
  const rows = db.prepare(`
    SELECT s.id, s.indexNum, s.sourceImageId, s.latestGeneratedImageId,
           COALESCE(g.path, i.path) AS imagePath
    FROM shots s
    LEFT JOIN image_assets g ON g.id = s.latestGeneratedImageId
    LEFT JOIN image_assets i ON i.id = s.sourceImageId
    WHERE s.shotSetId = ? ORDER BY s.indexNum
  `).all(shotSetId) as Array<{
    id: string;
    indexNum: number;
    sourceImageId: string;
    latestGeneratedImageId: string | null;
    imagePath: string | null;
  }>;
  return rows.map(({ imagePath, ...shot }) => ({ ...shot, imageUrl: toStorageImageUrl(imagePath) }));
}

export function readShotSetVideoJobs(
  db: Database.Database,
  shotSetId: string,
): Array<Record<string, unknown>> {
  const jobs = db.prepare(`
    SELECT vj.*, vp.name as providerName, vpt.name as templateName, ia.path as posterImagePath
    FROM video_jobs vj
    LEFT JOIN video_providers vp ON vp.id = vj.providerId
    LEFT JOIN video_prompt_templates vpt ON vpt.id = vj.templateId
    LEFT JOIN image_assets ia ON ia.id = vj.sourceImageId
    WHERE vj.shotSetId = ?
    ORDER BY vj.createdAt DESC, vj.rowid ASC
  `).all(shotSetId) as Array<Record<string, unknown> & { posterImagePath?: string | null }>;

  const displayNames = resolveVideoJobDisplayNames(db, jobs.map((job) => String(job.id)));
  const assetsByJob = new Map<string, Record<string, unknown>[]>();
  const assetRows = db.prepare(`
    SELECT job.id AS jobId, asset.id, asset.kind, asset.filename,
           asset.mimeType, asset.byteSize, asset.durationSec
    FROM video_jobs job
    JOIN video_job_references link ON link.jobId = job.id
    JOIN video_reference_assets asset ON asset.id = link.assetId AND asset.projectId = job.projectId
    WHERE job.shotSetId = ?
    ORDER BY job.id, link.orderIndex
  `).all(shotSetId) as Array<{ jobId: string; id: string } & Record<string, unknown>>;
  for (const { jobId, ...asset } of assetRows) {
    const list = assetsByJob.get(jobId) ?? [];
    list.push({ ...asset, url: `/api/video-reference-assets/${encodeURIComponent(asset.id)}` });
    assetsByJob.set(jobId, list);
  }
  return jobs.map((job) => ({
    ...videoJobForClient(job),
    displayName: displayNames.get(String(job.id)) ?? null,
    referenceAssets: assetsByJob.get(String(job.id)) ?? [],
  }));
}

export function firstStoryboardSetId(
  sets: ReadonlyArray<{ id: string; kind?: string }>,
): string | null {
  return sets.find((set) => set.kind !== 'free')?.id ?? null;
}

export function videoInitialSetId(
  sets: ReadonlyArray<{ id: string; kind?: string }>,
  preferredSetId?: string | null,
): string | null {
  return sets.find((set) => set.id === preferredSetId)?.id
    ?? sets.find((set) => set.kind !== 'free')?.id
    ?? sets[0]?.id
    ?? null;
}
