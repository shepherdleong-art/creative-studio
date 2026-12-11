'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import type { BatchOutputPoolAssetView } from '@/lib/batch-production/output-arrangement';
import type { MaterialDragItem } from './types';
import styles from './batch-unified-review.module.css';
import {
  ControlledUploadHint,
  ControlledUploadProgress,
  useControlledUploads,
} from '@/components/team/ControlledUploads';
import type { RemoteUploadTarget } from '@/desktop/bridge-types';
import { VIDEO_FILE_ACCEPT } from '@/lib/video-file-types';

export interface BatchReviewPoolDockProps {
  projectId: string;
  batchId: string;
  selectedPlanId: string | null;
  poolAssets: BatchOutputPoolAssetView[];
  focusedAssetId: string | null;
  onSelectFocusedAsset: (assetId: string | null) => void;
  onPreviewAsset: (asset: BatchOutputPoolAssetView | null) => void;
  onAssetImported?: () => void;
}

function PoolScrubPoster({ asset }: { asset: BatchOutputPoolAssetView }) {
  const [hovering, setHovering] = useState(false);
  const [ratio, setRatio] = useState(0);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const cached = useRef<{ etag: string; blob: Blob } | null>(null);
  const entry = useRef(0);
  const hoveredEntry = useRef<number | null>(null);
  const displayUrl = useRef<string | null>(null);
  const active = useRef<{ controller: AbortController; entry: number } | null>(null);
  const clearDisplay = useCallback(() => {
    if (displayUrl.current) URL.revokeObjectURL(displayUrl.current);
    displayUrl.current = null;
  }, []);
  const release = useCallback(() => {
    const previous = active.current;
    active.current = null;
    hoveredEntry.current = null;
    cached.current = null;
    previous?.controller.abort();
    clearDisplay();
  }, [clearDisplay]);
  useEffect(() => release, [release]);

  const load = (entryId: number) => {
    const job = { controller: new AbortController(), entry: entryId };
    active.current = job;
    void (async () => {
      try {
        const response = await fetch(asset.scrubStripUrl!, {
          cache: 'no-cache', credentials: 'same-origin', signal: job.controller.signal,
          headers: cached.current ? { 'If-None-Match': cached.current.etag } : undefined,
        });
        const previous = cached.current;
        if (response.status !== 304 && (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/webp'))) throw new Error('strip unavailable');
        const blob = response.status === 304 ? previous?.blob : await response.blob();
        if (job.controller.signal.aborted || active.current !== job) return;
        if (!blob) throw new Error('strip cache unavailable');
        const etag = response.headers.get('ETag') ?? (response.status === 304 ? previous?.etag : null);
        cached.current = etag ? { etag, blob } : null;
        if (hoveredEntry.current !== job.entry) return;
        const url = URL.createObjectURL(blob);
        displayUrl.current = url;
        const image = new Image();
        image.src = url;
        try { await image.decode(); } catch {
          // Leaving may revoke the display URL during decode; keep the completed HTTP cache.
          if (displayUrl.current === url) clearDisplay();
          return;
        }
        if (!job.controller.signal.aborted && active.current === job && hoveredEntry.current === job.entry && displayUrl.current === url) setImageUrl(url);
      } catch {
        if (active.current === job) { cached.current = null; clearDisplay(); setImageUrl(null); }
      } finally {
        if (active.current === job) {
          active.current = null;
          // A new entry may join the in-flight fetch, but needs its OWN server check before display.
          if (hoveredEntry.current !== null && hoveredEntry.current !== job.entry) load(hoveredEntry.current);
        }
      }
    })();
  };
  const enter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!asset.scrubStripUrl || event.pointerType === 'touch') return;
    clearDisplay();
    setImageUrl(null);
    setHovering(true);
    hoveredEntry.current = ++entry.current;
    // Single fetch per card. A completed cache still revalidates on EVERY new entry.
    if (!active.current) load(hoveredEntry.current);
  };
  const leave = () => {
    hoveredEntry.current = null;
    clearDisplay();
    setImageUrl(null);
    setHovering(false);
    setRatio(0);
  };
  const index = Math.min(9, Math.max(0, Math.floor(ratio * 10)));
  const time = (asset.durationSec ?? 0) * ratio;
  return (
    <div className={styles.poolPoster} onPointerEnter={enter} onPointerLeave={leave}
      onPointerMove={event => {
        if (!asset.scrubStripUrl) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width > 0) {
          const nextRatio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          const nextIndex = Math.min(9, Math.floor(nextRatio * 10));
          // Continuous pointer events can defer React's commit past the next paint.
          if (stripRef.current) {
            stripRef.current.style.backgroundPosition = `${nextIndex * 100 / 9}% 0%`;
            stripRef.current.dataset.scrubFrame = String(nextIndex);
          }
          setRatio(nextRatio);
        }
      }}>
      {asset.thumbnailUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={asset.thumbnailUrl} alt={asset.displayName} loading="lazy" draggable={false} />
      ) : <div className="flex h-full w-full items-center justify-center text-[10px] text-ink-tertiary">无封面</div>}
      {hovering && imageUrl && <div ref={stripRef} className={styles.poolPosterStrip} data-scrub-frame={index}
        style={{ backgroundImage: `url("${imageUrl}")`, backgroundPosition: `${index * 100 / 9}% 0%` }} />}
      {hovering && <>
        <div className={styles.poolPosterScrubBar}><div className={styles.poolPosterScrubProgress} style={{ width: `${ratio * 100}%` }} /></div>
        <span className={styles.poolPosterTimeTag}>{Math.floor(time / 60)}:{(time % 60).toFixed(1).padStart(4, '0')}</span>
      </>}
      <span className="absolute top-1.5 left-1.5 rounded bg-media-scrim px-1.5 py-0.5 text-[9px] font-medium text-media-foreground">
        {asset.durationSec != null ? `${asset.durationSec.toFixed(1)}s` : '未知'}
      </span>
    </div>
  );
}

export default function BatchReviewPoolDock({
  projectId,
  batchId,
  selectedPlanId,
  poolAssets,
  focusedAssetId,
  onSelectFocusedAsset,
  onPreviewAsset,
  onAssetImported,
}: BatchReviewPoolDockProps) {
  const [tab, setTab] = useState<'opening' | 'body'>('opening');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTarget = useMemo<RemoteUploadTarget>(() => ({
    resourceType: 'project',
    resourceId: projectId,
    targetKind: 'batch_asset',
    role: tab,
  }), [projectId, tab]);
  const videoUploads = useControlledUploads({
    target: uploadTarget,
    onCompleted: onAssetImported,
  });
  const remoteImport = videoUploads.mode !== 'local';

  const openingCount = useMemo(() => poolAssets.filter((a) => a.role === 'opening').length, [poolAssets]);
  const bodyCount = useMemo(() => poolAssets.filter((a) => (a.role ?? 'body') === 'body').length, [poolAssets]);

  // Group assets by role
  const filteredAssets = useMemo(() => {
    return poolAssets.filter((asset) => {
      const assetRole = asset.role ?? 'body';
      return assetRole === tab;
    });
  }, [poolAssets, tab]);

  const handleUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    setUploading(true);
    setUploadError(null);
    try {
      const failures: string[] = [];
      for (const file of Array.from(files)) {
        try {
          const formData = new FormData();
          formData.append('projectId', projectId);
          formData.append('batchId', batchId);
          formData.append('role', tab);
          formData.append('files', file);
          const response = await fetch(`/api/batch-production/assets/import?projectId=${encodeURIComponent(projectId)}`, {
            method: 'POST',
            body: formData,
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.message || `上传失败 (${response.status})`);
        } catch (error) {
          failures.push(`${file.name}：${error instanceof Error ? error.message : '上传失败'}`);
        }
      }
      onAssetImported?.();
      if (failures.length) throw new Error(failures.join('；'));
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '上传失败');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <section
      className={`${styles.dock} h-full`}
      aria-label="素材池"
      onDragOver={(event) => {
        if (remoteImport && videoUploads.canImport) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!remoteImport || !videoUploads.canImport) return;
        event.preventDefault();
        const files = Array.from(event.dataTransfer.files);
        if (files.length) void videoUploads.drop(files).catch(() => undefined);
      }}
    >
      {/* v14:素材池标题 + 添加素材 */}
      <div className={styles.dockHead}>
        <h3 className="text-xs font-semibold text-ink">素材池 · 本项目</h3>
        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept={VIDEO_FILE_ACCEPT}
            multiple
            className="hidden"
            onChange={handleUpload}
            disabled={remoteImport || !videoUploads.canImport}
          />
          <button
            type="button"
            className="btn-primary flex h-7 items-center gap-1 px-2.5 text-[11px]"
            disabled={uploading || videoUploads.busy || !videoUploads.canImport && remoteImport}
            onClick={() => {
              if (remoteImport) void videoUploads.choose().catch(() => undefined);
              else fileInputRef.current?.click();
            }}
          >
            <Icon name="plus" size={12} />
            <span>{uploading || videoUploads.busy ? '导入中…' : '添加素材'}</span>
          </button>
        </div>
      </div>
      <div className="px-3 pt-2">
        <ControlledUploadHint controller={videoUploads} />
        <ControlledUploadProgress controller={videoUploads} className="mt-1.5" />
      </div>

      {/* v14:开场/正文页签,数量动态变化(M-01)。外观对齐原型 .seg.sm：轨道底 + 白块选中。 */}
      <div className="px-3 pt-2.5">
        <div className="seg seg-small" role="group" aria-label="素材分类">
          <button
            type="button"
            className="flex-1"
            aria-pressed={tab === 'opening'}
            onClick={() => setTab('opening')}
          >
            开场素材库 · {openingCount}
          </button>
          <button
            type="button"
            className="flex-1"
            aria-pressed={tab === 'body'}
            onClick={() => setTab('body')}
          >
            正文素材库 · {bodyCount}
          </button>
        </div>
        <p className="mt-1.5 px-0.5 text-[10px] leading-relaxed text-ink-tertiary">
          {tab === 'opening' ? (
            <>✓ {openingCount} 份开场素材 <span className="opacity-80">生成后自动归库 · 新批次首镜分散取用</span></>
          ) : (
            <>✓ {bodyCount} 份正文素材 <span className="opacity-80">拖到片段上替换 · 左缘间隙插入 · 末尾追加</span></>
          )}
        </p>
      </div>

      {uploadError && (
        <div className="bg-fail/10 px-3 py-1.5 text-xs text-fail flex items-center justify-between">
          <span>{uploadError}</span>
          <button type="button" onClick={() => setUploadError(null)}>×</button>
        </div>
      )}

      <div className={styles.poolGrid}>
        {filteredAssets.map((asset) => {
          const isFocused = focusedAssetId === asset.assetId;
          // v14 卡片用量:视频轨道引用总次数与涉及成片数(封面不计入,全批次口径)
          const totalUses = Object.values(asset.useCountByPlanId).reduce((sum, count) => sum + count, 0);
          const filmCount = Object.values(asset.useCountByPlanId).filter((count) => count > 0).length;
          const isCover = selectedPlanId ? asset.coverUsedByPlanIds.includes(selectedPlanId) : false;

          return (
            <article
              key={asset.assetId}
              className={`${styles.poolCard} ${isFocused ? styles.poolCardFocused : ''}`}
              draggable
              onDragStart={(e) => {
                const item: MaterialDragItem = {
                  assetId: asset.assetId,
                  displayName: asset.displayName,
                  durationSec: asset.durationSec,
                  thumbnailUrl: asset.thumbnailUrl,
                  previewUrl: asset.previewUrl,
                };
                e.dataTransfer.setData('application/json', JSON.stringify(item));
                e.dataTransfer.effectAllowed = 'copyMove';
              }}
            >
              <PoolScrubPoster key={`${asset.assetId}:${asset.contentFingerprint}:${asset.scrubStripUrl}`} asset={asset} />

              <div className={styles.poolCardBody}>
                <h4 className="truncate text-xs font-medium text-ink" title={asset.displayName}>
                  {asset.displayName}
                </h4>

                <div className="flex flex-wrap items-center gap-1 text-[9px] text-ink-tertiary">
                  <span>
                    已用 {totalUses} 次 · {filmCount} 条成片
                  </span>
                  {isCover && (
                    <span className="rounded-full bg-accent/10 px-1.5 py-0.2 text-accent">
                      当前封面
                    </span>
                  )}
                </div>

                <div className={styles.poolCardActions}>
                  <button
                    type="button"
                    className={styles.poolCardButton}
                    onClick={() => onPreviewAsset(asset)}
                  >
                    <span aria-hidden="true" className={styles.poolPlayIcon}>▶</span>预览
                  </button>
                  <button
                    type="button"
                    className={styles.poolCardButton}
                    aria-pressed={isFocused}
                    title={isFocused ? '取消时间轴上的红色高亮' : '用红色高亮时间轴中使用此素材的所有片段'}
                    onClick={() => onSelectFocusedAsset(isFocused ? null : asset.assetId)}
                  >
                    {isFocused ? '取消高亮' : '高亮定位'}
                  </button>
                </div>
              </div>
            </article>
          );
        })}

        {filteredAssets.length === 0 && (
          <div className="col-span-full py-12 text-center text-xs text-ink-tertiary">
            {tab === 'opening' ? '开场素材库暂无素材，点击右上角「添加素材」' : '正文素材库暂无素材'}
          </div>
        )}
      </div>

      {/* v14 底部:悬浮提示 + 自动取用规则入口 */}
      <div className={styles.poolFooter}>
        <span className="text-[10px] text-ink-tertiary">悬浮左右滑动，浏览素材画面</span>
        <button
          type="button"
          className="text-[10px] text-ink-secondary hover:text-accent transition"
          onClick={() => setRulesOpen(true)}
        >
          自动取用规则 ⓘ
        </button>
      </div>

      {/* 开场素材库 · 自动归库与调用规则说明(真实行为,非演示) */}
      {rulesOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pool-rules-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setRulesOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-surface p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-hairline pb-3">
              <h3 id="pool-rules-title" className="font-semibold text-ink">开场素材库 · 自动归库与调用</h3>
              <button type="button" className="btn-secondary h-7 w-7 p-0" onClick={() => setRulesOpen(false)}>×</button>
            </div>
            <div className="space-y-2 text-xs leading-relaxed text-ink-secondary">
              <p className="font-medium text-ink">你只需要生成开场，后面直接复用。</p>
              <ol className="list-decimal pl-4 space-y-1">
                <li>自定义生成的开场视频，生成成功后自动归入本项目 / 开场素材库；</li>
                <li>下一次批量生产的首镜自动从开场库分散取用，其余镜头从正文库分配；</li>
                <li>归库幂等：重试或刷新不会重复登记；</li>
                <li>新增开场只影响后续批次与显式编辑，不会重排已生成的成片。</li>
              </ol>
              <p>库内只显示生成成功、可用的视频；未生成完成的开场不参与分配。也可以通过「添加素材」手工导入到当前分类。</p>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
