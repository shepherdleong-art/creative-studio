'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

const HIGH_RES_PREVIEW_SETTLE_MS = 120;
type ZoomStatus = 'idle' | 'loading' | 'loaded' | 'failed';

/**
 * Comparison surface with an optional cached placeholder. The high-resolution
 * display copy is decoded off-DOM before swapping; the zoom dialog always uses
 * the untouched original source.
 */
export default function ImagePreview({
  src,
  previewSrc,
  zoomSrc = src,
  alt,
  active = true,
  previewMode = 'progressive',
}: {
  src: string;
  previewSrc?: string;
  zoomSrc?: string;
  alt: string;
  active?: boolean;
  /** fixed 只显示传入的 src；progressive 保留个人版 480→1280 的懒升级。 */
  previewMode?: 'progressive' | 'fixed';
}) {
  const [open, setOpen] = useState(false);
  const [settledPreviewSrc, setSettledPreviewSrc] = useState<string | null>(null);
  const [loadedHighResolutionSrc, setLoadedHighResolutionSrc] = useState<string | null>(null);
  const [loadedPreviewSrc, setLoadedPreviewSrc] = useState<string | null>(null);
  const [failedPreviewSrc, setFailedPreviewSrc] = useState<string | null>(null);
  const [loadedZoomSrc, setLoadedZoomSrc] = useState<string | null>(null);
  const [failedZoomSrc, setFailedZoomSrc] = useState<string | null>(null);
  const [zoomAttempt, setZoomAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const zoomRequest = useRef(0);
  const fixedPreview = previewMode === 'fixed';
  const displaySrc = fixedPreview
    ? src
    : !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
  const zoomPlaceholderSrc = fixedPreview ? src : (previewSrc || src);
  const previewStatus = failedPreviewSrc === displaySrc
    ? 'error'
    : loadedPreviewSrc === displaySrc || (displaySrc === src && loadedHighResolutionSrc === src)
      ? 'loaded'
      : 'loading';
  const zoomStatus: ZoomStatus = !open
    ? 'idle'
    : zoomSrc === zoomPlaceholderSrc || loadedZoomSrc === zoomSrc
      ? 'loaded'
      : failedZoomSrc === zoomSrc ? 'failed' : 'loading';

  const close = useCallback(() => {
    zoomRequest.current += 1;
    setOpen(false);
    trigger.current?.focus();
  }, []);

  useEffect(() => {
    if (fixedPreview || !active || !previewSrc || previewSrc === src || loadedHighResolutionSrc === src || settledPreviewSrc !== previewSrc) return;
    let cancelled = false;
    let started = false;
    let idle: number | undefined;
    const image = new Image();
    image.decoding = 'async';
    image.fetchPriority = 'low';
    image.onload = () => {
      if (!cancelled) setLoadedHighResolutionSrc(src);
    };
    const start = () => {
      started = true;
      image.src = src;
    };
    // Skip the upgrade for previews the user quickly navigates past.
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idle = window.requestIdleCallback(start, { timeout: 200 });
      } else {
        start();
      }
    }, HIGH_RES_PREVIEW_SETTLE_MS);
    return () => {
      cancelled = true;
      image.onload = null;
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (started && !image.complete) image.removeAttribute('src');
    };
  }, [active, fixedPreview, loadedHighResolutionSrc, previewSrc, settledPreviewSrc, src]);

  useEffect(() => {
    if (!active || !open) return;
    if (zoomSrc === zoomPlaceholderSrc) return;
    const request = zoomRequest.current + 1;
    zoomRequest.current = request;
    const image = new Image();
    image.decoding = 'async';
    image.fetchPriority = 'high';
    image.onload = () => {
      if (zoomRequest.current === request) {
        setLoadedZoomSrc(zoomSrc);
        setFailedZoomSrc(null);
      }
    };
    image.onerror = () => {
      if (zoomRequest.current === request) {
        setLoadedZoomSrc(null);
        setFailedZoomSrc(zoomSrc);
      }
    };
    image.src = zoomSrc;
    return () => {
      if (zoomRequest.current === request) zoomRequest.current += 1;
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    };
  }, [active, open, zoomAttempt, zoomPlaceholderSrc, zoomSrc]);

  const settlePreview = () => {
    setLoadedPreviewSrc(displaySrc);
    if (!fixedPreview && displaySrc === previewSrc) setSettledPreviewSrc(displaySrc);
  };
  const failPreview = () => setFailedPreviewSrc(displaySrc);
  const openZoom = () => {
    setLoadedZoomSrc(null);
    setFailedZoomSrc(null);
    setZoomAttempt((attempt) => attempt + 1);
    setOpen(true);
  };
  const retryZoom = () => {
    setLoadedZoomSrc(null);
    setFailedZoomSrc(null);
    setZoomAttempt((attempt) => attempt + 1);
  };
  const modalImageSrc = zoomStatus === 'loaded' ? zoomSrc : zoomPlaceholderSrc;

  return <>
    <button
      ref={trigger}
      type="button"
      className={styles.trigger}
      aria-label={`放大预览：${alt}`}
      aria-busy={previewStatus === 'loading'}
      data-preview-mode={previewMode}
      data-preview-status={previewStatus}
      onClick={openZoom}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={displaySrc}
        alt={alt}
        draggable={false}
        data-load-state={previewStatus}
        onLoad={settlePreview}
        onError={failPreview}
        data-preview-tier={fixedPreview || displaySrc !== src ? 'preview' : 'full'}
      />
      <span className={styles.hint}><Icon name="search" size={14} />点击放大</span>
      {previewStatus === 'loading' ? <span className={styles.previewState} role="status">正在加载预览…</span> : null}
      {previewStatus === 'error' ? (
        <span className={`${styles.previewState} ${styles.previewStateError}`} role="alert">
          预览加载失败，点击查看原图
        </span>
      ) : null}
    </button>
    {active && open && createPortal(
      <Dialog open title={alt} width="wide" onClose={close}>
        <div className={styles.stage} data-zoom-status={zoomStatus}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={modalImageSrc}
            alt={`${alt} · 大图`}
            data-zoom-state={zoomStatus === 'loaded' ? 'original' : 'preview'}
          />
          {zoomStatus === 'loading' ? (
            <span className={styles.zoomState} role="status">正在读取原图…</span>
          ) : null}
          {zoomStatus === 'failed' ? (
            <span className={`${styles.zoomState} ${styles.zoomError}`} role="alert">
              <span>原图加载失败，可重试或关闭。</span>
              <button type="button" className="cap" onClick={retryZoom}>重试</button>
            </span>
          ) : null}
        </div>
      </Dialog>, document.body,
    )}
  </>;
}
