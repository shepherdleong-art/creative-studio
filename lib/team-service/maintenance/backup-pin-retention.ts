import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AccessActor } from '../../media-core/access-context.ts';
import { releaseBackupPin } from '../lifecycle/index.ts';
import { TEAM_BACKUP_TYPES, verifyTeamBackup, type TeamBackupManifest, type TeamBackupType } from './backup.ts';
import {
  assertNoSymlinkPath,
  assertPathInside,
  readJsonFile,
  removeDirectorySafely,
  safeMaintenanceId,
  writeJsonAtomic,
} from './paths.ts';

const DAY_MS = 86_400_000;
const RETIREMENT_INTENT_DIRECTORY = 'backup-retirement-v1';
const DAILY_RETIRED_DIRECTORY = 'daily-retired-v1';

export interface BackupPinHistoryPruneOptions {
  apply?: boolean;
  retentionDays?: number;
  referenceBatchSize?: number;
  entityBatchSize?: number;
  maxBatches?: number;
  now?: () => Date;
}

export interface BackupPinHistoryPruneResult {
  applied: boolean;
  cutoff: string;
  eligibleReferences: number;
  eligiblePins: number;
  eligibleScopes: number;
  deletedReferences: number;
  deletedPins: number;
  deletedScopes: number;
  referenceBatches: number;
  entityBatches: number;
}

export interface BackupPinTypeStats {
  type: TeamBackupType | 'unclassified';
  pins: number;
  activePins: number;
  releasedPins: number;
  fileReferences: number;
}

export interface BackupPinStats {
  pinsTotal: number;
  pinsActive: number;
  pinsReleased: number;
  referencesTotal: number;
  referencesActive: number;
  referencesReleased: number;
  byBackupType: BackupPinTypeStats[];
}

export interface BackupPinInventory {
  safeToApply: boolean;
  invalidEntries: string[];
  scannedDirectories: number;
  presentPinIds: Set<string>;
  pendingPinIds: Set<string>;
  activePinIds: Set<string>;
  missingPinIds: string[];
  stats: BackupPinStats;
}

export interface BackupPinInventoryOptions {
  db: Database.Database;
  backupRoot: string;
  deploymentId: string;
  scanRoots?: string[];
  pendingRoots?: string[];
}

export interface ReleaseMissingBackupPinsOptions extends BackupPinInventoryOptions {
  principal: AccessActor;
  pinIds: string[];
  completeScan?: boolean;
  now?: () => Date;
}

export interface ReleaseMissingBackupPinsResult {
  inventory: BackupPinInventory;
  releasedPinIds: string[];
  refused: Array<{ pinId: string; reason: 'not_active' | 'backup_present' | 'retirement_pending' }>;
}

interface RetirementIntent {
  version: 1;
  type: TeamBackupType;
  backupId: string;
  deploymentId: string;
  releaseId: string;
  configVersion: string;
  pinId: string | null;
}

export interface DeleteTeamBackupOptions {
  db: Database.Database;
  principal: AccessActor;
  backupRoot: string;
  deploymentId: string;
  type: TeamBackupType;
  backupId: string;
  now?: () => Date;
  removeDirectory?: (root: string, target: string) => Promise<void>;
}

export interface DeleteTeamBackupResult {
  backupId: string;
  type: TeamBackupType;
  pinId: string | null;
  pinReleased: boolean;
}

export interface InspectTeamBackupDeletionOptions {
  db: Database.Database;
  backupRoot: string;
  deploymentId: string;
  type: TeamBackupType;
  backupId: string;
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new RangeError(`${label}必须是正整数`);
  return resolved;
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function backupType(value: string): TeamBackupType {
  if (!TEAM_BACKUP_TYPES.includes(value as TeamBackupType)) throw new Error('备份类型无效');
  return value as TeamBackupType;
}

function manualDeletionType(value: string): TeamBackupType {
  const type = backupType(value);
  if (type === 'pre-upgrade') throw new Error('升级前备份受回滚保留策略保护，请使用升级备份轮换工具。');
  return type;
}

function retirementPaths(backupRoot: string, type: TeamBackupType, backupId: string) {
  safeMaintenanceId(backupId, 'backupId');
  const typeRoot = path.join(backupRoot, type);
  const intentRoot = path.join(backupRoot, RETIREMENT_INTENT_DIRECTORY);
  return {
    typeRoot,
    directory: assertPathInside(typeRoot, path.join(typeRoot, backupId)),
    detached: assertPathInside(typeRoot, path.join(typeRoot, `.retiring-${backupId}`)),
    intentRoot,
    intentFile: path.join(intentRoot, `${type}-${backupId}.json`),
  };
}

function validateManifest(manifest: TeamBackupManifest, type: TeamBackupType, backupId: string, deploymentId: string): void {
  if (manifest.type !== type || manifest.backupId !== backupId || manifest.deploymentId !== deploymentId) {
    throw new Error('备份清单身份与删除请求不符');
  }
}

function validateIntent(intent: RetirementIntent, type: TeamBackupType, backupId: string, deploymentId: string): void {
  if (intent.version !== 1 || intent.type !== type || intent.backupId !== backupId || intent.deploymentId !== deploymentId
    || !safeMaintenanceId(intent.releaseId, 'releaseId') || !intent.configVersion.trim()
    || !(intent.pinId === null || (typeof intent.pinId === 'string' && intent.pinId.length > 0))) {
    throw new Error('备份退役回执无效');
  }
}

function sameIntent(left: RetirementIntent, right: RetirementIntent): boolean {
  return left.version === right.version && left.type === right.type && left.backupId === right.backupId
    && left.deploymentId === right.deploymentId && left.releaseId === right.releaseId
    && left.configVersion === right.configVersion && left.pinId === right.pinId;
}

async function readIntent(file: string): Promise<RetirementIntent | null> {
  if (!fs.existsSync(file)) return null;
  assertNoSymlinkPath(file);
  return readJsonFile<RetirementIntent>(file);
}

function readPinRow(db: Database.Database, pinId: string) {
  return db.prepare('SELECT releaseId, configVersion, releasedAt FROM team_backup_pins WHERE id = ?')
    .get(pinId) as { releaseId: string; configVersion: string; releasedAt: string | null } | undefined;
}

function requireMatchingPin(db: Database.Database, intent: RetirementIntent): void {
  if (!intent.pinId) return;
  const pin = readPinRow(db, intent.pinId);
  if (!pin || pin.releaseId !== intent.releaseId || pin.configVersion !== intent.configVersion) {
    throw new Error('备份 pin 记录缺失或身份不符，拒绝删除备份');
  }
}

async function manifestForExistingDirectory(directory: string, type: TeamBackupType, backupId: string, deploymentId: string) {
  assertNoSymlinkPath(directory);
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new Error('备份目录不是普通目录');
  const verification = await verifyTeamBackup(directory);
  if (!verification.verified) throw new Error(`备份校验失败：${verification.code}`);
  validateManifest(verification.manifest, type, backupId, deploymentId);
  return verification.manifest;
}

export async function inspectTeamBackupDeletion(options: InspectTeamBackupDeletionOptions) {
  const type = manualDeletionType(options.type);
  const paths = retirementPaths(options.backupRoot, type, options.backupId);
  const intent = await readIntent(paths.intentFile);
  if (intent) validateIntent(intent, type, options.backupId, options.deploymentId);
  const manifest = fs.existsSync(paths.directory)
    ? await manifestForExistingDirectory(paths.directory, type, options.backupId, options.deploymentId)
    : null;
  const pinId = manifest?.pin?.id ?? intent?.pinId ?? null;
  if (pinId) {
    const pin = readPinRow(options.db, pinId);
    if (!pin) throw new Error('备份 pin 记录缺失，拒绝删除备份');
    return {
      directory: paths.directory,
      detached: paths.detached,
      pinId,
      pinReleased: pin.releasedAt !== null,
      canDelete: fs.existsSync(paths.directory) || fs.existsSync(paths.detached) || Boolean(intent),
    };
  }
  return {
    directory: paths.directory,
    detached: paths.detached,
    pinId: null,
    pinReleased: false,
    canDelete: fs.existsSync(paths.directory) || fs.existsSync(paths.detached) || Boolean(intent),
  };
}

export async function deleteTeamBackupAndReleasePin(options: DeleteTeamBackupOptions): Promise<DeleteTeamBackupResult> {
  if (options.principal.role !== 'admin') throw new Error('仅管理员可删除备份');
  const type = manualDeletionType(options.type);
  const paths = retirementPaths(options.backupRoot, type, options.backupId);
  assertNoSymlinkPath(options.backupRoot);
  let intent = await readIntent(paths.intentFile);
  if (intent) validateIntent(intent, type, options.backupId, options.deploymentId);

  const directoryExists = fs.existsSync(paths.directory);
  const detachedExists = fs.existsSync(paths.detached);
  if (directoryExists && detachedExists) throw new Error('备份原目录与退役暂存目录同时存在，拒绝继续');

  if (directoryExists) {
    const manifest = await manifestForExistingDirectory(paths.directory, type, options.backupId, options.deploymentId);
    const nextIntent: RetirementIntent = {
      version: 1,
      type,
      backupId: options.backupId,
      deploymentId: options.deploymentId,
      releaseId: manifest.release.releaseId,
      configVersion: manifest.config.version,
      pinId: manifest.pin?.id ?? null,
    };
    if (intent && !sameIntent(intent, nextIntent)) throw new Error('备份退役回执与当前备份身份不符');
    if (!intent) {
      await writeJsonAtomic(paths.intentFile, nextIntent);
      intent = nextIntent;
    }
  } else if (!intent) {
    throw new Error('备份目录与退役回执均不存在，拒绝释放任何 pin');
  }

  if (!intent) throw new Error('备份退役回执无效');
  requireMatchingPin(options.db, intent);
  if (directoryExists) {
    assertNoSymlinkPath(paths.detached);
    await fsp.rename(paths.directory, paths.detached);
  }
  if (fs.existsSync(paths.detached)) {
    await (options.removeDirectory ?? removeDirectorySafely)(paths.typeRoot, paths.detached);
  }
  if (fs.existsSync(paths.directory) || fs.existsSync(paths.detached)) {
    throw new Error('备份目录尚未完全删除，保留 pin');
  }

  let pinReleased = false;
  if (intent.pinId) {
    requireMatchingPin(options.db, intent);
    const pin = readPinRow(options.db, intent.pinId);
    if (pin?.releasedAt === null) releaseBackupPin(options.db, options.principal, intent.pinId, options.now);
    pinReleased = true;
  }
  await fsp.unlink(paths.intentFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await fsp.rmdir(paths.intentRoot).catch(() => undefined);
  return { backupId: options.backupId, type, pinId: intent.pinId, pinReleased };
}

function dependencyGuardSql(idExpression: string) {
  const guards = [
    `EXISTS (SELECT 1 FROM team_file_references r
      WHERE r.resourceType = 'backup_pin' AND r.resourceId = ${idExpression})`,
    `EXISTS (SELECT 1 FROM team_resource_scopes child
      WHERE child.parentType = 'backup_pin' AND child.parentId = ${idExpression})`,
    `EXISTS (SELECT 1 FROM team_resource_scopes rooted
      WHERE rooted.rootType = 'backup_pin' AND rooted.rootId = ${idExpression}
        AND NOT (rooted.resourceType = 'backup_pin' AND rooted.resourceId = ${idExpression}))`,
  ];
  return guards;
}

export function pruneReleasedBackupPinHistory(
  db: Database.Database,
  options: BackupPinHistoryPruneOptions = {},
): BackupPinHistoryPruneResult {
  const retentionDays = positiveInteger(options.retentionDays, 7, '备份 pin 保留天数');
  const referenceBatchSize = positiveInteger(options.referenceBatchSize, 1_000, '引用删除批次');
  const entityBatchSize = positiveInteger(options.entityBatchSize, 500, '实体删除批次');
  const maxBatches = positiveInteger(options.maxBatches, 50, '最大批次');
  const current = options.now?.() ?? new Date();
  const cutoff = new Date(current.getTime() - retentionDays * DAY_MS).toISOString();
  const applied = options.apply === true;
  const guards = dependencyGuardSql('p.id');
  if (tableExists(db, 'team_task_principals')) {
    guards.push(`EXISTS (SELECT 1 FROM team_task_principals task
      WHERE task.scopeType = 'backup_pin' AND task.scopeId = p.id)`);
  }
  if (tableExists(db, 'team_uploads')) {
    guards.push(`EXISTS (SELECT 1 FROM team_uploads upload
      WHERE upload.targetResourceType = 'backup_pin' AND upload.targetResourceId = p.id)`);
  }
  const dependencyGuard = guards.join('\nOR ');
  const scopeDependencyGuard = [
    ...dependencyGuardSql('team_resource_scopes.resourceId'),
    ...(tableExists(db, 'team_task_principals') ? [`EXISTS (SELECT 1 FROM team_task_principals task
      WHERE task.scopeType = 'backup_pin' AND task.scopeId = team_resource_scopes.resourceId)`] : []),
    ...(tableExists(db, 'team_uploads') ? [`EXISTS (SELECT 1 FROM team_uploads upload
      WHERE upload.targetResourceType = 'backup_pin'
        AND upload.targetResourceId = team_resource_scopes.resourceId)`] : []),
  ].join('\nOR ');
  const eligibleReferences = Number(db.prepare(`
    SELECT COUNT(*) FROM team_file_references reference
    JOIN team_backup_pins pin ON pin.id = reference.resourceId
    WHERE reference.resourceType = 'backup_pin'
      AND reference.releasedAt IS NOT NULL AND reference.releasedAt <= ?
      AND pin.releasedAt IS NOT NULL AND pin.releasedAt <= ?
  `).pluck().get(cutoff, cutoff));
  const eligiblePins = Number(db.prepare(`
    SELECT COUNT(*) FROM team_backup_pins p
    WHERE p.releasedAt IS NOT NULL AND p.releasedAt <= ?
      AND NOT (${dependencyGuard})
  `).pluck().get(cutoff));
  const eligibleScopes = Number(db.prepare(`
    SELECT COUNT(*) FROM team_backup_pins p
    JOIN team_resource_scopes scope
      ON scope.resourceType = 'backup_pin' AND scope.resourceId = p.id
    WHERE p.releasedAt IS NOT NULL AND p.releasedAt <= ?
      AND NOT (${dependencyGuard})
  `).pluck().get(cutoff));
  const result: BackupPinHistoryPruneResult = {
    applied,
    cutoff,
    eligibleReferences,
    eligiblePins,
    eligibleScopes,
    deletedReferences: 0,
    deletedPins: 0,
    deletedScopes: 0,
    referenceBatches: 0,
    entityBatches: 0,
  };
  if (!applied) return result;

  const deleteReferences = db.prepare(`
    DELETE FROM team_file_references WHERE rowid IN (
      SELECT reference.rowid FROM team_file_references reference
      JOIN team_backup_pins pin ON pin.id = reference.resourceId
      WHERE reference.resourceType = 'backup_pin'
        AND reference.releasedAt IS NOT NULL AND reference.releasedAt <= ?
        AND pin.releasedAt IS NOT NULL AND pin.releasedAt <= ?
      ORDER BY reference.rowid
      LIMIT ?
    )
  `);
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const changes = db.transaction(() => deleteReferences.run(cutoff, cutoff, referenceBatchSize).changes).immediate();
    if (changes === 0) break;
    result.referenceBatches += 1;
    result.deletedReferences += changes;
  }

  const pins = db.prepare(`
    SELECT p.id FROM team_backup_pins p
    WHERE p.releasedAt IS NOT NULL AND p.releasedAt <= ?
      AND NOT (${dependencyGuard})
    ORDER BY p.releasedAt, p.rowid
    LIMIT ?
  `);
  const eligiblePin = db.prepare(`
    SELECT 1 FROM team_backup_pins p
    WHERE p.id = ? AND p.releasedAt IS NOT NULL AND p.releasedAt <= ?
      AND NOT (${dependencyGuard})
  `);
  const deletePin = db.prepare(`
    DELETE FROM team_backup_pins AS p
    WHERE p.id = ? AND p.releasedAt IS NOT NULL AND p.releasedAt <= ?
      AND NOT (${dependencyGuard})
  `);
  const deleteScope = db.prepare(`
    DELETE FROM team_resource_scopes
    WHERE resourceType = 'backup_pin' AND resourceId = ?
      AND NOT (${scopeDependencyGuard})
  `);
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const changed = db.transaction(() => {
      const candidates = pins.all(cutoff, entityBatchSize) as Array<{ id: string }>;
      let pinsDeleted = 0;
      let scopesDeleted = 0;
      for (const candidate of candidates) {
        // Recheck every dependency inside BEGIN IMMEDIATE before removing a
        // released pin or scope. Writes from another connection cannot slip
        // between the check and either delete.
        if (!eligiblePin.get(candidate.id, cutoff)) continue;
        const pinChanges = deletePin.run(candidate.id, cutoff).changes;
        if (pinChanges !== 1) continue;
        pinsDeleted += pinChanges;
        scopesDeleted += deleteScope.run(candidate.id).changes;
      }
      return { pinsDeleted, scopesDeleted };
    }).immediate();
    if (changed.pinsDeleted === 0 && changed.scopesDeleted === 0) break;
    result.entityBatches += 1;
    result.deletedPins += changed.pinsDeleted;
    result.deletedScopes += changed.scopesDeleted;
  }
  return result;
}

interface ScannedManifest {
  type: TeamBackupType;
  backupId: string;
  pinId: string | null;
}

function safeManifestDirectoryName(name: string): string {
  return name.startsWith('.retiring-') ? name.slice('.retiring-'.length)
    : name.startsWith('.') && name.endsWith('.staging') ? name.slice(1, -'.staging'.length)
      : name;
}

async function scanManifestDirectory(
  directory: string,
  entryName: string,
  expectedType: TeamBackupType | null,
  deploymentId: string,
  invalid: string[],
  manifests: ScannedManifest[],
) {
  const manifestPath = path.join(directory, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    invalid.push(directory);
    return false;
  }
  try {
    const manifest = await readJsonFile<TeamBackupManifest>(manifestPath);
    const type = backupType(manifest.type);
    if (manifest.backupId !== safeManifestDirectoryName(entryName) || manifest.deploymentId !== deploymentId
      || (expectedType && manifest.type !== expectedType)
      || !(manifest.pin === null || (typeof manifest.pin?.id === 'string' && manifest.pin.id.length > 0))) {
      throw new Error('manifest mismatch');
    }
    manifests.push({ type, backupId: manifest.backupId, pinId: manifest.pin?.id ?? null });
    return true;
  } catch {
    invalid.push(directory);
    return false;
  }
}

async function scanBackupRoot(
  root: string,
  expectedType: TeamBackupType | null,
  deploymentId: string,
  invalid: string[],
  manifests: ScannedManifest[],
  required: boolean,
): Promise<number> {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) {
    if (required) invalid.push(root);
    return 0;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    invalid.push(root);
    return 0;
  }
  let scanned = 0;
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      invalid.push(candidate);
      continue;
    }
    if (!entry.isDirectory()) {
      if (!entry.name.startsWith('.')) invalid.push(candidate);
      continue;
    }
    if (!expectedType && TEAM_BACKUP_TYPES.includes(entry.name as TeamBackupType)
      && !fs.existsSync(path.join(candidate, 'manifest.json'))) {
      scanned += await scanBackupRoot(candidate, entry.name as TeamBackupType, deploymentId, invalid, manifests, true);
      continue;
    }
    if (entry.name.startsWith('.') && entry.name.endsWith('.staging')
      && !fs.existsSync(path.join(candidate, 'manifest.json'))) continue;
    scanned += 1;
    await scanManifestDirectory(candidate, entry.name, expectedType, deploymentId, invalid, manifests);
  }
  return scanned;
}

async function scanPendingRoot(root: string, pending: Set<string>, invalid: string[], required: boolean): Promise<void> {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) {
    if (required) invalid.push(root);
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    invalid.push(root);
    return;
  }
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      invalid.push(candidate);
      continue;
    }
    if (entry.isDirectory()) {
      await scanPendingRoot(candidate, pending, invalid, false);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const record = await readJsonFile<Record<string, unknown>>(candidate);
      const pinValue = record.pinId ?? (record.pin && typeof record.pin === 'object' ? (record.pin as { id?: unknown }).id : record.pin);
      if (typeof pinValue === 'string' && pinValue.length > 0) pending.add(pinValue);
    } catch {
      invalid.push(candidate);
    }
  }
}

function countByType(
  db: Database.Database,
  manifests: ScannedManifest[],
  activePinIds: Set<string>,
): BackupPinTypeStats[] {
  const byPin = new Map<string, TeamBackupType>();
  for (const manifest of manifests) {
    if (manifest.pinId && !byPin.has(manifest.pinId)) byPin.set(manifest.pinId, manifest.type);
  }
  const rows = new Map<TeamBackupType, BackupPinTypeStats>();
  const readStatus = db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?');
  const readReferences = db.prepare(`SELECT COUNT(*) FROM team_file_references
    WHERE resourceType = 'backup_pin' AND resourceId = ?`).pluck();
  for (const [pinId, type] of byPin) {
    const row = readStatus.get(pinId) as { releasedAt: string | null } | undefined;
    if (!row) continue;
    const current = rows.get(type) ?? {
      type, pins: 0, activePins: 0, releasedPins: 0, fileReferences: 0,
    };
    current.pins += 1;
    if (row.releasedAt === null || activePinIds.has(pinId)) current.activePins += 1;
    else current.releasedPins += 1;
    current.fileReferences += Number(readReferences.get(pinId));
    rows.set(type, current);
  }
  return [...rows.values()].sort((left, right) => left.type.localeCompare(right.type));
}

export async function inspectBackupPinInventory(options: BackupPinInventoryOptions): Promise<BackupPinInventory> {
  safeMaintenanceId(options.deploymentId, 'deploymentId');
  assertNoSymlinkPath(options.backupRoot);
  const invalidEntries: string[] = [];
  const manifests: ScannedManifest[] = [];
  let scannedDirectories = 0;
  for (const type of TEAM_BACKUP_TYPES) {
    scannedDirectories += await scanBackupRoot(
      path.join(options.backupRoot, type), type, options.deploymentId, invalidEntries, manifests, false,
    );
  }
  for (const root of options.scanRoots ?? []) {
    if (!path.isAbsolute(root)) throw new Error('备份扫描根必须是绝对路径');
    scannedDirectories += await scanBackupRoot(root, null, options.deploymentId, invalidEntries, manifests, true);
  }
  const pendingPinIds = new Set<string>();
  await scanPendingRoot(path.join(options.backupRoot, RETIREMENT_INTENT_DIRECTORY), pendingPinIds, invalidEntries, false);
  await scanPendingRoot(path.join(options.backupRoot, DAILY_RETIRED_DIRECTORY), pendingPinIds, invalidEntries, false);
  for (const root of options.pendingRoots ?? []) {
    if (!path.isAbsolute(root)) throw new Error('待完成退役扫描根必须是绝对路径');
    await scanPendingRoot(root, pendingPinIds, invalidEntries, true);
  }
  const pinCounts = options.db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN releasedAt IS NULL THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN releasedAt IS NOT NULL THEN 1 ELSE 0 END) AS released
    FROM team_backup_pins
  `).get() as { total: number; active: number | null; released: number | null };
  const referenceCounts = options.db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN releasedAt IS NULL THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN releasedAt IS NOT NULL THEN 1 ELSE 0 END) AS released
    FROM team_file_references WHERE resourceType = 'backup_pin'
  `).get() as { total: number; active: number | null; released: number | null };
  const activePinIds = new Set(options.db.prepare('SELECT id FROM team_backup_pins WHERE releasedAt IS NULL')
    .pluck().all() as string[]);
  const presentPinIds = new Set(manifests.flatMap((manifest) => manifest.pinId ? [manifest.pinId] : []));
  const missingPinIds = [...activePinIds]
    .filter((pinId) => !presentPinIds.has(pinId) && !pendingPinIds.has(pinId))
    .sort();
  return {
    safeToApply: invalidEntries.length === 0,
    invalidEntries: [...new Set(invalidEntries)].sort(),
    scannedDirectories,
    presentPinIds,
    pendingPinIds,
    activePinIds,
    missingPinIds,
    stats: {
      pinsTotal: Number(pinCounts.total),
      pinsActive: Number(pinCounts.active ?? 0),
      pinsReleased: Number(pinCounts.released ?? 0),
      referencesTotal: Number(referenceCounts.total),
      referencesActive: Number(referenceCounts.active ?? 0),
      referencesReleased: Number(referenceCounts.released ?? 0),
      byBackupType: countByType(options.db, manifests, activePinIds),
    },
  };
}

export async function releaseMissingBackupPins(
  options: ReleaseMissingBackupPinsOptions,
): Promise<ReleaseMissingBackupPinsResult> {
  if (options.principal.role !== 'admin') throw new Error('仅管理员可释放备份 pin');
  const pinIds = [...new Set(options.pinIds)];
  if (pinIds.length === 0) throw new Error('必须逐个指定要释放的备份 pin');
  if (options.completeScan !== true) throw new Error('释放前必须确认已扫描全部备份及归档根');
  const inventory = await inspectBackupPinInventory(options);
  if (!inventory.safeToApply) throw new Error('无法安全核对全部备份目录，拒绝释放任何 pin');
  const releasedPinIds: string[] = [];
  const refused: ReleaseMissingBackupPinsResult['refused'] = [];
  for (const pinId of pinIds) {
    if (!inventory.activePinIds.has(pinId)) refused.push({ pinId, reason: 'not_active' });
    else if (inventory.presentPinIds.has(pinId)) refused.push({ pinId, reason: 'backup_present' });
    else if (inventory.pendingPinIds.has(pinId)) refused.push({ pinId, reason: 'retirement_pending' });
    else {
      releaseBackupPin(options.db, options.principal, pinId, options.now);
      releasedPinIds.push(pinId);
    }
  }
  return { inventory, releasedPinIds, refused };
}
