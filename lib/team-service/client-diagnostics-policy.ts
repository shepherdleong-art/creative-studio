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

export interface DiagnosticFeatureProjection {
  exceptionType: 'type_error' | 'range_error' | 'reference_error' | 'syntax_error' | 'uri_error' | 'error';
  summaryCode: 'nullish_property_access' | 'invalid_index_access' | 'undefined_reference'
    | 'invalid_syntax' | 'render_failed' | 'async_rejection' | 'unknown_ui_error';
  messageFingerprint: string;
  fingerprintVersion: 'client-ui-v1' | '';
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
}

const TRANSIENT_CLIENT_PATTERNS = [
  /chunkloaderror|loading (?:css )?chunk .*failed/i,
  /error loading dynamically imported module|importing a module script failed/i,
  /failed to load (?:script|chunk|css)/i,
  /failed to fetch|load failed|network ?error|network request failed|fetch failed/i,
  /socket hang up|connection (?:reset|refused|closed)|other side closed/i,
  /unexpected token ['"]?<|<!doctype[\s\S]*is not valid json/i,
];

const PAGE_ROUTES = new Set([
  '/', '/projects', '/projects/new', '/canvas', '/one-click-film/new',
  '/settings', '/usage', '/team/errors', '/team/tasks', '/team/downloads',
  '/team/account', '/team/recycle-bin', '/team/login', '/team/admin/operations',
  '/team/admin/pools', '/team/admin/reconcile', '/team/admin/resources', '/team/admin/users',
]);

const DYNAMIC_ROUTES: ReadonlyArray<{ pattern: RegExp; template: string }> = [
  { pattern: /^\/projects\/[^/]+$/, template: '/projects/<id>' },
  { pattern: /^\/canvas\/[^/]+$/, template: '/canvas/<id>' },
  { pattern: /^\/one-click-film\/[^/]+$/, template: '/one-click-film/<id>' },
  { pattern: /^\/team\/errors\/[^/]+\/task$/, template: '/team/errors/<id>/task' },
];

const SAFE_SOURCE_FILE = /^(?!.*(?:\.\.|\/\/))static\/chunks\/[a-z0-9][a-z0-9._/-]{0,99}\.js$/i;
const EXCEPTION_NAMES: Readonly<Record<string, DiagnosticFeatureProjection['exceptionType']>> = {
  TypeError: 'type_error',
  RangeError: 'range_error',
  ReferenceError: 'reference_error',
  SyntaxError: 'syntax_error',
  URIError: 'uri_error',
  Error: 'error',
};

function readProperty(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'string' ? value : String(value ?? '');
  } catch {
    return '';
  }
}

function diagnosticText(reason: unknown): string {
  const parts: string[] = [];
  let current = reason;
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth += 1) {
    if (typeof current !== 'object' && typeof current !== 'function') {
      parts.push(safeString(current));
      break;
    }
    const name = readProperty(current, 'name');
    const message = readProperty(current, 'message');
    if (typeof name === 'string') parts.push(name);
    if (typeof message === 'string') parts.push(message);
    current = readProperty(current, 'cause');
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
  return fingerprintForText(normalized);
}

function fingerprintForText(normalized: string): string {
  return normalized && !/^(?:uncaught )?(?:(?:type|range|reference|syntax|uri)?error|script error|unknown error)[.:]?$/.test(normalized)
    ? shortHash(normalized) : '';
}

function routeTemplate(pathname: string): string {
  if (PAGE_ROUTES.has(pathname)) return pathname;
  return DYNAMIC_ROUTES.find(({ pattern }) => pattern.test(pathname))?.template ?? '';
}

/** Keep only a known page template; never retain an origin, query, fragment or unknown path. */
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
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  if (pathname.length > 160) return '';
  return routeTemplate(pathname);
}

export function isExpectedClientFormFailure(reason: unknown): boolean {
  const response = readProperty(reason, 'response');
  const status = readProperty(response, 'status');
  return typeof status === 'number' && (status === 400 || status === 409 || status === 422);
}

export function isTransientClientDiagnostic(reason: unknown): boolean {
  if (readProperty(reason, 'name') === 'AbortError' || readProperty(reason, 'code') === 'ABORT_ERR') return true;
  const text = diagnosticText(reason);
  if (!text) return false;
  if (/AbortError|the operation was aborted|the user aborted a request/i.test(text)) return true;
  return TRANSIENT_CLIENT_PATTERNS.some((pattern) => pattern.test(text));
}

function exceptionType(reason: unknown): DiagnosticFeatureProjection['exceptionType'] {
  const name = readProperty(reason, 'name');
  if (typeof name === 'string' && Object.hasOwn(EXCEPTION_NAMES, name)) return EXCEPTION_NAMES[name];
  const prefix = diagnosticText(reason).match(/^(?:uncaught\s+)?(TypeError|RangeError|ReferenceError|SyntaxError|URIError|Error)\b/i)?.[1];
  return prefix && EXCEPTION_NAMES[prefix]
    ? EXCEPTION_NAMES[prefix]
    : 'error';
}

function summaryCode(
  type: DiagnosticFeatureProjection['exceptionType'],
  text: string,
  phase: string,
): DiagnosticFeatureProjection['summaryCode'] {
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
}

function sourceLocation(
  reason: unknown,
  origin: string | undefined,
): Pick<DiagnosticFeatureProjection, 'sourceFile' | 'sourceLine' | 'sourceColumn'> {
  const stack = readProperty(reason, 'stack');
  if (typeof stack !== 'string' || !stack) return {};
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
      } catch {
        continue;
      }
    }
    if (!pathname.startsWith('/_next/static/') && !pathname.startsWith('/static/')) continue;
    let file = pathname.slice(1).split(/[?#]/, 1)[0] ?? '';
    if (file.startsWith('_next/')) file = file.slice('_next/'.length);
    const sourceLine = Number(match[2]);
    const sourceColumn = Number(match[3]);
    if (!SAFE_SOURCE_FILE.test(file)
      || !Number.isSafeInteger(sourceLine) || sourceLine < 1 || sourceLine > 1_000_000
      || !Number.isSafeInteger(sourceColumn) || sourceColumn < 1 || sourceColumn > 1_000_000) continue;
    return { sourceFile: file, sourceLine, sourceColumn };
  }
  return {};
}

export function diagnosticFeatures(
  reason: unknown,
  phase: string,
  origin?: string,
): DiagnosticFeatureProjection {
  const text = normalizedDiagnosticMessage(reason);
  const type = exceptionType(reason);
  const messageFingerprint = fingerprintForText(text);
  return {
    exceptionType: type,
    summaryCode: summaryCode(type, text, phase),
    messageFingerprint,
    fingerprintVersion: messageFingerprint ? 'client-ui-v1' : '',
    ...sourceLocation(reason, origin),
  };
}

export function diagnosticEventSignature(event: ClientDiagnosticIdentity): string {
  const kind = [event.stage, event.phase, event.code].map((value) => encodeURIComponent(value)).join(':');
  return [
    kind,
    event.messageFingerprint ?? '',
    diagnosticRoute(event.route),
  ].map((value) => encodeURIComponent(value)).join('|');
}
