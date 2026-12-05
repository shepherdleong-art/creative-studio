'use client';

import { useCallback, useEffect, useState } from 'react';
import { ToolbarButton } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import type { HdPlan, HdSource } from '@/lib/one-click-film/hd';
import type { FilmReview } from './ReviewStage';
import styles from './one-click-film.module.css';

const isPending = (source: HdSource) => source.status === 'pending' && source.id !== source.sourceVideoJobId;

async function readHdPlan(response: Response) {
  const result = await response.json() as { hd?: HdPlan | null; message?: string; error?: string };
  if (!response.ok) throw new Error(result.message || result.error || '高清操作失败');
  return result.hd ?? null;
}

export function FilmHdActions({ projectId, review, busy, reload, onError }: {
  projectId: string;
  review: Pick<FilmReview, 'entryCode' | 'hdVideoUrl' | 'hdApproved'>;
  busy: boolean;
  reload: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const { entryCode, hdVideoUrl, hdApproved } = review;
  const endpoint = `/api/one-click-film/${projectId}/rework`;
  const [plan, setPlan] = useState<HdPlan | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const sources = plan?.sources.filter(source => source.entryCode === entryCode) ?? [];
  const blocked = plan?.blocked.filter(item => item.entryCode === entryCode) ?? [];
  const pending = sources.some(isPending);
  const close = useCallback(() => { if (!working) setConfirm(false); }, [working]);

  useEffect(() => {
    if (hdVideoUrl || working || busy) return;
    const abort = new AbortController();
    const check = async () => {
      let keepPolling = pending;
      try {
        const next = await fetch(`${endpoint}?hd=1`, { cache: 'no-store', signal: abort.signal }).then(readHdPlan);
        if (abort.signal.aborted) return;
        const current = next?.sources.filter(source => source.entryCode === entryCode) ?? [];
        keepPolling = current.some(isPending);
        setPlan(next);
        setError('');
        if (current.length && current.every(source => source.status === 'ready')) await reload();
        const failure = current.find(source => source.errorMessage)?.errorMessage;
        if (!abort.signal.aborted && failure) onError(failure);
      } catch (cause) {
        if (!abort.signal.aborted) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          setError(detail);
          if (pending) onError(detail);
        }
      }
      if (!abort.signal.aborted && keepPolling) timer = setTimeout(check, 1300);
    };
    let timer = setTimeout(check, pending ? 1300 : 0);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [busy, confirm, endpoint, entryCode, hdVideoUrl, onError, pending, reload, working]);

  const submit = async (action: 'convert-hd' | 'approve-hd') => {
    if (busy || working) return;
    setWorking(true);
    setConfirm(false);
    setError('');
    onError('');
    try {
      const next = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, entryCode }) }).then(readHdPlan);
      setPlan(next);
      await reload();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally { setWorking(false); }
  };

  if (hdVideoUrl) return <ToolbarButton variant="primary" disabled={busy || working || hdApproved} onClick={() => void submit('approve-hd')}>
    {hdApproved ? '高清已复核' : '确认高清通过'}
  </ToolbarButton>;

  const label = sources.some(source => source.needsCheck) ? '高清任务待核对' : pending ? '转高清中…' : '一键高清';
  return <>
    <ToolbarButton variant="primary" disabled={busy || working || pending} onClick={() => {
      setPlan(null);
      setError('');
      setConfirm(true);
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
