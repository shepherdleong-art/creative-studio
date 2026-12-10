import type Database from 'better-sqlite3';
import type { ImageProviderListRow } from './media-core/unified-media/model-list.ts';
import { isVisibleImageProvider } from './provider-list-visibility.ts';
import { isPlaceholderValue } from './video-auth.ts';

export type ImageProviderAdminRow = ImageProviderListRow & { defaultCostPerImage: number | null };

export function describeImageProvider(row: ImageProviderAdminRow) {
  const configured = !isPlaceholderValue(row.apiKey ?? '');
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.baseUrl,
    model: row.model,
    type: row.type,
    enabled: row.enabled,
    defaultCostPerImage: row.defaultCostPerImage,
    category: 'image' as const,
    configured,
    missing: configured ? [] : ['API Key'],
    hasApiKey: configured,
  };
}

export function listImageProviderAdminMeta(db: Database.Database) {
  return db.prepare<[], ImageProviderAdminRow>('SELECT * FROM providers ORDER BY name')
    .all().filter(isVisibleImageProvider).map(describeImageProvider);
}
