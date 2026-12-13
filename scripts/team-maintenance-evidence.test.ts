import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-evidence-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
const db = new Database(':memory:');
try {
  const { captureReleaseEvidence, captureRestoreEvidence, readReleaseDrain } = await import('../lib/team-service/maintenance/execution-evidence.ts');
  db.exec('CREATE TABLE execution_operations(id TEXT, body TEXT); CREATE TABLE execution_attempts(id TEXT); CREATE TABLE execution_reservations(id TEXT);');
  const insert = db.prepare('INSERT INTO execution_operations VALUES (?,?)');
  for (let i = 0; i < 140; i++) insert.run(String(i), '测试\n"\t\\'.repeat(2500));
  db.exec("INSERT INTO execution_attempts VALUES ('a'); INSERT INTO execution_reservations VALUES ('p')");
  const expected = db.prepare('SELECT * FROM execution_operations').all();
  const original = db.prepare.bind(db);
  // 跟线上同样的宽行，在测试中禁止一次取完执行表。
  db.prepare = ((sql: string) => {
    const stmt = original(sql);
    if (sql.includes('SELECT * FROM execution_')) stmt.all = () => { throw new Error('读取了全部历史'); };
    return stmt;
  }) as typeof db.prepare;
  const config = { backupRoot: path.join(root, 'backup'), deploymentId: 'test-server', dataRoot: root };
  const first = await captureReleaseEvidence(config, db, 'upgrade-x');
  const file = path.join(config.backupRoot, 'maintenance-evidence', 'upgrade-x.json');
  assert.equal(first.operationCount, 140);
  assert.equal(first.evidenceSha256, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  const content = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(content.operations, expected);
  assert.deepEqual(content.attempts, [{ id: 'a' }]);
  assert.deepEqual(content.reservations, [{ id: 'p' }]);
  assert.deepEqual(content.journalRecords, []);
  assert.deepEqual(await captureReleaseEvidence(config, db, 'upgrade-x'), first);
  await assert.rejects(captureReleaseEvidence(config, db, '../escape'));
  fs.appendFileSync(file, '!');
  await assert.rejects(captureReleaseEvidence(config, db, 'upgrade-x'), /不符/);
  const dest = path.join(root, 'isolated', 'pre-restore-execution.json');
  assert.equal(await captureRestoreEvidence(dest, db), 'complete');
  const report = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(report.evidenceStatus, 'complete');
  assert.deepEqual(report.snapshot.operations, expected);
  const absent = path.join(root, 'missing', 'pre-restore-execution.json');
  assert.equal(await captureRestoreEvidence(absent, undefined), 'unavailable');
  assert.equal(JSON.parse(fs.readFileSync(absent, 'utf8')).snapshot, null);
  const { createExecutionJournal } = await import('../lib/media-core/execution/journal.ts');
  const journal = createExecutionJournal({ deploymentId: config.deploymentId,
    directory: path.join(root, 'storage', 'execution-journal', config.deploymentId) });
  const identity = { attemptId: 'a', operationId: '0', permitId: 'grant', actorId: 'actor', inputHash: 'test',
    module: 'batch', step: 'test', transportSeq: 1, requiredPools: [], accountingPeriod: '2026-12',
    policyVersion: 1, currency: 'CNY' as const, reservedMinor: 0 };
  db.exec(`ALTER TABLE execution_operations ADD COLUMN status TEXT;
    ALTER TABLE execution_operations ADD COLUMN currentAttemptId TEXT;
    ALTER TABLE execution_operations ADD COLUMN currentPermitId TEXT;
    ALTER TABLE execution_attempts ADD COLUMN operationId TEXT;
    ALTER TABLE execution_attempts ADD COLUMN submissionState TEXT;
    ALTER TABLE execution_attempts ADD COLUMN leaseUntil TEXT;
    ALTER TABLE execution_attempts ADD COLUMN remoteId TEXT;
    ALTER TABLE execution_attempts ADD COLUMN terminalState TEXT;
    UPDATE execution_operations SET status='unknown', currentAttemptId='a', currentPermitId='grant' WHERE id='0';
    UPDATE execution_attempts SET operationId='0', submissionState='maybe_sent',leaseUntil='2026-01-01T00:00:00Z';`);
  const drain = () => readReleaseDrain(config, db, Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(drain().pendingTasks, 1, '不能放过没有回执的发送意图');
  journal.appendIntent(identity);
  assert.equal(drain().pendingTasks, 1);
  journal.appendReceipt({ ...identity, terminalState: 'unknown' });
  assert.deepEqual(drain(), { pendingTasks: 0, unknownAttemptIds: ['a'] });
  db.exec("UPDATE execution_attempts SET leaseUntil='2027-01-01T00:00:00Z'");
  assert.equal(drain().pendingTasks, 1, '当前租约尚未到期');
  db.exec("UPDATE execution_attempts SET leaseUntil='2026-01-01T00:00:00Z',submissionState='not_sent'");
  assert.equal(drain().pendingTasks, 1);
  db.exec("UPDATE execution_attempts SET submissionState='maybe_sent'; UPDATE execution_operations SET currentPermitId='other' WHERE id='0'");
  assert.equal(drain().pendingTasks, 1, '回执身份不符时保持停机前的等待');
  assert.equal(db.prepare("SELECT submissionState FROM execution_attempts").pluck().get(), 'maybe_sent');
  console.log('PASS: streamed execution evidence, safe resume and restore hold');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
