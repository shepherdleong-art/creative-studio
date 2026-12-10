import fs from 'node:fs';
import path from 'node:path';
import { isCosMediaConfigured } from './cos-media.ts';

export const COMPANY_PROVIDER_HEALTH_URL = 'http://127.0.0.1:4000/health/liveliness';
export const COMPANY_PROVIDER_HEALTH_TIMEOUT_MS = 5_000;
export const COMPANY_PROVIDER_HEALTH_RETRY_DELAY_MS = 250;
export const COMPANY_PROVIDER_READY_CACHE_TTL_MS = 10_000;
/**
 * 管理侧（页面首屏、健康接口、手动刷新）的**总**等待预算：包含等待在途探测、重试与退避。
 * 到期即返回降级状态，供应商列表照常可读（05 号票）。生产执行门禁不受这个预算约束，
 * 沿用 `COMPANY_PROVIDER_HEALTH_TIMEOUT_MS` 与自己的重试策略。
 */
export const COMPANY_PROVIDER_MANAGE_BUDGET_MS = 1_500;

export type CompanyProviderStatus = 'not_configured' | 'stopped' | 'unavailable' | 'ready';

export interface CompanyProviderRuntimeStatus {
  status: CompanyProviderStatus;
  reason: string;
  proxyAvailable: boolean;
  /** 参考图公网中转（腾讯云 COS）是否已配置；未配置时图片任务回退本机 URL。 */
  cosConfigured: boolean;
  startedAt: string | null;
}

export type CompanyProviderFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type CompanyProviderProcessCheck = (pid: number) => boolean;

export interface InspectCompanyProviderRuntimeOptions {
  /** Creative Studio project root; this is never returned in the status payload. */
  root: string;
  /** Injected in tests so inspection cannot accidentally reach a real service. */
  fetchImpl?: CompanyProviderFetch;
  /** Injected in tests; production only checks PIDs recorded by the controlled launcher. */
  processCheck?: CompanyProviderProcessCheck;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

type StackState = {
  startedAt?: unknown;
  proxyPort?: unknown;
  litellmPid?: unknown;
};

function result(
  status: CompanyProviderStatus,
  reason: string,
  extras: Partial<Pick<CompanyProviderRuntimeStatus, 'proxyAvailable' | 'startedAt'>> = {},
): CompanyProviderRuntimeStatus {
  return {
    status,
    reason,
    proxyAvailable: extras.proxyAvailable ?? false,
    cosConfigured: isCosMediaConfigured(),
    startedAt: extras.startedAt ?? null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function safeStartedAt(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return null;
  // The launcher writes an ISO-like local timestamp. Keep only that narrow shape;
  // never echo arbitrary stack-file content into the API response.
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(value) ? value : null;
}

function safeProxyPort(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535
    ? value
    : 4000;
}

function safePid(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function defaultProcessCheck(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasLiveProcess(
  processCheck: CompanyProviderProcessCheck,
  pid: number | null,
): boolean {
  if (pid === null) return false;
  try {
    return processCheck(pid);
  } catch {
    return false;
  }
}

type ProxyProbeOutcome = 'ready' | 'unhealthy' | 'retryable';

async function delayWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function probeProxyOnce(
  fetchImpl: CompanyProviderFetch,
  timeoutMs: number,
  healthUrl: string,
  signal?: AbortSignal,
): Promise<ProxyProbeOutcome> {
  if (signal?.aborted) return 'unhealthy';
  const controller = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  if (probeSignal.aborted) return 'unhealthy';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let onAbort: () => void = () => {};
  const aborted = new Promise<'aborted'>((resolve) => {
    onAbort = () => resolve('aborted');
    probeSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const request = fetchImpl(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: probeSignal,
    }).then(
      (response) => {
        void response.body?.cancel().catch(() => {});
        return response.status === 200 ? 'ready' as const : 'unhealthy' as const;
      },
      () => (signal?.aborted ? 'unhealthy' as const : 'retryable' as const),
    );
    const outcome = await Promise.race([request, aborted]);
    if (outcome === 'aborted') {
      return timedOut && !signal?.aborted ? 'retryable' : 'unhealthy';
    }
    return outcome;
  } catch {
    return signal?.aborted ? 'unhealthy' : 'retryable';
  } finally {
    clearTimeout(timer);
    probeSignal.removeEventListener('abort', onAbort);
  }
}

async function isProxyReady(
  fetchImpl: CompanyProviderFetch,
  timeoutMs: number,
  proxyPort: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const healthUrl = proxyPort === 4000
    ? COMPANY_PROVIDER_HEALTH_URL
    : `http://127.0.0.1:${proxyPort}/health/liveliness`;
  const retryDelayMs = Math.min(COMPANY_PROVIDER_HEALTH_RETRY_DELAY_MS, timeoutMs);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await probeProxyOnce(fetchImpl, timeoutMs, healthUrl, signal);
    if (outcome === 'ready') return true;
    if (outcome === 'unhealthy' || attempt === 1) return false;
    const shouldContinue = await delayWithSignal(retryDelayMs, signal);
    if (!shouldContinue) return false;
  }
  return false;
}

async function inspectInstalledRuntime(
  serviceRoot: string,
  deploymentId: string | undefined,
  fetchImpl: CompanyProviderFetch,
  timeout: number,
  signal?: AbortSignal,
): Promise<CompanyProviderRuntimeStatus> {
  const deployment = path.isAbsolute(serviceRoot)
    ? readJsonObject(path.join(serviceRoot, 'resolved-services.json'))
    : null;
  if (!deployment || deployment.schemaVersion !== 1 || !deploymentId
      || deployment.deploymentId !== deploymentId || deployment.serviceRoot !== serviceRoot
      || !Array.isArray(deployment.services)) {
    return result('unavailable', '公司供应商部署配置不可用');
  }
  if (!deployment.services.some((service: unknown) => isRecord(service) && service.role === 'litellm')) {
    return result('not_configured', '尚未启用公司供应商');
  }
  const port = deployment.liteLLMPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return result('unavailable', '公司供应商部署配置不可用');
  }
  const proxyAvailable = await isProxyReady(fetchImpl, timeout, port, signal);
  return proxyAvailable
    ? result('ready', 'LiteLLM 已就绪', { proxyAvailable })
    : result('unavailable', 'LiteLLM 本机健康检查失败');
}

/**
 * Read-only company provider runtime inspection.
 *
 * This deliberately checks exactly one local LiteLLM liveliness URL. It does
 * not probe the company transit, Tencent, or any model endpoint, and it
 * never returns credentials or process IDs. Reference-image public delivery
 * (Tencent COS) is a per-request concern handled by the provider adapters,
 * not a persistent process this inspects — see `cosConfigured` on the result.
 */
export async function inspectCompanyProviderRuntime({
  root,
  fetchImpl = globalThis.fetch.bind(globalThis),
  processCheck = defaultProcessCheck,
  timeoutMs = COMPANY_PROVIDER_HEALTH_TIMEOUT_MS,
  env = process.env,
  signal,
}: InspectCompanyProviderRuntimeOptions): Promise<CompanyProviderRuntimeStatus> {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : COMPANY_PROVIDER_HEALTH_TIMEOUT_MS;
  const serviceRoot = env.CREATIVE_STUDIO_SERVICE_ROOT?.trim();
  // WinSW publishes this manifest beside its service definitions, outside the active data root.
  if (env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server' && serviceRoot) {
    return inspectInstalledRuntime(serviceRoot, env.CREATIVE_STUDIO_DEPLOYMENT_ID, fetchImpl, timeout, signal);
  }

  const configFile = path.join(root, 'config.yaml');
  const stackFile = path.join(root, 'storage', 'run', 'stack.json');

  if (!fs.existsSync(configFile)) {
    return result('not_configured', '尚未配置公司供应商');
  }

  if (!fs.existsSync(stackFile)) {
    return result('stopped', '公司供应商已配置但当前未启动');
  }

  const stack: StackState | null = readJsonObject(stackFile);
  if (!stack) {
    return result('unavailable', '公司供应商运行状态无效，请重新启动工作台');
  }

  const startedAt = safeStartedAt(stack.startedAt);
  const proxyPort = safeProxyPort(stack.proxyPort);
  const proxyProcessAvailable = hasLiveProcess(processCheck, safePid(stack.litellmPid));
  const proxyAvailable = proxyProcessAvailable
    ? await isProxyReady(fetchImpl, timeout, proxyPort, signal)
    : false;

  if (!proxyAvailable) {
    return result('unavailable', 'LiteLLM 本机健康检查失败', { proxyAvailable: false, startedAt });
  }

  return result('ready', 'LiteLLM 已就绪', { proxyAvailable: true, startedAt });
}

const READY_CACHE_KEY = Symbol.for('creative-studio.company-provider-runtime-cache');
const MANAGE_PROBE_KEY = Symbol.for('creative-studio.company-provider-manage-probe');
const MAX_CACHE_ENTRIES = 64;

interface CachedRuntimeEntry {
  readyStatus?: CompanyProviderRuntimeStatus;
  expiresAt: number;
  inFlight?: Promise<CompanyProviderRuntimeStatus>;
}

/**
 * 管理侧探测的独立状态：**不**与生产执行门禁共用 in-flight、截止时间或取消信号。
 * `generation` 每来一次 `?fresh=1` 就 +1；更早的探测即使晚到也不能把旧 `ready` 写回来。
 */
interface ManageProbeState {
  inFlight?: Promise<CompanyProviderRuntimeStatus>;
  generation: number;
}

function manageProbeMap(): Map<string, ManageProbeState> {
  const scope = globalThis as typeof globalThis & { [MANAGE_PROBE_KEY]?: Map<string, ManageProbeState> };
  return (scope[MANAGE_PROBE_KEY] ??= new Map());
}

function runtimeCacheMap(): Map<string, CachedRuntimeEntry> {
  const scope = globalThis as typeof globalThis & { [READY_CACHE_KEY]?: Map<string, CachedRuntimeEntry> };
  return (scope[READY_CACHE_KEY] ??= new Map());
}

function runtimeCacheKey(root: string, env: Record<string, string | undefined>): string {
  return JSON.stringify([
    path.resolve(root),
    env.CREATIVE_STUDIO_DEPLOYMENT_MODE?.trim() ?? '',
    env.CREATIVE_STUDIO_SERVICE_ROOT?.trim() ?? '',
    env.CREATIVE_STUDIO_DEPLOYMENT_ID?.trim() ?? '',
  ]);
}

function pruneRuntimeCache(cache: Map<string, CachedRuntimeEntry>): void {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (!entry.inFlight) {
      cache.delete(key);
      if (cache.size <= MAX_CACHE_ENTRIES) break;
    }
  }
}

export interface InspectCompanyProviderRuntimeCachedOptions
  extends Omit<InspectCompanyProviderRuntimeOptions, 'signal'> {
  /** 正向 ready 缓存时长（毫秒），默认 10 秒；非 ready 结果永不缓存。 */
  cacheTtlMs?: number;
  now?: () => number;
}

export function clearCompanyProviderRuntimeCache(): void {
  runtimeCacheMap().clear();
  // 管理侧的 in-flight 探测同样要清掉：否则一次挂起的探测会继续被后续读取单飞复用。
  manageProbeMap().clear();
}

/**
 * 面向执行门禁的带短时正向缓存与并发合并（single-flight）检查：
 * - 仅缓存 `ready` 状态，非 `ready` 结果立即透出且不缓存；
 * - 同部署根下并发到达的检查共享同一次本机探测，避免多路并发任务同时反复轰炸单进程 LiteLLM。
 */
export async function inspectCompanyProviderRuntimeCached(
  options: InspectCompanyProviderRuntimeCachedOptions,
): Promise<CompanyProviderRuntimeStatus> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ttlMs = Number.isFinite(options.cacheTtlMs) && (options.cacheTtlMs ?? 0) >= 0
    ? options.cacheTtlMs!
    : COMPANY_PROVIDER_READY_CACHE_TTL_MS;
  const cache = runtimeCacheMap();
  const key = runtimeCacheKey(options.root, env);
  let entry = cache.get(key);
  if (!entry) {
    entry = { expiresAt: 0 };
    cache.set(key, entry);
    pruneRuntimeCache(cache);
  }
  if (entry.readyStatus && now() < entry.expiresAt) {
    return { ...entry.readyStatus, cosConfigured: isCosMediaConfigured() };
  }
  if (entry.inFlight) {
    return await entry.inFlight;
  }
  const probe = inspectCompanyProviderRuntime(options)
    .then((status) => {
      if (status.status === 'ready' && ttlMs > 0) {
        entry.readyStatus = status;
        entry.expiresAt = now() + ttlMs;
      } else {
        entry.readyStatus = undefined;
        entry.expiresAt = 0;
      }
      return status;
    })
    .finally(() => {
      if (entry.inFlight === probe) entry.inFlight = undefined;
    });
  entry.inFlight = probe;
  return await probe;
}

const MANAGE_DEGRADED_STATUS: CompanyProviderRuntimeStatus = {
  status: 'unavailable',
  reason: '公司供应商本机探测未在预算内返回，先按不可用展示。',
  proxyAvailable: false,
  cosConfigured: false,
  startedAt: null,
};

export interface InspectCompanyProviderRuntimeForManageOptions
  extends Omit<InspectCompanyProviderRuntimeCachedOptions, 'signal' | 'cacheTtlMs' | 'timeoutMs'> {
  /** `?fresh=1`（或点击「刷新」）时发起新的实时探测并取代旧的管理侧结果。 */
  fresh?: boolean;
  /** 总预算（含等待在途探测、重试与退避）；默认 `COMPANY_PROVIDER_MANAGE_BUDGET_MS`。 */
  budgetMs?: number;
}

/**
 * 管理侧（供应商配置首屏、健康接口、手动刷新）专用的探测入口（05 号票）。
 *
 * - 普通读取复用短时 `ready`，同部署、同预算的并发读取合并成一次本机探测；
 * - 总预算默认 1,500 ms，到期立刻返回降级状态，供应商列表照常可读；
 * - `fresh` 会开一次新探测并递增代数，更早的探测晚到时不会把旧 `ready` 写回来；
 * - 与生产执行门禁完全分开：不共享 in-flight、截止时间或取消信号。
 */
export async function inspectCompanyProviderRuntimeForManage(
  options: InspectCompanyProviderRuntimeForManageOptions,
): Promise<CompanyProviderRuntimeStatus> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const budgetMs = Number.isFinite(options.budgetMs) && (options.budgetMs ?? 0) > 0
    ? Math.min(options.budgetMs!, 30_000)
    : COMPANY_PROVIDER_MANAGE_BUDGET_MS;
  const cache = runtimeCacheMap();
  const key = runtimeCacheKey(options.root, env);
  let entry = cache.get(key);
  if (!entry) {
    entry = { expiresAt: 0 };
    cache.set(key, entry);
    pruneRuntimeCache(cache);
  }
  if (!options.fresh && entry.readyStatus && now() < entry.expiresAt) {
    return { ...entry.readyStatus, cosConfigured: isCosMediaConfigured() };
  }
  const probes = manageProbeMap();
  let probeState = probes.get(key);
  if (!probeState) {
    probeState = { generation: 0 };
    probes.set(key, probeState);
  }
  const generation = options.fresh ? ++probeState.generation : probeState.generation;
  if (!options.fresh && probeState.inFlight) {
    return await withBudget(probeState.inFlight, budgetMs);
  }
  if (options.fresh) {
    // 主动刷新：先清掉管理侧旧 ready，失败/超时后普通读取必须重新探测。
    entry.readyStatus = undefined;
    entry.expiresAt = 0;
  }
  const deadline = Date.now() + budgetMs;
  const probe = inspectCompanyProviderRuntime({ ...options, timeoutMs: budgetMs })
    .then((status) => {
      if (status.status === 'ready' && generation === probeState.generation && Date.now() < deadline) {
        entry.readyStatus = status;
        entry.expiresAt = Date.now() + COMPANY_PROVIDER_READY_CACHE_TTL_MS;
      } else if (generation === probeState.generation) {
        entry.readyStatus = undefined;
        entry.expiresAt = 0;
      }
      return status;
    })
    .catch(() => MANAGE_DEGRADED_STATUS)
    .finally(() => {
      if (probeState.inFlight === probe) probeState.inFlight = undefined;
    });
  probeState.inFlight = probe;
  return await withBudget(probe, budgetMs);
}

function withBudget(
  probe: Promise<CompanyProviderRuntimeStatus>,
  budgetMs: number,
): Promise<CompanyProviderRuntimeStatus> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(MANAGE_DEGRADED_STATUS), budgetMs);
    void probe.then((status) => {
      clearTimeout(timer);
      resolve(status);
    }, () => {
      clearTimeout(timer);
      resolve(MANAGE_DEGRADED_STATUS);
    });
  });
}
