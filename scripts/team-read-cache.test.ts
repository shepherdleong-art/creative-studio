import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { TeamReadCacheDefinition } from '../lib/team-service/read-cache-definitions.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-team-read-cache-'));
const previousRoot = process.env.CREATIVE_STUDIO_DATA_ROOT;
process.env.CREATIVE_STUDIO_DATA_ROOT = root;

const {
  TEAM_READ_CACHE_DEFINITIONS,
  TEAM_READ_CACHE_DOMAINS,
  teamReadCacheTriggerNames,
} = await import('../lib/team-service/read-cache-definitions.ts');
const {
  checkTeamReadCacheHealth,
  createTeamReadCache,
} = await import('../lib/team-service/model-option-cache.ts');
const { TEAM_SERVICE_MIGRATIONS } = await import('../lib/team-service/schema.ts');
const { EXECUTION_MIGRATIONS } = await import('../lib/media-core/execution/schema.ts');
const {
  TEAM_READ_CACHE_TEAM_SCHEMA_SQL,
  EXECUTION_READ_CACHE_SCHEMA_SQL,
} = await import('../lib/schema-upgrade/read-cache-published-schema.ts');

const definitions = Object.values(TEAM_READ_CACHE_DEFINITIONS) as TeamReadCacheDefinition[];

function sourceColumns(): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const definition of definitions) {
    for (const source of definition.sources) {
      const columns = tables.get(source.table) ?? new Set<string>();
      columns.add('id');
      columns.add('value');
      for (const column of source.updateColumns ?? []) columns.add(column);
      tables.set(source.table, columns);
    }
  }
  tables.get('execution_attempts')?.add('leaseUntil');
  return tables;
}

function createSourceTables(db: Database.Database, options: { execution: boolean }): void {
  for (const [table, columns] of sourceColumns()) {
    if (table.startsWith('execution_') !== options.execution) continue;
    db.exec(`CREATE TABLE IF NOT EXISTS "${table}" (
      ${[...columns].map((column) => `"${column}" TEXT`).join(',\n      ')}
    )`);
  }
}

function applyMigration(db: Database.Database, migration: { sql: string; run?: (db: Database.Database) => void }): void {
  db.exec(migration.sql);
  migration.run?.(db);
}

function triggerExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name));
}

const dbPath = path.join(root, 'cache.db');
const db = new Database(dbPath);
const writer = new Database(dbPath);

try {
  createSourceTables(db, { execution: false });

  const teamMigration = TEAM_SERVICE_MIGRATIONS.find((migration) => migration.version === 19);
  assert.ok(teamMigration, 'team-service migration 19 must exist');
  assert.equal(teamMigration.sql, TEAM_READ_CACHE_TEAM_SCHEMA_SQL,
    'team migration must consume the frozen published SQL literal');
  applyMigration(db, teamMigration);
  assert.ok(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_cache_versions'").get(),
    'team migration must create team_cache_versions',
  );
  const seededDomains = new Set(
    (db.prepare('SELECT domain FROM team_cache_versions').all() as Array<{ domain: string }>)
      .map((row) => row.domain),
  );
  for (const domain of Object.values(TEAM_READ_CACHE_DOMAINS)) {
    assert.ok(seededDomains.has(domain), `team migration must seed ${domain}`);
  }
  for (const definition of definitions) {
    const executionTriggerNames = teamReadCacheTriggerNames(definition)
      .filter((name) => name.includes('execution_'));
    for (const triggerName of executionTriggerNames) {
      assert.equal(
        triggerExists(db, triggerName),
        false,
        'team migration cannot attach triggers before execution tables exist',
      );
    }
  }

  createSourceTables(db, { execution: true });
  const executionMigration = EXECUTION_MIGRATIONS.find((migration) => migration.version === 18);
  assert.ok(executionMigration, 'execution migration 18 must exist');
  assert.equal(executionMigration.sql, EXECUTION_READ_CACHE_SCHEMA_SQL,
    'execution migration must consume the frozen published SQL literal');
  assert.equal(executionMigration.run, undefined,
    'execution migration must not execute live cache-definition logic');
  applyMigration(db, executionMigration);

  for (const definition of definitions) {
    for (const triggerName of teamReadCacheTriggerNames(definition)) {
      assert.ok(triggerExists(db, triggerName), `missing trigger ${triggerName}`);
    }
  }
  const publishedSource = fs.readFileSync(
    path.join(repoRoot, 'lib/schema-upgrade/read-cache-published-schema.ts'),
    'utf8',
  );
  assert.doesNotMatch(publishedSource, /read-cache-definitions|TEAM_READ_CACHE_(?:DEFINITIONS|DOMAINS)/,
    'published migration SQL must not depend on live cache definitions');
  const selectedUpdateTrigger = teamReadCacheTriggerNames(
    TEAM_READ_CACHE_DEFINITIONS.attemptAggregates,
  ).find((name) => name.includes('execution_attempts') && name.endsWith('_update'));
  assert.ok(selectedUpdateTrigger);
  const selectedUpdateSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
  ).pluck().get(selectedUpdateTrigger) as string;
  assert.match(selectedUpdateSql, /AFTER UPDATE OF/i);

  for (const definition of definitions) {
    for (const source of definition.sources) {
      const cache = createTeamReadCache(definition);
      let loads = 0;
      const read = () => cache(db, `source:${definition.name}:${source.table}`, () => {
        loads += 1;
        return loads;
      });

      db.prepare(`DELETE FROM "${source.table}"`).run();
      assert.equal(read(), 1);
      assert.equal(read(), 1, `${definition.name} must cache before ${source.table} insert`);

      const initialId = `insert:${definition.name}:${source.table}`;
      db.prepare(`INSERT INTO "${source.table}" ("id") VALUES (?)`).run(initialId);
      assert.equal(read(), 2, `${source.table} insert must invalidate ${definition.name}`);

      assert.equal(read(), 2);
      const updateColumn = source.updateColumns?.[0] ?? 'value';
      const updatedId = updateColumn === 'id'
        ? `update:${definition.name}:${source.table}`
        : initialId;
      db.prepare(`UPDATE "${source.table}" SET "${updateColumn}" = ? WHERE "id" = ?`)
        .run(updatedId, initialId);
      assert.equal(read(), 3, `${source.table}.${updateColumn} update must invalidate ${definition.name}`);

      assert.equal(read(), 3);
      db.prepare(`DELETE FROM "${source.table}" WHERE "id" = ?`).run(updatedId);
      assert.equal(read(), 4, `${source.table} delete must invalidate ${definition.name}`);
    }
  }

  {
    const definition = TEAM_READ_CACHE_DEFINITIONS.attemptAggregates;
    const cache = createTeamReadCache(definition);
    let loads = 0;
    const read = () => cache(db, 'unrelated-table', () => {
      loads += 1;
      return loads;
    });
    db.exec('CREATE TABLE IF NOT EXISTS job_logs (id TEXT PRIMARY KEY, value TEXT)');
    db.prepare('DELETE FROM execution_attempts').run();
    assert.equal(read(), 1);
    assert.equal(read(), 1);
    db.prepare("INSERT INTO job_logs (id, value) VALUES ('log-1', 'noise')").run();
    assert.equal(read(), 1, 'unrelated writes must not invalidate the cache');
  }

  {
    const definition = TEAM_READ_CACHE_DEFINITIONS.attemptAggregates;
    const cache = createTeamReadCache(definition);
    let loads = 0;
    const read = () => cache(db, 'another-connection', () => {
      loads += 1;
      return loads;
    });
    db.prepare('DELETE FROM execution_attempts').run();
    assert.equal(read(), 1);
    assert.equal(read(), 1);
    writer.prepare("INSERT INTO execution_attempts (id, leaseUntil) VALUES ('external-1', 'lease')").run();
    assert.equal(read(), 2, 'another database connection must invalidate through its trigger');
  }

  {
    const definition = TEAM_READ_CACHE_DEFINITIONS.attemptAggregates;
    const cache = createTeamReadCache(definition);
    let loads = 0;
    const read = () => cache(db, 'selected-update-columns', () => {
      loads += 1;
      return loads;
    });
    db.prepare('DELETE FROM execution_attempts').run();
    db.prepare("INSERT INTO execution_attempts (id, costState, leaseUntil) VALUES ('hot-1', 'estimated', 'lease-1')").run();
    assert.equal(read(), 1);
    db.prepare("UPDATE execution_attempts SET leaseUntil = 'lease-2' WHERE id = 'hot-1'").run();
    assert.equal(read(), 1, 'lease-only updates must not invalidate usage aggregates');
    db.prepare("UPDATE execution_attempts SET costState = 'settled' WHERE id = 'hot-1'").run();
    assert.equal(read(), 2, 'result-affecting columns must invalidate usage aggregates');
  }

  {
    const definition = TEAM_READ_CACHE_DEFINITIONS.usageModelOptions;
    const cache = createTeamReadCache(definition);
    let loads = 0;
    const read = () => cache(db, 'missing-trigger', () => {
      loads += 1;
      return loads;
    });
    assert.equal(read(), 1);
    assert.equal(read(), 1);

    const missingTrigger = teamReadCacheTriggerNames(definition)[0];
    db.exec(`DROP TRIGGER "${missingTrigger}"`);
    const warnings: string[] = [];
    const health = checkTeamReadCacheHealth(db, (message) => warnings.push(message));
    assert.equal(health.find((item) => item.name === definition.name)?.enabled, false);
    assert.equal(
      health.find((item) => item.name === TEAM_READ_CACHE_DEFINITIONS.historicalModelOptions.name)?.enabled,
      true,
      'a missing trigger must disable only the affected cache',
    );
    assert.ok(warnings.some((message) => message.includes(definition.name) && message.includes(missingTrigger)));

    assert.equal(read(), 2, 'cache must bypass after its trigger disappears');
    assert.equal(read(), 3, 'cache must remain bypassed while triggers are missing');
  }

  {
    const definition = {
      name: 'lru-test',
      domains: [TEAM_READ_CACHE_DOMAINS.usageModelOptions],
      sources: [],
      maxEntries: 2,
    } satisfies TeamReadCacheDefinition;
    const cache = createTeamReadCache(definition);
    const loads = new Map<string, number>();
    const read = (scope: string) => cache(db, scope, () => {
      const next = (loads.get(scope) ?? 0) + 1;
      loads.set(scope, next);
      return next;
    });

    assert.equal(read('self:2026-11'), 1);
    assert.equal(read('team:2026-11'), 1);
    assert.equal(read('self:2026-11'), 1);
    assert.equal(read('self:2026-10'), 1);
    assert.equal(read('self:2026-11'), 1, 'recent self team-period key must remain cached');
    assert.equal(read('team:2026-11'), 2, 'least-recently-used key must be evicted first');
  }

  console.log('team read cache tests passed');
} finally {
  writer.close();
  db.close();
  if (previousRoot === undefined) delete process.env.CREATIVE_STUDIO_DATA_ROOT;
  else process.env.CREATIVE_STUDIO_DATA_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
}
