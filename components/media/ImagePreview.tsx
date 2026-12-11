'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

const HIGH_RES_PREVIEW_SETTLE_MS = 120;

type ZoomLoadStatus = 'loading' | 'ready' | 'failed';

/**
 * Comparison surface with an optional cached placeholder. The high-resolution
 * display copy is decoded off-DOM before swapping; the zoom dialog always uses
 * the untouched original source, but shows the already-authorized preview while
 * that original is still loading.
 */
export default function ImagePreview({
  src,
  previewSrc,
  zoomSrc = src,
  alt,
  active = true,
}: {
  src: string;
  previewSrc?: string;
  zoomSrc?: string;
  alt: string;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [settledPreviewSrc, setSettledPreviewSrc] = useState<string | null>(null);
  const [loadedHighResolutionSrc, setLoadedHighResolutionSrc] = useState<string | null>(null);
  const [zoomLoad, setZoomLoad] = useState<{ src: string; status: ZoomLoadStatus } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const close = () => {
    restoreFocus.current = true;
    setOpen(false);
    setZoomLoad((current) => current?.status === 'failed' ? null : current);
  };
  useEffect(() => {
    if (open || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus();
  }, [open]);
  const displaySrc = !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
  const zoomUsesDisplayedImage = !zoomSrc || zoomSrc === displaySrc;
  const zoomReady = zoomLoad?.src === zoomSrc && zoomLoad.status === 'ready';
  const zoomStatus: ZoomLoadStatus = zoomUsesDisplayedImage
    ? 'ready'
    : zoomLoad?.src === zoomSrc
      ? zoomLoad.status
      : 'loading';
  const showOriginal = zoomStatus === 'ready';
  const dialogSrc = showOriginal ? (zoomSrc || displaySrc) : displaySrc;
  useEffect(() => {
    if (!active || !previewSrc || previewSrc === src || loadedHighResolutionSrc === src || settledPreviewSrc !== previewSrc) return;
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
  }, [active, loadedHighResolutionSrc, previewSrc, settledPreviewSrc, src]);
  useEffect(() => {
    if (!active || !open || !zoomSrc || zoomUsesDisplayedImage || zoomReady) return;
    let cancelled = false;
    const image = new Image();
    image.decoding = 'async';
    image.fetchPriority = 'high';
    const settle = () => {
      if (!cancelled) setZoomLoad({ src: zoomSrc, status: 'ready' });
    };
    const fail = () => {
      if (!cancelled) setZoomLoad({ src: zoomSrc, status: 'failed' });
    };
    image.onload = () => {
      if (typeof image.decode === 'function') {
        void image.decode().then(settle, fail);
      } else {
        settle();
      }
    };
    image.onerror = fail;
    image.src = zoomSrc;
    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    };
  }, [active, open, zoomSrc, zoomUsesDisplayedImage, zoomReady]);
  const settlePreview = () => { if (displaySrc === previewSrc) setSettledPreviewSrc(displaySrc); };
  return <>
    <button ref={trigger} type="button" className={styles.trigger} aria-label={`放大预览：${alt}`} onClick={() => setOpen(true)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={displaySrc}
        alt={alt}
        draggable={false}
        onLoad={settlePreview}
        onError={settlePreview}
        data-preview-tier={displaySrc === src ? 'full' : 'preview'}
      />
      <span className={styles.hint}><Icon name="search" size={14} />点击放大</span>
    </button>
    {active && open && createPortal(
      <Dialog open title={alt} width="wide" onClose={close}>
        <div
          className={styles.stage}
          data-testid="image-preview-stage"
          style={displaySrc ? { backgroundImage: `url(${JSON.stringify(displaySrc)})` } : undefined}
        >
          {dialogSrc ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={dialogSrc}
                alt={`${alt} · 大图`}
                data-zoom-tier={showOriginal ? 'original' : 'preview'}
                data-zoom-status={zoomStatus}
                onError={() => {
                  if (showOriginal) setZoomLoad({ src: zoomSrc, status: 'failed' });
                }}
              />
              {zoomStatus === 'loading' ? <span className={styles.zoomStatus} role="status">正在加载原图…</span> : null}
              {zoomStatus === 'failed' ? <span className={styles.zoomStatus} role="status">原图加载失败，当前显示预览图</span> : null}
            </>
          ) : (
            <span className={styles.zoomStatus} role="status">暂无可显示的预览</span>
          )}
        </div>
      </Dialog>, document.body,
    )}
  </>;
}
