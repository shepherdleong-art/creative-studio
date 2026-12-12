'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  CreateUploadsResult,
  ClientStatus,
  ClientTransferStatus,
  DesktopBridge,
  RemoteUploadTarget,
} from '@/desktop/bridge-types';

type UploadMode = 'checking' | 'local' | 'ready' | 'outdated' | 'browser' | 'missing-target' | 'failed';
const ACTIVE_STATES = new Set(['queued', 'running', 'paused']);
const COMPLETE_STATES = new Set(['ready']);
const PHASE_LABELS: Record<string, string> = {
  hashing: '校验中',
  uploading: '上传中',
  completing: '完成中',
  verifying: '校验文件',
  downloading: '下载中',
  publishing: '写入中',
  receipt: '回执中',
};

function bridge(): DesktopBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.desktopBridge;
}

function sameTarget(left: RemoteUploadTarget | undefined, right: RemoteUploadTarget): boolean {
  return Boolean(left
    && left.resourceType === right.resourceType
    && left.resourceId === right.resourceId
    && left.targetKind === right.targetKind
    && left.role === right.role);
}

function transferMatches(status: ClientTransferStatus, target: RemoteUploadTarget): boolean {
  return status.kind === 'upload' && sameTarget(status.target, target);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '受控传输未完成';
}

export interface ControlledUploadsController {
  mode: UploadMode;
  clientStatus?: ClientStatus;
  transfers: ClientTransferStatus[];
  activeCount: number;
  busy: boolean;
  error: string | null;
  canImport: boolean;
  disabledReason?: string;
  choose(): Promise<string[]>;
  drop(files: File[]): Promise<string[]>;
  retry(transferId: string): Promise<void>;
  cancel(transferId: string): Promise<void>;
  installUpdate(): Promise<void>;
  refresh(): Promise<void>;
}

export function useControlledUploads(options: {
  target?: RemoteUploadTarget;
  enabled?: boolean;
  onCompleted?: () => void;
}): ControlledUploadsController {
  const { target, enabled = true } = options;
  const onCompleted = options.onCompleted;
  const targetKey = useMemo(() => target
    ? [target.resourceType, target.resourceId, target.targetKind ?? '', target.role ?? ''].join('\n')
    : '', [target]);
  const [mode, setMode] = useState<UploadMode>('checking');
  const [clientStatus, setClientStatus] = useState<ClientStatus>();
  const [transfers, setTransfers] = useState<ClientTransferStatus[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tracked = useRef(new Set<string>());
  const completedNotified = useRef(new Set<string>());
  const onCompletedRef = useRef(onCompleted);
  const hasActive = transfers.some((transfer) => ACTIVE_STATES.has(transfer.state));

  useEffect(() => {
    onCompletedRef.current = onCompleted;
  }, [onCompleted]);

  const refreshCapabilities = useCallback(async () => {
    if (!enabled) return;
    if (typeof document === 'undefined') return;
    if (document.documentElement.dataset.deploymentMode !== 'server') {
      setMode('local');
      setClientStatus(undefined);
      setTransfers([]);
      return;
    }
    const desktop = bridge();
    if (!desktop?.getClientStatus) {
      setMode('browser');
      setClientStatus(undefined);
      return;
    }
    if (!target?.targetKind) {
      setMode('missing-target');
      return;
    }
    try {
      const status = await desktop.getClientStatus();
      setClientStatus(status);
      setError(null);
      const targetKind = target.targetKind as NonNullable<ClientStatus['uploadTargetKinds']>[number];
      const supported = status.uploadTargetKinds?.includes(targetKind) === true;
      setMode(status.compatible && supported && status.supportsDropUpload
        && typeof (desktop as Partial<DesktopBridge>).uploadDroppedFiles === 'function'
        ? 'ready' : 'outdated');
    } catch (nextError) {
      setError(errorMessage(nextError));
      setMode('failed');
    }
  }, [enabled, target]);

  const refresh = useCallback(async () => {
    if (!enabled || !target?.targetKind) return;
    if (mode !== 'ready') return;
    try {
      const next = await bridge()?.getClientStatus();
      if (!next) return;
      setClientStatus(next);
      const matching = next.transfers.filter((transfer) => transferMatches(transfer, target));
      for (const transfer of matching) {
        if (ACTIVE_STATES.has(transfer.state) || transfer.state === 'failed' && tracked.current.has(transfer.id)) {
          tracked.current.add(transfer.id);
        }
      }
      const visible = matching.filter((transfer) => tracked.current.has(transfer.id));
      let completed = false;
      for (const transfer of visible) {
        if (transfer.state === 'ready' && !completedNotified.current.has(transfer.id)) {
          completedNotified.current.add(transfer.id);
          completed = true;
        }
      }
      setTransfers(visible);
      if (completed) onCompletedRef.current?.();
    } catch (nextError) {
      setError(errorMessage(nextError));
    }
  }, [enabled, mode, target]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void refreshCapabilities(); }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshCapabilities, targetKey]);

  useEffect(() => {
    if (mode !== 'ready') return;
    const timer = window.setInterval(() => { void refresh(); }, hasActive ? 1000 : 3000);
    const initial = window.setTimeout(() => { void refresh(); }, 0);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(initial);
    };
  }, [hasActive, mode, refresh]);

  const registerUploads = useCallback(({ transferIds, rejected }: CreateUploadsResult) => {
    if (rejected?.length) {
      setError(rejected.map(({ index, reason }) => '第 ' + (index + 1) + ' 个文件：' + reason).join('；'));
    }
    for (const id of transferIds) tracked.current.add(id);
    void refresh();
  }, [refresh]);

  const choose = useCallback(async (): Promise<string[]> => {
    if (mode !== 'ready' || !target) return [];
    setBusy(true);
    setError(null);
    try {
      const result = await bridge()!.chooseUploadFiles(target);
      registerUploads(result);
      return result.transferIds;
    } catch (nextError) {
      setError(errorMessage(nextError));
      throw nextError;
    } finally {
      setBusy(false);
    }
  }, [mode, registerUploads, target]);

  const drop = useCallback(async (files: File[]): Promise<string[]> => {
    if (mode !== 'ready' || !target) return [];
    setBusy(true);
    setError(null);
    try {
      const result = await bridge()!.uploadDroppedFiles(files, target);
      registerUploads(result);
      return result.transferIds;
    } catch (nextError) {
      setError(errorMessage(nextError));
      throw nextError;
    } finally {
      setBusy(false);
    }
  }, [mode, registerUploads, target]);

  const retry = useCallback(async (transferId: string) => {
    setError(null);
    try {
      await bridge()?.resumeTransfer(transferId);
      void refresh();
    } catch (nextError) {
      setError(errorMessage(nextError));
    }
  }, [refresh]);

  const cancel = useCallback(async (transferId: string) => {
    setError(null);
    try {
      await bridge()?.cancelTransfer(transferId);
      tracked.current.delete(transferId);
      setTransfers((current) => current.filter((transfer) => transfer.id !== transferId));
    } catch (nextError) {
      setError(errorMessage(nextError));
    }
  }, []);

  const installUpdate = useCallback(async () => {
    setError(null);
    try {
      const result = await bridge()?.installClientUpdate?.();
      if (result?.message) setError(result.message);
      await refreshCapabilities();
    } catch (nextError) {
      setError(errorMessage(nextError));
    }
  }, [refreshCapabilities]);

  return {
    mode,
    clientStatus,
    transfers,
    activeCount: transfers.filter((transfer) => ACTIVE_STATES.has(transfer.state)).length,
    busy,
    error,
    canImport: mode === 'ready',
    disabledReason: mode === 'local' ? undefined
      : mode === 'browser' ? '请在桌面客户端中导入视频'
        : mode === 'outdated' ? '更新客户端后可导入视频'
          : mode === 'missing-target' ? '请先选择分镜组'
            : mode === 'checking' ? '正在检查导入方式'
              : mode === 'failed' ? error ?? '受控上传暂不可用' : undefined,
    choose,
    drop,
    retry,
    cancel,
    installUpdate,
    refresh,
  };
}

function transferDetail(transfer: ClientTransferStatus): string {
  const phase = transfer.phase ? PHASE_LABELS[transfer.phase] ?? transfer.phase : '传输中';
  const total = transfer.totalBytes ?? 0;
  const processed = Math.min(transfer.processedBytes ?? 0, total || Number.MAX_SAFE_INTEGER);
  if (transfer.state === 'failed') return transfer.failureMessage || transfer.failureCode || '传输失败';
  if (transfer.state === 'paused') return `${phase} · 已暂停`;
  if (transfer.state === 'ready') return '已完成';
  if (transfer.state === 'cancelled') return '已取消';
  return total > 0 ? `${phase} · ${Math.floor(processed / total * 100)}%` : phase;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

function uploadSummary(transfers: ClientTransferStatus[]): string {
  const totalFiles = transfers.length;
  const completedFiles = transfers.filter((transfer) => COMPLETE_STATES.has(transfer.state)).length;
  const totalBytes = transfers.reduce((sum, transfer) => sum + Math.max(0, transfer.totalBytes ?? 0), 0);
  const processedBytes = transfers.reduce((sum, transfer) => {
    const total = Math.max(0, transfer.totalBytes ?? 0);
    if (COMPLETE_STATES.has(transfer.state)) return sum + total;
    return sum + Math.min(Math.max(0, transfer.processedBytes ?? 0), total || Number.MAX_SAFE_INTEGER);
  }, 0);
  const percent = totalBytes > 0
    ? Math.floor(Math.min(processedBytes, totalBytes) / totalBytes * 100)
    : totalFiles > 0 ? Math.floor(completedFiles / totalFiles * 100) : 0;
  return [
    `已完成 ${completedFiles}/${totalFiles} 个文件`,
    totalBytes > 0 ? `${formatBytes(processedBytes)} / ${formatBytes(totalBytes)}` : null,
    `${percent}%`,
  ].filter(Boolean).join(' · ');
}

export function ControlledUploadProgress({
  controller,
  className = '',
}: {
  controller: ControlledUploadsController;
  className?: string;
}) {
  if (!controller.transfers.length && !controller.error) return null;
  return (
    <div className={`rounded-xl bg-surface-subtle px-3 py-2 text-xs text-ink-secondary ${className}`}
      role="status" aria-live="polite">
      {controller.error && <p className="text-fail">{controller.error}</p>}
      <p className="tnum mb-1 font-medium text-ink" data-testid="controlled-upload-summary">
        {uploadSummary(controller.transfers)}
      </p>
      {controller.transfers.map((transfer) => {
        const active = ACTIVE_STATES.has(transfer.state);
        return (
          <div key={transfer.id} className="flex items-center gap-2 py-0.5">
            <span className="min-w-0 flex-1 truncate" title={transfer.displayName}>{transfer.displayName}</span>
            <span className={`tnum ${transfer.state === 'failed' ? 'text-fail' : 'text-ink-tertiary'}`}>
              {transferDetail(transfer)}
            </span>
            {transfer.state === 'failed' && (
              <button type="button" className="text-accent" onClick={() => void controller.retry(transfer.id)}>重试</button>
            )}
            {active && (
              <button type="button" className="text-ink-tertiary" onClick={() => void controller.cancel(transfer.id)}>取消</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ControlledUploadHint({
  controller,
  className = '',
}: {
  controller: ControlledUploadsController;
  className?: string;
}) {
  if (controller.mode === 'local' || controller.mode === 'ready') return null;
  return (
    <p className={`flex flex-wrap items-center gap-2 text-xs text-ink-tertiary ${className}`} role="status">
      <span>{controller.disabledReason}</span>
      {controller.mode === 'outdated' && (
        <button type="button" className="btn-secondary px-2 py-1 text-xs" onClick={() => void controller.installUpdate()}>
          一键更新
        </button>
      )}
    </p>
  );
}
