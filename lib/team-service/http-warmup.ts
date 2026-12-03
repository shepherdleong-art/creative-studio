type FetchLike = typeof fetch;

interface TeamHttpWarmupOptions {
  origin?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

let activeWarmup: Promise<boolean> | null = null;

function trustedOrigin(): string | null {
  const value = (process.env.CREATIVE_STUDIO_TRUSTED_ORIGIN ?? '').trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Pays the one-time Next.js route/bootstrap cost behind the readiness boundary.
 * This is deliberately an HTTP warmup: importing route modules does not warm the
 * dynamically loaded server graph that the first document request still needs.
 */
export function warmTeamHttpRoutes(options: TeamHttpWarmupOptions = {}): Promise<boolean> {
  if (activeWarmup) return activeWarmup;
  const origin = (options.origin ?? trustedOrigin())?.replace(/\/+$/, '');
  if (!origin) return Promise.resolve(false);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
  activeWarmup = (async () => {
    try {
      const response = await fetchImpl(`${origin}/team/login`, {
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.arrayBuffer();
      return response.status < 500;
    } catch {
      return false;
    }
  })().then((warmed) => {
    if (!warmed) activeWarmup = null;
    return warmed;
  });
  return activeWarmup;
}

export function resetTeamHttpWarmupForTests(): void {
  activeWarmup = null;
}
