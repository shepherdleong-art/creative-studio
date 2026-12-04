export const UNCATEGORIZED_BGM_LABEL = '未分类';
export const MAX_BGM_CATEGORY_CHARS = 40;

export function cleanBgmCategory(value: unknown): string {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, MAX_BGM_CATEGORY_CHARS).join('');
}

export interface BgmCategoryGroup<T> {
  category: string;
  label: string;
  tracks: T[];
}

export function groupBgmTracksByCategory<T extends { category?: string | null }>(
  tracks: readonly T[],
): BgmCategoryGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const track of tracks) {
    const category = typeof track.category === 'string' ? track.category.trim() : '';
    const current = groups.get(category);
    if (current) current.push(track);
    else groups.set(category, [track]);
  }
  return [...groups.entries()]
    .map(([category, groupedTracks]) => ({
      category,
      label: category || UNCATEGORIZED_BGM_LABEL,
      tracks: groupedTracks,
    }))
    .sort((left, right) => {
      if (!left.category) return right.category ? 1 : 0;
      if (!right.category) return -1;
      return left.category.localeCompare(right.category, 'zh-CN');
    });
}
