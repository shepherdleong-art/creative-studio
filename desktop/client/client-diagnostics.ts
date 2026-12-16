import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { atomicJson } from './atomic-json';
import {
  diagnosticMessageFingerprint,
  diagnosticRoute,
} from './diagnostic-policy';

export type ClientDiagnosticStage = 'client_ui' | 'upload' | 'download' | 'client_update';
export type ClientDiagnosticEntry = 'thin_client' | 'browser';
export type ClientDiagnosticOperation = 'open_preview' | 'switch_step';
export type ClientDiagnosticExceptionType = 'type_error' | 'range_error' | 'reference_error'
  | 'syntax_error' | 'uri_error' | 'error';
export type ClientDiagnosticSummaryCode = 'nullish_property_access' | 'invalid_index_access'
  | 'undefined_reference' | 'invalid_syntax' | 'render_failed' | 'async_rejection'
  | 'unknown_ui_error';

/** Only this deliberately safe projection may cross the client/server boundary. */
export interface ClientDiagnosticInput {
  clientEventId?: string;
  stage: ClientDiagnosticStage;
  phase: string;
  code: string;
  taskId?: string;
  transferId?: string;
  clientVersion?: string;
  actorUserId?: string;
  resourceType?: string;
  resourceId?: string;
  clientEntry?: ClientDiagnosticEntry;
  capturedAt?: string;
  route?: string;
  operation?: ClientDiagnosticOperation;
  exceptionType?: ClientDiagnosticExceptionType;
  summaryCode?: ClientDiagnosticSummaryCode;
  messageFingerprint?: string;
  fingerprintVersion?: 'client-ui-v1';
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
  sourceLocation?: { file?: unknown; line?: unknown; column?: unknown };
  // Accepted at the adapter boundary, deliberately never retained or uploaded.
  message?: unknown;
  [key: string]: unknown;
}

export interface ClientDiagnosticEvent {
  clientEventId: string;
  capturedAt?: string;
  /** Local queue observation only. Never included in a POST or server payload. */
  queuedAt?: string;
  stage: ClientDiagnosticStage;
  phase: string;
  code: string;
  taskId?: string;
  transferId?: string;
  resourceType?: string;
  resourceId?: string;
  clientEntry?: ClientDiagnosticEntry;
  route?: string;
  operation?: ClientDiagnosticOperation;
  exceptionType?: ClientDiagnosticExceptionType;
  summaryCode?: ClientDiagnosticSummaryCode;
  messageFingerprint?: string;
  fingerprintVersion?: 'client-ui-v1';
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
  clientVersion: string;
}

interface DiagnosticFile {
  schemaVersion: 1;
  events: ClientDiagnosticEvent[];
}

const TOKEN = /^[a-z][a-z0-9_.-]*$/i;
const VERSION_TOKEN = /^[0-9][0-9a-z_.-]{0,63}$/i;
const MANAGED_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SOURCE_FILE = /^(?!.*(?:\.\.|\/\/))static\/chunks\/[a-z0-9][a-z0-9._/-]{0,99}\.js$/i;
const STAGES = new Set<ClientDiagnosticStage>(['client_ui', 'upload', 'download', 'client_update']);
const CLIENT_ENTRIES = new Set<ClientDiagnosticEntry>(['thin_client', 'browser']);
const OPERATIONS = new Set<ClientDiagnosticOperation>(['open_preview', 'switch_step']);
const EXCEPTION_TYPES = new Set<ClientDiagnosticExceptionType>([
  'type_error', 'range_error', 'reference_error', 'syntax_error', 'uri_error', 'error',
]);
const SUMMARY_CODES = new Set<ClientDiagnosticSummaryCode>([
  'nullish_property_access', 'invalid_index_access', 'undefined_reference', 'invalid_syntax',
  'render_failed', 'async_rejection', 'unknown_ui_error',
]);
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function readProperty(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeToken(value: unknown, fallback: string, maximum = 80): string {
  return typeof value === 'string' && value.length <= maximum && TOKEN.test(value) ? value : fallback;
}

function safeVersion(value: unknown): string {
  return typeof value === 'string' && VERSION_TOKEN.test(value) ? value : 'unknown';
}

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && MANAGED_ID.test(value) ? value : undefined;
}

function captureTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < Date.UTC(2000, 0, 1)
    || parsed > Date.now() + 5 * 60_000) return undefined;
  return new Date(parsed).toISOString();
}

function oneOf<T extends string>(allowed: Set<T>, value: unknown): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined;
}

function positivePosition(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 1_000_000
    ? Number(value)
    : undefined;
}

/** One account-key algorithm is shared by reporters, helpers and tests. */
export function clientDiagnosticAccountKey(input: {
  deploymentId?: string;
  origin: string;
  userId: string;
  clientDeviceId: string;
}): string {
  return createHash('sha256').update([
    input.deploymentId ?? '', new URL(input.origin).origin, input.userId, input.clientDeviceId,
  ].join('\n')).digest('hex');
}

export function sanitizeClientDiagnostic(input: ClientDiagnosticInput): ClientDiagnosticEvent {
  const stage = input && STAGES.has(input.stage) ? input.stage : null;
  if (!stage) throw new Error('客户端诊断阶段无效');
  const route = diagnosticRoute(input.route);
  const fingerprintValue = input.messageFingerprint;
  const fingerprint = typeof fingerprintValue === 'string' && /^[a-f0-9]{8,32}$/i.test(fingerprintValue)
    ? fingerprintValue.toLowerCase()
    : diagnosticMessageFingerprint(readProperty(input, 'message'));
  const sourceLocation = readProperty(input, 'sourceLocation');
  const sourceFileValue = input.sourceFile ?? readProperty(sourceLocation, 'file');
  const sourceLineValue = input.sourceLine ?? readProperty(sourceLocation, 'line');
  const sourceColumnValue = input.sourceColumn ?? readProperty(sourceLocation, 'column');
  const sourceFile = typeof sourceFileValue === 'string' && SOURCE_FILE.test(sourceFileValue)
    ? sourceFileValue
    : undefined;
  const sourceLine = positivePosition(sourceLineValue);
  const sourceColumn = positivePosition(sourceColumnValue);
  const capturedAt = captureTimestamp(input.capturedAt);
  const uiFields = stage === 'client_ui' ? {
    ...(oneOf(CLIENT_ENTRIES, input.clientEntry) ? { clientEntry: oneOf(CLIENT_ENTRIES, input.clientEntry)! } : {}),
    ...(oneOf(OPERATIONS, input.operation) ? { operation: oneOf(OPERATIONS, input.operation)! } : {}),
    ...(oneOf(EXCEPTION_TYPES, input.exceptionType)
      ? { exceptionType: oneOf(EXCEPTION_TYPES, input.exceptionType)! } : {}),
    ...(oneOf(SUMMARY_CODES, input.summaryCode)
      ? { summaryCode: oneOf(SUMMARY_CODES, input.summaryCode)! } : {}),
    ...(sourceFile && sourceLine && sourceColumn
      ? { sourceFile, sourceLine, sourceColumn } : {}),
  } : {};
  return Object.freeze({
    clientEventId: safeId(input.clientEventId) ?? randomUUID(),
    ...(capturedAt ? { capturedAt } : {}),
    stage,
    phase: safeToken(input.phase, 'unknown'),
    code: safeToken(input.code, 'client_error'),
    ...(safeId(input.taskId) ? { taskId: input.taskId } : {}),
    ...(safeId(input.transferId) ? { transferId: input.transferId } : {}),
    ...(safeToken(input.resourceType, '') ? { resourceType: input.resourceType } : {}),
    ...(safeId(input.resourceId) ? { resourceId: input.resourceId } : {}),
    ...uiFields,
    ...(route ? { route } : {}),
    ...(fingerprint ? { messageFingerprint: fingerprint } : {}),
    ...(fingerprint && input.fingerprintVersion === 'client-ui-v1'
      ? { fingerprintVersion: 'client-ui-v1' as const } : {}),
    clientVersion: safeVersion(input.clientVersion),
  });
}

function queueObservationTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= Date.UTC(2000, 0, 1)
    ? new Date(parsed).toISOString()
    : undefined;
}

function withQueueObservation(event: ClientDiagnosticEvent, observation: unknown): ClientDiagnosticEvent {
  if (event.capturedAt) return event;
  return Object.freeze({
    ...event,
    queuedAt: queueObservationTimestamp(observation) ?? new Date().toISOString(),
  });
}

function current(event: ClientDiagnosticEvent): boolean {
  const observedAt = event.capturedAt ?? event.queuedAt;
  if (!observedAt) return false;
  const parsed = Date.parse(observedAt);
  return Number.isFinite(parsed) && Date.now() - parsed <= MAX_AGE_MS;
}

export class ClientDiagnosticQueue {
  private readonly filePath: string;
  private readonly maximum: number;
  private events: ClientDiagnosticEvent[];

  constructor(filePath: string, options: { maxEvents?: number } = {}) {
    this.filePath = filePath;
    this.maximum = options.maxEvents ?? 200;
    if (!Number.isSafeInteger(this.maximum) || this.maximum < 1 || this.maximum > 1000) {
      throw new Error('客户端诊断队列容量无效');
    }
    this.events = this.load();
    if (fs.existsSync(this.filePath)) {
      try { this.save(); } catch { /* A read-only queue remains usable in memory. */ }
    }
  }

  private load(): ClientDiagnosticEvent[] {
    try {
      const fileObservedAt = fs.statSync(this.filePath).mtime.toISOString();
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DiagnosticFile>;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.events)) return [];
      const events = new Map<string, ClientDiagnosticEvent>();
      for (const value of parsed.events) {
        try {
          const event = withQueueObservation(
            sanitizeClientDiagnostic(value as ClientDiagnosticInput),
            queueObservationTimestamp(readProperty(value, 'queuedAt')) ?? fileObservedAt,
          );
          if (!current(event)) continue;
          events.set(event.clientEventId, event);
        } catch { /* Ignore malformed local entries. */ }
      }
      return [...events.values()].slice(-this.maximum);
    } catch {
      return [];
    }
  }

  private save(): void {
    atomicJson(this.filePath, { schemaVersion: 1, events: this.events } satisfies DiagnosticFile);
  }

  capture(input: ClientDiagnosticInput): { kind: 'pending' | 'duplicate'; clientEventId: string } {
    const event = withQueueObservation(sanitizeClientDiagnostic(input), new Date().toISOString());
    const existing = this.events.find((candidate) => candidate.clientEventId === event.clientEventId
      && current(candidate));
    if (existing) return { kind: 'duplicate', clientEventId: existing.clientEventId };
    if (!current(event)) return { kind: 'pending', clientEventId: event.clientEventId };
    this.events = [...this.events.filter((candidate) => candidate.clientEventId !== event.clientEventId && current(candidate)), event]
      .slice(-this.maximum);
    this.save();
    return { kind: 'pending', clientEventId: event.clientEventId };
  }

  pending(): ClientDiagnosticEvent[] {
    return this.events.filter(current).map((event) => Object.freeze({ ...event }));
  }

  acknowledge(clientEventId: string): boolean {
    const count = this.events.length;
    this.events = this.events.filter((event) => event.clientEventId !== clientEventId);
    if (this.events.length === count) return false;
    this.save();
    return true;
  }
}
