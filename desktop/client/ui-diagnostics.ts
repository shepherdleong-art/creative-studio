import { randomUUID } from 'node:crypto';
import type { ClientDiagnosticInput } from './client-diagnostics';

interface UiDiagnosticTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  location?: UiDiagnosticLocation;
  __creativeStudioDiagnosticsInstalled?: boolean;
}

interface UiDiagnosticLocation {
  pathname?: unknown;
  origin?: unknown;
}

interface UiDiagnosticBridge {
  reportClientError?: (input: unknown) => unknown;
}

interface InstallOptions {
  operationTtlMs?: number;
}

/**
 * This function is both the exported installer and the production injected
 * source. Keep it self-contained: it may only reference its arguments and
 * language globals, never module-scope helpers.
 */
function clientUiDiagnosticsRuntime(
  target: UiDiagnosticTarget,
  location: UiDiagnosticLocation | undefined,
  cryptoApi: { randomUUID?: () => string } | undefined,
  bridge: UiDiagnosticBridge | undefined,
  fixedRoute?: string,
  operationTtlMs = 4_000,
): () => void {
  if (!target || typeof target.addEventListener !== 'function') return () => undefined;
  if (target.__creativeStudioDiagnosticsInstalled) return () => undefined;
  target.__creativeStudioDiagnosticsInstalled = true;

  const seen = new WeakSet<object>();
  const reportedPrimitives = new Map<string, number>();
  const primitiveDedupeMs = 1_000;
  const transientPatterns = [
    /chunkloaderror|loading (?:css )?chunk .*failed/i,
    /error loading dynamically imported module|importing a module script failed/i,
    /failed to load (?:script|chunk|css)/i,
    /failed to fetch|load failed|network ?error|network request failed|fetch failed/i,
    /socket hang up|connection (?:reset|refused|closed)|other side closed/i,
    /unexpected token ['"]?<|<!doctype[\s\S]*is not valid json/i,
  ];
  const pageRoutes = new Set([
    '/', '/projects', '/projects/new', '/canvas', '/one-click-film/new',
    '/settings', '/usage', '/team/errors', '/team/tasks', '/team/downloads',
    '/team/account', '/team/recycle-bin', '/team/login', '/team/admin/operations',
    '/team/admin/pools', '/team/admin/reconcile', '/team/admin/resources', '/team/admin/users',
  ]);
  const dynamicRoutes = [
    [/^\/projects\/[^/]+$/, '/projects/<id>'],
    [/^\/canvas\/[^/]+$/, '/canvas/<id>'],
    [/^\/one-click-film\/[^/]+$/, '/one-click-film/<id>'],
    [/^\/team\/errors\/[^/]+\/task$/, '/team/errors/<id>/task'],
  ] as Array<[RegExp, string]>;
  const safeSourceFile = /^(?!.*(?:\.\.|\/\/))static\/chunks\/[a-z0-9][a-z0-9._/-]{0,99}\.js$/i;
  const exceptionNames: Record<string, string> = {
    TypeError: 'type_error', RangeError: 'range_error', ReferenceError: 'reference_error',
    SyntaxError: 'syntax_error', URIError: 'uri_error', Error: 'error',
  };
  const read = (value: unknown, key: string): unknown => {
    if (value === null || value === undefined) return undefined;
    try { return (value as Record<string, unknown>)[key]; } catch { return undefined; }
  };
  const asString = (value: unknown): string => {
    try { return typeof value === 'string' ? value : String(value ?? ''); } catch { return ''; }
  };
  const textOf = (reason: unknown): string => {
    const parts: string[] = [];
    let current = reason;
    for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth += 1) {
      if (typeof current !== 'object' && typeof current !== 'function') {
        parts.push(asString(current));
        break;
      }
      const name = read(current, 'name');
      const message = read(current, 'message');
      if (typeof name === 'string') parts.push(name);
      if (typeof message === 'string') parts.push(message);
      current = read(current, 'cause');
    }
    return parts.join(' ');
  };
  const normalizedText = (reason: unknown): string => textOf(reason)
    .replace(/\b(?:https?|file):\/\/[^\s]+/gi, '<url>')
    .replace(/(?:[a-z]:\\|\/)[^\s]+/gi, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 240);
  const shortHash = (text: string): string => {
    let left = 0x811c9dc5;
    let right = 0x9e3779b9;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      left = Math.imul(left ^ code, 0x01000193) >>> 0;
      right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0;
    }
    return left.toString(16).padStart(8, '0') + right.toString(16).padStart(8, '0');
  };
  const transient = (reason: unknown): boolean => {
    if (read(reason, 'name') === 'AbortError' || read(reason, 'code') === 'ABORT_ERR') return true;
    const text = textOf(reason);
    return /AbortError|the operation was aborted|the user aborted a request/i.test(text)
      || transientPatterns.some((pattern) => pattern.test(text));
  };
  const formFailure = (reason: unknown): boolean => {
    const status = read(read(reason, 'response'), 'status');
    return typeof status === 'number' && (status === 400 || status === 409 || status === 422);
  };
  const route = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim()) return '';
    let pathname = value.trim();
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
    } catch { return ''; }
    pathname = pathname.split(/[?#]/, 1)[0] ?? '';
    if (!pathname.startsWith('/')) return '';
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
    if (pathname.length > 160) return '';
    if (pageRoutes.has(pathname)) return pathname;
    for (const [pattern, template] of dynamicRoutes) if (pattern.test(pathname)) return template;
    return '';
  };
  const exceptionType = (reason: unknown): string => {
    const name = read(reason, 'name');
    if (typeof name === 'string' && Object.hasOwn(exceptionNames, name)) return exceptionNames[name];
    const prefix = textOf(reason).match(/^(?:uncaught\s+)?(TypeError|RangeError|ReferenceError|SyntaxError|URIError|Error)\b/i)?.[1];
    return prefix && exceptionNames[prefix] ? exceptionNames[prefix] : 'error';
  };
  const summary = (type: string, text: string, phase: string): string => {
    if (type === 'type_error' && /cannot read propert(?:y|ies).*\b(?:null|undefined)\b|\b(?:null|undefined) is not an object\b/i.test(text)) {
      return 'nullish_property_access';
    }
    if (type === 'range_error' && /\binvalid (?:array )?index\b|\bindex.*out of (?:bounds|range)\b/i.test(text)) {
      return 'invalid_index_access';
    }
    if (type === 'reference_error' && /\bis not defined\b|can't find variable/i.test(text)) return 'undefined_reference';
    if (type === 'syntax_error') return 'invalid_syntax';
    if (!text) return 'unknown_ui_error';
    if (phase === 'unhandledrejection') return 'async_rejection';
    return /\brender(?:ing)? (?:failed|error)\b/i.test(text) ? 'render_failed' : 'unknown_ui_error';
  };
  const source = (reason: unknown): Record<string, string | number> => {
    const stack = read(reason, 'stack');
    if (typeof stack !== 'string' || !stack) return {};
    const origin = (() => { try { return asString(read(location, 'origin')); } catch { return ''; } })();
    for (const line of stack.slice(0, 20_000).split(/\r?\n/).slice(0, 40)) {
      const match = line.match(/(https?:\/\/[^\s()?#]+|\/(?:_next\/static|static)\/[^\s()?#]+):(\d+):(\d+)(?:[?#][^\s()]*)?/);
      if (!match) continue;
      let pathname = match[1];
      if (/^https?:\/\//i.test(pathname)) {
        if (!origin) continue;
        try {
          const parsed = new URL(pathname);
          if (parsed.origin !== origin) continue;
          pathname = parsed.pathname;
        } catch { continue; }
      }
      if (!pathname.startsWith('/_next/static/') && !pathname.startsWith('/static/')) continue;
      let file = pathname.slice(1).split(/[?#]/, 1)[0] ?? '';
      if (file.startsWith('_next/')) file = file.slice('_next/'.length);
      const lineNumber = Number(match[2]);
      const columnNumber = Number(match[3]);
      if (!safeSourceFile.test(file)
        || !Number.isSafeInteger(lineNumber) || lineNumber < 1 || lineNumber > 1_000_000
        || !Number.isSafeInteger(columnNumber) || columnNumber < 1 || columnNumber > 1_000_000) continue;
      return { sourceFile: file, sourceLine: lineNumber, sourceColumn: columnNumber };
    }
    return {};
  };

  let operation = '';
  let operationTransitionId = '';
  let operationExpiresAt = 0;
  let operationTimer: ReturnType<typeof setTimeout> | undefined;
  const ttl = Number.isFinite(operationTtlMs) && Number(operationTtlMs) > 0
    ? Math.min(Number(operationTtlMs), 60_000) : 4_000;
  const clearOperation = (transitionId?: string) => {
    if (transitionId && operationTransitionId && transitionId !== operationTransitionId) return;
    operation = '';
    operationTransitionId = '';
    operationExpiresAt = 0;
    if (operationTimer !== undefined) clearTimeout(operationTimer);
    operationTimer = undefined;
  };
  const currentOperation = (): string => {
    if (!operation || Date.now() >= operationExpiresAt) {
      clearOperation();
      return '';
    }
    return operation;
  };

  const onOperation = (event: unknown): void => {
    try {
      const detail = read(event, 'detail');
      if (read(detail, 'version') !== 1 || read(detail, 'operation') !== 'switch_step') return;
      const action = read(detail, 'action');
      const transitionId = read(detail, 'transitionId');
      if (typeof transitionId !== 'string' || !transitionId || transitionId.length > 128) return;
      if (action === 'end') {
        clearOperation(transitionId);
      } else if (action === 'begin') {
        clearOperation();
        operation = 'switch_step';
        operationTransitionId = transitionId;
        operationExpiresAt = Date.now() + ttl;
        operationTimer = setTimeout(() => clearOperation(transitionId), ttl);
        if (operationTimer && typeof operationTimer === 'object' && 'unref' in operationTimer) {
          (operationTimer as { unref?: () => void }).unref?.();
        }
      }
    } catch { /* Operation hints never interrupt the workbench. */ }
  };

  const send = typeof bridge?.reportClientError === 'function'
    ? bridge.reportClientError.bind(bridge)
    : null;
  const emit = (reason: unknown, phase: string): void => {
    try {
      if (!send || transient(reason) || formFailure(reason)) return;
      if (reason && (typeof reason === 'object' || typeof reason === 'function')) {
        if (seen.has(reason as object)) return;
        seen.add(reason as object);
      } else {
        const now = Date.now();
        for (const [key, reportedAt] of reportedPrimitives) {
          if (now - reportedAt >= primitiveDedupeMs) reportedPrimitives.delete(key);
        }
        const identity = `${phase}:${typeof reason}:${asString(reason).slice(0, 80)}`;
        if ((reportedPrimitives.get(identity) ?? -Infinity) > now - primitiveDedupeMs) return;
        reportedPrimitives.set(identity, now);
        if (reportedPrimitives.size > 64) {
          const oldest = reportedPrimitives.keys().next().value as string | undefined;
          if (oldest) reportedPrimitives.delete(oldest);
        }
      }
      const capturedAt = new Date().toISOString();
      const pathname = fixedRoute !== undefined ? fixedRoute : (() => {
        try { return asString(read(location, 'pathname')); } catch { return ''; }
      })();
      const normalized = normalizedText(reason);
      const type = exceptionType(reason);
      const fingerprint = normalized && !/^(?:uncaught )?(?:(?:type|range|reference|syntax|uri)?error|script error|unknown error)[.:]?$/.test(normalized)
        ? shortHash(normalized) : '';
      const payload: Record<string, unknown> = {
        clientEventId: typeof cryptoApi?.randomUUID === 'function'
          ? cryptoApi.randomUUID()
          : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`,
        stage: 'client_ui',
        phase,
        code: phase === 'error' ? 'ui_runtime_error' : 'unhandled_rejection',
        clientEntry: 'thin_client',
        capturedAt,
        exceptionType: type,
        summaryCode: summary(type, normalized, phase),
        ...source(reason),
      };
      const normalizedRoute = route(pathname);
      if (normalizedRoute) payload.route = normalizedRoute;
      const activeOperation = currentOperation();
      if (activeOperation) payload.operation = activeOperation;
      if (fingerprint) {
        payload.messageFingerprint = fingerprint;
        payload.fingerprintVersion = 'client-ui-v1';
      }
      const result = send(payload);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch { /* Diagnostics never create a reporting loop. */ }
  };
  const onError = (event: unknown): void => {
    let reason: unknown = '';
    try {
      const error = read(event, 'error');
      reason = error || read(event, 'message') || '';
    } catch { reason = ''; }
    emit(reason, 'error');
  };
  const onRejection = (event: unknown): void => {
    let reason: unknown;
    try { reason = read(event, 'reason'); } catch { reason = undefined; }
    emit(reason, 'unhandledrejection');
  };
  target.addEventListener('creative-studio:client-ui-operation', onOperation);
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    clearOperation();
    target.removeEventListener('creative-studio:client-ui-operation', onOperation);
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}

/** The exact function loaded by desktop/window.ts after a remote page finishes loading. */
export const CLIENT_UI_DIAGNOSTICS_SCRIPT =
  `(${clientUiDiagnosticsRuntime.toString()})(window, window.location, crypto, window.desktopBridge);`;

export function installClientUiDiagnostics(
  target: UiDiagnosticTarget,
  reporter: { report(input: ClientDiagnosticInput): void },
  route?: string,
  options: InstallOptions = {},
): () => void {
  return clientUiDiagnosticsRuntime(
    target,
    target.location ?? (route ? { pathname: route } : undefined),
    { randomUUID },
    { reportClientError(input) { reporter.report(input as ClientDiagnosticInput); } },
    route,
    options.operationTtlMs,
  );
}
