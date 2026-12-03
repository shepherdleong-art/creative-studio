'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { ProjectInfoDialog, type ProjectInfoDialogIntent, type ProjectInfoValue } from '@/components/ProjectInfoDialog';
import { FilmPreviewDialog, type FilmPreviewItem } from '@/components/media/FilmPreviewDialog';
import { createOverlayBundlePayload, TextOverflowError } from '@/components/final-edit/text-canvas-renderer';
import { previewExportBaseName } from '@/lib/final-edit/export-identity';
import { withProductionCodes } from '@/lib/media-core/production-codes';
import type { DesktopBridge } from '@/desktop/bridge-types';
import { OUTPUT_PRESETS, type ExportTargetView, type FinalEditGroupView, type MixcutContextResponse, type RenderJobRef } from '@/lib/final-edit/types';
import styles from './mixcut-content.module.css';

type ExportOutput = {
  videoFilename?: string;
  coverFilename?: string;
  displayDirectory?: string;
  videoUrl: string;
  videoDownloadUrl: string;
  coverUrl: string;
  coverDownloadUrl: string;
  publishedVideoRelativePath?: string;
  /** 包装联动：渲染只发布封面，视频由包装任务发布（目录唯一成片）。 */
  packagingDeferred?: boolean;
  packagingJobId?: string;
  archiveWarning?: string | null;
};

type ExportJob = {
  id: string;
  groupId: string;
  variantId: string;
  status: string;
  phase: string;
  progress: number;
  errorMessage?: string | null;
  target?: ExportTargetView | null;
  output?: ExportOutput | null;
  renderRevision?: { groupRevision: number; variantRevision: number } | null;
};

type PackagingJobView = {
  id: string;
  variantId: string | null;
  status: string;
  phase: string;
  progress: number;
  errorMessage?: string | null;
  output?: { videoFilename: string; displayDirectory: string; videoUrl: string; videoDownloadUrl: string; publishedVideoRelativePath?: string } | null;
};

const PHASE_LABELS: Record<string, string> = {
  queued: '等待渲染',
  recovered_after_restart: '正在恢复导出',
  recovered_after_shutdown: '正在恢复导出',
  prepare: '正在准备镜头',
  composition: '正在合成画面',
  hyperframes: '正在合成包装',
  edge: '正在检查画面边缘',
  audio: '正在合成声音',
  mux: '正在合成视频',
  packaging: '正在合成包装',
  cover: '正在生成封面',
  verify: '正在检查成片',
  manifest: '正在保存交付记录',
  preflight: '正在检查',
  rendering: '正在渲染',
  publishing: '正在写回项目',
  succeeded: '导出完成',
};

const PACKAGING_PHASE_LABELS: Record<string, string> = {
  queued: '等待包装',
  preflight: '正在检查',
  packaging: '正在渲染包装层',
  publishing: '正在发布成片',
  succeeded: '包装完成',
  skipped: '已跳过包装',
};

const EXPORT_ERROR_MESSAGES: Record<string, string> = {
  overlay_measurement_mismatch: '文字图层与当前样式不一致，请返回预览刷新后重试',
};

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.message || EXPORT_ERROR_MESSAGES[body.error] || body.error || `HTTP ${response.status}`) as Error & { code?: string };
    if (typeof body.error === 'string') error.code = body.error;
    throw error;
  }
  return body as T;
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fallback */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || fallback;
}

export function ExportStep({ project, group, initialVariantId, active, onBack, onGroupChange, onProjectInfoChange }: {
  project: MixcutContextResponse['project'];
  group: FinalEditGroupView;
  initialVariantId: string;
  active: boolean;
  onBack: () => void;
  onGroupChange: (group: FinalEditGroupView) => void;
  onProjectInfoChange: (project: ProjectInfoValue) => void;
}) {
  const [selectedVariantId, setSelectedVariantId] = useState(initialVariantId || group.variants[0]?.id || '');
  const [job, setJob] = useState<ExportJob | null>(null);
  const [target, setTarget] = useState<ExportTargetView | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoringJob, setRestoringJob] = useState(true);
  const [message, setMessage] = useState('');
  const [revealAvailable, setRevealAvailable] = useState(false);
  const [revealError, setRevealError] = useState('');
  const [zipDownloading, setZipDownloading] = useState<'group' | 'project' | null>(null);
  const [zipError, setZipError] = useState('');
  const [projectInfoIntent, setProjectInfoIntent] = useState<ProjectInfoDialogIntent | null>(null);
  const [packagingJob, setPackagingJob] = useState<PackagingJobView | null>(null);
  const [skipping, setSkipping] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const pollTokenRef = useRef<symbol | null>(null);
  const packagingPollTokenRef = useRef<symbol | null>(null);
  const variant = group.variants.find((item) => item.id === selectedVariantId) || group.variants[0] || null;
  const packagingEnabled = group.packaging?.enabled === true;
  const predictedBaseName = useMemo(() => {
    if (group.reassembled) return `${group.reassembled.baseName}-v${group.reassembled.deliveryVersion + 1}`;
    const base = project.exportBaseName || previewExportBaseName(project.productCode, project.taskDate);
    return base ? withProductionCodes(base, variant?.productionCodes) : null;
  }, [group.reassembled, project.exportBaseName, project.productCode, project.taskDate, variant?.productionCodes]);
  const blockingIssue = variant?.issues.find((issue) => issue.severity === 'blocking');
  const warningIssues = variant?.issues.filter((issue) => issue.severity === 'warning') ?? [];

  // ---------------------------------------------------------------------------
  // 导出新鲜度分类（D2）：render job 属于它创建时的 groupRevision + variantRevision。
  // 只有两个 revision 都与当前编辑一致的 job 才是「当前导出」；旧版成功 job 是
  // 「上一版可下载」，不得遮住当前修订号的再次导出。缺 revision 的旧 job 按
  // 历史产物处理，不猜测它与当前编辑一致。
  // ---------------------------------------------------------------------------
  const renderJobs = useMemo(
    () => group.jobs.filter((item) => item.kind === 'render' && item.variantId === variant?.id),
    [group.jobs, variant?.id],
  );
  const currentRenderJob = useMemo(() => {
    if (!variant) return null;
    return renderJobs.find((item) => item.renderRevision != null
      && item.renderRevision.groupRevision === group.revision
      && item.renderRevision.variantRevision === variant.revision) ?? null;
  }, [renderJobs, group.revision, variant]);
  const historicalSucceededJob = useMemo(() => renderJobs.find((item) => item.status === 'succeeded' && item.id !== currentRenderJob?.id) ?? null, [renderJobs, currentRenderJob?.id]);
  const jobStillListed = job ? group.jobs.some((item) => item.id === job.id) : false;
  const jobIsCurrentRevision = Boolean(job && currentRenderJob && job.id === currentRenderJob.id);
  // 刚创建、尚未出现在 group view 里的任务（jobStillListed=false）也视为当前在途；
  // 只有旧 revision 的在途任务不能遮住当前导出操作。
  const activeRenderJobInFlight = Boolean(job && ['queued', 'running'].includes(job.status) && (jobIsCurrentRevision || !jobStillListed));
  const currentRevisionExported = currentRenderJob?.status === 'succeeded';
  const activeJobId = currentRenderJob?.id || historicalSucceededJob?.id || '';

  const fetchJob = useCallback(async (id: string, signal?: AbortSignal) => {
    return readJson<ExportJob>(await fetch(`/api/final-edit-jobs/${encodeURIComponent(id)}`, { signal }));
  }, []);

  useEffect(() => {
    if (!active) return;
    void (async () => {
      try {
        const value = await readJson<{ revealInFolder: boolean }>(await fetch('/api/final-edit/capabilities'));
        setRevealAvailable(value.revealInFolder);
      } catch { setRevealAvailable(false); }
    })();
  }, [active]);

  useEffect(() => {
    if (!active) return;
    // group/variant revision 变化、切换 variant 或重新进入导出步时按分类重新取 job；
    // 刚创建、尚未出现在 group.jobs 里的在途任务（jobStillListed=false）保持展示，
    // 组件内的旧 job state 不得继续冒充当前结果。
    if (job && (!jobStillListed || job.id === activeJobId)) return;
    const controller = new AbortController();
    const requestedVariantId = variant?.id || '';
    const timer = window.setTimeout(() => {
      setRestoringJob(true);
      if (!activeJobId) { setJob(null); setRestoringJob(false); return; }
      void fetchJob(activeJobId, controller.signal).then((next) => {
        if (next.variantId !== requestedVariantId) return;
        setJob(next);
        setTarget(next.target || null);
      }).catch((error) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) setMessage(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        if (!controller.signal.aborted) setRestoringJob(false);
      });
    }, 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, activeJobId, fetchJob, job, jobStillListed, variant?.id]);

  useEffect(() => {
    if (!active || !job?.id || !['queued', 'running'].includes(job.status)) return;
    const token = Symbol(job.id);
    pollTokenRef.current = token;
    const poll = async () => {
      try {
        const next = await fetchJob(job.id);
        if (pollTokenRef.current !== token) return;
        if (next.variantId !== job.variantId) return;
        if (next.status === 'succeeded') {
          // 先取权威 group 再一次性落 job 与 group：setJob 会把 job.status 变为
          // succeeded、触发本 effect 自清理并把 token 置空，若先 setJob 再 fetch，
          // group 刷新会因 token 失效被丢弃，导出分类就只能看到陈旧的 group。
          const refreshed = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${encodeURIComponent(group.id)}`));
          if (pollTokenRef.current !== token) return;
          setJob(next);
          if (next.target) setTarget(next.target);
          onGroupChange(refreshed);
          return;
        }
        setJob(next);
        if (next.target) setTarget(next.target);
      } catch (error) {
        if (pollTokenRef.current === token) setMessage(error instanceof Error ? error.message : String(error));
      }
    };
    const immediate = window.setTimeout(() => void poll(), 0);
    const timer = window.setInterval(() => void poll(), 1500);
    return () => {
      pollTokenRef.current = null;
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [active, fetchJob, group.id, job?.id, job?.status, job?.variantId, onGroupChange]);

  // 包装联动：渲染任务成功且 output.packagingDeferred → 跟踪包装任务（第二阶段进度）。
  // packagingJobId 不落 state，直接由渲染任务 output 派生，避免 effect 内 setState 同步。
  const deferredPackagingJobId = job?.status === 'succeeded' && job.output?.packagingDeferred ? job.output.packagingJobId || '' : '';

  useEffect(() => {
    if (!active || !deferredPackagingJobId) return;
    // 终态且任务匹配时不再轮询（重试/跳过后由 handler 更新状态再触发）
    if (packagingJob?.id === deferredPackagingJobId && !['queued', 'running'].includes(packagingJob.status)) return;
    const token = Symbol(deferredPackagingJobId);
    packagingPollTokenRef.current = token;
    const poll = async () => {
      try {
        const next = await readJson<PackagingJobView>(await fetch(`/api/final-edit-jobs/${encodeURIComponent(deferredPackagingJobId)}`));
        if (packagingPollTokenRef.current !== token) return;
        setPackagingJob(next);
        if (next.status === 'succeeded') {
          const refreshed = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${encodeURIComponent(group.id)}`));
          if (packagingPollTokenRef.current === token) onGroupChange(refreshed);
        }
      } catch (error) {
        if (packagingPollTokenRef.current === token) setMessage(error instanceof Error ? error.message : String(error));
      }
    };
    const immediate = window.setTimeout(() => void poll(), 0);
    const polling = packagingJob?.id !== deferredPackagingJobId || ['queued', 'running'].includes(packagingJob?.status || 'queued');
    const timer = polling ? window.setInterval(() => void poll(), 1500) : null;
    return () => {
      packagingPollTokenRef.current = null;
      window.clearTimeout(immediate);
      if (timer) window.clearInterval(timer);
    };
  }, [active, deferredPackagingJobId, group.id, onGroupChange, packagingJob?.id, packagingJob?.status]);

  const retryPackaging = async () => {
    if (!deferredPackagingJobId || busy) return;
    setBusy(true);
    try {
      await readJson<{ id: string; status: string }>(await fetch(`/api/final-edit-jobs/${encodeURIComponent(deferredPackagingJobId)}/retry`, { method: 'POST' }));
      setPackagingJob((current) => current ? { ...current, status: 'queued', phase: 'queued', progress: 0, errorMessage: null } : current);
      setMessage('已重新加入包装队列');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const skipPackaging = async () => {
    if (!deferredPackagingJobId || busy || skipping) return;
    setSkipping(true);
    try {
      const result = await readJson<{ videoFilename: string }>(await fetch(`/api/final-edit-jobs/${encodeURIComponent(deferredPackagingJobId)}/publish-original`, { method: 'POST' }));
      setPackagingJob((current) => current ? { ...current, status: 'skipped', phase: 'skipped' } : current);
      setMessage(`已跳过包装，无包装原片已发布：${result.videoFilename}`);
      if (job) {
        const published = await fetchJob(job.id);
        setJob(published);
        setTarget(published.target || null);
      }
      const refreshed = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${encodeURIComponent(group.id)}`));
      onGroupChange(refreshed);
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setSkipping(false); }
  };

  const startExport = async (productCode = project.productCode) => {
    if (!variant || busy || blockingIssue || (!group.reassembled && !productCode.trim())) return;
    setBusy(true);
    setMessage('正在冻结当前文字与封面图层…');
    try {
      let overlayBundleId = '';
      if (!group.reassembled) {
        const payload = await createOverlayBundlePayload(group, variant.outputPreset);
        const bundle = await readJson<{ id: string }>(await fetch(`/api/final-edit-groups/${encodeURIComponent(group.id)}/overlay-bundles/${variant.outputPreset}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        }));
        overlayBundleId = bundle.id;
      }
      const renderBody: Record<string, unknown> = { groupId: group.id, expectedGroupRevision: group.revision, expectedVariantRevision: variant.revision, overlayBundleId };
      const postRender = async () => readJson<RenderJobRef>(await fetch(`/api/final-edit-variants/${encodeURIComponent(variant.id)}/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(renderBody),
      }));
      let created: RenderJobRef;
      try {
        created = await postRender();
      } catch (renderError) {
        // 包装占位标题拦截（2026-10-12 定稿）：主/副标题抓取失败仍是占位文字——确定=继续导出（该元素不显示），取消=返回修改
        if ((renderError as { code?: string }).code !== 'packaging_placeholder') throw renderError;
        const placeholderMessage = renderError instanceof Error ? renderError.message : String(renderError);
        if (!window.confirm(`${placeholderMessage}\n\n确定 = 继续导出（占位元素不显示）\n取消 = 返回修改`)) {
          setMessage('已取消导出，可回预览调整双击包装标题补文案');
          return;
        }
        renderBody.allowPackagingPlaceholder = true;
        created = await postRender();
      }
      setTarget(created.target);
      setJob({ id: created.id, groupId: created.groupId, variantId: created.variantId, status: created.status, phase: 'queued', progress: 0, output: null });
      setRestoringJob(false);
      setMessage('已进入本地串行渲染队列');
    } catch (error) {
      setMessage(error instanceof TextOverflowError ? error.message : error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };

  const retry = async () => {
    if (!job || busy) return;
    setBusy(true);
    try {
      const queued = await readJson<{ id: string; status: string }>(await fetch(`/api/final-edit-jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' }));
      setJob({ ...job, status: queued.status, phase: 'queued', progress: 0, errorMessage: null });
      setMessage('已重新加入渲染队列');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const reveal = async () => {
    if (!job) return;
    setRevealError('');
    try {
      // 联动导出的正式视频归属包装任务；同时校验关联 ID，避免使用上一次导出的包装结果。
      const publishedJob = job.output?.packagingJobId === packagingJob?.id && packagingJob?.status === 'succeeded'
        ? packagingJob
        : job;
      // 桌面版优先走 Electron 主进程 showItemInFolder：资源管理器会前台弹出；
      // 服务端 reveal 端点是后台 spawn，窗口可能被压在工作台窗口下面，留作兜底。
      const bridge = (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge;
      const publishedRelativePath = publishedJob.output?.publishedVideoRelativePath;
      if (bridge && publishedRelativePath) {
        const result = await bridge.revealItem(`storage/${publishedRelativePath}`);
        if (!result.revealed) throw new Error(result.message || '打开文件夹失败');
        return;
      }
      await readJson(await fetch(`/api/final-edit-jobs/${encodeURIComponent(publishedJob.id)}/reveal`, { method: 'POST', headers: { 'X-Creative-Studio-Action': 'reveal' } }));
    } catch (error) {
      setRevealError(error instanceof Error ? error.message : String(error));
    }
  };

  const downloadZipArchive = async (kind: 'group' | 'project', url: string, fallbackFilename: string) => {
    if (zipDownloading) return;
    setZipDownloading(kind);
    setZipError('');
    try {
      const response = await fetch(url, { cache: 'no-store' });
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || contentType.includes('application/json') || contentType.startsWith('text/')) {
        const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
        throw new Error(body?.message || body?.error || `打包下载失败（HTTP ${response.status}）`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filenameFromDisposition(response.headers.get('content-disposition'), fallbackFilename);
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch (error) {
      setZipError(error instanceof Error ? error.message : '打包下载失败，请稍后重试');
    } finally {
      setZipDownloading(null);
    }
  };

  const effectiveTarget = target || {
    taskName: project.name,
    productCode: project.productCode,
    taskDate: project.taskDate,
    videoFilename: predictedBaseName ? `${predictedBaseName}.mp4` : '填写产品型号后自动生成',
    coverFilename: predictedBaseName ? `${predictedBaseName}-封面.jpg` : '填写产品型号后自动生成',
    displayDirectory: group.reassembled?.deliveryDirectory || `工作台/${project.name}/成片/`,
  };
  const renderProgress = Math.max(0, Math.min(1, Number(job?.progress || 0)));
  const packagingLinked = Boolean(deferredPackagingJobId);
  const packagingRunning = packagingLinked && (packagingJob?.id !== deferredPackagingJobId || ['queued', 'running'].includes(packagingJob?.status ?? 'queued'));
  const packagingSucceeded = packagingJob?.status === 'succeeded';
  const packagingFailed = packagingJob?.status === 'failed';
  const packagingSkipped = packagingJob?.status === 'skipped';
  const packagingProgress = Math.max(0, Math.min(1, Number(packagingJob?.progress || 0)));
  const progress = packagingLinked && (packagingRunning || packagingSucceeded) ? packagingProgress : renderProgress;
  const statusText = packagingLinked && packagingRunning
    ? `渲染完成 · ${PACKAGING_PHASE_LABELS[packagingJob?.phase || 'queued'] || packagingJob?.phase || '正在包装'} · ${Math.round(packagingProgress * 100)}%`
    : packagingSucceeded
      ? '导出完成（含包装）'
      : packagingFailed
        ? '包装失败（原片尚未发布）'
        : packagingSkipped
          ? '导出完成（已跳过包装）'
          : activeRenderJobInFlight && job
    ? `${PHASE_LABELS[job.phase] || job.phase} · ${Math.round(progress * 100)}%`
    : job?.status === 'failed'
      ? '上次导出失败'
      : currentRevisionExported
        ? '当前修改已导出'
        : job?.status === 'succeeded'
          ? '上一版可下载'
          : '尚未开始';

  const canExport = !blockingIssue && (Boolean(group.reassembled) || Boolean(project.productCode.trim()));
  const canStartExport = Boolean(variant) && !blockingIssue;
  const checks = variant ? [
    { pass: variant.timeline.clips.length > 0, label: variant.timeline.clips.length ? `时间轴：${variant.timeline.clips.length} 个片段` : '时间轴：缺少片段' },
    { pass: group.subtitleCues.length > 0, label: group.subtitleCues.length ? `字幕：${group.subtitleCues.length} 条` : '字幕：无字幕' },
    { pass: Boolean(variant.cover.coverKey), label: `封面：${variant.cover.coverKey ? '已就绪' : '未设置'}` },
    { pass: Boolean(group.reassembled) || Boolean(variant.bgm.trackId), label: group.reassembled ? 'BGM：沿用原片配乐' : `BGM：${variant.bgm.trackId ? '已选择' : '不使用'}` },
  ] : [];

  // 预览对话框条目：播放**真实导出的成片**（包装版优先），并显示时长 / 画幅 / 包装 / 文件名。
  // 状态由 job 与当前 revision 的关系决定（「当前修改已导出」/「上一版可下载」）。
  const previewOutput = job?.output ?? null;
  const previewVideoUrl = packagingSucceeded && packagingJob?.output
    ? packagingJob.output.videoUrl
    : previewOutput?.videoUrl || '';
  const previewItem: FilmPreviewItem | null = previewVideoUrl ? {
    id: job?.id || variant?.id || group.id,
    title: group.script?.title || effectiveTarget.taskName,
    src: previewVideoUrl,
    poster: previewOutput?.coverUrl,
    preset: variant?.outputPreset ?? '3x4',
    durationSec: group.totalDurationUs / 1_000_000,
    resolution: variant ? `${OUTPUT_PRESETS[variant.outputPreset].width}×${OUTPUT_PRESETS[variant.outputPreset].height}` : undefined,
    packaging: group.packaging?.enabled ? (group.packaging.template || '已启用') : '未启用',
    filename: packagingSucceeded && packagingJob?.output?.videoFilename
      ? packagingJob.output.videoFilename
      : previewOutput?.videoFilename || effectiveTarget.videoFilename,
    status: statusText,
    downloadVideoUrl: packagingSucceeded && packagingJob?.output
      ? packagingJob.output.videoDownloadUrl
      : previewOutput?.videoDownloadUrl,
    downloadCoverUrl: previewOutput?.coverDownloadUrl,
  } : null;

  return (
    <>
      <header className={styles.stepHead}>
        <div>
          <p className={`${styles.eyebrow} ${styles.stepTitle}`} style={{ fontSize: 11 }}>STEP 05</p>
          <h1 className={styles.stepTitle} id="mixcut-export-heading">导出并写回项目</h1>
          <p className={styles.stepSub}>{group.reassembled ? '新视频和封面写入原交付目录；两份文件都成功后，再将旧版移入“旧版”文件夹。' : '成片和封面会保留渲染副本，并原子写入当前项目的成片目录。'}</p>
        </div>
        <div className={styles.stepActions}>
          <button type="button" className={styles.btn} onClick={onBack}><Icon name="chevron-left" size={14} />返回包装</button>
        </div>
      </header>

      <div className={styles.stepScroll}>
        {variant && (
          <div className={styles.readyBanner}>
            <span className={styles.readyOk}><Icon name="check" size={14} /></span>
            <div>
              <div className={styles.readyT}>{group.reassembled ? '实拍成片编辑已就绪' : 'AI 时间线已就绪'}</div>
              <div className={styles.readyS}>{variant.timeline.clips.length} 个片段 · 约 {(group.totalDurationUs / 1_000_000).toFixed(0)} 秒 · 音色：{group.reassembled ? '原片配音' : group.script?.narrationConfig?.voice || '默认'}</div>
            </div>
            <span className={styles.spacer} />
            <span className={`${styles.chip} ${styles.chipGrey}`}>{variant.outputPreset.replace('x', ':')}</span>
            <span className={`${styles.chip} ${styles.chipGrey}`}>字幕</span>
            <span className={`${styles.chip} ${styles.chipGrey}`}>BGM</span>
            <span className={`${styles.chip} ${styles.chipGrey}`}>口播</span>
          </div>
        )}

        {warningIssues.length > 0 && (
          <div className={styles.warningNotice} style={{ marginBottom: 12, flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
            {warningIssues.map((issue, index) => (
              <span key={`${issue.code}-${issue.targetId ?? index}`} style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <Icon name="alert" size={13} />{issue.message}
              </span>
            ))}
          </div>
        )}

        <div className={styles.twoCol}>
          <section className={styles.card}>
            <div className={styles.cardHead}>
              <div className={styles.cardTitle}>导出身份</div>
              <button type="button" className={styles.textButton} disabled={busy} onClick={() => setProjectInfoIntent('edit')}>编辑项目信息</button>
            </div>
            <div className={styles.kv}><span className={styles.kvK}>任务名</span><span className={styles.kvV}>{effectiveTarget.taskName}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>产品型号</span><span className={styles.kvV}>{effectiveTarget.productCode || '未填写'}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>任务日期</span><span className={styles.kvV}>{effectiveTarget.taskDate}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>成片文件</span><span className={styles.kvV}>{job?.output?.videoFilename || effectiveTarget.videoFilename}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>封面文件</span><span className={styles.kvV}>{job?.output?.coverFilename || effectiveTarget.coverFilename}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>写入位置</span><span className={styles.kvV}>{job?.output?.displayDirectory || effectiveTarget.displayDirectory}</span></div>
          </section>

          <section className={styles.card}>
            <div className={styles.cardHead}><div className={styles.cardTitle}>渲染设置</div></div>
            <label className={styles.field}>
              <span>成片草稿</span>
              <select aria-label="选择导出草稿" value={variant?.id || ''} disabled={busy || restoringJob || activeRenderJobInFlight} onChange={(event) => { setSelectedVariantId(event.target.value); setJob(null); setTarget(null); setPackagingJob(null); setRestoringJob(true); setMessage(''); }}>
                {group.variants.map((item) => <option key={item.id} value={item.id}>成片 {item.indexNum} · {item.outputPreset.replace('x', ':')}</option>)}
              </select>
            </label>
            <div className={styles.kv}><span className={styles.kvK}>分辨率</span><span className={styles.kvV}>{variant ? `${OUTPUT_PRESETS[variant.outputPreset].width} × ${OUTPUT_PRESETS[variant.outputPreset].height} · 24 fps` : '—'}</span></div>
            <div className={styles.kv}><span className={styles.kvK}>预计时长</span><span className={styles.kvV}>{(group.totalDurationUs / 1_000_000).toFixed(2)} 秒</span></div>
            <div className={styles.checkGrid}>
              {checks.map((check) => (
                <div key={check.label} className={`${styles.checkItem} ${check.pass ? styles.checkPass : styles.checkMiss}`}>
                  <span className={styles.checkCk}><Icon name="check-circle" size={14} /></span>{check.label}
                </div>
              ))}
            </div>
            <div style={{ marginTop: 10 }}><span className={`${styles.chip} ${canExport ? styles.chipGreen : styles.chipGrey}`}>{canExport ? '可以导出' : '尚不满足条件'}</span></div>
            {variant?.issues.filter((issue) => issue.severity === 'blocking').map((issue, index) => <p key={`${issue.code}-${index}`} className={styles.exportBlocker}><Icon name="alert" size={14} />{issue.message}</p>)}
            {!group.reassembled && !project.productCode.trim() && (
              <p className={styles.exportBlocker}>
                <Icon name="alert" size={14} />
                <span>请先填写产品型号</span>
                <button type="button" className={styles.textButton} onClick={() => setProjectInfoIntent('export')}>立即填写</button>
              </p>
            )}
          </section>
        </div>

        <section className={styles.card} data-testid="mixcut-export-status-card">
          <div className={styles.cardHead}>
            <div>
              <div className={styles.cardTitle}>{restoringJob ? '正在恢复导出任务' : statusText}</div>
              <div className={styles.cardSub}>
                {packagingSucceeded
                  ? '包装版已作为唯一成片写回项目目录'
                  : packagingSkipped
                    ? '已按你的选择跳过包装，无包装原片已写回项目目录'
                    : packagingFailed
                      ? message || '包装任务失败，可重试或跳过包装直接发布原片'
                      : job?.status === 'succeeded'
                        ? packagingLinked ? '渲染完成，正在自动包装' : '文件已写回项目'
                        : message || (packagingEnabled ? '渲染完成后将自动叠加包装层并发布包装版成片' : '准备好后开始本地渲染')}
              </div>
            </div>
            {packagingEnabled ? <span className={`${styles.chip} ${styles.chipBlue}`}>自动包装已启用</span> : <span className={styles.flowHint}>导出在本地串行队列渲染，可离开页面后再回来查看。</span>}
          </div>
          <div className={styles.progBar} role="progressbar" aria-label="导出进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} style={{ marginBottom: 14 }}><i style={{ width: `${progress * 100}%` }} /></div>
          {group.reassembled && job?.output?.archiveWarning && <p className={styles.warningNotice}>{job.output.archiveWarning}<button className={styles.btn} onClick={async () => { try { const result = await readJson<{ warning: string | null }>(await fetch(`/api/reassembled-films/${group.reassembled!.id}/archive`, { method: 'POST' })); setJob({ ...job, output: { ...job.output!, archiveWarning: result.warning } }); } catch (error) { setMessage(String(error)); } }}>重试旧版归档</button></p>}
          {job?.status === 'failed' && <p className={styles.exportBlocker}>{job.errorMessage || '渲染失败'}</p>}
          {packagingFailed && packagingJob?.errorMessage && <p className={styles.exportBlocker}><Icon name="alert" size={14} />包装失败：{packagingJob.errorMessage}</p>}
          <div className={styles.ctaZone}>
            {!restoringJob && !currentRevisionExported && !activeRenderJobInFlight ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.primary} ${styles.big}`}
                disabled={busy || !canStartExport}
                onClick={() => {
                  if (group.reassembled || project.productCode.trim()) void startExport();
                  else setProjectInfoIntent('export');
                }}
              >
                <Icon name="download" size={16} />
                {group.reassembled ? (variant?.timeline.filmContent ? '导出新版本（含当前包装）' : '导出新版本（含原包装）') : project.productCode.trim() ? (historicalSucceededJob ? '重新导出当前修改' : packagingEnabled ? '开始导出（含自动包装）' : '开始导出') : '填写信息并导出'}
              </button>
            ) : null}
            {group.reassembled && job && ['queued', 'running', 'failed'].includes(job.status) && <button className={styles.btn} disabled={busy} onClick={async () => { try { await readJson(await fetch(`/api/final-edit-jobs/${job.id}/cancel`, { method: 'POST' })); setJob({ ...job, status: 'cancelled' }); setMessage('任务已取消，旧成片保留。'); } catch (error) { setMessage(String(error)); } }}>取消导出任务</button>}
            {job?.status === 'failed' && <button type="button" className={`${styles.btn} ${styles.primary}`} disabled={busy} onClick={() => void retry()}><Icon name="retry" size={15} />重试导出</button>}
            {packagingFailed && (
              <>
                <button type="button" className={`${styles.btn} ${styles.primary}`} disabled={busy} onClick={() => void retryPackaging()}><Icon name="retry" size={15} />重试包装</button>
                <button type="button" className={styles.secondaryButton} disabled={busy || skipping} onClick={() => void skipPackaging()}><Icon name="skip-forward" size={15} />{skipping ? '正在发布原片…' : '跳过包装，发布原片'}</button>
              </>
            )}
            {currentRevisionExported && job?.output && !packagingRunning && !packagingFailed && (
              <div className={styles.dlRow}>
                {packagingSucceeded && packagingJob?.output ? (
                  <>
                    <a className={styles.primaryButton} href={packagingJob.output.videoDownloadUrl}><Icon name="download" size={15} />下载成片（包装版）</a>
                    {job.output.coverDownloadUrl && <a className={styles.secondaryButton} href={job.output.coverDownloadUrl}><Icon name="image" size={15} />下载封面</a>}
                  </>
                ) : (
                  <>
                    <a className={styles.primaryButton} href={job.output.videoDownloadUrl}><Icon name="download" size={15} />{packagingSkipped ? '下载成片（无包装）' : '下载视频'}</a>
                    {job.output.coverDownloadUrl && <a className={styles.secondaryButton} href={job.output.coverDownloadUrl}><Icon name="image" size={15} />下载封面</a>}
                  </>
                )}
                {revealAvailable && <button type="button" className={styles.secondaryButton} onClick={() => void reveal()}><Icon name="folder" size={15} />在文件夹中查看</button>}
              </div>
            )}
            {currentRevisionExported && revealError && <p className={styles.exportBlocker} role="alert">{revealError}</p>}
            {historicalSucceededJob && !currentRevisionExported && (
              <div className={styles.dlRow} data-testid="mixcut-previous-export-downloads">
                <span className={styles.flowHint}>上一版可下载：</span>
                <a className={styles.secondaryButton} href={`/api/final-edit-jobs/${encodeURIComponent(historicalSucceededJob.id)}/video?download=1`}><Icon name="download" size={14} />下载上一版视频</a>
                <a className={styles.secondaryButton} href={`/api/final-edit-jobs/${encodeURIComponent(historicalSucceededJob.id)}/cover?download=1`}><Icon name="image" size={14} />下载上一版封面</a>
              </div>
            )}
            <div className={styles.dlRow}>
              <a
                className={styles.secondaryButton}
                href={`/api/final-edit-groups/${encodeURIComponent(group.id)}/download`}
                aria-disabled={zipDownloading !== null}
                onClick={(event) => {
                  event.preventDefault();
                  void downloadZipArchive('group', `/api/final-edit-groups/${encodeURIComponent(group.id)}/download`, `${predictedBaseName || '成片组'}-成片组.zip`);
                }}
              >
                <Icon name="download" size={14} />{zipDownloading === 'group' ? '正在打包整组 ZIP…' : '下载整组 ZIP'}
              </a>
              <a
                className={styles.secondaryButton}
                href={`/api/projects/${encodeURIComponent(project.id)}/creative-package`}
                aria-disabled={zipDownloading !== null}
                onClick={(event) => {
                  event.preventDefault();
                  void downloadZipArchive('project', `/api/projects/${encodeURIComponent(project.id)}/creative-package`, `${project.name || '项目'}-创作包.zip`);
                }}
              >
                <Icon name="download" size={14} />{zipDownloading === 'project' ? '正在打包项目创意包…' : '下载项目创意包'}
              </a>
            </div>
            {zipError && <p className={styles.exportBlocker} role="alert"><Icon name="alert" size={14} />{zipError}</p>}
          </div>
        </section>

        {job?.status === 'succeeded' && job.output && !packagingRunning && !packagingFailed && (
          <section className={`${styles.card} ${styles.exportResult}`} aria-label="导出结果">
            <div className={styles.cardTitle}>成片</div>
            <button
              type="button"
              className={styles.exportResultFigure}
              data-output-preset={variant?.outputPreset ?? '3x4'}
              onClick={() => setPreviewOpen(true)}
              aria-label="打开成片预览"
            >
              {job.output.coverUrl
                ? <img src={job.output.coverUrl} alt="成片封面" />
                : <span className={styles.exportResultPlaceholder}><Icon name="video" size={36} />成片已导出</span>}
              <span className={styles.exportResultPlay}><Icon name="play" size={22} /></span>
              <span className={styles.exportResultCaption}>{currentRevisionExported ? '这次的成片' : '上次导出的成片'}</span>
            </button>
            <p className={styles.exportResultHint}>{(group.totalDurationUs / 1_000_000).toFixed(1)} 秒 · {variant?.outputPreset.replace('x', ':') ?? '3:4'} · 点击成片预览</p>
          </section>
        )}
      </div>

      <FilmPreviewDialog
        open={active && previewOpen}
        onClose={() => setPreviewOpen(false)}
        items={previewItem ? [previewItem] : []}
        title="成片预览"
        subtitle={group.reassembled ? '实拍成片 · 真实导出的成片，有声音' : '真实导出的成片，有声音'}
      />

      <ProjectInfoDialog
        open={active && projectInfoIntent !== null}
        project={project}
        intent={projectInfoIntent || 'edit'}
        onClose={() => setProjectInfoIntent(null)}
        onSaved={(updatedProject) => {
          onProjectInfoChange(updatedProject);
          if (projectInfoIntent === 'export') void startExport(updatedProject.productCode);
        }}
      />
    </>
  );
}
