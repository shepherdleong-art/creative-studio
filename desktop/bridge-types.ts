export type ThemePreference = 'light' | 'dark' | 'system';

export interface CreateUploadsResult {
  transferIds: string[];
  /** 按用户的选择顺序报告失败项，不暴露本机路径。 */
  rejected?: Array<{ index: number; reason: string }>;
}

export interface RemoteUploadTarget {
  resourceType: string;
  resourceId: string;
  targetKind?: string;
  role?: 'opening' | 'body';
}

export type RemoteUploadTargetKind =
  | 'project_image' | 'batch_asset' | 'canvas_asset' | 'detail_page_source' | 'mixcut_asset';
export type RemoteUploadPhase =
  | 'hashing' | 'uploading' | 'completing'
  | 'verifying' | 'downloading' | 'publishing' | 'receipt';

/** 轻客户端「一键下载全部」交给受管下载的清单项（11 号票）。 */
export interface ClientDownloadManifest {
  fileId: string;
  seriesId: string;
  version: number;
  size: number;
  sha256: string;
  etag: string;
  displayName: string;
  /** 下载根下的受管相对子目录（按项目与导出版本分目录）。 */
  relativeDirectory?: string;
  /** 用户主动点「一键下载全部」时为 true：只走主动导出下载，不写入自动交付队列与回执。 */
  manual?: boolean;
}

export interface CreateDownloadsOptions {
  /** 为 true 时由桌面主进程弹出系统文件夹选择框，直接保存到用户选定目录。 */
  chooseFolder?: boolean;
}

export interface CreateDownloadsResult {
  transferIds: string[];
  canceled?: boolean;
  /** 用户选定目录的展示名（只返回文件夹名，不向渲染层暴露完整路径）。 */
  targetFolderName?: string;
}

export interface ClientTransferStatus {
  id: string;
  kind: 'upload' | 'download';
  state: 'queued' | 'running' | 'paused' | 'ready' | 'failed' | 'cancelled';
  pauseReason?: 'identity' | 'manual' | 'update';
  failureCode?: string;
  failureMessage?: string;
  phase?: RemoteUploadPhase;
  processedBytes?: number;
  totalBytes?: number;
  target?: RemoteUploadTarget;
  uploadId?: string;
  downloadId?: string;
  fileId?: string;
  displayName?: string;
}

export interface ClientDiagnosticInput {
  clientEventId?: string;
  stage: 'client_ui';
  phase: 'error' | 'unhandledrejection';
  code: 'ui_runtime_error' | 'unhandled_rejection';
  clientEntry?: 'thin_client' | 'browser';
  capturedAt?: string;
  route?: string;
  operation?: 'open_preview' | 'switch_step';
  exceptionType?: 'type_error' | 'range_error' | 'reference_error' | 'syntax_error' | 'uri_error' | 'error';
  summaryCode?: 'nullish_property_access' | 'invalid_index_access' | 'undefined_reference'
    | 'invalid_syntax' | 'render_failed' | 'async_rejection' | 'unknown_ui_error';
  messageFingerprint?: string;
  fingerprintVersion?: 'client-ui-v1';
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
}

export interface ClientStatus {
  mode: 'remote';
  origin: string;
  version: string;
  apiVersion: number;
  deploymentId: string;
  compatible: boolean;
  maintenance: boolean;
  reason?: string;
  updateAvailable: boolean;
  updaterVersion?: number;
  supportsDownloadFolder?: boolean;
  uploadTargetKinds?: RemoteUploadTargetKind[];
  supportsDropUpload?: boolean;
  transfers: ClientTransferStatus[];
}

export type ClientUpdateNotice = { phase: 'idle' } | {
  phase: 'downloading' | 'ready' | 'installing' | 'failed';
  releaseId: string;
  sha256: string;
  received: number;
  total: number;
};

export interface DesktopBridge {
  platform(): Promise<'macos' | 'windows'>;
  chooseMediaFiles(): Promise<{ requestId: string; count: number }>;
  chooseFolder(): Promise<{ requestId: string; count: number } | null>;
  getAppVersion(): Promise<string>;
  relocateLinkedSource(assetId: string, sourceId: string): Promise<{ relocated: boolean }>;
  openFolder(relativePath: string): Promise<{ opened: boolean; message?: string }>;
  revealItem(relativePath: string): Promise<{ revealed: boolean; message?: string }>;
  setThemePreference(preference: ThemePreference): Promise<void>;
  chooseUploadFiles(target: RemoteUploadTarget): Promise<CreateUploadsResult>;
  uploadDroppedFiles(files: File[], target: RemoteUploadTarget): Promise<CreateUploadsResult>;
  /** 一键下载全部：把服务器清单交给受管下载，可选由主进程弹框选保存文件夹。 */
  createDownloads(manifests: ClientDownloadManifest[], options?: CreateDownloadsOptions): Promise<CreateDownloadsResult>;
  pauseTransfer(transferId: string): Promise<void>;
  resumeTransfer(transferId: string): Promise<void>;
  cancelTransfer(transferId: string): Promise<void>;
  revealDownload(downloadId: string): Promise<{ revealed: boolean }>;
  getClientStatus(): Promise<ClientStatus>;
  installClientUpdate(): Promise<{ started: boolean; message?: string; upToDate?: boolean }>;
  reportClientError(input: ClientDiagnosticInput): Promise<void>;
  onQuitRequested(callback: () => void): () => void;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}
