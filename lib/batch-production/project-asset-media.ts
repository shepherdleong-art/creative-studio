import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { dataRoot } from '../data-root.ts';
import { probeVideoMedia, type VideoMediaProbe } from '../ffmpeg.ts';
import {
  isDetectedVideoContainerCompatible,
  SUPPORTED_VIDEO_MIME_BY_EXTENSION,
} from '../video-file-format.ts';
import { BatchDomainError } from './errors.ts';
import {
  computeFileSha256,
  listAssetSources,
  resolveSourceFilePath,
  type BatchAssetSourceView,
} from './media-catalog.ts';
import { getAsset, syncAssetStatusFromSources, type BatchAssetRow } from './assets.ts';
import { authorizeManagedFileRead, type ManagedFileGrant } from '../media-core/access-context.ts';
import { fileIdentityMatches, readFileHandleWitness, verifyFileHandleFingerprint } from '../media-core/file-identity.ts';
import { materializePreviewVideoFrame, materializeVideoScrubStrip, videoPreviewFrameBucket } from '../media-core/video-preview-cache.ts';
import { materializeImageThumbnail } from '../media-core/image-thumbnail.ts';
import { runPreviewSourceOperation } from '../media-core/shared-preview-job.ts';

export interface VerifiedProjectAssetMedia {
  asset: BatchAssetRow;
  source: BatchAssetSourceView;
  filePath: string;
  fingerprint: string;
  fileIdentity: ProjectAssetFileIdentity;
  media: VideoMediaProbe;
}

export interface ProjectAssetFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
}

export interface MaterializedAssetThumbnail {
  absolutePath: string;
  relativePath: string;
  fingerprint: string;
  mimeType: 'image/webp';
  sourceAbsolutePath: string;
  grant?: ManagedFileGrant;
  etagParts: string[];
}

// A probe describes bytes, not their location. Only populate this bounded cache
// after both full hashes and the final file identity checks have succeeded.
function verifiedProbes(): Map<string, VideoMediaProbe> {
  const key = Symbol.for('creative-studio.verified-project-media-probes');
  const globals = globalThis as Record<PropertyKey, unknown>;
  return (globals[key] ??= new Map<string, VideoMediaProbe>()) as Map<string, VideoMediaProbe>;
}


function storageRoot(): string {
  return path.join(dataRoot(), 'storage');
}

function assertRegularFile(filePath: string): fs.Stats {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('素材不是安全的普通文件');
  return stat;
}

export function projectAssetFileIdentity(stat: fs.Stats): ProjectAssetFileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

export function matchesProjectAssetFileIdentity(
  stat: fs.Stats,
  expected: ProjectAssetFileIdentity,
): boolean {
  const actual = projectAssetFileIdentity(stat);
  return actual.dev === expected.dev
    && actual.ino === expected.ino
    && actual.size === expected.size
    && actual.mtimeMs === expected.mtimeMs
    && (expected.ctimeMs === undefined || actual.ctimeMs === expected.ctimeMs);
}

export function assertProjectAssetFileIdentity(
  filePath: string,
  expected: ProjectAssetFileIdentity,
): void {
  if (!matchesProjectAssetFileIdentity(assertRegularFile(filePath), expected)) {
    throw new BatchDomainError('conflict', '素材文件在核验后发生变化,请重新登记素材');
  }
}

function assertVideoContainer(filePath: string, media: VideoMediaProbe): void {
  const extension = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_VIDEO_MIME_BY_EXTENSION[extension]) {
    throw new Error('仅支持 MP4、MOV、AVI、WebM 视频文件');
  }
  if (media.errorMessage || media.durationUs <= 0 || media.width <= 0 || media.height <= 0) {
    throw new Error('无法读取视频容器或媒体信息');
  }
  if (!isDetectedVideoContainerCompatible(filePath, media.format)) {
    throw new Error('视频内容与文件扩展名不一致');
  }
}

function markSourceHealth(
  db: Database.Database,
  source: BatchAssetSourceView,
  health: 'healthy' | 'offline' | 'changed',
): void {
  if (source.health !== health) {
    db.prepare(`UPDATE batch_asset_sources SET health = ? WHERE id = ?`).run(health, source.id);
  }
}

/**
 * 从项目素材库解析并重新核验一个来源。调用方不能传入路径；这里只读
 * projectId + assetId，重新检查来源健康、普通文件、完整内容指纹与容器。
 */
export async function resolveVerifiedProjectAssetMedia(
  db: Database.Database,
  projectId: string,
  assetId: string,
): Promise<VerifiedProjectAssetMedia> {
  const asset = getAsset(db, projectId, assetId);
  if (!asset) throw new BatchDomainError('not_found', '素材不存在');
  if (asset.status !== 'online') {
    throw new BatchDomainError(
      'conflict',
      asset.status === 'archived' ? '素材已归档' : '素材来源离线,请先重新同步或定位原片',
    );
  }

  const sources = listAssetSources(db, assetId);
  let sawChanged = false;
  let sawOffline = false;
  for (const source of sources) {
    let filePath: string;
    try {
      filePath = resolveSourceFilePath(source.locationJson);
      // linked 文件可以位于系统的符号链接目录（例如 macOS /var -> /private/var），
      // 受控 storage 来源的父级安全性已由 resolveSourceFilePath/resolveStoragePath
      // 核验；这里统一再核验最终路径本身不是符号链接。
      assertRegularFile(filePath);
    } catch {
      sawOffline = true;
      markSourceHealth(db, source, 'offline');
      continue;
    }

    let fingerprint: string;
    try {
      fingerprint = await computeFileSha256(filePath);
    } catch {
      sawOffline = true;
      markSourceHealth(db, source, 'offline');
      continue;
    }
    if (asset.contentFingerprint !== `sha256:${fingerprint}`) {
      sawChanged = true;
      markSourceHealth(db, source, 'changed');
      continue;
    }

    const probeKey = JSON.stringify([fingerprint, process.env.CREATIVE_STUDIO_FFPROBE, process.env.CREATIVE_STUDIO_FFMPEG]);
    const probes = verifiedProbes();
    let media: VideoMediaProbe;
    try {
      const cached = probes.get(probeKey);
      media = cached ? { ...cached } : await probeVideoMedia(filePath);
      if (asset.mediaKind === 'video') assertVideoContainer(filePath, media);
    } catch {
      sawChanged = true;
      markSourceHealth(db, source, 'changed');
      continue;
    }
    // FFprobe 读取期间文件仍可能变化；在最终 SHA-256 前后固定同一普通
    // 文件身份，并再次比对登记指纹，后续打开时还会用该身份复核 fd。
    let beforeFinalHash: fs.Stats;
    let finalFingerprint: string;
    let afterFinalHash: fs.Stats;
    try {
      beforeFinalHash = assertRegularFile(filePath);
      finalFingerprint = await computeFileSha256(filePath);
      afterFinalHash = assertRegularFile(filePath);
    } catch {
      sawOffline = true;
      markSourceHealth(db, source, 'offline');
      continue;
    }
    if (
      !matchesProjectAssetFileIdentity(afterFinalHash, projectAssetFileIdentity(beforeFinalHash))
      || asset.contentFingerprint !== `sha256:${finalFingerprint}`
    ) {
      sawChanged = true;
      markSourceHealth(db, source, 'changed');
      continue;
    }
    markSourceHealth(db, source, 'healthy');
    const finalAssetState = getAsset(db, projectId, assetId);
    if (finalAssetState?.status !== 'online') {
      throw new BatchDomainError('conflict', '素材在核验期间变为离线或归档');
    }

    probes.delete(probeKey);
    probes.set(probeKey, { ...media });
    if (probes.size > 256) probes.delete(probes.keys().next().value!);

    // 返回的内容指纹与文件身份是后续最终打开/发布必须再次匹配的边界。
    return {
      asset,
      source,
      filePath,
      fingerprint: finalFingerprint,
      fileIdentity: projectAssetFileIdentity(afterFinalHash),
      media,
    };
  }

  syncAssetStatusFromSources(db, assetId);
  if (sawChanged) {
    throw new BatchDomainError('conflict', '素材内容已变化,请重新登记素材');
  }
  if (sawOffline || sources.length === 0) {
    throw new BatchDomainError('conflict', '素材来源离线或不可读,请重新定位原片');
  }
  throw new BatchDomainError('conflict', '素材没有可用来源');
}

interface PreviewWitness {
  identityJson: string;
  media: VideoMediaProbe;
}
// Per-connection state cannot cross data roots or confuse equal source IDs in test DBs.
const previewWitnessKey = Symbol.for('creative-studio.batch-preview-witnesses');
function previewWitnesses(db: Database.Database): Map<string, PreviewWitness> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  const databases = (globals[previewWitnessKey] ??= new WeakMap()) as WeakMap<Database.Database, Map<string, PreviewWitness>>;
  let cache = databases.get(db);
  if (!cache) databases.set(db, cache = new Map());
  return cache;
}

function checkPreviewAbort(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

/** Preview-only health verification. Export/proxy callers keep the full-hash resolver above. */
export async function resolveVerifiedProjectAssetPreview(
  db: Database.Database,
  projectId: string,
  assetId: string,
  signal?: AbortSignal,
): Promise<VerifiedProjectAssetMedia & { grant?: ManagedFileGrant }> {
  checkPreviewAbort(signal);
  const asset = getAsset(db, projectId, assetId);
  if (!asset) throw new BatchDomainError('not_found', '素材不存在');
  if (asset.status !== 'online') throw new BatchDomainError('conflict',
    asset.status === 'archived' ? '素材已归档' : '素材来源离线,请先重新同步或定位原片');
  const cache = previewWitnesses(db);
  let changed = false;
  for (const source of listAssetSources(db, assetId)) {
    checkPreviewAbort(signal);
    const key = JSON.stringify([source.id, asset.contentFingerprint, source.locationJson,
      process.env.CREATIVE_STUDIO_FFPROBE, process.env.CREATIVE_STUDIO_FFMPEG]);
    let filePath: string;
    try {
      filePath = resolveSourceFilePath(source.locationJson);
      assertRegularFile(filePath);
    } catch {
      cache.delete(key);
      markSourceHealth(db, source, 'offline');
      continue;
    }
    // Reauthorize the original on EVERY read. Never authorize/register the cache copy.
    const grant = authorizeManagedFileRead(filePath) ?? undefined;
    const fingerprint = asset.contentFingerprint.replace(/^sha256:/, '');
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) throw new BatchDomainError('conflict', '素材内容指纹无效');
    const handle = await open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(() => null);
    if (!handle) {
      checkPreviewAbort(signal);
      cache.delete(key);
      markSourceHealth(db, source, 'offline');
      continue;
    }
    let result: (VerifiedProjectAssetMedia & { grant?: ManagedFileGrant }) | undefined;
    try {
      const stat = await handle.stat();
      checkPreviewAbort(signal);
      if (!stat.isFile()) throw new Error('素材不是普通文件');
      const previous = source.health === 'healthy' ? cache.get(key) : undefined;
      const verification = await verifyFileHandleFingerprint({ handle, stat,
        expectedSha256: fingerprint, identityJson: previous?.identityJson ?? null, signal });
      checkPreviewAbort(signal);
      if (!verification.verified || !verification.identityJson) throw new Error('素材内容已变化');
      // An invalid/absent witness must also recheck the container, even when a disk preview exists.
      const media = verification.digest === null && previous
        ? previous.media : await probeVideoMedia(filePath, { signal });
      if (asset.mediaKind === 'video') assertVideoContainer(filePath, media);
      checkPreviewAbort(signal);
      const finalStat = await handle.stat();
      checkPreviewAbort(signal);
      const witness = await readFileHandleWitness(handle, finalStat.size);
      checkPreviewAbort(signal);
      if (!fileIdentityMatches(finalStat, witness, verification.identityJson)) throw new Error('素材在核验期间发生变化');
      assertProjectAssetFileIdentity(filePath, projectAssetFileIdentity(finalStat));
      cache.delete(key);
      cache.set(key, { identityJson: verification.identityJson, media: { ...media } });
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
      markSourceHealth(db, source, 'healthy');
      result = { asset, source, filePath, fingerprint, media: { ...media },
        fileIdentity: projectAssetFileIdentity(finalStat), grant };
    } catch (error) {
      checkPreviewAbort(signal);
      // A cancelled reader says nothing about source health and must not evict
      // the valid witness another reader has just published for the same source.
      cache.delete(key);
      // Access failures must propagate, never become health-cache hits.
      if (error instanceof BatchDomainError && error.code === 'not_found') throw error;
      changed = true;
      markSourceHealth(db, source, 'changed');
    } finally {
      await handle.close();
    }
    if (result) {
      checkPreviewAbort(signal);
      // Access errors must stay outside the source-health catch, including revocation mid-I/O.
      if (getAsset(db, projectId, assetId)?.status !== 'online') {
        throw new BatchDomainError('conflict', '素材已离线或归档');
      }
      result.grant = authorizeManagedFileRead(filePath) ?? undefined;
      return result;
    }
  }
  checkPreviewAbort(signal);
  syncAssetStatusFromSources(db, assetId);
  throw new BatchDomainError('conflict', changed
    ? '素材内容已变化,请重新登记素材' : '素材来源离线或不可读,请重新定位原片');
}

/** Old projects fill the same shared disk pool lazily; warmups use this exact entry point. */
export async function materializeProjectAssetThumbnail(
  db: Database.Database,
  projectId: string,
  assetId: string,
  signal?: AbortSignal,
): Promise<MaterializedAssetThumbnail> {
  return runPreviewSourceOperation(async (signal) => {
    const source = await resolveVerifiedProjectAssetPreview(db, projectId, assetId, signal);
    const frame = source.asset.mediaKind === 'video'
      ? await materializePreviewVideoFrame({ storageRoot: storageRoot(), sourcePath: source.filePath,
          sourceFingerprint: source.fingerprint, frameBucket: videoPreviewFrameBucket(source.media.durationUs).bucket,
          maxEdge: 480, signal })
      : await materializeImageThumbnail({ storageRoot: storageRoot(), absolutePath: source.filePath,
          fingerprint: source.fingerprint }, signal);
    checkPreviewAbort(signal);
    // Verify again after extraction/cache I/O; a stale image cannot escape during a source change.
    const current = await resolveVerifiedProjectAssetPreview(db, projectId, assetId, signal);
    if (current.source.id !== source.source.id || current.filePath !== source.filePath || current.fingerprint !== source.fingerprint) {
      throw new BatchDomainError('conflict', '素材来源在缩略图生成期间变化');
    }
    return { ...frame, fingerprint: source.fingerprint, mimeType: 'image/webp',
      sourceAbsolutePath: source.filePath, grant: current.grant,
      etagParts: ['batch-thumbnail', source.fingerprint, frame.relativePath] };
  }, signal);
}

/** The original source remains the authority even when the strip is already cached. */
export async function materializeProjectAssetScrubStrip(
  db: Database.Database, projectId: string, assetId: string, signal?: AbortSignal,
): Promise<MaterializedAssetThumbnail> {
  return runPreviewSourceOperation(async (signal) => {
    const asset = getAsset(db, projectId, assetId);
    if (!asset || asset.mediaKind !== 'video') throw new BatchDomainError('not_found', '视频划屏预览不可用');
    const source = await resolveVerifiedProjectAssetPreview(db, projectId, assetId, signal);
    const frame = await materializeVideoScrubStrip({ storageRoot: storageRoot(), sourcePath: source.filePath,
      sourceFingerprint: source.fingerprint, durationUs: source.media.durationUs, signal });
    const current = await resolveVerifiedProjectAssetPreview(db, projectId, assetId, signal);
    if (current.source.id !== source.source.id || current.filePath !== source.filePath || current.fingerprint !== source.fingerprint) {
      throw new BatchDomainError('conflict', '素材来源在划屏预览生成期间变化');
    }
    return { ...frame, fingerprint: source.fingerprint, sourceAbsolutePath: source.filePath,
      grant: current.grant, etagParts: ['batch-scrub-strip-v1', source.fingerprint, frame.relativePath] };
  }, signal);
}

export function projectAssetMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.mov': return 'video/quicktime';
    case '.webm': return 'video/webm';
    case '.avi': return 'video/x-msvideo';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.png': return 'image/png';
    case '.webp': return 'image/webp';
    default: return 'video/mp4';
  }
}
