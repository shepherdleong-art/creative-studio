'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

const HIGH_RES_PREVIEW_SETTLE_MS = 120;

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
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const displaySrc = !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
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
        <div className={styles.stage}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={zoomSrc} alt={`${alt} · 大图`} />
        </div>
      </Dialog>, document.body,
    )}
  </>;
}
