export interface ClientDiagnosticIdentity {
  stage: string;
  phase: string;
  code: string;
  messageFingerprint?: string;
  route?: string;
  taskId?: string;
  transferId?: string;
  resourceType?: string;
  resourceId?: string;
}

const TRANSIENT_CLIENT_PATTERNS = [
  /chunkloaderror|loading (?:css )?chunk .*failed/i,
  /error loading dynamically imported module|importing a module script failed/i,
  /failed to load (?:script|chunk|css)/i,
  /failed to fetch|load failed|network ?error|network request failed|fetch failed/i,
  /socket hang up|connection (?:reset|refused|closed)|other side closed/i,
  /unexpected token ['"]?<|<!doctype[\s\S]*is not valid json/i,
];

function diagnosticText(reason: unknown): string {
  const parts: string[] = [];
  let current = reason;
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth += 1) {
    if (typeof current !== 'object') {
      parts.push(String(current));
      break;
    }
    const candidate = current as { name?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.name === 'string') parts.push(candidate.name);
    if (typeof candidate.message === 'string') parts.push(candidate.message);
    current = candidate.cause;
  }
  return parts.join(' ');
}

function normalizedDiagnosticMessage(reason: unknown): string {
  return diagnosticText(reason)
    .replace(/\b(?:https?|file):\/\/[^\s]+/gi, '<url>')
    .replace(/(?:[a-z]:\\|\/)[^\s]+/gi, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 240);
}

function shortHash(text: string): string {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return left.toString(16).padStart(8, '0') + right.toString(16).padStart(8, '0');
}

/** Hash normalized text so raw error messages and embedded URLs never persist. */
export function diagnosticMessageFingerprint(reason: unknown): string {
  const normalized = normalizedDiagnosticMessage(reason);
  return normalized ? shortHash(normalized) : '';
}

/** Keep only a bounded route path; never retain an origin, query or fragment. */
export function diagnosticRoute(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  let pathname = value.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
  } catch {
    return '';
  }
  pathname = pathname.split(/[?#]/, 1)[0] ?? '';
  if (!pathname.startsWith('/')) return '';
  return pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/<id>')
    .slice(0, 160);
}

export function isTransientClientDiagnostic(reason: unknown): boolean {
  if (reason && typeof reason === 'object') {
    const candidate = reason as { name?: unknown; code?: unknown };
    if (candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR') return true;
  }
  const text = diagnosticText(reason);
  if (!text) return false;
  if (/AbortError|the operation was aborted|the user aborted a request/i.test(text)) return true;
  return TRANSIENT_CLIENT_PATTERNS.some((pattern) => pattern.test(text));
}

export function diagnosticEventSignature(event: ClientDiagnosticIdentity): string {
  const kind = [event.stage, event.phase, event.code].map((value) => encodeURIComponent(value)).join(':');
  return [
    kind,
    event.messageFingerprint ?? '',
    diagnosticRoute(event.route),
  ].map((value) => encodeURIComponent(value)).join('|');
}
