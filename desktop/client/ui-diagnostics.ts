import { randomUUID } from 'node:crypto';
import type { ClientDiagnosticInput } from './client-diagnostics';
import {
  diagnosticMessageFingerprint,
  diagnosticRoute,
  isTransientClientDiagnostic,
} from './diagnostic-policy';

interface UiDiagnosticTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

function expectedFormFailure(reason: unknown): boolean {
  return Boolean(reason && typeof reason === 'object'
    && [400, 409, 422].includes(Number((reason as { response?: { status?: unknown } }).response?.status)));
}

/** Never retain error.message, stack, URL, request data or rejected values. */
export const CLIENT_UI_DIAGNOSTICS_SCRIPT = `(() => {
  if (window.__creativeStudioDiagnosticsInstalled) return;
  window.__creativeStudioDiagnosticsInstalled = true;
  const seen = new WeakSet();
  const reported = new Set();
  const transient = (reason) => {
    const text = (() => {
      try {
        return String(reason && (reason.name || '') || '') + ' '
          + String(reason && (reason.message || reason) || '');
      } catch { return ''; }
    })();
    if (reason && reason.name === 'AbortError' || reason && reason.code === 'ABORT_ERR') return true;
    return /AbortError|the operation was aborted|the user aborted a request/i.test(text)
      || /ChunkLoadError|Loading (?:CSS )?chunk .*failed|Error loading dynamically imported module|Importing a module script failed|Failed to load (?:script|chunk|css)/i.test(text)
      || /Failed to fetch|Load failed|Network ?Error|Network request failed|Fetch failed|Socket hang up|Connection (?:reset|refused|closed)|Other side closed/i.test(text)
      || /Unexpected token ['"]?<|<!DOCTYPE[\\s\\S]*is not valid JSON/i.test(text);
  };
  const fingerprint = (reason) => {
    const text = (() => {
      try {
        const parts = [];
        let current = reason;
        for (let depth = 0; depth < 3 && current != null; depth += 1) {
          if (typeof current !== 'object') { parts.push(String(current)); break; }
          if (typeof current.name === 'string') parts.push(current.name);
          if (typeof current.message === 'string') parts.push(current.message);
          current = current.cause;
        }
        return parts.join(' ');
      } catch { return ''; }
    })()
      .replace(/\\b(?:https?|file):\\/\\/[^\\s]+/gi, '<url>')
      .replace(/(?:[a-z]:\\\\|\\/)[^\\s]+/gi, '<path>')
      .replace(/\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b/gi, '<id>')
      .replace(/\\b[0-9a-f]{16,}\\b/gi, '<hex>')
      .replace(/\\b\\d+(?:\\.\\d+)?\\b/g, '<n>')
      .replace(/\\s+/g, ' ').trim().toLowerCase().slice(0, 240);
    if (!text) return '';
    let left = 0x811c9dc5;
    let right = 0x9e3779b9;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      left = Math.imul(left ^ code, 0x01000193) >>> 0;
      right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0;
    }
    return left.toString(16).padStart(8, '0') + right.toString(16).padStart(8, '0');
  };
  const currentRoute = () => {
    try { return String(window.location && window.location.pathname || '').split(/[?#]/, 1)[0].slice(0, 160); }
    catch { return ''; }
  };
  const emit = (reason, phase) => {
    if (transient(reason)) return;
    if (reason && (typeof reason === 'object' || typeof reason === 'function')) {
      if (seen.has(reason)) return;
      seen.add(reason);
    } else {
      const identity = phase + ':' + typeof reason + ':' + String(reason).slice(0, 80);
      if (reported.has(identity)) return;
      reported.add(identity);
    }
    try { void window.desktopBridge?.reportClientError({
      clientEventId: crypto.randomUUID(), stage: 'client_ui', phase,
      code: phase === 'error' ? 'ui_runtime_error' : 'unhandled_rejection',
      messageFingerprint: fingerprint(reason), route: currentRoute(),
    }); } catch { /* Diagnostics never interrupt the workbench. */ }
  };
  window.addEventListener('error', (event) => emit(event.error || 'unknown_ui_error', 'error'));
  window.addEventListener('unhandledrejection', (event) => emit(event.reason, 'unhandledrejection'));
})();`;

export function installClientUiDiagnostics(
  target: UiDiagnosticTarget,
  reporter: { report(input: ClientDiagnosticInput): void },
  route?: string,
): () => void {
  const seen = new WeakSet<object>();
  const reported = new Set<string>();
  const emit = (reason: unknown, phase: 'error' | 'unhandledrejection'): void => {
    if (isTransientClientDiagnostic(reason) || expectedFormFailure(reason)) return;
    if (reason && (typeof reason === 'object' || typeof reason === 'function')) {
      if (seen.has(reason)) return;
      seen.add(reason);
    } else {
      // Same-primitive rejections are commonly the same failure notification.
      const identity = `${phase}:${typeof reason}:${String(reason).slice(0, 80)}`;
      if (reported.has(identity)) return;
      reported.add(identity);
    }
    try {
      reporter.report({
        clientEventId: randomUUID(), stage: 'client_ui', phase,
        code: phase === 'error' ? 'ui_runtime_error' : 'unhandled_rejection',
        messageFingerprint: diagnosticMessageFingerprint(reason),
        route: diagnosticRoute(route
          ?? (target as { location?: { pathname?: unknown } }).location?.pathname),
      });
    } catch { /* Never create an exception-reporting loop. */ }
  };
  const onError = (event: { error?: unknown }): void => emit(event.error ?? 'unknown_ui_error', 'error');
  const onRejection = (event: { reason?: unknown }): void => emit(event.reason, 'unhandledrejection');
  target.addEventListener('error', onError as never);
  target.addEventListener('unhandledrejection', onRejection as never);
  return () => {
    target.removeEventListener('error', onError as never);
    target.removeEventListener('unhandledrejection', onRejection as never);
  };
}
