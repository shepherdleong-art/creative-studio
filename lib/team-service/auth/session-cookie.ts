/**
 * 团队会话 Cookie 的值格式。
 *
 * 会话本身不按时间过期（见 service.ts 的 `SESSION_NO_EXPIRY`），但浏览器和 Electron
 * 最多只保存 400 天的 Cookie。为了让“记住登录”对活跃用户一直有效，Cookie 值在
 * 不透明 token 后面带一个标记：
 *
 * - `<token>.p<YYYYMMDD>`：记住登录，日期是本次签发日（UTC）。签发超过 90 天后，
 *   `/api/team/auth/session` 会顺手续签，活跃用户碰不到 400 天上限；
 * - `<token>.s`：只保留当前会话（未勾选记住登录），关闭客户端即失效，从不续签；
 * - `<token>`：旧版本签发的固定 30 天 Cookie。会话接口同样把它续签成长期 Cookie，
 *   升级前已登录的人不会在原来的 30 天到点时被踢下线。
 *
 * token 是 base64url，不含 `.`，标记不会和 token 混淆；数据库只保存 token 的哈希。
 * 认不出的标记一律视为无效 Cookie，不能用来通过鉴权。
 */

export const PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
export const PERSISTENT_SESSION_COOKIE_REFRESH_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export type SessionCookieKind = 'persistent' | 'session' | 'legacy';

export interface DecodedSessionCookie {
  token: string;
  kind: SessionCookieKind;
  issuedAt: Date | null;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll('-', '');
}

export function encodeSessionCookieValue(token: string, remember: boolean, now: Date): string {
  return remember ? `${token}.p${utcDay(now)}` : `${token}.s`;
}

export function decodeSessionCookieValue(value: string): DecodedSessionCookie {
  const dot = value.indexOf('.');
  if (dot === -1) return { token: value, kind: 'legacy', issuedAt: null };
  const token = value.slice(0, dot);
  const marker = value.slice(dot + 1);
  if (marker === 's') return { token, kind: 'session', issuedAt: null };
  const day = /^p(\d{4})(\d{2})(\d{2})$/.exec(marker);
  if (day) {
    const issuedAt = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])));
    if (!Number.isNaN(issuedAt.getTime()) && utcDay(issuedAt) === marker.slice(1)) {
      return { token, kind: 'persistent', issuedAt };
    }
  }
  return { token: '', kind: 'session', issuedAt: null };
}

/** 旧格式，或签发超过 90 天的长期 Cookie，需要续签；只保留当前会话的 Cookie 从不续签。 */
export function sessionCookieNeedsRefresh(decoded: DecodedSessionCookie, now: Date): boolean {
  if (!decoded.token || decoded.kind === 'session') return false;
  if (decoded.kind === 'legacy' || !decoded.issuedAt) return true;
  return now.getTime() - decoded.issuedAt.getTime() >= PERSISTENT_SESSION_COOKIE_REFRESH_AFTER_MS;
}
