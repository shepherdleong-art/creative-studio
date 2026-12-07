/**
 * 团队成本看板「成片产出与单条成本」的零依赖纯契约（02 号票）。
 *
 * 这里是片型分类标签、单条均价取整、「是否已导出」判定、北京时间时间戳与流程标签的
 * **唯一**口径：服务端聚合、CSV 导出与前端展示共用，避免三处各算一套。
 *
 * 纯数据 + 纯函数，**不 import** SQLite / React / Next / `node:*`，
 * 因此前端 `'use client'` 组件可以直接运行时调用（参照 `lib/usage-date-range.ts`）。
 */
import type { ProductionType } from './project-production-identity.ts';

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
 * 生产类型 → 片型分类的**全量**映射。`Record<ProductionType, …>` 让「生产类型白名单加了
 * 新取值、分类表忘了补」直接变成编译错误，而不是静默落 `regular_other`。
 */
const PRODUCTION_TYPE_CATEGORIES: Readonly<Record<ProductionType, FilmCategory>> = {
  'AI种草': 'regular_ai_seeding',
  '新品种草': 'regular_new_variety',
  'AI主图': 'regular_ai_key_visual',
};

function isProductionType(value: string): value is ProductionType {
  return Object.hasOwn(PRODUCTION_TYPE_CATEGORIES, value);
}

/**
 * 片型分类。**必须**用「白名单 → 兜底」，不能反推：
 * 历史项目 `productionType` 为空串或非法值都落 `regular_other`。
 */
export function filmCategoryOf(row: FilmCategorySource): FilmCategory {
  if (row.workflowType === 'one_click_film') return 'one_click_film';
  return isProductionType(row.productionType)
    ? PRODUCTION_TYPE_CATEGORIES[row.productionType]
    : 'regular_other';
}

/**
 * 「单条成本是否成立」的唯一判据：成片 ≥1 条且金额是有限数，否则 `null`。
 * 调用方各自决定 `null` 的呈现（界面 `—`、CSV 留空），但绝不显示 `¥0.00`——
 * 规格 §2「导出成片条数为 0 时返回空值」。
 */
export function unitCostValue(minor: number | null | undefined, filmCount: number): number | null {
  if (!hasExportedFilm(filmCount)) return null;
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return null;
  return minor;
}

/**
 * 单条成本（人民币分，四舍五入取整）。成片条数为 0 时返回 `null`——
 * 前端必须显示 `—`（规格 §2「导出成片条数为 0 时返回空值」）。
 */
export function averageFilmCostMinor(chargedMinor: number, filmCount: number): number | null {
  if (!Number.isFinite(chargedMinor) || !Number.isFinite(filmCount)) return null;
  if (!hasExportedFilm(filmCount)) return null;
  return Math.round(chargedMinor / filmCount);
}

/** 「已导出」判定：有 ≥1 条去重成片。未导出项目不进单条均价的分子与分母。 */
export function hasExportedFilm(filmCount: number): boolean {
  return Number.isFinite(filmCount) && filmCount > 0;
}

/** 同行判定：`hasExportedFilm` 的「按项目取」包装，客户端筛选与服务端共用同一判据。 */
export function isExportedProject(project: { exportedFilmCount: number }): boolean {
  return hasExportedFilm(project.exportedFilmCount);
}

/** 流程标签的唯一来源（CSV 与界面共用）：一键成片独立成类，其余（含历史缺列）归「常规」。 */
export function filmWorkflowLabel(workflowType: string): string {
  return workflowType === 'one_click_film' ? '一键成片' : '常规';
}

const SHANGHAI_TIMESTAMP = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/**
 * ISO/SQLite 时间戳 → 北京时间 `YYYY-MM-DD HH:mm:ss`；空值/非法值返回 `null`。
 * CSV 用完整秒级、界面截到分钟（`slice(0, 16)`），两处共用这一次时区换算。
 */
export function formatShanghaiTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return SHANGHAI_TIMESTAMP.format(date);
}

/**
 * 客户端「项目成本」行的结构子集：`TeamFilmCostProject` 必须与它同形并只做扩展，
 * 这样面板筛选/排序不需要第二份声明（见 `components/team/film-cost-display.ts`）。
 */
export interface FilmCostProjectLike {
  projectId: string;
  projectName: string;
  /** 原始工作流类型（历史缺列时按 `complex_product` 处理）。 */
  workflowType: string;
  /** 原始 `productionType`（历史项目可为空串）。 */
  productionType: string;
  category: string;
  categoryLabel: string;
  /** 归属日 `YYYY-MM-DD`（北京时间；与项目名前缀同源）。 */
  projectDate: string;
  storeCode: string;
  productCode: string;
  productSubmodel: string;
  editorName: string;
  ownerDisplayName: string;
  deleted: boolean;
  exportedFilmCount: number;
  chargedMinor: number;
  /** 单条成本；0 条成片时为 null（前端显示 `—`）。 */
  averageFilmCostMinor: number | null;
  lastExportedAt: string | null;
}

/** 口径提示：双口径并存（额度卡按调用时间，成片卡按项目创建日期）必须随响应返回。 */
export const TEAM_FILM_COST_NOTICE = '成片条数与单条成本按项目创建日期（北京时间）归集该项目全周期模型成本，'
  + '不受模型/结果筛选影响；未导出项目的在途成本单独统计，不参与单条均价；创作画布与本地 Agent 不计入。';
