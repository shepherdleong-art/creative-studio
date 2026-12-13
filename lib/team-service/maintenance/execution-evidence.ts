import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createExecutionJournal } from '../../media-core/execution/journal.ts';
import { assertNoSymlinkPath, readJsonFile, safeMaintenanceId, sha256File, writeJsonAtomic } from './paths.ts';

type ReleaseIdentity = { deploymentId: string; dataRoot: string; backupRoot: string };
type Capture = { operationId: string; journalRecords: Iterable<unknown> };
type EvidenceReceipt = { operationId: string; evidenceSha256: string; operationCount: number; bytes: number };

function executionJournal(config: ReleaseIdentity) {
  safeMaintenanceId(config.deploymentId, 'deploymentId');
  return createExecutionJournal({
    deploymentId: config.deploymentId, directory: path.join(config.dataRoot, 'storage', 'execution-journal', config.deploymentId),
  });
}

/** 已有未知回执且租约过期的历史请求仍保留占额和身份。未确认或正在发送的请求继续阻止停机。 */
export function readReleaseDrain(config: ReleaseIdentity, db: Database.Database, now = Date.now()) {
  const pending = db.prepare(`
    SELECT a.id, a.operationId, a.submissionState, a.leaseUntil, a.remoteId, a.terminalState,
      o.currentAttemptId, o.currentPermitId, o.status
    FROM execution_attempts a LEFT JOIN execution_operations o ON o.id = a.operationId
    WHERE a.submissionState IN ('not_sent', 'maybe_sent')
  `).all() as Array<{ id: string; operationId: string; submissionState: string; leaseUntil: string;
    remoteId: string | null; terminalState: string | null; currentAttemptId: string | null; currentPermitId: string | null; status: string }>;
  const blocked = { pendingTasks: pending.length, unknownAttemptIds: [] as string[] };
  if (pending.length) {
    if (!pending.every(a => a.submissionState === 'maybe_sent' && a.status === 'unknown'
      && a.currentAttemptId === a.id && a.currentPermitId && a.remoteId === null && a.terminalState === null
      && Date.parse(a.leaseUntil) < now)) return blocked;
    const journal = executionJournal(config).verify({ repairTail: false });
    if (!journal.valid) throw new Error('执行日志校验失败，不能确认在途状态');
    const latest = new Map(journal.records.map(row => [row.attemptId, row]));
    for (const a of pending) {
      const receipt = latest.get(a.id);
      if (receipt?.eventType !== 'receipt' || receipt.terminalState !== 'unknown' || receipt.operationId !== a.operationId
        || receipt.permitId !== a.currentPermitId) return blocked;
    }
  }
  const unknownAttemptIds = db.prepare("SELECT currentAttemptId FROM execution_operations WHERE status='unknown' AND currentAttemptId IS NOT NULL ORDER BY currentAttemptId")
    .pluck().all() as string[];
  return { pendingTasks: 0, unknownAttemptIds };
}

// 线上旧执行快照总大小超过 V8 的单字符串上限。只在独立维护进程按行写入，
// 业务执行表共用一致的读事务。保持旧证据 JSON 的字段和嵌套结构。
async function streamEvidence(file: string, db: Database.Database, release?: Capture) {
  assertNoSymlinkPath(file);
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = path.join(directory, '.' + randomUUID() + '.tmp');
  const digest = createHash('sha256');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let bytes = 0;
  let operationCount = 0;
  function write(text: string) {
    const block = Buffer.from(text);
    fs.writeFileSync(fd, block);
    bytes += block.length;
    digest.update(block);
  }
  function array(name: string, rows: Iterable<unknown>) {
    write(',' + JSON.stringify(name) + ':[');
    let count = 0;
    for (const row of rows) {
      write((count++ ? ',' : '') + JSON.stringify(row));
    }
    write(']');
    return count;
  }
  try {
    try {
      if (!release) write('{"schemaVersion":1,"evidenceStatus":"complete","snapshot":');
      write('{"schemaVersion":1,"capturedAt":' + JSON.stringify(new Date().toISOString()));
      if (release) write(',"operationId":' + JSON.stringify(release.operationId));
      db.transaction(() => {
        operationCount = array('operations', db.prepare('SELECT * FROM execution_operations').iterate());
        array('attempts', db.prepare('SELECT * FROM execution_attempts').iterate());
        array('reservations', db.prepare('SELECT * FROM execution_reservations').iterate());
      }).deferred();
      if (release) array('journalRecords', release.journalRecords);
      write(release ? '}\n' : '}}\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const evidenceSha256 = digest.digest('hex');
    if (await sha256File(tmp) !== evidenceSha256) throw new Error('执行证据写入校验失败');
    if (fs.existsSync(file)) throw new Error('不能覆盖已有执行证据');
    if (release) {
      // 先写回执，后发布证据。若中途退出，孤立的回执不足以认定已成功。
      await writeJsonAtomic(file + '.metadata.json', { operationId: release.operationId, evidenceSha256, bytes, operationCount });
    }
    fs.renameSync(tmp, file);
    return { evidenceSha256, operationCount };
  } finally { fs.rmSync(tmp, { force: true }); }
}

export async function captureReleaseEvidence(config: ReleaseIdentity, db: Database.Database, operationId: string) {
  safeMaintenanceId(config.deploymentId, 'deploymentId');
  safeMaintenanceId(operationId, 'operationId');
  const file = path.join(config.backupRoot, 'maintenance-evidence', operationId + '.json');
  assertNoSymlinkPath(file);
  assertNoSymlinkPath(file + '.metadata.json');
  if (fs.existsSync(file)) {
    const receipt = await readJsonFile<EvidenceReceipt>(file + '.metadata.json');
    if (receipt.operationId !== operationId || !Number.isSafeInteger(receipt.operationCount) || receipt.operationCount < 0
      || fs.statSync(file).size !== receipt.bytes || await sha256File(file) !== receipt.evidenceSha256) {
      throw new Error('已有执行证据身份或内容不符');
    }
    return { evidenceSha256: receipt.evidenceSha256, operationCount: receipt.operationCount };
  }
  const journal = executionJournal(config).verify({ repairTail: false });
  if (!journal.valid) throw new Error('执行日志校验失败，不能切换版本');
  return streamEvidence(file, db, { operationId, journalRecords: journal.records });
}

export async function captureRestoreEvidence(file: string, db?: Database.Database): Promise<'complete' | 'unavailable'> {
  if (db?.open) {
    try {
      await streamEvidence(file, db);
      return 'complete';
    } catch (error) {
      if (!(error instanceof Error && error.name === 'SqliteError')) throw error;
    }
  }
  await writeJsonAtomic(file, { schemaVersion: 1, evidenceStatus: 'unavailable', snapshot: null });
  return 'unavailable';
}
