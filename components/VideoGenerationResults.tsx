'use client';

import Image from 'next/image';
import { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { WAITING_REASON_LABELS } from '@/lib/team-task-labels';
import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';

interface VideoJob {
  id: string;
  shotId: string;
  providerId: string;
  model: string;
  templateId: string | null;
  prompt: string;
  durationSec: number;
  status: string;
  providerTaskId?: string;
  providerStatus?: string;
  filename?: string;
  videoUrl?: string;
  /** 用户可见的友好名称（D5）；filename 只服务播放 URL/物理路径。 */
  displayName?: string | null;
  hasLocalVideo?: boolean;
  cancelRequestedAt?: string | null;
  errorMessage?: string;
  providerName?: string;
  templateName?: string;
  posterImageUrl?: string;
  tailImageId?: string | null;
  rejectedAt?: string | null;
  rejectReason?: string | null;
}

interface Props {
  active?: boolean;
  videoJobs: VideoJob[];
  onPreview: (jobId: string) => void;
  /**
   * 08 号票（V12）：点这条素材 → 右栏切到「这条视频用的设置」。
   * 与 `onPreview` 分开：预览只换播放器，选中还会把该任务保存的设置读进右栏。
   */
  onSelect?: (job: VideoJob) => void;
  onRetry: (jobId: string) => void | Promise<void>;
  onResumePoll: (jobId: string) => void | Promise<void>;
  onCancel: (jobId: string) => void | Promise<void>;
  onReject: (jobId: string, reason?: string) => void | boolean | Promise<void | boolean>;
  onUnreject: (jobId: string) => void | Promise<void>;
  activePreviewJobId: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  succeeded: '完成',
  failed: '失败',
  running: '运行中',
  pending: '等待',
  deferred: '排队中',
  needs_check: '结果确认中',
  canceled: '已取消',
};

function videoWaitDescription(message?: string): string {
  if (!message) return '等待运行条件';
  const legacy = /^旧媒体操作已持久 deferred[：:]\s*(.*)$/.exec(message);
  if (!legacy) return message;
  return legacy[1].split(',').map(reason => WAITING_REASON_LABELS[reason.trim()])
    .filter(Boolean).join('；') || '等待运行条件';
}

export default function VideoGenerationResults({ active = true, videoJobs, onPreview, onSelect, onRetry, onResumePoll, onCancel, onReject, onUnreject, activePreviewJobId }: Props) {
  const [showRejected, setShowRejected] = useState(false);
  const [rejectingJobId, setRejectingJobId] = useState<string | null>(null);
  const [rejectReasonDraft, setRejectReasonDraft] = useState('');
  const [rejectSubmittingJobId, setRejectSubmittingJobId] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const errorTrigger = useRef<HTMLButtonElement>(null);
  const closeErrorDetail = useCallback(() => {
    setErrorDetail(null);
    errorTrigger.current?.focus();
  }, []);
  const rejectedJobs = videoJobs.filter((job) => Boolean(job.rejectedAt));
  const visibleJobs = showRejected ? videoJobs : videoJobs.filter((job) => !job.rejectedAt);
  const latestRejection = videoJobs[0]?.rejectedAt && videoJobs[0].rejectReason;
  if (videoJobs.length === 0) {
    return (
      <div className="result-empty">
        <Icon name="video" size={28} />
        <span>暂无视频任务</span>
      </div>
    );
  }

  // 卡片顺序完全保留列表 API 的入参顺序（createdAt DESC, rowid ASC：最新批次
  // 在前、批内按提交顺序）。状态不参与位置计算——任务从 pending 变为
  // running/succeeded/failed 时卡片不跳位，与 C4 场景图的排序契约一致。
  const cancelReject = () => {
    if (rejectSubmittingJobId) return;
    setRejectingJobId(null);
    setRejectReasonDraft('');
  };

  const submitReject = async (jobId: string) => {
    if (rejectSubmittingJobId) return;
    setRejectSubmittingJobId(jobId);
    try {
      const result = await onReject(jobId, rejectReasonDraft.trim() || undefined);
      if (result !== false) {
        setRejectingJobId(null);
        setRejectReasonDraft('');
      }
    } finally {
      setRejectSubmittingJobId(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {!showRejected && latestRejection && (
        <p className="text-xs text-ink-secondary">最新结果已剔除。{latestRejection}</p>
      )}
      {rejectedJobs.length > 0 && (
        <button
          type="button"
          className="btn-secondary btn-sm self-start"
          onClick={() => setShowRejected((value) => !value)}
          aria-pressed={showRejected}
        >
          {showRejected ? '隐藏已剔除' : `显示已剔除（${rejectedJobs.length}）`}
        </button>
      )}
      {visibleJobs.length === 0 && (
        <div className="result-empty min-h-[120px]">
          <Icon name="video" size={24} />
          <span>暂无可用视频</span>
        </div>
      )}
      {visibleJobs.map((job) => {
        const isActive = activePreviewJobId === job.id;
        const isSucceeded = job.status === 'succeeded';
        const hasResult = isSucceeded
          || (job.status === 'canceled' && Boolean(job.hasLocalVideo || job.filename));
        const isRejected = Boolean(job.rejectedAt);
        const isFailed = job.status === 'failed' || (job.status === 'canceled' && !hasResult);
        const isRunning = job.status === 'pending' || job.status === 'running';
        const isDeferred = job.status === 'deferred';
        const isNeedsCheck = job.status === 'needs_check';
        const lateResult = job.status === 'canceled' && hasResult;
        const errorMessage = job.errorMessage;
        const errorButton = errorMessage && !isDeferred ? (
          <button
            type="button"
            className="status-badge result-status status-failed cursor-pointer underline underline-offset-2"
            aria-label="查看报错详情"
            aria-haspopup="dialog"
            onClick={(event) => {
              event.stopPropagation();
              errorTrigger.current = event.currentTarget;
              setErrorDetail(errorMessage);
            }}
          >
            报错
          </button>
        ) : null;

        return (
          <div
            key={job.id}
            className={`result-card ${isActive ? 'active' : ''} ${isRejected ? 'is-rejected' : ''}`}
            data-testid="video-result-card"
            data-job-id={job.id}
            data-selected={isActive ? 'true' : 'false'}
            onClick={() => onSelect?.(job)}
            aria-current={isActive ? 'true' : undefined}
          >
            <div className="result-thumb" onClick={() => hasResult && job.filename && onPreview(job.id)}>
              {hasResult ? (
                <>
                  {job.posterImageUrl ? (
                    <Image src={toPreviewThumbnailUrl(job.posterImageUrl, 480)} alt="视频缩略图" fill sizes="300px" className="object-cover" unoptimized />
                  ) : (
                    <video
                      src={job.videoUrl ? `${job.videoUrl}?preview=1` : undefined}
                      preload="metadata"
                      muted
                      className="w-full h-full object-cover"
                    />
                  )}
                  <div className="play-overlay">
                    <Icon name="play" size={28} />
                  </div>
                </>
              ) : isRunning ? (
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '0.72rem', textAlign: 'center', background: '#1d1d1f', width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  生成中…
                </div>
              ) : (
                <div style={{ color: 'rgba(255,255,255,.4)', fontSize: '0.72rem', textAlign: 'center', background: '#1d1d1f', width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {lateResult
                    ? '已停止 · 结果已保留'
                    : job.status === 'needs_check' && job.providerStatus === 'download_failed'
                    ? '下载失败'
                    : STATUS_LABELS[job.status] || job.status}
                </div>
              )}
            </div>

            <div className="result-info">
              {(job.displayName || job.filename) && (
                <div className="result-name" title={job.displayName || job.filename}>
                  {job.displayName || job.filename}
                </div>
              )}
              <div className="result-meta-row">
                {(isFailed && errorButton) || (
                  <span className={`status-badge result-status status-${isSucceeded ? 'succeeded' : isFailed ? 'failed' : isRunning ? 'running' : 'pending'}`}>
                    {lateResult
                      ? '已停止 · 结果已保留'
                      : job.status === 'needs_check' && job.providerStatus === 'download_failed'
                      ? '下载失败'
                      : STATUS_LABELS[job.status] || job.status}
                  </span>
                )}
                {job.tailImageId && (
                  <span className="shrink-0 rounded bg-surface-subtle px-1.5 py-0.5 text-[9px] font-medium text-ink-secondary">
                    首尾帧
                  </span>
                )}
                {isRejected && (
                  <span className="shrink-0 rounded bg-surface-subtle px-1.5 py-0.5 text-[9px] font-medium text-ink-secondary" title={job.rejectReason || undefined}>
                    已剔除
                  </span>
                )}
                <span className="result-meta">
                  {job.providerName || '-'} / {job.templateName || '自定义'} / {job.durationSec}s
                </span>
              </div>

              <div className="result-actions">
                {hasResult && job.filename && (
                  <>
                    <a
                      href={job.videoUrl}
                      download={job.displayName || job.filename}
                      className="result-action link-accent"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Icon name="download" size={11} />
                      <span>下载</span>
                    </a>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onPreview(job.id); }}
                      className="result-action link-accent"
                    >
                      {isActive ? '正在播放' : '播放'}
                    </button>
                  </>
                )}
                {isSucceeded && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isRejected) {
                        void onUnreject(job.id);
                      } else {
                        setRejectingJobId(job.id);
                        setRejectReasonDraft('');
                      }
                    }}
                    className={`result-action ${isRejected ? 'link-accent' : 'text-fail'}`}
                  >
                    {isRejected ? '恢复使用' : '剔除'}
                  </button>
                )}
                {isNeedsCheck && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onResumePoll(job.id); }}
                    className="result-action link-accent"
                  >
                    补抓结果
                  </button>
                )}
                {(isRunning || isNeedsCheck || isDeferred) && !job.cancelRequestedAt && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onCancel(job.id); }}
                    className="result-action text-fail"
                  >
                    停止后续生成
                  </button>
                )}
                {isFailed && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onRetry(job.id); }}
                    className="result-action link-accent"
                  >
                    重试
                  </button>
                )}
                {!isFailed && errorButton}
              </div>
              {isDeferred && (
                <p className="mt-1 text-xs text-ink-secondary">{videoWaitDescription(errorMessage)}</p>
              )}

              {isSucceeded && !isRejected && rejectingJobId === job.id && (
                <form
                  className="mt-2 flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitReject(job.id);
                  }}
                >
                  <input
                    type="text"
                    value={rejectReasonDraft}
                    onChange={(event) => setRejectReasonDraft(event.target.value)}
                    maxLength={500}
                    placeholder="剔除原因（可选）"
                    aria-label="剔除原因，可选"
                    className="input-field min-w-[160px] flex-1"
                    disabled={rejectSubmittingJobId === job.id}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="result-action text-fail"
                    disabled={rejectSubmittingJobId === job.id}
                  >
                    确认剔除
                  </button>
                  <button
                    type="button"
                    className="result-action link-accent"
                    onClick={cancelReject}
                    disabled={rejectSubmittingJobId === job.id}
                  >
                    取消
                  </button>
                </form>
              )}
              {job.cancelRequestedAt ? (
                <div className="mt-1 break-words text-ink-tertiary" style={{ fontSize: '0.6rem' }}>
                  已停止后续生成；已提交任务仍在收尾，晚到结果会保留在任务记录。
                </div>
              ) : null}

              {isRejected && job.rejectReason && (
                <div className="mt-1 break-words text-ink-tertiary" style={{ fontSize: '0.6rem' }}>
                  剔除原因：{job.rejectReason}
                </div>
              )}
            </div>
          </div>
        );
      })}
      {active && errorDetail && createPortal(
        <Dialog open title="视频任务报错详情" onClose={closeErrorDetail}>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">{errorDetail}</p>
        </Dialog>,
        document.body,
      )}
    </div>
  );
}
