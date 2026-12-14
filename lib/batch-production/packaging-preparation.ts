import type Database from 'better-sqlite3';

// 调度器和 /start 可使用同一文件的不同连接。只共享在途动作，不缓存用户数据。
const pendingKey = Symbol.for('creative-studio.batch.packaging-preparation');
type Pending = Map<string | Database.Database, Map<string, Set<Promise<void>>>>;
const scope = globalThis as typeof globalThis & { [pendingKey]?: Pending };
const pending: Pending = scope[pendingKey] ??= new Map();

function databaseKey(db: Database.Database) {
  return db.memory || !db.name ? db : db.name;
}

export async function prepareBatchPoints(
  db: Database.Database, versionId: string, prepare: () => Promise<void>,
): Promise<void> {
  const key = databaseKey(db);
  let versions = pending.get(key);
  if (!versions) pending.set(key, versions = new Map());
  let jobs = versions.get(versionId);
  if (!jobs) versions.set(versionId, jobs = new Set());
  const job = Promise.resolve().then(prepare);
  jobs.add(job);
  try {
    await job;
  } finally {
    jobs.delete(job);
    if (!jobs.size) versions.delete(versionId);
    if (!versions.size) pending.delete(key);
  }
}

/** 分配前仅等本次在途的卖点，失败或重启后直接用已有候选。绝不从读路径发起请求。 */
export async function waitForBatchPoints(db: Database.Database, versionId: string): Promise<void> {
  const jobs = pending.get(databaseKey(db))?.get(versionId);
  if (!jobs?.size) return;
  // 上游排队、网关异常都不能无限阻塞首次分配。超时不触发任何重提。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 30_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
