'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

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
  const [loadedHighResolutionSrc, setLoadedHighResolutionSrc] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const displaySrc = !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
  useEffect(() => {
    if (!previewSrc || previewSrc === src) return;
    let cancelled = false;
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      if (!cancelled) setLoadedHighResolutionSrc(src);
    };
    image.src = src;
    return () => {
      cancelled = true;
      image.onload = null;
    };
  }, [previewSrc, src]);
  return <>
    <button ref={trigger} type="button" className={styles.trigger} aria-label={`放大预览：${alt}`} onClick={() => setOpen(true)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={displaySrc}
        alt={alt}
        draggable={false}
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
