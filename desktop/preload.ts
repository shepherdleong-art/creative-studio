import { contextBridge, ipcRenderer, webUtils } from 'electron';

import type {
  DesktopBridge,
  ClientUpdateNotice,
  RemoteUploadTarget,
  ClientDiagnosticInput,
  ClientDownloadManifest,
  CreateDownloadsOptions,
} from './bridge-types';

// Keep the sandboxed preload's runtime dependency surface limited to Electron.
// The shared bridge-types file is intentionally type-only here; importing its
// value exports would make Electron try to resolve a local CommonJS module in
// the sandboxed preload bundle.
const PLATFORM_CHANNEL = 'desktop:platform';
const CHOOSE_MEDIA_FILES_CHANNEL = 'desktop:choose-media-files';
const CHOOSE_FOLDER_CHANNEL = 'desktop:choose-folder';
const GET_APP_VERSION_CHANNEL = 'desktop:get-app-version';
const RELOCATE_LINKED_SOURCE_CHANNEL = 'desktop:relocate-linked-source';
const OPEN_FOLDER_CHANNEL = 'desktop:open-folder';
const REVEAL_ITEM_CHANNEL = 'desktop:reveal-item';
const LINKED_IMPORT_PROGRESS_CHANNEL = 'desktop:linked-import-progress';
const SET_THEME_PREFERENCE_CHANNEL = 'desktop:set-theme-preference';
const QUIT_REQUESTED_CHANNEL = 'desktop:quit-requested';
const CHOOSE_UPLOAD_FILES_CHANNEL = 'desktop:client-choose-upload-files';
const UPLOAD_DROPPED_FILES_CHANNEL = 'desktop:client-upload-dropped-files';
const CREATE_DOWNLOADS_CHANNEL = 'desktop:client-create-downloads';
const PAUSE_TRANSFER_CHANNEL = 'desktop:client-pause-transfer';
const RESUME_TRANSFER_CHANNEL = 'desktop:client-resume-transfer';
const CANCEL_TRANSFER_CHANNEL = 'desktop:client-cancel-transfer';
const REVEAL_DOWNLOAD_CHANNEL = 'desktop:client-reveal-download';
const GET_CLIENT_STATUS_CHANNEL = 'desktop:client-get-status';
const INSTALL_CLIENT_UPDATE_CHANNEL = 'desktop:client-install-update';

// Remember an early close click until React has mounted the shared dialog.
// No Electron event or payload crosses into the renderer.
let quitRequested = false;
let quitListener: (() => void) | null = null;
ipcRenderer.on(QUIT_REQUESTED_CHANNEL, () => {
  if (quitListener) quitListener();
  else quitRequested = true;
});

function isLinkedImportProgress(value: unknown): value is { requestId: string; completed: number; total: number } {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  const completed = candidate.completed;
  const total = candidate.total;
  return typeof candidate.requestId === 'string'
    && candidate.requestId.length > 0
    && candidate.requestId.length <= 128
    && typeof completed === 'number'
    && typeof total === 'number'
    && Number.isInteger(completed)
    && Number.isInteger(total)
    && completed >= 0
    && completed <= total
    && total <= 500;
}

const desktopBridge: DesktopBridge = Object.freeze({
  platform: () => ipcRenderer.invoke(PLATFORM_CHANNEL),
  chooseMediaFiles: () => ipcRenderer.invoke(CHOOSE_MEDIA_FILES_CHANNEL),
  chooseFolder: () => ipcRenderer.invoke(CHOOSE_FOLDER_CHANNEL),
  getAppVersion: () => ipcRenderer.invoke(GET_APP_VERSION_CHANNEL),
  relocateLinkedSource: (assetId: string, sourceId: string) => ipcRenderer.invoke(
    RELOCATE_LINKED_SOURCE_CHANNEL,
    assetId,
    sourceId,
  ),
  openFolder: (relativePath: string) => ipcRenderer.invoke(OPEN_FOLDER_CHANNEL, relativePath),
  revealItem: (relativePath: string) => ipcRenderer.invoke(REVEAL_ITEM_CHANNEL, relativePath),
  setThemePreference: (preference: 'light' | 'dark' | 'system') => ipcRenderer.invoke(
    SET_THEME_PREFERENCE_CHANNEL,
    preference,
  ),
  chooseUploadFiles: (target: RemoteUploadTarget) => ipcRenderer.invoke(CHOOSE_UPLOAD_FILES_CHANNEL, target),
  uploadDroppedFiles: (files: File[], target: RemoteUploadTarget) => {
    if (!Array.isArray(files) || files.length < 1 || files.length > 100) {
      return Promise.reject(new Error('上传文件数量无效'));
    }
    let paths: string[];
    try {
      paths = files.map((file) => webUtils.getPathForFile(file));
    } catch {
      return Promise.reject(new Error('只能上传员工本机选择或拖入的文件'));
    }
    if (paths.some((filePath) => typeof filePath !== 'string' || !filePath)) {
      return Promise.reject(new Error('只能上传员工本机选择或拖入的文件'));
    }
    return ipcRenderer.invoke(UPLOAD_DROPPED_FILES_CHANNEL, paths, target);
  },
  createDownloads: (manifests: ClientDownloadManifest[], options?: CreateDownloadsOptions) => ipcRenderer.invoke(
    CREATE_DOWNLOADS_CHANNEL,
    manifests,
    options,
  ),
  pauseTransfer: (transferId: string) => ipcRenderer.invoke(PAUSE_TRANSFER_CHANNEL, transferId),
  resumeTransfer: (transferId: string) => ipcRenderer.invoke(RESUME_TRANSFER_CHANNEL, transferId),
  cancelTransfer: (transferId: string) => ipcRenderer.invoke(CANCEL_TRANSFER_CHANNEL, transferId),
  revealDownload: (downloadId: string) => ipcRenderer.invoke(REVEAL_DOWNLOAD_CHANNEL, downloadId),
  getClientStatus: () => ipcRenderer.invoke(GET_CLIENT_STATUS_CHANNEL),
  installClientUpdate: () => ipcRenderer.invoke(INSTALL_CLIENT_UPDATE_CHANNEL),
  reportClientError: (input: ClientDiagnosticInput) => ipcRenderer.invoke('desktop:client-report-error', input),
  onQuitRequested: (callback: () => void) => {
    quitListener = callback;
    if (quitRequested) {
      quitRequested = false;
      callback();
    }
    return () => {
      if (quitListener === callback) quitListener = null;
    };
  },
});

contextBridge.exposeInMainWorld('desktopBridge', desktopBridge);

// Progress is an internal main→preload event, not a renderer bridge
// method. Only validated counts cross the isolation boundary; paths never do.
ipcRenderer.on(LINKED_IMPORT_PROGRESS_CHANNEL, (_event, payload: unknown) => {
  if (!isLinkedImportProgress(payload)) return;
  window.dispatchEvent(new CustomEvent('creative-studio:linked-import-progress', { detail: payload }));
});

const UPDATE_NOTICE_CHANNEL = 'desktop:client-update-notice';
let updateCard: HTMLElement | undefined;
let shown: ClientUpdateNotice = { phase: 'idle' };
const dismissKey = 'creative-studio-client-update-dismissed';
let dismissed = '';
let submitting = false;

function renderUpdateNotice(notice: ClientUpdateNotice): void {
  shown = notice;
  if (!document.body) return;
  if (notice.phase === 'idle' || dismissed === notice.sha256 + notice.phase) {
    updateCard?.remove();
    updateCard = undefined;
    return;
  }
  if (!updateCard?.isConnected) {
    updateCard = document.createElement('aside');
    updateCard.setAttribute('aria-label', '客户端更新');
    const shadow = updateCard.attachShadow({ mode: 'open' });
    // Static markup only. Release identifiers and progress are assigned as text.
    shadow.innerHTML = `<style>
      :host { position:fixed; inset:auto 18px 18px auto; z-index:2147483646; width:min(324px,calc(100vw - 36px));
        color:var(--color-ink,CanvasText); font:var(--text-body,14px)/1.5 var(--font-sans,system-ui); }
      section { background:var(--color-card,Canvas); border:1px solid var(--color-hairline,ButtonBorder);
        border-radius:var(--radius-card,12px); padding:16px; box-shadow:0 4px 22px var(--color-hairline-soft); }
      strong,small { display:block; } strong { font-size:15px; } small { margin:4px 0 10px; overflow-wrap:anywhere; color:var(--color-ink-secondary); }
      progress { width:100%; height:7px; accent-color:var(--color-accent,Highlight); }
      footer { display:flex; justify-content:flex-end; gap:8px; }
      button { font:inherit; cursor:pointer; color:inherit; background:var(--color-surface-subtle,ButtonFace); border:1px solid var(--color-hairline,ButtonBorder);
        padding:5px 12px; border-radius:var(--radius-control,6px); }
      button.primary { color:var(--color-accent-foreground,HighlightText); background:var(--color-accent-solid,Highlight); }
      [hidden] { display:none; }
    </style><section><strong role="status"></strong><small></small><progress aria-label="更新下载进度" max="100"></progress>
    <footer><button type="button" class="later">稍后</button><button type="button" class="primary">安装并重启</button></footer></section>`;
    shadow.querySelector('button.later')!.addEventListener('click', () => {
      if (shown.phase !== 'idle') dismissed = shown.sha256 + shown.phase;
      try { sessionStorage.setItem(dismissKey, dismissed); } catch { /* keep the in-page preference */ }
      renderUpdateNotice(shown);
    });
    shadow.querySelector('button.primary')!.addEventListener('click', async event => {
      if (!event.isTrusted || submitting || shown.phase !== 'ready') return;
      const selected = shown;
      submitting = true;
      renderUpdateNotice(shown);
      try {
        const result = await ipcRenderer.invoke(INSTALL_CLIENT_UPDATE_CHANNEL, selected.sha256);
        if (!result.started && !result.upToDate && shown.sha256 === selected.sha256) {
          renderUpdateNotice({ ...selected, phase: 'failed' });
        }
      } catch {
        if (shown.sha256 === selected.sha256) renderUpdateNotice({ ...selected, phase: 'failed' });
      } finally {
        submitting = false;
        renderUpdateNotice(shown);
      }
    });
    document.body.append(updateCard);
  }
  const shadow = updateCard.shadowRoot!;
  const percent = notice.total ? Math.floor(100 * notice.received / notice.total) : 0;
  const title = { downloading: '正在后台下载客户端更新', ready: '客户端更新已就绪',
    installing: '正在安装客户端更新', failed: '客户端更新未完成' }[notice.phase];
  const heading = shadow.querySelector('strong')!;
  if (heading.textContent !== title) heading.textContent = title;
  const detail = notice.phase === 'downloading' ? `${percent}% · ${(notice.received / 1048576).toFixed(1)} / ${(notice.total / 1048576).toFixed(1)} MB`
    : notice.phase === 'failed' ? '可在账号菜单中点击「一键更新」重试。'
    : notice.phase === 'installing' ? '安装完成后，客户端会重新打开。' : `版本 ${notice.releaseId} · 可以稍后安装`;
  shadow.querySelector('small')!.textContent = detail;
  const progress = shadow.querySelector('progress')!;
  progress.hidden = notice.phase !== 'downloading';
  progress.value = percent;
  const install = shadow.querySelector<HTMLButtonElement>('button.primary')!;
  install.hidden = notice.phase !== 'ready';
  install.disabled = submitting;
}

ipcRenderer.on(UPDATE_NOTICE_CHANNEL, (_event, notice: ClientUpdateNotice) => renderUpdateNotice(notice));
window.addEventListener('DOMContentLoaded', () => {
  try { dismissed = sessionStorage.getItem(dismissKey) ?? ''; } catch { /* storage is optional */ }
  renderUpdateNotice(shown);
}, { once: true });
