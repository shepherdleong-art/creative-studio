import { withProductionCodes } from '../media-core/production-codes.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FinalEditError } from './errors.ts';
import { previewExportBaseName } from './export-identity.ts';
import { assertSafeExportDirName } from '../project-export-dir.ts';
import { assertNoStorageSymlink } from './storage-path.ts';
import type { ExportIdentity } from './types.ts';

export interface ReservedPath {
  absolutePath: string;
  relativePath: string;
  filename: string;
}

export interface ReservedProjectExportTarget {
  videoRelativePath: string;
  coverRelativePath: string;
  reservationRelativePath: string;
  videoFilename: string;
  coverFilename: string;
  displayDirectory: string;
}

/** 单条下载与整组 ZIP 共用发布时的文件名。旧任务没有文件名时仍按任务 ID 区分。 */
export function finalEditDownloadFilename(kind: 'video' | 'cover', jobId: string, filename?: string): string {
  if (typeof filename === 'string' && filename.trim() && path.win32.basename(filename) === filename && filename !== '.' && filename !== '..') {
    return filename;
  }
  return kind === 'video' ? `final-edit-${jobId}.mp4` : `final-edit-cover-${jobId}.jpg`;
}

function assertSafeProjectId(projectId: string): void {
  if (!projectId || !/^[A-Za-z0-9._-]+$/.test(projectId) || projectId === '.' || projectId === '..') {
    throw new FinalEditError('unsafe_path', '项目标识不能用于导出路径');
  }
}

function normalizeExtension(extension: string): string {
  if (!/^\.[A-Za-z0-9]{1,10}$/.test(extension)) {
    throw new FinalEditError('unsafe_path', '导出文件扩展名无效');
  }
  return extension.toLowerCase();
}

function storagePath(storageRoot: string, relativePath: string): string {
  try {
    return assertNoStorageSymlink(storageRoot, relativePath);
  } catch {
    throw new FinalEditError('unsafe_path', '导出路径不在 storage 内');
  }
}

export function buildExportBaseName(identity: ExportIdentity): string {
  // 生产身份冻结后直接使用其基础名（无「成片-」前缀）；旧任务快照缺省时回退旧命名。
  if (identity.baseName) return withProductionCodes(identity.baseName, identity.productionCodes);
  if (!identity.productCode.trim()) throw new FinalEditError('product_code_required', '请先填写商品编码');
  const baseName = previewExportBaseName(identity.productCode, identity.taskDate);
  if (!baseName) {
    if (!/^\d{8}$/.test(identity.taskDate)) throw new FinalEditError('invalid_task_date', '任务日期格式无效');
    throw new FinalEditError('product_code_required', '请先填写商品编码');
  }
  return withProductionCodes(baseName, identity.productionCodes);
}

/** 生产身份基础名统一入口：优先冻结身份 baseName，否则回退旧 `成片-<型号>-<YYYYMMDD>`。 */
export function previewExportIdentityBaseName(identity: ExportIdentity): string | null {
  if (identity.baseName) return withProductionCodes(identity.baseName, identity.productionCodes);
  const base = previewExportBaseName(identity.productCode, identity.taskDate);
  return base ? withProductionCodes(base, identity.productionCodes) : null;
}

export function reserveExportPath(storageRoot: string, identity: ExportIdentity, extension: string): ReservedPath {
  assertSafeProjectId(identity.projectId);
  assertSafeExportDirName(identity.exportDirName || identity.projectId);
  const normalizedExtension = normalizeExtension(extension);
  const resolvedStorageRoot = path.resolve(storageRoot);
  const exportDir = path.resolve(resolvedStorageRoot, 'projects', identity.exportDirName || identity.projectId, '成片');
  if (!exportDir.startsWith(`${resolvedStorageRoot}${path.sep}`)) {
    throw new FinalEditError('unsafe_path', '导出目录不在 storage 内');
  }
  assertNoStorageSymlink(resolvedStorageRoot, exportDir, { allowAbsolute: true });
  fs.mkdirSync(exportDir, { recursive: true });
  assertNoStorageSymlink(resolvedStorageRoot, exportDir, { allowAbsolute: true });
  const baseName = buildExportBaseName(identity);

  for (let sequence = 1; sequence < 10_000; sequence += 1) {
    const suffix = sequence === 1 ? '' : `-${String(sequence).padStart(2, '0')}`;
    const filename = `${baseName}${suffix}${normalizedExtension}`;
    const absolutePath = path.join(exportDir, filename);
    try {
      const descriptor = fs.openSync(absolutePath, 'wx');
      fs.closeSync(descriptor);
      return {
        absolutePath,
        relativePath: path.relative(resolvedStorageRoot, absolutePath),
        filename,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new FinalEditError('export_name_exhausted', '同名成片数量过多，无法预留导出路径');
}

export function reserveProjectExportTarget(storageRoot: string, identity: ExportIdentity, options: { blockedRelativePaths?: ReadonlySet<string> } = {}): ReservedProjectExportTarget {
  assertSafeProjectId(identity.projectId);
  assertSafeExportDirName(identity.exportDirName || identity.projectId);
  const resolvedStorageRoot = path.resolve(storageRoot);
  const exportDir = path.resolve(resolvedStorageRoot, 'projects', identity.exportDirName || identity.projectId, '成片');
  if (!exportDir.startsWith(`${resolvedStorageRoot}${path.sep}`)) throw new FinalEditError('unsafe_path', '导出目录不在 storage 内');
  assertNoStorageSymlink(resolvedStorageRoot, exportDir, { allowAbsolute: true });
  fs.mkdirSync(exportDir, { recursive: true });
  assertNoStorageSymlink(resolvedStorageRoot, exportDir, { allowAbsolute: true });
  const baseName = buildExportBaseName(identity);

  for (let sequence = 1; sequence < 10_000; sequence += 1) {
    const suffix = sequence === 1 ? '' : `-${String(sequence).padStart(2, '0')}`;
    const candidateBase = `${baseName}${suffix}`;
    const videoFilename = `${candidateBase}.mp4`;
    const coverFilename = `${candidateBase}-封面.jpg`;
    const reservationFilename = `.${candidateBase}.publish.lock`;
    const videoAbsolutePath = path.join(exportDir, videoFilename);
    const coverAbsolutePath = path.join(exportDir, coverFilename);
    const reservationAbsolutePath = path.join(exportDir, reservationFilename);
    let reservationDescriptor: number | null = null;
    const videoRelativePath = path.relative(resolvedStorageRoot, videoAbsolutePath);
    const coverRelativePath = path.relative(resolvedStorageRoot, coverAbsolutePath);
    if (options.blockedRelativePaths?.has(videoRelativePath) || options.blockedRelativePaths?.has(coverRelativePath)) continue;
    if (fs.existsSync(videoAbsolutePath) || fs.existsSync(coverAbsolutePath)) continue;
    try {
      reservationDescriptor = fs.openSync(reservationAbsolutePath, 'wx');
      fs.closeSync(reservationDescriptor);
      return {
        videoRelativePath,
        coverRelativePath,
        reservationRelativePath: path.relative(resolvedStorageRoot, reservationAbsolutePath),
        videoFilename,
        coverFilename,
        displayDirectory: `工作台/${identity.taskName}/成片/`,
      };
    } catch (error) {
      const ownsReservation = reservationDescriptor != null;
      if (reservationDescriptor != null) fs.closeSync(reservationDescriptor);
      if (ownsReservation) {
        try { fs.unlinkSync(reservationAbsolutePath); } catch { /* already absent */ }
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new FinalEditError('export_name_exhausted', '同名成片数量过多，无法预留导出路径');
}

export function releaseReservedExportTarget(storageRoot: string, target: ReservedProjectExportTarget): void {
  const reservationPath = storagePath(storageRoot, target.reservationRelativePath);
  try { fs.unlinkSync(reservationPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function publishReservedExportTarget(input: {
  storageRoot: string;
  target: ReservedProjectExportTarget;
  internalVideoRelativePath: string;
  internalCoverRelativePath: string;
}): Promise<ReservedProjectExportTarget> {
  const videoSource = storagePath(input.storageRoot, input.internalVideoRelativePath);
  const coverSource = storagePath(input.storageRoot, input.internalCoverRelativePath);
  const videoTarget = storagePath(input.storageRoot, input.target.videoRelativePath);
  const coverTarget = storagePath(input.storageRoot, input.target.coverRelativePath);
  const reservation = storagePath(input.storageRoot, input.target.reservationRelativePath);
  const videoSourceStat = await fs.promises.stat(videoSource);
  const coverSourceStat = await fs.promises.stat(coverSource);
  if (!videoSourceStat.isFile() || !coverSourceStat.isFile() || videoSourceStat.size <= 0 || coverSourceStat.size <= 0) {
    throw new FinalEditError('render_artifact_invalid', '内部渲染产物缺失或为空');
  }
  const targetReady = (targetPath: string, sourceSize: number) => {
    try { return fs.lstatSync(targetPath).isFile() && fs.statSync(targetPath).size === sourceSize; }
    catch { return false; }
  };
  if (!fs.existsSync(reservation) && targetReady(videoTarget, videoSourceStat.size) && targetReady(coverTarget, coverSourceStat.size)) {
    return input.target;
  }
  if (!fs.existsSync(reservation)) throw new FinalEditError('export_reservation_lost', '导出路径预留已失效');

  const unique = crypto.randomUUID();
  const videoTemporary = `${videoTarget}.${unique}.tmp`;
  const coverTemporary = `${coverTarget}.${unique}.tmp`;
  let videoPublished = false;
  let coverPublished = false;
  try {
    await Promise.all([
      fs.promises.copyFile(videoSource, videoTemporary, fs.constants.COPYFILE_EXCL),
      fs.promises.copyFile(coverSource, coverTemporary, fs.constants.COPYFILE_EXCL),
    ]);
    if ((await fs.promises.stat(videoTemporary)).size !== videoSourceStat.size || (await fs.promises.stat(coverTemporary)).size !== coverSourceStat.size) {
      throw new FinalEditError('render_artifact_invalid', '发布产物大小校验失败');
    }
    await fs.promises.link(videoTemporary, videoTarget);
    videoPublished = true;
    await fs.promises.link(coverTemporary, coverTarget);
    coverPublished = true;
    await Promise.all([fs.promises.unlink(videoTemporary), fs.promises.unlink(coverTemporary), fs.promises.unlink(reservation)]);
    return input.target;
  } catch (error) {
    await Promise.allSettled([fs.promises.unlink(videoTemporary), fs.promises.unlink(coverTemporary)]);
    if (videoPublished) await fs.promises.unlink(videoTarget).catch(() => undefined);
    if (coverPublished) await fs.promises.unlink(coverTarget).catch(() => undefined);
    throw error;
  }
}

export async function restorePublishedExportReservation(storageRoot: string, target: ReservedProjectExportTarget): Promise<void> {
  const videoPath = storagePath(storageRoot, target.videoRelativePath);
  const coverPath = storagePath(storageRoot, target.coverRelativePath);
  const reservationPath = storagePath(storageRoot, target.reservationRelativePath);
  await Promise.allSettled([fs.promises.unlink(videoPath), fs.promises.unlink(coverPath)]);
  try { await fs.promises.writeFile(reservationPath, '', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

/**
 * 单文件发布（封面/视频分开）：与 publishReservedExportTarget 同款 临时复制→校验→硬链 模式，
 * 但只发布一个文件且**不删除预留锁**（锁在两半都完成后由调用方释放）。
 * 用于包装联动：渲染任务发布封面、包装任务发布视频，预留生命周期横跨两个任务。
 */
export async function publishReservedSingleFile(input: {
  storageRoot: string;
  sourceRelativePath: string;
  targetRelativePath: string;
  reservationRelativePath: string;
  invalidCode: string;
}): Promise<void> {
  const source = storagePath(input.storageRoot, input.sourceRelativePath);
  const target = storagePath(input.storageRoot, input.targetRelativePath);
  const reservation = storagePath(input.storageRoot, input.reservationRelativePath);
  const sourceStat = await fs.promises.stat(source);
  if (!sourceStat.isFile() || sourceStat.size <= 0) throw new FinalEditError(input.invalidCode, '发布源文件缺失或为空');
  const targetReady = () => {
    try { return fs.lstatSync(target).isFile() && fs.statSync(target).size === sourceStat.size; }
    catch { return false; }
  };
  if (!fs.existsSync(reservation) && targetReady()) return;
  if (!fs.existsSync(reservation)) throw new FinalEditError('export_reservation_lost', '导出路径预留已失效');

  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  let published = false;
  try {
    await fs.promises.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
    if ((await fs.promises.stat(temporary)).size !== sourceStat.size) throw new FinalEditError(input.invalidCode, '发布产物大小校验失败');
    await fs.promises.link(temporary, target);
    published = true;
    await fs.promises.unlink(temporary);
  } catch (error) {
    await fs.promises.unlink(temporary).catch(() => undefined);
    if (published) await fs.promises.unlink(target).catch(() => undefined);
    throw error;
  }
}

/** 释放预留锁：两半发布都完成后调用（包装联动的视频半完成时）。 */
export function completeExportReservation(storageRoot: string, reservationRelativePath: string): void {
  releaseReservedExportTarget(storageRoot, { reservationRelativePath } as ReservedProjectExportTarget);
}
