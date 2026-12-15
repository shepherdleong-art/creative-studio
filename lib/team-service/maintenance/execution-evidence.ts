import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ExecutionJournalRecord } from '../../media-core/execution/context.ts';
import { UNKNOWN_OCCUPANCY_POLICY } from '../../media-core/execution/unknown-occupancy.ts';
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

// 旧实例在发送后、记回执前退出时，只有新实例实际完成过期占用审计才允许保留未知状态。
// 核对当时的意图、实例、许可和当前预留。这里只读，不补回执，不触发重试或费用结算。
function hasRecoveredLlmIntent(db: Database.Database, intent: ExecutionJournalRecord, now: number): boolean {
  if (intent.module !== 'llm' || !intent.requestHash || intent.terminalState || intent.remoteId || intent.resultRef
    || intent.actualCost || !Number.isFinite(Date.parse(intent.at))) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_unknown_occupancy_releases'").get()) {
    return false;
  }
  const audit = db.prepare(`
    SELECT r.releasedAt, r.lastEvidenceAt, r.idleMs, a.leaseUntil, a.updatedAt
    FROM execution_unknown_occupancy_releases r
    JOIN execution_attempts a ON a.id = r.attemptId AND a.operationId = r.operationId
      AND a.permitId = r.permitId AND a.actorId = r.actorId AND a.leaseUntil = r.leaseUntil
    JOIN execution_operations o ON o.id = a.operationId AND o.actorId = a.actorId
      AND o.currentAttemptId = a.id AND o.currentPermitId = a.permitId
    JOIN execution_instances prev ON prev.instanceId = a.instanceId AND prev.fence = a.fence
      AND prev.instanceId = r.previousInstanceId AND prev.fence = r.previousFence
    JOIN execution_instances newer ON newer.instanceId = r.instanceId AND newer.fence = r.fence
      AND newer.deploymentId = prev.deploymentId AND newer.fence > prev.fence AND newer.instanceId <> prev.instanceId
    WHERE r.permitId = @permitId AND r.attemptId = @attemptId AND r.operationId = @operationId
      AND r.actorId = @actorId AND r.policyVersion = @policy AND prev.deploymentId = @deploymentId
      AND r.journalHash = @hash AND r.journalSeq = @seq AND a.intentJournalSeq = r.journalSeq
      AND a.leaseOwner = a.instanceId AND a.transportSeq = @transportSeq AND a.requestHash = @requestHash
      AND o.inputHash = @inputHash AND o.step = @step AND o.module = 'llm' AND o.status = 'unknown'
      AND a.submissionState = 'maybe_sent' AND a.terminalState IS NULL AND a.remoteId IS NULL
      AND a.receiptJournalSeq IS NULL AND a.receiptJson IS NULL AND a.actualMinor IS NULL
      AND EXISTS (SELECT 1 FROM execution_reservations c WHERE c.permitId = r.permitId
        AND c.operationId = r.operationId AND c.actorId = r.actorId AND c.attemptId = a.id
        AND c.kind = 'cost' AND c.state = 'held' AND c.actualMinor IS NULL)
      AND EXISTS (SELECT 1 FROM execution_reservations c WHERE c.permitId = r.permitId AND c.kind = 'concurrency')
      AND NOT EXISTS (SELECT 1 FROM execution_reservations c WHERE c.permitId = r.permitId AND c.kind = 'concurrency'
        AND (c.state <> 'released' OR c.releaseReason IS NOT r.policyVersion OR c.operationId <> r.operationId OR c.actorId <> r.actorId))
  `).get({ ...intent, policy: UNKNOWN_OCCUPANCY_POLICY }) as {
    releasedAt: string; lastEvidenceAt: string; idleMs: number; leaseUntil: string; updatedAt: string;
  } | undefined;
  if (!audit || !Number.isSafeInteger(audit.idleMs) || audit.idleMs < 60_000) return false;
  const last = Math.max(Date.parse(intent.at), Date.parse(audit.leaseUntil), Date.parse(audit.updatedAt));
  const released = Date.parse(audit.releasedAt);
  return last === Date.parse(audit.lastEvidenceAt) && released >= last + audit.idleMs && released <= now;
}

/** 仅把有未知回执或已审计回收的旧实例 LLM 意图作为历史未知项保留。 */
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
    const latest = new Map<string, ExecutionJournalRecord>();
    const multiple = new Set<string>();
    for (const record of journal.records) {
      if (latest.has(record.attemptId)) multiple.add(record.attemptId);
      latest.set(record.attemptId, record);
    }
    for (const a of pending) {
      const last = latest.get(a.id);
      if (!last || last.operationId !== a.operationId || last.permitId !== a.currentPermitId) return blocked;
      if (last.eventType === 'receipt' && last.terminalState === 'unknown') continue;
      if (last.eventType !== 'submit_intent' || multiple.has(a.id) || !hasRecoveredLlmIntent(db, last, now)) return blocked;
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
