import assert from 'node:assert/strict';
import {
  decodeSessionCookieValue,
  encodeSessionCookieValue,
  PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS,
  sessionCookieNeedsRefresh,
} from '../lib/team-service/auth/session-cookie.ts';

const token = 'Ab-_0123456789abcdefghijklmnopqrstuvwxyzABC';
const issued = new Date('2026-12-11T23:30:00.000Z');

// 浏览器与 Electron 最多保存 400 天。
assert.equal(PERSISTENT_SESSION_COOKIE_MAX_AGE_SECONDS, 34_560_000);

assert.equal(encodeSessionCookieValue(token, true, issued), `${token}.p20261211`, '签发日按 UTC 记');
assert.equal(encodeSessionCookieValue(token, false, issued), `${token}.s`);

assert.deepEqual(decodeSessionCookieValue(token), { token, kind: 'legacy', issuedAt: null });
assert.deepEqual(decodeSessionCookieValue(`${token}.s`), { token, kind: 'session', issuedAt: null });
assert.deepEqual(decodeSessionCookieValue(`${token}.p20261211`), {
  token, kind: 'persistent', issuedAt: new Date('2026-12-11T00:00:00.000Z'),
});
for (const forged of [`${token}.`, `${token}.x`, `${token}.p2026121`, `${token}.p20261332`, `${token}.p20260230`, `${token}.p20261211.s`, `${token}.S`]) {
  assert.equal(decodeSessionCookieValue(forged).token, '', `认不出的标记一律无效：${forged.slice(token.length)}`);
}

const at = (iso: string) => new Date(iso);
assert.equal(sessionCookieNeedsRefresh(decodeSessionCookieValue(token), issued), true, '旧版 30 天 Cookie 升级');
assert.equal(sessionCookieNeedsRefresh(decodeSessionCookieValue(`${token}.s`), issued), false, '只保留当前会话的从不续签');
assert.equal(sessionCookieNeedsRefresh(decodeSessionCookieValue(`${token}.x`), issued), false, '无效 Cookie 不续签');
const persistent = decodeSessionCookieValue(`${token}.p20261211`);
assert.equal(sessionCookieNeedsRefresh(persistent, at('2026-12-11T23:59:59.000Z')), false);
assert.equal(sessionCookieNeedsRefresh(persistent, at('2027-03-10T23:59:59.000Z')), false, '不足 90 天不续签');
assert.equal(sessionCookieNeedsRefresh(persistent, at('2027-03-11T00:00:00.000Z')), true, '满 90 天续签');

console.log('team session cookie tests passed');
