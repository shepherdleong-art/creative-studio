import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import {
  extractExecutionPayloads,
  normalizeJsonSnapshot,
  restoreStoredSnapshot,
  snapshotSha256,
  writeExecutionPayloads,
} from '../../lib/media-core/execution/payloads.ts';
import { listTeamModelOptions, type TeamModelOption } from '../../lib/team-service/model-permissions.ts';
import {
  queryTeamFilmCost,
  type TeamFilmCostCategorySummary,
  type TeamFilmCostMemberSummary,
  type TeamFilmCostTotals,
} from '../../lib/team-service/film-cost.ts';
import { exportTeamCostCsv } from '../../lib/team-service/usage.ts';
import type { TeamViewer } from '../../lib/team-service/diagnostics.ts';

const AGGREGATE_VIEWER: TeamViewer = { userId: 'execution-payload-migration', role: 'admin' };
const AGGREGATE_RANGE = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' } as const;

function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface ExecutionPayloadAggregates {
  operations: {
    total: number;
    actors: number;
    statuses: Record<string, number>;
  };
  attempts: {
    total: number;
    reservedMinor: number;
    actualMinor: number;
  };
  reservations: {
    total: number;
    reservedMinor: number;
    actualMinor: number;
  };
  mediaTasks: {
    total: number;
    statuses: Record<string, number>;
  };
  finalEditJobs: {
    total: number;
    estimatedCost: number;
  };
  optionalModels: TeamModelOption[];
  filmCost: {
    totals: TeamFilmCostTotals;
    categories: TeamFilmCostCategorySummary[];
    members: TeamFilmCostMemberSummary[];
    projectsSha256: string;
  };
  costExports: {
    projectCsvSha256: string;
    memberCsvSha256: string;
    projectRows: number;
    memberRows: number;
  };
}

export interface ExecutionPayloadMigrationProgress {
  batches: number;
  rowsScanned: number;
  rowsMigrated: number;
  payloadsInserted: number;
  payloadsReused: number;
  payloadBytes: number;
  lastRowid: number;
}

export interface ExecutionPayloadMigrationOptions {
  batchSize?: number;
  maxRows?: number;
  verify?: boolean;
  now?: () => Date;
  onProgress?: (progress: ExecutionPayloadMigrationProgress) => void;
}

export interface ExecutionPayloadMigrationResult extends ExecutionPayloadMigrationProgress {
  complete: boolean;
  remainingRows: number;
  verifiedSnapshots: number;
  before: ExecutionPayloadAggregates;
  after: ExecutionPayloadAggregates;
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function tableHasColumn(db: Database.Database, table: string, column: string): boolean {
  return tableExists(db, table)
    && (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .some(item => item.name === column);
}

function scalar(db: Database.Database, sql: string): number {
  return Number(db.prepare(sql).pluck().get() ?? 0);
}

function statusCounts(db: Database.Database, table: string): Record<string, number> {
  if (!tableExists(db, table)) return {};
  const rows = db.prepare(`SELECT status, COUNT(*) AS count FROM ${table} GROUP BY status ORDER BY status`)
    .all() as Array<{ status: string; count: number }>;
  return Object.fromEntries(rows.map(row => [String(row.status), Number(row.count)]));
}

export function captureExecutionPayloadAggregates(db: Database.Database): ExecutionPayloadAggregates {
  const hasFinalEditJobs = tableExists(db, 'final_edit_jobs');
  const finalEditJobs = hasFinalEditJobs
    ? {
      total: scalar(db, 'SELECT COUNT(*) FROM final_edit_jobs'),
      estimatedCost: tableHasColumn(db, 'final_edit_jobs', 'estimatedCost')
        ? scalar(db, 'SELECT COALESCE(SUM(estimatedCost), 0) FROM final_edit_jobs')
        : 0,
    }
    : { total: 0, estimatedCost: 0 };
  const filmCost = queryTeamFilmCost(db, AGGREGATE_VIEWER, AGGREGATE_RANGE);
  const projectCsv = exportTeamCostCsv(db, AGGREGATE_VIEWER, AGGREGATE_RANGE, 'project');
  const memberCsv = exportTeamCostCsv(db, AGGREGATE_VIEWER, AGGREGATE_RANGE, 'member');
  return {
    operations: {
      total: scalar(db, 'SELECT COUNT(*) FROM execution_operations'),
      actors: scalar(db, 'SELECT COUNT(DISTINCT actorId) FROM execution_operations'),
      statuses: statusCounts(db, 'execution_operations'),
    },
    attempts: {
      total: scalar(db, 'SELECT COUNT(*) FROM execution_attempts'),
      reservedMinor: scalar(db, 'SELECT COALESCE(SUM(reservedMinor), 0) FROM execution_attempts'),
      actualMinor: scalar(db, 'SELECT COALESCE(SUM(actualMinor), 0) FROM execution_attempts'),
    },
    reservations: {
      total: scalar(db, 'SELECT COUNT(*) FROM execution_reservations'),
      reservedMinor: scalar(db, 'SELECT COALESCE(SUM(reservedMinor), 0) FROM execution_reservations'),
      actualMinor: scalar(db, 'SELECT COALESCE(SUM(actualMinor), 0) FROM execution_reservations'),
    },
    mediaTasks: {
      total: tableExists(db, 'execution_media_tasks')
        ? scalar(db, 'SELECT COUNT(*) FROM execution_media_tasks')
        : 0,
      statuses: statusCounts(db, 'execution_media_tasks'),
    },
    finalEditJobs,
    optionalModels: listTeamModelOptions(db),
    filmCost: {
      totals: filmCost.totals,
      categories: filmCost.categories,
      members: filmCost.members,
      projectsSha256: sha256Text(JSON.stringify(filmCost.projects)),
    },
    costExports: {
      projectCsvSha256: sha256Text(projectCsv),
      memberCsvSha256: sha256Text(memberCsv),
      projectRows: Math.max(0, projectCsv.split(/\r?\n/).filter(Boolean).length - 1),
      memberRows: Math.max(0, memberCsv.split(/\r?\n/).filter(Boolean).length - 1),
    },
  };
}

export function assertExecutionPayloadAggregatesUnchanged(
  before: ExecutionPayloadAggregates,
  after: ExecutionPayloadAggregates,
): void {
  for (const [label, previous, current] of [
    ['operations', before.operations, after.operations],
    ['attempts', before.attempts, after.attempts],
    ['reservations', before.reservations, after.reservations],
    ['media tasks', before.mediaTasks, after.mediaTasks],
    ['final edit jobs', before.finalEditJobs, after.finalEditJobs],
    ['optional models', before.optionalModels, after.optionalModels],
    ['film-cost totals', before.filmCost.totals, after.filmCost.totals],
    ['film-cost categories', before.filmCost.categories, after.filmCost.categories],
    ['film-cost members', before.filmCost.members, after.filmCost.members],
    ['film-cost projects', before.filmCost.projectsSha256, after.filmCost.projectsSha256],
    ['project cost CSV', before.costExports.projectCsvSha256, after.costExports.projectCsvSha256],
    ['member cost CSV', before.costExports.memberCsvSha256, after.costExports.memberCsvSha256],
    ['project CSV row count', before.costExports.projectRows, after.costExports.projectRows],
    ['member CSV row count', before.costExports.memberRows, after.costExports.memberRows],
  ] as const) {
    assert.deepEqual(current, previous, `payload migration changed ${label}`);
  }
}

function assertMigratedStructure(db: Database.Database): void {
  if (!tableExists(db, 'execution_operation_payloads')) {
    throw new Error('execution_operation_payloads is missing; deploy the v17 structure migration first');
  }
  const columns = db.prepare('PRAGMA table_info(execution_operations)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'inputSnapshotSha256')) {
    throw new Error('execution_operations.inputSnapshotSha256 is missing; deploy the v17 structure migration first');
  }
}

function migrateRow(
  db: Database.Database,
  rowid: number,
  now: string,
): { payloadsInserted: number; payloadsReused: number; payloadBytes: number } | null {
  const row = db.prepare(`
    SELECT rowid, id, inputSnapshotJson, inputSnapshotSha256
    FROM execution_operations WHERE rowid = ?
  `).get(rowid) as {
    rowid: number;
    id: string;
    inputSnapshotJson: string;
    inputSnapshotSha256: string | null;
  } | undefined;
  if (!row || row.inputSnapshotSha256 !== null) return null;

  const original = normalizeJsonSnapshot(JSON.parse(row.inputSnapshotJson) as unknown);
  const expectedSha256 = snapshotSha256(original);
  const extracted = extractExecutionPayloads(original);
  const storedJson = JSON.stringify(extracted.snapshot);
  const run = db.transaction(() => {
    const written = writeExecutionPayloads(db, extracted.payloads, now);
    const updated = db.prepare(`
      UPDATE execution_operations
      SET inputSnapshotJson = ?, inputSnapshotSha256 = ?
      WHERE rowid = ? AND inputSnapshotSha256 IS NULL
    `).run(storedJson, expectedSha256, rowid);
    assert.equal(updated.changes, 1, 'execution operation changed during payload migration');
    restoreStoredSnapshot(db, JSON.parse(storedJson) as unknown, expectedSha256);
    return written;
  });
  const written = run.immediate();
  return {
    payloadsInserted: written.inserted,
    payloadsReused: written.reused,
    payloadBytes: extracted.payloads.reduce((sum, payload) => sum + payload.byteLength, 0),
  };
}

function verifyStoredSnapshots(db: Database.Database): number {
  let verified = 0;
  let cursor = 0;
  for (;;) {
    const ids = db.prepare(`
      SELECT rowid FROM execution_operations
      WHERE inputSnapshotSha256 IS NOT NULL AND rowid > ?
      ORDER BY rowid LIMIT 500
    `).all(cursor) as Array<{ rowid: number }>;
    if (ids.length === 0) break;
    for (const { rowid } of ids) {
      const row = db.prepare(`
        SELECT inputSnapshotJson, inputSnapshotSha256
        FROM execution_operations WHERE rowid = ?
      `).get(rowid) as { inputSnapshotJson: string; inputSnapshotSha256: string };
      restoreStoredSnapshot(
        db,
        JSON.parse(row.inputSnapshotJson) as unknown,
        row.inputSnapshotSha256,
      );
      verified += 1;
    }
    cursor = ids.at(-1)!.rowid;
  }
  return verified;
}

export function runExecutionPayloadMigration(
  db: Database.Database,
  options: ExecutionPayloadMigrationOptions = {},
): ExecutionPayloadMigrationResult {
  assertMigratedStructure(db);
  const batchSize = Math.max(1, Math.min(Math.trunc(options.batchSize ?? 500) || 500, 5000));
  const maxRows = options.maxRows === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Math.trunc(options.maxRows) || 0);
  const now = (options.now?.() ?? new Date()).toISOString();
  const before = captureExecutionPayloadAggregates(db);
  const progress: ExecutionPayloadMigrationProgress = {
    batches: 0,
    rowsScanned: 0,
    rowsMigrated: 0,
    payloadsInserted: 0,
    payloadsReused: 0,
    payloadBytes: 0,
    lastRowid: 0,
  };
  let cursor = 0;
  let reachedLimit = false;
  while (!reachedLimit) {
    const rows = db.prepare(`
      SELECT rowid FROM execution_operations
      WHERE inputSnapshotSha256 IS NULL AND rowid > ?
      ORDER BY rowid LIMIT ?
    `).all(cursor, batchSize) as Array<{ rowid: number }>;
    if (rows.length === 0) break;
    progress.batches += 1;
    for (const { rowid } of rows) {
      if (progress.rowsMigrated >= maxRows) {
        reachedLimit = true;
        break;
      }
      const migrated = migrateRow(db, rowid, now);
      cursor = rowid;
      progress.lastRowid = rowid;
      progress.rowsScanned += 1;
      if (!migrated) continue;
      progress.rowsMigrated += 1;
      progress.payloadsInserted += migrated.payloadsInserted;
      progress.payloadsReused += migrated.payloadsReused;
      progress.payloadBytes += migrated.payloadBytes;
    }
    options.onProgress?.({ ...progress });
  }
  const remainingRows = scalar(
    db,
    'SELECT COUNT(*) FROM execution_operations WHERE inputSnapshotSha256 IS NULL',
  );
  const after = captureExecutionPayloadAggregates(db);
  assertExecutionPayloadAggregatesUnchanged(before, after);
  const verifiedSnapshots = options.verify === false ? 0 : verifyStoredSnapshots(db);
  if (Number.isFinite(maxRows) && remainingRows > 0) {
    // Explicitly bounded runs are resumable; the next run picks up at the next NULL row.
  } else {
    assert.equal(remainingRows, 0, 'payload migration left historical rows unmigrated');
  }
  return {
    ...progress,
    complete: remainingRows === 0,
    remainingRows,
    verifiedSnapshots,
    before,
    after,
  };
}

interface CliOptions {
  dbPath: string;
  batchSize: number;
  maxRows?: number;
  verify: boolean;
}

function parseCli(argv: string[]): CliOptions | { help: true } {
  let dbPath = '';
  let batchSize = 500;
  let maxRows: number | undefined;
  let verify = true;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--db') {
      dbPath = argv[++index] ?? '';
      continue;
    }
    if (arg === '--batch-size') {
      batchSize = Number(argv[++index]);
      continue;
    }
    if (arg === '--max-rows') {
      maxRows = Number(argv[++index]);
      continue;
    }
    if (arg === '--no-verify') {
      verify = false;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!dbPath.trim()) throw new Error('--db is required');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('--batch-size must be a positive integer');
  if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 0)) {
    throw new Error('--max-rows must be a non-negative integer');
  }
  return { dbPath, batchSize, maxRows, verify };
}

function usage(): string {
  return [
    'Usage: node scripts/team-server/migrate-execution-payloads.ts --db <workbench.db> [options]',
    '',
    'Options:',
    '  --batch-size <n>  rowid batch size (default: 500)',
    '  --max-rows <n>    stop after n migrated rows; rerun to resume',
    '  --no-verify       skip the final full snapshot restore verification',
    '',
    'Run only while the service is stopped. This script never deletes or compacts rows.',
  ].join('\n');
}

function main(argv: string[]): void {
  const parsed = parseCli(argv);
  if ('help' in parsed) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!fs.existsSync(parsed.dbPath)) throw new Error(`database does not exist: ${parsed.dbPath}`);
  const db = new Database(parsed.dbPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    const result = runExecutionPayloadMigration(db, {
      batchSize: parsed.batchSize,
      maxRows: parsed.maxRows,
      verify: parsed.verify,
      onProgress: progress => {
        process.stdout.write(`${JSON.stringify({ phase: 'progress', ...progress })}\n`);
      },
    });
    process.stdout.write(`${JSON.stringify({ phase: 'complete', ...result })}\n`);
  } finally {
    db.close();
  }
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 1;
  }
}
