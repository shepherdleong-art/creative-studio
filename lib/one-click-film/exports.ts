import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { dataRoot } from '../data-root.ts';
import { OneClickFilmError } from './errors.ts';
import type { OneClickFilmRun } from './store.ts';
import { listPackaging, type PackagingRecord } from './packaging.ts';
import { filmStoragePath, readFilmBody } from './composition.ts';
import { parseFilmCoverMedia, resolveFilmCoverMedia, type FilmCoverMedia } from './cover-media.ts';
import { packagingOverlayConfig } from './packaging-edit.ts';
import { registerManagedFile } from '../media-core/access-context.ts';
import { normalizePackagingCode, packagingCode, withProductionCodes } from '../media-core/production-codes.ts';
import { getCurrentExportIdentity, getOrCreateCurrentExportIdentity } from '../project-export-identity.ts';
import { deriveProjectNamingDate, readProductionIdentityFields } from '../project-production-identity.ts';

/**
 * 导出与交付总览（15）。
 *
 * 红线：每次交付绑定当时的脚本、剪辑、音轨与包装版本；重复提交找回同一记录，
 * 再次导出形成独立记录，旧文件摘要不变。全选只包含合格条目。
 */

export interface ExportRecord {
  id: string;
  entryCode: string;
  title: string;
  filename: string;
  url: string;
  downloadUrl: string;
  checksum: string;
  coverFilename: string | null;
  coverUrl: string | null;
  coverChecksum: string | null;
  createdAt: string;
  versions: {
    entryCode: string;
    promptRevision: number;
    packagingRevision: number;
    soundMode: string;
    template: string;
    packagingEnabled?: boolean;
    packagingCode?: string;
    coverEnabled?: boolean;
    coverMedia?: FilmCoverMedia;
  };
}

interface ExportRow {
  id: string;
  entryCode: string;
  title: string;
  relativePath: string;
  filename: string;
  checksum: string;
  coverRelativePath: string | null;
  coverFilename: string | null;
  coverChecksum: string | null;
  versionJson: string;
  createdAt: string;
}

function coverDownloadUrl(projectId: string, exportId: string): string {
  return `/api/one-click-film/${encodeURIComponent(projectId)}/exports`
    + `?exportId=${encodeURIComponent(exportId)}&asset=cover`;
}

function videoDownloadUrl(projectId: string, exportId: string): string {
  return `/api/one-click-film/${encodeURIComponent(projectId)}/exports`
    + `?exportId=${encodeURIComponent(exportId)}&asset=video`;
}

function parseVersionJson(row: Pick<ExportRow, 'entryCode' | 'versionJson'>): {
  versions: ExportRecord['versions'];
  hasExplicitPackagingCode: boolean;
} {
  let versions: ExportRecord['versions'] = {
    entryCode: row.entryCode, promptRevision: 0, packagingRevision: 0, soundMode: '', template: '',
  };
  let hasExplicitPackagingCode = false;
  try {
    const parsed = JSON.parse(row.versionJson) as Partial<ExportRecord['versions']>;
    hasExplicitPackagingCode = typeof parsed.packagingCode === 'string';
    versions = { ...versions, ...parsed };
  } catch { /* 脏版本按空记录展示 */ }
  return { versions, hasExplicitPackagingCode };
}

function buildEntryExportBase(projectBaseName: string, entryCode: string, packCode: string): string {
  const normalizedCode = normalizePackagingCode(packCode);
  if (projectBaseName) {
    return normalizedCode
      ? withProductionCodes(projectBaseName, { packagingCode: normalizedCode })
      : `${projectBaseName}-${entrySequenceCode(entryCode)}`;
  }
  return normalizedCode ? `${entryCode}-${normalizedCode}` : entryCode;
}

function resolveRunExportFilenames(
  db: Database.Database,
  run: OneClickFilmRun,
): {
  byId: Map<string, { filename: string; coverFilename: string | null }>;
  usedNames: Set<string>;
} {
  const rows = db.prepare(`SELECT id, entryCode, filename, coverRelativePath, coverFilename, versionJson
    FROM one_click_film_exports WHERE runId = ? ORDER BY createdAt ASC, rowid ASC`)
    .all(run.id) as Array<Pick<ExportRow, 'id' | 'entryCode' | 'filename' | 'coverRelativePath' | 'coverFilename' | 'versionJson'>>;
  const byId = new Map<string, { filename: string; coverFilename: string | null }>();
  const usedNames = new Set<string>();
  const legacyRows: Array<{
    row: Pick<ExportRow, 'id' | 'entryCode' | 'filename' | 'coverRelativePath' | 'coverFilename' | 'versionJson'>;
    versions: ExportRecord['versions'];
  }> = [];

  for (const row of rows) {
    const { versions, hasExplicitPackagingCode } = parseVersionJson(row);
    if (hasExplicitPackagingCode) {
      const hasCover = Boolean(row.coverRelativePath && row.coverFilename);
      const coverFilename = hasCover ? row.coverFilename : null;
      byId.set(row.id, { filename: row.filename, coverFilename });
      usedNames.add(row.filename.toLowerCase());
      if (coverFilename) usedNames.add(coverFilename.toLowerCase());
    } else {
      legacyRows.push({ row, versions });
    }
  }

  if (legacyRows.length > 0) {
    const projectBaseName = resolveFilmExportBaseName(db, run.projectId);
    for (const { row, versions } of legacyRows) {
      const packCode = packagingCode({
        enabled: versions.packagingEnabled ?? true,
        template: versions.template,
      });
      const entryBase = buildEntryExportBase(projectBaseName, row.entryCode, packCode);
      const hasCover = Boolean(row.coverRelativePath && row.coverFilename);
      const allocated = allocateExportFilenames(entryBase, usedNames, hasCover);
      byId.set(row.id, allocated);
    }
  }

  return { byId, usedNames };
}

function toRecord(
  row: ExportRow,
  projectId: string,
  resolvedNames?: { filename: string; coverFilename: string | null },
): ExportRecord {
  const { versions } = parseVersionJson(row);
  const filename = resolvedNames?.filename ?? row.filename;
  const coverFilename = resolvedNames ? resolvedNames.coverFilename : (row.coverFilename ?? null);
  return {
    id: row.id,
    entryCode: row.entryCode,
    title: row.title,
    filename,
    url: `/api/videos/${row.relativePath.split('/').map(encodeURIComponent).join('/')}`,
    downloadUrl: videoDownloadUrl(projectId, row.id),
    checksum: row.checksum,
    coverFilename,
    coverUrl: coverFilename && row.coverRelativePath ? coverDownloadUrl(projectId, row.id) : null,
    coverChecksum: row.coverChecksum ?? null,
    createdAt: row.createdAt,
    versions,
  };
}

export function listExports(db: Database.Database, run: OneClickFilmRun): ExportRecord[] {
  const { byId } = resolveRunExportFilenames(db, run);
  return (db.prepare(`SELECT * FROM one_click_film_exports WHERE runId = ? ORDER BY createdAt DESC`)
    .all(run.id) as ExportRow[]).map((row) => toRecord(row, run.projectId, byId.get(row.id)));
}

export interface ExportEligibility {
  entryCode: string;
  eligible: boolean;
  reason: string;
}

/** 全选口径：当前版本已通过、包装修改已保存的合格条目。 */
export function exportEligibility(db: Database.Database, run: OneClickFilmRun): ExportEligibility[] {
  const entries = db.prepare(`SELECT code FROM one_click_film_entries WHERE runId = ? AND retired=0 ORDER BY ordinal`)
    .all(run.id) as Array<{ code: string }>;
  const packaging = new Map(listPackaging(db, run).map((record) => [record.entryCode, record]));
  return entries.map(({ code }) => {
    const record: PackagingRecord | undefined = packaging.get(code);
    if (!record) return { entryCode: code, eligible: false, reason: '还没有包装' };
    if (!record.ready) return { entryCode: code, eligible: false, reason: record.reason || '包装未就绪' };
    return { entryCode: code, eligible: true, reason: '' };
  });
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value.trim().replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '_');
  return cleaned === '.' || cleaned === '..' ? '' : cleaned;
}

function entrySequenceCode(entryCode: string): string {
  const match = /^F(\d+)$/i.exec(entryCode.trim());
  if (match) return String(Number(match[1])).padStart(2, '0');
  return sanitizeFilenameSegment(entryCode) || '01';
}

export function resolveFilmExportBaseName(
  db: Database.Database,
  projectId: string,
  options: { freeze?: boolean } = {},
): string {
  const current = getCurrentExportIdentity(db, projectId);
  if (current?.baseName) return sanitizeFilenameSegment(current.baseName);
  if (options.freeze) {
    const hasIdentitiesTable = db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_export_identities'`,
    ).get() != null;
    const columns = new Set(
      (db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((col) => col.name),
    );
    if (
      hasIdentitiesTable
      && columns.has('storeCode')
      && columns.has('productCode')
      && columns.has('productionType')
      && columns.has('editorName')
      && columns.has('currentExportIdentityId')
    ) {
      const row = db.prepare(`
        SELECT name, createdAt, storeCode, productCode, productSubmodel, productionType, editorName, namingDate
        FROM projects WHERE id = ?
      `).get(projectId) as Record<string, unknown> | undefined;
      if (row) {
        const fields = readProductionIdentityFields(row);
        const namingDate = deriveProjectNamingDate({
          namingDate: typeof row.namingDate === 'string' ? row.namingDate : '',
          createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
        });
        if (fields.storeCode && fields.productCode && fields.productionType && fields.editorName && namingDate) {
          const frozen = getOrCreateCurrentExportIdentity(db, projectId, { ...fields, namingDate });
          return sanitizeFilenameSegment(frozen.baseName);
        }
        if (typeof row.name === 'string') return sanitizeFilenameSegment(row.name);
      }
    }
  }
  const name = db.prepare('SELECT name FROM projects WHERE id = ?').pluck().get(projectId) as string | undefined;
  return sanitizeFilenameSegment(name || '');
}

export function filmExportZipFilename(db: Database.Database, run: OneClickFilmRun): string {
  const baseName = resolveFilmExportBaseName(db, run.projectId);
  return baseName ? `${baseName}-成片.zip` : `one-click-film-${run.id.slice(0, 8)}.zip`;
}

function allocateExportFilenames(base: string, existingNames: Set<string>, hasCover: boolean): {
  filename: string;
  coverFilename: string | null;
} {
  for (let sequence = 1; sequence < 10_000; sequence += 1) {
    const suffix = sequence === 1 ? '' : `-${String(sequence).padStart(2, '0')}`;
    const candidateBase = `${base}${suffix}`;
    const filename = `${candidateBase}.mp4`;
    const coverFilename = `${candidateBase}-封面.jpg`;
    if (existingNames.has(filename.toLowerCase()) || existingNames.has(coverFilename.toLowerCase())) continue;
    existingNames.add(filename.toLowerCase());
    if (hasCover) existingNames.add(coverFilename.toLowerCase());
    return { filename, coverFilename: hasCover ? coverFilename : null };
  }
  throw new OneClickFilmError('export_name_exhausted', '同名成片数量过多，无法分配导出文件名');
}

/**
 * 导出所选条目。requestKey 由条目 + 包装修订 + 当前文件摘要派生：
 * 重复提交找回同一记录；改了包装或重新包装后导出形成新记录。
 */
export function exportEntries(db: Database.Database, input: {
  run: OneClickFilmRun;
  codes?: string[];
  all?: boolean;
}): { exported: ExportRecord[]; failed: Array<{ entryCode: string; reason: string }>; reused: string[] } {
  const eligibility = exportEligibility(db, input.run);
  const targets = input.all || !input.codes?.length
    ? eligibility.filter((item) => item.eligible)
    : eligibility.filter((item) => input.codes!.includes(item.entryCode));
  const failed = eligibility
    .filter((item) => targets.some((target) => target.entryCode === item.entryCode) && !item.eligible)
    .map((item) => ({ entryCode: item.entryCode, reason: item.reason }));
  if (targets.length === 0) {
    throw new OneClickFilmError('invalid_input', '没有可导出的合格条目');
  }

  const packaging = new Map(listPackaging(db, input.run).map((record) => [record.entryCode, record]));
  const exported: ExportRecord[] = [];
  const reused: string[] = [];
  const exportDir = path.join(dataRoot(), 'storage', 'one-click-film', 'exports', input.run.id);
  fs.mkdirSync(exportDir, { recursive: true });
  const resolvedExisting = resolveRunExportFilenames(db, input.run);
  const existingNames = new Set(resolvedExisting.usedNames);
  for (const row of db.prepare('SELECT filename, coverFilename FROM one_click_film_exports WHERE runId = ?').all(input.run.id) as Array<{
    filename: string; coverFilename: string | null;
  }>) {
    existingNames.add(row.filename.toLowerCase());
    if (row.coverFilename) existingNames.add(row.coverFilename.toLowerCase());
  }
  let projectBaseName: string | null = null;

  for (const target of targets) {
    if (!target.eligible) continue;
    const record = packaging.get(target.entryCode)!;
    const body = readFilmBody(db, input.run, target.entryCode);
    const source = db.prepare(`SELECT relativePath, coverRelativePath,
        json_extract(optionsJson, '$.renderedCoverMedia') AS renderedCoverMedia
      FROM one_click_film_packaging WHERE id=? AND revision=? AND status='ready'`)
      .get(record.id, record.revision) as {
        relativePath: string; coverRelativePath: string | null; renderedCoverMedia: string | null;
      } | undefined;
    const absoluteSource = source?.relativePath ? filmStoragePath(source.relativePath) : null;
    if (!body || !absoluteSource || !fs.existsSync(absoluteSource)) {
      failed.push({ entryCode: target.entryCode, reason: '成片文件不存在' });
      continue;
    }
    const absoluteCoverSource = source?.coverRelativePath ? filmStoragePath(source.coverRelativePath) : null;
    if (absoluteCoverSource && !fs.existsSync(absoluteCoverSource)) {
      failed.push({ entryCode: target.entryCode, reason: '成片封面文件不存在' });
      continue;
    }
    const checksum = sha256File(absoluteSource);
    const coverChecksum = absoluteCoverSource ? sha256File(absoluteCoverSource) : null;
    const videoKey = `${target.entryCode}:${record.revision}:${checksum}`;
    const requestKey = `${videoKey}:${coverChecksum ?? 'no-cover'}`;
    const existing = db.prepare(`SELECT * FROM one_click_film_exports
      WHERE runId=? AND requestKey IN (?, ?) AND coverChecksum IS ?`)
      .get(input.run.id, requestKey, videoKey, coverChecksum) as ExportRow | undefined;
    if (existing) {
      reused.push(target.entryCode);
      exported.push(toRecord(existing, input.run.projectId, resolvedExisting.byId.get(existing.id)));
      continue;
    }

    const id = uuidv4();
    projectBaseName ??= resolveFilmExportBaseName(db, input.run.projectId, { freeze: true });
    const overlay = packagingOverlayConfig(record);
    const packCode = packagingCode({ enabled: overlay.enabled, template: overlay.template });
    const entryBase = buildEntryExportBase(projectBaseName, target.entryCode, packCode);
    const { filename, coverFilename } = allocateExportFilenames(entryBase, existingNames, Boolean(absoluteCoverSource));
    const relativePath = path.posix.join('one-click-film', 'exports', input.run.id, id, filename);
    const coverRelativePath = coverFilename
      ? path.posix.join('one-click-film', 'exports', input.run.id, id, coverFilename)
      : null;
    const destination = path.join(dataRoot(), 'storage', relativePath);
    const coverDestination = coverRelativePath ? path.join(dataRoot(), 'storage', coverRelativePath) : null;
    fs.mkdirSync(path.dirname(destination), { recursive: true });

    const versionJson = JSON.stringify({
      entryCode: target.entryCode,
      promptRevision: body.snapshot.scriptRevision ?? 0,
      promptText: body.snapshot.promptText,
      editSignature: body.signature,
      narrationPath: body.snapshot.narrationPath,
      packagingRevision: record.revision,
      soundMode: body.snapshot.soundMode ?? 'native',
      template: record.template,
      packagingEnabled: overlay.enabled,
      packagingCode: packCode,
      coverEnabled: record.options.cover,
      coverMedia: (source?.renderedCoverMedia && parseFilmCoverMedia(JSON.parse(source.renderedCoverMedia)))
        || resolveFilmCoverMedia(record.options.coverMedia, body),
    });
    const createdAt = new Date().toISOString();
    try {
      fs.copyFileSync(absoluteSource, destination, fs.constants.COPYFILE_EXCL);
      if (absoluteCoverSource && coverDestination) {
        fs.copyFileSync(absoluteCoverSource, coverDestination, fs.constants.COPYFILE_EXCL);
      }
      db.transaction(() => {
        db.prepare(`
      INSERT INTO one_click_film_exports
        (id, runId, projectId, entryId, entryCode, requestKey, title, relativePath, filename, checksum,
         coverRelativePath, coverFilename, coverChecksum, versionJson, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.run.id, input.run.projectId, body.entryId, target.entryCode, requestKey,
          record.title, relativePath, filename, checksum, coverRelativePath, coverFilename, coverChecksum,
          versionJson, createdAt);
        registerManagedFile({ absolutePath: destination, mimeType: 'video/mp4',
          references: [{ resourceType: 'project', resourceId: input.run.projectId, role: 'delivery', pinKind: 'export' }] });
        if (coverDestination) {
          registerManagedFile({ absolutePath: coverDestination, mimeType: 'image/jpeg',
            references: [{ resourceType: 'project', resourceId: input.run.projectId, role: 'delivery', pinKind: 'export' }] });
        }
      }).immediate();
    } catch (error) {
      fs.rmSync(destination, { force: true });
      if (coverDestination) fs.rmSync(coverDestination, { force: true });
      fs.rmSync(path.dirname(destination), { recursive: true, force: true });
      failed.push({ entryCode: target.entryCode, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    exported.push(toRecord({
      id, entryCode: target.entryCode, title: record.title, relativePath, filename,
      checksum, coverRelativePath, coverFilename, coverChecksum, versionJson, createdAt,
    }, input.run.projectId));
  }

  return { exported, failed, reused };
}

/** 下载 ZIP 的条目清单：只用已登记交付记录，绝不按目录扫描。 */
export function exportZipEntries(db: Database.Database, input: {
  run: OneClickFilmRun;
  ids: string[];
}): Array<{ filePath: string; filename: string }> {
  if (input.ids.length === 0) throw new OneClickFilmError('invalid_input', '请先选择要下载的交付记录');
  const placeholders = input.ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, filename, relativePath, coverFilename, coverRelativePath FROM one_click_film_exports
    WHERE runId = ? AND id IN (${placeholders})`).all(input.run.id, ...input.ids) as Array<{
      id: string; filename: string; relativePath: string; coverFilename: string | null; coverRelativePath: string | null;
    }>;
  if (rows.length !== new Set(input.ids).size) throw new OneClickFilmError('not_found', '找不到可下载的交付记录', 404);
  const { byId } = resolveRunExportFilenames(db, input.run);
  const resolvedRows = rows.map((row) => {
    const resolved = byId.get(row.id);
    return {
      ...row,
      filename: resolved?.filename ?? row.filename,
      coverFilename: resolved ? resolved.coverFilename : row.coverFilename,
    };
  });
  const nameCounts = new Map<string, number>();
  for (const row of resolvedRows) {
    for (const name of [row.filename, row.coverFilename]) {
      if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
  }
  return resolvedRows.flatMap((row) => {
    const prefix = [row.filename, row.coverFilename].some(name => name && nameCounts.get(name)! > 1) ? row.id + '/' : '';
    const video = { filePath: filmStoragePath(row.relativePath), filename: prefix + row.filename };
    if (!fs.existsSync(video.filePath)) {
      throw new OneClickFilmError('not_found', `交付视频文件不存在：${row.filename}`, 404);
    }
    if (!row.coverRelativePath || !row.coverFilename) return [video];
    const coverFile = filmStoragePath(row.coverRelativePath);
    if (!fs.existsSync(coverFile)) {
      throw new OneClickFilmError('not_found', `交付封面文件不存在：${row.coverFilename}`, 404);
    }
    return [video, { filePath: coverFile, filename: prefix + row.coverFilename }];
  });
}

export function readExportVideo(db: Database.Database, run: OneClickFilmRun, exportId: string): {
  filePath: string;
  filename: string;
  checksum: string;
} {
  const row = db.prepare(`SELECT id, relativePath, filename, checksum
    FROM one_click_film_exports WHERE runId = ? AND id = ?`)
    .get(run.id, exportId) as Pick<ExportRow, 'id' | 'relativePath' | 'filename' | 'checksum'> | undefined;
  if (!row?.relativePath || !row.filename || !row.checksum) {
    throw new OneClickFilmError('not_found', '找不到可下载的成片', 404);
  }
  const filePath = filmStoragePath(row.relativePath);
  if (!fs.existsSync(filePath)) throw new OneClickFilmError('not_found', '找不到可下载的成片', 404);
  const resolved = resolveRunExportFilenames(db, run).byId.get(row.id);
  return { filePath, filename: resolved?.filename ?? row.filename, checksum: row.checksum };
}

export function readExportCover(db: Database.Database, run: OneClickFilmRun, exportId: string): {
  filePath: string;
  filename: string;
  checksum: string;
} {
  const row = db.prepare(`SELECT id, coverRelativePath, coverFilename, coverChecksum
    FROM one_click_film_exports WHERE runId = ? AND id = ?`)
    .get(run.id, exportId) as Pick<ExportRow, 'id' | 'coverRelativePath' | 'coverFilename' | 'coverChecksum'> | undefined;
  if (!row?.coverRelativePath || !row.coverFilename || !row.coverChecksum) {
    throw new OneClickFilmError('not_found', '找不到可下载的封面', 404);
  }
  const filePath = filmStoragePath(row.coverRelativePath);
  if (!fs.existsSync(filePath)) throw new OneClickFilmError('not_found', '找不到可下载的封面', 404);
  const resolved = resolveRunExportFilenames(db, run).byId.get(row.id);
  return { filePath, filename: resolved?.coverFilename ?? row.coverFilename, checksum: row.coverChecksum };
}
