import type { TeamViewCache } from '@/lib/team-view-cache';
import { summarizeImageModels } from '@/lib/image-model-summary';
import { teamModelsProjection } from '@/lib/team-session-config';
import type { WorkbenchProvider } from './types';

type ImageModel = Omit<WorkbenchProvider, 'enabled' | 'hasApiKey'> & { enabled?: number; hasApiKey?: boolean };

async function loadImageModels(signal: AbortSignal): Promise<WorkbenchProvider[]> {
  const response = await fetch('/api/team/models?kind=image', { signal });
  if (!response.ok) throw new Error('图片模型读取失败');
  return (await response.json() as ImageModel[]).map(({ id, name, model, type, enabled = 1, hasApiKey = true }) => ({
    id, name, model, type, enabled, hasApiKey,
  }));
}

export async function readWorkbenchImageModels(
  cache?: TeamViewCache,
  signal?: AbortSignal,
): Promise<WorkbenchProvider[]> {
  const projection = teamModelsProjection('image');
  const models = cache
    ? await cache.readShared(projection, (cacheSignal) => (
      loadImageModels(signal ? AbortSignal.any([cacheSignal, signal]) : cacheSignal)
    ))
    : await loadImageModels(signal ?? new AbortController().signal);
  if (!cache || cache.peek(projection) === models) {
    cache?.seed('model-summary', summarizeImageModels(models));
  }
  return models;
}
