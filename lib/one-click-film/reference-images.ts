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

export function filmRetryNeedsNewReference(
  db: Database.Database,
  job: { id: string; projectId: string; sourceImageId: string },
  selectedImageId?: string,
): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='one_click_film_video_jobs'").get()
    || !db.prepare('SELECT 1 FROM one_click_film_video_jobs WHERE videoJobId=?').get(job.id)) return false;
  const active = listActiveReferenceImages(db, job.projectId);
  return !active.some(image => image.id === job.sourceImageId)
    || Boolean(selectedImageId && selectedImageId !== job.sourceImageId && active.some(image => image.id === selectedImageId));
}
