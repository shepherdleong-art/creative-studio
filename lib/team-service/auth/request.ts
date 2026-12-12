import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readRuntimeConfig } from '../config.ts';
import { getTeamAuthService } from './runtime.ts';
import {
  decodeSessionCookieValue,
  encodeSessionCookieValue,
  PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS,
  sessionCookieNeedsRefresh,
} from './session-cookie.ts';
import {
  assertIdentityOperationAllowed,
  TeamAuthError,
  type AuthPrincipal,
} from './types.ts';

export function teamCookiePolicy(env: NodeJS.ProcessEnv = process.env): {
  session: string;
  csrf: string;
  secure: boolean;
} {
  const localHttp = env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server'
    && env.CREATIVE_STUDIO_TEAM_LOCAL_HTTP === '1'
    && /^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(env.CREATIVE_STUDIO_TRUSTED_ORIGIN ?? '');
  return {
    session: localHttp ? 'creative_studio_team_session_local' : '__Host-team_session',
    csrf: localHttp ? 'creative_studio_team_csrf_local' : '__Host-team_csrf',
    secure: !localHttp,
  };
}

const cookiePolicy = teamCookiePolicy();
const secureAttribute = cookiePolicy.secure ? '; Secure' : '';
export const TEAM_SESSION_COOKIE = cookiePolicy.session;
export const TEAM_CSRF_COOKIE = cookiePolicy.csrf;
export const TEAM_CSRF_HEADER = 'x-csrf-token';

export function parseCookies(request: Request): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of request.headers.get('cookie')?.split(';') ?? []) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

export function assertServerAuthEnabled(): void {
  if (readRuntimeConfig().mode !== 'server') {
    throw new TeamAuthError('not_found', '入口不存在。', 404);
  }
}

export function assertTrustedWriteRequest(request: Request): void {
  assertServerAuthEnabled();
  const config = readRuntimeConfig();
  if (config.mode !== 'server' || request.headers.get('origin') !== config.trustedOrigin) {
    throw new TeamAuthError('origin_invalid', '请求来源不受信任。', 403);
  }
  const cookieToken = parseCookies(request)[TEAM_CSRF_COOKIE];
  const headerToken = request.headers.get(TEAM_CSRF_HEADER);
  if (!cookieToken || !headerToken) throw new TeamAuthError('csrf_invalid', 'CSRF 校验失败。', 403);
  const cookie = Buffer.from(cookieToken);
  const header = Buffer.from(headerToken);
  if (cookie.length !== header.length || !timingSafeEqual(cookie, header)) {
    throw new TeamAuthError('csrf_invalid', 'CSRF 校验失败。', 403);
  }
}

export function issueCsrfToken(request?: Request): { token: string; cookie: string } {
  assertServerAuthEnabled();
  // The renderer, other tabs and Electron background requests share this Cookie.
  // Bootstrapping another caller must not invalidate tokens already in use.
  const existing = request ? parseCookies(request)[TEAM_CSRF_COOKIE] : undefined;
  const token = existing && /^[A-Za-z0-9_-]{43}$/.test(existing)
    ? existing : randomBytes(32).toString('base64url');
  return {
    token,
    cookie: `${TEAM_CSRF_COOKIE}=${token}; Path=/; HttpOnly${secureAttribute}; SameSite=Strict`,
  };
}

/**
 * 会话 Cookie。记住登录时按浏览器允许的上限保存 400 天，并由 `refreshedSessionCookie`
 * 定期续签；否则只保留到关闭浏览器/客户端。值的格式见 session-cookie.ts。
 */
export function sessionCookie(token: string, remember = false): string {
  const now = new Date(Date.now());
  const value = encodeSessionCookieValue(token, remember, now);
  const persistence = remember
    ? `; Max-Age=${PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS}; Expires=${new Date(now.getTime() + PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS * 1000).toUTCString()}`
    : '';
  return `${TEAM_SESSION_COOKIE}=${value}; Path=/; HttpOnly${secureAttribute}; SameSite=Strict${persistence}`;
}

/**
 * 会话有效时，判断要不要顺手续签记住登录的 Cookie（同一个会话 token，重新计 400 天）：
 * 旧版本签发的 30 天 Cookie 升级为长期 Cookie；长期 Cookie 签发超过 90 天时续签。
 * 只保留当前会话的 Cookie 从不续签。续签不写数据库。
 */
export function refreshedSessionCookie(request: Request): string | null {
  const value = parseCookies(request)[TEAM_SESSION_COOKIE];
  if (!value) return null;
  const decoded = decodeSessionCookieValue(value);
  return sessionCookieNeedsRefresh(decoded, new Date(Date.now())) ? sessionCookie(decoded.token, true) : null;
}

export function clearSessionCookie(): string {
  return `${TEAM_SESSION_COOKIE}=; Path=/; HttpOnly${secureAttribute}; SameSite=Strict; Max-Age=0`;
}

export function optionalPrincipal(request: Request): AuthPrincipal | null {
  assertServerAuthEnabled();
  const token = parseCookies(request)[TEAM_SESSION_COOKIE];
  return token ? getTeamAuthService().resolveSession(token) : null;
}

export function requirePrincipal(
  request: Request,
  options: { allowMustChangePassword?: boolean; admin?: boolean } = {},
): AuthPrincipal {
  const principal = optionalPrincipal(request);
  if (!principal) throw new TeamAuthError('session_invalid', '请先登录。', 401);
  if (options.allowMustChangePassword && principal.mustChangePassword) {
    assertIdentityOperationAllowed(principal, 'session');
  } else {
    assertIdentityOperationAllowed(principal, options.admin ? 'users' : 'business');
  }
  if (options.admin && principal.role !== 'admin') {
    throw new TeamAuthError('admin_required', '需要管理员权限。', 403);
  }
  return principal;
}
