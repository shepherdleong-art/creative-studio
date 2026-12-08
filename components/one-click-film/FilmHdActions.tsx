'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ToolbarButton } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import { describeHdSources, formatHdElapsed, isHdSourcePending, type HdPlan, type HdStatusSummary } from '@/lib/one-click-film/hd';
import type { FilmReview } from './ReviewStage';
import styles from './one-click-film.module.css';

export { describeHdSources, isHdSourcePending, type HdStatusSummary };

const HD_POLL_INTERVAL_MS = 30_000;

export function HdElapsedText({ sinceMs }: { sinceMs: number | null }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (sinceMs === null) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sinceMs]);
  if (sinceMs === null) return null;
  const elapsed = formatHdElapsed(sinceMs, nowMs);
  return elapsed ? <span className="tnum"> · {elapsed}</span> : null;
}

async function readHdPlan(response: Response) {
  const result = await response.json() as { hd?: HdPlan | null; message?: string; error?: string };
  if (!response.ok) throw new Error(result.message || result.error || '高清操作失败');
  return result.hd ?? null;
}

export function FilmHdActions({ projectId, review, busy, reload, onError, onStatusChange }: {
  projectId: string;
  review: Pick<FilmReview, 'entryCode' | 'hdVideoUrl' | 'hdApproved'>;
  busy: boolean;
  reload: () => Promise<void>;
  onError: (message: string) => void;
  onStatusChange?: (status: HdStatusSummary | null) => void;
}) {
  const { entryCode, hdVideoUrl, hdApproved } = review;
  const endpoint = `/api/one-click-film/${projectId}/rework`;
  const [plan, setPlan] = useState<HdPlan | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  const [composing, setComposing] = useState(false);
  const [composeFailed, setComposeFailed] = useState(false);
  const [error, setError] = useState('');
  const [pollTick, setPollTick] = useState(0);
  const reloadInFlight = useRef(false);
  const pendingRef = useRef(false);
  const reloadRef = useRef(reload);
  const onErrorRef = useRef(onError);
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    reloadRef.current = reload;
    onErrorRef.current = onError;
    onStatusChangeRef.current = onStatusChange;
  });

  const sources = useMemo(
    () => plan?.sources.filter(source => source.entryCode === entryCode) ?? [],
    [entryCode, plan],
  );
  const blocked = plan?.blocked.filter(item => item.entryCode === entryCode) ?? [];
  const pending = sources.some(isHdSourcePending);
  useEffect(() => { pendingRef.current = pending; }, [pending]);
  const allReady = sources.length > 0 && sources.every(source => source.status === 'ready');
  const close = useCallback(() => { if (!working) setConfirm(false); }, [working]);

  const loadHdPreview = useCallback(async () => {
    if (reloadInFlight.current) return;
    reloadInFlight.current = true;
    setComposing(true);
    setComposeFailed(false);
    try {
      await reloadRef.current();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      setComposeFailed(true);
      onErrorRef.current(detail);
    } finally {
      reloadInFlight.current = false;
      setComposing(false);
    }
  }, []);

  useEffect(() => {
    if (hdVideoUrl) {
      onStatusChangeRef.current?.(null);
      return;
    }
    const summary = describeHdSources(sources, { composing });
    onStatusChangeRef.current?.(summary && (summary.active || summary.tone === 'fail') ? summary : null);
  }, [composing, hdVideoUrl, sources]);

  useEffect(() => () => { onStatusChangeRef.current?.(null); }, []);

  useEffect(() => {
    if (hdVideoUrl || working || busy) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      let keepPolling = false;
      try {
        const query = new URLSearchParams({ hd: '1', entryCode });
        const next = await fetch(`${endpoint}?${query}`, { cache: 'no-store', signal: abort.signal }).then(readHdPlan);
        if (abort.signal.aborted) return;
        const current = next?.sources.filter(source => source.entryCode === entryCode) ?? [];
        keepPolling = current.some(isHdSourcePending);
        setPlan(next);
        setError('');
        if (current.length && current.every(source => source.status === 'ready')) {
          await loadHdPreview();
          return;
        }
        const failure = current.find(source => source.errorMessage)?.errorMessage;
        if (!abort.signal.aborted && failure) onErrorRef.current(failure);
      } catch (cause) {
        if (!abort.signal.aborted) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          setError(detail);
          if (pendingRef.current) {
            onErrorRef.current(detail);
            keepPolling = true;
          }
        }
      }
      if (!abort.signal.aborted && keepPolling) {
        timer = setTimeout(() => void check(), HD_POLL_INTERVAL_MS);
      }
    };
    timer = setTimeout(() => void check(), 0);
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [busy, endpoint, entryCode, hdVideoUrl, loadHdPreview, pollTick, working]);

  const submit = async (action: 'convert-hd' | 'approve-hd') => {
    if (busy || working) return;
    setWorking(true);
    setConfirm(false);
    setComposeFailed(false);
    setError('');
    onErrorRef.current('');
    try {
      const next = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, entryCode }),
      }).then(readHdPlan);
      setPlan(next);
      const current = next?.sources.filter(source => source.entryCode === entryCode) ?? [];
      if (action === 'approve-hd') {
        await reloadRef.current();
      } else if (current.length && current.every(source => source.status === 'ready')) {
        await loadHdPreview();
      }
    } catch (cause) {
      onErrorRef.current(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  if (hdVideoUrl) {
    return <ToolbarButton variant="primary" disabled={busy || working || hdApproved} onClick={() => void submit('approve-hd')}>
      {hdApproved ? '高清已复核' : '确认高清通过'}
    </ToolbarButton>;
  }

  if (allReady && !pending) {
    return <ToolbarButton variant="primary" disabled={busy || working || composing} onClick={() => void loadHdPreview()}>
      {composing ? '合成高清预览中…' : composeFailed ? '重试加载高清预览' : '加载高清预览…'}
    </ToolbarButton>;
  }

  const label = sources.some(source => source.needsCheck)
    ? '高清任务待核对'
    : pending ? '转高清中…' : '一键高清';
  return <>
    <ToolbarButton variant="primary" disabled={busy || working || pending || composing} onClick={() => {
      setPlan(null);
      setError('');
      setConfirm(true);
      setPollTick(tick => tick + 1);
    }}>{working ? '提交中…' : label}</ToolbarButton>
    <Dialog open={confirm} title={`${entryCode} · 一键高清`} onClose={close}
      footer={<div className={styles.inlineActions}>
        <ToolbarButton disabled={working} onClick={close}>取消</ToolbarButton>
        <ToolbarButton variant="primary" disabled={busy || working || pending || !sources.length || blocked.length > 0}
          onClick={() => void submit('convert-hd')}>确认转高清</ToolbarButton>
      </div>}>
      {!plan && !error ? <p className={styles.hint} role="status">正在读取样片来源…</p> : null}
      {plan && !sources.length && !blocked.length ? <p className={styles.hint}>当前成片没有可转高清的样片来源。</p> : null}
      {sources.length ? <div className={styles.editBox}>
        <b>采用的样片来源</b>
        {sources.map(source => <p key={source.sourceVideoJobId} className={styles.hint}>
          {source.sourceVideoJobId.slice(0, 8)} · {source.model} · {source.accountRef} · {source.reusable ? '已有高清'
            : source.estimatedCostMicros === null ? '通道暂无可用费率' : `约 ¥${(source.estimatedCostMicros / 1e6).toFixed(2)}`}
        </p>)}
      </div> : null}
      {blocked.map(item => <p className={styles.hintFail} key={item.reason}>{item.reason}</p>)}
      {sources.filter(source => source.errorMessage).map(source =>
        <p className={styles.hintFail} key={source.sourceVideoJobId}>{source.errorMessage}</p>)}
      {error ? <p className={styles.hintFail} role="alert">{error}</p> : null}
    </Dialog>
  </>;
}
