import type Database from 'better-sqlite3';

/**
 * 只用于可在下一轮重试的同步领取事务。后台定时器和 HTTP 共用主线程，
 * 在这里等待写锁会同时阻塞所有请求。执行器与用户操作仍使用原等待时间。
 */
export function trySchedulerClaim<T>(
  db: Database.Database,
  claim: () => T extends PromiseLike<unknown> ? never : T,
): T | null {
  if (db.inTransaction) return claim();
  const previous = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma('busy_timeout = 0');
  try {
    return claim();
  } catch (error) {
    if (!db.inTransaction && (error as { code?: string } | null)?.code === 'SQLITE_BUSY') return null;
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${previous}`);
  }
}
