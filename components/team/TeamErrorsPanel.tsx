'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { teamError, teamWrite } from './client';
import PageToolbar from './PageToolbar';
import ResolveErrorButton from './ResolveErrorButton';
import { useTeamView } from './TeamViewContext';
import {
  EmptyState,
  GroupList,
  GroupRow,
  StatusDot,
  Tag,
  ToolbarButton,
} from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import type {
  ClientUiClassification,
  ClientUiEntry,
  ClientUiExceptionType,
  ClientUiFingerprintVersion,
  ClientUiOperation,
  ClientUiSummaryCode,
  TeamErrorSimilarStats,
} from '@/lib/team-service/client-ui-diagnostic-contract';
import type { WorkspaceRole } from '@/lib/workspace-navigation';

type ErrorItem = {
  errorId: string;
  actorUserId: string;
  employeeId?: string;
  actorDisplayName?: string;
  module: string;
  taskId: string | null;
  operationId: string | null;
  attemptId: string | null;
  transferId: string | null;
  phase: string | null;
  scope: { resourceType: string; resourceId: string } | null;
  scopeName: string | null;
  stage: string;
  code: string;
  statusCode: number | null;
  safeMessage: string;
  actionHint: string;
  origin: 'server' | 'server_api' | 'worker' | 'client';
  outcome: 'final' | 'recovered';
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  eventKey: string | null;
  model: string | null;
  taskHref: string | null;
  taskAssociation: 'verified' | 'unknown';
  impactLabel: '已关联生产任务' | '生产影响未知';
  clientEntry: ClientUiEntry | null;
  clientEntryLabel: string | null;
  capturedAt: string | null;
  receivedAt: string;
  route: string | null;
  pageLabel: string | null;
  operation: ClientUiOperation | null;
  operationLabel: string | null;
  exceptionType: ClientUiExceptionType | null;
  exceptionTypeLabel: string | null;
  summaryCode: ClientUiSummaryCode | null;
  summary: string | null;
  messageFingerprint: string | null;
  fingerprintVersion: ClientUiFingerprintVersion | null;
  sourceLocation: { file: string; line: number; column: number } | null;
  classification: ClientUiClassification;
  similarStats: TeamErrorSimilarStats | null;
  clientVersion: string | null;
  serverReleaseId: string | null;
  configVersion: string | null;
  createdAt: string;
};

type CopyFallback = {
  text: string;
};

const STAGE_LABELS: Record<string, string> = {
  upload: '上传', remote_submit: '生成提交', remote_poll: '远端结果查询', download: '结果下载',
  local_media: '媒体处理', storage: '结果保存', server_api: '业务接口',
  client_update: '客户端更新', client_ui: '客户端界面', server_release: '服务端发布', server_config: '服务端配置',
};
const ORIGIN_LABELS = { server: '服务端自动捕获', server_api: '接口自动捕获', worker: '任务自动捕获', client: '客户端自动上报' };
const CLASSIFICATION_LABELS: Record<ClientUiClassification, string> = {
  classified: '可归类',
  insufficient_info: '信息不足，无法归类',
  not_applicable: '不适用',
};

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '—';
  return new Date(parsed).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
}

function versionText(value: string | null, missing = '未知'): string {
  return value && value !== 'unknown' ? value : missing;
}

function clientSummary(item: ErrorItem): string {
  if (item.stage !== 'client_ui') return item.safeMessage;
  if (item.classification === 'insufficient_info') return '信息不足，无法归类';
  return item.summary ?? item.safeMessage;
}

function clientPath(item: ErrorItem): string {
  return [item.clientEntryLabel, item.pageLabel, item.operationLabel]
    .filter((value): value is string => Boolean(value))
    .join(' · ') || '客户端界面信息未采集';
}

function technicalValue(value: string | null | undefined, missing = '旧版未采集'): string {
  return value?.trim() || missing;
}

function hasCaptureEraFields(item: ErrorItem): boolean {
  return Boolean(
    item.clientEntry
    || item.capturedAt
    || item.route
    || item.operation
    || item.exceptionType
    || item.summaryCode
    || item.messageFingerprint
    || item.fingerprintVersion
    || item.sourceLocation,
  );
}

function missingCaptureLabel(item: ErrorItem): string {
  return hasCaptureEraFields(item) ? '未采集' : '旧版未采集';
}

function diagnosticHref(item: ErrorItem): string {
  const params = new URLSearchParams();
  if (item.similarStats?.windowEnd) params.set('at', item.similarStats.windowEnd);
  const query = params.toString();
  return `/api/team/errors/${encodeURIComponent(item.errorId)}/diagnostics${query ? `?${query}` : ''}`;
}

function SimilarStats({ stats }: { stats: TeamErrorSimilarStats }) {
  const insufficient = stats.status === 'insufficient_info';
  return (
    <section
      data-testid="error-similar-stats"
      className="mt-3 min-w-0 rounded-[var(--radius-control)] border border-hairline bg-surface-subtle p-3 text-[12px] text-ink-secondary"
    >
      <p className="tnum font-medium text-ink">
        {insufficient
          ? '信息不足，无法归类'
          : `近 7 天同类上报 ${stats.reportCount} 次，涉及 ${stats.accountCount} 人`}
      </p>
      <p className="tnum mt-1">
        {insufficient
          ? '上报次数：— · 涉及账号：—'
          : `上报次数：${stats.reportCount} · 涉及账号：${stats.accountCount}`}
      </p>
      <p className="mt-1">{stats.summary}</p>
      <p data-testid="error-similar-window" className="tnum mt-1 break-words text-ink-tertiary">
        统计窗口：{formatTime(stats.windowStart)} 至 {formatTime(stats.windowEnd)}
        （查询时点：{formatTime(stats.windowEnd)}）
      </p>
      <p className="tnum mt-1 text-ink-tertiary">
        最近收到：{stats.latestReceivedAt ? formatTime(stats.latestReceivedAt) : '窗口内暂无记录'}
      </p>
    </section>
  );
}

/**
 * 出错的任务（团队版）。默认列表保持摘要级信息，客户端诊断与构建定位信息
 * 收在技术详情里；管理员同类统计直接使用服务端授权投影，不在浏览器推算。
 */
export default function TeamErrorsPanel({ role }: { role: WorkspaceRole }) {
  const searchParams = useSearchParams();
  const view = useTeamView();
  const [items, setItems] = useState<ErrorItem[]>([]);
  const [errorId, setErrorId] = useState(() => searchParams.get('errorId') ?? '');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copying, setCopying] = useState('');
  const [copyFallback, setCopyFallback] = useState<CopyFallback | null>(null);
  const [loading, setLoading] = useState(true);
  const [resolvingAll, setResolvingAll] = useState(false);
  const unresolved = items.filter((item) => !item.resolvedAt && item.outcome !== 'recovered');

  const refresh = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const params = errorId.trim() ? `?errorId=${encodeURIComponent(errorId.trim())}` : '';
      const response = await fetch(`/api/team/errors${params}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error(await teamError(response, '错误中心读取失败'));
      const body = await response.json() as { items: ErrorItem[] };
      setItems(body.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '错误中心读取失败');
    } finally {
      setLoading(false);
    }
  }, [errorId]);
  useEffect(() => { void Promise.resolve().then(refresh); }, [refresh]);

  async function loadDiagnostic(item: ErrorItem): Promise<Record<string, unknown>> {
    const response = await fetch(
      diagnosticHref(item),
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!response.ok) throw new Error(await teamError(response, '诊断信息读取失败'));
    return await response.json() as Record<string, unknown>;
  }

  async function copyDetails(item: ErrorItem) {
    if (copying) return;
    setCopying(item.errorId);
    setError('');
    try {
      const text = JSON.stringify(await loadDiagnostic(item), null, 2);
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(text);
        setNotice('已复制脱敏排查信息。');
        setCopyFallback(null);
      } catch {
        setCopyFallback({ text });
        setNotice('浏览器拒绝写入剪贴板，已打开可手动选择的完整排查信息。');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '诊断信息读取失败');
    } finally {
      setCopying('');
    }
  }

  async function resolveAll() {
    if (!unresolved.length || resolvingAll) return;
    setResolvingAll(true);
    setError('');
    try {
      const response = await teamWrite('/api/team/errors/resolve-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ errorId: errorId.trim() || undefined }),
      });
      if (!response.ok) throw new Error(await teamError(response, '全部标记已处理失败'));
      const result = await response.json() as { resolved?: unknown };
      const resolved = typeof result.resolved === 'number' ? result.resolved : unresolved.length;
      setNotice(`已标记 ${resolved} 条错误为已处理；诊断记录已保留。`);
      await refresh();
      view?.refreshCounts(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '全部标记已处理失败');
    } finally {
      setResolvingAll(false);
    }
  }

  return (
    <div className="space-y-4">
      <PageToolbar
        role={role}
        subtitle="已处理和已自动恢复的错误不再显示在首页，诊断记录保留。员工只看本人，管理员可排查团队记录。"
        actions={<>
          {unresolved.length > 0 && (
            <ToolbarButton
              icon="check"
              onClick={() => void resolveAll()}
              disabled={resolvingAll}
            >
              {resolvingAll ? '正在处理…' : '全部标记已处理'}
            </ToolbarButton>
          )}
          <ToolbarButton icon="retry" onClick={() => void refresh()}>刷新</ToolbarButton>
        </>}
      />

      <GroupList>
        <GroupRow label="按错误编号查找" stacked>
          <form
            onSubmit={(event) => { event.preventDefault(); void refresh(); }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              className="input-field min-w-0 flex-1"
              value={errorId}
              onChange={(event) => setErrorId(event.target.value)}
              placeholder="输入完整错误编号"
              aria-label="错误编号"
            />
            <ToolbarButton type="submit">查找</ToolbarButton>
            <ToolbarButton onClick={() => setErrorId('')} disabled={!errorId}>清除筛选</ToolbarButton>
          </form>
        </GroupRow>
      </GroupList>

      {error && <p role="alert" className="text-[13px] text-fail">{error}</p>}
      {notice && (
        <p role="status" className="flex items-center gap-2 text-[13px] text-ok">
          <StatusDot tone="ok" />{notice}
        </p>
      )}

      <section className="space-y-3">
        {items.map((item) => {
          const summary = clientSummary(item);
          const classification = CLASSIFICATION_LABELS[item.classification];
          const verifiedTask = item.taskAssociation === 'verified' && Boolean(item.taskHref);
          return (
            <article
              key={item.errorId}
              data-testid="team-error-card"
              data-error-id={item.errorId}
              className="card min-w-0 p-4"
            >
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{STAGE_LABELS[item.stage] ?? '服务故障'}</span>
                    {item.stage === 'client_ui' && (
                      <Tag tone="idle">{item.clientEntryLabel ?? missingCaptureLabel(item)}</Tag>
                    )}
                    {item.stage === 'client_ui' && item.pageLabel && (
                      <Tag tone="idle">{item.pageLabel}</Tag>
                    )}
                    <Tag tone="idle">{ORIGIN_LABELS[item.origin]}</Tag>
                    <Tag tone={item.outcome === 'recovered' ? 'ok' : 'fail'}>
                      {item.outcome === 'recovered' ? '已自动恢复' : '最终失败'}
                    </Tag>
                    {item.resolvedAt && <Tag tone="ok">已处理</Tag>}
                  </div>
                  <p className="mt-2.5 break-words text-[13px] text-ink">{summary}</p>
                  {item.stage === 'client_ui' && (
                    <p className="mt-1 break-words text-[12px] text-ink-tertiary">{clientPath(item)}</p>
                  )}
                  <p className="mt-1.5 text-[13px] leading-6 text-ink-secondary">下一步：{item.actionHint}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
                    <span data-testid="error-impact" className="font-medium text-ink-secondary">
                      {item.impactLabel}
                    </span>
                    {verifiedTask && item.taskHref && (
                      <Link className="cap" href={item.taskHref}>查看关联任务</Link>
                    )}
                  </div>
                  <p className="tnum mt-2.5 text-[12px] text-ink-tertiary">
                    服务端收到：{formatTime(item.receivedAt)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {!item.resolvedAt && item.outcome !== 'recovered' && <ResolveErrorButton errorId={item.errorId} onResolved={() => {
                    setNotice('已标记处理，首页不再显示；诊断记录已保留。');
                    void refresh();
                  }} />}
                  <button
                    className="cap"
                    type="button"
                    disabled={Boolean(copying)}
                    onClick={() => void copyDetails(item)}
                  >
                    {copying === item.errorId ? '正在读取…' : '复制排查信息'}
                  </button>
                  <a
                    className="cap"
                    href={diagnosticHref(item)}
                  >
                    下载诊断包
                  </a>
                </div>
              </div>

              {item.similarStats && <SimilarStats stats={item.similarStats} />}

              <dl className="mt-3 grid min-w-0 gap-x-5 gap-y-1.5 text-[12px] text-ink-secondary sm:grid-cols-2 lg:grid-cols-3">
                <div className="min-w-0"><dt className="inline text-ink-tertiary">成员：</dt><dd className="inline break-all">{item.actorDisplayName ?? item.actorUserId}{item.employeeId ? `（${item.employeeId}）` : ''}</dd></div>
                <div className="min-w-0"><dt className="inline text-ink-tertiary">项目 / 画布：</dt><dd className="inline break-all">{item.scopeName ?? '未关联'}</dd></div>
                <div className="min-w-0"><dt className="inline text-ink-tertiary">实际模型：</dt><dd className="inline break-all">{item.model ?? '未记录'}</dd></div>
                <div className="min-w-0"><dt className="inline text-ink-tertiary">任务关联：</dt><dd className="inline">{item.impactLabel}</dd></div>
                <div className="min-w-0"><dt className="inline text-ink-tertiary">客户端：</dt><dd className="inline break-all">{versionText(item.clientVersion, item.stage === 'client_ui' ? missingCaptureLabel(item) : '旧版未采集')}</dd></div>
                <div className="min-w-0"><dt className="inline text-ink-tertiary">服务端：</dt><dd className="inline break-all">{versionText(item.serverReleaseId)}</dd></div>
              </dl>

              <details data-testid="error-technical-details" className="mt-3 min-w-0 text-[12px] text-ink-secondary">
                <summary className="cursor-pointer">技术详情与版本</summary>
                <dl className="mt-2 grid min-w-0 gap-x-5 gap-y-2 sm:grid-cols-2">
                  <div className="min-w-0"><dt className="text-ink-tertiary">错误编号</dt><dd className="break-all font-mono"><code>{item.errorId}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">技术错误码</dt><dd className="break-all font-mono"><code>{item.code}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">模块 / 阶段</dt><dd className="break-all">{item.module} / {item.stage}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">捕获时间</dt><dd className="break-all tnum">{item.capturedAt ? formatTime(item.capturedAt) : `${missingCaptureLabel(item)}（仅显示服务端收到时间）`}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">服务端收到时间</dt><dd className="break-all tnum">{formatTime(item.receivedAt)}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">客户端入口</dt><dd className="break-all">{technicalValue(item.clientEntryLabel, missingCaptureLabel(item))}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">页面</dt><dd className="break-all">{technicalValue(item.pageLabel, missingCaptureLabel(item))}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">页面路径</dt><dd className="break-all font-mono"><code>{technicalValue(item.route, missingCaptureLabel(item))}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">操作</dt><dd className="break-all">{technicalValue(item.operationLabel, '未知')}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">异常类别</dt><dd className="break-all">{technicalValue(item.exceptionTypeLabel, '未知')}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">摘要分类</dt><dd className="break-all">{item.summary ?? (item.classification === 'insufficient_info' ? '无法明确分类' : '不适用')}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">分类结果</dt><dd className="break-all">{classification}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">错误指纹</dt><dd className="break-all font-mono"><code>{technicalValue(item.messageFingerprint, missingCaptureLabel(item))}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">指纹规则版本</dt><dd className="break-all font-mono"><code>{technicalValue(item.fingerprintVersion, '未知')}</code></dd></div>
                  <div className="min-w-0 sm:col-span-2"><dt className="text-ink-tertiary">代码位置</dt><dd className="break-all font-mono"><code>{item.sourceLocation ? `${item.sourceLocation.file}:${item.sourceLocation.line}:${item.sourceLocation.column}` : (item.stage === 'client_ui' ? missingCaptureLabel(item) : '未知')}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">任务</dt><dd className="break-all font-mono"><code>{item.taskId ?? '未关联'}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">任务关联</dt><dd>{item.impactLabel}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">执行记录</dt><dd className="break-all font-mono"><code>{item.operationId ?? '未记录'}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">执行尝试</dt><dd className="break-all font-mono"><code>{item.attemptId ?? '未记录'}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">传输</dt><dd className="break-all font-mono"><code>{item.transferId ?? '未知'}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">客户端阶段</dt><dd className="break-all">{item.phase ?? '未记录'}</dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">资源</dt><dd className="break-all font-mono"><code>{item.scope ? `${item.scope.resourceType}/${item.scope.resourceId}` : '未关联'}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">客户端版本</dt><dd className="break-all font-mono"><code>{versionText(item.clientVersion, item.stage === 'client_ui' ? missingCaptureLabel(item) : '旧版未采集')}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">服务端版本</dt><dd className="break-all font-mono"><code>{versionText(item.serverReleaseId)}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">配置版本</dt><dd className="break-all font-mono"><code>{versionText(item.configVersion, item.stage === 'client_ui' ? missingCaptureLabel(item) : '旧版未采集')}</code></dd></div>
                  <div className="min-w-0"><dt className="text-ink-tertiary">HTTP 状态</dt><dd className="tnum">{item.statusCode ?? '未记录'}</dd></div>
                  <div className="min-w-0 sm:col-span-2"><dt className="text-ink-tertiary">事件键</dt><dd className="break-all font-mono"><code>{item.eventKey ?? '未记录'}</code></dd></div>
                </dl>
              </details>
            </article>
          );
        })}
        {!loading && items.length === 0 && (
          <EmptyState
            icon="check"
            title="当前没有符合条件的错误记录"
            description="系统故障会自动出现在这里，无需手工上报。"
          />
        )}
        {loading && <p className="py-8 text-center text-[13px] text-ink-tertiary">读取自动错误记录…</p>}
      </section>

      <Dialog
        open={Boolean(copyFallback)}
        title="手动复制排查信息"
        description="浏览器拒绝写入剪贴板。以下内容与下载诊断包使用同一服务端脱敏投影，可全选后手动复制。"
        width="wide"
        onClose={() => setCopyFallback(null)}
      >
        <textarea
          aria-label="可手动复制的排查信息"
          className="input-field min-h-80 w-full resize-y whitespace-pre-wrap break-words font-mono text-[12px] leading-5 [overflow-wrap:anywhere]"
          readOnly
          spellCheck={false}
          value={copyFallback?.text ?? ''}
          onFocus={(event) => event.currentTarget.select()}
        />
      </Dialog>
    </div>
  );
}
