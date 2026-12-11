'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

const HIGH_RES_PREVIEW_SETTLE_MS = 120;
type ZoomStatus = 'idle' | 'loading' | 'loaded' | 'failed';
type ZoomFailure = { src: string; kind: 'permission' | 'unavailable' | 'transient' | 'decode' };
type LoadedZoom = { src: string; objectUrl: string };

function isLoginHtmlResponse(response: Response, body: string): boolean {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return false;
  try {
    const pathname = new URL(response.url, window.location.href).pathname;
    if (/(?:^|\/)team\/login(?:\/|$)/i.test(pathname)) return true;
  } catch {
    // Fall through to the visible login copy check.
  }
  return /(?:登录|登陆|sign\s*in|log\s*in)/i.test(body);
}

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
  const [loadedZoom, setLoadedZoom] = useState<LoadedZoom | null>(null);
  const [failedZoom, setFailedZoom] = useState<ZoomFailure | null>(null);
  const [zoomAttempt, setZoomAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const zoomRequest = useRef(0);
  const loadedObjectUrl = useRef<string | null>(null);
  const fixedPreview = previewMode === 'fixed';
  const displaySrc = fixedPreview
    ? src
    : !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
  const zoomPlaceholderSrc = fixedPreview ? src : (previewSrc || src);
  const previewStatus = loadedPreviewSrc === displaySrc || (displaySrc === src && loadedHighResolutionSrc === src)
    ? 'loaded'
    : failedPreviewSrc === displaySrc
      ? 'error'
      : 'loading';
  const zoomStatus: ZoomStatus = !open
    ? 'idle'
    : zoomSrc === zoomPlaceholderSrc || loadedZoom?.src === zoomSrc
      ? 'loaded'
      : failedZoom?.src === zoomSrc ? 'failed' : 'loading';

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
    if (!fixedPreview || !active || !open || zoomSrc === zoomPlaceholderSrc) return;
    const request = zoomRequest.current + 1;
    zoomRequest.current = request;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    let decoding = false;
    const fail = (kind: ZoomFailure['kind']) => {
      if (zoomRequest.current === request && !controller.signal.aborted) {
        setLoadedZoom(null);
        setFailedZoom({ src: zoomSrc, kind });
      }
    };

    void (async () => {
      try {
        // Same-origin managed image route: keep the team session cookie and let
        // the browser HTTP cache validate with If-None-Match as usual.
        const response = await fetch(zoomSrc, {
          credentials: 'include',
          signal: controller.signal,
        });
        if (!response.ok) {
          if ([401, 403].includes(response.status)) {
            void response.body?.cancel().catch(() => undefined);
            fail('permission');
            return;
          }
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('text/html')) {
            const body = await response.text();
            fail(isLoginHtmlResponse(response, body) ? 'permission' : 'unavailable');
          } else {
            void response.body?.cancel().catch(() => undefined);
            fail(response.status >= 500 || response.status === 408 || response.status === 429
              ? 'transient'
              : 'unavailable');
          }
          return;
        }
        if (!(response.headers.get('content-type') || '').toLowerCase().startsWith('image/')) {
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('text/html')) {
            const body = await response.text();
            fail(isLoginHtmlResponse(response, body) ? 'permission' : 'unavailable');
          } else {
            void response.body?.cancel().catch(() => undefined);
            fail('unavailable');
          }
          return;
        }
        const blob = await response.blob();
        if (!blob.size) {
          fail('transient');
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.decoding = 'async';
        image.fetchPriority = 'high';
        image.src = objectUrl;
        decoding = true;
        await image.decode();
        if (controller.signal.aborted || zoomRequest.current !== request) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
          return;
        }
        if (loadedObjectUrl.current) URL.revokeObjectURL(loadedObjectUrl.current);
        loadedObjectUrl.current = objectUrl;
        setLoadedZoom({ src: zoomSrc, objectUrl });
        setFailedZoom(null);
      } catch {
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
        if (!controller.signal.aborted) fail(decoding ? 'decode' : 'transient');
      }
    })();

    return () => {
      controller.abort();
      if (zoomRequest.current === request) zoomRequest.current += 1;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        if (loadedObjectUrl.current === objectUrl) loadedObjectUrl.current = null;
      }
    };
  }, [active, fixedPreview, open, zoomAttempt, zoomPlaceholderSrc, zoomSrc]);

  useEffect(() => () => {
    if (loadedObjectUrl.current) URL.revokeObjectURL(loadedObjectUrl.current);
    loadedObjectUrl.current = null;
  }, []);

  const settlePreview = (settledSrc: string) => {
    setLoadedPreviewSrc(settledSrc);
    setFailedPreviewSrc((failedSrc) => fixedPreview && failedSrc === settledSrc ? null : failedSrc);
    if (!fixedPreview && settledSrc === previewSrc) setSettledPreviewSrc(settledSrc);
  };
  const failPreview = (failedSrc: string) => setFailedPreviewSrc(failedSrc);
  const openZoom = () => {
    if (fixedPreview) {
      setLoadedZoom(null);
      setFailedZoom(null);
      setZoomAttempt((attempt) => attempt + 1);
    }
    setOpen(true);
  };
  const retryZoom = () => {
    setLoadedZoom(null);
    setFailedZoom(null);
    setZoomAttempt((attempt) => attempt + 1);
  };
  const modalImageSrc = fixedPreview
    ? zoomStatus === 'loaded' ? loadedZoom?.objectUrl || zoomSrc : zoomPlaceholderSrc
    : zoomSrc;
  const zoomFailureMessage = failedZoom?.kind === 'permission'
    ? '无权读取原图，请重新登录或联系管理员。'
    : failedZoom?.kind === 'unavailable'
      ? '原图无法读取，可重试或关闭。'
    : failedZoom?.kind === 'decode'
      ? '原图无法解码，可重试或关闭。'
      : '原图加载失败，可重试或关闭。';

  return <>
    <button
      ref={trigger}
      type="button"
      className={styles.trigger}
      aria-label={`放大预览：${alt}`}
      aria-busy={fixedPreview ? previewStatus === 'loading' : undefined}
      data-preview-mode={previewMode}
      data-preview-status={fixedPreview ? previewStatus : undefined}
      onClick={openZoom}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={displaySrc}
        alt={alt}
        draggable={false}
        data-load-state={fixedPreview ? previewStatus : undefined}
        onLoad={() => settlePreview(displaySrc)}
        onError={fixedPreview ? () => failPreview(displaySrc) : () => settlePreview(displaySrc)}
        data-preview-tier={fixedPreview || displaySrc !== src ? 'preview' : 'full'}
      />
      <span className={styles.hint}><Icon name="search" size={14} />点击放大</span>
      {fixedPreview && previewStatus === 'loading' ? <span className={styles.previewState} role="status">正在加载预览…</span> : null}
      {fixedPreview && previewStatus === 'error' ? (
        <span className={`${styles.previewState} ${styles.previewStateError}`} role="alert">
          预览加载失败，点击查看原图
        </span>
      ) : null}
    </button>
    {active && open && createPortal(
      <Dialog open title={alt} width="wide" onClose={close}>
        <div className={styles.stage} data-zoom-status={fixedPreview ? zoomStatus : undefined}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={modalImageSrc}
            alt={`${alt} · 大图`}
            data-zoom-state={fixedPreview ? zoomStatus === 'loaded' ? 'original' : 'preview' : undefined}
          />
          {fixedPreview && zoomStatus === 'loading' ? (
            <span className={styles.zoomState} role="status">正在读取原图…</span>
          ) : null}
          {fixedPreview && zoomStatus === 'failed' ? (
            <span className={`${styles.zoomState} ${styles.zoomError}`} role="alert">
              <span>{zoomFailureMessage}</span>
              {failedZoom?.kind !== 'permission' ? (
                <button type="button" className="cap" onClick={retryZoom}>重试</button>
              ) : null}
            </span>
          ) : null}
        </div>
      </Dialog>, document.body,
    )}
  </>;
}
