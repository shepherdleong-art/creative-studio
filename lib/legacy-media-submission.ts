import type Database from 'better-sqlite3';

export function legacyMediaExecutionRevision(value: unknown): string {
  const revision = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return `r${revision}`;
}

/** The submit receipt can commit before its identity or output reaches the business row. */
export function readLegacyMediaSubmission(db: Database.Database, input: {
  module: 'image' | 'video'; taskId: string; inputRevision: string;
}) {
  const row = db.prepare(`
    SELECT o.status, o.resultJson, a.submissionState, a.terminalState, a.remoteId, a.receiptJson
    FROM execution_operations o
    LEFT JOIN execution_attempts a ON a.id = o.currentAttemptId
    WHERE o.module = ? AND o.taskId = ? AND o.operationKey = ?
  `).get(input.module, input.taskId, `${input.module}/${input.taskId}/submit/${input.inputRevision}`) as {
    status: string; resultJson: string | null; submissionState: string | null; terminalState: string | null;
    remoteId: string | null; receiptJson: string | null;
  } | undefined;
  if (!row) return undefined;
  let resultRef: string | undefined;
  for (const serialized of [row.resultJson, row.receiptJson]) {
    if (!serialized) continue;
    try {
      const ref = JSON.parse(serialized)?.resultRef;
      if (typeof ref === 'string' && ref.trim()) { resultRef = ref.trim(); break; }
    } catch { /* 损坏的回执不能凭猜测变成下载地址。 */ }
  }
  return { ...row, resultRef };
}

export interface VideoRetrySource {
  id: string; status: string; executionRevision: number; providerStatus: string | null;
  providerTaskId: string | null; remoteVideoUrl: string | null; localVideoPath: string | null; unifiedTaskId: string | null;
}

export type VideoRetryDecision =
  | { kind: 'resubmit' }
  | { kind: 'recover'; remoteId: string | null; resultUrl: string | null }
  | { kind: 'check'; message: string };

export function decideVideoJobRetry(db: Database.Database, job: VideoRetrySource): VideoRetryDecision {
  const hasLedger = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_operations'").get();
  const op = hasLedger ? readLegacyMediaSubmission(db, {
    module: 'video', taskId: job.id, inputRevision: legacyMediaExecutionRevision(job.executionRevision),
  }) : undefined;
  const channel = hasLedger && job.unifiedTaskId ? db.prepare(`
    SELECT c.state, c.remoteId FROM execution_media_tasks t JOIN execution_media_channels c
      ON c.mediaTaskId=t.id AND c.channelKey=t.currentChannelKey
    WHERE t.id=? AND t.module='video' AND t.taskId=? AND c.executionRevision=?
  `).get(job.unifiedTaskId, job.id, job.executionRevision) as { state: string; remoteId: string | null } | undefined : undefined;
  const remoteId = op?.remoteId?.trim() || job.providerTaskId?.trim() || channel?.remoteId?.trim() || null;
  const resultUrl = op?.resultRef || job.remoteVideoUrl?.trim() || null;
  if (resultUrl) return { kind: 'recover', remoteId, resultUrl };
  if (job.localVideoPath) {
    if (remoteId) return { kind: 'recover', remoteId, resultUrl };
    return { kind: 'check', message: '原任务已有本地成片，请查看原任务结果。' };
  }
  if (op?.terminalState === 'failed' || op?.terminalState === 'not_created') return { kind: 'resubmit' };
  const hasSubmissionEvidence = ['accepted', 'unknown', 'succeeded'].includes(channel?.state ?? '')
    || (op && (['maybe_sent', 'accepted', 'reconciling', 'unknown', 'succeeded'].includes(op.status)
      || ['maybe_sent', 'accepted', 'terminal'].includes(op.submissionState ?? '') || Boolean(op.remoteId)));
  if (!hasSubmissionEvidence && job.providerStatus === 'failed' && ['failed', 'canceled'].includes(job.status)) {
    return { kind: 'resubmit' };
  }
  if (remoteId) return { kind: 'recover', remoteId, resultUrl };
  if (hasSubmissionEvidence
    || ['unknown', 'needs_check', 'accepted', 'submitted', 'running', 'succeeded', 'download_failed'].includes(job.providerStatus ?? '')) {
    return { kind: 'check', message: '原任务的远端提交结果待核实，请先核对执行记录。' };
  }
  return { kind: 'resubmit' };
}
