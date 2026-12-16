'use client';

import { useEffect } from 'react';
import {
  diagnosticFeatures,
  diagnosticMessageFingerprint,
  diagnosticRoute,
  isExpectedClientFormFailure,
  isTransientClientDiagnostic,
} from '../../lib/team-service/client-diagnostics-policy';
import {
  CLIENT_UI_OPERATION_EVENT,
  CLIENT_UI_OPERATION_TTL_MS,
} from '../../lib/team-service/client-ui-operation-context';

type DiagnosticStage = 'client_ui' | 'upload' | 'download' | 'client_update';
type ClientEntry = 'thin_client' | 'browser';
type ClientOperation = 'open_preview' | 'switch_step';
type ExceptionType = 'type_error' | 'range_error' | 'reference_error' | 'syntax_error' | 'uri_error' | 'error';
type SummaryCode = 'nullish_property_access' | 'invalid_index_access' | 'undefined_reference'
  | 'invalid_syntax' | 'render_failed' | 'async_rejection' | 'unknown_ui_error';
type DiagnosticEvent = {
  clientEventId: string;
  capturedAt?: string;
  queuedAt?: string;
  stage: DiagnosticStage;
  phase: string;
  code: string;
  clientEntry?: ClientEntry;
  route?: string;
  operation?: ClientOperation;
  exceptionType?: ExceptionType;
  summaryCode?: SummaryCode;
  messageFingerprint?: string;
  fingerprintVersion?: 'client-ui-v1';
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
  clientVersion?: string;
};
type AccountQueue = { userId: string; events: DiagnosticEvent[] };
type StoredQueue = AccountQueue & { updatedAt: number };

const STORAGE_KEY = 'creative-studio-client-diagnostics-v1';
const MAX_EVENTS = 100;
const MAX_ACCOUNTS = 8;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MANAGED_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const TOKEN = /^[a-z][a-z0-9_.-]{0,79}$/i;
const VERSION_TOKEN = /^[0-9][0-9a-z_.-]{0,63}$/i;
const SOURCE_FILE = /^(?!.*(?:\.\.|\/\/))static\/chunks\/[a-z0-9][a-z0-9._/-]{0,99}\.js$/i;
const CLIENT_ENTRIES = new Set<ClientEntry>(['thin_client', 'browser']);
const OPERATIONS = new Set<ClientOperation>(['open_preview', 'switch_step']);
const EXCEPTION_TYPES = new Set<ExceptionType>([
  'type_error', 'range_error', 'reference_error', 'syntax_error', 'uri_error', 'error',
]);
const SUMMARY_CODES = new Set<SummaryCode>([
  'nullish_property_access', 'invalid_index_access', 'undefined_reference', 'invalid_syntax',
  'render_failed', 'async_rejection', 'unknown_ui_error',
]);
const STAGES = new Set<DiagnosticStage>(['client_ui', 'upload', 'download', 'client_update']);
const BROWSER_GUARD = '__creativeStudioBrowserDiagnosticsInstalled';

function token(value: unknown, fallback = ''): string {
  return typeof value === 'string' && TOKEN.test(value) ? value : fallback;
}

function versionToken(value: unknown): string {
  return typeof value === 'string' && VERSION_TOKEN.test(value) ? value : '';
}

function oneOf<T extends string>(allowed: Set<T>, value: unknown): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined;
}

function captureTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < Date.UTC(2000, 0, 1)
    || parsed > Date.now() + 5 * 60_000) return undefined;
  return new Date(parsed).toISOString();
}

function positivePosition(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 1_000_000
    ? Number(value)
    : undefined;
}

function normalize(value: unknown): DiagnosticEvent | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<DiagnosticEvent> & { message?: unknown };
  if (typeof candidate.clientEventId !== 'string' || !MANAGED_ID.test(candidate.clientEventId)
    || !STAGES.has(candidate.stage as DiagnosticStage)) return null;
  const capturedAt = captureTimestamp(candidate.capturedAt);
  const route = diagnosticRoute(candidate.route);
  const fingerprintValue = candidate.messageFingerprint;
  const fingerprint = typeof fingerprintValue === 'string' && /^[a-f0-9]{8,32}$/i.test(fingerprintValue)
    ? fingerprintValue.toLowerCase()
    : diagnosticMessageFingerprint(candidate.message);
  const sourceFile = typeof candidate.sourceFile === 'string' && SOURCE_FILE.test(candidate.sourceFile)
    ? candidate.sourceFile
    : undefined;
  const sourceLine = positivePosition(candidate.sourceLine);
  const sourceColumn = positivePosition(candidate.sourceColumn);
  const ui = candidate.stage === 'client_ui';
  return Object.freeze({
    clientEventId: candidate.clientEventId,
    ...(capturedAt ? { capturedAt } : {}),
    stage: candidate.stage as DiagnosticStage,
    phase: token(candidate.phase, 'unknown'),
    code: token(candidate.code, 'client_error'),
    ...(ui && oneOf(CLIENT_ENTRIES, candidate.clientEntry)
      ? { clientEntry: oneOf(CLIENT_ENTRIES, candidate.clientEntry)! } : {}),
    ...(route ? { route } : {}),
    ...(ui && oneOf(OPERATIONS, candidate.operation)
      ? { operation: oneOf(OPERATIONS, candidate.operation)! } : {}),
    ...(ui && oneOf(EXCEPTION_TYPES, candidate.exceptionType)
      ? { exceptionType: oneOf(EXCEPTION_TYPES, candidate.exceptionType)! } : {}),
    ...(ui && oneOf(SUMMARY_CODES, candidate.summaryCode)
      ? { summaryCode: oneOf(SUMMARY_CODES, candidate.summaryCode)! } : {}),
    ...(fingerprint ? { messageFingerprint: fingerprint } : {}),
    ...(fingerprint && candidate.fingerprintVersion === 'client-ui-v1'
      ? { fingerprintVersion: 'client-ui-v1' as const } : {}),
    ...(ui && sourceFile && sourceLine && sourceColumn ? { sourceFile, sourceLine, sourceColumn } : {}),
    ...(versionToken(candidate.clientVersion) ? { clientVersion: versionToken(candidate.clientVersion) } : {}),
  });
}

function queueObservation(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= Date.UTC(2000, 0, 1) ? new Date(value).toISOString() : undefined;
  }
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= Date.UTC(2000, 0, 1)
    ? new Date(parsed).toISOString()
    : undefined;
}

function withQueueObservation(event: DiagnosticEvent, observation: unknown): DiagnosticEvent {
  if (event.capturedAt) return event;
  return Object.freeze({
    ...event,
    queuedAt: queueObservation(observation) ?? new Date().toISOString(),
  });
}

function current(event: DiagnosticEvent): boolean {
  const observedAt = event.capturedAt ?? event.queuedAt;
  if (!observedAt) return false;
  const parsed = Date.parse(observedAt);
  return Number.isFinite(parsed) && Date.now() - parsed <= MAX_AGE_MS;
}

function postBody(event: DiagnosticEvent): Record<string, unknown> {
  return {
    clientEventId: event.clientEventId,
    ...(event.capturedAt ? { capturedAt: event.capturedAt } : {}),
    stage: event.stage,
    phase: event.phase,
    code: event.code,
    ...(event.clientEntry ? { clientEntry: event.clientEntry } : {}),
    ...(event.route ? { route: event.route } : {}),
    ...(event.operation ? { operation: event.operation } : {}),
    ...(event.exceptionType ? { exceptionType: event.exceptionType } : {}),
    ...(event.summaryCode ? { summaryCode: event.summaryCode } : {}),
    ...(event.messageFingerprint ? { messageFingerprint: event.messageFingerprint } : {}),
    ...(event.fingerprintVersion ? { fingerprintVersion: event.fingerprintVersion } : {}),
    ...(event.sourceFile ? { sourceFile: event.sourceFile } : {}),
    ...(event.sourceLine ? { sourceLine: event.sourceLine } : {}),
    ...(event.sourceColumn ? { sourceColumn: event.sourceColumn } : {}),
    ...(event.clientVersion ? { clientVersion: event.clientVersion } : {}),
  };
}

function readQueues(): StoredQueue[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as { accounts?: unknown } : null;
    if (!Array.isArray(parsed?.accounts)) return [];
    const cutoff = Date.now() - MAX_AGE_MS;
    return parsed.accounts.flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const account = value as Partial<StoredQueue>;
      if (typeof account.userId !== 'string' || !Array.isArray(account.events)
        || typeof account.updatedAt !== 'number' || account.updatedAt < cutoff) return [];
      const events: DiagnosticEvent[] = [];
      const ids = new Set<string>();
      for (const event of account.events) {
        const safe = normalize(event);
        if (!safe || ids.has(safe.clientEventId)) continue;
        const observed = withQueueObservation(
          safe,
          queueObservation((event as Partial<DiagnosticEvent>).queuedAt) ?? account.updatedAt,
        );
        if (!current(observed)) continue;
        ids.add(observed.clientEventId);
        events.push(observed);
      }
      return events.length
        ? [{ userId: account.userId, events: events.slice(-MAX_EVENTS), updatedAt: account.updatedAt }]
        : [];
    }).slice(-MAX_ACCOUNTS);
  } catch {
    return [];
  }
}

function writeQueues(accounts: StoredQueue[]): void {
  try {
    if (accounts.length) localStorage.setItem(STORAGE_KEY, JSON.stringify({ schemaVersion: 1, accounts }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* Storage failures never interrupt the workbench. */ }
}

export default function ClientDiagnostics() {
  useEffect(() => {
    if (document.documentElement.dataset.deploymentMode !== 'server' || window.desktopBridge) return;
    const guarded = window as typeof window & Record<string, unknown>;
    if (guarded[BROWSER_GUARD]) return;
    guarded[BROWSER_GUARD] = true;

    let identity: string | null = null;
    let identityGeneration = 0;
    let active = true;
    let activeAbort: AbortController | null = null;
    let flushing: Promise<void> | null = null;
    let flushAgain = false;
    let sessionAttempt = 0;
    let operation: { transitionId: string; expiresAt: number } | null = null;
    let operationTimer: ReturnType<typeof setTimeout> | undefined;
    const seen = new WeakSet<object>();
    const reportedPrimitives = new Map<string, number>();
    const primitiveDedupeMs = 1_000;
    let queues = readQueues();
    writeQueues(queues);

    const save = () => writeQueues(queues);
    const clearOperation = (transitionId?: string) => {
      if (transitionId && operation?.transitionId && transitionId !== operation.transitionId) return;
      operation = null;
      if (operationTimer !== undefined) clearTimeout(operationTimer);
      operationTimer = undefined;
    };
    const currentOperation = (): ClientOperation | undefined => {
      if (!operation) return undefined;
      if (Date.now() >= operation.expiresAt) {
        clearOperation();
        return undefined;
      }
      return 'switch_step';
    };
    const onOperation = (event: Event) => {
      try {
        const detail = (event as CustomEvent<unknown>).detail as Record<string, unknown> | undefined;
        if (!detail || detail.version !== 1 || detail.operation !== 'switch_step'
          || typeof detail.transitionId !== 'string' || !detail.transitionId
          || detail.transitionId.length > 128) return;
        const transitionId = detail.transitionId;
        if (detail.action === 'end') {
          clearOperation(transitionId);
        } else if (detail.action === 'begin') {
          clearOperation();
          operation = {
            transitionId,
            expiresAt: Date.now() + CLIENT_UI_OPERATION_TTL_MS,
          };
          operationTimer = setTimeout(() => clearOperation(transitionId), CLIENT_UI_OPERATION_TTL_MS);
        }
      } catch { /* Operation hints never interrupt the workbench. */ }
    };

    const removeEvent = (userId: string, clientEventId: string) => {
      let changed = false;
      queues = queues.flatMap((candidate) => {
        if (candidate.userId !== userId) return [candidate];
        const events = candidate.events.filter((event) => event.clientEventId !== clientEventId);
        if (events.length === candidate.events.length) return [candidate];
        changed = true;
        return events.length ? [{ ...candidate, updatedAt: Date.now(), events }] : [];
      });
      if (changed) save();
    };

    const flushOnce = async (): Promise<void> => {
      const userId = identity;
      const generation = identityGeneration;
      const account = userId ? queues.find((candidate) => candidate.userId === userId) : undefined;
      if (!active || !userId || !account) return;
      const senderVersion = versionToken(document.documentElement.dataset.clientVersion);
      for (const event of [...account.events]) {
        if (!active || identity !== userId || identityGeneration !== generation) return;
        const controller = new AbortController();
        activeAbort = controller;
        try {
          const response = await fetch('/api/team/errors/report', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: {
              'content-type': 'application/json',
              'x-creative-studio-diagnostic-owner': userId,
              ...(senderVersion ? {
                'x-creative-studio-client-api': '1',
                'x-creative-studio-client-version': senderVersion,
              } : {}),
            },
            body: JSON.stringify({
              ...postBody(event),
              ...(event.stage === 'client_ui' && event.clientVersion !== senderVersion
                ? { capturedClientVersion: event.clientVersion ?? null } : {}),
            }),
            signal: controller.signal,
          });
          if (activeAbort === controller) activeAbort = null;
          if (response.ok) {
            removeEvent(userId, event.clientEventId);
          } else if (response.status === 401 || response.status === 403) {
            return;
          } else if (response.status === 400 || response.status === 409 || response.status === 422) {
            // A permanently invalid row must not block every later valid event.
            removeEvent(userId, event.clientEventId);
          }
          if (!active || identity !== userId || identityGeneration !== generation) return;
        } catch {
          activeAbort = null;
          return;
        }
      }
    };

    const flush = (): Promise<void> => {
      if (flushing) {
        flushAgain = true;
        return flushing;
      }
      const running = (async () => {
        do {
          flushAgain = false;
          await flushOnce();
        } while (active && flushAgain);
      })().finally(() => {
        activeAbort = null;
        flushing = null;
      });
      flushing = running;
      return running;
    };

    const synchronize = async () => {
      const attempt = ++sessionAttempt;
      try {
        const response = await fetch('/api/team/auth/session', { credentials: 'same-origin', cache: 'no-store' });
        if (!active || attempt !== sessionAttempt || !response.ok) return;
        const body = await response.json() as { authenticated?: boolean; user?: { id?: unknown } };
        if (!active || attempt !== sessionAttempt) return;
        const next = body.authenticated && typeof body.user?.id === 'string' ? body.user.id : null;
        if (next !== identity) {
          identityGeneration += 1;
          activeAbort?.abort();
          activeAbort = null;
          identity = next;
        }
        await flush();
      } catch { /* Offline events remain bounded and untouched. */ }
    };

    const report = (event: DiagnosticEvent) => {
      if (!identity) return;
      try {
        const safe = normalize(event);
        if (!safe) return;
        const observed = withQueueObservation(safe, Date.now());
        if (!current(observed)) return;
        const account = queues.find((candidate) => candidate.userId === identity);
        if (account?.events.some((candidate) => candidate.clientEventId === observed.clientEventId
          && current(candidate))) return;
        const next: AccountQueue = account ?? { userId: identity, events: [] };
        next.events = [...next.events.filter(current), observed].slice(-MAX_EVENTS);
        queues = [
          ...queues.filter((candidate) => candidate.userId !== identity),
          { ...next, updatedAt: Date.now() },
        ].slice(-MAX_ACCOUNTS);
        save();
        void flush();
      } catch { /* Never report a reporting failure recursively. */ }
    };

    const emit = (reason: unknown, phase: 'error' | 'unhandledrejection') => {
      try {
        if (isTransientClientDiagnostic(reason) || isExpectedClientFormFailure(reason)) return;
        if (reason && (typeof reason === 'object' || typeof reason === 'function')) {
          if (seen.has(reason as object)) return;
          seen.add(reason as object);
        } else {
          const now = Date.now();
          for (const [reportedKey, reportedAt] of reportedPrimitives) {
            if (now - reportedAt >= primitiveDedupeMs) reportedPrimitives.delete(reportedKey);
          }
          const key = `${phase}:${typeof reason}:${String(reason).slice(0, 80)}`;
          if ((reportedPrimitives.get(key) ?? -Infinity) > now - primitiveDedupeMs) return;
          reportedPrimitives.set(key, now);
          if (reportedPrimitives.size > 64) {
            const oldest = reportedPrimitives.keys().next().value as string | undefined;
            if (oldest) reportedPrimitives.delete(oldest);
          }
        }
        const capturedAt = new Date().toISOString();
        const route = diagnosticRoute(window.location.pathname);
        const currentVersion = versionToken(document.documentElement.dataset.clientVersion);
        const features = diagnosticFeatures(reason, phase, window.location.origin);
        const operation = currentOperation();
        report({
          clientEventId: crypto.randomUUID(),
          capturedAt,
          stage: 'client_ui',
          phase,
          code: phase === 'error' ? 'ui_runtime_error' : 'unhandled_rejection',
          clientEntry: 'browser',
          ...(route ? { route } : {}),
          ...(operation ? { operation } : {}),
          exceptionType: features.exceptionType,
          summaryCode: features.summaryCode,
          ...(features.messageFingerprint
            ? { messageFingerprint: features.messageFingerprint, fingerprintVersion: 'client-ui-v1' as const }
            : {}),
          ...(features.sourceFile && features.sourceLine && features.sourceColumn
            ? {
              sourceFile: features.sourceFile,
              sourceLine: features.sourceLine,
              sourceColumn: features.sourceColumn,
            }
            : {}),
          ...(currentVersion ? { clientVersion: currentVersion } : {}),
        });
      } catch { /* Never report a reporting failure recursively. */ }
    };
    const onError = (event: ErrorEvent) => {
      let reason: unknown = '';
      try { reason = event.error || event.message || ''; } catch { reason = ''; }
      emit(reason, 'error');
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      let reason: unknown;
      try { reason = event.reason; } catch { reason = undefined; }
      emit(reason, 'unhandledrejection');
    };
    const bridged = (event: Event) => {
      try {
        const detail = (event as CustomEvent<unknown>).detail;
        if (!detail || typeof detail !== 'object') return;
        const candidate = detail as Partial<DiagnosticEvent>;
        const safe = normalize({
          ...candidate,
          clientEventId: typeof candidate.clientEventId === 'string' ? candidate.clientEventId : crypto.randomUUID(),
          capturedAt: candidate.capturedAt ?? new Date().toISOString(),
          stage: 'client_ui',
          clientEntry: 'browser',
        });
        if (safe) report(safe);
      } catch { /* The compatibility ingress never throws into the page. */ }
    };

    window.addEventListener(CLIENT_UI_OPERATION_EVENT, onOperation);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('creative-studio:client-diagnostic', bridged);
    const timer = window.setInterval(() => { void synchronize(); }, 15_000);
    const online = () => { void synchronize(); };
    window.addEventListener('online', online);
    void synchronize();
    return () => {
      active = false;
      identityGeneration += 1;
      activeAbort?.abort();
      activeAbort = null;
      clearOperation();
      window.clearInterval(timer);
      window.removeEventListener(CLIENT_UI_OPERATION_EVENT, onOperation);
      window.removeEventListener('online', online);
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('creative-studio:client-diagnostic', bridged);
      guarded[BROWSER_GUARD] = false;
    };
  }, []);
  return null;
}
