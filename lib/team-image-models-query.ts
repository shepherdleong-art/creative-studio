import type Database from 'better-sqlite3';
import { unifiedImageProviderAvailability } from './media-core/unified-media/execution';
import { projectTeamImageModels, type ImageProviderListRow } from './media-core/unified-media/model-list';

export function readImageModels(db: Database.Database, mode: 'local' | 'server') {
  const rows = db.prepare(`
    SELECT id, name, model, type, enabled, apiKey, baseUrl FROM providers ORDER BY name
  `).all() as ImageProviderListRow[];
  const unifiedAvailable = mode === 'server' && unifiedImageProviderAvailability(db)
    .some((channel) => channel.identityValid && channel.configured);
  return projectTeamImageModels(rows, { mode, unifiedAvailable });
}
