export interface FilmBgmMatchTrack {
  id: string;
  name: string;
  category?: string;
}

export interface FilmBgmMatchContext {
  productName?: string;
  sceneClues?: string;
  suggestedModel?: string;
  appearance?: string;
  sellingPoints?: string[] | string;
  structure?: string;
  entryCode?: string;
}

interface StyleProfile {
  categoryTerms: readonly string[];
  contextTerms: readonly string[];
}

/**
 * 分类不是固定清单：只声明风格词族，实际分类和文件名按当前曲库动态参与匹配。
 * 因此管理员后续新建「萌宠日常」等分类时，只要词面能落到这些风格族，也会自动生效。
 */
const STYLE_PROFILES: readonly StyleProfile[] = [
  {
    categoryTerms: ['温馨', '童趣', '亲子', '治愈', '儿童', '宝宝', '可爱', 'warm', 'cozy', 'kids', 'child', 'playful'],
    contextTerms: ['儿童', '孩子', '宝宝', '亲子', '童趣', '温馨', '治愈', '柔软', '云朵', '安全', '圆角', '可爱', '成长'],
  },
  {
    categoryTerms: ['慵懒', '情调', '优雅', '舒缓', '放松', '质感', 'chill', 'lofi', 'lo-fi', 'piano', 'jazz', 'lounge', 'elegant', 'soft'],
    contextTerms: ['沙发', '客厅', '卧室', '居家', '家居', '布艺', '真皮', '质感', '舒适', '慵懒', '放松', '躺', '坐深', '大平层'],
  },
  {
    categoryTerms: ['科技', '未来', '智能', '电子', 'digital', 'tech', 'future', 'futuristic', 'electronic'],
    contextTerms: ['智能', '科技', '电动', '功能', '遥控', '充电', '自动', '调节', '未来'],
  },
  {
    categoryTerms: ['活泼', '活力', '清新', '轻快', '快乐', 'happy', 'fresh', 'bright', 'upbeat', 'energetic'],
    contextTerms: ['开箱', '种草', '活泼', '活力', '年轻', '清新', '快乐', '明快', '分享', '博主'],
  },
  {
    categoryTerms: ['滑稽', '搞笑', '趣味', '幽默', 'funny', 'comedy', 'quirky'],
    contextTerms: ['反转', '吐槽', '趣味', '搞笑', '幽默', '挑战', '剧情', '变形'],
  },
  {
    categoryTerms: ['史诗', '震撼', '大片', '磅礴', '恢宏', 'dramatic', 'epic', 'cinematic', 'powerful'],
    contextTerms: ['大场景', '高端', '大片', '电影感', '史诗', '震撼', '全景', '奢华', '气场'],
  },
];

function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
}

function contextText(context: FilmBgmMatchContext): string {
  const points = Array.isArray(context.sellingPoints)
    ? context.sellingPoints.join(' ')
    : context.sellingPoints ?? '';
  return normalized([
    context.productName,
    context.sceneClues,
    context.suggestedModel,
    context.appearance,
    points,
    context.structure,
  ].filter(Boolean).join(' '));
}

function hits(text: string, terms: readonly string[]): number {
  return terms.reduce((count, term) => count + (text.includes(term) ? 1 : 0), 0);
}

function categoryStyleScore(category: string, context: string): number {
  const value = normalized(category);
  if (!value) return 0;
  let best = 0;
  for (const profile of STYLE_PROFILES) {
    const categoryHits = hits(value, profile.categoryTerms);
    if (!categoryHits) continue;
    const contextHits = hits(context, profile.contextTerms);
    if (!contextHits) continue;
    best = Math.max(best, categoryHits * 5 + contextHits * 10);
  }
  return best;
}

function trackStyleScore(track: FilmBgmMatchTrack, context: string): number {
  const value = normalized(`${track.category ?? ''} ${track.name}`);
  let best = 0;
  for (const profile of STYLE_PROFILES) {
    const styleHits = hits(value, profile.categoryTerms);
    if (!styleHits) continue;
    const contextHits = hits(context, profile.contextTerms);
    if (!contextHits) continue;
    best = Math.max(best, styleHits * 8 + contextHits * 2);
  }
  return best;
}

function hash(value: string): number {
  let result = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return result >>> 0;
}

function stableRank(track: FilmBgmMatchTrack, context: string, entryCode = ''): number {
  return hash(`${entryCode}|${context}|${track.id}`);
}

function stableTrack<T extends FilmBgmMatchTrack>(tracks: readonly T[], context: string, entryCode = ''): T {
  return [...tracks].sort((left, right) => {
    const score = stableRank(right, context, entryCode) - stableRank(left, context, entryCode);
    if (score) return score;
    return left.id.localeCompare(right.id);
  })[0]!;
}

/**
 * 按当前曲库实际分类匹配一条成片的配乐，并优先避开同一批次已使用的曲目。
 * 仅当整个曲库都用过一轮后才允许复用。
 */
export function pickBatchFilmBgm(
  tracks: readonly FilmBgmMatchTrack[],
  usedIds: ReadonlySet<string>,
  context: FilmBgmMatchContext,
): string | null {
  if (!tracks.length) return null;
  const text = contextText(context);
  const unused = tracks.filter((track) => !usedIds.has(track.id));
  const pool = unused.length ? unused : tracks;

  const categories = [...new Set(pool.map((track) => normalized(track.category)).filter(Boolean))]
    .map((category) => ({ category, score: categoryStyleScore(category, text) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.category.localeCompare(right.category, 'zh-CN'));
  for (const { category } of categories) {
    const categoryTracks = pool.filter((track) => normalized(track.category) === category);
    if (categoryTracks.length) return stableTrack(categoryTracks, text, context.entryCode).id;
  }

  const styled = pool
    .map((track) => ({ track, score: trackStyleScore(track, text) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score
      || stableRank(right.track, text, context.entryCode) - stableRank(left.track, text, context.entryCode)
      || left.track.id.localeCompare(right.track.id));
  if (styled.length) return styled[0]!.track.id;
  return stableTrack(pool, text, context.entryCode).id;
}
