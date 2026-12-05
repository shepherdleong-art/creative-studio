'use client';

import { Fragment, useEffect, useMemo, useState, type PointerEvent } from 'react';
import { addUsageDays, usagePresetRange, USAGE_DATE_PRESETS, type UsageDatePreset } from '@/lib/usage-date-range';
import { BILLING_MODEL_PRICES, DEEPSEEK_FLASH_USAGE_MODEL_KEY } from '@/lib/usage-pricing';
import { QINIU_KLING_4_PROVIDER_ID } from '@/lib/company-qiniu-kling-4';
import { COMPANY_SEEDREAM_55 } from '@/lib/company-seedream-image';
import type { CoreUsageCategory, CoreUsageModelKey } from '@/lib/usage-pricing';
import { EmptyState, GroupHeading, ToolbarButton } from '@/components/ui/Appearance';
import type {
  UsageDashboardResult,
  UsageRecord,
  UsageRecordsResult,
} from '@/lib/usage-query';

const MODEL_KEYS: readonly CoreUsageModelKey[] = [
  DEEPSEEK_FLASH_USAGE_MODEL_KEY,
  ...BILLING_MODEL_PRICES.filter((entry) => entry.key !== 'company-gpt-5-6-luna').map((entry) => entry.key),
  'company-image2-medium',
  'company-qiniuyun-gpt-image-2-medium',
  'company-kling-3-0',
  'company-qiniuyun-kling-3-0',
  'company-seedance-fast',
  'company-seedance-2-5',
  'company-gpt-5-6-luna',
  'doubao-seed-tts-2',
];

const MODEL_LABELS: Record<CoreUsageModelKey, string> = {
  [DEEPSEEK_FLASH_USAGE_MODEL_KEY]: 'DeepSeek V4.1 Flash',
  [COMPANY_SEEDREAM_55.id]: 'Seedream 5.5',
  [QINIU_KLING_4_PROVIDER_ID]: '七牛可灵 4.0',
  'company-minimax-h3': 'minimax-h3',
  'company-wan-3-0': 'wan-3.0',
  'company-seedream-5-0-pro': 'doubao-seedream-5-0-pro-image',
  'company-nano-banana-3-0': 'nano-banana-3.0',
  'company-nano-banana-3-1': 'nano-banana-3.1',
  'company-kling-2-5': 'kling-2.5',
  'company-seedance-2-0': 'Seedance 2.0',

  'company-image2-medium': 'image2-medium',
  'company-qiniuyun-gpt-image-2-medium': 'qiniuyun/gpt-image-2-medium',
  'company-qiniuyun-gpt-image-2-6-flare': '七牛 Image 2.6 Flare',
  'company-qiniuyun-gpt-image-2-6-sunburst': '七牛 Image 2.6 Sunburst',
  'company-kling-3-0': 'kling-3.0',
  'company-qiniuyun-kling-3-0': 'qiniuyun/kling-3.0',
  'company-seedance-fast': 'Seedance 2.0 Fast',
  'company-seedance-2-5': 'Seedance 2.5',
  'company-gpt-5-6-luna': 'GPT-5-6-Luna-Standard',
  'doubao-seed-tts-2': 'seed-tts-2.0',
};

const MODEL_COLORS: Record<CoreUsageModelKey, string> = {
  [DEEPSEEK_FLASH_USAGE_MODEL_KEY]: 'var(--color-review-7)',
  [COMPANY_SEEDREAM_55.id]: 'var(--color-review-2)',
  [QINIU_KLING_4_PROVIDER_ID]: 'var(--color-review-5)',
  'company-minimax-h3': 'var(--color-run)',
  'company-wan-3-0': 'var(--color-dot-warn)',
  'company-seedream-5-0-pro': 'var(--color-accent)',
  'company-nano-banana-3-0': 'var(--color-ink-secondary)',
  'company-nano-banana-3-1': 'var(--color-ink-tertiary)',
  'company-kling-2-5': 'var(--color-accent)',
  'company-seedance-2-0': 'var(--color-ink-tertiary)',

  // 14 号票：序列色一律引用令牌，深色随主题自动提亮（原来写死 #0071e3 等浅色值）。
  'company-image2-medium': 'var(--color-accent)',
  'company-qiniuyun-gpt-image-2-medium': 'var(--color-dot-run)',
  'company-qiniuyun-gpt-image-2-6-flare': 'var(--color-review-4)',
  'company-qiniuyun-gpt-image-2-6-sunburst': 'var(--color-review-6)',
  'company-kling-3-0': 'var(--color-check)',
  'company-qiniuyun-kling-3-0': 'var(--color-check-tint)',
  'company-seedance-fast': 'var(--color-ok)',
  'company-seedance-2-5': 'var(--color-dot-ok)',
  'company-gpt-5-6-luna': 'var(--color-warn)',
  'doubao-seed-tts-2': 'var(--color-fail)',
};

const CATEGORY_LABELS: Record<CoreUsageCategory, string> = {
  image: '图片',
  video: '视频',
  llm_text: '文本模型',
  llm_vision: '视觉模型',
  tts: '语音',
};

const NUMBER_FORMAT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const INTEGER_FORMAT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const YUAN_FORMAT = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 });

type UsageFilters = {
  from: string;
  to: string;
  coreModelKey: string;
  category: string;
};

type RequestError = Error & { status?: number };

function initialFilters(): UsageFilters {
  return { ...usagePresetRange('today'), coreModelKey: '', category: '' };
}

function buildQuery(filters: UsageFilters, page: number): string {
  const params = new URLSearchParams();
  if (filters.from) params.set('from', filters.from);
  // The UI's end date is inclusive; the API uses [from, to).
  if (filters.to) params.set('to', addUsageDays(filters.to, 1));
  if (filters.coreModelKey) params.set('coreModelKey', filters.coreModelKey);
  if (filters.category) params.set('category', filters.category);
  params.set('page', String(page));
  params.set('pageSize', '12');
  return params.toString();
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  const body = await response.json().catch(() => ({})) as { message?: string; error?: string };
  if (!response.ok) {
    const error = new Error(body.message || body.error || `请求失败（${response.status}）`) as RequestError;
    error.status = response.status;
    throw error;
  }
  return body as T;
}

function formatYuan(costMicros: number): string {
  return `¥${YUAN_FORMAT.format(Number(costMicros || 0) / 1_000_000)}`;
}

function formatQuantity(quantity: number, unit: string): string {
  return `${NUMBER_FORMAT.format(Number(quantity || 0))} ${unit || '单位'}`;
}

function formatTime(value: string): string {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) return value;
  return timestamp.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function numericDetailValue(detail: Record<string, unknown>, names: string[]): number | undefined {
  for (const name of names) {
    const value = detail[name];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function tokenBreakdown(record: UsageRecord): {
  input?: number;
  output?: number;
  cached?: number;
  estimated: boolean;
} | null {
  if (record.category !== 'llm_text' && record.category !== 'llm_vision') return null;
  const detail = record.detail || {};
  const components = Array.isArray(detail.priceComponents) ? detail.priceComponents : [];
  const componentValue = (keys: string[]): number | undefined => {
    for (const component of components) {
      if (!component || typeof component !== 'object') continue;
      const row = component as Record<string, unknown>;
      if (typeof row.key === 'string' && keys.includes(row.key)) {
        const value = row.quantity ?? row.tokens ?? row.amount;
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      }
    }
    return undefined;
  };
  const input = numericDetailValue(detail, ['uncachedInputTokens', 'inputTokens', 'promptTokens', 'input_token'])
    ?? componentValue(['input_token']);
  const output = numericDetailValue(detail, ['outputTokens', 'completionTokens', 'output_token'])
    ?? componentValue(['output_token']);
  const cached = numericDetailValue(detail, ['cachedReadTokens', 'cachedTokens', 'cached_input_token'])
    ?? componentValue(['cached_input_token']);
  if (input === undefined && output === undefined && cached === undefined && detail.estimated === undefined) return null;
  return {
    input,
    output,
    cached,
    estimated: detail.estimated === true,
  };
}

function TrendChart({ trend }: { trend: UsageDashboardResult['trend'] }) {
  const [hover, setHover] = useState<{ index: number; model: CoreUsageModelKey } | null>(null);
  const width = 900;
  const height = 260;
  const padding = { top: 18, right: 18, bottom: 34, left: 58 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const maximum = Math.max(
    1,
    ...trend.flatMap((point) => MODEL_KEYS.map((key) => Number(point.costByModel[key] || 0))),
  );
  const hasData = trend.some((point) => point.totalCostMicros > 0);
  const xFor = (index: number) => padding.left + (trend.length <= 1 ? 0 : index / (trend.length - 1)) * plotWidth;
  const yFor = (value: number) => padding.top + plotHeight - (Math.max(0, value) / maximum) * plotHeight;
  const activeModels = MODEL_KEYS.filter((key) => trend.some((point) => point.costByModel[key] > 0));
  const hoveredPoint = hover ? trend[hover.index] : undefined;
  const inspectPoint = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width * width;
    const y = (event.clientY - bounds.top) / bounds.height * height;
    if (x < padding.left || x > width - padding.right || y < padding.top || y > height - padding.bottom || !activeModels.length) {
      setHover(null);
      return;
    }
    const position = (x - padding.left) / plotWidth * (trend.length - 1);
    const left = Math.floor(position);
    const right = Math.min(trend.length - 1, left + 1);
    // Compare against each actual line segment, including between daily points.
    const closest = activeModels.reduce((best, model) => {
      const value = (trend[left].costByModel[model] || 0) * (1 - (position - left))
        + (trend[right].costByModel[model] || 0) * (position - left);
      const distance = Math.abs(yFor(value) - y);
      return distance < best.distance ? { model, distance } : best;
    }, { model: activeModels[0], distance: Infinity });
    setHover({ index: Math.round(position), model: closest.model });
  };

  return (
    <div className="relative">
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${width} ${height}`} className="h-auto min-w-[620px] w-full" role="img" aria-label="近 30 天多模型消耗趋势"
          onPointerMove={inspectPoint} onPointerLeave={() => setHover(null)} onPointerCancel={() => setHover(null)}>
          <line x1={padding.left} x2={width - padding.right} y1={padding.top + plotHeight} y2={padding.top + plotHeight} stroke="currentColor" className="text-hairline" />
          <line x1={padding.left} x2={padding.left} y1={padding.top} y2={padding.top + plotHeight} stroke="currentColor" className="text-hairline" />
          <text x={padding.left - 8} y={padding.top + 4} textAnchor="end" className="fill-ink-tertiary text-[11px]">{formatYuan(maximum)}</text>
          <text x={padding.left - 8} y={padding.top + plotHeight + 4} textAnchor="end" className="fill-ink-tertiary text-[11px]">¥0</text>          {trend.length > 0 && (
            <>
              <text x={xFor(0)} y={height - 9} className="fill-ink-tertiary text-[11px]">{trend[0].date.slice(5)}</text>
              <text x={xFor(trend.length - 1)} y={height - 9} textAnchor="end" className="fill-ink-tertiary text-[11px]">{trend[trend.length - 1].date.slice(5)}</text>
            </>
          )}
          {MODEL_KEYS.map((key) => {
            const values = trend.map((point) => Number(point.costByModel[key] || 0));
            if (!values.some((value) => value > 0)) return null;
            return (
              <polyline
                key={key}
                fill="none"
                stroke={MODEL_COLORS[key]}
                strokeWidth="3"
                opacity={hover && hover.model !== key ? 0.3 : 1}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={values.map((value, index) => `${xFor(index)},${yFor(value)}`).join(' ')}
              />
            );
          })}
          {hover && hoveredPoint && <g pointerEvents="none">
            <line x1={xFor(hover.index)} x2={xFor(hover.index)} y1={padding.top} y2={padding.top + plotHeight} stroke="currentColor" strokeDasharray="4 4" className="text-ink-tertiary" />
            <circle cx={xFor(hover.index)} cy={yFor(hoveredPoint.costByModel[hover.model] || 0)} r="5" fill={MODEL_COLORS[hover.model]} stroke="var(--color-surface)" strokeWidth="2" />
          </g>}
          {!hasData && <text x={width / 2} y={height / 2} textAnchor="middle" className="fill-ink-tertiary text-sm">近 30 天暂无消耗记录</text>}
        </svg>
      </div>
      {hover && hoveredPoint && <div role="tooltip" className="pointer-events-none absolute top-2 z-10 max-w-[min(20rem,calc(100%_-_1rem))] rounded-[11px] border border-hairline bg-surface px-4 py-3 text-[13px] shadow-lg"
        style={hover.index < trend.length / 2 ? { right: 8 } : { left: 8 }}>
        <p className="text-[12px] text-ink-tertiary">{hoveredPoint.date}</p>
        <p className="mt-1 break-words font-medium text-ink">{MODEL_LABELS[hover.model]}</p>
        <p className="tnum mt-1 font-semibold text-ink">{formatYuan(hoveredPoint.costByModel[hover.model] || 0)}</p>
      </div>}
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-[12px] text-ink-secondary">
        {MODEL_KEYS.map((key) => (
          <button type="button" key={key} className="inline-flex items-center gap-1.5 rounded text-left focus-visible:outline-2 focus-visible:outline-accent"
            aria-label={`查看 ${MODEL_LABELS[key]} 每日消耗`}
            onPointerEnter={() => setHover({ index: hover?.index ?? Math.max(0, trend.length - 1), model: key })}
            onPointerLeave={() => setHover(null)}
            onFocus={() => setHover({ index: Math.max(0, trend.length - 1), model: key })}
            onBlur={() => setHover(null)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setHover(null);
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              setHover({ index: Math.min(trend.length - 1, Math.max(0, (hover?.index ?? trend.length - 1) + (event.key === 'ArrowLeft' ? -1 : 1))), model: key });
            }}>
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: MODEL_COLORS[key] }} />
            {MODEL_LABELS[key]}
          </button>
        ))}
      </div>
    </div>
  );
}

function PeriodCard({ label, costMicros }: { label: string; costMicros: number }) {
  return (
    <div className="card p-5">
      <p className="text-[12px] text-ink-secondary">{label}</p>
      <p className="tnum mt-1.5 text-[22px] font-semibold tracking-tight text-ink">{formatYuan(costMicros)}</p>
      <p className="mt-1 text-[12px] text-ink-tertiary">固定核心模型预估</p>
    </div>
  );
}

function RecordsPagination({ page, totalPages, loading, onPage }: {
  page: number; totalPages: number; loading: boolean; onPage: (page: number) => void;
}) {
  const [target, setTarget] = useState(String(page));
  return <nav aria-label="调用流水分页" className="mt-5 flex flex-wrap items-center justify-between gap-3 text-[13px]">
    <ToolbarButton onClick={() => onPage(page - 1)} disabled={loading || page <= 1}>上一页</ToolbarButton>
    <div className="flex flex-wrap items-center justify-center gap-3">
      <span className="tnum text-[12px] text-ink-tertiary" aria-live="polite">第 {page} / {totalPages} 页</span>
      <form className="flex items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        const next = Number(target);
        if (!loading && Number.isInteger(next) && next >= 1 && next <= totalPages) onPage(next);
      }}>
        <label className="flex items-center gap-2 whitespace-nowrap text-[12px] text-ink-secondary">跳至
          <input aria-label="跳转页码" type="number" min={1} max={totalPages} step={1} required value={target}
            disabled={loading} onChange={(event) => setTarget(event.target.value)} className="input-field" style={{ width: '5rem' }} />页
        </label>
        <ToolbarButton type="submit" disabled={loading}>跳转</ToolbarButton>
      </form>
    </div>
    <ToolbarButton onClick={() => onPage(page + 1)} disabled={loading || page >= totalPages}>下一页</ToolbarButton>
  </nav>;
}

function RecordsTable({ records, expanded, onToggle }: {
  records: UsageRecordsResult;
  expanded: Set<string>;
  onToggle: (id: string) => void;
}) {
  if (records.items.length === 0) {
    return <EmptyState icon="table" title="当前筛选没有调用记录" description="换个日期范围或清空模型筛选再试。" />;
  }
  return (
    <div className="overflow-x-auto">
      <table className="data-table min-w-[760px]">
        <thead>
          <tr>
            <th>时间</th>
            <th>模型 / 类别</th>
            <th>原生用量</th>
            <th className="num">金额</th>
            <th className="w-10" />
          </tr>
        </thead>
        <tbody>
          {records.items.map((record) => {
            const breakdown = tokenBreakdown(record);
            const isExpanded = expanded.has(record.id);
            return (
              <Fragment key={record.id}>
                <tr key={record.id} className="align-top">
                  <td className="tnum whitespace-nowrap text-ink-secondary">{formatTime(record.createdAt)}</td>
                  <td>
                    <div className="font-medium text-ink">{record.model || MODEL_LABELS[record.coreModelKey]}</div>
                    <div className="mt-1 text-[12px] text-ink-tertiary">{CATEGORY_LABELS[record.category]} · {record.providerName || record.providerId}</div>
                  </td>
                  <td className="tnum text-ink-secondary">{formatQuantity(record.quantity, record.unit)}<span className="ml-2 text-[12px] text-ink-tertiary">{INTEGER_FORMAT.format(record.callCount)} 次</span></td>
                  <td className="num font-medium text-ink">{formatYuan(record.costMicros)}</td>
                  <td className="text-right">
                    {breakdown && (
                      <button type="button" onClick={() => onToggle(record.id)} className="text-[12px] text-accent hover:underline" aria-expanded={isExpanded}>
                        {isExpanded ? '收起' : '明细'}
                      </button>
                    )}
                  </td>
                </tr>
                {breakdown && isExpanded && (
                  <tr key={`${record.id}-detail`} className="bg-group">
                    <td colSpan={5} className="text-[12px] text-ink-secondary">
                      <div className="flex flex-wrap gap-x-5 gap-y-2">
                        <span>input_token：{NUMBER_FORMAT.format(breakdown.input || 0)}</span>
                        <span>output_token：{NUMBER_FORMAT.format(breakdown.output || 0)}</span>
                        <span>cached_input_token：{NUMBER_FORMAT.format(breakdown.cached || 0)}</span>
                        <span>预估：{breakdown.estimated ? '是' : '否'}</span>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function UsageDashboard() {
  const [filters, setFilters] = useState<UsageFilters>(initialFilters);
  const [datePreset, setDatePreset] = useState<UsageDatePreset | 'custom'>('today');
  const [page, setPage] = useState(1);
  const [dashboard, setDashboard] = useState<UsageDashboardResult | null>(null);
  const [records, setRecords] = useState<UsageRecordsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<RequestError | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [reloadNonce, setReloadNonce] = useState(0);
  const query = useMemo(() => buildQuery(filters, page), [filters, page]);

  useEffect(() => {
    const controller = new AbortController();
    // The request lifecycle is external state synchronization; reset these
    // flags before subscribing to the two API responses.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    setError(null);
    Promise.all([
      fetchJson<UsageDashboardResult>(`/api/usage?${query}`, controller.signal),
      fetchJson<UsageRecordsResult>(`/api/usage/records?${query}`, controller.signal),
    ]).then(([nextDashboard, nextRecords]) => {
      if (controller.signal.aborted) return;
      setDashboard(nextDashboard);
      setRecords(nextRecords);
      setExpanded(new Set());
    }).catch((reason: unknown) => {
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      setError(reason instanceof Error ? reason as RequestError : new Error('消耗统计加载失败'));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [query, reloadNonce]);

  const updateFilter = (key: keyof UsageFilters, value: string) => {
    setPage(1);
    if (key === 'from' || key === 'to') setDatePreset('custom');
    setFilters((current) => ({ ...current, [key]: value }));
  };

  const selectDatePreset = (preset: UsageDatePreset) => {
    setDatePreset(preset);
    setPage(1);
    setFilters((current) => ({ ...current, ...usagePresetRange(preset) }));
  };

  const hasEmptyDashboard = dashboard && dashboard.models.length === 0 && dashboard.totals.callCount === 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[12px] font-medium uppercase tracking-[0.08em] text-accent">Usage</p>
          <h1 className="mt-1 text-[1.6rem] font-semibold tracking-[-0.03em] text-ink">消耗</h1>
          <p className="mt-1.5 max-w-2xl text-[13px] leading-6 text-ink-secondary">固定核心模型的本地用量汇总、趋势与调用流水。</p>
        </div>
        <p className="max-w-md rounded-[11px] border border-hairline bg-group px-3 py-2 text-[12px] leading-5 text-ink-secondary">仅统计已接入模型的本地调用，非上游真实账单。2026-09-29 账单均价：图片按张、视频按 5 秒折算、文本模型按次估算；历史记录保留原价。</p>
      </div>

      <div className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="日期快捷范围">
          {USAGE_DATE_PRESETS.map((preset) => <button type="button" key={preset.key} aria-pressed={datePreset === preset.key}
            onClick={() => selectDatePreset(preset.key)} className={`cap${datePreset === preset.key ? ' cap-primary' : ''}`}>
            {preset.label}
          </button>)}
          <span className="ml-1 text-[12px] text-ink-tertiary">{datePreset === 'custom' ? '自定义日期' : '也可选择自定义日期'}</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-[12px] text-ink-secondary">开始日期
          <input type="date" value={filters.from} max={filters.to || undefined} onChange={(event) => updateFilter('from', event.target.value)} className="input-field mt-1" />
        </label>
        <label className="text-[12px] text-ink-secondary">结束日期（含）
          <input type="date" value={filters.to} min={filters.from || undefined} onChange={(event) => updateFilter('to', event.target.value)} className="input-field mt-1" />
        </label>
        <label className="text-[12px] text-ink-secondary">模型
          <select value={filters.coreModelKey} onChange={(event) => updateFilter('coreModelKey', event.target.value)} className="input-field mt-1">
            <option value="">全部核心模型</option>
            {MODEL_KEYS.map((key) => <option key={key} value={key}>{MODEL_LABELS[key]}</option>)}
          </select>
        </label>
        <label className="text-[12px] text-ink-secondary">类别
          <select value={filters.category} onChange={(event) => updateFilter('category', event.target.value)} className="input-field mt-1">
            <option value="">全部类别</option>
            {(Object.keys(CATEGORY_LABELS) as CoreUsageCategory[]).map((category) => <option key={category} value={category}>{CATEGORY_LABELS[category]}</option>)}
          </select>
        </label>
        </div>
      </div>

      {loading && !dashboard ? (
        <div className="card flex items-center justify-center gap-3 py-16 text-[13px] text-ink-tertiary"><span className="h-5 w-5 animate-spin rounded-full border-2 border-accent border-t-transparent" />加载消耗数据…</div>
      ) : error ? (
        <div className="card border-fail/25 bg-fail-tint px-5 py-10 text-center">
          <p className="text-[13px] font-medium text-fail">{error.status === 503 ? '消耗统计暂不可用' : '消耗数据加载失败'}</p>
          <p className="mt-1.5 text-[13px] text-ink-secondary">{error.message}</p>
          <button type="button" onClick={() => setReloadNonce((current) => current + 1)} className="cap mt-4">重新加载</button>
        </div>
      ) : dashboard && records ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <PeriodCard label="今日" costMicros={dashboard.periodTotals.todayCostMicros} />
            <PeriodCard label="本周" costMicros={dashboard.periodTotals.weekCostMicros} />
            <PeriodCard label="本月" costMicros={dashboard.periodTotals.monthCostMicros} />
          </div>

          <section className="card p-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div><h2 className="text-[15px] font-semibold text-ink">模型消耗排行</h2><p className="mt-1 text-[12px] text-ink-tertiary">按当前日期与筛选范围汇总</p></div>
              <p className="tnum text-[12px] text-ink-tertiary">总计 {formatYuan(dashboard.totals.costMicros)} · {INTEGER_FORMAT.format(dashboard.totals.callCount)} 次</p>
            </div>
            {dashboard.models.length === 0 ? <EmptyState icon="table" title="当前范围暂无模型消耗" description="调整日期或清空筛选后再看。" /> : <div className="mt-4 overflow-x-auto"><table className="data-table min-w-[680px]"><thead><tr><th>模型</th><th>类别</th><th>调用次数</th><th>原生用量</th><th className="num">金额</th><th className="num">占比</th></tr></thead><tbody>{dashboard.models.map((model) => <tr key={`${model.coreModelKey}-${model.unit}`}><td className="font-medium text-ink">{model.model || MODEL_LABELS[model.coreModelKey]}</td><td className="text-ink-secondary">{model.categories.map((category) => CATEGORY_LABELS[category]).join('、')}</td><td className="tnum text-ink-secondary">{INTEGER_FORMAT.format(model.callCount)}</td><td className="tnum text-ink-secondary">{formatQuantity(model.quantity, model.unit)}</td><td className="num font-medium text-ink">{formatYuan(model.costMicros)}</td><td className="num"><div className="flex items-center justify-end gap-2"><span className="text-[12px] text-ink-secondary">{model.percentage.toFixed(2)}%</span><span className="h-1.5 w-20 overflow-hidden rounded-full" style={{ background: 'var(--color-track)' }}><span className="block h-full rounded-full" style={{ width: `${Math.min(100, Math.max(0, model.percentage))}%`, background: 'var(--color-accent)' }} /></span></div></td></tr>)}</tbody></table></div>}
          </section>

          <section className="card p-5">
            <div><h2 className="text-[15px] font-semibold text-ink">近 30 天</h2><p className="mt-1 text-[12px] text-ink-tertiary">按模型查看每日固定价格预估 · 悬浮曲线查看日期、模型和金额；聚焦图例后可用左右键切换日期</p></div>
            <div className="mt-4"><TrendChart key={query} trend={dashboard.trend} /></div>
          </section>

          <section className="card p-5">
            <div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className="text-[15px] font-semibold text-ink">调用流水</h2><p className="mt-1 text-[12px] text-ink-tertiary">按时间倒序，金额均为人民币展示值</p></div><p className="tnum text-[12px] text-ink-tertiary">共 {records.total} 条</p></div>
            <div className="mt-4"><RecordsTable records={records} expanded={expanded} onToggle={(id) => setExpanded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; })} /></div>
            {records.totalPages > 1 && <RecordsPagination key={`${records.page}-${records.totalPages}`} page={records.page} totalPages={records.totalPages} loading={loading} onPage={setPage} />}
          </section>

          {hasEmptyDashboard && <p className="text-center text-[13px] text-ink-tertiary">当前范围没有固定核心模型记录，可调整日期后重试。</p>}
          {dashboard.unresolvedCount > 0 && <p className="flex items-center gap-2 text-[12px] text-ink-tertiary"><GroupHeading>未确认</GroupHeading>有 {dashboard.unresolvedCount} 条调用无法确认，未计入金额。</p>}
        </>
      ) : null}
    </div>
  );
}
