export interface ClientDiagnosticIdentity {
  stage: string;
  phase: string;
  code: string;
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
  return [
    event.stage,
    event.phase,
    event.code,
    event.taskId ?? '',
    event.transferId ?? '',
    event.resourceType ?? '',
    event.resourceId ?? '',
  ].map((value) => encodeURIComponent(value)).join('|');
}
