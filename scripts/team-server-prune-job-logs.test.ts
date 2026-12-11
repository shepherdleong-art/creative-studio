import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repoRoot, 'scripts', 'team-server', 'prune-job-logs.ts');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-prune-job-logs-'));
const dbPath = path.join(fixtureRoot, 'workbench.db');
const targetJobId = '7733eaae-d80f-4798-8702-1b4b306f09e1';
const otherJobId = 'other-job';
const targetCount = 500;
const otherCount = 100;

function runCli(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
}

function countTargetLogs(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) FROM job_logs WHERE jobId = ?')
      .pluck().get(targetJobId));
  } finally {
    db.close();
  }
}

try {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE jobs (id TEXT PRIMARY KEY);
    CREATE TABLE job_logs (
      id TEXT PRIMARY KEY,
      jobId TEXT,
      projectId TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX idx_job_logs_job ON job_logs(jobId);
  `);
  const insertJob = db.prepare('INSERT INTO jobs (id) VALUES (?)');
  const insertLog = db.prepare(`
    INSERT INTO job_logs (id, jobId, projectId, level, message, attempt, createdAt)
    VALUES (?, ?, ?, 'info', ?, 0, ?)
  `);
  db.transaction(() => {
    insertJob.run(targetJobId);
    insertJob.run(otherJobId);
    const epoch = Date.UTC(2026, 0, 1);
    for (let index = 0; index < targetCount; index += 1) {
      insertLog.run(
        `target-${String(index).padStart(4, '0')}`,
        targetJobId,
        'project-target',
        `target log ${index}`,
        new Date(epoch + index * 60_000).toISOString(),
      );
    }
    for (let index = 0; index < otherCount; index += 1) {
      insertLog.run(
        `other-${String(index).padStart(3, '0')}`,
        otherJobId,
        'project-other',
        `other log ${index}`,
        new Date(epoch + index * 60_000).toISOString(),
      );
    }
  })();
  db.close();

  const dryRun = runCli(['--db', dbPath, '--job-id', targetJobId]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /^mode: dry-run$/m);
  assert.match(dryRun.stdout, /^target job logs before: 500$/m);
  assert.match(dryRun.stdout, /^job_logs total before: 600$/m);
  assert.match(dryRun.stdout, /^rows that would be deleted: 100$/m);
  assert.doesNotMatch(dryRun.stdout, /^progress: /m);
  assert.equal(countTargetLogs(dbPath), targetCount, 'dry run must not delete rows');

  const applied = runCli([
    '--db', dbPath,
    '--job-id', targetJobId,
    '--apply',
    '--batch-size', '37',
  ]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /^mode: apply$/m);
  assert.match(applied.stdout, /^rows deleted: 100$/m);
  assert.match(applied.stdout, /^batches: 3$/m);
  assert.match(applied.stdout, /^target job logs after: 400$/m);
  assert.match(applied.stdout, /^job_logs total after: 500$/m);
  assert.match(applied.stdout, /^non-target job_logs after: 100$/m);
  assert.match(applied.stdout, /^verification: ok$/m);
  const progressLines = applied.stdout.split(/\r?\n/)
    .filter(line => line.startsWith('progress: '));
  assert.equal(progressLines.length, 3);
  assert.deepEqual(
    progressLines.map(line => Number(/deleted=(\d+)/.exec(line)?.[1])),
    [37, 74, 100],
  );
  assert.deepEqual(
    progressLines.map(line => Number(/target_remaining=(\d+)/.exec(line)?.[1])),
    [463, 426, 400],
  );

  const after = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const retained = after.prepare(
      'SELECT id FROM job_logs WHERE jobId = ? ORDER BY id',
    ).all(targetJobId) as Array<{ id: string }>;
    assert.equal(retained.length, 400);
    const retainedIds = new Set(retained.map(row => row.id));
    for (let index = 0; index < targetCount; index += 1) {
      const id = `target-${String(index).padStart(4, '0')}`;
      const shouldRemain = index < 200 || index >= 300;
      assert.equal(retainedIds.has(id), shouldRemain, `unexpected retention for ${id}`);
    }
    assert.equal(
      Number(after.prepare('SELECT COUNT(*) FROM job_logs WHERE jobId = ?')
        .pluck().get(otherJobId)),
      otherCount,
      'other jobs must be unchanged',
    );
  } finally {
    after.close();
  }

  const rerun = runCli([
    '--db', dbPath,
    '--job-id', targetJobId,
    '--apply',
    '--batch-size', '37',
  ]);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /^rows deleted: 0$/m);
  assert.match(rerun.stdout, /^batches: 0$/m);
  assert.match(rerun.stdout, /^target job logs after: 400$/m);
  assert.match(rerun.stdout, /^job_logs total after: 500$/m);
  assert.match(rerun.stdout, /^verification: ok$/m);
  assert.doesNotMatch(rerun.stdout, /^progress: /m);

  console.log('team server prune-job-logs tests passed');
} finally {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
