'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';

export type ToastTone = 'info' | 'ok' | 'warn' | 'fail';
export type ToastNotify = (message: string, tone?: ToastTone) => void;

interface ToastMessage {
  id: number;
  message: string;
  tone: ToastTone;
}

export function useToast() {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const nextId = useRef(0);
  const notify = useCallback<ToastNotify>((message, tone = 'info') => {
    const toast = { id: ++nextId.current, message, tone };
    setToasts((current) => [...current, toast]);
  }, []);
  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);
  return { notify, toasts, dismiss };
}

const toneClass = {
  info: 'border-s-run',
  ok: 'border-s-ok',
  warn: 'border-s-warn',
  fail: 'border-s-fail',
} satisfies Record<ToastTone, string>;

function Toast({ toast, dismiss }: { toast: ToastMessage; dismiss: (id: number) => void }) {
  const urgent = toast.tone === 'warn' || toast.tone === 'fail';
  useEffect(() => {
    const timer = window.setTimeout(() => dismiss(toast.id), urgent ? 6000 : 3000);
    return () => window.clearTimeout(timer);
  }, [dismiss, toast.id, urgent]);

  return (
    <div className={`pointer-events-auto flex shrink-0 items-center gap-2 rounded-card border border-s-4 border-hairline bg-card py-2 pr-2 pl-3 ${toneClass[toast.tone]}`}>
      <p role={urgent ? 'alert' : 'status'} className="min-w-0 flex-1 text-body wrap-anywhere">{toast.message}</p>
      {urgent ? (
        <button type="button" className="icon-btn shrink-0" aria-label="关闭提示" onClick={() => dismiss(toast.id)}>
          <Icon name="close" size={16} />
        </button>
      ) : null}
    </div>
  );
}

export function ToastViewport({ toasts, dismiss }: { toasts: ToastMessage[]; dismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return createPortal(
    <div className="pointer-events-none fixed top-48 right-3 z-[120] flex max-h-[calc(100dvh-13rem)] w-[min(24rem,calc(100vw-1.5rem))] flex-col gap-2 overflow-y-auto rounded-card [[data-deployment-mode=server]_&]:top-32 [[data-deployment-mode=server]_&]:max-h-[calc(100dvh-9rem)]">
      {toasts.map((toast) => <Toast key={toast.id} toast={toast} dismiss={dismiss} />)}
    </div>,
    document.body,
  );
}
