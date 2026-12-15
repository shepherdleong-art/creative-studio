export const CLIENT_UI_ENTRIES = ['thin_client', 'browser'] as const;
export type ClientUiEntry = typeof CLIENT_UI_ENTRIES[number];

export const CLIENT_UI_OPERATIONS = ['open_preview', 'switch_step'] as const;
export type ClientUiOperation = typeof CLIENT_UI_OPERATIONS[number];

export const CLIENT_UI_EXCEPTION_TYPES = [
  'type_error', 'range_error', 'reference_error', 'syntax_error', 'uri_error', 'error',
] as const;
export type ClientUiExceptionType = typeof CLIENT_UI_EXCEPTION_TYPES[number];

export const CLIENT_UI_SUMMARY_CODES = [
  'nullish_property_access', 'invalid_index_access', 'undefined_reference',
  'invalid_syntax', 'render_failed', 'async_rejection', 'unknown_ui_error',
] as const;
export type ClientUiSummaryCode = typeof CLIENT_UI_SUMMARY_CODES[number];

export const CLIENT_UI_FINGERPRINT_VERSIONS = ['client-ui-v1'] as const;
export type ClientUiFingerprintVersion = typeof CLIENT_UI_FINGERPRINT_VERSIONS[number];

export const CLIENT_UI_LIMITS = {
  routeCharacters: 160,
  sourceFileCharacters: 120,
  sourcePosition: 1_000_000,
  fingerprintMinCharacters: 8,
  fingerprintMaxCharacters: 32,
  captureFutureSkewMs: 5 * 60_000,
} as const;

export const CLIENT_UI_ENTRY_LABELS: Record<ClientUiEntry, string> = {
  thin_client: '轻客户端',
  browser: '浏览器',
};

export const CLIENT_UI_OPERATION_LABELS: Record<ClientUiOperation, string> = {
  open_preview: '打开预览',
  switch_step: '切换步骤',
};

export const CLIENT_UI_EXCEPTION_LABELS: Record<ClientUiExceptionType, string> = {
  type_error: '类型错误',
  range_error: '范围错误',
  reference_error: '引用错误',
  syntax_error: '语法错误',
  uri_error: 'URI 错误',
  error: '一般异常',
};

export const CLIENT_UI_SUMMARY_MESSAGES: Record<ClientUiSummaryCode, string> = {
  nullish_property_access: '类型错误，读取了空值的属性',
  invalid_index_access: '范围错误，访问了不存在的索引',
  undefined_reference: '引用错误，使用了未定义的值',
  invalid_syntax: '语法错误，数据或脚本格式无效',
  render_failed: '界面渲染失败',
  async_rejection: '异步操作失败',
  unknown_ui_error: '无法明确分类的界面异常',
};

const CLIENT_UI_PAGE_LABELS: Record<string, string> = {
  '/': '首页',
  '/projects': '项目列表',
  '/projects/new': '新建项目',
  '/projects/<id>': '项目工作台',
  '/canvas': '创作画布列表',
  '/canvas/<id>': '创作画布',
  '/one-click-film/new': '新建一键成片',
  '/one-click-film/<id>': '一键成片',
  '/settings': '设置',
  '/usage': '用量',
  '/team/errors': '出错的任务',
  '/team/errors/<id>/task': '错误关联任务',
  '/team/tasks': '团队任务',
  '/team/downloads': '下载中心',
  '/team/account': '账号',
  '/team/recycle-bin': '回收站',
  '/team/login': '团队登录',
  '/team/admin/operations': '运维',
  '/team/admin/pools': '并发池管理',
  '/team/admin/reconcile': '任务对账',
  '/team/admin/resources': '资源管理',
  '/team/admin/users': '成员管理',
};

const CLIENT_UI_DYNAMIC_ROUTES: ReadonlyArray<{ pattern: RegExp; template: string }> = [
  { pattern: /^\/projects\/[^/]+$/, template: '/projects/<id>' },
  { pattern: /^\/canvas\/[^/]+$/, template: '/canvas/<id>' },
  { pattern: /^\/one-click-film\/[^/]+$/, template: '/one-click-film/<id>' },
  { pattern: /^\/team\/errors\/[^/]+\/task$/, template: '/team/errors/<id>/task' },
];

const CLIENT_UI_SOURCE_FILE = /^(?!.*(?:\.\.|\/\/))static\/chunks\/[a-z0-9][a-z0-9._/-]{0,99}\.js$/i;
const CLIENT_UI_FINGERPRINT = /^[a-f0-9]{8,32}$/i;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface SanitizedClientUiDiagnostic {
  clientEntry: ClientUiEntry | null;
  capturedAt: string | null;
  route: string | null;
  operation: ClientUiOperation | null;
  exceptionType: ClientUiExceptionType | null;
  summaryCode: ClientUiSummaryCode | null;
  messageFingerprint: string | null;
  fingerprintVersion: ClientUiFingerprintVersion | null;
  sourceLocation: { file: string; line: number; column: number } | null;
}

export interface ClientUiDiagnosticPayload {
  clientEntry?: unknown;
  capturedAt?: unknown;
  route?: unknown;
  operation?: unknown;
  exceptionType?: unknown;
  summaryCode?: unknown;
  messageFingerprint?: unknown;
  fingerprintVersion?: unknown;
  sourceFile?: unknown;
  sourceLine?: unknown;
  sourceColumn?: unknown;
}

/** Typed producer contract for tickets 02 (capture) and 03 (copy rendering). */
export interface ClientUiDiagnosticFields {
  clientEntry?: ClientUiEntry;
  capturedAt?: string;
  route?: string;
  operation?: ClientUiOperation;
  exceptionType?: ClientUiExceptionType;
  summaryCode?: ClientUiSummaryCode;
  messageFingerprint?: string;
  fingerprintVersion?: ClientUiFingerprintVersion;
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
}

export type ClientUiClassification = 'classified' | 'insufficient_info' | 'not_applicable';

export interface TeamErrorSimilarStats {
  status: 'classified' | 'insufficient_info';
  reportCount: number | null;
  accountCount: number | null;
  latestReceivedAt: string | null;
  windowStart: string;
  windowEnd: string;
  summary: string;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (values as readonly string[]).includes(value) ? value as T : null;
}

function normalizedTimestamp(value: unknown, nowMs: number): string | null {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < Date.UTC(2000, 0, 1)
    || parsed > nowMs + CLIENT_UI_LIMITS.captureFutureSkewMs) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function normalizedRoute(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let pathname = value.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
  } catch {
    return null;
  }
  pathname = pathname.split(/[?#]/, 1)[0] ?? '';
  if (!pathname.startsWith('/')) return null;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  if (pathname.length > CLIENT_UI_LIMITS.routeCharacters) return null;
  if (CLIENT_UI_PAGE_LABELS[pathname]) return pathname;
  return CLIENT_UI_DYNAMIC_ROUTES.find(({ pattern }) => pattern.test(pathname))?.template ?? null;
}

function positiveSourcePosition(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= CLIENT_UI_LIMITS.sourcePosition
    ? Number(value)
    : null;
}

export function clientUiPageLabel(route: string | null): string | null {
  return route ? CLIENT_UI_PAGE_LABELS[route] ?? null : null;
}

export function sanitizeClientUiDiagnostic(
  input: ClientUiDiagnosticPayload,
  receivedAt: Date,
): SanitizedClientUiDiagnostic {
  const sourceFile = typeof input.sourceFile === 'string'
    && CLIENT_UI_SOURCE_FILE.test(input.sourceFile)
    ? input.sourceFile
    : null;
  const sourceLine = positiveSourcePosition(input.sourceLine);
  const sourceColumn = positiveSourcePosition(input.sourceColumn);
  const messageFingerprint = typeof input.messageFingerprint === 'string'
    && CLIENT_UI_FINGERPRINT.test(input.messageFingerprint)
    ? input.messageFingerprint.toLowerCase()
    : null;
  return {
    clientEntry: oneOf(CLIENT_UI_ENTRIES, input.clientEntry),
    capturedAt: normalizedTimestamp(input.capturedAt, receivedAt.getTime()),
    route: normalizedRoute(input.route),
    operation: oneOf(CLIENT_UI_OPERATIONS, input.operation),
    exceptionType: oneOf(CLIENT_UI_EXCEPTION_TYPES, input.exceptionType),
    summaryCode: oneOf(CLIENT_UI_SUMMARY_CODES, input.summaryCode),
    messageFingerprint,
    fingerprintVersion: messageFingerprint
      ? oneOf(CLIENT_UI_FINGERPRINT_VERSIONS, input.fingerprintVersion)
      : null,
    sourceLocation: sourceFile && sourceLine && sourceColumn
      ? { file: sourceFile, line: sourceLine, column: sourceColumn }
      : null,
  };
}

export function clientUiClassification(
  fields: SanitizedClientUiDiagnostic,
  phase: string | null,
  code: string,
): Exclude<ClientUiClassification, 'not_applicable'> {
  return fields.route
    && (phase === 'error' || phase === 'unhandledrejection')
    && code.trim()
    && fields.exceptionType
    && fields.messageFingerprint
    && fields.fingerprintVersion
    ? 'classified'
    : 'insufficient_info';
}

export function clientUiGroupKey(
  fields: SanitizedClientUiDiagnostic,
  phase: string | null,
  code: string,
): string | null {
  if (clientUiClassification(fields, phase, code) === 'insufficient_info') return null;
  return JSON.stringify([
    fields.fingerprintVersion,
    fields.route,
    phase,
    code,
    fields.exceptionType,
    fields.messageFingerprint,
  ]);
}
