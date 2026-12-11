import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

export const JOB_LOG_RETENTION_PER_EDGE = 200;
export const DEFAULT_BATCH_SIZE = 50_000;

export interface JobLogCounts {
  total: number;
  target: number;
  other: number;
}

export interface PruneExpectedCounts {
  retained: number;
  deleted: number;
  after: JobLogCounts;
}

export interface PruneProgress {
  batch: number;
  deleted: number;
  targetRemaining: number;
  percent: number;
}

export interface PruneVerification {
  ok: boolean;
  failures: string[];
}

export interface PruneJobLogsResult {
  mode: 'dry-run' | 'apply';
  jobId: string;
  batchSize: number;
  retention: {
    earliest: number;
    latest: number;
  };
  before: JobLogCounts;
  expected: PruneExpectedCounts;
  after: JobLogCounts;
  deleted: number;
  batches: number;
  verification: PruneVerification;
}

export interface PruneJobLogsOptions {
  jobId: string;
  apply?: boolean;
  batchSize?: number;
  onProgress?: (progress: PruneProgress) => void;
}

function scalar(db: Database.Database, sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).pluck().get(...params) ?? 0);
}

function assertSchema(db: Database.Database): void {
  for (const table of ['jobs', 'job_logs']) {
    if (!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(table)) {
      throw new Error(`required table is missing: ${table}`);
    }
  }
}

function assertTargetJobExists(db: Database.Database, jobId: string): void {
  if (!db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId)) {
    throw new Error(`target job not found: ${jobId}`);
  }
}

function readCounts(db: Database.Database, jobId: string): JobLogCounts {
  const row = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM job_logs) AS total,
      (SELECT COUNT(*) FROM job_logs WHERE jobId = ?) AS target
  `).get(jobId) as { total: number; target: number };
  const total = Number(row.total);
  const target = Number(row.target);
  return { total, target, other: total - target };
}

function selectRetainedIds(
  db: Database.Database,
  jobId: string,
  perEdge: number,
): string[] {
  const rows = db.prepare(`
    WITH earliest AS (
      SELECT id FROM job_logs
      WHERE jobId = ?
      ORDER BY createdAt ASC, rowid ASC
      LIMIT ?
    ),
    latest AS (
      SELECT id FROM job_logs
      WHERE jobId = ?
      ORDER BY createdAt DESC, rowid DESC
      LIMIT ?
    )
    SELECT id FROM earliest
    UNION
    SELECT id FROM latest
  `).all(jobId, perEdge, jobId, perEdge) as Array<{ id: string }>;
  return rows.map(row => String(row.id));
}

function clearRetainedIds(db: Database.Database): void {
  db.exec('DROP TABLE IF EXISTS temp.keep_job_log_ids');
}

function installRetainedIds(db: Database.Database, ids: string[]): void {
  clearRetainedIds(db);
  db.exec('CREATE TEMP TABLE keep_job_log_ids (id TEXT PRIMARY KEY)');
  const insert = db.prepare('INSERT OR IGNORE INTO keep_job_log_ids (id) VALUES (?)');
  for (const id of ids) insert.run(id);
}

function verificationFailures(
  before: JobLogCounts,
  expected: PruneExpectedCounts,
  after: JobLogCounts,
  retainedRowsPresent: number,
  deleted: number,
): string[] {
  const failures: string[] = [];
  if (deleted !== expected.deleted) {
    failures.push(`deleted ${deleted}, expected ${expected.deleted}`);
  }
  if (after.target !== expected.after.target) {
    failures.push(`target rows ${after.target}, expected ${expected.after.target}`);
  }
  if (after.total !== expected.after.total) {
    failures.push(`total rows ${after.total}, expected ${expected.after.total}`);
  }
  if (after.other !== before.other) {
    failures.push(`non-target rows changed from ${before.other} to ${after.other}`);
  }
  if (retainedRowsPresent !== expected.retained) {
    failures.push(`retained rows present ${retainedRowsPresent}, expected ${expected.retained}`);
  }
  return failures;
}

export function pruneJobLogs(
  db: Database.Database,
  options: PruneJobLogsOptions,
): PruneJobLogsResult {
  const jobId = options.jobId.trim();
  if (!jobId) throw new Error('jobId is required');
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('batchSize must be a positive integer');
  }

  assertSchema(db);
  assertTargetJobExists(db, jobId);

  const before = readCounts(db, jobId);
  const retainedIds = selectRetainedIds(db, jobId, JOB_LOG_RETENTION_PER_EDGE);
  const retained = retainedIds.length;
  const deletedExpected = before.target - retained;
  if (deletedExpected < 0) {
    throw new Error('retention calculation selected more rows than the target contains');
  }
  const expected: PruneExpectedCounts = {
    retained,
    deleted: deletedExpected,
    after: {
      total: before.total - deletedExpected,
      target: retained,
      other: before.other,
    },
  };
  const base = {
    jobId,
    batchSize,
    retention: {
      earliest: JOB_LOG_RETENTION_PER_EDGE,
      latest: JOB_LOG_RETENTION_PER_EDGE,
    },
    before,
    expected,
  };

  if (!options.apply) {
    return {
      ...base,
      mode: 'dry-run',
      after: before,
      deleted: 0,
      batches: 0,
      verification: { ok: true, failures: [] },
    };
  }

  installRetainedIds(db, retainedIds);
  let deleted = 0;
  let batches = 0;
  try {
    const deleteStatement = db.prepare(`
      DELETE FROM job_logs
      WHERE rowid IN (
        SELECT rowid FROM job_logs
        WHERE jobId = ?
          AND id NOT IN (SELECT id FROM keep_job_log_ids)
        ORDER BY rowid
        LIMIT ?
      )
    `);
    const deleteBatch = db.transaction((limit: number): number => (
      Number(deleteStatement.run(jobId, limit).changes)
    ));

    while (true) {
      const changed = deleteBatch.immediate(batchSize);
      if (changed === 0) break;
      deleted += changed;
      batches += 1;
      if (deleted > expected.deleted) {
        throw new Error(`deleted ${deleted} rows, expected at most ${expected.deleted}`);
      }
      const targetRemaining = Math.max(0, before.target - deleted);
      const percent = expected.deleted === 0
        ? 100
        : Math.min(100, Math.floor((deleted / expected.deleted) * 100));
      options.onProgress?.({ batch: batches, deleted, targetRemaining, percent });
    }

    const after = readCounts(db, jobId);
    const retainedRowsPresent = scalar(db, `
      SELECT COUNT(*)
      FROM job_logs AS logs
      INNER JOIN keep_job_log_ids AS keep ON keep.id = logs.id
      WHERE logs.jobId = ?
    `, jobId);
    const failures = verificationFailures(
      before,
      expected,
      after,
      retainedRowsPresent,
      deleted,
    );
    return {
      ...base,
      mode: 'apply',
      after,
      deleted,
      batches,
      verification: { ok: failures.length === 0, failures },
    };
  } finally {
    clearRetainedIds(db);
  }
}

export function assertPruneVerification(result: PruneJobLogsResult): void {
  if (!result.verification.ok) {
    throw new Error(`verification failed: ${result.verification.failures.join('; ')}`);
  }
}

interface CliOptions {
  dbPath: string;
  jobId: string;
  apply: boolean;
  batchSize: number;
}

function nextValue(argv: string[], index: number, name: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function parseCli(argv: string[]): CliOptions | { help: true } {
  let dbPath = '';
  let jobId = '';
  let apply = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--db') {
      dbPath = nextValue(argv, index, '--db');
      index += 1;
      continue;
    }
    if (arg === '--job-id') {
      jobId = nextValue(argv, index, '--job-id');
      index += 1;
      continue;
    }
    if (arg === '--batch-size') {
      batchSize = Number(nextValue(argv, index, '--batch-size'));
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (!dbPath.trim()) throw new Error('--db is required');
  if (!jobId.trim()) throw new Error('--job-id is required');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('--batch-size must be a positive integer');
  }
  return { dbPath, jobId, apply, batchSize };
}

function usage(): string {
  return [
    'Usage: node scripts/team-server/prune-job-logs.ts --db <workbench.db> --job-id <id> [options]',
    '',
    'Options:',
    '  --apply             execute deletes; without it the script is a read-only dry run',
    '  --batch-size <n>    rows per transaction (default: 50000)',
    '',
    'The script only deletes job_logs for the exact job id and retains the earliest',
    'and latest 200 rows for audit. Run it with the release runtimes/node/node.exe',
    'while all Creative Studio services are stopped.',
  ].join('\n');
}

function writeResult(result: PruneJobLogsResult): void {
  const lines = [
    `mode: ${result.mode}`,
    `job id: ${result.jobId}`,
    `batch size: ${result.batchSize}`,
    `target job logs before: ${result.before.target}`,
    `job_logs total before: ${result.before.total}`,
    `non-target job_logs before: ${result.before.other}`,
    `retention: earliest ${result.retention.earliest}; latest ${result.retention.latest}`,
    `target job logs retained: ${result.expected.retained}`,
    `rows that would be deleted: ${result.expected.deleted}`,
    `expected target job logs after: ${result.expected.after.target}`,
    `expected job_logs total after: ${result.expected.after.total}`,
  ];
  if (result.mode === 'apply') {
    lines.push(
      `rows deleted: ${result.deleted}`,
      `batches: ${result.batches}`,
      `target job logs after: ${result.after.target}`,
      `job_logs total after: ${result.after.total}`,
      `non-target job_logs after: ${result.after.other}`,
      `verification: ${result.verification.ok ? 'ok' : 'failed'}`,
      ...result.verification.failures.map(failure => `verification failure: ${failure}`),
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main(argv: string[]): void {
  const parsed = parseCli(argv);
  if ('help' in parsed) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!fs.existsSync(parsed.dbPath)) {
    throw new Error(`database does not exist: ${parsed.dbPath}`);
  }
  const db = new Database(parsed.dbPath, {
    readonly: !parsed.apply,
    fileMustExist: true,
  });
  try {
    db.pragma('busy_timeout = 5000');
    const result = pruneJobLogs(db, {
      jobId: parsed.jobId,
      apply: parsed.apply,
      batchSize: parsed.batchSize,
      onProgress: progress => {
        process.stdout.write(
          `progress: batch=${progress.batch} deleted=${progress.deleted} `
          + `target_remaining=${progress.targetRemaining} percent=${progress.percent}\n`,
        );
      },
    });
    writeResult(result);
    assertPruneVerification(result);
  } finally {
    db.close();
  }
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entry) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
