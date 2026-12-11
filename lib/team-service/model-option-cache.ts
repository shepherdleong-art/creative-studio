import type Database from 'better-sqlite3';
import {
  TEAM_READ_CACHE_DEFINITIONS,
  teamReadCacheTriggerName,
  teamReadCacheTriggerNames,
  type TeamReadCacheDefinition,
} from './read-cache-definitions.ts';

interface CacheEntry {
  revision: string;
  value: unknown;
}

interface ConnectionCacheState {
  entries: Map<string, Map<string, CacheEntry>>;
  health: Map<string, TeamReadCacheHealth>;
}

export interface TeamReadCacheHealth {
  name: string;
  enabled: boolean;
  missingTriggers: string[];
}

const connections = new WeakMap<Database.Database, ConnectionCacheState>();
const defaultWarning = (message: string) => console.warn(message);

function stateFor(db: Database.Database): ConnectionCacheState {
  let state = connections.get(db);
  if (!state) {
    state = { entries: new Map(), health: new Map() };
    connections.set(db, state);
  }
  return state;
}

function triggerExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?",
  ).get(name));
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function missingTriggersFor(db: Database.Database, definition: TeamReadCacheDefinition): string[] {
  const missing: string[] = [];
  for (const domain of definition.domains) {
    for (const source of definition.sources) {
      // Optional joins are omitted by the loaders when their table is absent.
      // Only a present source table without its trigger indicates lost schema.
      if (!tableExists(db, source.table)) continue;
      for (const event of ['insert', 'update', 'delete'] as const) {
        const name = teamReadCacheTriggerName(domain, source.table, event);
        if (!triggerExists(db, name)) missing.push(name);
      }
    }
  }
  return missing;
}

function inspectHealth(
  db: Database.Database,
  definition: TeamReadCacheDefinition,
  warn: (message: string) => void,
): TeamReadCacheHealth {
  const versionTableExists = Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_cache_versions'",
  ).get());
  const missingTriggers = versionTableExists
    ? missingTriggersFor(db, definition)
    : ['team_cache_versions', ...teamReadCacheTriggerNames(definition)];
  const result = {
    name: definition.name,
    enabled: missingTriggers.length === 0,
    missingTriggers,
  };
  const state = stateFor(db);
  state.health.set(definition.name, result);
  state.entries.get(definition.name)?.clear();
  if (!result.enabled) {
    warn(`[team-read-cache] ${definition.name} 已停用：缺少触发器 ${missingTriggers.join(', ')}`);
  }
  return result;
}

/**
 * Startup self-check for every cache. Missing triggers disable only the
 * affected cache and are deliberately not repaired here, so a table rebuild
 * cannot silently restore caching with stale semantics.
 */
export function checkTeamReadCacheHealth(
  db: Database.Database,
  warn: (message: string) => void = defaultWarning,
): TeamReadCacheHealth[] {
  return Object.values(TEAM_READ_CACHE_DEFINITIONS)
    .map((definition) => inspectHealth(db, definition, warn));
}

function domainRevision(db: Database.Database, definition: TeamReadCacheDefinition): string {
  const placeholders = definition.domains.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT domain, version FROM team_cache_versions
    WHERE domain IN (${placeholders})
  `).all(...definition.domains) as Array<{ domain: string; version: number }>;
  const versions = new Map(rows.map((row) => [row.domain, Number(row.version)]));
  return definition.domains
    .map((domain) => `${domain}:${versions.get(domain) ?? 0}`)
    .join('/');
}

export function createTeamReadCache(definition: TeamReadCacheDefinition) {
  if (!Number.isInteger(definition.maxEntries) || definition.maxEntries < 1) {
    throw new Error(`${definition.name} 缓存容量必须是正整数`);
  }

  return function readCached<T>(
    db: Database.Database,
    scope: string,
    loader: () => T,
    ownReadTransaction = false,
  ): T {
    // A caller's write transaction may roll back; do not carry its temporary
    // result into the next request.
    if (db.inTransaction && !ownReadTransaction) return loader();
    const read = () => {
      const state = stateFor(db);
      const health = state.health.get(definition.name)
        ?? inspectHealth(db, definition, defaultWarning);
      if (!health.enabled) return loader();

      let entries = state.entries.get(definition.name);
      if (!entries) {
        entries = new Map();
        state.entries.set(definition.name, entries);
      }
      const revision = domainRevision(db, definition);
      const cached = entries.get(scope);
      if (cached?.revision === revision) {
        entries.delete(scope);
        entries.set(scope, cached);
        return cached.value as T;
      }

      const value = loader();
      if (!entries.has(scope) && entries.size >= definition.maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(scope, { revision, value });
      return value;
    };
    return db.inTransaction ? read() : db.transaction(read).deferred();
  };
}

export const readUsageModelOptionsCached = createTeamReadCache(
  TEAM_READ_CACHE_DEFINITIONS.usageModelOptions,
);

export const readHistoricalModelOptionsCached = createTeamReadCache(
  TEAM_READ_CACHE_DEFINITIONS.historicalModelOptions,
);

export const readAttemptAggregatesCached = createTeamReadCache(
  TEAM_READ_CACHE_DEFINITIONS.attemptAggregates,
);

export const readProductionTaskSelectionCached = createTeamReadCache(
  TEAM_READ_CACHE_DEFINITIONS.productionTaskSelection,
);

// Compatibility alias for callers that still use the original generic name.
export const readModelOptionsCached = readUsageModelOptionsCached;
