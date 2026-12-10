import type Database from 'better-sqlite3';

interface CacheEntry {
  revision: string;
  value: unknown;
}

export function createTeamReadCache(maxEntries: number) {
  const connections = new WeakMap<Database.Database, Map<string, CacheEntry>>();

  /** 在同一个读快照内检查本连接写入数、外部提交版本和表结构版本。 */
  return function readCached<T>(
    db: Database.Database,
    scope: string,
    loader: () => T,
    ownReadTransaction = false,
  ): T {
    // 调用方的写事务可能回滚，不能把它的临时结果带到下一次请求。
    if (db.inTransaction && !ownReadTransaction) return loader();
    const read = () => {
      const revision = [
        db.prepare('SELECT total_changes()').pluck().get(),
        db.pragma('data_version', { simple: true }),
        db.pragma('schema_version', { simple: true }),
      ].join('/');
      let entries = connections.get(db);
      if (!entries) {
        entries = new Map();
        connections.set(db, entries);
      }
      const cached = entries.get(scope);
      if (cached?.revision === revision) return cached.value as T;
      const value = loader();
      if (entries.size >= maxEntries && !entries.has(scope)) entries.clear();
      entries.set(scope, { revision, value });
      return value;
    };
    return db.inTransaction ? read() : db.transaction(read).deferred();
  };
}

export const readModelOptionsCached = createTeamReadCache(32);
