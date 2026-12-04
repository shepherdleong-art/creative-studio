import type Database from 'better-sqlite3';
import fs from 'node:fs';
import { oneClickFilmReferenceImageScopeSql } from './reference-image-scope.ts';

export interface OneClickFilmReferenceImage {
  id: string;
  filename: string;
  usage: string;
  path: string;
  createdAt: string;
}

function readableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function listActiveReferenceImages(
  db: Database.Database,
  projectId: string,
): OneClickFilmReferenceImage[] {
  const hasTeamScopes = Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_resource_scopes'
  `).get());
  const teamFilter = oneClickFilmReferenceImageScopeSql({ team: hasTeamScopes });
  const rows = db.prepare(`
    SELECT a.id, a.filename, COALESCE(a.usage, '') AS usage, a.path, a.createdAt
    FROM image_assets a
    WHERE a.projectId = ? AND a.role = 'input' AND a.usage IN ('scene_seed', 'detail_page')
      ${teamFilter}
    ORDER BY CASE WHEN a.usage = 'scene_seed' THEN 0 ELSE 1 END, a.createdAt ASC, a.rowid ASC
  `).all(projectId) as OneClickFilmReferenceImage[];
  return rows.filter((image) => readableFile(image.path));
}

export function videoRetryNeedsSubmission(job: {
  status: string; providerStatus: string | null; providerTaskId: string | null;
  remoteVideoUrl: string | null; localVideoPath: string | null;
}): boolean {
  return !job.remoteVideoUrl && !job.localVideoPath && (
    !job.providerTaskId || (job.status === 'failed' && job.providerStatus === 'failed')
  );
}

export function filmRetryReplacement(
  db: Database.Database,
  job: { id: string; projectId: string; sourceImageId: string },
) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='one_click_film_video_jobs'").get()) return null;
  const film = db.prepare(`SELECT entryCode, providerId, durationSec, aspectRatio, resolution, generationMode
    FROM one_click_film_video_jobs WHERE videoJobId=? AND projectId=?`).get(job.id, job.projectId) as {
    entryCode: string; providerId: string; durationSec: number; aspectRatio: string; resolution: string; generationMode: string;
  } | undefined;
  if (!film || listActiveReferenceImages(db, job.projectId).some(image => image.id === job.sourceImageId)) return null;
  return {
    retryJobId: job.id, codes: [film.entryCode], providerId: film.providerId, durationSec: film.durationSec,
    aspectRatio: film.aspectRatio, resolution: film.resolution, mode: film.generationMode === 'draft' ? 'draft' : 'direct',
  };
}
