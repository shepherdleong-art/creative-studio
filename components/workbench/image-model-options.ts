import type { TeamViewCache } from '@/lib/team-view-cache';
import { summarizeImageModels } from '@/lib/image-model-summary';
import type { WorkbenchProvider } from './types';

type ImageModel = Omit<WorkbenchProvider, 'enabled' | 'hasApiKey'> & { enabled?: number; hasApiKey?: boolean };

const pending = new WeakMap<TeamViewCache, { revision: number; options: Promise<WorkbenchProvider[]> }>();

export function readWorkbenchImageModels(cache?: TeamViewCache): Promise<WorkbenchProvider[]> {
  const cached = cache?.peek<WorkbenchProvider[]>('models');
  if (cached) return Promise.resolve(cached);
  const revision = cache?.modelVersion();
  const active = cache && pending.get(cache);
  if (active && active.revision === revision) return active.options;

  const read = cache?.beginRead('models');
  const options = fetch('/api/team/models?kind=image', { signal: read?.signal })
    .then(async (response) => {
      if (!response.ok) throw new Error('图片模型读取失败');
      const models = (await response.json() as ImageModel[]).map(({ id, name, model, type, enabled = 1, hasApiKey = true }) => ({
        id, name, model, type, enabled, hasApiKey,
      }));
      if (read && cache && cache.accepts(read)) {
        cache.seed('model-summary', summarizeImageModels(models));
        cache.write(read, models);
      }
      return models;
    })
    .finally(() => {
      if (cache && pending.get(cache)?.options === options) pending.delete(cache);
    });

  if (cache && revision !== undefined) pending.set(cache, { revision, options });
  return options;
}
