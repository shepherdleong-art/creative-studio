import { contextBridge, ipcRenderer } from 'electron';

import type {
  DesktopBridge,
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
