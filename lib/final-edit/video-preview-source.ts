import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { probeVideoMedia } from '../ffmpeg.ts';
import { authorizeManagedFileRead } from '../media-core/access-context.ts';
import { readFileHandleSha256 } from '../media-core/file-identity.ts';
import { videoJobNotRejectedSql } from '../media-core/video-job-rejection.ts';
import { resolveStoragePath } from './storage-path.ts';
import {
  verifyVideoSourceFingerprint,
  VideoSourceChangedError,
  videoPreviewFrameBucket,
} from './video-frame.ts';

export class PreviewVideoSourceError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'PreviewVideoSourceError';
    this.code = code;
    this.status = status;
  }
}

interface PreviewVideoRow {
  localVideoPath: string | null;
  fileFingerprint: string | null;
  mediaJson: string | null;
  sourceIdentityJson: string | null;
  analysisStatus: string | null;
}

function assertSafePreviewVideoPath(storageRoot: string, absolutePath: string): void {
  const root = path.resolve(storageRoot);
  const relativePath = path.relative(root, absolutePath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new PreviewVideoSourceError('unsafe_path', '视频素材路径不安全', 400);
  }
  let cursor = root;
  for (const segment of relativePath.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      throw new PreviewVideoSourceError('asset_missing', '视频文件已丢失，请返回第 4 步重新生成视频', 404);
    }
    if (stat.isSymbolicLink()) {
      throw new PreviewVideoSourceError('unsafe_path', '视频素材路径包含符号链接', 400);
    }
  }
  const stat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
  if (!stat) {
    throw new PreviewVideoSourceError('asset_missing', '视频文件已丢失，请返回第 4 步重新生成视频', 404);
  }
  if (!stat.isFile()) {
    throw new PreviewVideoSourceError('unsafe_path', '视频素材路径不是普通文件', 400);
  }
  const realRoot = fs.realpathSync(root);
  const realSource = fs.realpathSync(absolutePath);
  const relativeRealPath = path.relative(realRoot, realSource);
  if (!relativeRealPath || relativeRealPath === '..' || relativeRealPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRealPath)) {
    throw new PreviewVideoSourceError('unsafe_path', '视频素材路径越界', 400);
  }
}

function parseMedia(value: string | null): { durationUs: number; width: number; height: number } | null {
  try {
    const parsed = JSON.parse(value || '{}') as Record<string, unknown>;
    const durationUs = Number(parsed.durationUs);
    const width = Number(parsed.width);
    const height = Number(parsed.height);
    if (!Number.isFinite(durationUs) || durationUs <= 0) return null;
    return {
      durationUs: Math.round(durationUs),
      width: Number.isFinite(width) && width > 0 ? Math.round(width) : 0,
      height: Number.isFinite(height) && height > 0 ? Math.round(height) : 0,
    };
  } catch {
    return null;
  }
}

export async function resolveVerifiedPreviewVideoSource(input: {
  db: Database.Database;
  storageRoot: string;
  projectId: string;
  shotSetId: string;
  videoJobId: string;
}): Promise<{
  absolutePath: string;
  fingerprint: string;
  durationUs: number;
  frameBucket: number;
  frameTimeUs: number;
}> {
  const row = input.db.prepare(`
    SELECT vj.localVideoPath, a.fileFingerprint, a.mediaJson, a.sourceIdentityJson,
           a.status AS analysisStatus
    FROM video_jobs vj
    LEFT JOIN final_edit_asset_analysis a ON a.videoJobId=vj.id
    WHERE vj.id=? AND vj.projectId=? AND vj.shotSetId=?
      AND vj.status='succeeded' AND vj.localVideoPath IS NOT NULL
      AND ${videoJobNotRejectedSql(input.db, 'vj')}
  `).get(input.videoJobId, input.projectId, input.shotSetId) as PreviewVideoRow | undefined;
  if (!row?.localVideoPath) {
    throw new PreviewVideoSourceError('asset_not_found', '当前分镜组中没有这个可用视频', 404);
  }
  let absolutePath: string;
  try {
    absolutePath = resolveStoragePath(input.storageRoot, row.localVideoPath, { allowAbsolute: true });
  } catch {
    throw new PreviewVideoSourceError('unsafe_path', '视频素材路径不安全', 400);
  }
  authorizeManagedFileRead(absolutePath);
  assertSafePreviewVideoPath(input.storageRoot, absolutePath);

  let fingerprint: string;
  let durationUs: number;
  const analyzedMedia = row.analysisStatus === 'succeeded' ? parseMedia(row.mediaJson) : null;
  if (row.fileFingerprint && /^[a-f0-9]{64}$/i.test(row.fileFingerprint)) {
    let verified;
    try {
      verified = await verifyVideoSourceFingerprint({
        absolutePath,
        expectedFingerprint: row.fileFingerprint,
        persistedIdentityJson: row.sourceIdentityJson,
      });
    } catch (error) {
      if (error instanceof VideoSourceChangedError) {
        throw new PreviewVideoSourceError('source_fingerprint_changed', '视频来源文件已经变化', 409);
      }
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new PreviewVideoSourceError('asset_missing', '视频文件已丢失，请返回第 4 步重新生成视频', 404);
      }
      throw error;
    }
    if (verified.refreshed) {
      input.db.prepare(`
        UPDATE final_edit_asset_analysis
        SET sourceIdentityJson=?
        WHERE videoJobId=? AND fileFingerprint=?
      `).run(verified.identityJson, input.videoJobId, row.fileFingerprint);
    }
    fingerprint = row.fileFingerprint;
    durationUs = analyzedMedia?.durationUs ?? 0;
  } else {
    const handle = await open(absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(error => {
      if (error.code === 'ENOENT') throw new PreviewVideoSourceError('asset_missing', '视频文件已丢失，请返回第 4 步重新生成视频', 404);
      throw error;
    });
    try {
      if (!(await handle.stat()).isFile()) throw new PreviewVideoSourceError('unsafe_path', '视频素材路径不是普通文件', 400);
      fingerprint = await readFileHandleSha256(handle);
    } finally {
      await handle.close();
    }
    durationUs = 0;
  }
  if (!durationUs) {
    durationUs = (await probeVideoMedia(absolutePath)).durationUs;
  }
  if (!Number.isFinite(durationUs) || durationUs <= 0) {
    throw new PreviewVideoSourceError('asset_duration_invalid', '视频时长无效', 409);
  }
  const frame = videoPreviewFrameBucket(durationUs);
  return {
    absolutePath,
    fingerprint,
    durationUs,
    frameBucket: frame.bucket,
    frameTimeUs: frame.frameTimeUs,
  };
}

export async function resolveVerifiedPreviewVideoSourceForGroup(input: {
  db: Database.Database;
  storageRoot: string;
  groupId: string;
  videoJobId: string;
}): Promise<Awaited<ReturnType<typeof resolveVerifiedPreviewVideoSource>>> {
  const group = input.db.prepare(`SELECT projectId, shotSetId FROM final_edit_groups WHERE id=?`).get(input.groupId) as {
    projectId: string;
    shotSetId: string;
  } | undefined;
  if (!group) throw new PreviewVideoSourceError('asset_not_found', '成片组不存在', 404);
  return resolveVerifiedPreviewVideoSource({
    db: input.db,
    storageRoot: input.storageRoot,
    projectId: group.projectId,
    shotSetId: group.shotSetId,
    videoJobId: input.videoJobId,
  });
}
