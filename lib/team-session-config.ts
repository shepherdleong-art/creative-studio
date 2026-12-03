import type { TeamModelKind, TeamViewCache } from './team-view-cache.ts';

export const TEAM_SESSION_CONFIG_HEADER = 'x-creative-studio-config-version';
export type TeamSessionConfigKind = 'models' | 'templates';

export function teamSessionConfigMutation(route: string): TeamSessionConfigKind | undefined {
  if (/^\/api\/video-prompt-templates(?:\/|$)/.test(route)) return 'templates';
  if (/^\/api\/(?:providers(?:\/|$)|team\/(?:channel-health|pools|production-control)(?:\/|$))/.test(route)) return 'models';
}

export function teamModelsProjection(kind: TeamModelKind) {
  return `models:${kind}` as const;
}

function signalFor(scope: AbortSignal, request?: AbortSignal) {
  return request ? AbortSignal.any([scope, request]) : scope;
}

async function readArray<T>(response: Response, error: string): Promise<T[]> {
  const body = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(body)) throw new Error(error);
  return body as T[];
}

export function readTeamModels<T>(
  cache: TeamViewCache | undefined,
  kind: TeamModelKind,
  signal?: AbortSignal,
): Promise<T[]> {
  const read = (requestSignal: AbortSignal) => fetch(`/api/team/models?kind=${kind}`, { signal: requestSignal })
    .then((response) => readArray<T>(response, `读取${kind}模型失败`));
  if (!cache) return signal ? read(signal) : read(new AbortController().signal);
  return cache.readShared(
    teamModelsProjection(kind),
    (cacheSignal) => read(signalFor(cacheSignal, signal)),
  );
}

export function readVideoPromptTemplates<T>(
  cache: TeamViewCache | undefined,
  signal?: AbortSignal,
): Promise<T[]> {
  const read = (requestSignal: AbortSignal) => fetch('/api/video-prompt-templates', { signal: requestSignal })
    .then((response) => readArray<T>(response, '读取视频运镜模板失败'));
  if (!cache) return signal ? read(signal) : read(new AbortController().signal);
  return cache.readShared(
    'video-prompt-templates',
    (cacheSignal) => read(signalFor(cacheSignal, signal)),
  );
}
