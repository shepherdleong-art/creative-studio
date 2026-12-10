import { AsyncLocalStorage } from 'node:async_hooks';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { readRuntimeConfig } from '../config.ts';
import { getTeamAuthService } from './runtime.ts';
import { TEAM_SESSION_COOKIE } from './request.ts';
import type { AuthPrincipal } from './types.ts';

/**
 * 单次服务端渲染内的会话去重（01 号票）。
 *
 * 同一次页面渲染里，`generateMetadata`、根布局、工作区布局、权限布局和页面主体都会
 * 读同一个 Cookie 再查一次会话表。这里把它们收敛成**一次**查询：
 *
 * - RSC 渲染：`React.cache` 在 Next 的 App Router 请求上下文里按请求记忆化；
 * - Node 测试 / 明确的作用域：`runWithTeamSessionRequest` 提供 `AsyncLocalStorage` 作用域。
 *
 * 两条路径都**只**在单次请求内有效：没有作用域时 `React.cache` 只是直通（不跨请求缓存），
 * 绝不把某个账号的会话结果留给下一个请求。
 */
interface SessionRequestStore {
  sessions: Map<string, AuthPrincipal | null>;
}

const sessionScope = new AsyncLocalStorage<SessionRequestStore>();

// Under Next's RSC renderer this factory is memoized per request; outside a render it
// simply allocates a fresh (unshared) store, which keeps plain-Node callers leak-free.
const perRenderStore = cache((): SessionRequestStore => ({ sessions: new Map() }));

function activeStore(): SessionRequestStore | undefined {
  return sessionScope.getStore() ?? perRenderStore();
}

function memoizedResolve(token: string): AuthPrincipal | null {
  const store = activeStore();
  if (!store) return getTeamAuthService().resolveSession(token);
  const cached = store.sessions.get(token);
  if (cached !== undefined) return cached;
  const principal = getTeamAuthService().resolveSession(token);
  store.sessions.set(token, principal);
  return principal;
}

/**
 * 建立一个请求级会话作用域。服务端页面渲染本身由 React/Next 提供等价作用域；这个入口
 * 供 Node 侧集成测试与需要跨多次 await 复用的读轮次使用。
 */
export function runWithTeamSessionRequest<T>(action: () => Promise<T>): Promise<T> {
  return sessionScope.run({ sessions: new Map() }, action);
}

/** 按会话令牌解析当前登录者；同一次请求内对同一令牌只查一次库。 */
export function resolveTeamSession(token: string | undefined | null): AuthPrincipal | null {
  if (!token) return null;
  return memoizedResolve(token);
}

/** 读取并解析当前请求的团队会话；不跨请求缓存。 */
export function readTeamSessionPrincipal(token: string | undefined | null): AuthPrincipal | null {
  return resolveTeamSession(token);
}

/**
 * 服务端组件里的标准入口：读 Cookie + 校验会话，二者都按单次请求记忆化。
 * 非团队模式（个人本地版）直接返回 `null`，不引入任何团队鉴权依赖。
 */
export async function readCurrentTeamPrincipal(): Promise<AuthPrincipal | null> {
  if (readRuntimeConfig().mode !== 'server') return null;
  const token = (await cookies()).get(TEAM_SESSION_COOKIE)?.value;
  return resolveTeamSession(token);
}

/** 当前请求是否带了团队会话 Cookie（用于区分「过期」与「从未登录」的跳转原因）。 */
export async function hasTeamSessionCookie(): Promise<boolean> {
  if (readRuntimeConfig().mode !== 'server') return false;
  try {
    return Boolean((await cookies()).get(TEAM_SESSION_COOKIE)?.value);
  } catch {
    return false;
  }
}
