import type Database from 'better-sqlite3';
import {
  TEAM_READ_CACHE_DEFINITIONS,
  TEAM_READ_CACHE_DOMAINS,
  teamReadCacheTriggerName,
  type TeamReadCacheDomain,
} from './read-cache-definitions.ts';

const CACHE_DOMAINS = Object.values(TEAM_READ_CACHE_DOMAINS);

export const TEAM_READ_CACHE_VERSION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS team_cache_versions (
    domain TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0)
  );
  INSERT OR IGNORE INTO team_cache_versions (domain, version)
  VALUES ${CACHE_DOMAINS.map((domain) => `('${domain}', 0)`).join(', ')};
`;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
}

function incrementDomainSql(domain: TeamReadCacheDomain): string {
  return `INSERT INTO team_cache_versions (domain, version) VALUES ('${domain}', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;`;
}

function triggerSql(options: {
  domain: TeamReadCacheDomain;
  table: string;
  event: 'insert' | 'update' | 'delete';
  updateColumns?: readonly string[];
}): string {
  const { domain, table, event, updateColumns } = options;
  const name = quoteIdentifier(teamReadCacheTriggerName(domain, table, event));
  const updateOf = event === 'update' && updateColumns?.length
    ? ` OF ${updateColumns.map(quoteIdentifier).join(', ')}`
    : '';
  return `CREATE TRIGGER IF NOT EXISTS ${name}
    AFTER ${event.toUpperCase()}${updateOf} ON ${quoteIdentifier(table)}
    BEGIN
      ${incrementDomainSql(domain)}
    END;`;
}

/**
 * Install the version table, seed every domain, and add idempotent triggers to
 * every currently existing source table. Missing optional tables are skipped so
 * the team migration can run before the execution schema on a fresh database.
 */
export function installTeamReadCacheTriggers(db: Database.Database): void {
  db.exec(TEAM_READ_CACHE_VERSION_SCHEMA_SQL);

  const sources = new Map<string, {
    domain: TeamReadCacheDomain;
    table: string;
    updateColumns: Set<string> | null;
  }>();
  for (const definition of Object.values(TEAM_READ_CACHE_DEFINITIONS)) {
    for (const domain of definition.domains) {
      for (const source of definition.sources) {
        const key = `${domain}:${source.table}`;
        const existing = sources.get(key);
        const updateColumns = source.updateColumns?.length
          ? new Set(source.updateColumns)
          : null;
        if (!existing) {
          sources.set(key, {
            domain,
            table: source.table,
            updateColumns: updateColumns ? new Set(updateColumns) : null,
          });
        } else if (existing.updateColumns && updateColumns) {
          for (const column of updateColumns) existing.updateColumns.add(column);
        } else {
          existing.updateColumns = null;
        }
      }
    }
  }

  for (const source of sources.values()) {
    if (!tableExists(db, source.table)) continue;
    const columns = tableColumns(db, source.table);
    const updateColumns = source.updateColumns
      ? [...source.updateColumns].filter((column) => columns.has(column))
      : undefined;
    for (const event of ['insert', 'update', 'delete'] as const) {
      db.exec(triggerSql({
        domain: source.domain,
        table: source.table,
        event,
        updateColumns: event === 'update' ? updateColumns : undefined,
      }));
    }
  }
}
