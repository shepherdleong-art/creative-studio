import { performance } from 'node:perf_hooks';
import { percentile } from './acceptance-lib.mjs';

const BASELINE_REVISION = 'b2419bf931d88db4fbc23a7e8f0d902ea1659001';
const reads = new Set([
  '/api/team/health/live',
  '/api/team/health/ready',
  '/api/team/auth/csrf',
  '/api/team/auth/session',
  '/api/team/console/overview',
]);
const loginPath = '/api/team/auth/login';
const overviewPath = '/api/team/console/overview';

function trustedOrigin(value) {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if ((!loopback && url.protocol !== 'https:') || (value !== url.origin && value !== url.origin + '/')) {
    throw new Error('正式观察护栏需要明确的 HTTPS origin，隔离演练可使用回环 HTTP');
  }
  return url.origin;
}

/** All remote egress goes through this function. Raw paths must match audited literals. */
export function remoteRequest(value, fetchImpl = globalThis.fetch) {
  const origin = trustedOrigin(value);
  return async (target, options = {}) => {
    const method = (options.method ?? 'GET').toUpperCase();
    const pathname = target.startsWith(origin + '/') ? target.slice(origin.length) : target;
    if ((method === 'GET' && !reads.has(pathname)) || (method === 'POST' && pathname !== loginPath)
        || (method !== 'GET' && method !== 'POST')) {
      throw new Error('正式观察护栏拦截未审计请求');
    }
    const response = await fetchImpl(origin + pathname, {
      ...options, method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('正式观察护栏拦截重定向');
    }
    return response;
  };
}

function cookiePair(response, name) {
  const names = ['__Host-team_' + name, 'creative_studio_team_' + name + '_local'];
  const cookies = response.headers.getSetCookie().map(value => value.split(';', 1)[0]);
  return cookies.find(value => names.includes(value.slice(0, value.indexOf('='))));
}

const browserSkips = {
  'employee-home': '页面后续读取包含未审计的模型或预取路径',
  projects: '改前项目列表 GET 会补录账本',
  'project-detail': '项目详情 GET 写入最近打开时间，混剪读取还可能恢复任务',
  'admin-overview': '浏览器侧栏及快捷链接可预取其他页面，仅审计了独立总览接口',
  'warm-navigation': '浏览器预取、项目详情与面板挂载的访问面包含未审计路径',
};

export async function runRemoteObservation(env = process.env, fetchImpl = globalThis.fetch) {
  // The exact revision must be checked against the deployment manifest by the operator.
  // Public health endpoints do not return a source commit and cannot attest it.
  const observations = Object.fromEntries(Object.entries(browserSkips).map(
    ([scenario, reason]) => [scenario, { status: 'skipped', reason }],
  ));
  const finish = (status, reason) => ({
    observations: { ...observations, 'admin-overview-api': { status, reason } },
    status,
    reason,
  });
  if (env.BENCH_DEPLOYED_REVISION !== BASELINE_REVISION) {
    return finish('skipped', '部署版本未纳入只读审计');
  }
  const { BENCH_ORIGIN: origin, BENCH_ADMIN_EMPLOYEE_ID: employeeId, BENCH_ADMIN_PASSWORD: password } = env;
  if (!employeeId || !password) return finish('skipped', '缺少管理员测试账号凭据');
  if (!origin) return finish('skipped', '缺少部署 origin');
  try {
    const request = remoteRequest(origin, fetchImpl);
    const csrfResponse = await request('/api/team/auth/csrf');
    const csrfCookie = cookiePair(csrfResponse, 'csrf');
    const { csrfToken } = await csrfResponse.json();
    if (!csrfResponse.ok || !csrfCookie || typeof csrfToken !== 'string') {
      return finish('incomplete', '获取登录 CSRF 失败');
    }
    const auth = await request(loginPath, { method: 'POST', headers: {
      'content-type': 'application/json',
      origin: trustedOrigin(origin),
      cookie: csrfCookie,
      'x-csrf-token': csrfToken,
    }, body: JSON.stringify({ employeeId, password }) });
    if (!auth.ok) {
      await auth.body?.cancel();
      return finish('skipped', '测试账号无法登录');
    }
    const session = cookiePair(auth, 'session');
    const principal = await auth.json();
    if (!session || principal.user?.role !== 'admin' || principal.mustChangePassword !== false) {
      return finish('skipped', '测试账号未具备已激活的管理员权限');
    }
    const samples = [];
    for (let index = 0; index < 20; index += 1) {
      const start = performance.now();
      const response = await request(overviewPath, { headers: { cookie: session, accept: 'application/json' } });
      if (!response.ok) {
        await response.body?.cancel();
        return finish('incomplete', '总览接口读取失败');
      }
      const payload = await response.arrayBuffer();
      const view = JSON.parse(new TextDecoder().decode(payload));
      if (!Number.isFinite(view.counts?.running) || !Number.isFinite(view.counts?.queued)) {
        return finish('incomplete', '总览接口未返回业务计数');
      }
      samples.push({ durationMs: performance.now() - start, bodyBytes: payload.byteLength });
    }
    const times = samples.map(sample => sample.durationMs);
    return { status: 'complete', sourceCommit: BASELINE_REVISION, observations: { ...observations,
      'admin-overview-api': {
        status: 'measured', count: samples.length, samples,
        p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95), maxMs: percentile(times, 1),
      },
    } };
  } catch (error) {
    // Network errors may contain the origin or transport headers. Report only known-safe labels.
    const reason = error instanceof Error && error.message.startsWith('正式观察护栏')
      ? error.message
      : '正式观察请求中止';
    return finish('incomplete', reason);
  }
}
