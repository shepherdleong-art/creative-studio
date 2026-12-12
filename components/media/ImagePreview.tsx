'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import styles from './image-preview.module.css';

const HIGH_RES_PREVIEW_SETTLE_MS = 120;
type ZoomLoadStatus = 'loading' | 'ready' | 'failed';

type PreviewState = { src: string; status: 'loaded' | 'error' };
type ZoomFailure = 'permission' | 'unavailable' | 'transient' | 'decode';
type ZoomResult = { status: 'loaded'; objectUrl: string } | { status: 'failed'; kind: ZoomFailure };

const zoomFailureMessages: Record<ZoomFailure, string> = {
  permission: '无权读取原图，请重新登录或联系管理员。',
  unavailable: '原图无法读取，可重试或关闭。',
  decode: '原图无法解码，可重试或关闭。',
  transient: '原图加载失败，可重试或关闭。',
};

async function classifyZoomFailure(response: Response): Promise<ZoomFailure> {
  if (response.ok && response.headers.get('content-type')?.toLowerCase().includes('text/html')) {
    const pathname = new URL(response.url, window.location.href).pathname;
    const body = await response.text();
    const loginPage = /(?:^|\/)team\/login(?:\/|$)/i.test(pathname)
      || /<title\b[^>]*>[^<]*(?:登录|登陆|sign\s*in|log\s*in)[^<]*<\/title>/i.test(body)
      || /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(body);
    return loginPage ? 'permission' : 'unavailable';
  }
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) return 'permission';
  if (response.status >= 500 || response.status === 408 || response.status === 429) return 'transient';
  return 'unavailable';
}

// 每次打开或更换原图都独立拥有请求和对象 URL，离开当前步骤时一并释放。
function ZoomImage({ src, placeholder, alt }: { src: string; placeholder?: string; alt: string }) {
  const [result, setResult] = useState<ZoomResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fetchOriginal = Boolean(placeholder && placeholder !== src);

  useEffect(() => {
    if (!fetchOriginal) return;
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    const fail = (kind: ZoomFailure) => {
      if (!signal.aborted) setResult({ status: 'failed', kind });
    };

    void (async () => {
      try {
        const response = await fetch(src, { credentials: 'include', signal });
        if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
          fail(await classifyZoomFailure(response));
          return;
        }
        const blob = await response.blob();
        if (signal.aborted) return;
        if (!blob.size) {
          fail('transient');
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.decoding = 'async';
        image.fetchPriority = 'high';
        image.src = objectUrl;
        await image.decode();
        if (!signal.aborted) setResult({ status: 'loaded', objectUrl });
      } catch {
        if (signal.aborted) return;
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = undefined;
          fail('decode');
        } else {
          fail('transient');
        }
      }
    })();

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      // React Activity 隐藏时会断开 effect 并保留状态，恢复后先展示缩略图。
      setResult(null);
    };
  }, [attempt, fetchOriginal, src]);

  const retry = () => {
    setResult(null);
    setAttempt((current) => current + 1);
  };
  const status = fetchOriginal ? result?.status ?? 'loading' : 'loaded';
  const imageSrc = result?.status === 'loaded' ? result.objectUrl : placeholder || src;
  return (
    <div className={styles.stage} data-zoom-status={placeholder ? status : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={imageSrc}
        alt={`${alt} · 大图`}
        data-zoom-state={placeholder ? status === 'loaded' ? 'original' : 'preview' : undefined}
      />
      {status === 'loading' ? (
        <span className={styles.zoomState} role="status">正在读取原图…</span>
      ) : null}
      {result?.status === 'failed' ? (
        <span className={`${styles.zoomState} ${styles.zoomError}`} role="alert">
          <span>{zoomFailureMessages[result.kind]}</span>
          {result.kind !== 'permission' ? (
            <button type="button" className="cap" onClick={retry}>重试</button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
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
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [zoomLoad, setZoomLoad] = useState<{ src: string; status: ZoomLoadStatus } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const close = useCallback(() => {
    restoreFocus.current = true;
    setOpen(false);
    setZoomLoad((current) => current?.status === 'failed' ? null : current);
  }, []);
  useEffect(() => {
    if (open || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus();
  }, [open]);
  const fixedPreview = previewMode === 'fixed';
  const displaySrc = fixedPreview || !previewSrc || previewSrc === src || loadedHighResolutionSrc === src ? src : previewSrc;
  const zoomUsesDisplayedImage = !zoomSrc || zoomSrc === displaySrc;
  const zoomReady = zoomLoad?.src === zoomSrc && zoomLoad.status === 'ready';
  const zoomStatus: ZoomLoadStatus = zoomUsesDisplayedImage
    ? 'ready'
    : zoomLoad?.src === zoomSrc
      ? zoomLoad.status
      : 'loading';
  const showOriginal = zoomStatus === 'ready';
  const dialogSrc = showOriginal ? (zoomSrc || displaySrc) : displaySrc;
  const previewStatus = preview?.src === displaySrc ? preview.status : 'loading';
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
    if (fixedPreview || !active || !open || !zoomSrc || zoomUsesDisplayedImage || zoomReady) return;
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
  }, [active, fixedPreview, open, zoomSrc, zoomUsesDisplayedImage, zoomReady]);
  const settlePreview = (status: PreviewState['status']) => {
    if (fixedPreview) setPreview({ src: displaySrc, status });
    else if (displaySrc === previewSrc) setSettledPreviewSrc(displaySrc);
  };

  return <>
    <button
      ref={trigger}
      type="button"
      className={styles.trigger}
      aria-label={`放大预览：${alt}`}
      aria-busy={fixedPreview ? previewStatus === 'loading' : undefined}
      data-preview-mode={previewMode}
      data-preview-status={fixedPreview ? previewStatus : undefined}
      onClick={() => setOpen(true)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={displaySrc}
        src={displaySrc}
        alt={alt}
        draggable={false}
        data-load-state={fixedPreview ? previewStatus : undefined}
        onLoad={() => settlePreview('loaded')}
        onError={() => settlePreview('error')}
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
        {fixedPreview ? <ZoomImage key={zoomSrc} src={zoomSrc} placeholder={src} alt={alt} /> : (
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
        )}
      </Dialog>, document.body,
    )}
  </>;
}
