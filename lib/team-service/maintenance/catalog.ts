import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createTeamBackupVerifier, TEAM_BACKUP_TYPES, type TeamBackupManifest, type TeamBackupSuccess } from './backup.ts';
import { assertNoSymlinkPath, assertPathInside, safeMaintenanceId, sha256Text } from './paths.ts';

export interface TeamBackupListItem {
  id: string;
  type: TeamBackupManifest['type'];
  createdAt: string;
  totalBytes: number;
  newMediaBytes?: number;
  newSnapshotBytes?: number;
  baseId?: string;
  verification: 'verified' | 'invalid' | 'pending';
  verifiedAt: string | null;
  restorable: boolean;
  compatible: boolean;
  releaseId: string | null;
  scope: '整套项目、资源、任务、文件与执行引用';
  newerDataPolicy: '不会自动合并；保留在还原前备份及受保护旧数据根';
}

export function backupDirectory(backupRoot: string, type: TeamBackupManifest['type'], id: string): string {
  if (!TEAM_BACKUP_TYPES.includes(type)) throw new Error('备份类型无效');
  safeMaintenanceId(id, 'backupId');
  const root = path.resolve(backupRoot, type);
  return assertPathInside(root, path.join(root, id));
}

export interface BackupListOptions {
  summary?: boolean;
  only?: { type: string; id: string };
}

/** 备份概览只展示写入时的回执，不能用来准许还原。历史备份从哈希匹配的清单读取版本。 */
async function readSummary(directory: string, success: TeamBackupSuccess) {
  if (success.summary) return success.summary;
  const file = path.join(directory, 'manifest.json');
  assertNoSymlinkPath(file);
  const contents = await fsPromises.readFile(file, 'utf8');
  if (sha256Text(contents) !== success.manifestSha256) throw new Error('清单校验失败');
  const manifest = JSON.parse(contents) as TeamBackupManifest;
  if (manifest.backupId !== success.backupId || manifest.type !== success.type) throw new Error('回执与清单不符');
  return { deploymentId: manifest.deploymentId, createdAt: manifest.createdAt, release: manifest.release,
    baseId: manifest.incremental?.base.backupId };
}

export async function listTeamBackups(backupRoot: string, deploymentId: string,
  currentRelease?: { releaseId: string; packageSha256: string }, options: BackupListOptions = {},
): Promise<{ backups: TeamBackupListItem[] }> {
  const backups: TeamBackupListItem[] = [];
  const verify = createTeamBackupVerifier();
  for (const type of TEAM_BACKUP_TYPES) {
    if (options.only && options.only.type !== type) continue;
    const typeRoot = path.join(backupRoot, type);
    if (!fs.existsSync(typeRoot)) continue;
    assertNoSymlinkPath(typeRoot);
    for (const entry of await fsPromises.readdir(typeRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (options.only && options.only.id !== entry.name) continue;
      try { safeMaintenanceId(entry.name, 'backupId'); } catch { continue; }
      const directory = backupDirectory(backupRoot, type, entry.name);
      try {
        const receipt = path.join(directory, 'success.json');
        assertNoSymlinkPath(receipt);
        const success = JSON.parse(await fsPromises.readFile(receipt, 'utf8')) as TeamBackupSuccess;
        if (success.status !== 'success' || success.backupId !== entry.name || success.type !== type
          || !Number.isFinite(Date.parse(success.verifiedAt)) || !Number.isSafeInteger(success.totalBytes) || success.totalBytes < 0) {
          throw new Error('无有效备份回执');
        }
        const verified = options.summary ? null : await verify(directory);
        if (verified && !verified.verified) throw new Error('备份复核失败');
        const manifest = verified ? verified.manifest : await readSummary(directory, success);
        const baseId = verified ? verified.manifest.incremental?.base.backupId : success.summary?.baseId;
        if (manifest.deploymentId !== deploymentId || !Number.isFinite(Date.parse(manifest.createdAt))) throw new Error('部署或日期不匹配');
        const compatible = !currentRelease || (manifest.release.releaseId === currentRelease.releaseId
          && manifest.release.packageSha256 === currentRelease.packageSha256);
        backups.push({
          id: entry.name, type, createdAt: manifest.createdAt, totalBytes: success.totalBytes,
          ...(success.newMediaBytes !== undefined ? { newMediaBytes: success.newMediaBytes } : {}),
          ...(success.newSnapshotBytes !== undefined ? { newSnapshotBytes: success.newSnapshotBytes } : {}),
          ...(baseId ? { baseId } : {}),
          verification: verified ? 'verified' : 'pending', verifiedAt: success.verifiedAt, restorable: !!verified && compatible,
          compatible, releaseId: manifest.release.releaseId,
          scope: '整套项目、资源、任务、文件与执行引用', newerDataPolicy: '不会自动合并；保留在还原前备份及受保护旧数据根',
        });
      } catch {
        backups.push({ id: entry.name, type, createdAt: '', totalBytes: 0, verification: 'invalid', verifiedAt: null, restorable: false,
            compatible: false, releaseId: null, scope: '整套项目、资源、任务、文件与执行引用', newerDataPolicy: '不会自动合并；保留在还原前备份及受保护旧数据根' });
      }
    }
  }
  backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
  return { backups };
}
