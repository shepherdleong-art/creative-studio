/**
 * 「项目成本」区块的客户端筛选/排序/展示纯逻辑（03 号票）。
 *
 * 接缝：`components/team/film-cost-display.ts` 的公开纯函数。面板只负责把
 * state 传进来，所以这里不渲染 React、不发请求，也不触碰服务端聚合。
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./typescript-extension-loader.mjs', import.meta.url);

const {
  FILM_COST_EXPORT_STATUS_OPTIONS,
  FILM_COST_SORT_OPTIONS,
  filmCostExportStatusLabel,
  filmCostTimeLabel,
  filterFilmCostProjects,
  orderFilmCostProjects,
  sortFilmCostProjects,
} = await import('../components/team/film-cost-display.ts');
// 流程标签与「已导出」判定只有一处实现：客户端从纯契约模块导入，不在展示层复制。
const { filmWorkflowLabel, isExportedProject } = await import('../lib/team-film-cost.ts');

/** 与服务端 `TeamFilmCostProject` 同形的固定装置。 */
function project(overrides: Record<string, unknown>) {
  return {
    projectId: 'p',
    projectName: '项目',
    workflowType: 'complex_product',
    productionType: 'AI种草',
    category: 'regular_ai_seeding',
    categoryLabel: '常规 · AI种草',
    projectDate: '2026-12-01',
    storeCode: '',
    productCode: '',
    productSubmodel: '',
    editorName: '',
    ownerDisplayName: '张三',
    deleted: false,
    exportedFilmCount: 0,
    chargedMinor: 0,
    averageFilmCostMinor: null,
    lastExportedAt: null,
    ...overrides,
  };
}

const projects = [
  project({ projectId: 'a', projectName: 'B店-秋季外套-AI种草', storeCode: 'B店', productCode: 'SP-1001', productSubmodel: 'M', exportedFilmCount: 3, chargedMinor: 90_000, averageFilmCostMinor: 30_000, projectDate: '2026-12-03' }),
  project({ projectId: 'b', projectName: 'D店-新品围巾-新品种草', storeCode: 'D店', productCode: 'SP-2002', category: 'regular_new_variety', categoryLabel: '常规 · 新品种草', productionType: '新品种草', exportedFilmCount: 1, chargedMinor: 50_000, averageFilmCostMinor: 50_000, projectDate: '2026-12-01' }),
  project({ projectId: 'c', projectName: '一键成片-露营灯', workflowType: 'one_click_film', category: 'one_click_film', categoryLabel: '一键成片', productionType: '', storeCode: 'K店', productCode: 'SP-3003', exportedFilmCount: 0, chargedMinor: 12_000, projectDate: '2026-12-02' }),
  project({ projectId: 'd', projectName: '历史项目-无类型', category: 'regular_other', categoryLabel: '常规 · 其他', productionType: '', exportedFilmCount: 0, chargedMinor: 1_500, projectDate: '2026-11-30', deleted: true }),
];

// ── 已导出判定与标签：0 条就是未导出，单条成本由面板显示 — ──────────────────
assert.equal(isExportedProject({ exportedFilmCount: 3 }), true);
assert.equal(isExportedProject({ exportedFilmCount: 0 }), false);
assert.equal(filmCostExportStatusLabel(true), '已导出');
assert.equal(filmCostExportStatusLabel(false), '未导出');
assert.deepEqual(
  FILM_COST_EXPORT_STATUS_OPTIONS.map((option: { value: string; label: string }) => `${option.value}:${option.label}`),
  // 工单 03 第 4 条：已导出选项必须写明它才是单条均价的参与者。
  ['exported:已导出（参与均价）', 'unexported:未导出', 'all:全部'],
);
assert.deepEqual(
  FILM_COST_SORT_OPTIONS.map((option: { value: string; label: string }) => `${option.value}:${option.label}`),
  ['totalCost:总成本', 'unitCost:单条成本', 'filmCount:成片条数', 'projectDate:项目日期'],
);

// 流程标签：一键成片 / 常规（历史缺列也算常规，不显示空串）
assert.equal(filmWorkflowLabel('one_click_film'), '一键成片');
assert.equal(filmWorkflowLabel('complex_product'), '常规');
assert.equal(filmWorkflowLabel(''), '常规');

// ── 筛选：导出状态 / 片型 / 关键词（项目名、店铺、型号） ────────────────────
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'exported', category: '', keyword: '' }).map((item: { projectId: string }) => item.projectId),
  ['a', 'b'],
);
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'unexported', category: '', keyword: '' }).map((item: { projectId: string }) => item.projectId),
  ['c', 'd'],
);
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'all', category: '', keyword: '' }).map((item: { projectId: string }) => item.projectId),
  ['a', 'b', 'c', 'd'],
);
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'all', category: 'one_click_film', keyword: '' }).map((item: { projectId: string }) => item.projectId),
  ['c'],
);
// 关键词大小写不敏感，且能命中项目名 / 店铺 / 型号 / 子型号
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'all', category: '', keyword: 'b店' }).map((item: { projectId: string }) => item.projectId),
  ['a'],
);
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'all', category: '', keyword: 'sp-2002' }).map((item: { projectId: string }) => item.projectId),
  ['b'],
);
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'all', category: '', keyword: '  M ' }).map((item: { projectId: string }) => item.projectId),
  ['a'],
);
assert.deepEqual(filterFilmCostProjects(projects, { status: 'all', category: '', keyword: '不存在的型号' }), []);
// 多个条件同时生效（未导出 + 兜底片型）
assert.deepEqual(
  filterFilmCostProjects(projects, { status: 'unexported', category: 'regular_other', keyword: '历史' }).map((item: { projectId: string }) => item.projectId),
  ['d'],
);

// ── 排序：总成本 / 单条成本 / 条数 / 项目日期，null 单条成本永远排最后 ──────
const ids = (rows: Array<{ projectId: string }>) => rows.map((item) => item.projectId);

assert.deepEqual(ids(sortFilmCostProjects(projects, 'totalCost', 'desc')), ['a', 'b', 'c', 'd']);
assert.deepEqual(ids(sortFilmCostProjects(projects, 'totalCost', 'asc')), ['d', 'c', 'b', 'a']);
assert.deepEqual(ids(sortFilmCostProjects(projects, 'filmCount', 'desc')), ['a', 'b', 'c', 'd']);
assert.deepEqual(ids(sortFilmCostProjects(projects, 'projectDate', 'asc')), ['d', 'b', 'c', 'a']);
// 未导出项目的单条成本是 null：升序降序都排在末尾，不能混进「最便宜」里
assert.deepEqual(ids(sortFilmCostProjects(projects, 'unitCost', 'desc')), ['b', 'a', 'c', 'd']);
assert.deepEqual(ids(sortFilmCostProjects(projects, 'unitCost', 'asc')), ['a', 'b', 'c', 'd']);
// 数值相同按 projectId 稳定兜底，保证同样数据每次渲染顺序一致
assert.deepEqual(
  ids(sortFilmCostProjects([projects[2], projects[3]], 'filmCount', 'asc')),
  ['c', 'd'],
);
// 不改动入参
assert.deepEqual(ids(projects), ['a', 'b', 'c', 'd']);

// ── 组合入口：先筛后排 ───────────────────────────────────────────────────
assert.deepEqual(
  ids(orderFilmCostProjects(projects, { status: 'all', category: '', keyword: '', sortKey: 'projectDate', direction: 'desc' })),
  ['a', 'c', 'b', 'd'],
);
assert.deepEqual(
  ids(orderFilmCostProjects(projects, { status: 'exported', category: '', keyword: '', sortKey: 'totalCost', direction: 'desc' })),
  ['a', 'b'],
);

// ── 最近导出时间：北京时间固定格式，空值/非法值显示 — ─────────────────────
assert.equal(filmCostTimeLabel(null), '—');
assert.equal(filmCostTimeLabel(''), '—');
assert.equal(filmCostTimeLabel('not-a-date'), '—');
// 2026-11-30T16:05:00Z → 北京时间 2026-12-01 00:05，钉住跨日换算
assert.equal(filmCostTimeLabel('2026-11-30T16:05:00.000Z'), '2026-12-01 00:05');

// ── 单条成本格式化：0 条 / 缺金额显示 —，绝不显示 ¥0.00 ────────────────────
// 入参是服务端算好的单条均价（分），本函数只负责格式化与「0 条 → —」。
const { unitCostLabel } = await import('../components/team/usage-display.ts');
assert.equal(unitCostLabel(10_000, 3), '¥100.00');
assert.equal(unitCostLabel(33_333, 3), '¥333.33');
assert.equal(unitCostLabel(0, 0), '—');
assert.equal(unitCostLabel(null, 5), '—');
assert.equal(unitCostLabel(undefined, 5), '—');
assert.equal(unitCostLabel(12_000, 0), '—');


console.log('PASS: 团队项目成本表客户端筛选、排序与格式化');
