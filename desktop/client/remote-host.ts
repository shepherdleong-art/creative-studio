import { app, dialog, session as electronSession, shell, type BrowserWindow, type Session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import type {
  ClientStatus,
  ClientUpdateNotice,
  RemoteUploadTarget,
  CreateUploadsResult,
  CreateDownloadsOptions,
  CreateDownloadsResult,
} from '../bridge-types';
import type { RemoteDesktopWindowHost } from '../window';
import { RemoteTransferController, type TeamFileDownloadManifest } from './remote-transfer';
import { BackgroundClientUpdate } from './background-update';
import { ClientDiagnosticReporter } from './client-diagnostic-reporter';
import { sanitizeClientDiagnostic, type ClientDiagnosticInput as DiagnosticInput } from './client-diagnostics';
import type { ClientDiagnosticInput } from '../bridge-types';
import {
  assertUploadFilePath,
  normalizeUploadTarget,
  REMOTE_UPLOAD_TARGET_KINDS,
  uploadDialogOptions,
} from '../upload-targets';

export type RemoteClientConfig = { mode: 'local' } | { mode: 'remote'; origin: string };

/** 有交付时的轮询间隔。 */
export const TRANSFER_POLL_ACTIVE_MS = 1_000;
/** 空闲退避的起点；连续查空时按 1s → 2s → 4s → 8s → 16s → 30s 增长。 */
export const TRANSFER_POLL_IDLE_INITIAL_MS = 1_000;
/** 空闲退避上限；新文件最迟在这个时间（加一次请求耗时）内被发现。 */
export const TRANSFER_POLL_IDLE_MAX_MS = 30_000;
/** 失败退避起点；连续失败时按 5s → 10s → 20s → 30s 增长。 */
export const TRANSFER_POLL_FAILURE_INITIAL_MS = 5_000;
export const TRANSFER_POLL_FAILURE_MAX_MS = 30_000;

export function readRemoteClientConfig(env: Record<string, string | undefined> = process.env): RemoteClientConfig {
  const mode = env.CREATIVE_STUDIO_CLIENT_MODE?.trim() || 'local';
  if (mode === 'local') return { mode };
  if (mode !== 'remote' && mode !== 'local-team') {
    throw new Error('CREATIVE_STUDIO_CLIENT_MODE 只支持 local、remote 或 local-team');
  }
  const value = env.CREATIVE_STUDIO_SERVER_ORIGIN?.trim();
  try {
    if (!value) throw new Error('missing');
    const url = new URL(value);
    const originAllowed = mode === 'local-team'
      ? url.protocol === 'http:' && url.hostname === '127.0.0.1'
      : url.protocol === 'https:';
    if (!originAllowed || url.username || url.password || url.search || url.hash
      || (url.pathname !== '/' && url.pathname !== '')) throw new Error('invalid');
    return { mode: 'remote', origin: url.origin };
  } catch {
    if (mode === 'local-team') {
      throw new Error('local-team 的 CREATIVE_STUDIO_SERVER_ORIGIN 必须是无路径、凭据或查询参数的 http://127.0.0.1 origin');
    }
    throw new Error('CREATIVE_STUDIO_SERVER_ORIGIN 必须是无路径、凭据或查询参数的 HTTPS origin');
  }
}

interface RemoteHostOptions {
  origin: string;
  stateRoot: string;
  preloadPath: string;
  installRoot?: string;
  connectionMode?: 'direct' | 'system';
  session?: Session;
  isQuitRequested: () => boolean;
  setIpcHandlerRemover: (remover: (() => void) | null) => void;
  clearIpcHandlers: () => void;
  onWindowClosed: () => void;
  shutdown: () => Promise<void>;
  updateNotice?: (notice: ClientUpdateNotice) => void;
  installUpdate?: (manifestUrl: string, transfers: RemoteTransferController, preparedSha256?: string) => Promise<{ started: boolean; message?: string; upToDate?: boolean }>;
}

interface Capabilities {
  deploymentId: string;
  apiVersion: number;
  supportedClientRange: string;
  maintenance: boolean;
  compatible: boolean;
  reason?: string;
  update?: { manifestUrl: string };
  uploadConstraints: { partSize: number; maxFilesPerBatch: number; maxFileSize: number };
}

function validateCapabilities(value: unknown): Capabilities {
  if (!value || typeof value !== 'object') throw new Error('客户端握手响应无效');
  const body = value as Partial<Capabilities>;
  if (typeof body.deploymentId !== 'string' || !body.deploymentId || body.apiVersion !== 1
    || typeof body.supportedClientRange !== 'string' || typeof body.maintenance !== 'boolean'
    || typeof body.compatible !== 'boolean' || !body.uploadConstraints
    || typeof body.uploadConstraints.partSize !== 'number') {
    throw new Error('客户端握手响应无效');
  }
  return body as Capabilities;
}

export class RemoteClientController {
  private capabilities: Capabilities | null = null;
  private transfers: RemoteTransferController | null = null;
  private transferPollTimer?: ReturnType<typeof setTimeout>;
  private transferPolling = false;
  private transferPollWake = false;
  private idlePollDelay = TRANSFER_POLL_IDLE_INITIAL_MS;
  private failurePollDelay = TRANSFER_POLL_FAILURE_INITIAL_MS;
  private updateGateTimer?: ReturnType<typeof setInterval>;
  private readonly diagnostics: ClientDiagnosticReporter;
  private updateStarting = false;
  private readonly background?: BackgroundClientUpdate;
  private updateTimer?: ReturnType<typeof setInterval>;
  private readonly installUpdateHandler?: RemoteHostOptions['installUpdate'];

  constructor(private readonly options: RemoteHostOptions, private readonly session: Session) {
    this.installUpdateHandler = options.installUpdate;
    if (options.installRoot && options.installUpdate && options.origin.startsWith('https://')) {
      this.background = new BackgroundClientUpdate({ installRoot: options.installRoot, origin: options.origin,
        fetch: (url, init) => this.session.fetch(url, init) }, notice => options.updateNotice?.(notice));
    }
    let device: { clientDeviceId?: string } = {};
    try { device = JSON.parse(fs.readFileSync(path.join(options.stateRoot, 'device.json'), 'utf8')) as typeof device; } catch { /* transfer binds its persisted device below */ }
    this.diagnostics = new ClientDiagnosticReporter({
      origin: options.origin, stateRoot: options.stateRoot,
      clientDeviceId: device.clientDeviceId ?? '00000000-0000-4000-8000-000000000000',
      clientVersion: app.getVersion(), session: this.session,
    });
  }

  async start(): Promise<void> {
    await this.handshake();
    this.transfers = new RemoteTransferController({
      origin: this.options.origin,
      deploymentId: this.capabilities!.deploymentId,
      stateRoot: this.options.stateRoot,
      session: this.session,
      platform: process.platform === 'win32' ? 'windows' : 'macos',
      reveal: (target) => shell.showItemInFolder(target),
      diagnostics: this.diagnostics,
    });
    if (!this.capabilities!.compatible || this.capabilities!.maintenance || this.updateGateBlocked()) {
      await this.transfers.pauseForUpdate();
    }
    this.resetTransferBackoff();
    await this.pollTransfers(this.transfers);
    this.session.cookies.on('changed', (_event, cookie) => this.onSessionCookieChanged(cookie));
    // 本地升级闸门必须在网络请求未返回时也能暂停传输。
    this.updateGateTimer = setInterval(() => {
      void this.syncUpdateGate().catch(() => undefined);
    }, 1000);
    this.updateGateTimer.unref();
    if (this.background) {
      const check = async () => {
        if (this.updateStarting || this.background?.notice.phase === 'installing' || this.updateGateBlocked()) return;
        await this.handshake();
        const url = this.capabilities?.update?.manifestUrl;
        if (url && !this.capabilities?.maintenance) await this.background?.prepare(url);
      };
      void check().catch(() => undefined);
      this.updateTimer = setInterval(() => { void check().catch(() => undefined); }, 30 * 60_000);
      this.updateTimer.unref();
    }
  }

  private async pollTransfers(transfers: RemoteTransferController): Promise<void> {
    if (this.transfers !== transfers || this.transferPolling) return;
    this.transferPolling = true;
    const scheduleNext = (delayMs: number) => {
      this.transferPolling = false;
      if (this.transfers !== transfers) return;
      if (this.transferPollWake) {
        this.transferPollWake = false;
        delayMs = 0;
      }
      clearTimeout(this.transferPollTimer);
      this.transferPollTimer = setTimeout(() => void this.pollTransfers(transfers), delayMs);
      this.transferPollTimer.unref();
    };
    try {
      if (!transfers.identityReady) {
        const user = await transfers.currentUser();
        if (this.transfers !== transfers) { this.transferPolling = false; return; }
        if (!user) {
          scheduleNext(this.nextIdleDelay());
          return;
        }
      }
      if (!transfers.authenticatedUserId) {
        scheduleNext(this.nextIdleDelay());
        return;
      }
      // 窗口启动只等身份检查，下一轮轮询则必须等本次交付清单读完。
      const deliveries = transfers.syncDeliveries();
      void deliveries.then(
        (ids) => {
          if (this.transfers !== transfers) { this.transferPolling = false; return; }
          // 联网恢复时补传当前账号的离线诊断，不阻塞交付轮询。
          void transfers.flushDiagnostics();
          this.failurePollDelay = TRANSFER_POLL_FAILURE_INITIAL_MS;
          if (ids.length > 0) {
            this.idlePollDelay = TRANSFER_POLL_IDLE_INITIAL_MS;
            scheduleNext(TRANSFER_POLL_ACTIVE_MS);
          } else {
            scheduleNext(this.nextIdleDelay());
          }
        },
        (error: unknown) => {
          if (this.transfers !== transfers) { this.transferPolling = false; return; }
          void this.recoverTransferIdentity(transfers, error).finally(() => {
            scheduleNext(this.nextFailureDelay());
          });
        },
      );
    } catch (error) {
      if (this.transfers !== transfers) { this.transferPolling = false; return; }
      void this.recoverTransferIdentity(transfers, error).finally(() => {
        scheduleNext(this.nextFailureDelay());
      });
    }
  }

  private nextIdleDelay(): number {
    const delay = this.idlePollDelay;
    this.idlePollDelay = Math.min(this.idlePollDelay * 2, TRANSFER_POLL_IDLE_MAX_MS);
    return delay;
  }

  private nextFailureDelay(): number {
    const delay = this.failurePollDelay;
    this.failurePollDelay = Math.min(this.failurePollDelay * 2, TRANSFER_POLL_FAILURE_MAX_MS);
    return delay;
  }

  private resetTransferBackoff(): void {
    this.idlePollDelay = TRANSFER_POLL_IDLE_INITIAL_MS;
    this.failurePollDelay = TRANSFER_POLL_FAILURE_INITIAL_MS;
  }

  private wakeTransferPoll(transfers: RemoteTransferController): void {
    if (this.transfers !== transfers) return;
    if (this.transferPolling) {
      this.transferPollWake = true;
      return;
    }
    clearTimeout(this.transferPollTimer);
    void this.pollTransfers(transfers);
  }

  private async recoverTransferIdentity(transfers: RemoteTransferController, error: unknown): Promise<void> {
    const statusCode = error && typeof error === 'object' ? (error as { statusCode?: unknown }).statusCode : undefined;
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (statusCode !== 401 && statusCode !== 403 && code !== 'http_401' && code !== 'http_403'
      && code !== 'not_authenticated') return;
    try {
      await transfers.synchronizeIdentity();
    } catch {
      // 断网时保留原身份；下一轮失败退避会再次尝试。
    }
  }

  private onSessionCookieChanged(cookie: Electron.Cookie): void {
    const sessionCookie = process.env.CREATIVE_STUDIO_CLIENT_MODE === 'local-team'
      ? 'creative_studio_team_session_local'
      : '__Host-team_session';
    if (cookie.name !== sessionCookie) return;
    void this.session.clearCache().catch(() => undefined);
    const transfers = this.transfers;
    if (!transfers) return;
    void transfers.synchronizeIdentity().then(() => {
      this.resetTransferBackoff();
      this.wakeTransferPoll(transfers);
    }).catch(() => undefined);
  }

  private updateGateBlocked(): boolean {
    const gatePath = path.join(this.options.stateRoot, 'run', 'transfer-gate.json');
    if (!fs.existsSync(gatePath)) return false;
    try {
      const gate = JSON.parse(fs.readFileSync(gatePath, 'utf8')) as { blocked?: unknown };
      return gate.blocked !== false;
    } catch {
      return true;
    }
  }

  private async syncUpdateGate(): Promise<void> {
    if (!this.transfers) return;
    if (!this.capabilities?.compatible || this.capabilities.maintenance || this.updateGateBlocked()) {
      await this.transfers.pauseForUpdate();
    } else {
      this.transfers.resumeAfterUpdate();
    }
  }

  async pauseForUpdate(): Promise<void> {
    await this.transfers?.pauseForUpdate();
  }

  async resumeAfterUpdate(): Promise<void> {
    await this.syncUpdateGate();
  }

  reportUiError(input: ClientDiagnosticInput): void {
    try {
      this.diagnostics.report(sanitizeClientDiagnostic({ ...input, stage: 'client_ui' }) as DiagnosticInput);
    } catch { /* Diagnostics never interrupt the renderer. */ }
  }

  private async handshake(): Promise<void> {
    const response = await this.session.fetch(`${this.options.origin}/api/team/client-capabilities`, {
      headers: {
        accept: 'application/json',
        'x-creative-studio-client-version': app.getVersion(),
        'x-creative-studio-client-api': '1',
      },
      credentials: 'include', cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) throw new Error(`客户端握手失败（HTTP ${response.status}）`);
    this.capabilities = validateCapabilities(await response.json());
    if (this.capabilities.maintenance || !this.capabilities.update?.manifestUrl) this.background?.withdraw();
  }

  async getClientStatus(): Promise<ClientStatus> {
    await this.handshake();
    await this.syncUpdateGate();
    return {
      mode: 'remote', origin: this.options.origin, version: app.getVersion(), apiVersion: 1,
      deploymentId: this.capabilities!.deploymentId,
      compatible: this.capabilities!.compatible,
      maintenance: this.capabilities!.maintenance,
      reason: this.capabilities!.reason,
      updateAvailable: Boolean(this.capabilities!.update?.manifestUrl),
      updaterVersion: 2,
      supportsDownloadFolder: true,
      uploadTargetKinds: [...REMOTE_UPLOAD_TARGET_KINDS],
      supportsDropUpload: true,
      transfers: this.transfers?.listTransfers() ?? [],
    };
  }

  async chooseUploadFiles(window: BrowserWindow, target: RemoteUploadTarget): Promise<CreateUploadsResult> {
    const normalized = normalizeUploadTarget(target);
    const selection = await dialog.showOpenDialog(window, {
      ...uploadDialogOptions(normalized.target),
    });
    if (selection.canceled || selection.filePaths.length === 0) return { transferIds: [] };
    return this.startSelectedUploads(selection.filePaths, normalized.target);
  }

  async uploadDroppedFiles(
    _window: BrowserWindow,
    filePaths: string[],
    target: RemoteUploadTarget,
  ): Promise<CreateUploadsResult> {
    const normalized = normalizeUploadTarget(target);
    return this.startSelectedUploads(filePaths, normalized.target);
  }

  private async startSelectedUploads(filePaths: string[], target: RemoteUploadTarget): Promise<CreateUploadsResult> {
    if (!Array.isArray(filePaths) || filePaths.length < 1 || filePaths.length > 100) {
      throw new Error('上传文件数量无效');
    }
    const transfers = this.requireTransfers();
    const checked = await Promise.all(filePaths.map(async (file, index) => {
      let resolved: string;
      try {
        resolved = assertUploadFilePath(file, target);
      } catch {
        return { index, reason: '该上传目标不支持此文件' };
      }
      try {
        const stat = await fs.promises.lstat(resolved);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return { index, reason: '只能上传本机普通文件，不能上传目录或符号链接' };
        }
      } catch {
        return { index, reason: '无法读取所选文件，请重新选择' };
      }
      return { index, resolved };
    }));
    const accepted = checked.flatMap(item => item.resolved ? [{ path: item.resolved, index: item.index }] : []);
    const rejected = checked.flatMap(item => item.reason ? [{ index: item.index, reason: item.reason }] : []);
    if (!accepted.length) throw new Error(rejected[0].reason);
    const transferIds = await transfers.createUploads(accepted.map(item => item.path), target, index => {
      rejected.push({ index: accepted[index].index, reason: '无法读取所选文件，请重新选择' });
    });
    rejected.sort((a, b) => a.index - b.index);
    return { transferIds, ...(rejected.length ? { rejected } : {}) };
  }

  private requireTransfers(): RemoteTransferController {
    if (!this.transfers) throw new Error('客户端尚未完成握手');
    if (!this.capabilities?.compatible) throw new Error('客户端版本不兼容，请先修复并更新');
    if (this.capabilities.maintenance) throw new Error('服务维护期间暂停新的传输');
    return this.transfers;
  }

  pauseTransfer(id: string): void { this.requireTransfers().pauseTransfer(id); }
  resumeTransfer(id: string): void { this.requireTransfers().resumeTransfer(id); }
  async cancelTransfer(id: string): Promise<void> { await this.requireTransfers().cancelTransfer(id); }
  async revealDownload(id: string): Promise<{ revealed: boolean }> {
    return { revealed: await this.requireTransfers().revealDownload(id) };
  }
  async createDownloads(
    window: BrowserWindow,
    manifests: TeamFileDownloadManifest[],
    options?: CreateDownloadsOptions,
  ): Promise<CreateDownloadsResult> {
    const transfers = this.requireTransfers();
    let targetRoot: string | undefined;
    if (options?.chooseFolder) {
      const user = await transfers.currentUser();
      if (!user) throw new Error('请先登录后再下载');
      const defaultPath = transfers.getLastDownloadDirectory() || app.getPath('downloads');
      const selection = await dialog.showOpenDialog(window, {
        title: '选择成片保存文件夹',
        defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (selection.canceled || selection.filePaths.length === 0) return { transferIds: [], canceled: true };
      if (user !== await transfers.currentUser()) throw new Error('登录账号已切换，请重新下载');
      this.requireTransfers();
      targetRoot = selection.filePaths[0];
    }
    const transferIds = await transfers.createDownloads(
      manifests,
      targetRoot ? { targetRoot } : undefined,
    );
    return {
      transferIds,
      ...(targetRoot ? { targetFolderName: path.basename(targetRoot) || '所选目录' } : {}),
    };
  }

  updateInstallFailed(): void { this.background?.installFailed(); }

  async installClientUpdate(expectedSha256?: string): Promise<{ started: boolean; message?: string; upToDate?: boolean }> {
    if (this.updateStarting || this.background?.notice.phase === 'installing') return { started: true };
    this.updateStarting = true;
    try {
      await this.handshake();
      const manifestUrl = this.capabilities!.update?.manifestUrl;
      if (!manifestUrl) return { started: false, message: '服务尚未提供受控更新入口，请联系管理员修复。' };
      if (!this.transfers || this.capabilities?.maintenance) return { started: false, message: '服务暂不可用，请稍后重试。' };
      if (!this.installUpdateHandler) return { started: false, message: '此安装尚未配置独立更新助手，请使用受控修复包。' };
      let prepared: string | undefined;
      if (this.background) {
        const latest = await this.background.prepare(manifestUrl);
        if (!latest) return { started: false, upToDate: true, message: '当前已是最新版本。' };
        if (expectedSha256 !== undefined && expectedSha256 !== latest.sha256) {
          return { started: false, message: '服务器已发布另一版本，请确认新的更新提示。' };
        }
        prepared = latest.sha256;
      }
      if (this.capabilities?.maintenance || this.capabilities?.update?.manifestUrl !== manifestUrl) {
        return { started: false, message: '更新入口已变更，请稍后重试。' };
      }
      this.background?.installing();
      const result = await this.installUpdateHandler(manifestUrl, this.transfers, prepared);
      if (!result.started) this.updateInstallFailed();
      return result;
    } catch (error) {
      this.updateInstallFailed();
      throw error;
    } finally {
      this.updateStarting = false;
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.updateTimer);
    this.background?.stop();
    clearInterval(this.updateGateTimer);
    clearTimeout(this.transferPollTimer);
    this.transferPollWake = false;
    this.transferPolling = false;
    const transfers = this.transfers;
    this.transfers = null;
    await transfers?.stop();
  }
}

/** 只开放受信任主页面的全屏和文字复制；剪贴板读取、摄像头及子 frame 仍拒绝。 */
export function configureRemotePermissions(clientSession: Pick<Electron.Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>, origin: string): void {
  const allowed = (permission: string, url: string | undefined, isMainFrame: boolean, contents: Electron.WebContents | null) => {
    if (!['fullscreen', 'clipboard-sanitized-write'].includes(permission)
      || !isMainFrame || !url || !contents || contents.isDestroyed()) return false;
    try { return new URL(url).origin === origin && new URL(contents.getURL()).origin === origin; }
    catch { return false; }
  };
  clientSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowed(permission, details.requestingUrl, details.isMainFrame, contents));
  });
  clientSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    allowed(permission, details.requestingUrl || requestingOrigin, details.isMainFrame, contents));
}

export async function createRemoteClientHost(options: RemoteHostOptions): Promise<RemoteDesktopWindowHost> {
  const clientSession = options.session ?? electronSession.fromPartition('persist:creative-studio-team-client');
  const origin = new URL(options.origin).origin;
  if (options.connectionMode === 'direct') await clientSession.setProxy({ mode: 'direct' });
  configureRemotePermissions(clientSession, origin);
  clientSession.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, (details, callback) => {
    const requestHeaders = {
      ...details.requestHeaders,
      'x-creative-studio-client-version': app.getVersion(),
      'x-creative-studio-client-api': '1',
    };
    callback({ requestHeaders });
  });
  const remote = new RemoteClientController({ ...options, origin }, clientSession);
  await remote.start();
  return {
    mode: 'remote', origin, preloadPath: options.preloadPath,
    session: clientSession, remote,
    isQuitRequested: options.isQuitRequested,
    setIpcHandlerRemover: options.setIpcHandlerRemover,
    clearIpcHandlers: options.clearIpcHandlers,
    onWindowClosed: options.onWindowClosed,
    shutdown: options.shutdown,
  };
}

export async function confirmRemoteClientHealth(
  stateRoot: string,
  remote: RemoteDesktopWindowHost['remote'],
): Promise<void> {
  const releaseId = process.env.CREATIVE_STUDIO_CLIENT_RELEASE_ID;
  if (!releaseId) return;
  const status = await remote.getClientStatus();
  let stateSchema = 1;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(stateRoot, 'state.json'), 'utf8')) as { schemaVersion?: unknown };
    if (typeof state.schemaVersion === 'number') stateSchema = state.schemaVersion;
  } catch { /* schema 1 is the initial on-disk state */ }
  const healthPath = path.join(stateRoot, 'run', 'client-health.json');
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  const temporary = `${healthPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({
    releaseId, pid: process.pid, healthy: status.compatible, stateSchema, apiVersion: 1,
  }));
  fs.renameSync(temporary, healthPath);
}

export function defaultClientStateRoot(): string {
  return process.env.CREATIVE_STUDIO_CLIENT_STATE_ROOT
    ? path.resolve(process.env.CREATIVE_STUDIO_CLIENT_STATE_ROOT)
    : path.join(app.getPath('appData'), 'CreativeStudioClient');
}
