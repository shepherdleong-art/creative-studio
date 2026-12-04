import type Database from 'better-sqlite3';
import { EXECUTION_MIGRATIONS } from '../../lib/media-core/execution/schema.ts';

export function installVideoRetryLedger(db: Database.Database) {
  for (const migration of EXECUTION_MIGRATIONS) db.exec(migration.sql);
}

export function recordVideoSubmitAttempt(db: Database.Database, jobId: string, input: {
  status: string; submissionState: string; revision?: number; remoteId?: string;
  terminalState?: string; resultRef?: string;
}) {
  const revision = `r${input.revision ?? 0}`;
  const operation = `video/${jobId}/submit/${revision}`;
  const attempt = `${operation}/attempt`;
  db.prepare(`INSERT INTO execution_operations
    (id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision,
     businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey,
     providerSnapshotJson, requiredPoolsJson, quoteJson, status, readySeq, currentAttemptId, createdAt, updatedAt)
    VALUES (?, ?, 'actor', 'project', 'project', 'video', ?, 'submit', ?, ?, 1, 'hash', '{}', 'submit',
      '{}', '[]', '{}', ?, (SELECT COALESCE(MAX(readySeq),0)+1 FROM execution_operations), ?, datetime('now'), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET status=excluded.status`)
    .run(operation, operation, jobId, revision, attempt, input.status, attempt);
  db.prepare(`INSERT INTO execution_attempts
    (id, operationId, permitId, actorId, businessAttemptNo, submitRound, transportSeq, providerSnapshotJson,
     submissionState, terminalState, instanceId, fence, leaseOwner, leaseUntil, remoteId, receiptJson,
     policyVersion, accountingPeriod, currency, reservedMinor, costState, createdAt, updatedAt)
    VALUES (?, ?, ?, 'actor', 1, 1, 1, '{}', ?, ?, 'instance', 1, 'owner', datetime('now'), ?, ?,
      1, '2026-12', 'CNY', 0, 'reserved', datetime('now'), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET submissionState=excluded.submissionState, terminalState=excluded.terminalState,
      remoteId=excluded.remoteId, receiptJson=excluded.receiptJson`)
    .run(attempt, operation, attempt, input.submissionState, input.terminalState ?? null, input.remoteId ?? null,
      input.resultRef ? JSON.stringify({ resultRef: input.resultRef }) : null);
}
