import type Database from 'better-sqlite3';
import { tableExists, tableHasColumn } from './usage-sql.ts';

/**
 * 模型选项增量缓存（02 / 03 号票）。
 *
 * 「可选模型」下拉必须覆盖授权范围内**全部历史模型**，但每次翻页/搜索都全表扫一遍
 * `execution_operations.providerSnapshotJson` 是不可接受的。这里按「数据库连接 + 授权范围」
 * 维护候选集，并用一组**很便宜**的读路径指纹判断能否复用：
 *
 * - 追加：`MAX(rowid)` 与 `COUNT(*)` 同时前进，只增量读新增行再并入候选集；
 * - 删除：`COUNT(*)` 减少或 `MAX(rowid)` 回退 —— 无法证明候选仍有效，整体重查；
 * - 原地更新：`execution_operations.updatedAt` 的 `MAX`（走 v14 前的 `updated` 索引）与
 *   供应商表的列指纹（行数 + 名称/模型长度和）变化即视为失效，整体重查；
 * - 成员关联变化：`team_users` 的行数与 `MAX(rowid)` 也进指纹。
 *
 * 指纹里任何一项与缓存不一致就走实时查询，绝不返回无法证明仍然有效的候选集。
 * `invalidateModelOptionCache()` 供写路径（供应商保存、成员变更）主动清仓。
 */
interface CacheEntry<T> {
  watermark: string;
  rowids: Record<string, number>;
  value: T;
}

const CACHE_KEY = Symbol.for('creative-studio.team-model-option-cache');
const MAX_SCOPE_ENTRIES = 32;

function cacheStore(): WeakMap<object, Map<string, CacheEntry<unknown>>> {
  const globals = globalThis as unknown as Record<symbol, WeakMap<object, Map<string, CacheEntry<unknown>>> | undefined>;
  return (globals[CACHE_KEY] ??= new WeakMap());
}

function scopeMap(db: Database.Database): Map<string, CacheEntry<unknown>> {
  const store = cacheStore();
  let map = store.get(db);
  if (!map) {
    map = new Map();
    store.set(db, map);
  }
  return map;
}

/** 清空所有连接的模型选项缓存（供应商配置或成员关系写入后调用）。 */
export function invalidateModelOptionCache(db?: Database.Database): void {
  if (db) {
    cacheStore().delete(db);
    return;
  }
  const globals = globalThis as unknown as Record<symbol, unknown>;
  delete globals[CACHE_KEY];
}

function rowStats(db: Database.Database, table: string): { maxRowid: number; count: number } | null {
  if (!tableExists(db, table)) return null;
  try {
    const row = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS maxRowid, COUNT(*) AS count FROM ${table}`)
      .get() as { maxRowid: number; count: number };
    return { maxRowid: Number(row.maxRowid), count: Number(row.count) };
  } catch {
    return null;
  }
}

function lengthFingerprint(db: Database.Database, table: string, columns: string[]): string {
  const present = columns.filter((column) => tableHasColumn(db, table, column));
  if (present.length === 0) return '0/0';
  const parts = present.map((column) => `COALESCE(SUM(LENGTH(COALESCE(${column}, ''))), 0)`);
  try {
    const row = db.prepare(`SELECT ${parts.join(', ')} FROM ${table}`).get() as Record<string, number>;
    return Object.values(row).map((value) => Number(value)).join('/');
  } catch {
    return '0/0';
  }
}

const TRACKED_TABLES = [
  'execution_attempts',
  'execution_operations',
  'execution_media_tasks',
  'jobs',
  'video_jobs',
  'team_users',
] as const;

interface Watermark {
  key: string;
  rowids: Record<string, number>;
}

function readWatermark(db: Database.Database): Watermark {
  const rowids: Record<string, number> = {};
  const parts: string[] = [];
  for (const table of TRACKED_TABLES) {
    const stats = rowStats(db, table);
    if (!stats) continue;
    rowids[table] = stats.maxRowid;
    parts.push(`${table}:${stats.maxRowid}/${stats.count}`);
  }
  // `updatedAt` 走 `idx_execution_operations_updated`，用于识别原地改写。
  if (tableExists(db, 'execution_operations') && tableHasColumn(db, 'execution_operations', 'updatedAt')) {
    const row = db.prepare('SELECT COALESCE(MAX(updatedAt), \'\') AS latest FROM execution_operations')
      .get() as { latest: string };
    parts.push(`ops-updated:${row.latest}`);
  }
  for (const table of ['providers', 'video_providers', 'script_providers', 'final_edit_tts_providers']) {
    const stats = rowStats(db, table);
    if (!stats) continue;
    parts.push(`${table}:${stats.count}:${lengthFingerprint(db, table, ['name', 'model', 'defaultModel'])}`);
  }
  return { key: parts.join('|'), rowids };
}

/**
 * 读取「授权范围内完整候选模型选项」。`loader` 是**首次**或在无法证明候选仍有效时的实时查询。
 *
 * 复用条件：读路径指纹（各来源表的 `MAX(rowid)/COUNT(*)`、`execution_operations.updatedAt`
 * 最大值、供应商表列指纹）与上次完全一致。否则重新执行 `loader()`——追加、原地更新、删除
 * 与成员关联变化都会让指纹前进或回退，任何一项不一致都不会返回旧候选集。
 */
export function readModelOptionsCached<T>(
  db: Database.Database,
  scope: string,
  loader: () => T,
): T {
  const watermark = readWatermark(db);
  const map = scopeMap(db);
  const cached = map.get(scope) as CacheEntry<T> | undefined;
  if (cached && cached.watermark === watermark.key) return cached.value;
  const value = loader();
  if (map.size >= MAX_SCOPE_ENTRIES) map.clear();
  map.set(scope, { watermark: watermark.key, rowids: watermark.rowids, value });
  return value;
}
