import type { WorkbenchProvider } from './types';

type ImageModel = Omit<WorkbenchProvider, 'enabled' | 'hasApiKey'> & { enabled?: number; hasApiKey?: boolean };

let current: { scope: string; options: Promise<WorkbenchProvider[]> } | undefined;

export function clearWorkbenchImageModels() { current = undefined; }

export function readWorkbenchImageModels(scope?: string): Promise<WorkbenchProvider[]> {
  if (scope && current?.scope === scope) return current.options;
  if (!scope) current = undefined;
  const options = fetch('/api/team/models?kind=image')
    .then(async (response) => {
      if (!response.ok) throw new Error('图片模型读取失败');
      const models = await response.json() as ImageModel[];
      return models.map(({ id, name, model, type, enabled = 1, hasApiKey = true }) => ({
        id, name, model, type, enabled, hasApiKey,
      }));
    })
    .catch((error) => {
      if (current?.options === options) current = undefined;
      throw error;
    });
  if (scope) current = { scope, options };
  return options;
}
