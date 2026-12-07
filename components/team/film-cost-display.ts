/**
 * 团队成本看板「项目成本」区块的纯客户端逻辑（03 号票）。
 *
 * 服务端一次性返回完整项目成本表（不分页、不带视图筛选），导出状态、片型、
 * 关键词与排序全部在客户端派生——所以这里是**纯函数**：不发请求、不碰 React、
 * 不 import 服务端模块，Node 测试可直接 import，面板只负责把 state 传进来。
 *
 * 口径不在这里重算：成片条数、项目成本与单条均价一律来自服务端聚合，
 * 本文件只做筛选、排序与文案（避免前端与 CSV 各算一套）。
 */

import {
  formatShanghaiTimestamp,
  isExportedProject,
  type FilmCostProjectLike,
} from '@/lib/team-film-cost';

export type FilmCostExportFilter = 'exported' | 'unexported' | 'all';
export type FilmCostSortKey = 'totalCost' | 'unitCost' | 'filmCount' | 'projectDate';
export type FilmCostSortDirection = 'asc' | 'desc';

// 「已导出」判定与项目行结构都来自 `lib/team-film-cost.ts`（客户端可运行时 import
// 的纯契约），这里不再重复声明，避免服务端与前端各有一套判据。

export interface FilmCostFilterOptions {
  status: FilmCostExportFilter;
  /** 片型分类键（`''` = 全部）。选项来自响应里的 `categories`，不在这里写死。 */
  category: string;
  /** 关键词：项目名 / 店铺 / 型号 / 子型号，大小写与首尾空白都不敏感。 */
  keyword: string;
}

export interface FilmCostOrderOptions extends FilmCostFilterOptions {
  sortKey: FilmCostSortKey;
  direction: FilmCostSortDirection;
}

export const FILM_COST_EXPORT_STATUS_OPTIONS: ReadonlyArray<{ value: FilmCostExportFilter; label: string }> = [
  // 「已导出」才是参与单条均价的集合（工单 03 第 4 条），标签必须写出来。
  { value: 'exported', label: '已导出（参与均价）' },
  { value: 'unexported', label: '未导出' },
  { value: 'all', label: '全部' },
];

export const FILM_COST_SORT_OPTIONS: ReadonlyArray<{ value: FilmCostSortKey; label: string }> = [
  { value: 'totalCost', label: '总成本' },
  { value: 'unitCost', label: '单条成本' },
  { value: 'filmCount', label: '成片条数' },
  { value: 'projectDate', label: '项目日期' },
];

export function filmCostExportStatusLabel(exported: boolean): string {
  return exported ? '已导出' : '未导出';
}

/** 关键词搜索索引：项目名、店铺、型号、子型号；空值不产生假命中。 */
function searchIndex(project: FilmCostProjectLike): string {
  return [project.projectName, project.storeCode, project.productCode, project.productSubmodel]
    .map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : ''))
    .filter(Boolean)
    .join('\n');
}

export function filterFilmCostProjects<T extends FilmCostProjectLike>(
  projects: readonly T[],
  options: FilmCostFilterOptions,
): T[] {
  const keyword = options.keyword.trim().toLowerCase();
  return projects.filter((project) => {
    if (options.status === 'exported' && !isExportedProject(project)) return false;
    if (options.status === 'unexported' && isExportedProject(project)) return false;
    if (options.category && project.category !== options.category) return false;
    if (keyword && !searchIndex(project).includes(keyword)) return false;
    return true;
  });
}

/** 排序值；单条成本在 0 条项目上是 null，必须单独处理（不能当成 0 元）。 */
function sortValue(project: FilmCostProjectLike, key: FilmCostSortKey): number | string | null {
  switch (key) {
    case 'totalCost': return project.chargedMinor;
    case 'filmCount': return project.exportedFilmCount;
    case 'unitCost': return project.averageFilmCostMinor;
    case 'projectDate': return project.projectDate;
  }
}

export function sortFilmCostProjects<T extends FilmCostProjectLike>(
  projects: readonly T[],
  key: FilmCostSortKey,
  direction: FilmCostSortDirection,
): T[] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...projects].sort((left, right) => {
    const a = sortValue(left, key);
    const b = sortValue(right, key);
    // 单条成本为空（未导出）永远排在最后，不随升降序翻到「最便宜」的位置。
    if (a === null && b === null) return left.projectId.localeCompare(right.projectId);
    if (a === null) return 1;
    if (b === null) return -1;
    if (a === b) return left.projectId.localeCompare(right.projectId);
    return (a < b ? -1 : 1) * factor;
  });
}

/** 面板一行调用：先按导出状态/片型/关键词筛选，再按当前字段排序。 */
export function orderFilmCostProjects<T extends FilmCostProjectLike>(
  projects: readonly T[],
  options: FilmCostOrderOptions,
): T[] {
  return sortFilmCostProjects(
    filterFilmCostProjects(projects, options),
    options.sortKey,
    options.direction,
  );
}

/**
 * 最近导出时间：北京时间 `YYYY-MM-DD HH:mm`。未导出/非法值显示 `—`，
 * 不用 `new Date('')` 之类的隐式兜底（会显示 1970 年）。时区换算复用
 * `formatShanghaiTimestamp`，与 CSV 的秒级时间同源。
 */
export function filmCostTimeLabel(value: string | null | undefined): string {
  const stamp = formatShanghaiTimestamp(value);
  return stamp ? stamp.slice(0, 16) : '—';
}
