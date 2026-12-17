import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ExecutionErrorCapture } from '../media-core/execution/context.ts';
import { VIDEO_INPUT_REJECTION_CODES, videoInputRejectionHint } from '../media-core/submission-evidence.ts';
import { getTaskPrincipal } from './task-principals.ts';
import { IMAGE_SAFETY_MESSAGE, IMAGE_SAFETY_REJECTED } from '../image-safety-rejection.ts';
import {
  VIDEO_MEDIA_METADATA_FAILURE_MARKER,
  VIDEO_PROVIDER_FAILED,
  VIDEO_PROVIDER_MEDIA_METADATA_FAILED,
  videoPollFailureMessage,
} from '../video-poll-failure.ts';
import {
  CLIENT_UI_ENTRY_LABELS,
  CLIENT_UI_EXCEPTION_LABELS,
  CLIENT_UI_OPERATION_LABELS,
  CLIENT_UI_SUMMARY_MESSAGES,
  clientUiClassification,
  clientUiGroupKey,
  clientUiPageLabel,
  sanitizeClientUiDiagnostic,
  type ClientUiClassification,
  type ClientUiEntry,
  type ClientUiExceptionType,
  type ClientUiFingerprintVersion,
  type ClientUiOperation,
  type ClientUiSummaryCode,
  type ClientUiDiagnosticPayload,
  type SanitizedClientUiDiagnostic,
  type TeamErrorSimilarStats,
} from './client-ui-diagnostic-contract.ts';

export const TEAM_ERROR_STAGES = [
  'upload', 'remote_submit', 'remote_poll', 'download', 'local_media',
  'client_update', 'client_ui', 'server_release', 'server_config', 'server_api', 'storage',
] as const;
export type TeamErrorStage = typeof TEAM_ERROR_STAGES[number];
export type TeamErrorOrigin = 'server' | 'server_api' | 'worker' | 'client';
export type TeamErrorOutcome = 'final' | 'recovered';
const CLIENT_UI_STATS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CLIENT_UI_STATS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface TeamViewer {
  userId: string;
  role: 'employee' | 'admin';
}

export class TeamDiagnosticsError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TeamDiagnosticsError';
    this.status = status;
    this.code = code;
  }
}

export function parseTeamErrorStatsSnapshot(value: string | null, now: Date = new Date()): Date {
  if (value === null) return now;
  if (!CLIENT_UI_STATS_TIMESTAMP.test(value)) {
    throw new TeamDiagnosticsError(400, 'invalid_stats_snapshot', '统计时点格式无效。');
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed > now.getTime()) {
    throw new TeamDiagnosticsError(400, 'invalid_stats_snapshot', '统计时点无效或晚于当前时间。');
  }
  return new Date(parsed);
}

export interface TeamErrorView {
  errorId: string;
  actorUserId: string;
  employeeId?: string;
  actorDisplayName?: string;
  module: string;
  taskId: string | null;
  operationId: string | null;
  attemptId: string | null;
  transferId: string | null;
  phase: string | null;
  scope: { resourceType: string; resourceId: string } | null;
  stage: TeamErrorStage;
  code: string;
  statusCode: number | null;
  safeMessage: string;
  actionHint: string;
  origin: TeamErrorOrigin;
  outcome: TeamErrorOutcome;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  eventKey: string | null;
  scopeName: string | null;
  model: string | null;
  taskHref: string | null;
  videoPollStatus?: 'checking' | 'failed' | 'recovered';
  taskAssociation: 'verified' | 'unknown';
  impactLabel: '已关联生产任务' | '生产影响未知';
  clientEntry: ClientUiEntry | null;
  clientEntryLabel: string | null;
  capturedAt: string | null;
  receivedAt: string;
  route: string | null;
  pageLabel: string | null;
  operation: ClientUiOperation | null;
  operationLabel: string | null;
  exceptionType: ClientUiExceptionType | null;
  exceptionTypeLabel: string | null;
  summaryCode: ClientUiSummaryCode | null;
  summary: string | null;
  messageFingerprint: string | null;
  fingerprintVersion: ClientUiFingerprintVersion | null;
  sourceLocation: { file: string; line: number; column: number } | null;
  classification: ClientUiClassification;
  similarStats: TeamErrorSimilarStats | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  configVersion: string | null;
  createdAt: string;
}

interface ErrorRow {
  providerSnapshotJson?: string | null;
  remotePollRecovered?: number;
  videoPollFailure?: string | null;
  id: string;
  actorUserId: string;
  employeeId?: string;
  displayName?: string;
  module: string;
  taskId: string | null;
  operationId: string | null;
  attemptId: string | null;
  transferId: string | null;
  phase: string | null;
  scopeType: string | null;
  scopeId: string | null;
  stage: TeamErrorStage;
  code: string;
  statusCode: number | null;
  safeMessage: string;
  actionHint: string;
  origin: TeamErrorOrigin;
  outcome: TeamErrorOutcome;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  eventKey: string | null;
  scopeName: string | null;
  model: string | null;
  taskHref: string | null;
  clientEntry: string | null;
  capturedAt: string | null;
  clientRoute: string | null;
  clientOperation: string | null;
  exceptionType: string | null;
  summaryCode: string | null;
  messageFingerprint: string | null;
  fingerprintVersion: string | null;
  sourceFile: string | null;
  sourceLine: number | null;
  sourceColumn: number | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  configVersion: string | null;
  createdAt: string;
}

function associationForResource(db: Database.Database, resourceType: string, resourceId: string): (ExecutionAssociation & { attemptId: string | null }) | null {
  if (tableExists(db, 'execution_operations') && tableExists(db, 'execution_attempts')) {
    const operation = db.prepare(`
      SELECT id AS operationId, actorId, module, taskId, scopeType, scopeId,
        configVersion, clientVersion, serverReleaseId, currentAttemptId
      FROM execution_operations WHERE scopeType = ? AND scopeId = ? ORDER BY updatedAt DESC, id DESC LIMIT 1
    `).get(resourceType, resourceId) as ExecutionAssociation | undefined;
    if (operation) {
      const latestAttempt = db.prepare('SELECT id FROM execution_attempts WHERE operationId = ? ORDER BY transportSeq DESC LIMIT 1')
        .pluck().get(operation.operationId) as string | undefined;
      return { ...operation, attemptId: latestAttempt ?? operation.currentAttemptId };
    }
  }
  const principal = db.prepare(`
    SELECT actorUserId, module, taskId, scopeType, scopeId FROM team_task_principals
    WHERE scopeType = ? AND scopeId = ? ORDER BY createdAt DESC LIMIT 1
  `).get(resourceType, resourceId) as {
    actorUserId: string; module: string; taskId: string; scopeType: string; scopeId: string;
  } | undefined;
  if (!principal) return null;
  return {
    operationId: '', actorId: principal.actorUserId, module: principal.module,
    taskId: principal.taskId, scopeType: principal.scopeType, scopeId: principal.scopeId,
    configVersion: null, clientVersion: null, serverReleaseId: null,
    currentAttemptId: null, attemptId: null,
  };
}

interface ExecutionAssociation {
  operationId: string;
  actorId: string;
  module: string;
  taskId: string;
  scopeType: string;
  scopeId: string;
  configVersion: string | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  currentAttemptId: string | null;
  attemptId?: string | null;
  model?: string | null;
}

const STAGE_MESSAGES: Record<TeamErrorStage, string> = {
  upload: '上传失败，请检查本机磁盘和网络后重试。',
  remote_submit: '上游提交失败，请凭错误编号联系管理员核查。',
  remote_poll: '上游结果查询失败，请凭错误编号联系管理员核查。',
  download: '下载失败，请检查网络和本机磁盘后重试。',
  local_media: '本地媒体处理失败，请凭错误编号联系管理员核查。',
  client_update: '客户端更新失败，当前版本仍保留，请联系管理员修复。',
  client_ui: '客户端界面运行失败，请凭错误编号联系管理员核查。',
  server_release: '服务端发布失败，请联系管理员检查发布记录。',
  server_config: '服务端配置不可用，请联系管理员检查配置版本。',
  server_api: '服务端处理请求时发生故障，请稍后重试；若持续失败，请凭错误编号联系管理员。',
  storage: '结果保存或存储处理失败，请检查服务磁盘后重试；若持续失败，请联系管理员。',
};

function stageMessage(stage: TeamErrorStage, code: string): string {
  if (stage === 'remote_poll' && code === IMAGE_SAFETY_REJECTED) return IMAGE_SAFETY_MESSAGE;
  return STAGE_MESSAGES[stage] ?? '发生故障，请凭错误编号联系管理员。';
}

export function teamErrorActionHint(
  stage: TeamErrorStage,
  context: {
    taskAssociation?: 'verified' | 'unknown';
    classification?: ClientUiClassification;
    code?: string;
  } = {},
): string {
  if (stage === 'client_ui') {
    if (context.taskAssociation === 'verified') {
      return '查看关联任务的实际状态；界面异常与生产任务的因果关系需分别判断，不要据此自动重发。';
    }
    if (context.classification === 'insufficient_info') {
      return '生产影响未知。请先核对相关任务状态；这条报告缺少页面或分类信息，不要重复提交。';
    }
    return '生产影响未知。请先核对相关任务状态，不要因这条界面异常重复提交。';
  }
  if (stage === 'download') return '确认网络和服务磁盘可用后重试下载，不要重新提交已受理的生成任务。';
  if (stage === 'storage' || stage === 'local_media') return '保留当前任务，检查服务磁盘与媒体运行环境后重试；不要重复提交已受理任务。';
  if (stage === 'server_api') return '稍后重试当前操作；若持续失败，请将错误编号提供给管理员排查。';
  if (stage === 'remote_poll' && context.code === IMAGE_SAFETY_REJECTED) return '';
  if (stage === 'remote_poll') return '保留任务并继续核查远端结果；不要重复提交生成，必要时凭错误编号联系管理员。';
  return '按当前任务提供的重试入口操作；若仍失败，请凭错误编号联系管理员。';
}

function teamErrorOrigin(stage: TeamErrorStage): TeamErrorOrigin {
  if (['upload', 'download', 'client_update', 'client_ui'].includes(stage)) return 'client';
  if (stage === 'server_api') return 'server_api';
  if (['local_media', 'storage'].includes(stage)) return 'worker';
  return 'server';
}

const EXPECTED_ERROR_CODES = new Set([
  'cancelled', 'stage_canceled', 'aborted', 'abort_error', 'invalid_input', 'invalid_request',
  'invalid_receipt', 'validation_failed', 'bad_request', 'not_found', 'csrf_invalid',
  'execution_deferred', 'execution_not_ready', 'pool_capacity', 'personal_concurrency',
]);

export function isReportableTeamError(code: string): boolean {
  return !EXPECTED_ERROR_CODES.has(code) && !/^(?:cancel|abort)/i.test(code);
}

export function safeTeamProviderModel(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const safeToken = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return /^[a-z0-9][a-z0-9_./:+-]{0,119}$/i.test(trimmed) ? trimmed : null;
  };
  const record = snapshot as Record<string, unknown>;
  for (const key of ['requestModel', 'model', 'modelAlias']) {
    const model = safeToken(record[key]);
    if (model) return model;
  }
  for (const key of ['provider', 'providerConfig', 'snapshot']) {
    const nested = record[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const model = safeTeamProviderModel(nested);
      if (model) return model;
    }
  }
  return null;
}

function requiredToken(value: unknown, fallback: string, maximum = 80): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim();
  return /^[a-z][a-z0-9_.-]*$/i.test(normalized) && normalized.length <= maximum
    ? normalized
    : fallback;
}

function optionalId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/i.test(value) ? value : null;
}

function optionalTaskId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(normalized) ? normalized : null;
}

function optionalVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return /^[a-z0-9][a-z0-9_.-]*$/i.test(normalized) && normalized.length <= 80 ? normalized : null;
}

function optionalStatus(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) >= 100 && Number(value) <= 599 ? Number(value) : null;
}

function normalizedClientUiPhase(value: unknown): string | null {
  return requiredToken(value, '', 80) || null;
}

function assertClientUiEventPair(stage: TeamErrorStage, phase: string | null, code: string): void {
  if (stage !== 'client_ui') return;
  if ((phase === 'error' && code === 'ui_runtime_error')
    || (phase === 'unhandledrejection' && code === 'unhandled_rejection')) return;
  throw new TeamDiagnosticsError(
    400,
    'invalid_client_ui_event_pair',
    '客户端界面错误只接受 error/ui_runtime_error 或 unhandledrejection/unhandled_rejection。',
  );
}

function safeProviderSnapshotModel(serialized: string | null | undefined): string | null {
  if (!serialized) return null;
  try { return safeTeamProviderModel(JSON.parse(serialized)); } catch { return null; }
}

function clientUiFieldsForRow(row: ErrorRow): SanitizedClientUiDiagnostic | null {
  if (row.stage !== 'client_ui') return null;
  return sanitizeClientUiDiagnostic({
    clientEntry: row.clientEntry,
    capturedAt: row.capturedAt,
    route: row.clientRoute,
    operation: row.clientOperation,
    exceptionType: row.exceptionType,
    summaryCode: row.summaryCode,
    messageFingerprint: row.messageFingerprint,
    fingerprintVersion: row.fingerprintVersion,
    sourceFile: row.sourceFile,
    sourceLine: row.sourceLine,
    sourceColumn: row.sourceColumn,
  }, new Date(row.createdAt));
}

function mapError(row: ErrorRow, similarStats: TeamErrorSimilarStats | null = null): TeamErrorView {
  const remotePollRecovered = row.remotePollRecovered === 1;
  const videoPollFailure = row.videoPollFailure;
  const videoPollFailed = !remotePollRecovered && !!videoPollFailure && videoPollFailure !== 'checking';
  const rejectionHint = videoPollFailed
    ? videoInputRejectionHint({ code: videoPollFailure, category: 'client_rejected', httpStatus: null })
    : null;
  const videoPollStatus = row.module === 'video' && row.stage === 'remote_poll'
    && (row.code === 'provider_poll_failed' || row.code === VIDEO_PROVIDER_FAILED
      || row.code === VIDEO_PROVIDER_MEDIA_METADATA_FAILED || videoPollFailure
      || (remotePollRecovered && VIDEO_INPUT_REJECTION_CODES.includes(row.code)))
    ? remotePollRecovered ? 'recovered' : videoPollFailed ? 'failed' : 'checking'
    : undefined;
  const taskId = optionalTaskId(row.taskId);
  const taskAssociation = taskId ? 'verified' : 'unknown';
  const clientUi = clientUiFieldsForRow(row);
  const classification: ClientUiClassification = clientUi
    ? clientUiClassification(clientUi, row.phase, row.code)
    : 'not_applicable';
  return {
    errorId: row.id,
    actorUserId: row.actorUserId,
    ...(row.employeeId !== undefined ? { employeeId: row.employeeId } : {}),
    ...(row.displayName !== undefined ? { actorDisplayName: row.displayName } : {}),
    module: row.module,
    taskId,
    operationId: row.operationId,
    attemptId: row.attemptId,
    transferId: row.transferId ?? null,
    phase: row.phase ?? null,
    scope: row.scopeType && row.scopeId
      ? { resourceType: row.scopeType, resourceId: row.scopeId }
      : null,
    stage: row.stage,
    code: row.module === 'video' && row.stage === 'remote_poll' && row.code === VIDEO_PROVIDER_MEDIA_METADATA_FAILED
      ? VIDEO_PROVIDER_FAILED
      : row.code,
    statusCode: row.statusCode,
    safeMessage: remotePollRecovered && (row.module === 'video' || row.code === IMAGE_SAFETY_REJECTED)
      ? '该任务已有成功结果。'
      : videoPollFailed
        ? videoPollFailureMessage(videoPollFailure)
        : videoPollFailure === 'checking'
          ? '当前生成轮次仍需核查远端结果。'
          : stageMessage(row.stage, row.code),
    actionHint: remotePollRecovered
      ? '该任务已有成功结果，历史诊断已保留，无需重复生成。'
      : videoPollFailed
        ? rejectionHint ?? '请核对当前任务和费用状态，确认后可按需单条重做。'
        : teamErrorActionHint(row.stage, { taskAssociation, classification, code: row.code }),
    origin: ['server', 'server_api', 'worker', 'client'].includes(row.origin)
      ? row.origin as TeamErrorOrigin : teamErrorOrigin(row.stage),
    outcome: remotePollRecovered || row.outcome === 'recovered' ? 'recovered' : 'final',
    ...(videoPollStatus ? { videoPollStatus } : {}),
    resolvedAt: row.resolvedAt ?? null,
    resolvedByUserId: row.resolvedByUserId ?? null,
    eventKey: row.eventKey ?? null,
    scopeName: row.scopeName ?? null,
    model: row.model ?? safeProviderSnapshotModel(row.providerSnapshotJson),
    taskHref: taskId ? `/team/errors/${encodeURIComponent(row.id)}/task` : null,
    taskAssociation,
    impactLabel: taskId ? '已关联生产任务' : '生产影响未知',
    clientEntry: clientUi?.clientEntry ?? null,
    clientEntryLabel: clientUi?.clientEntry ? CLIENT_UI_ENTRY_LABELS[clientUi.clientEntry] : null,
    capturedAt: clientUi?.capturedAt ?? null,
    receivedAt: row.createdAt,
    route: clientUi?.route ?? null,
    pageLabel: clientUiPageLabel(clientUi?.route ?? null),
    operation: clientUi?.operation ?? null,
    operationLabel: clientUi?.operation ? CLIENT_UI_OPERATION_LABELS[clientUi.operation] : null,
    exceptionType: clientUi?.exceptionType ?? null,
    exceptionTypeLabel: clientUi?.exceptionType ? CLIENT_UI_EXCEPTION_LABELS[clientUi.exceptionType] : null,
    summaryCode: clientUi?.summaryCode ?? null,
    summary: clientUi?.summaryCode ? CLIENT_UI_SUMMARY_MESSAGES[clientUi.summaryCode] : null,
    messageFingerprint: clientUi?.messageFingerprint ?? null,
    fingerprintVersion: clientUi?.fingerprintVersion ?? null,
    sourceLocation: clientUi?.sourceLocation ?? null,
    classification,
    similarStats,
    clientVersion: optionalVersion(row.clientVersion),
    serverReleaseId: optionalVersion(row.serverReleaseId),
    configVersion: optionalVersion(row.configVersion),
    createdAt: row.createdAt,
  };
}

/** 原 attempt 或同一统一制作任务的备用通道成功，表示远端错误已恢复；不跨人工重开的生成轮次。 */
function recoveredRemotePollSql(db: Database.Database): string {
  if (!tableExists(db, 'execution_attempts') || !tableExists(db, 'execution_operations')) return '0';
  const successfulAttempt = `((e.code = 'provider_poll_failed' OR ${videoTerminalProviderCodeSql}) AND EXISTS (
    SELECT 1 FROM execution_attempts a
    JOIN execution_operations o ON o.id = a.operationId
    WHERE a.id = e.attemptId AND o.id = e.operationId AND a.terminalState = 'succeeded'
      AND (e.module <> 'video' OR (${videoPollIdentitySql}))
  ))`;
  const successfulUnifiedTask = tableExists(db, 'execution_media_tasks')
    ? `((e.code IN ('provider_poll_failed', 'provider_failed', '${IMAGE_SAFETY_REJECTED}') OR ${videoTerminalProviderCodeSql}) AND EXISTS (
      SELECT 1 FROM execution_attempts a
      JOIN execution_operations o ON o.id = a.operationId
      JOIN execution_media_tasks t ON t.id = o.mediaTaskId
      WHERE a.id = e.attemptId AND o.id = e.operationId
        AND t.taskId = e.taskId AND t.module = e.module
        AND t.actorId = e.actorUserId AND t.status = 'succeeded'
        AND (e.module <> 'video' OR (${videoPollIdentitySql}))
    ))`
    : '0';
  return `(e.stage = 'remote_poll' AND (${successfulAttempt} OR ${successfulUnifiedTask}))`;
}

const videoRejectionCodesSql = VIDEO_INPUT_REJECTION_CODES.map(code => `'${code}'`).join(', ');
const videoTerminalCodesSql = `('${VIDEO_PROVIDER_FAILED}', '${VIDEO_PROVIDER_MEDIA_METADATA_FAILED}', ${videoRejectionCodesSql})`;
const videoTerminalProviderCodeSql = `(e.module = 'video' AND e.code IN ${videoTerminalCodesSql})`;

const videoPollIdentitySql = `a.actorId = e.actorUserId AND o.actorId = e.actorUserId
  AND o.module = e.module AND o.taskId = e.taskId AND o.step = 'submit'`;

// The attempt identifies the original operation. A unified parent identifies its
// generation round even after the business job points to a new one.
function videoPollFailureSql(db: Database.Database): string {
  if (!tableExists(db, 'execution_attempts') || !tableExists(db, 'execution_operations')) return 'NULL';
  const hasUnifiedTasks = tableExists(db, 'execution_media_tasks');
  const videoColumns = db.prepare("SELECT name FROM pragma_table_info('video_jobs')").pluck().all();
  const hasVideoJobs = videoColumns.includes('executionRevision')
    && (!hasUnifiedTasks || videoColumns.includes('unifiedTaskId'));
  return `CASE WHEN e.stage = 'remote_poll' AND e.module = 'video'
    AND (e.code = 'provider_poll_failed' OR ${videoTerminalProviderCodeSql}) THEN (
    SELECT CASE
      ${hasUnifiedTasks ? "WHEN o.mediaTaskId IS NOT NULL AND t.status <> 'failed' THEN 'checking'" : ''}
      ${hasVideoJobs ? `WHEN v.id IS NOT NULL
        AND (v.status <> 'failed' OR v.localVideoPath IS NOT NULL OR v.remoteVideoUrl IS NOT NULL) THEN 'checking'` : ''}
      WHEN a.errorCode IN ('${VIDEO_PROVIDER_MEDIA_METADATA_FAILED}', ${videoRejectionCodesSql}) THEN a.errorCode
      ${hasVideoJobs ? `WHEN v.providerStatus = 'failed' AND v.providerTaskId = a.remoteId
        AND (instr(lower(CASE WHEN json_valid(v.providerRawResponse)
          THEN json_extract(v.providerRawResponse, '$.error.message') END), '${VIDEO_MEDIA_METADATA_FAILURE_MARKER}') > 0
          OR (v.errorMessage LIKE 'Video generation failed: %'
            AND instr(lower(v.errorMessage), '${VIDEO_MEDIA_METADATA_FAILURE_MARKER}') > 0))
        THEN '${VIDEO_PROVIDER_MEDIA_METADATA_FAILED}'` : ''}
      ELSE '${VIDEO_PROVIDER_FAILED}'
    END
    FROM execution_attempts a
    JOIN execution_operations o ON o.id = a.operationId
    ${hasUnifiedTasks ? `LEFT JOIN execution_media_tasks t ON t.id = o.mediaTaskId
      AND t.actorId = e.actorUserId AND t.module = e.module AND t.taskId = e.taskId` : ''}
    ${hasVideoJobs ? `LEFT JOIN video_jobs v ON v.id = o.taskId
      AND o.inputRevision = 'r' || COALESCE(v.executionRevision, 0)
      ${hasUnifiedTasks ? 'AND o.mediaTaskId IS v.unifiedTaskId' : ''}` : ''}
    WHERE a.id = e.attemptId AND o.id = e.operationId AND ${videoPollIdentitySql}
      AND trim(a.remoteId) <> '' AND a.submissionState = 'terminal' AND a.terminalState = 'failed'
      AND a.errorCode IN ${videoTerminalCodesSql}
      AND (a.errorCode = e.code OR e.code = 'provider_poll_failed')
      AND o.status = 'failed' AND o.currentAttemptId = a.id
      ${hasUnifiedTasks ? 'AND (o.mediaTaskId IS NULL OR t.id IS NOT NULL)' : ''}
  ) END`;
}

function getError(db: Database.Database, errorId: string): TeamErrorView | null {
  const row = db.prepare(`SELECT e.*, ${recoveredRemotePollSql(db)} AS remotePollRecovered,
    ${videoPollFailureSql(db)} AS videoPollFailure
    FROM team_error_records e WHERE e.id = ?`).get(errorId) as ErrorRow | undefined;
  return row ? mapError(row) : null;
}

function associationForAttempt(db: Database.Database, attemptId: string): (ExecutionAssociation & { attemptId: string }) | null {
  const row = db.prepare(`
    SELECT o.id AS operationId, o.actorId, o.module, o.taskId, o.scopeType, o.scopeId,
      o.configVersion, o.clientVersion, o.serverReleaseId, o.currentAttemptId,
      a.providerSnapshotJson, a.id AS attemptId
    FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE a.id = ?
  `).get(attemptId) as (ExecutionAssociation & { attemptId: string }) | undefined;
  return row ?? null;
}

function associationForTask(db: Database.Database, taskId: string): (ExecutionAssociation & { attemptId: string | null }) | null {
  if (tableExists(db, 'execution_operations') && tableExists(db, 'execution_attempts')) {
    const operation = db.prepare(`
      SELECT id AS operationId, actorId, module, taskId, scopeType, scopeId,
        configVersion, clientVersion, serverReleaseId, currentAttemptId
      FROM execution_operations WHERE taskId = ? ORDER BY updatedAt DESC, id DESC LIMIT 1
    `).get(taskId) as ExecutionAssociation | undefined;
    if (operation) {
      const latestAttempt = db.prepare(`
        SELECT id FROM execution_attempts WHERE operationId = ? ORDER BY transportSeq DESC LIMIT 1
      `).pluck().get(operation.operationId) as string | undefined;
      return { ...operation, attemptId: latestAttempt ?? operation.currentAttemptId };
    }
  }
  const principal = db.prepare(`
    SELECT actorUserId, module, taskId, scopeType, scopeId
    FROM team_task_principals WHERE taskId = ? ORDER BY createdAt DESC LIMIT 1
  `).get(taskId) as {
    actorUserId: string; module: string; taskId: string; scopeType: string; scopeId: string;
  } | undefined;
  if (!principal) return null;
  return {
    operationId: '', actorId: principal.actorUserId, module: principal.module,
    taskId: principal.taskId, scopeType: principal.scopeType, scopeId: principal.scopeId,
    configVersion: null, clientVersion: null, serverReleaseId: null,
    currentAttemptId: null, attemptId: null,
  };
}

export interface RecordTeamErrorInput extends ClientUiDiagnosticPayload {
  actorUserId: string;
  module: string;
  taskId?: string | null;
  operationId?: string | null;
  attemptId?: string | null;
  transferId?: string | null;
  phase?: string | null;
  scope?: { resourceType: string; resourceId: string } | null;
  stage: TeamErrorStage;
  code: string;
  statusCode?: number | null;
  safeMessage?: string;
  clientVersion?: string | null;
  serverReleaseId?: string | null;
  configVersion?: string | null;
  clientEventId?: string | null;
  eventKey?: string | null;
  origin?: TeamErrorOrigin;
  outcome?: TeamErrorOutcome;
}

export function recordTeamError(
  db: Database.Database,
  input: RecordTeamErrorInput,
  options: { now?: Date } = {},
): TeamErrorView {
  if (!TEAM_ERROR_STAGES.includes(input.stage)) {
    throw new TeamDiagnosticsError(400, 'invalid_error_stage', '错误阶段无效。');
  }
  const associated = input.attemptId ? associationForAttempt(db, input.attemptId) : null;
  const actorUserId = associated?.actorId ?? input.actorUserId;
  const clientEventId = optionalId(input.clientEventId);
  const eventKey = input.eventKey?.trim().slice(0, 240) || null;
  const outcome = input.outcome === 'recovered' ? 'recovered' : 'final';
  if (eventKey) {
    const existing = db.prepare('SELECT id FROM team_error_records WHERE eventKey = ?').pluck().get(eventKey) as string | undefined;
    if (existing) {
      if (outcome === 'recovered') db.prepare("UPDATE team_error_records SET outcome = 'recovered' WHERE id = ? AND outcome = 'final'").run(existing);
      return getError(db, existing)!;
    }
  }
  if (clientEventId) {
    const existing = db.prepare('SELECT id FROM team_error_records WHERE actorUserId = ? AND clientEventId = ?')
      .pluck().get(actorUserId, clientEventId) as string | undefined;
    if (existing) return getError(db, existing)!;
  }
  const stage = input.stage;
  const code = requiredToken(input.code, 'unknown_error');
  const phase = normalizedClientUiPhase(input.phase);
  assertClientUiEventPair(stage, phase, code);
  const id = randomUUID();
  const receivedAt = options.now ?? new Date();
  const taskId = associated?.taskId ?? optionalTaskId(input.taskId);
  const clientUi = stage === 'client_ui' ? sanitizeClientUiDiagnostic(input, receivedAt) : null;
  db.prepare(`
    INSERT INTO team_error_records (
      id, actorUserId, module, taskId, operationId, attemptId, scopeType, scopeId,
      stage, code, statusCode, safeMessage, clientVersion, serverReleaseId,
      configVersion, clientEventId, transferId, phase, eventKey, origin, outcome, createdAt,
      clientEntry, capturedAt, clientRoute, clientOperation, exceptionType,
      summaryCode, messageFingerprint, fingerprintVersion, sourceFile, sourceLine, sourceColumn
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, actorUserId,
    associated?.module ?? requiredToken(input.module, 'unknown', 60),
    taskId,
    associated?.operationId ?? input.operationId ?? null,
    associated?.attemptId ?? input.attemptId ?? null,
    associated?.scopeType ?? input.scope?.resourceType ?? null,
    associated?.scopeId ?? input.scope?.resourceId ?? null,
    stage, code, optionalStatus(input.statusCode),
    stageMessage(stage, code),
    optionalVersion(input.clientVersion) ?? optionalVersion(associated?.clientVersion),
    optionalVersion(input.serverReleaseId) ?? optionalVersion(associated?.serverReleaseId),
    optionalVersion(input.configVersion) ?? optionalVersion(associated?.configVersion),
    clientEventId, optionalId(input.transferId),
    phase,
    eventKey, input.origin ?? teamErrorOrigin(stage), outcome, receivedAt.toISOString(),
    clientUi?.clientEntry ?? null,
    clientUi?.capturedAt ?? null,
    clientUi?.route ?? null,
    clientUi?.operation ?? null,
    clientUi?.exceptionType ?? null,
    clientUi?.summaryCode ?? null,
    clientUi?.messageFingerprint ?? null,
    clientUi?.fingerprintVersion ?? null,
    clientUi?.sourceLocation?.file ?? null,
    clientUi?.sourceLocation?.line ?? null,
    clientUi?.sourceLocation?.column ?? null,
  );
  return getError(db, id)!;
}

export function recordTeamExecutionError(db: Database.Database, input: ExecutionErrorCapture & {
  serverReleaseId?: string;
  diagnosticOutcome?: TeamErrorOutcome;
}): TeamErrorView | null {
  const executionAssociation = input.attemptId ? associationForAttempt(db, input.attemptId) : null;
  const principal = !executionAssociation && input.module && input.taskId
    ? getTaskPrincipal(db, input.module, input.taskId) : null;
  if (principal && input.actorUserId && principal.actorUserId !== input.actorUserId) return null;
  const association = executionAssociation ?? (principal ? {
    operationId: '', actorId: principal.actorUserId, module: principal.module, taskId: principal.taskId,
    scopeType: principal.scope.resourceType, scopeId: principal.scope.resourceId,
    configVersion: null, clientVersion: null, serverReleaseId: null, currentAttemptId: null,
  } : null);
  if (!association) throw new TeamDiagnosticsError(404, 'attempt_not_found', '执行尝试不存在。');
  const code = requiredToken(input.errorCode, 'execution_failed');
  if (!isReportableTeamError(code)) return null;
  const existing = input.attemptId ? db.prepare(`
    SELECT id FROM team_error_records WHERE attemptId = ? AND stage = ? AND code = ?
  `).pluck().get(input.attemptId, input.stage, code) as string | undefined : undefined;
  if (existing) return getError(db, existing)!;
  const taskIdentity = `${association.actorId}:${association.module}:${association.taskId}:${input.stage}:${code}`;
  const eventKey = input.eventKey ?? (input.attemptId
    ? `attempt:${input.attemptId}:${input.stage}:${code}`
    : `task:${createHash('sha256').update(taskIdentity).digest('hex')}`);
  return recordTeamError(db, {
    actorUserId: association.actorId,
    module: association.module,
    attemptId: input.attemptId ?? null,
    operationId: executionAssociation?.operationId || null,
    taskId: association.taskId,
    scope: { resourceType: association.scopeType, resourceId: association.scopeId },
    stage: input.stage,
    code,
    serverReleaseId: input.serverReleaseId,
    eventKey,
    origin: 'worker',
    outcome: input.diagnosticOutcome,
  });
}

export function markTeamTaskErrorRecovered(
  db: Database.Database,
  input: { taskId: string; module: string; stage: 'download' | 'storage' },
): void {
  db.prepare("UPDATE team_error_records SET outcome = 'recovered' WHERE taskId = ? AND module = ? AND stage IN ('download', 'storage') AND outcome = 'final'")
    .run(input.taskId, input.module);
}

export function reportClientError(
  db: Database.Database,
  viewer: TeamViewer,
  input: ClientUiDiagnosticPayload & {
    clientEventId?: string;
    taskId?: string;
    stage: TeamErrorStage;
    code: string;
    statusCode?: number;
    message?: string;
    actorUserId?: string;
    operationId?: string;
    attemptId?: string;
    resourceType?: string;
    resourceId?: string;
    transferId?: string;
    phase?: string;
  },
  versions: { clientVersion?: string; serverReleaseId?: string },
): TeamErrorView {
  const requestedTaskId = optionalTaskId(input.taskId);
  const verified = requestedTaskId
    ? associationForTask(db, requestedTaskId)
    : input.resourceType && input.resourceId
      ? associationForResource(db, requiredToken(input.resourceType, ''), input.resourceId)
      : null;
  const associationRequested = Boolean(requestedTaskId || (input.resourceType && input.resourceId));
  if (associationRequested && (!verified || (viewer.role !== 'admin' && verified.actorId !== viewer.userId))) {
    throw new TeamDiagnosticsError(403, 'error_task_forbidden', '无法核验该任务的归属，错误上报已拒绝。');
  }
  // 资源归属可以核验，但项目最近一次执行不能证明与界面异常有关。
  const association = input.stage === 'client_ui' && !requestedTaskId ? null : verified;
  const actorUserId = association?.actorId ?? viewer.userId;
  if (viewer.role !== 'admin' && actorUserId !== viewer.userId) {
    throw new TeamDiagnosticsError(403, 'error_actor_forbidden', '不能代其他成员上报错误。');
  }
  const clientEventId = optionalId(input.clientEventId);
  if (clientEventId) {
    const existing = db.prepare('SELECT id FROM team_error_records WHERE actorUserId = ? AND clientEventId = ?')
      .pluck().get(actorUserId, clientEventId) as string | undefined;
    if (existing) return getError(db, existing)!;
  }
  return recordTeamError(db, {
    actorUserId,
    module: association?.module ?? 'client',
    taskId: association?.taskId ?? null,
    operationId: association?.operationId || null,
    attemptId: association?.attemptId ?? null,
    scope: association ? { resourceType: association.scopeType, resourceId: association.scopeId } : null,
    stage: input.stage,
    code: input.code,
    statusCode: input.statusCode,
    clientEventId: input.clientEventId,
    transferId: input.transferId,
    phase: input.phase,
    clientEntry: input.clientEntry,
    capturedAt: input.capturedAt,
    route: input.route,
    operation: input.operation,
    exceptionType: input.exceptionType,
    summaryCode: input.summaryCode,
    messageFingerprint: input.messageFingerprint,
    fingerprintVersion: input.fingerprintVersion,
    sourceFile: input.sourceFile,
    sourceLine: input.sourceLine,
    sourceColumn: input.sourceColumn,
    origin: 'client',
    clientVersion: versions.clientVersion ?? association?.clientVersion,
    serverReleaseId: versions.serverReleaseId ?? association?.serverReleaseId,
    configVersion: association?.configVersion,
  });
}

export function getTeamErrorTask(
  db: Database.Database,
  viewer: TeamViewer,
  errorId: string,
) {
  const row = db.prepare('SELECT taskId, module, stage FROM team_error_records WHERE id = ?').get(errorId) as
    { taskId: string | null; module: string; stage: TeamErrorStage } | undefined;
  const taskId = optionalTaskId(row?.taskId);
  if (!taskId || !listTeamErrors(db, viewer, { errorId }).items.length) {
    throw new TeamDiagnosticsError(404, 'error_not_found', '错误记录不存在。');
  }
  const videoPoll = row?.module === 'video' && row.stage === 'remote_poll';
  if (videoPoll && (!tableExists(db, 'execution_operations') || !tableExists(db, 'execution_attempts'))) return [];
  const rows = db.prepare(`SELECT o.id AS operationId, o.taskId, o.step, o.module,
    o.businessAttemptNo, o.inputRevision, o.createdAt, o.updatedAt,
    a.id AS attemptId, a.transportSeq, a.terminalState, a.errorCode,
    a.providerSnapshotJson
    ${videoPoll ? `FROM team_error_records e
      JOIN execution_operations o ON o.id = e.operationId
      JOIN execution_attempts a ON a.id = e.attemptId AND a.operationId = o.id
      WHERE e.id = ? AND ${videoPollIdentitySql}`
      : `FROM execution_operations o LEFT JOIN execution_attempts a ON a.operationId = o.id
        WHERE o.taskId = ? ORDER BY o.updatedAt DESC, a.transportSeq DESC LIMIT 100`}
  `).all(videoPoll ? errorId : taskId);
  return rows.map((value) => {
    const item = value as Record<string, unknown>;
    return {
      operationId: item.operationId, taskId: item.taskId, step: item.step, module: item.module,
      businessAttemptNo: item.businessAttemptNo, inputRevision: item.inputRevision,
      createdAt: item.createdAt, updatedAt: item.updatedAt,
      attemptId: item.attemptId ?? null, transportSeq: item.transportSeq ?? null,
      terminalState: item.terminalState ?? null,
      errorCode: videoPoll ? requiredToken(item.errorCode, '') || null : item.errorCode ?? null,
      model: safeProviderSnapshotModel(item.providerSnapshotJson as string | null),
    };
  });
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function resolveTeamError(db: Database.Database, viewer: TeamViewer, errorId: string): TeamErrorView {
  const row = getError(db, errorId);
  if (!row || (viewer.role !== 'admin' && row.actorUserId !== viewer.userId)) {
    throw new TeamDiagnosticsError(404, 'error_not_found', '错误记录不存在。');
  }
  db.prepare(`UPDATE team_error_records SET resolvedAt = ?, resolvedByUserId = ?
    WHERE id = ? AND resolvedAt IS NULL`).run(new Date().toISOString(), viewer.userId, errorId);
  return getError(db, errorId)!;
}

export function resolveAllTeamErrors(
  db: Database.Database,
  viewer: TeamViewer,
  filters: { errorId?: string; actorUserId?: string } = {},
): { resolved: number } {
  if (viewer.role !== 'admin' && filters.actorUserId && filters.actorUserId !== viewer.userId) {
    throw new TeamDiagnosticsError(403, 'error_query_forbidden', '只能处理本人的错误。');
  }
  const clauses = ['resolvedAt IS NULL'];
  const values: string[] = [];
  const actorUserId = viewer.role === 'admin' ? filters.actorUserId : viewer.userId;
  if (actorUserId) {
    clauses.push('actorUserId = ?');
    values.push(actorUserId);
  }
  if (filters.errorId) {
    clauses.push('id = ?');
    values.push(filters.errorId);
  }
  const resolvedAt = new Date().toISOString();
  const result = db.prepare(`UPDATE team_error_records
    SET resolvedAt = ?, resolvedByUserId = ?
    WHERE ${clauses.join(' AND ')}`).run(resolvedAt, viewer.userId, ...values);
  return { resolved: result.changes };
}

interface ClientUiStatsAggregate {
  reportCount: number;
  accountCount: number;
  latestReceivedAt: string;
}

function loadClientUiStatsAggregates(
  db: Database.Database,
  now: Date,
): {
  windowStart: string;
  windowEnd: string;
  byGroup: Map<string, ClientUiStatsAggregate>;
} {
  const windowStart = new Date(now.getTime() - CLIENT_UI_STATS_WINDOW_MS).toISOString();
  const windowEnd = now.toISOString();
  const rows = db.prepare(`
    SELECT fingerprintVersion, clientRoute, phase, code, exceptionType, messageFingerprint,
      COUNT(*) AS reportCount, COUNT(DISTINCT actorUserId) AS accountCount,
      MAX(createdAt) AS latestReceivedAt
    FROM team_error_records
    WHERE stage = 'client_ui'
      AND createdAt >= ? AND createdAt < ?
      AND fingerprintVersion IS NOT NULL AND clientRoute IS NOT NULL
      AND phase IN ('error', 'unhandledrejection')
      AND exceptionType IS NOT NULL AND messageFingerprint IS NOT NULL
    GROUP BY fingerprintVersion, clientRoute, phase, code, exceptionType, messageFingerprint
  `).all(windowStart, windowEnd) as Array<{
    fingerprintVersion: ClientUiFingerprintVersion;
    clientRoute: string;
    phase: string;
    code: string;
    exceptionType: ClientUiExceptionType;
    messageFingerprint: string;
    reportCount: number;
    accountCount: number;
    latestReceivedAt: string;
  }>;
  const byGroup = new Map<string, ClientUiStatsAggregate>();
  for (const row of rows) {
    const key = clientUiGroupKey({
      clientEntry: null,
      capturedAt: null,
      route: row.clientRoute,
      operation: null,
      exceptionType: row.exceptionType,
      summaryCode: null,
      messageFingerprint: row.messageFingerprint,
      fingerprintVersion: row.fingerprintVersion,
      sourceLocation: null,
    }, row.phase, row.code);
    if (!key) continue;
    byGroup.set(key, {
      reportCount: Number(row.reportCount),
      accountCount: Number(row.accountCount),
      latestReceivedAt: row.latestReceivedAt,
    });
  }
  return { windowStart, windowEnd, byGroup };
}

function similarStatsForRow(
  row: ErrorRow,
  viewer: TeamViewer,
  aggregates: ReturnType<typeof loadClientUiStatsAggregates> | null,
): TeamErrorSimilarStats | null {
  if (viewer.role !== 'admin' || row.stage !== 'client_ui' || !aggregates) return null;
  const clientUi = clientUiFieldsForRow(row);
  if (!clientUi) return null;
  if (clientUiClassification(clientUi, row.phase, row.code) === 'insufficient_info') {
    return {
      status: 'insufficient_info',
      reportCount: null,
      accountCount: null,
      latestReceivedAt: null,
      windowStart: aggregates.windowStart,
      windowEnd: aggregates.windowEnd,
      summary: '信息不足，无法归类。',
    };
  }
  const key = clientUiGroupKey(clientUi, row.phase, row.code)!;
  const aggregate = aggregates.byGroup.get(key) ?? {
    reportCount: 0,
    accountCount: 0,
    latestReceivedAt: null,
  };
  return {
    status: 'classified',
    reportCount: aggregate.reportCount,
    accountCount: aggregate.accountCount,
    latestReceivedAt: aggregate.latestReceivedAt,
    windowStart: aggregates.windowStart,
    windowEnd: aggregates.windowEnd,
    summary: `近 7 天同类上报 ${aggregate.reportCount} 次，涉及 ${aggregate.accountCount} 人。`,
  };
}

export function listTeamErrors(
  db: Database.Database,
  viewer: TeamViewer,
  filters: { errorId?: string; actorUserId?: string; actionableOnly?: boolean } = {},
  options: { now?: Date } = {},
): { items: TeamErrorView[] } {
  if (viewer.role !== 'admin' && filters.actorUserId && filters.actorUserId !== viewer.userId) {
    throw new TeamDiagnosticsError(403, 'error_query_forbidden', '只能查询本人的错误。');
  }
  const clauses: string[] = [];
  const values: string[] = [];
  const recoveredRemotePoll = recoveredRemotePollSql(db);
  if (filters.actionableOnly) clauses.push(`e.outcome = 'final' AND e.resolvedAt IS NULL AND NOT ${recoveredRemotePoll}`);
  const actorUserId = viewer.role === 'admin' ? filters.actorUserId : viewer.userId;
  if (actorUserId) {
    clauses.push('e.actorUserId = ?');
    values.push(actorUserId);
  }
  if (filters.errorId) {
    clauses.push('e.id = ?');
    values.push(filters.errorId);
  }
  const rows = db.prepare(`
    SELECT e.*, u.employeeId, u.displayName, ${recoveredRemotePoll} AS remotePollRecovered,
      ${videoPollFailureSql(db)} AS videoPollFailure,
      ${tableExists(db, 'execution_attempts')
        ? '(SELECT providerSnapshotJson FROM execution_attempts a WHERE a.id = e.attemptId)'
        : 'NULL'} AS providerSnapshotJson
    FROM team_error_records e
    JOIN team_users u ON u.id = e.actorUserId
    ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY e.createdAt DESC, e.id DESC LIMIT 500
  `).all(...values) as ErrorRow[];
  const aggregates = viewer.role === 'admin'
    ? loadClientUiStatsAggregates(db, options.now ?? new Date())
    : null;
  return { items: rows.map((row) => {
    const value = row as ErrorRow & { providerSnapshotJson?: string | null };
    let model: string | null = null;
    if (value.providerSnapshotJson) {
      try { model = safeTeamProviderModel(JSON.parse(value.providerSnapshotJson)); } catch { model = null; }
    }
    const scopeName = value.scopeType === 'project' && tableExists(db, 'projects')
      ? db.prepare('SELECT name FROM projects WHERE id = ?').pluck().get(value.scopeId) as string | undefined
      : value.scopeType === 'canvas' && tableExists(db, 'creative_canvases')
        ? db.prepare('SELECT name FROM creative_canvases WHERE id = ?').pluck().get(value.scopeId) as string | undefined
        : undefined;
    const mapped = { ...value, model, scopeName: scopeName ?? null };
    return mapError(mapped, similarStatsForRow(mapped, viewer, aggregates));
  }) };
}

export function getTeamErrorDiagnostic(
  db: Database.Database,
  viewer: TeamViewer,
  errorId: string,
  options: { now?: Date } = {},
) {
  const executionAttempts = tableExists(db, 'execution_attempts');
  const row = db.prepare(`SELECT e.*, ${executionAttempts ? 'a.providerSnapshotJson' : 'NULL AS providerSnapshotJson'},
    ${recoveredRemotePollSql(db)} AS remotePollRecovered, ${videoPollFailureSql(db)} AS videoPollFailure FROM team_error_records e
    ${executionAttempts ? 'LEFT JOIN execution_attempts a ON a.id = e.attemptId' : ''}
    WHERE e.id = ?`).get(errorId) as ErrorRow | undefined;
  if (!row || (viewer.role !== 'admin' && row.actorUserId !== viewer.userId)) {
    throw new TeamDiagnosticsError(404, 'error_not_found', '错误记录不存在。');
  }
  const aggregates = viewer.role === 'admin'
    ? loadClientUiStatsAggregates(db, options.now ?? new Date())
    : null;
  const error = mapError(row, similarStatsForRow(row, viewer, aggregates));
  return {
    schemaVersion: 1 as const,
    errorId: error.errorId,
    createdAt: error.createdAt,
    receivedAt: error.receivedAt,
    module: error.module,
    stage: error.stage,
    code: error.code,
    statusCode: error.statusCode,
    safeMessage: error.safeMessage,
    actionHint: error.actionHint,
    message: error.safeMessage,
    action: error.actionHint,
    origin: error.origin,
    outcome: error.outcome,
    ...(error.videoPollStatus ? { videoPollStatus: error.videoPollStatus } : {}),
    eventKey: error.eventKey,
    actorUserId: error.actorUserId,
    model: error.model,
    taskId: error.taskId,
    taskHref: error.taskHref,
    taskAssociation: error.taskAssociation,
    impactLabel: error.impactLabel,
    operationId: error.operationId,
    attemptId: error.attemptId,
    transferId: error.transferId,
    phase: error.phase,
    scope: error.scope,
    clientEntry: error.clientEntry,
    clientEntryLabel: error.clientEntryLabel,
    capturedAt: error.capturedAt,
    route: error.route,
    pageLabel: error.pageLabel,
    operation: error.operation,
    operationLabel: error.operationLabel,
    exceptionType: error.exceptionType,
    exceptionTypeLabel: error.exceptionTypeLabel,
    summaryCode: error.summaryCode,
    summary: error.summary,
    messageFingerprint: error.messageFingerprint,
    fingerprintVersion: error.fingerprintVersion,
    sourceLocation: error.sourceLocation,
    classification: error.classification,
    similarStats: error.similarStats,
    resolvedAt: error.resolvedAt,
    resolvedByUserId: error.resolvedByUserId,
    clientVersion: error.clientVersion,
    serverReleaseId: error.serverReleaseId,
    configVersion: error.configVersion,
  };
}
