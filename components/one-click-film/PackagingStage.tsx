'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { EmptyState, GroupHeading, ToolbarButton } from '@/components/ui/Appearance';
import { Dialog } from '@/components/ui/Dialog';
import { Icon } from '@/components/ui/Icon';
import { mergePackagingDraftChanges } from '@/lib/one-click-film/packaging-draft-merge';
import type { PackagingRecord } from '@/lib/one-click-film/packaging';
import type { HdPlan } from '@/lib/one-click-film/hd';
import {
  resolveEditorFilmStatus,
  resolveFilmCardStatus,
  type FilmStatusBadgeInfo,
} from '@/lib/one-click-film/card-status';
import type { FilmState } from './types';
import { PackagingDraftEditor, type PackagingMedia } from './PackagingDraftEditor';
import { describeHdSources, FilmHdActions, HdElapsedText, isHdSourcePending, type HdStatusSummary } from './FilmHdActions';
import styles from './one-click-film.module.css';

interface ExportRecord {
  id: string;
  entryCode: string;
  title: string;
  filename: string;
  url: string;
  downloadUrl?: string;
  checksum: string;
  coverFilename: string | null;
  coverUrl: string | null;
  coverChecksum: string | null;
}

type PreviewSource = { entryCode: string; signature: string };
function cardCoverUrl(base: string, code: string, revision: number, signature: string) {
  return `${base}/card-covers/${encodeURIComponent(code)}?${new URLSearchParams({ revision: String(revision), signature })}`;
}
type ResponseBody = {
  packaging?: PackagingRecord[];
  subtitleWarning?: string;
  subtitleWaiting?: boolean;
  record?: PackagingRecord;
  media?: PackagingMedia;
  previews?: PreviewSource[];
  hd?: HdPlan | null;
  bgm?: Array<{ id: string; name: string; category: string }>;
  exports?: ExportRecord[];
  failed?: Array<{ entryCode: string; reason: string }>;
  message?: string;
  error?: string;
};

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fallback */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || fallback;
}

function errorSummary(message: string) {
  if (/video-only\.webm/.test(message) && /permission denied/i.test(message)) return '包装临时视频写入失败，请重新确认导出。';
  if (message.includes('包装运行组件缺失')) return '本机缺少包装运行组件，请安装后重试。';
  if (message.startsWith('包装管线执行失败')) return '包装渲染失败，请查看错误详情。';
  return message;
}

function FilmStatusBadge({ status }: { status: FilmStatusBadgeInfo }) {
  return <span className={styles.filmStatusBadge} data-tone={status.tone} data-stage={status.stage}>
    {status.active ? <span className={styles.spinner} aria-hidden="true" />
      : status.tone === 'ok' ? <Icon name="check" size={13} strokeWidth={2.2} />
      : status.tone === 'fail' ? <Icon name="alert" size={13} strokeWidth={2} />
      : <i className={styles.filmStatusDot} aria-hidden="true" />}
    <span>{status.label}</span>
  </span>;
}

function FilmCover({ coverUrl, label, disabled, onOpen }: {
  coverUrl?: string;
  label: string;
  disabled: boolean;
  onOpen: () => void;
}) {
  const [failedCover, setFailedCover] = useState('');
  const cover = coverUrl && coverUrl !== failedCover ? coverUrl : undefined;
  return <button type="button" className={`${styles.packagingMedia} ${styles.staticFilmCover}`} aria-label={label}
    disabled={disabled} onClick={onOpen}>
    {cover ? (
      // eslint-disable-next-line @next/next/no-img-element -- 从实际成片提取的本地封面
      <img src={cover} alt="" loading="lazy" decoding="async" onError={() => setFailedCover(cover)} />
    ) : <span><Icon name="image" size={24} />{failedCover ? '封面无法加载' : '暂无视频'}</span>}
  </button>;
}

const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
function canonicalDraftValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalDraftValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalDraftValue(item)]));
  }
  return value;
}

const draftValues = (record: PackagingRecord) => JSON.stringify(canonicalDraftValue(
  [record.title, record.template, record.options, record.subtitleCues, record.pointCues],
));
type DraftSession = { draft: PackagingRecord; baseline: PackagingRecord };

function rebaseDraft(current: PackagingRecord, previous: PackagingRecord, saved: PackagingRecord): PackagingRecord {
  return mergePackagingDraftChanges(current, previous, saved);
}

function coverMatches(left: PackagingRecord, right: PackagingRecord) {
  return JSON.stringify(left.options.coverMedia ?? null) === JSON.stringify(right.options.coverMedia ?? null);
}

function hasOnlyAutomaticCoverChange(previous: PackagingRecord, next: PackagingRecord) {
  const oldCover = previous.options.coverMedia;
  const newCover = next.options.coverMedia;
  const automatic = (!oldCover || oldCover.kind === 'auto_frame') && (!newCover || newCover.kind === 'auto_frame');
  const clamped = next.coverFrameClamped && oldCover?.kind === 'video_frame' && newCover?.kind === 'video_frame';
  return (coverMatches(previous, next) || ((automatic || clamped)
    && JSON.stringify(oldCover?.framing) === JSON.stringify(newCover?.framing)))
    && draftValues(previous) === draftValues({ ...next, options: { ...next.options, coverMedia: oldCover } });
}

// 对时可能在本地编辑后的 650ms 自动保存窗口内先落库。仅接纳同一剪辑的自动对时字段，
// 用户已经动过的字幕、花字或贴纸整轨保留，其他并发修改仍按冲突处理。
function mergeAutomaticSubtitles(editing: PackagingRecord, previous: PackagingRecord, next: PackagingRecord) {
  if (previous.subtitlesPrepared || !next.subtitlesPrepared || next.options.subtitleCuesEdited
    || !previous.autoCover || previous.autoCover.sourceSignature !== next.autoCover?.sourceSignature) return;
  const unchanged = hasOnlyAutomaticCoverChange(previous, {
    ...next, subtitleCues: previous.subtitleCues, pointCues: previous.pointCues,
    options: { ...next.options, assetStickers: previous.options.assetStickers, subtitleCuesEdited: previous.options.subtitleCuesEdited },
  });
  if (!unchanged) return;
  const merged = rebaseDraft(editing, previous, next);
  if (JSON.stringify(editing.subtitleCues) !== JSON.stringify(previous.subtitleCues)) {
    merged.subtitleCues = editing.subtitleCues;
    merged.options.subtitleCuesEdited = true;
  }
  if (JSON.stringify(editing.pointCues) !== JSON.stringify(previous.pointCues)) merged.pointCues = editing.pointCues;
  if (JSON.stringify(editing.options.assetStickers) !== JSON.stringify(previous.options.assetStickers)) {
    merged.options.assetStickers = editing.options.assetStickers;
  }
  return merged;
}

async function readResponse(response: Response): Promise<ResponseBody> {
  const body = await response.json() as ResponseBody;
  if (!response.ok) throw new Error(body.message || body.error || '操作失败');
  return body;
}

type ExportProgress = { percent: number; label: string };
type ExportEvent =
  | ({ type: 'progress' } & ExportProgress)
  | { type: 'result'; result: ResponseBody }
  | { type: 'error'; message: string };

async function readExportResponse(response: Response, onProgress: (progress: ExportProgress) => void): Promise<ResponseBody> {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    return readResponse(response);
  }
  if (!response.body) throw new Error('服务器没有返回导出状态');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let remaining = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('导出状态连接中断，请刷新查看已导出成片');
      remaining += value;
      const lines = remaining.split('\n');
      remaining = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as ExportEvent;
        if (event.type === 'result') return event.result;
        if (event.type === 'error') throw new Error(event.message);
        if (event.type === 'progress') onProgress(event);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function PackagingStage({ state, focus, onClearFocus, onAdjustSound, leaveGuard }: {
  state: FilmState;
  focus?: { code: string; shotId?: string };
  onClearFocus: () => void;
  onAdjustSound: (code: string) => void;
  leaveGuard: React.RefObject<(() => Promise<boolean>) | null>;
}) {
  const base = `/api/one-click-film/${state.project.id}`;
  const [records, setRecords] = useState<PackagingRecord[]>([]);
  const [exportsList, setExportsList] = useState<ExportRecord[]>([]);
  const [previews, setPreviews] = useState<PreviewSource[]>([]);
  const [hdPlan, setHdPlan] = useState<HdPlan | null>(null);
  const [hdStatus, setHdStatus] = useState<HdStatusSummary | null>(null);
  const [bgmTracks, setBgmTracks] = useState<NonNullable<ResponseBody['bgm']>>([]);
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [selectedExports, setSelectedExports] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState('');
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [session, setSession] = useState<DraftSession | null>(null);
  const sessionRef = useRef<DraftSession | null>(null);
  const draft = session?.draft;
  const baseline = session?.baseline;
  const publishSession = useCallback((next: DraftSession | null) => {
    sessionRef.current = next;
    setSession(next);
  }, []);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [historyVersion, setHistoryVersion] = useState(0);
  const saveInFlight = useRef<Promise<PackagingRecord | null> | null>(null);
  const [subtitleWaiting, setSubtitleWaiting] = useState<{ entryCode: string; fromOpen: boolean; immediate?: boolean } | null>(null);
  const lastSubtitleSignature = useRef('');
  const [media, setMedia] = useState<PackagingMedia | null>(null);
  const [initialShot, setInitialShot] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const closeConfirm = useCallback(() => setConfirm(false), []);
  const exportList = useRef<HTMLDivElement>(null);
  const openAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    try {
      const [pack, delivery] = await Promise.all([
        fetch(`${base}/packaging`, { cache: 'no-store' }).then(readResponse),
        fetch(`${base}/exports`, { cache: 'no-store' }).then(readResponse),
      ]);
      setRecords(pack.packaging ?? []);
      setPreviews(pack.previews ?? []);
      setHdPlan(pack.hd ?? null);
      setBgmTracks(pack.bgm ?? []);
      setExportsList(delivery.exports ?? []);
    } catch (cause) { setError(message(cause)); }
  }, [base]);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);

  const cardsHavePendingHd = !draft && Boolean(hdPlan?.sources.some(isHdSourcePending));
  useEffect(() => {
    if (!cardsHavePendingHd || working) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const result = await fetch(`${base}/rework?hd=1`, { cache: 'no-store', signal: abort.signal }).then(readResponse);
        if (abort.signal.aborted) return;
        const nextHd = result.hd ?? null;
        setHdPlan(nextHd);
        if (!nextHd?.sources.some(isHdSourcePending)) {
          await load();
          return;
        }
      } catch {
        // 卡片页轮询异常时继续重试，不打断用户操作。
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void poll(), 30_000);
    };
    timer = setTimeout(() => void poll(), 30_000);
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [base, cardsHavePendingHd, load, working]);

  const post = async (route: 'packaging', body: object) => readResponse(await fetch(`${base}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));

  const openEditor = useCallback(async (entryCode: string, shotId?: string) => {
    openAbort.current?.abort();
    const abort = new AbortController();
    openAbort.current = abort;
    const { signal } = abort;
    setWorking(`open:${entryCode}`);
    setError('');
    setNotice('');
    const readDraft = async (deferPreview: boolean) => {
      const result = await fetch(`${base}/packaging`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'open', entryCode, deferPreview }), signal }).then(readResponse);
      signal.throwIfAborted();
      const { record, media } = result;
      if (!record || !media || (!deferPreview && !media.url)) throw new Error('这条成片的包装草稿不可用');
      if (!deferPreview) setHistoryVersion(version => version + 1);
      publishSession({ baseline: record, draft: record });
      setMedia({ ...media, poster: cardCoverUrl(base, entryCode, record.revision, media.signature) });
      setInitialShot(shotId);
      return { record, media };
    };
    try {
      setSaveError('');
      const first = await readDraft(true);
      // 直出和已有合成只需一次请求。仅未合成时先展示只读时间轴，再取校验过的成片。
      const { record, media } = first.media.url ? first : await readDraft(false);
      if (signal.aborted) return;
      lastSubtitleSignature.current = media.signature;
      const prepare = record.options.subtitles && !record.subtitlesPrepared && record.soundMode !== 'none';
      setSubtitleWaiting(prepare ? { entryCode, fromOpen: true, immediate: true } : null);
    } catch (cause) {
      if (signal.aborted) return;
      publishSession(null);
      setMedia(null);
      setError(message(cause));
    } finally {
      if (openAbort.current === abort) {
        openAbort.current = null;
        setWorking('');
      }
    }
  }, [base, publishSession]);

  useEffect(() => () => {
    openAbort.current?.abort();
    openAbort.current = null;
  }, []);
  useEffect(() => {
    if (!focus) return;
    const timer = setTimeout(() => {
      onClearFocus();
      void openEditor(focus.code, focus.shotId);
    }, 0);
    return () => clearTimeout(timer);
  }, [onClearFocus, openEditor, focus]);

  const canPrepareSubtitles = Boolean(draft && baseline && draft.entryCode === subtitleWaiting?.entryCode && draft.options.subtitles
    && (!subtitleWaiting?.fromOpen || (!draft.subtitlesPrepared && draft.soundMode !== 'none'))
    && draftValues(draft) === draftValues(baseline));
  useEffect(() => {
    if (!canPrepareSubtitles || !subtitleWaiting || working) return;
    const { entryCode, fromOpen, immediate } = subtitleWaiting;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const revision = sessionRef.current?.draft.revision;
        const response = await fetch(`${base}/packaging`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: abort.signal,
          body: JSON.stringify({ action: 'recognize-subtitles', entryCode, revision, prepareIfMissing: fromOpen,
            sourceSignature: fromOpen ? lastSubtitleSignature.current : undefined }) });
        if (fromOpen && !response.ok && response.status !== 409) {
          if (abort.signal.aborted) return;
          setSubtitleWaiting(null);
          setNotice('口播对时未完成。可在字幕面板校对草稿或重新识别。');
          return;
        }
        const result = await readResponse(response);
        if (abort.signal.aborted) return;
        if (result.subtitleWaiting) {
          setNotice(result.subtitleWarning || '口播识别正在等待名额，空出后自动对时。');
          timer = setTimeout(() => void check(), 5000);
          return;
        }
        const updated = result.packaging?.find(item => item.entryCode === entryCode);
        if (!updated) throw new Error('未能读取字幕识别结果');
        const current = sessionRef.current;
        if (current?.draft.id !== updated.id || current.baseline.revision > updated.revision) {
          setSubtitleWaiting(null);
          setNotice('');
          return;
        }
        setRecords(result.packaging!);
        publishSession({ baseline: updated, draft: mergeAutomaticSubtitles(current.draft, current.baseline, updated)
          ?? rebaseDraft(current.draft, current.baseline, updated) });
        setHistoryVersion(version => version + 1);
        setSelected(current => Object.hasOwn(current, updated.entryCode) ? { ...current, [updated.entryCode]: updated.revision } : current);
        setSubtitleWaiting(null);
        setNotice(updated.subtitleCues.length ? '口播字幕已对时。' : '未识别到口播。');
      } catch (cause) {
        if (abort.signal.aborted) return;
        setSubtitleWaiting(null);
        setNotice('');
        setError(message(cause));
      }
    };
    timer = setTimeout(() => void check(), immediate ? 0 : 4000);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [base, canPrepareSubtitles, publishSession, subtitleWaiting, working]);

  const refreshSequence = useRef(0);
  const activeCode = draft?.entryCode;
  const coverSignature = media?.signature;
  const applyCoverRefresh = useCallback((updated: PackagingRecord) => {
    const current = sessionRef.current;
    if (!current || current.baseline.id !== updated.id || updated.revision < current.baseline.revision) return;
    const { draft: editing, baseline } = current;
    const mayRebase = hasOnlyAutomaticCoverChange(baseline, updated);
    if (mayRebase) {
      setSelected(current => current[updated.entryCode] === baseline.revision
        ? { ...current, [updated.entryCode]: updated.revision } : current);
    }
    const refreshed = { ...editing, autoCover: updated.autoCover, autoCoverPublicationPending: updated.autoCoverPublicationPending };
    if (mayRebase) {
      refreshed.revision = updated.revision;
      if (coverMatches(editing, baseline)) {
        refreshed.options = { ...editing.options, coverMedia: updated.options.coverMedia };
        refreshed.coverFrameClamped = updated.coverFrameClamped;
      } else if (editing.options.coverMedia?.kind === 'auto_frame' && updated.autoCover?.media) {
        // The draft may have opted back into automatic selection or adjusted its framing.
        refreshed.options = { ...editing.options, coverMedia: { ...updated.autoCover.media, framing: editing.options.coverMedia.framing } };
      }
    }
    publishSession({ baseline: mayRebase ? updated : baseline, draft: refreshed });
  }, [publishSession]);
  const waitingForCover = draft?.autoCover?.status === 'pending' || draft?.autoCoverPublicationPending;
  const cardsHavePendingCover = records.some(record => record.autoCover?.status === 'pending' || record.autoCoverPublicationPending);
  useEffect(() => {
    if (working || (activeCode ? !waitingForCover : !cardsHavePendingCover)) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const query = activeCode ? `?autoCover=${encodeURIComponent(activeCode)}` : '';
        const result = await fetch(`${base}/packaging${query}`, { cache: 'no-store', signal: abort.signal }).then(readResponse);
        if (abort.signal.aborted) return;
        if (result.record && result.record.autoCover?.sourceSignature === coverSignature) applyCoverRefresh(result.record);
        if (result.packaging) {
          setRecords(result.packaging);
          setPreviews(result.previews ?? []);
          const refreshed = result.packaging;
          setSelected(current => Object.fromEntries(Object.entries(current).map(([entryCode, revision]) => {
            const previous = records.find(record => record.entryCode === entryCode && record.revision === revision);
            const next = refreshed.find(record => record.entryCode === entryCode);
            return [entryCode, previous && next && hasOnlyAutomaticCoverChange(previous, next) ? next.revision : revision];
          })));
        }
      } catch {
        // Cover selection is optional while reviewing and editing.
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void check(), 1500);
    };
    timer = setTimeout(() => void check(), 1000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [activeCode, applyCoverRefresh, base, cardsHavePendingCover, coverSignature, records, waitingForCover, working]);
  const refreshReview = useCallback(async () => {
    if (!activeCode) return;
    const sequence = ++refreshSequence.current;
    const result = await fetch(`${base}/packaging`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'open', entryCode: activeCode }) }).then(readResponse);
    if (sequence !== refreshSequence.current) return;
    if (!result.media || !result.record) throw new Error('无法刷新审片预览');
    const refreshedMedia = result.media;
    setMedia(current => current?.review.entryCode === activeCode ? refreshedMedia : current);
    applyCoverRefresh(result.record);
    const { canExport, reason, subtitlesPrepared } = result.record;
    const current = sessionRef.current;
    if (current?.draft.entryCode === activeCode && result.record.revision >= current.baseline.revision) {
      publishSession({ ...current, draft: { ...current.draft, canExport, reason, subtitlesPrepared } });
    }
    const entry = state.entries.find((item) => item.code === activeCode);
    if (refreshedMedia.signature !== lastSubtitleSignature.current) {
      lastSubtitleSignature.current = refreshedMedia.signature;
      if (result.record.options.subtitles && !subtitlesPrepared && entry?.soundMode !== 'none') {
        setNotice('成片声音已更新，正在重新识别口播字幕…');
        setSubtitleWaiting({ entryCode: activeCode, fromOpen: true, immediate: true });
      } else if (subtitlesPrepared) {
        setSubtitleWaiting(null);
      }
    }
  }, [activeCode, applyCoverRefresh, base, publishSession, state.entries]);

  const retryAutoCover = async () => {
    if (!draft?.autoCover || !media || draft.autoCover.sourceSignature !== media.signature || working) return;
    setWorking('auto-cover');
    setError('');
    try {
      const result = await post('packaging', { action: 'retry-auto-cover', entryCode: draft.entryCode,
        sourceSignature: media.signature, attempt: draft.autoCover.attempt });
      if (result.record) applyCoverRefresh(result.record);
    } catch (cause) { setError(message(cause)); }
    finally { setWorking(''); }
  };

  const save = useCallback(() => {
    if (saveInFlight.current) return saveInFlight.current;
    const pending = async () => {
      let rebased = false;
      for (;;) {
        const current = sessionRef.current;
        if (!current || draftValues(current.draft) === draftValues(current.baseline)) return current?.draft ?? null;
        const { draft: record, baseline: expected } = current;
        setSaving(true);
        setSaveError('');
        const changedSubtitles = JSON.stringify(record.subtitleCues) !== JSON.stringify(expected.subtitleCues);
        const body = JSON.stringify({
          action: 'edit', entryCode: record.entryCode, revision: expected.revision, title: record.title,
          template: record.template, options: { ...record.options, titleFont: record.options.titleFont ?? null,
            subtitleFont: record.options.subtitleFont ?? null, pointFont: record.options.pointFont ?? null, bgmId: record.options.bgmId ?? null,
            coverMedia: record.options.coverMedia ?? null }, pointCues: record.pointCues,
          subtitleCues: changedSubtitles ? record.subtitleCues : undefined,
        });
        const response = await fetch(`${base}/packaging`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body, keepalive: new Blob([body]).size <= 60 * 1024 });
        if (response.status === 409 && !rebased) {
          const fresh = await fetch(`${base}/packaging?autoCover=${encodeURIComponent(record.entryCode)}`, { cache: 'no-store' }).then(readResponse);
          const latest = fresh.record;
          const editing = sessionRef.current;
          if (latest?.id === record.id && editing?.draft.id === record.id && latest.revision > expected.revision) {
            const aligned = mergeAutomaticSubtitles(editing.draft, expected, latest);
            if (aligned) {
              publishSession({ baseline: latest, draft: aligned });
              setSubtitleWaiting(null);
              setHistoryVersion(version => version + 1);
              setNotice('口播字幕已对时。');
              rebased = true;
              continue;
            }
            const automaticCover = hasOnlyAutomaticCoverChange(expected, latest);
            if (automaticCover || draftValues(latest) === draftValues(record)) {
              publishSession({ baseline: latest, draft: rebaseDraft(editing.draft, automaticCover ? expected : record, latest) });
              rebased = true;
              continue;
            }
          }
        }
        const result = await readResponse(response);
        const updated = result.packaging?.find(item => item.id === record.id);
        if (!updated) throw new Error('未能读取已保存的包装草稿');
        const editing = sessionRef.current;
        if (editing?.draft.id !== updated.id) return updated;
        const saved = editing.baseline.revision > updated.revision ? editing.baseline : updated;
        publishSession({ baseline: saved, draft: rebaseDraft(editing.draft, record, saved) });
        setRecords(result.packaging!);
        setSelected(current => Object.hasOwn(current, saved.entryCode) ? { ...current, [saved.entryCode]: saved.revision } : current);
        rebased = false;
      }
    };
    saveInFlight.current = pending().catch(cause => {
      setSaveError(message(cause));
      throw cause;
    }).finally(() => {
      saveInFlight.current = null;
      setSaving(false);
    });
    return saveInFlight.current;
  }, [base, publishSession]);

  const editKey = draft && draftValues(draft);
  const savedKey = baseline && draftValues(baseline);
  const dirty = editKey !== savedKey;
  useEffect(() => {
    if (working || editKey === savedKey) return;
    const timer = setTimeout(() => void save().catch(() => {}), 650);
    return () => clearTimeout(timer);
  }, [editKey, savedKey, save, working]);

  useEffect(() => {
    const flush = () => {
      const current = sessionRef.current;
      if (current && draftValues(current.draft) !== draftValues(current.baseline)) void save().catch(() => {});
    };
    const hide = () => { if (document.visibilityState === 'hidden') flush(); };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const current = sessionRef.current;
      if (!current || draftValues(current.draft) === draftValues(current.baseline)) return;
      flush();
      event.preventDefault();
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', beforeUnload);
      flush();
    };
  }, [save]);

  const flushBeforeLeaving = useCallback(async () => {
    if (working) return false;
    if (!sessionRef.current) return true;
    setWorking('leave');
    try { await save(); return true; }
    catch { return false; }
    finally { setWorking(''); }
  }, [save, working]);

  useEffect(() => {
    leaveGuard.current = flushBeforeLeaving;
    return () => { if (leaveGuard.current === flushBeforeLeaving) leaveGuard.current = null; };
  }, [flushBeforeLeaving, leaveGuard]);

  const leaveEditor = () => {
    publishSession(null);
    lastSubtitleSignature.current = '';
    setSubtitleWaiting(null);
    setMedia(null);
    setError('');
    setSaveError('');
    setNotice('');
    onClearFocus();
    return load();
  };

  const returnToCards = async () => {
    if (media && !media.url) {
      openAbort.current?.abort();
      openAbort.current = null;
      setWorking('');
      await leaveEditor();
      return;
    }
    if (await flushBeforeLeaving()) await leaveEditor();
  };

  const finishEditing = async (action: 'select' | 'approve' | 'sound') => {
    if (!draft || working) return;
    setError('');
    setNotice('');
    setWorking('save');
    try {
      const record = await save().catch(() => null);
      if (!record) return;
      if (action === 'sound') { onAdjustSound(record.entryCode); return; }
      if (action === 'approve' && media) {
        await fetch(`${base}/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve', jobId: media.review.jobId, sourceSignature: media.signature, packagingRevision: record.revision }) }).then(readResponse);
        await refreshReview();
        setNotice('已通过审片。');
        return;
      }
      if (action === 'select') {
        if (!record.canExport) throw new Error(record.reason || '请先完成审片与复核');
        setSelected((current) => ({ ...current, [record.entryCode]: record.revision }));
      }
      await leaveEditor();
    } catch (cause) { setError(message(cause)); }
    finally { setWorking(''); }
  };

  const recognize = async () => {
    if (!draft || working) return;
    setWorking('subtitles');
    setError('');
    setNotice('');
    try {
      const record = await save().catch(() => null);
      if (!record) return;
      const result = await post('packaging', { action: 'recognize-subtitles', entryCode: record.entryCode, revision: record.revision });
      if (result.subtitleWaiting) {
        setSubtitleWaiting({ entryCode: record.entryCode, fromOpen: false });
        setNotice(result.subtitleWarning || '口播识别正在等待名额，空出后自动对时。');
        return;
      }
      const updated = result.packaging?.find((item) => item.entryCode === record.entryCode);
      if (!updated) throw new Error('未能读取字幕识别结果');
      publishSession({ baseline: updated, draft: updated });
      setHistoryVersion(version => version + 1);
      setSubtitleWaiting(null);
      setRecords(result.packaging!);
      setSelected((current) => Object.hasOwn(current, updated.entryCode)
        ? { ...current, [updated.entryCode]: updated.revision } : current);
      setNotice(updated.subtitleCues.length ? '口播字幕已识别。' : '未识别到口播。');
    } catch (cause) { setError(message(cause)); }
    finally { setWorking(''); }
  };

  const exportNow = async () => {
    closeConfirm();
    setWorking('export');
    setExportProgress({ percent: 0, label: '正在准备导出' });
    setError('');
    setNotice('');
    const codes = Object.keys(selected);
    try {
      const response = await fetch(`${base}/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ codes, revisions: selected }),
      });
      const result = await readExportResponse(response, setExportProgress);
      if (result.failed?.length) setError(result.failed.map((item) => `${item.entryCode} ${errorSummary(item.reason)}`).join('\n'));
      const failed = new Set(result.failed?.map((item) => item.entryCode));
      setExportProgress({ percent: 100, label: failed.size
        ? `导出结束，${codes.length - failed.size}/${codes.length} 条成功`
        : `导出完成，共 ${codes.length} 条` });
      setSelected(Object.fromEntries(codes.filter((code) => failed.has(code)).map((code) => [code, selected[code]])));
      await load();
      if (codes.some((code) => !failed.has(code))) exportList.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (cause) {
      setExportProgress(null);
      setError(message(cause));
    }
    finally { setWorking(''); }
  };

  const downloadZip = async () => {
    try {
      const response = await fetch(`${base}/exports/zip`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: selectedExports }),
      });
      if (!response.ok) await readResponse(response);
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      const fallback = state.project.name?.trim()
        ? `${state.project.name.trim().replace(/[\\/:*?"<>|]/g, '_')}-成片.zip`
        : `one-click-film-${state.project.id.slice(0, 8)}.zip`;
      anchor.href = url;
      anchor.download = filenameFromDisposition(response.headers.get('content-disposition'), fallback);
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) { setError(message(cause)); }
  };

  const busy = Boolean(working);
  if (draft && media) {
    const editorStatus = resolveEditorFilmStatus({
      approved: media.review.approved,
      draft: media.review.draft,
      hdApproved: media.review.hdApproved,
      hdVideoUrl: media.review.hdVideoUrl,
      canExport: draft.canExport,
      selectedForExport: Object.hasOwn(selected, draft.entryCode),
      hdStatus,
    });
    return <div className={styles.draftWorkspace}>
    <div className={styles.draftToolbar}>
      <ToolbarButton icon="chevron-left" disabled={busy && !!media.url} onClick={() => void returnToCards()}>返回成片卡片</ToolbarButton>
      <div className={styles.draftToolbarTitle}>
        <b>{draft.entryCode} · {draft.title}</b>
        {media.url ? <FilmStatusBadge status={editorStatus} /> : null}
      </div>
      <div className={styles.footActions} role="group" aria-label="审片工具栏操作">
        <span className={styles.draftSaveStatus} role="status">
          {!media.url ? '正在合成预览…' : saving ? '正在自动保存…' : saveError ? '自动保存失败' : dirty ? '等待自动保存…' : '已自动保存'}
        </span>
        <ToolbarButton variant="primary" disabled={busy || media.review.approved} onClick={() => void finishEditing('approve')}
          data-testid="one-click-film-approve">{media.review.approved ? '已通过审片' : '标记审片通过'}</ToolbarButton>
        {media.url && media.review.approved && media.review.draft ? <FilmHdActions key={`${media.review.jobId}:${media.signature}`}
          projectId={state.project.id} review={media.review} busy={busy} reload={refreshReview} onError={setError}
          onStatusChange={setHdStatus} /> : null}
        {Object.hasOwn(selected, draft.entryCode)
          ? <ToolbarButton disabled={busy} onClick={() => setSelected((current) => Object.fromEntries(Object.entries(current)
            .filter(([code]) => code !== draft.entryCode)))}>移出导出选择</ToolbarButton>
          : <ToolbarButton variant="primary" disabled={busy || !draft.canExport}
            onClick={() => void finishEditing('select')}>选入导出</ToolbarButton>}
      </div>
    </div>
    {hdStatus ? <div className={styles.hdStatusBanner} data-tone={hdStatus.tone} role="status" data-testid="one-click-film-hd-progress">
      {hdStatus.active ? <span className={styles.spinner} aria-hidden="true" /> : null}
      <div>
        <strong>{hdStatus.stage}<HdElapsedText sinceMs={hdStatus.sinceMs} /></strong>
        <span>{hdStatus.detail}</span>
      </div>
    </div> : null}
    {!draft.canExport && !hdStatus ? <p className={styles.hintWarn}>{draft.reason || '待审片复核'}</p> : null}
    {notice || canPrepareSubtitles ? <p className={styles.hint} role="status">{notice || '正在识别口播字幕…'}</p> : null}
    {error ? <p className={styles.hintFail} role="alert">{error}</p> : null}
    {saveError ? <div className={styles.inlineActions}>
      <p className={styles.hintFail} role="alert">自动保存失败：{saveError}</p>
      <ToolbarButton disabled={busy || saving} onClick={() => void save().catch(() => {})}>重试</ToolbarButton>
    </div> : null}
    <PackagingDraftEditor key={media.review.jobId} projectId={state.project.id} images={state.images}
      entry={state.entries.find(entry => entry.code === draft.entryCode)!} initialShot={initialShot}
      onRefresh={refreshReview} onAdjustSound={() => void finishEditing('sound')}
      draft={draft} historyVersion={historyVersion} media={media} tracks={bgmTracks} busy={busy} onChange={next => {
        const current = sessionRef.current;
        if (current?.draft.id === next.id) publishSession({ ...current, draft: rebaseDraft(next, draft, current.draft) });
      }} onRecognize={() => void recognize()}
      onRetryAutoCover={() => void retryAutoCover()} />
  </div>;
  }

  const exportCount = Object.keys(selected).length;
  const cardItems = state.entries.map((entry) => {
    const record = records.find((item) => item.entryCode === entry.code);
    const preview = previews.find((item) => item.entryCode === entry.code);
    const entryHdSources = hdPlan?.sources.filter((item) => item.entryCode === entry.code) ?? [];
    const entryHdSummary = record && !record.canExport
      ? describeHdSources(entryHdSources)
      : null;
    const exportedCount = exportsList.filter((item) => item.entryCode === entry.code).length;
    const status = resolveFilmCardStatus({
      hasPreview: Boolean(preview),
      selectedForExport: Object.hasOwn(selected, entry.code),
      exportedCount,
      hdSummary: entryHdSummary,
      record,
    });
    return { entry, record, preview, entryHdSummary, status };
  });
  const summaryBuckets = [
    { key: 'pending_review', label: '待复核', tone: 'warn' as const, count: cardItems.filter((item) => item.status.stage === 'pending_review').length, always: true },
    { key: 'pending_hd', label: '待高清化', tone: 'run' as const, count: cardItems.filter((item) => item.status.stage === 'pending_hd').length, always: true },
    { key: 'hd_running', label: '转高清中', tone: 'run' as const, count: cardItems.filter((item) => item.status.stage === 'hd_running').length, always: false },
    { key: 'hd_pending_review', label: '已高清待复核', tone: 'check' as const, count: cardItems.filter((item) => item.status.stage === 'hd_pending_review').length, always: true },
    { key: 'completed', label: '已完成', tone: 'ok' as const, count: cardItems.filter((item) => item.status.stage === 'completed' || item.status.stage === 'selected').length, always: true },
    { key: 'failed', label: '异常', tone: 'fail' as const, count: cardItems.filter((item) => item.status.stage === 'hd_failed' || item.status.stage === 'render_failed').length, always: false },
  ].filter((bucket) => bucket.always || bucket.count > 0);
  return <div className={styles.packaging}>
    <div className={styles.packagingMain}>
      <GroupHeading action={<div className={styles.footActions}>
        <ToolbarButton disabled={busy || !records.some((record) => record.canExport)} onClick={() =>
          setSelected(Object.fromEntries(records.filter((record) => record.canExport).map((record) => [record.entryCode, record.revision])))}>
          全选可导出成片
        </ToolbarButton>
        <button type="button" className="cap cap-primary" disabled={busy || exportCount === 0}
        data-testid="one-click-film-export" onClick={() => setConfirm(true)}>
        {working === 'export' ? '渲染导出中…' : `渲染并导出所选 ${exportCount} 条`}
      </button></div>}>成片卡片</GroupHeading>
      {cardItems.length > 0 ? <div className={styles.packagingStatusSummary} aria-label="成片状态概览">
        {summaryBuckets.map((bucket) => (
          <span key={bucket.key} className={styles.packagingStatusSummaryItem} data-tone={bucket.tone} data-empty={bucket.count === 0 ? 'true' : undefined}>
            <i className={styles.filmStatusDot} aria-hidden="true" />
            <span>{bucket.label}</span>
            <strong className="tnum">{bucket.count}</strong>
          </span>
        ))}
      </div> : null}
      {exportProgress ? <div className={styles.exportProgress} data-testid="one-click-film-export-progress">
        <div className={styles.exportProgressHeader}>
          <span role="status">{exportProgress.label}</span>
          <span className="tnum">{exportProgress.percent}%</span>
        </div>
        <progress aria-label="导出进度" max={100} value={exportProgress.percent} />
      </div> : null}
      {notice ? <p className={styles.hint} role="status">{notice}</p> : null}
      {error ? <p className={`${styles.hintFail} whitespace-pre-line`} role="alert">{error}</p> : null}
      {state.entries.length === 0 ? <EmptyState icon="film" title="还没有成片" /> : <div className={styles.packagingList}>
        {cardItems.map(({ entry, record, preview, entryHdSummary, status: cardStatus }) => {
          const coverUrl = preview
            ? cardCoverUrl(base, entry.code, record?.revision ?? 0, preview.signature) : undefined;
          return <article key={entry.id} className={styles.packagingCard} data-status-tone={cardStatus.tone} data-status-stage={cardStatus.stage}>
            <div className={styles.packagingHead}>
              <b>{entry.code}</b>
              <FilmStatusBadge status={cardStatus} />
            </div>
            <FilmCover coverUrl={coverUrl}
              label={`打开 ${entry.code} 预览与编辑`} disabled={busy || !preview} onOpen={() => void openEditor(entry.code)} />
            <p className={styles.packagingTitle} title={record?.title || entry.title}>{record?.title || entry.title || entry.code}</p>
            {entryHdSummary ? (
              <p className={styles.packagingStatusDetail} data-tone={entryHdSummary.tone === 'ok' ? 'check' : entryHdSummary.tone} role="status">
                {entryHdSummary.stage}<HdElapsedText sinceMs={entryHdSummary.sinceMs} /> · {entryHdSummary.detail}
              </p>
            ) : cardStatus.detail ? (
              <p className={styles.packagingStatusDetail} data-tone={cardStatus.tone}>{cardStatus.detail}</p>
            ) : null}
            {record?.errorMessage && record.canExport ? <details className={styles.packagingErrorDetail}>
              <summary>{errorSummary(record.errorMessage)}</summary><p>{record.errorMessage}</p>
            </details> : null}
            <div className={styles.packagingCardActions}>
              <button type="button" className="cap" disabled={busy || !preview} onClick={() => void openEditor(entry.code)}>
                {working === `open:${entry.code}` ? '打开中…' : '预览与编辑'}
              </button>
            </div>
          </article>;
        })}
      </div>}
      <div ref={exportList}><GroupHeading>已导出成片</GroupHeading></div>
      {exportsList.length === 0 ? <EmptyState icon="download" title="还没有导出记录" /> : <>
        <div className={styles.exportList}>
          {exportsList.map((record) => <div key={record.id} className={styles.exportCard}>
            <div className={styles.packagingMedia}><video className={styles.cardVideo} src={record.url}
              aria-label={`${record.entryCode} 导出预览`} controls playsInline preload="metadata" /></div>
            <div className={styles.exportHead}><b>{record.entryCode}</b><small>{record.title}</small></div>
            <label className={styles.packagingSelect}>
              <input type="checkbox" checked={selectedExports.includes(record.id)} aria-label={`选择 ${record.filename}`}
                onChange={(event) => setSelectedExports((current) => event.target.checked ? [...current, record.id] : current.filter((id) => id !== record.id))} />
              选入 ZIP
            </label>
            <div className={styles.exportActions}>
              <a className="cap" href={record.downloadUrl ?? `${record.url}?download=1`} download={record.filename}>下载 MP4</a>
              {record.coverUrl ? <a className="cap" href={record.coverUrl} download={record.coverFilename ?? undefined}>下载封面</a> : null}
            </div>
          </div>)}
        </div>
        <button type="button" className="cap" disabled={selectedExports.length === 0} onClick={() => void downloadZip()}>
          下载所选 {selectedExports.length} 条为 ZIP
        </button>
      </>}
    </div>
    <Dialog open={confirm} title={`确认渲染并导出 ${exportCount} 条成片`} onClose={closeConfirm}
      footer={<div className={styles.inlineActions}>
        <ToolbarButton onClick={closeConfirm}>取消</ToolbarButton>
        <ToolbarButton variant="primary" onClick={() => void exportNow()}>确认渲染并导出</ToolbarButton>
      </div>} />
  </div>;
}
