import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, type Stats } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { dataRoot } from '../data-root.ts';
import { probeVideoMedia, type VideoMediaProbe } from '../ffmpeg.ts';
import { describeAutoProxyMedia } from './proxy-media.ts';
import { scheduleAssetThumbnailWarmup } from './thumbnail-warmup.ts';
import { isVideoJobRejected } from '../media-core/video-job-rejection.ts';
import { assertNoStorageSymlink, resolveStoragePath, toStorageRelativePath } from '../media-core/storage-path.ts';
import { referenceManagedFile, registerManagedFile, requireAccessContext } from '../media-core/access-context.ts';
import { resolveVideoJobDisplayNames } from '../video-output-filenames.ts';
import {
  isDetectedVideoContainerCompatible,
  SUPPORTED_VIDEO_MIME_BY_EXTENSION,
} from '../video-file-format.ts';
import {
  createAsset,
  syncAssetStatusFromSources,
  type BatchAssetSourceKind,
} from './assets.ts';

export type BatchAssetSourceHealth = 'healthy' | 'offline' | 'changed';

/** 模块 4 产物来源的权威定位(可判别结构,不靠字段名猜测) */
export interface Module4SourceLocation {
  kind: 'module4';
  videoJobId: string;
  shotSetId: string;
  /** 分镜位身份(同源互斥键);自由素材无 shot,旧数据无此字段,均为 null */
  shotId: string | null;
  /** 相对 storageRoot 的受控产物路径(与 video_jobs.localVideoPath 一致) */
  relativePath: string;
}

/** 项目托管副本来源的权威定位:相对 dataRoot() 的受控路径 */
export interface ManagedSourceLocation {
  kind: 'managed';
  /** 相对 dataRoot() 的受控路径 */
  relativePath: string;
}

/** 用户原文件链接来源的权威定位:用户文件绝对路径 */
export interface LinkedSourceLocation {
  kind: 'linked';
  /** 用户文件绝对路径(项目永不删除、移动、改写该文件) */
  absolutePath: string;
}

export type BatchAssetSourceLocation = Module4SourceLocation | ManagedSourceLocation | LinkedSourceLocation;

export interface BatchAssetSourceRow {
  id: string;
  assetId: string;
  sourceKind: BatchAssetSourceKind;
  locationJson: string;
  health: BatchAssetSourceHealth;
  lastVerifiedIdentityJson: string | null;
  createdAt: string;
}

/** 来源视图:locationJson 已解析为可判别结构 */
export interface BatchAssetSourceView {
  id: string;
  assetId: string;
  sourceKind: BatchAssetSourceKind;
  locationJson: BatchAssetSourceLocation;
  health: BatchAssetSourceHealth;
  /** 最近一次完整核验时的文件身份 JSON(dev/ino/size/mtimeMs);未核验过为 null */
  lastVerifiedIdentityJson: string | null;
  createdAt: string;
}

export interface FileStatIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** 把文件身份序列化为可持久化的 JSON 字符串。 */
export function statIdentityJson(stat: Stats): string {
  return JSON.stringify({
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  });
}

export function parseStatIdentityJson(value: string | null): FileStatIdentity | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.dev !== 'number' || typeof record.ino !== 'number'
      || typeof record.size !== 'number' || typeof record.mtimeMs !== 'number'
    ) return null;
    return { dev: record.dev, ino: record.ino, size: record.size, mtimeMs: record.mtimeMs };
  } catch {
    return null;
  }
}

/** 当前文件 stat 是否与持久化的核验身份一致(快速路径的核心判定)。 */
export function statMatchesIdentityJson(stat: Stats, identityJson: string | null): boolean {
  const expected = parseStatIdentityJson(identityJson);
  if (!expected) return false;
  return stat.dev === expected.dev
    && stat.ino === expected.ino
    && stat.size === expected.size
    && stat.mtimeMs === expected.mtimeMs;
}

function nowIso(now?: () => Date): string {
  return (now ?? (() => new Date()))().toISOString();
}

export function storageRootOf(): string {
  return path.join(dataRoot(), 'storage');
}

function managedRelativeDirectory(projectId: string): string {
  return path.join('storage', 'batch-media', projectId);
}

/** 完整内容核验:顺序读取整个文件计算 SHA-256(V1 的正确性基准)。 */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk as Buffer));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

/** 校验文件扩展名、普通文件属性和真实视频容器。 */
async function inspectVideoFile(filePath: string): Promise<VideoMediaProbe> {
  if (!SUPPORTED_VIDEO_MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()]) {
    throw new Error('仅支持 MP4、MOV、AVI、WebM 视频文件');
  }
  if (!existsSync(filePath)) {
    throw new Error('文件不存在');
  }
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('文件不是安全的普通文件');
  }
  const media = await probeVideoMedia(filePath);
  if (media.errorMessage || media.durationUs <= 0 || media.width <= 0 || media.height <= 0) {
    throw new Error('无法读取视频容器或媒体信息');
  }
  if (!isDetectedVideoContainerCompatible(filePath, media.format)) {
    throw new Error('视频内容与文件扩展名不一致');
  }
  return media;
}

/** 素材库路径安全:防 `..`、越界与符号链接(与单条混剪共用同一套规则) */
function resolveSafeDataRootPath(relativePath: string): string {
  const resolved = resolveStoragePath(dataRoot(), relativePath);
  assertNoStorageSymlink(dataRoot(), relativePath);
  return resolved;
}

function resolveSafeStoragePath(relativeOrAbsolute: string): string {
  const storageRoot = storageRootOf();
  const resolved = resolveStoragePath(storageRoot, relativeOrAbsolute, { allowAbsolute: true });
  assertNoStorageSymlink(storageRoot, relativeOrAbsolute, { allowAbsolute: true });
  return resolved;
}

/** 把来源位置解析成文件系统绝对路径(按可判别 kind,不猜测) */
export function resolveSourceFilePath(location: BatchAssetSourceLocation): string {
  switch (location.kind) {
    case 'module4':
      return resolveSafeStoragePath(location.relativePath);
    case 'managed':
      return resolveSafeDataRootPath(location.relativePath);
    case 'linked':
      return location.absolutePath;
  }
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** 兼容已发布 v10（没有 kind 字段）的来源位置，并输出当前判别结构。 */
function parseSourceLocation(sourceKind: BatchAssetSourceKind, locationJson: string): BatchAssetSourceLocation {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(locationJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // 损坏位置会归一为空路径，并在健康核验时标记 offline。
  }
  if (sourceKind === 'module4') {
    return {
      kind: 'module4',
      videoJobId: stringField(raw.videoJobId) ?? '',
      shotSetId: stringField(raw.shotSetId) ?? '',
      shotId: stringField(raw.shotId),
      relativePath: stringField(raw.relativePath) ?? '',
    };
  }
  if (sourceKind === 'managed') {
    const relativePath = stringField(raw.relativePath) ?? '';
    // v10 的 managedRoot 由调用方传入，但正式约定是 dataRoot()/storage/batch-media；
    // 当时只保存了相对该根的 projectId/filename。带 kind 的新数据则已经保存
    // 相对 dataRoot() 的完整路径，不能再次补前缀。
    return {
      kind: 'managed',
      relativePath: raw.kind === 'managed'
        ? relativePath
        : path.join('storage', 'batch-media', relativePath),
    };
  }
  return { kind: 'linked', absolutePath: stringField(raw.absolutePath) ?? '' };
}

function sourceLocationKey(location: BatchAssetSourceLocation): string {
  if (location.kind === 'module4') return `module4:${location.videoJobId}`;
  if (location.kind === 'managed') return `managed:${path.normalize(location.relativePath)}`;
  return `linked:${path.resolve(location.absolutePath)}`;
}

function insertSource(
  db: Database.Database,
  assetId: string,
  sourceKind: BatchAssetSourceKind,
  location: BatchAssetSourceLocation,
  createdAt: string,
): void {
  const locationJson = JSON.stringify(location);
  const existing = db.prepare(`
    SELECT id FROM batch_asset_sources WHERE assetId = ? AND sourceKind = ? AND locationJson = ?
  `).get(assetId, sourceKind, locationJson) as { id: string } | undefined;
  if (existing) {
    return;
  }
  const legacyMatch = (db.prepare(`
    SELECT id, locationJson FROM batch_asset_sources WHERE assetId = ? AND sourceKind = ?
  `).all(assetId, sourceKind) as Array<{ id: string; locationJson: string }>).find((row) => (
    sourceLocationKey(parseSourceLocation(sourceKind, row.locationJson)) === sourceLocationKey(location)
  ));
  if (legacyMatch) {
    db.prepare(`
      UPDATE batch_asset_sources SET locationJson = ?, health = 'healthy' WHERE id = ?
    `).run(locationJson, legacyMatch.id);
    return;
  }
  db.prepare(`
    INSERT INTO batch_asset_sources (id, assetId, sourceKind, locationJson, health, createdAt)
    VALUES (?, ?, ?, ?, 'healthy', ?)
  `).run(randomUUID(), assetId, sourceKind, locationJson, createdAt);
}

/**
 * 按内容指纹复用素材身份并追加来源。同项目同指纹只建一份素材;
 * 重复来源(相同 kind + 位置)幂等返回,不新增行、不触发 UNIQUE 冲突。
 */
function resolveAssetId(
  db: Database.Database,
  projectId: string,
  sourceKind: BatchAssetSourceKind,
  location: BatchAssetSourceLocation,
  /** 完整 SHA-256(hex),由调用方在事务外计算 */
  fingerprint: string,
  mediaJson: unknown,
  createdAt: string,
): string {
  return db.transaction(() => {
    const assetId = createAsset(db, {
      projectId,
      sourceKind,
      locationJson: location,
      contentFingerprint: `sha256:${fingerprint}`,
      mediaKind: 'video',
      mediaJson,
      now: () => new Date(createdAt),
    });
    const access = requireAccessContext();
    if (access.kind === 'team') {
      const absolutePath = resolveSourceFilePath(location);
      if (sourceKind === 'module4') {
        referenceManagedFile(absolutePath, { resourceType: 'batch_asset', resourceId: assetId, role: 'input' });
      } else {
        registerManagedFile({
          absolutePath,
          mimeType: SUPPORTED_VIDEO_MIME_BY_EXTENSION[path.extname(absolutePath).toLowerCase()] ?? 'application/octet-stream',
          references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }],
        });
      }
    }
    insertSource(db, assetId, sourceKind, location, createdAt);
    if (mediaJson && typeof mediaJson === 'object' && 'role' in mediaJson && (mediaJson as Record<string, unknown>).role) {
      const role = (mediaJson as Record<string, unknown>).role;
      db.prepare(`
        UPDATE batch_assets
        SET mediaJson = json_set(mediaJson, '$.role', ?)
        WHERE id = ? AND (json_extract(mediaJson, '$.role') IS NULL OR json_extract(mediaJson, '$.role') != ?)
      `).run(role, assetId, role);
    }
    return assetId;
  }).immediate();
}

interface Module4VideoJobRow {
  id: string;
  projectId: string;
  shotSetId: string | null;
  shotId: string | null;
  status: string;
  localVideoPath: string | null;
  filename: string | null;
}

export interface Module4SourceIndexEntry {
  sourceId: string;
  assetId: string;
  locationJson: string;
  health: string;
  lastVerifiedIdentityJson: string | null;
  projectId: string;
  status: string;
}

/**
 * 按项目一次建立 module4 来源索引（videoJobId → 已登记来源）。
 * 准备区逐条登记 40 个视频任务时复用这份索引，避免每个任务都全表扫描
 * batch_asset_sources；其他项目的来源不会进入当前项目索引。
 */
export function createModule4SourceIndex(
  db: Database.Database,
  projectId: string,
): Map<string, Module4SourceIndexEntry> {
  const rows = db.prepare(`
    SELECT s.id AS sourceId, s.assetId, s.locationJson, s.health,
           s.lastVerifiedIdentityJson, a.projectId, a.status
    FROM batch_asset_sources s
    JOIN batch_assets a ON a.id = s.assetId
    WHERE s.sourceKind = 'module4' AND a.projectId = ?
    ORDER BY s.createdAt, s.id
  `).all(projectId) as Module4SourceIndexEntry[];
  const index = new Map<string, Module4SourceIndexEntry>();
  for (const row of rows) {
    const location = parseSourceLocation('module4', row.locationJson);
    if (location.kind !== 'module4' || !location.videoJobId || index.has(location.videoJobId)) continue;
    index.set(location.videoJobId, row);
  }
  return index;
}

/**
 * 登记第 4 步成功视频为项目素材(模块 4 Adapter)。
 * 只信任数据库记录:videoJobId 必须存在、属于该项目、处于成功状态;
 * shotSetId、产物路径全部以记录为准,不允许调用方伪造或跨项目/跨分镜组。
 * 只引用现有产物文件,不复制、不移动、不越权删除模块 4 文件。
 */
export async function registerModule4Video(
  db: Database.Database,
  input: { videoJobId: string; sourceIndex?: Map<string, Module4SourceIndexEntry> },
): Promise<{ assetId: string; projectId: string }> {
  const row = db.prepare(`
    SELECT id, projectId, shotSetId, shotId, status, localVideoPath, filename
    FROM video_jobs WHERE id = ?
  `).get(input.videoJobId) as Module4VideoJobRow | undefined;
  if (!row) {
    throw new Error('视频任务不存在');
  }
  if (row.status !== 'succeeded') {
    throw new Error('视频任务尚未成功,不能登记为素材');
  }
  if (isVideoJobRejected(db, row.id)) {
    throw new Error('视频任务已剔除,不能登记为素材');
  }
  if (!row.localVideoPath) {
    throw new Error('视频任务没有产物文件');
  }
  if (!row.shotSetId) {
    throw new Error('视频任务没有分镜组归属');
  }
  const shotSet = db.prepare(`
    SELECT 1 FROM shot_sets WHERE id = ? AND projectId = ?
  `).get(row.shotSetId, row.projectId);
  if (!shotSet) {
    throw new Error('视频任务的分镜组不属于当前项目');
  }

  // P0-a 快速路径:同一视频任务已登记过 module4 来源,且来源仍健康、文件身份
  // 与最近一次完整核验一致时直接复用既有素材身份,跳过 ffprobe 与全量哈希。
  // 身份缺失/变化、来源健康异常都会落到下方的完整核验,行为与升级前一致。
  const existing = input.sourceIndex
    ? input.sourceIndex.get(row.id)
    : (db.prepare(`
        SELECT s.id AS sourceId, s.assetId, s.locationJson, s.health,
               s.lastVerifiedIdentityJson, a.projectId, a.status
        FROM batch_asset_sources s
        JOIN batch_assets a ON a.id = s.assetId
        WHERE s.sourceKind = 'module4' AND a.projectId = ?
        ORDER BY s.createdAt, s.id
      `).all(row.projectId) as Module4SourceIndexEntry[]).find((entry) => {
        const location = parseSourceLocation('module4', entry.locationJson);
        return location.kind === 'module4' && location.videoJobId === row.id;
      });
  if (existing && existing.projectId === row.projectId && existing.status === 'online' && existing.health === 'healthy') {
    try {
      const filePath = resolveSourceFilePath(parseSourceLocation('module4', existing.locationJson));
      const stat = lstatSync(filePath);
      if (stat.isFile() && !stat.isSymbolicLink() && statMatchesIdentityJson(stat, existing.lastVerifiedIdentityJson)) {
        return { assetId: existing.assetId, projectId: row.projectId };
      }
    } catch {
      // 文件缺失或不可读:不命中快速路径,走完整核验(会如实报登记失败)。
    }
  }

  const absolutePath = resolveSafeStoragePath(row.localVideoPath);
  const media = await inspectVideoFile(absolutePath);
  const createdAt = nowIso();
  const fingerprint = await computeFileSha256(absolutePath);
  const location: Module4SourceLocation = {
    kind: 'module4',
    videoJobId: row.id,
    shotSetId: row.shotSetId,
    shotId: row.shotId ?? null,
    relativePath: toStorageRelativePath(storageRootOf(), absolutePath),
  };
  const role: 'opening' | 'body' = (() => {
    if (!row.shotId) return 'body';
    try {
      const shot = db.prepare(`SELECT indexNum FROM shots WHERE id = ?`).get(row.shotId) as { indexNum: number } | undefined;
      return shot && shot.indexNum === 1 ? 'opening' : 'body';
    } catch {
      return 'body';
    }
  })();
  const assetId = resolveAssetId(db, row.projectId, 'module4', location, fingerprint, {
    autoProxyMedia: describeAutoProxyMedia(absolutePath, media),
    durationSec: media.durationUs / 1_000_000,
    filename: row.filename ?? row.id,
    width: media.width,
    height: media.height,
    format: media.format ?? '',
    role,
  }, createdAt);
  scheduleAssetThumbnailWarmup(db, row.projectId, assetId);
  // 记录本次核验的文件身份,供后续 prepare 快速路径跳过重复 ffprobe 与哈希。
  try {
    const stat = lstatSync(absolutePath);
    db.prepare(`
      UPDATE batch_asset_sources SET lastVerifiedIdentityJson = ?
      WHERE assetId = ? AND sourceKind = 'module4' AND locationJson = ?
    `).run(statIdentityJson(stat), assetId, JSON.stringify(location));
  } catch {
    // 身份记录失败不阻塞登记本身;后续核验会回退到完整路径。
  }
  return { assetId, projectId: row.projectId };
}

/**
 * 登记用户原文件位置为链接来源(链接 Adapter)。
 * 素材身份是内容指纹;用户原文件永远只被引用,任何项目操作都不删除它。
 */
export async function registerLinkedSource(
  db: Database.Database,
  projectId: string,
  input: {
    filePath: string;
    displayName?: string;
    role?: 'opening' | 'body';
    now?: () => Date;
  },
): Promise<string> {
  const media = await inspectVideoFile(input.filePath);
  const createdAt = nowIso(input.now);
  const fingerprint = await computeFileSha256(input.filePath);
  const location: LinkedSourceLocation = {
    kind: 'linked',
    absolutePath: path.resolve(input.filePath),
  };
  const assetId = resolveAssetId(db, projectId, 'linked', location, fingerprint, {
    autoProxyMedia: describeAutoProxyMedia(input.filePath, media),
    displayName: input.displayName ?? path.basename(input.filePath),
    durationSec: media.durationUs / 1_000_000,
    width: media.width,
    height: media.height,
    format: media.format ?? '',
    ...(input.role ? { role: input.role } : {}),
  }, createdAt);
  scheduleAssetThumbnailWarmup(db, projectId, assetId);
  return assetId;
}

/**
 * 把用户选择的文件安全复制进项目数据根作为托管副本(托管 Adapter)。
 * 托管目录由 dataRoot() 推导,数据库保存相对 dataRoot() 的受控路径;
 * 源文件不动。目标已存在时重新核验完整 SHA-256,内容不一致禁止复用。
 */
export async function registerManagedCopy(
  db: Database.Database,
  projectId: string,
  input: {
    sourcePath: string;
    warmupSignal?: AbortSignal;
    /** 供批量素材区展示;不参与素材身份计算。 */
    displayName?: string;
    role?: 'opening' | 'body';
    now?: () => Date;
  },
): Promise<string> {
  const media = await inspectVideoFile(input.sourcePath);
  const createdAt = nowIso(input.now);
  const fingerprint = await computeFileSha256(input.sourcePath);
  const extension = path.extname(input.sourcePath).toLowerCase();
  const relativePath = path.join(managedRelativeDirectory(projectId), `${fingerprint}${extension}`);
  const targetPath = resolveSafeDataRootPath(relativePath);
  if (existsSync(targetPath)) {
    // 目标已存在:重新核验完整 SHA-256,内容不一致不能静默复用
    const existingFingerprint = await computeFileSha256(targetPath);
    if (existingFingerprint !== fingerprint) {
      throw new Error('托管目标已存在但内容不一致,拒绝复用');
    }
  } else {
    const { mkdir, copyFile } = await import('node:fs/promises');
    await mkdir(path.dirname(targetPath), { recursive: true });
    await copyFile(input.sourcePath, targetPath);
  }
  const location: ManagedSourceLocation = { kind: 'managed', relativePath };
  const displayName = input.displayName?.trim() || path.basename(input.sourcePath);
  const assetId = resolveAssetId(db, projectId, 'managed', location, fingerprint, {
    autoProxyMedia: describeAutoProxyMedia(targetPath, media),
    displayName,
    filename: displayName,
    durationSec: media.durationUs / 1_000_000,
    width: media.width,
    height: media.height,
    format: media.format ?? '',
    ...(input.role ? { role: input.role } : {}),
  }, createdAt);
  scheduleAssetThumbnailWarmup(db, projectId, assetId, input.warmupSignal);
  return assetId;
}

function sourceRowView(row: BatchAssetSourceRow): BatchAssetSourceView {
  return {
    id: row.id,
    assetId: row.assetId,
    sourceKind: row.sourceKind,
    locationJson: parseSourceLocation(row.sourceKind, row.locationJson),
    health: row.health,
    lastVerifiedIdentityJson: row.lastVerifiedIdentityJson ?? null,
    createdAt: row.createdAt,
  };
}

export function listAssetSources(db: Database.Database, assetId: string): BatchAssetSourceView[] {
  return listAssetSourcesForAssets(db, [assetId]).get(assetId) ?? [];
}

/** 一次取回一批素材的来源，准备区不再逐条查询。 */
export function listAssetSourcesForAssets(
  db: Database.Database,
  assetIds: readonly string[],
): Map<string, BatchAssetSourceView[]> {
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  const result = new Map<string, BatchAssetSourceView[]>();
  for (const id of ids) result.set(id, []);
  if (ids.length === 0) return result;
  const rows = db.prepare(`
    SELECT * FROM batch_asset_sources
    WHERE assetId IN (${ids.map(() => '?').join(', ')})
    ORDER BY createdAt, id
  `).all(...ids) as BatchAssetSourceRow[];
  for (const row of rows) {
    result.get(row.assetId)?.push(sourceRowView(row));
  }
  return result;
}

/**
 * 批量素材目录的友好展示名（D5）：按 module4 来源反查视频任务，用与视频
 * 生成 API、Mixcut context 相同的 helper 解析（持久化优先，旧行确定性派生）。
 * 只做读取，不改写 batch_assets.mediaJson，也不影响素材身份（内容指纹）。
 */
export function resolveModule4AssetDisplayNames(
  db: Database.Database,
  assetIds: Array<string>,
): Map<string, string> {
  const result = new Map<string, string>();
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT assetId, locationJson FROM batch_asset_sources
    WHERE sourceKind = 'module4' AND assetId IN (${placeholders})
    ORDER BY createdAt, id
  `).all(...ids) as Array<{ assetId: string; locationJson: string }>;
  const assetIdByVideoJobId = new Map<string, string>();
  const videoJobIds: string[] = [];
  for (const row of rows) {
    const location = parseSourceLocation('module4', row.locationJson);
    if (location.kind !== 'module4' || !location.videoJobId) continue;
    if (!assetIdByVideoJobId.has(location.videoJobId)) {
      assetIdByVideoJobId.set(location.videoJobId, row.assetId);
      videoJobIds.push(location.videoJobId);
    }
  }
  const displayNames = resolveVideoJobDisplayNames(db, videoJobIds);
  for (const [videoJobId, displayName] of displayNames) {
    const assetId = assetIdByVideoJobId.get(videoJobId);
    if (assetId) result.set(assetId, displayName);
  }
  return result;
}

/**
 * 批量素材的同源键（shotId）：按 module4 来源反查素材所属分镜位。
 * 只做读取；linked/managed 来源与自由素材（无 shot）不出现在结果里，
 * 调用方据此把素材归到 `shot:<shotId>` 同源组，缺失时回落素材自身一组。
 *
 * 以 video_jobs 权威表为准，而不是 locationJson 里的 shotId 快照：
 * 升级前登记的旧来源行没有 shotId 快照，但 videoJobId 始终在，
 * 反查权威表让存量素材无需重新登记即可获得同源键。
 */
export function resolveModule4AssetShotIds(
  db: Database.Database,
  assetIds: Array<string>,
): Map<string, string> {
  const result = new Map<string, string>();
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT assetId, locationJson FROM batch_asset_sources
    WHERE sourceKind = 'module4' AND assetId IN (${placeholders})
    ORDER BY createdAt, id
  `).all(...ids) as Array<{ assetId: string; locationJson: string }>;
  const videoJobIdByAssetId = new Map<string, string>();
  for (const row of rows) {
    if (videoJobIdByAssetId.has(row.assetId)) continue;
    const location = parseSourceLocation('module4', row.locationJson);
    if (location.kind !== 'module4' || !location.videoJobId) continue;
    videoJobIdByAssetId.set(row.assetId, location.videoJobId);
  }
  const videoJobIds = [...new Set(videoJobIdByAssetId.values())];
  if (videoJobIds.length === 0) return result;
  const jobPlaceholders = videoJobIds.map(() => '?').join(', ');
  const jobRows = db.prepare(`
    SELECT id, shotId FROM video_jobs WHERE id IN (${jobPlaceholders})
  `).all(...videoJobIds) as Array<{ id: string; shotId: string | null }>;
  const shotIdByVideoJobId = new Map(
    jobRows.filter((row) => row.shotId).map((row) => [row.id, row.shotId as string]),
  );
  for (const [assetId, videoJobId] of videoJobIdByAssetId) {
    const shotId = shotIdByVideoJobId.get(videoJobId);
    if (shotId) result.set(assetId, shotId);
  }
  return result;
}

/**
 * 分镜组是一次生成的容器，跨组的 shotId 不同也可能来自同一张原图。
 * 以 shots.sourceImageId 归组（不是 video_jobs.sourceImageId 的生成候选图）；
 * 来源分镜已删除时保留 shot 级避让，自由素材与外部素材仍各自独立。
 */
export function resolveModule4AssetGroupKeys(
  db: Database.Database,
  assetIds: string[],
): Map<string, string> {
  const shotIds = resolveModule4AssetShotIds(db, assetIds);
  const result = new Map([...shotIds].map(([assetId, shotId]) => [assetId, `shot:${shotId}`]));
  if (shotIds.size === 0) return result;
  const ids = [...new Set(shotIds.values())];
  const rows = db.prepare(`
    SELECT s.id, s.sourceImageId, ss.projectId FROM shots s
    JOIN shot_sets ss ON ss.id = s.shotSetId
    WHERE s.id IN (${ids.map(() => '?').join(', ')})
  `).all(...ids) as Array<{ id: string; sourceImageId: string | null; projectId: string }>;
  const keyByShotId = new Map(rows.filter((row) => row.sourceImageId)
    .map((row) => [row.id, `image:${row.projectId}:${row.sourceImageId}`]));
  for (const [assetId, shotId] of shotIds) {
    const key = keyByShotId.get(shotId);
    if (key) result.set(assetId, key);
  }
  return result;
}

/**
 * A historical batch asset remains in the database and keeps its files, but a
 * rejected module-4 source must not enter a new batch or be returned as a
 * current input. If the same content has a managed/linked source, that source
 * is still a valid way to use the asset.
 */
export function isBatchAssetEligible(
  db: Database.Database,
  assetId: string,
  sources: readonly BatchAssetSourceView[] = listAssetSources(db, assetId),
): boolean {
  if (sources.length === 0) return true;
  return sources.some((source) => {
    if (source.sourceKind !== 'module4') return true;
    if (source.locationJson.kind !== 'module4') return false;
    if (!source.locationJson.videoJobId || !source.locationJson.shotSetId || !source.locationJson.relativePath) return false;
    return !isVideoJobRejected(db, source.locationJson.videoJobId);
  });
}

/** 持久化某来源最近一次完整核验时的文件身份。 */
function persistSourceIdentity(db: Database.Database, sourceId: string, stat: Stats): void {
  db.prepare(`
    UPDATE batch_asset_sources SET lastVerifiedIdentityJson = ? WHERE id = ?
  `).run(statIdentityJson(stat), sourceId);
}

/**
 * 核验素材各来源的健康状态并聚合主素材可用状态:
 * 文件不存在标记 offline;内容与登记指纹不一致标记 changed(禁止冒充旧素材);
 * 至少一个来源 healthy 时素材可用,全部离线/变化时素材不可用。
 *
 * 快速路径:来源记录了最近一次完整核验的文件身份,且当前 stat(dev/ino/
 * size/mtimeMs)与之完全一致时,信任上次核验结论,不再完整读盘计算 SHA-256;
 * 身份缺失或不一致(文件被替换、改写过)才重新完整核验并刷新身份记录。
 */
export async function verifyAssetSources(db: Database.Database, assetId: string): Promise<void> {
  await verifyAssetSourcesBatch(db, [assetId]);
}

/**
 * 批量核验素材来源。准备区一次取回全部来源与素材指纹，避免 40 条视频
 * 各自重复查询 batch_asset_sources / batch_assets。返回更新后的来源视图，
 * 供同一轮准备区直接组装展示数据。
 */
export async function verifyAssetSourcesBatch(
  db: Database.Database,
  assetIds: readonly string[],
): Promise<Map<string, BatchAssetSourceView[]>> {
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  const result = new Map<string, BatchAssetSourceView[]>();
  for (const id of ids) result.set(id, []);
  if (ids.length === 0) return result;
  const rows = db.prepare(`
    SELECT s.*, a.contentFingerprint AS assetFingerprint
    FROM batch_asset_sources s
    JOIN batch_assets a ON a.id = s.assetId
    WHERE s.assetId IN (${ids.map(() => '?').join(', ')})
    ORDER BY s.createdAt, s.id
  `).all(...ids) as Array<BatchAssetSourceRow & { assetFingerprint: string }>;
  const byAsset = new Map<string, Array<BatchAssetSourceRow & { assetFingerprint: string }>>();
  for (const row of rows) {
    const list = byAsset.get(row.assetId) ?? [];
    list.push(row);
    byAsset.set(row.assetId, list);
  }
  for (const assetId of ids) {
    const views: BatchAssetSourceView[] = [];
    for (const row of byAsset.get(assetId) ?? []) {
      let health: BatchAssetSourceHealth = row.health;
      try {
        const filePath = resolveSourceFilePath(parseSourceLocation(row.sourceKind, row.locationJson));
        if (filePath && existsSync(filePath)) {
          const stat = lstatSync(filePath);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            if (statMatchesIdentityJson(stat, row.lastVerifiedIdentityJson)) {
              views.push(sourceRowView(row));
              continue;
            }
            const fingerprint = await computeFileSha256(filePath);
            health = row.assetFingerprint === `sha256:${fingerprint}` ? 'healthy' : 'changed';
            persistSourceIdentity(db, row.id, stat);
          } else {
            health = 'offline';
          }
        } else {
          health = 'offline';
        }
      } catch {
        health = 'offline';
      }
      if (health !== row.health) {
        db.prepare(`UPDATE batch_asset_sources SET health = ? WHERE id = ?`).run(health, row.id);
      }
      views.push({
        id: row.id,
        assetId: row.assetId,
        sourceKind: row.sourceKind,
        locationJson: parseSourceLocation(row.sourceKind, row.locationJson),
        health,
        lastVerifiedIdentityJson: row.lastVerifiedIdentityJson ?? null,
        createdAt: row.createdAt,
      });
    }
    syncAssetStatusFromSources(db, assetId, undefined, views.map(({ health }) => health));
    result.set(assetId, views);
  }
  return result;
}

/**
 * 重新定位用户原文件(链接 Adapter)。
 * 必须用完整 SHA-256 核验新文件:内容相同才更新来源位置并恢复 healthy;
 * 内容不同拒绝替换(只能作为新素材登记)。
 */
export async function relocateLinkedSource(
  db: Database.Database,
  projectId: string,
  assetId: string,
  input: {
    sourceId: string;
    newFilePath: string;
    now?: () => Date;
  },
): Promise<void> {
  const asset = db.prepare(`
    SELECT contentFingerprint FROM batch_assets WHERE id = ? AND projectId = ?
  `).get(assetId, projectId) as { contentFingerprint: string } | undefined;
  if (!asset) {
    throw new Error('素材不存在');
  }
  const source = db.prepare(`
    SELECT s.id
    FROM batch_asset_sources s
    JOIN batch_assets a ON a.id = s.assetId
    WHERE s.id = ? AND s.assetId = ? AND s.sourceKind = 'linked' AND a.projectId = ?
  `).get(input.sourceId, assetId, projectId) as { id: string } | undefined;
  if (!source) {
    throw new Error('链接来源不存在或不属于该素材');
  }
  await inspectVideoFile(input.newFilePath);
  const fingerprint = await computeFileSha256(input.newFilePath);
  if (asset.contentFingerprint !== `sha256:${fingerprint}`) {
    throw new Error('新位置文件内容与素材不一致,不能静默替换;如需使用新内容请登记为新素材');
  }
  const location: LinkedSourceLocation = {
    kind: 'linked',
    absolutePath: path.resolve(input.newFilePath),
  };
  const locationJson = JSON.stringify(location);
  db.transaction(() => {
    const duplicate = db.prepare(`
      SELECT id FROM batch_asset_sources
      WHERE assetId = ? AND sourceKind = 'linked' AND locationJson = ? AND id <> ?
    `).get(assetId, locationJson, source.id) as { id: string } | undefined;
    if (duplicate) {
      db.prepare(`DELETE FROM batch_asset_sources WHERE id = ?`).run(source.id);
    } else {
      db.prepare(`
        UPDATE batch_asset_sources SET locationJson = ?, health = 'healthy' WHERE id = ?
      `).run(locationJson, source.id);
    }
  }).immediate();
  syncAssetStatusFromSources(db, assetId, input.now);
}
