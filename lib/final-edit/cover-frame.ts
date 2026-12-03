import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { probeVideoMedia, resolveFfprobePath } from '../ffmpeg.ts';
import { fileIdentityJson, fileIdentityMatches, inspectFileContent, readFileHandleSha256, readFileHandleWitness } from '../media-core/file-identity.ts';
import { authorizeManagedFileRead } from '../media-core/access-context.ts';
import { resolveImportedExternalAssetVideoPath } from './material-import.ts';
import { resolveStoragePath, toStorageRelativePath } from './storage-path.ts';
import { OUTPUT_PRESETS, type OutputPresetId } from './types.ts';
import {
  materializePreviewVideoFrame,
  materializeVideoFrame,
  verifyVideoSourceFingerprint,
  videoFrameBucket,
  VideoSourceChangedError,
} from './video-frame.ts';

export interface CoverFrameSource {
  canonicalSourceKey: string;
  absolutePath: string;
  fingerprint: string;
  durationUs: number;
  analysisVideoJobId: string;
  sourceIdentityJson: string | null;
}

export interface MaterializedCoverFrame {
  absolutePath: string;
  relativePath: string;
  sourceAbsolutePath: string;
  sourceFingerprint: string;
  sourceKey: string;
  frameTimeUs: number;
  durationUs: number;
  preset: OutputPresetId;
  mimeType: 'image/jpeg' | 'image/webp';
}

export class CoverFrameError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'CoverFrameError';
    this.code = code;
    this.status = status;
  }
}

function positiveDurationUs(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function parseDurationUs(mediaJson: string | null): number {
  try {
    const media = JSON.parse(mediaJson || '{}');
    return positiveDurationUs(media.videoDurationUs) || positiveDurationUs(media.durationUs);
  } catch {
    return 0;
  }
}

function changedSource(): CoverFrameError {
  return new CoverFrameError('source_fingerprint_changed', '封面来源文件已经变化', 409);
}

function invalidDuration(): CoverFrameError {
  return new CoverFrameError('cover_source_not_found', '封面来源时长无效', 404);
}

function parseSourceKey(sourceKey: string): { kind: 'module4' | 'external'; id: string; canonical: string } {
  const value = String(sourceKey || '').trim();
  if (value.startsWith('module4:')) {
    const id = value.slice('module4:'.length);
    if (id) return { kind: 'module4', id, canonical: `module4:${id}` };
  } else if (value.startsWith('external:')) {
    const id = value.slice('external:'.length);
    if (id) return { kind: 'external', id, canonical: `external:${id}` };
  } else if (value.startsWith('external-asset-')) {
    const id = value.slice('external-asset-'.length);
    if (id) return { kind: 'external', id, canonical: `external:${id}` };
  } else if (value && !value.includes(':')) {
    return { kind: 'module4', id: value, canonical: `module4:${value}` };
  }
  throw new CoverFrameError('cover_source_not_found', '封面来源无效', 404);
}

function assertSafeRegularFile(storageRoot: string, sourcePath: string) {
  let relativePath: string;
  let absolutePath: string;
  try {
    relativePath = toStorageRelativePath(storageRoot, sourcePath);
    absolutePath = resolveStoragePath(storageRoot, relativePath);
  } catch {
    throw new CoverFrameError('unsafe_path', '封面来源路径不安全', 400);
  }
  const grant = authorizeManagedFileRead(absolutePath);
  if (!fs.existsSync(absolutePath)) throw new CoverFrameError('cover_source_not_found', '封面来源文件不存在', 404);
  const root = path.resolve(storageRoot);
  let cursor = root;
  for (const segment of relativePath.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) throw new CoverFrameError('unsafe_path', '封面来源路径包含符号链接', 400);
  }
  const stat = fs.lstatSync(absolutePath);
  if (!stat.isFile()) throw new CoverFrameError('unsafe_path', '封面来源不是普通文件', 400);
  const realRoot = fs.realpathSync(root);
  const realSource = fs.realpathSync(absolutePath);
  const relativeRealPath = path.relative(realRoot, realSource);
  if (!relativeRealPath || relativeRealPath === '..' || relativeRealPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRealPath)) {
    throw new CoverFrameError('unsafe_path', '封面来源路径越界', 400);
  }
  return { absolutePath, stat, managedFingerprint: grant?.sha256 };
}

interface CoverSourceInput {
  db: Database.Database;
  storageRoot: string;
  groupId: string;
  sourceKey: string;
  expectedFingerprint?: string;
  allowPendingGroup?: boolean;
  signal?: AbortSignal;
}

type CoverSourceRecord = Omit<CoverFrameSource, 'fingerprint'> & {
  fingerprint: string | null;
  hasAnalysis: boolean;
  stat: fs.Stats;
};

function assertSourceUnchanged(source: CoverSourceRecord) {
  const current = fs.lstatSync(source.absolutePath, { throwIfNoEntry: false });
  const previous = source.stat;
  if (!current?.isFile() || current.dev !== previous.dev || current.ino !== previous.ino
    || current.size !== previous.size || current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs) {
    throw changedSource();
  }
}

function resolveCoverFrameSourceRecord(input: CoverSourceInput): CoverSourceRecord {
  const parsed = parseSourceKey(input.sourceKey);
  const allowRunning = input.allowPendingGroup ? 1 : 0;
  if (parsed.kind === 'module4') {
    const row = input.db.prepare(`
      SELECT vj.localVideoPath, a.fileFingerprint, a.mediaJson, a.sourceIdentityJson, a.status
      FROM final_edit_groups g
      JOIN video_jobs vj
        ON vj.id=? AND vj.projectId=g.projectId AND vj.shotSetId=g.shotSetId AND vj.status='succeeded'
      LEFT JOIN final_edit_asset_analysis a ON a.videoJobId=vj.id AND a.shotSetId=g.shotSetId
      WHERE g.id=? AND (g.status IN ('ready','partial') OR (?=1 AND g.status='running'))
    `).get(parsed.id, input.groupId, allowRunning) as {
      localVideoPath: string | null; fileFingerprint: string | null; mediaJson: string | null;
      sourceIdentityJson: string | null; status: string | null;
    } | undefined;
    if (!row?.localVideoPath) throw new CoverFrameError('cover_source_not_found', '封面来源不存在或尚未就绪', 404);
    const { absolutePath, stat, managedFingerprint } = assertSafeRegularFile(input.storageRoot, row.localVideoPath);
    if (managedFingerprint !== undefined && row.fileFingerprint !== null && managedFingerprint !== row.fileFingerprint) throw changedSource();
    return {
      canonicalSourceKey: parsed.canonical,
      absolutePath,
      stat,
      hasAnalysis: row.fileFingerprint !== null,
      fingerprint: row.fileFingerprint ?? managedFingerprint ?? null,
      durationUs: row.status === 'succeeded' ? parseDurationUs(row.mediaJson) : 0,
      analysisVideoJobId: parsed.id,
      sourceIdentityJson: row.sourceIdentityJson,
    };
  }

  const analysisKey = `external-asset-${parsed.id}`;
  const row = input.db.prepare(`
    SELECT g.projectId, g.shotSetId, e.relativePath, e.durationUs, e.fileFingerprint,
           a.fileFingerprint AS analysisFingerprint, a.mediaJson, a.sourceIdentityJson, a.status
    FROM final_edit_groups g
    JOIN final_edit_external_assets e
      ON e.id=? AND e.projectId=g.projectId AND e.shotSetId=g.shotSetId
      AND e.status='ready' AND e.mediaKind='video'
    LEFT JOIN final_edit_asset_analysis a ON a.videoJobId=? AND a.shotSetId=g.shotSetId
    WHERE g.id=? AND (g.status IN ('ready','partial') OR (?=1 AND g.status='running'))
  `).get(parsed.id, analysisKey, input.groupId, allowRunning) as {
    projectId: string; shotSetId: string; relativePath: string; durationUs: number;
    fileFingerprint: string; analysisFingerprint: string | null; mediaJson: string | null;
    sourceIdentityJson: string | null; status: string | null;
  } | undefined;
  if (!row) throw new CoverFrameError('cover_source_not_found', '封面来源不存在或尚未就绪', 404);
  let importedPath: string;
  try {
    importedPath = resolveImportedExternalAssetVideoPath(input.storageRoot, row, row.relativePath);
  } catch {
    throw new CoverFrameError('unsafe_path', '外部封面来源路径不安全', 400);
  }
  const { absolutePath, stat, managedFingerprint } = assertSafeRegularFile(input.storageRoot, importedPath);
  if (managedFingerprint !== undefined && row.fileFingerprint !== managedFingerprint) throw changedSource();
  if (row.analysisFingerprint !== null && row.fileFingerprint !== row.analysisFingerprint) throw changedSource();
  const importedDuration = positiveDurationUs(row.durationUs);
  const analyzedDuration = row.status === 'succeeded' ? parseDurationUs(row.mediaJson) : 0;
  return {
    canonicalSourceKey: parsed.canonical,
    absolutePath,
    stat,
    hasAnalysis: row.analysisFingerprint !== null,
    fingerprint: row.fileFingerprint,
    durationUs: importedDuration && analyzedDuration ? Math.min(importedDuration, analyzedDuration) : importedDuration || analyzedDuration,
    analysisVideoJobId: analysisKey,
    sourceIdentityJson: row.sourceIdentityJson,
  };
}

// Unanalyzed sources have no DB witness. Share bounded, content-witnessed reads
// between timeline scrubbing and synchronous cover confirmation.
interface CachedFingerprint { fingerprint: string; identityJson: string; probedDurationUs?: number }
const fingerprints = new Map<string, CachedFingerprint>();
function rememberFingerprint(file: string, fingerprint: string, identityJson: string) {
  if (fingerprints.size >= 64 && !fingerprints.has(file)) fingerprints.delete(fingerprints.keys().next().value!);
  fingerprints.set(file, { fingerprint, identityJson });
  return fingerprint;
}

async function readManualFingerprint(file: string): Promise<string> {
  const handle = await open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw changedSource();
    const witness = await readFileHandleWitness(handle, stat.size);
    const cached = fingerprints.get(file);
    if (cached && fileIdentityMatches(stat, witness, cached.identityJson)) return cached.fingerprint;
    const digest = await readFileHandleSha256(handle);
    return rememberFingerprint(file, digest, fileIdentityJson(stat, witness));
  } finally {
    await handle.close();
  }
}

function expectedFingerprint(source: CoverSourceRecord, frozen?: string): string | null {
  if (frozen !== undefined && (typeof frozen !== 'string' || !/^[0-9a-f]{64}$/.test(frozen))) throw changedSource();
  if (frozen !== undefined && source.fingerprint !== null && source.fingerprint !== frozen) throw changedSource();
  return frozen ?? source.fingerprint;
}

// workspace.apply is synchronous. On a cold save with no bound media metadata,
// inspect the actual video stream instead of using the generation request length.
export function probeDurationForSave(file: string): number {
  const result = spawnSync(resolveFfprobePath(), [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type,duration:format=duration', '-of', 'json', file,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (result.status === 0) {
    try {
      const media = JSON.parse(result.stdout);
      const stream = media.streams?.[0];
      const duration = positiveDurationUs(Math.round(Number(stream?.duration) * 1e6))
        || positiveDurationUs(Math.round(Number(media.format?.duration) * 1e6));
      if (stream?.codec_type === 'video' && duration) return duration;
    } catch { /* unreadable probe output */ }
  }
  throw invalidDuration();
}

export function resolveCoverFrameSource(input: CoverSourceInput): CoverFrameSource {
  const source = resolveCoverFrameSourceRecord(input);
  const expected = expectedFingerprint(source, input.expectedFingerprint);
  const stat = source.stat;
  const cached = fingerprints.get(source.absolutePath);
  let fingerprint: string;
  if (cached && fileIdentityMatches(stat, inspectFileContent(source.absolutePath, stat.size, false).witness, cached.identityJson)) {
    fingerprint = cached.fingerprint;
  } else {
    const { sha256, witness } = inspectFileContent(source.absolutePath, stat.size, true);
    fingerprint = rememberFingerprint(source.absolutePath, sha256!, fileIdentityJson(stat, witness));
  }
  if (expected !== null && expected !== fingerprint) throw changedSource();
  const verified = fingerprints.get(source.absolutePath)!;
  const durationUs = source.durationUs || verified.probedDurationUs || probeDurationForSave(source.absolutePath);
  assertSourceUnchanged(source);
  if (!source.durationUs) verified.probedDurationUs = durationUs;
  return { ...source, fingerprint, durationUs };
}

async function resolveCoverFrameSourceAsync(input: CoverSourceInput): Promise<CoverFrameSource> {
  input.signal?.throwIfAborted();
  const source = resolveCoverFrameSourceRecord(input);
  const expected = expectedFingerprint(source, input.expectedFingerprint);
  let fingerprint: string;
  try {
    if (!source.hasAnalysis || expected === null) {
      fingerprint = await readManualFingerprint(source.absolutePath);
      if (expected !== null && expected !== fingerprint) throw changedSource();
    } else {
      const verified = await verifyVideoSourceFingerprint({
        absolutePath: source.absolutePath,
        expectedFingerprint: expected,
        persistedIdentityJson: source.sourceIdentityJson,
      });
      if (verified.refreshed) {
        input.db.prepare(`
          UPDATE final_edit_asset_analysis SET sourceIdentityJson=?
          WHERE videoJobId=? AND fileFingerprint=?
        `).run(verified.identityJson, source.analysisVideoJobId, expected);
      }
      fingerprint = expected;
    }
  } catch (error) {
    if (error instanceof VideoSourceChangedError) throw changedSource();
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new CoverFrameError('cover_source_not_found', '封面来源文件不存在', 404);
    }
    throw error;
  }
  let durationUs = source.durationUs;
  if (!durationUs) {
    const media = await probeVideoMedia(source.absolutePath, { signal: input.signal });
    input.signal?.throwIfAborted();
    durationUs = positiveDurationUs(media.videoDurationUs) || positiveDurationUs(media.durationUs);
    if (!durationUs) throw invalidDuration();
  }
  assertSourceUnchanged(source);
  const cached = fingerprints.get(source.absolutePath);
  if (!source.durationUs && cached?.fingerprint === fingerprint) cached.probedDurationUs = durationUs;
  return { ...source, fingerprint, durationUs };
}

export async function materializeCoverFrame(input: {
  db: Database.Database;
  storageRoot: string;
  groupId: string;
  sourceKey: string;
  expectedFingerprint?: string;
  timeUs: number;
  preset: OutputPresetId;
  preview?: boolean;
  allowPendingGroup?: boolean;
  signal?: AbortSignal;
}): Promise<MaterializedCoverFrame> {
  if (!(input.preset in OUTPUT_PRESETS)) throw new CoverFrameError('invalid_output_preset', '不支持的输出比例');
  const source = await resolveCoverFrameSourceAsync(input);
  const { bucket, frameTimeUs } = videoFrameBucket(Number(input.timeUs), source.durationUs);
  const frame = input.preview
    ? await materializePreviewVideoFrame({
        storageRoot: input.storageRoot,
        sourcePath: source.absolutePath,
        sourceFingerprint: source.fingerprint,
        frameBucket: bucket,
        maxEdge: 960,
        cacheTag: `cover-${input.preset}`,
        signal: input.signal,
      })
    : {
        ...await materializeVideoFrame({
          storageRoot: input.storageRoot,
          sourcePath: source.absolutePath,
          cacheNamespace: path.join('cover-frames', input.groupId),
          cacheKey: `${source.fingerprint}:${bucket}:${input.preset}`,
          frameUs: frameTimeUs,
          preserveSource: true,
          signal: input.signal,
        }),
        mimeType: 'image/jpeg' as const,
      };
  return {
    ...frame,
    sourceAbsolutePath: source.absolutePath,
    sourceFingerprint: source.fingerprint,
    sourceKey: source.canonicalSourceKey,
    frameTimeUs,
    durationUs: source.durationUs,
    preset: input.preset,
    mimeType: frame.mimeType,
  };
}
