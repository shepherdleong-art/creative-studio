import path from 'node:path';
import { createHash } from 'node:crypto';

export function schemaUpgradeRuntimePaths(root: string, env: Partial<NodeJS.ProcessEnv> = process.env) {
  // 离线演练或其他数据根必须拥有独立的快照和清理范围。锁与审计继续跟随业务库。
  const managed = env.CREATIVE_STUDIO_MAINTENANCE_BACKUP_ROOT;
  const active = env.CREATIVE_STUDIO_DATA_ROOT;
  let backupRoot = path.join(root, 'data', 'backups', 'schema-upgrades');
  if (env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server' && active && managed
    && path.relative(path.resolve(active), path.resolve(root)) === '') {
    if (!path.isAbsolute(managed)) throw new Error('受管备份根必须是绝对路径');
    const identity = createHash('sha256').update(path.resolve(root)).digest('hex');
    backupRoot = path.join(managed, 'schema-upgrades', identity);
  }
  return {
    backupRoot,
    lockDatabasePath: path.join(root, 'data', 'schema-upgrade.lock.db'),
    auditFilePath: path.join(root, 'storage', 'logs', 'schema-upgrades.jsonl'),
  };
}

export function cacheSuccessfulReadiness<T extends { available: boolean }>(
  check: () => Promise<T>,
): () => Promise<T> {
  let readinessPromise: Promise<T> | null = null;
  return () => {
    if (!readinessPromise) {
      readinessPromise = check().then((result) => {
        if (!result.available) readinessPromise = null;
        return result;
      }, (error) => {
        readinessPromise = null;
        throw error;
      });
    }
    return readinessPromise;
  };
}
