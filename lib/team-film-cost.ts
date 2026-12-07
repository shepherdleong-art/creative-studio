/**
 * 团队成本看板「成片产出与单条成本」的零依赖纯契约（02 号票）。
 *
 * 这里是片型分类标签、单条均价取整与「是否已导出」判定的**唯一**口径：
 * 服务端聚合、CSV 导出与前端展示共用，避免三处各算一套。
 *
 * 纯数据 + 纯函数，**不 import** SQLite / React / Next / `node:*`，
 * 因此前端 `'use client'` 组件可以直接运行时调用（参照 `lib/usage-date-range.ts`）。
 */

/** 固定 4 类主分类 + 1 个历史兜底。顺序即看板并排顺序，兜底永远排最后。 */
export const FILM_CATEGORIES = [
  'one_click_film',
  'regular_ai_seeding',
  'regular_new_variety',
  'regular_ai_key_visual',
  'regular_other',
] as const;
export type FilmCategory = (typeof FILM_CATEGORIES)[number];

/** 固定输出的 4 类：不随数据缺失消失，看板必须并排 4 张卡。 */
export const PRIMARY_FILM_CATEGORIES = [
  'one_click_film',
  'regular_ai_seeding',
  'regular_new_variety',
  'regular_ai_key_visual',
] as const satisfies readonly FilmCategory[];

export type PrimaryFilmCategory = (typeof PRIMARY_FILM_CATEGORIES)[number];

export const FILM_CATEGORY_LABELS: Readonly<Record<FilmCategory, string>> = {
  one_click_film: '一键成片',
  regular_ai_seeding: '常规 · AI种草',
  regular_new_variety: '常规 · 新品种草',
  regular_ai_key_visual: '常规 · AI主图',
  regular_other: '常规 · 其他',
};

/** 项目行里分类只需要这两个字段（与 `projects` 投影同形）。 */
export interface FilmCategorySource {
  workflowType: string;
  productionType: string;
}

/**
 * 片型分类。**必须**用「白名单 → 兜底」，不能反推：
 * 历史项目 `productionType` 为空串或非法值都落 `regular_other`。
 *
 * 注意：不能改用 `PRODUCTION_TYPES.includes()` 之类的白名单数组判定——
 * 生产类型枚举新增取值时，本函数必须显式补一条 `case`，否则会静默归错且没有测试信号。
 */
export function filmCategoryOf(row: FilmCategorySource): FilmCategory {
  if (row.workflowType === 'one_click_film') return 'one_click_film';
  switch (row.productionType) {
    case 'AI种草': return 'regular_ai_seeding';
    case '新品种草': return 'regular_new_variety';
    case 'AI主图': return 'regular_ai_key_visual';
    default: return 'regular_other';
  }
}

/**
 * 单条成本（人民币分，四舍五入取整）。成片条数为 0 时返回 `null`——
 * 前端必须显示 `—`，不得显示 `¥0.00`（规格 §2「导出成片条数为 0 时返回空值」）。
 */
export function averageFilmCostMinor(chargedMinor: number, filmCount: number): number | null {
  if (!Number.isFinite(chargedMinor) || !Number.isFinite(filmCount)) return null;
  if (filmCount <= 0) return null;
  return Math.round(chargedMinor / filmCount);
}

/** 「已导出」判定：有 ≥1 条去重成片。未导出项目不进单条均价的分子与分母。 */
export function hasExportedFilm(filmCount: number): boolean {
  return Number.isFinite(filmCount) && filmCount > 0;
}

/** 口径提示：双口径并存（额度卡按调用时间，成片卡按项目创建日期）必须随响应返回。 */
export const TEAM_FILM_COST_NOTICE = '成片条数与单条成本按项目创建日期（北京时间）归集该项目全周期模型成本，'
  + '不受模型/结果筛选影响；未导出项目的在途成本单独统计，不参与单条均价；创作画布与本地 Agent 不计入。';
