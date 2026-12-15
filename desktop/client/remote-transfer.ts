import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Session } from 'electron';
import { atomicJson } from './atomic-json';
import type { ClientDiagnosticInput } from './client-diagnostics';

export interface TeamFileDownloadManifest {
  fileId: string;
  seriesId: string;
  version: number;
  size: number;
  sha256: string;
  etag: string;
  displayName: string;
  /**
   * 下载根下的相对子目录（`<项目导出身份>/<两位序号>-v<成片版本>`）。
   *
   * 11 号票「一键下载全部」：清单按项目与导出版本分目录，`displayName` 仍是单层
   * 文件名（Windows 保留名与非法字符的校验照旧），目录只允许受管的相对分段。
   * 缺省时仍落在 `<账号>/downloads/<transferId>/`（旧行为不变）。
   */
  relativeDirectory?: string;
  /** 用户主动发起的批量导出下载：直接保存到用户选定目录，不写入自动交付回执。 */
  manual?: boolean;
}

export interface RemoteUploadTarget {
  resourceType: string;
  resourceId: string;
  targetKind?: string;
  role?: 'opening' | 'body';
}

type TransferKind = 'upload' | 'download';
type TransferState = 'queued' | 'running' | 'paused' | 'ready' | 'failed' | 'cancelled';
type PauseReason = 'identity' | 'manual' | 'update';
export type TransferPhase =
  | 'hashing' | 'uploading' | 'completing'
  | 'verifying' | 'downloading' | 'publishing' | 'receipt';

export const UPLOAD_CONCURRENCY = 2;
export const REMOTE_UPLOAD_USAGE_BY_TARGET_KIND: Readonly<Record<string, string>> = {
  project_image: 'image',
  batch_asset: 'batch_asset',
  canvas_asset: 'canvas_asset',
  detail_page_source: 'detail_page',
  mixcut_asset: 'mixcut_asset',
};

interface TransferRecord {
  id: string;
  kind: TransferKind;
  state: TransferState;
  pauseReason?: PauseReason;
  failureCode?: string;
  failureMessage?: string;
  phase?: TransferPhase;
  processedBytes?: number;
  totalBytes?: number;
  sourcePath?: string;
  sourceFingerprint?: string;
  expectedSha256?: string;
  expectedSize?: number;
  relativeName?: string;
  mimeType?: string;
  idempotencyKey?: string;
  target?: RemoteUploadTarget;
  uploadId?: string;
  partSize?: number;
  missingParts?: number[];
  manifest?: TeamFileDownloadManifest;
  /** 主进程目录选择框选定的用户保存根目录（仅由主进程写入）。 */
  customRoot?: string;
  localPath?: string;
  partPath?: string;
  serverDeviceId?: string;
  diagnosticEventId?: string;
  diagnosticActorUserId?: string;
  diagnosticPhase?: string;
}

interface AccountState {
  schemaVersion: 1;
  serverDeviceId?: string;
  lastDownloadDirectory?: string;
  transfers: TransferRecord[];
}

export interface PublicTransfer {
  id: string;
  kind: TransferKind;
  state: TransferState;
  pauseReason?: PauseReason;
  failureCode?: string;
  failureMessage?: string;
  phase?: TransferPhase;
  processedBytes?: number;
  totalBytes?: number;
  target?: RemoteUploadTarget;
  uploadId?: string;
  downloadId?: string;
  fileId?: string;
  displayName?: string;
}

interface RemoteTransferOptions {
  origin: string;
  deploymentId: string;
  stateRoot: string;
  session: Pick<Session, 'fetch' | 'cookies' | 'clearCache' | 'clearStorageData'>;
  platform: 'windows' | 'macos';
  reveal: (absolutePath: string) => void | Promise<void>;
  onDiagnostic?: (event: ClientDiagnosticInput & { actorUserId: string }) => void;
  diagnostics?: import('./client-diagnostic-reporter').ClientDiagnosticReporter;
}

const MANAGED_ID = /^[a-f0-9-]{36}$/;

async function updateHashWithFile(
  hash: ReturnType<typeof createHash>,
  filePath: string,
  onProgress?: (processedBytes: number) => void,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const handle = await fs.promises.open(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let processedBytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, processedBytes);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      processedBytes += bytesRead;
      onProgress?.(processedBytes);
    }
    return processedBytes;
  } finally {
    await handle.close();
  }
}

async function hashFile(
  filePath: string,
  onProgress?: (processedBytes: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256');
  await updateHashWithFile(hash, filePath, onProgress, signal);
  return hash.digest('hex');
}

function emptyAccount(): AccountState {
  return { schemaVersion: 1, transfers: [] };
}

function safeDisplayName(value: string): string {
  if (!value || value.length > 255 || value !== path.basename(value) || /[\\/:\u0000-\u001f]/.test(value)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) || /[. ]$/.test(value)) {
    throw new Error('交付文件名无效');
  }
  return value;
}

/**
 * 受管的相对子目录：只接受 `a/b` 这样的普通分段，拒绝绝对路径、穿越与 Windows 保留名。
 * 用于「一键下载全部」按项目与导出版本分目录的落盘位置。
 */
function safeRelativeDirectory(value: string): string {
  if (!value) return '';
  if (value.length > 512 || path.isAbsolute(value) || path.win32.isAbsolute(value)
    || /[\u0000-\u001f]/.test(value)) {
    throw new Error('交付目录无效');
  }
  const segments = value.split('/');
  if (segments.length > 6) throw new Error('交付目录层级过多');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') throw new Error('交付目录无效');
    if (/[\\<>:"|?*]/.test(segment) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
      || /[. ]$/.test(segment)) {
      throw new Error('交付目录包含非法名称');
    }
  }
  return segments.join(path.sep);
}

function transferFailure(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as NodeJS.ErrnoException).code === 'string') {
    return (error as NodeJS.ErrnoException).code!;
  }
  if (error instanceof Error && /^[a-z][a-z0-9_.-]*$/i.test(error.message)) return error.message;
  return 'transfer_failed';
}

const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  source_changed: '源文件已变化，请重新上传。',
  upload_cancelled: '上传已取消。',
  upload_validating: '上传正在完成，请稍后刷新。',
  media_type_mismatch: '文件类型不受支持。',
  invalid_input: '上传参数无效。',
  insufficient_storage: '服务器可用空间不足。',
  not_authenticated: '请先登录后再传输。',
};

function transferFailureMessage(code: string): string {
  if (FAILURE_MESSAGES[code]) return FAILURE_MESSAGES[code];
  if (code.startsWith('http_')) return `服务器未完成传输（${code.slice(5)}），请稍后重试。`;
  return '传输未完成，请重试。';
}

function sourceChangedError(): NodeJS.ErrnoException {
  const error = new Error('源文件已变化，请重新上传。') as NodeJS.ErrnoException;
  error.code = 'source_changed';
  return error;
}

function safeFailureCode(value: string): string {
  return /^[a-z][a-z0-9_.-]{0,79}$/i.test(value) ? value : 'transfer_failed';
}

function normalizeRemoteUploadTarget(target: RemoteUploadTarget): RemoteUploadTarget {
  if (!target || typeof target.resourceType !== 'string' || !target.resourceType.trim()
    || typeof target.resourceId !== 'string' || !target.resourceId.trim()) {
    throw new Error('上传目标无效');
  }
  const targetKind = target.targetKind;
  if (typeof targetKind !== 'string' || !REMOTE_UPLOAD_USAGE_BY_TARGET_KIND[targetKind]) {
    throw new Error('上传目标类型无效');
  }
  if (target.role !== undefined && targetKind !== 'batch_asset') {
    throw new Error('只有批量素材可以设置开场或正片角色');
  }
  if (target.role !== undefined && target.role !== 'opening' && target.role !== 'body') {
    throw new Error('批量素材角色无效');
  }
  return {
    resourceType: target.resourceType,
    resourceId: target.resourceId,
    targetKind,
    ...(target.role ? { role: target.role } : {}),
  };
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** 选定根目录须仍在原位置，已存在的子目录及目标文件均不能是链接。 */
function checkDownloadTarget(root: string, target: string): void {
  if (!contained(root, target) || path.relative(root, fs.realpathSync(root)) !== '') {
    throw new Error('保存路径不在选定目录内');
  }
  let current = root;
  for (const segment of path.relative(root, target).split(path.sep)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('保存路径包含链接，请重新选择文件夹');
    }
  }
}

/**
 * 校验通过的 `.part` 原子发布到目标名；目标已存在时换名（`名字 (2).ext`），
 * 绝不覆盖已有文件。与服务器侧的 `publishVerifiedTeamDownload` 同一语义，
 * 但这里在客户端主进程内跑（桌面端的下载目录可能已有同名旧文件）。
 */
async function publishWithoutOverwrite(partPath: string, desiredPath: string): Promise<string> {
  const directory = path.dirname(desiredPath);
  const displayName = path.basename(desiredPath);
  for (let index = 0; index < 10_000; index += 1) {
    const candidate = index === 0
      ? desiredPath
      : (() => {
          const extension = path.extname(displayName);
          const stem = displayName.slice(0, displayName.length - extension.length);
          return path.join(directory, `${stem} (${index})${extension}`);
        })();
    try {
      await fs.promises.link(partPath, candidate);
      await fs.promises.unlink(partPath);
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        // 跨卷或文件系统不支持硬链接时回落到排他复制（同样不覆盖）。
        try {
          await fs.promises.copyFile(partPath, candidate, fs.constants.COPYFILE_EXCL);
          await fs.promises.unlink(partPath);
          return candidate;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw copyError;
        }
      }
      throw error;
    }
  }
  throw new Error('同名文件过多，无法选择不覆盖的目标名');
}

export class RemoteTransferController {
  private readonly origin: string;
  private readonly deploymentId: string;
  private readonly stateRoot: string;
  private readonly session: RemoteTransferOptions['session'];
  private readonly platform: 'windows' | 'macos';
  private readonly reveal: RemoteTransferOptions['reveal'];
  private readonly onDiagnostic: RemoteTransferOptions['onDiagnostic'];
  private readonly clientDeviceId: string;
  private accountKey: string | null = null;
  private currentUserId: string | null = null;
  private identityResolved = false;
  private account: AccountState = emptyAccount();
  private readonly running = new Map<string, Promise<void>>();
  private readonly runningUploads = new Set<string>();
  private readonly pendingUploads = new Set<string>();
  private readonly aborts = new Map<string, AbortController>();
  private hashTail: Promise<void> = Promise.resolve();
  private updateBlocked = false;
  private readonly pollLifetime = new AbortController();
  private synchronizing: Promise<void> | null = null;
  private csrfToken: string | null = null;
  private readonly diagnostics: RemoteTransferOptions['diagnostics'];

  constructor(options: RemoteTransferOptions) {
    this.origin = new URL(options.origin).origin;
    this.deploymentId = options.deploymentId;
    this.stateRoot = path.resolve(options.stateRoot);
    this.session = options.session;
    this.platform = options.platform;
    this.reveal = options.reveal;
    this.onDiagnostic = options.onDiagnostic;
    this.diagnostics = options.diagnostics;
    const devicePath = path.join(this.stateRoot, 'device.json');
    let existing: { clientDeviceId?: string } = {};
    if (fs.existsSync(devicePath)) {
      try { existing = JSON.parse(fs.readFileSync(devicePath, 'utf8')) as { clientDeviceId?: string }; } catch { /* regenerate corrupt local identity */ }
    }
    this.clientDeviceId = existing.clientDeviceId && MANAGED_ID.test(existing.clientDeviceId)
      ? existing.clientDeviceId : randomUUID();
    if (this.clientDeviceId !== existing.clientDeviceId) atomicJson(devicePath, { schemaVersion: 1, clientDeviceId: this.clientDeviceId });
    if (options.diagnostics) options.diagnostics.rebindIdentity({
      deploymentId: this.deploymentId, clientDeviceId: this.clientDeviceId,
    });
  }

  get clientIdentity(): string {
    return this.clientDeviceId;
  }

  get clientDeploymentId(): string {
    return this.deploymentId;
  }

  /** 是否已经拿到过一次会话身份（登录或未登录都算）。 */
  get identityReady(): boolean {
    return this.identityResolved && !this.synchronizing;
  }

  get authenticatedUserId(): string | null {
    return this.currentUserId;
  }

  async currentUser(): Promise<string | null> {
    await this.synchronizeIdentity();
    return this.currentUserId;
  }

  reportUpdateResult(result: { status: string; clientEventId?: string; phase?: string }, actorUserId: string): void {
    if (result.status === 'committed' || !result.clientEventId) return;
    this.diagnostics?.capture({
      actorUserId, clientEventId: result.clientEventId, stage: 'client_update',
      phase: result.phase ?? (result.status === 'rolled_back' ? 'recovery' : 'installation'), code: result.status === 'rejected' ? 'update_rejected' : 'update_recovery_failed',
      capturedAt: new Date().toISOString(),
    });
    void this.diagnostics?.flush().catch(() => undefined);
  }

  async flushDiagnostics(): Promise<void> {
    await this.diagnostics?.flush().catch(() => undefined);
  }

  private keyFor(userId: string): string {
    return createHash('sha256').update(`${this.deploymentId}\n${this.origin}\n${userId}\n${this.clientDeviceId}`).digest('hex');
  }

  private accountRoot(key = this.accountKey): string {
    if (!key) throw new Error('尚未建立账号传输上下文');
    return path.join(this.stateRoot, 'accounts', key);
  }

  private accountPath(key = this.accountKey): string {
    return path.join(this.accountRoot(key), 'transfers.json');
  }

  private inAccount<T>(key: string, action: () => T): T {
    const currentKey = this.accountKey;
    const currentAccount = this.account;
    try { this.accountKey = key; this.account = this.loadAccount(key); return action(); }
    finally { this.account = currentAccount; this.accountKey = currentKey; }
  }

  private loadAccount(key: string): AccountState {
    const filePath = this.accountPath(key);
    if (!fs.existsSync(filePath)) return emptyAccount();
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as AccountState;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.transfers)) throw new Error('本机客户端传输状态不兼容');
    return parsed;
  }

  private save(): void {
    if (!this.accountKey) return;
    atomicJson(this.accountPath(), this.account);
  }

  private publicRecord(record: TransferRecord): PublicTransfer {
    return {
      id: record.id,
      kind: record.kind,
      state: record.state,
      pauseReason: record.pauseReason,
      failureCode: record.failureCode,
      failureMessage: record.failureMessage,
      phase: record.phase,
      processedBytes: record.processedBytes,
      totalBytes: record.totalBytes,
      target: record.kind === 'upload' && record.target ? { ...record.target } : undefined,
      uploadId: record.kind === 'upload' ? record.uploadId : undefined,
      downloadId: record.kind === 'download' ? record.id : undefined,
      fileId: record.manifest?.fileId,
      displayName: record.relativeName ?? record.manifest?.displayName,
    };
  }

  listTransfers(): PublicTransfer[] {
    return this.account.transfers.map((record) => this.publicRecord(record));
  }

  private requireRecord(id: string, kind?: TransferKind): TransferRecord {
    if (typeof id !== 'string' || !MANAGED_ID.test(id)) throw new Error('只接受受管传输或下载 ID');
    const record = this.account.transfers.find((candidate) => candidate.id === id && (!kind || candidate.kind === kind));
    if (!record) throw new Error('受管传输或下载 ID 不存在');
    return record;
  }

  private async cookieHeader(): Promise<string> {
    const cookies = await this.session.cookies.get({ url: this.origin });
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  private async request(pathname: string, options: {
    method?: string;
    body?: Uint8Array | string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    csrf?: boolean;
  } = {}): Promise<Response> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      accept: 'application/json, application/octet-stream',
      ...options.headers,
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers.origin = this.origin;
      if (options.csrf !== false) headers['x-csrf-token'] = await this.ensureCsrf(options.signal);
    }
    // CSRF bootstrap can set the Cookie: read the jar after it has completed.
    headers.cookie = await this.cookieHeader();
    const fetchPromise = this.session.fetch(`${this.origin}${pathname}`, {
      method,
      headers,
      body: options.body as BodyInit | null | undefined,
      signal: options.signal,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'include',
    });
    // 每个分片都复用传输的信号。仅用 once 会把已完成请求的闭包留到整项取消。
    const { signal } = options;
    let onAbort: (() => void) | undefined;
    let response: Response;
    try {
      response = signal
        ? await Promise.race([
          fetchPromise,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        ])
        : await fetchPromise;
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (!response.ok) {
      const failure = new Error('transfer_failed') as NodeJS.ErrnoException & { statusCode?: number };
      let serverCode: string | undefined;
      try {
        const body = await response.json() as { error?: unknown };
        if (typeof body.error === 'string' && /^[a-z][a-z0-9_.-]{0,79}$/i.test(body.error)) {
          serverCode = body.error;
        }
      } catch { /* Non-JSON proxy failures keep the HTTP status code. */ }
      failure.code = serverCode ?? `http_${response.status}`;
      failure.statusCode = response.status;
      throw failure;
    }
    return response;
  }

  private async ensureCsrf(signal?: AbortSignal): Promise<string> {
    if (this.csrfToken) return this.csrfToken;
    const response = await this.request('/api/team/auth/csrf', { signal, csrf: false });
    const body = await response.json() as { csrfToken?: unknown };
    if (typeof body.csrfToken !== 'string' || !body.csrfToken) throw new Error('无法建立安全写入会话');
    this.csrfToken = body.csrfToken;
    return this.csrfToken;
  }

  private pauseForIdentity(): void {
    for (const record of this.account.transfers) {
      if (record.state !== 'queued' && record.state !== 'running') continue;
      record.state = 'paused';
      record.pauseReason = 'identity';
      this.aborts.get(record.id)?.abort();
    }
    if (this.accountKey) this.save();
  }

  private pollSignal(): AbortSignal {
    return AbortSignal.any([this.pollLifetime.signal, AbortSignal.timeout(15_000)]);
  }

  async synchronizeIdentity(): Promise<void> {
    if (this.synchronizing) return this.synchronizing;
    this.synchronizing = (async () => {
      const signal = this.pollSignal();
      const response = await this.request('/api/team/auth/session', { csrf: false, signal });
      const body = await response.json() as { authenticated?: boolean; user?: { id?: unknown } };
      signal.throwIfAborted();
      const userId = body.authenticated && typeof body.user?.id === 'string' ? body.user.id : null;
      this.diagnostics?.setIdentity(userId);
      if (userId) void this.diagnostics?.flush().catch(() => undefined);
      if (userId === this.currentUserId) return;
      const previousKey = this.accountKey;
      if (previousKey) {
        this.pauseForIdentity();
        this.pendingUploads.clear();
      }
      this.csrfToken = null;
      if (previousKey) {
        await this.session.clearCache();
        await this.session.clearStorageData({
          storages: ['cachestorage', 'serviceworkers', 'indexdb', 'localstorage'],
        });
        this.pollLifetime.signal.throwIfAborted();
      }
      if (!userId) {
        this.currentUserId = null;
        this.accountKey = null;
        this.account = emptyAccount();
        return;
      }
      const nextKey = this.keyFor(userId);
      const nextAccount = this.loadAccount(nextKey);
      this.currentUserId = userId;
      this.accountKey = nextKey;
      this.account = nextAccount;
      // 异常退出不会触发 stop()。只恢复原本在执行或排队的任务，保留手动暂停和终态。
      for (const record of this.account.transfers) {
        if ((record.kind === 'upload' || record.customRoot) && (record.state === 'running' || record.state === 'queued')) {
          record.state = 'paused';
          record.pauseReason = this.updateBlocked ? 'update' : 'identity';
        }
      }
      if (!this.updateBlocked) {
        this.resumeReason('identity');
        this.resumeReason('update');
      }
    })();
    try {
      await this.synchronizing;
      if (!this.pollLifetime.signal.aborted) this.identityResolved = true;
    } catch (error) {
      this.identityResolved = false;
      throw error;
    } finally {
      this.synchronizing = null;
    }
  }

  private track(record: TransferRecord, operation: () => Promise<void>): void {
    if (record.state !== 'queued' || this.updateBlocked || !this.accountKey) return;
    if (record.kind === 'upload') {
      this.pendingUploads.add(record.id);
      this.pumpUploads();
      return;
    }
    this.startTracked(record, operation);
  }

  private pumpUploads(): void {
    if (this.updateBlocked || !this.accountKey) return;
    let slots = Math.max(0, UPLOAD_CONCURRENCY - this.runningUploads.size);
    while (slots > 0) {
      let next: TransferRecord | undefined;
      for (const id of this.pendingUploads) {
        const candidate = this.account.transfers.find((record) => record.id === id);
        if (!candidate || candidate.kind !== 'upload' || candidate.state !== 'queued') {
          this.pendingUploads.delete(id);
          continue;
        }
        if (this.running.has(id)) continue;
        next = candidate;
        break;
      }
      if (!next) return;
      this.pendingUploads.delete(next.id);
      this.startTracked(next, () => this.runUpload(next!));
      slots -= 1;
    }
  }

  private startTracked(record: TransferRecord, operation: () => Promise<void>): void {
    if (record.state !== 'queued' || this.updateBlocked || !this.accountKey) return;
    const finishing = this.running.get(record.id);
    if (finishing) {
      // 上一轮暂停正在关闭文件；等待它释放句柄后再接续同一项。
      void finishing.then(() => {
        if (this.account.transfers.includes(record)) this.track(record, operation);
      });
      return;
    }
    const key = this.accountKey;
    const abort = new AbortController();
    this.aborts.set(record.id, abort);
    record.state = 'running';
    if (record.kind === 'upload') this.runningUploads.add(record.id);
    this.save();
    const promise = operation()
      .then(() => {
        if (record.state !== 'ready' && record.state !== 'cancelled' && record.state !== 'paused') {
          record.state = 'ready';
          delete record.pauseReason;
        }
      })
      .catch((error: unknown) => {
        if (record.state === 'paused' || record.state === 'cancelled' || abort.signal.aborted) return;
        record.state = 'failed';
        record.failureCode = transferFailure(error);
        record.failureMessage = transferFailureMessage(record.failureCode);
        record.diagnosticPhase = record.diagnosticPhase ?? 'transport';
        if (!record.diagnosticEventId) {
          const actorUserId = record.diagnosticActorUserId;
          if (actorUserId) {
            record.diagnosticEventId = randomUUID();
            if (key === this.accountKey) this.save();
            else this.inAccount(key, () => { this.save(); });
            const diagnostic = {
              actorUserId, clientEventId: record.diagnosticEventId, stage: record.kind,
              phase: record.diagnosticPhase ?? 'transport', code: safeFailureCode(record.failureCode),
              transferId: record.id,
              resourceType: record.kind === 'upload' ? record.target?.resourceType : undefined,
              resourceId: record.kind === 'upload' ? record.target?.resourceId : undefined,
            };
            try {
              this.diagnostics?.report(diagnostic);
              this.onDiagnostic?.(diagnostic);
            } catch { /* Diagnostics never change the transfer result. */ }
          }
        }
      })
      .finally(() => {
        this.aborts.delete(record.id);
        this.running.delete(record.id);
        this.runningUploads.delete(record.id);
        if (key === this.accountKey) this.save();
        else {
          const previous = this.account;
          const previousKey = this.accountKey;
          try { this.accountKey = key; this.account = this.loadAccount(key); this.save(); }
          finally { this.account = previous; this.accountKey = previousKey; }
        }
        this.pumpUploads();
      });
    this.running.set(record.id, promise);
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      this.pumpUploads();
      if (!this.running.size) return;
      await Promise.allSettled([...this.running.values()]);
    }
  }

  private requireActive(): void {
    if (!this.currentUserId || !this.accountKey) {
      const error = new Error('请先登录后再传输') as NodeJS.ErrnoException;
      error.code = 'not_authenticated';
      throw error;
    }
    if (this.updateBlocked) throw new Error('客户端更新期间传输已暂停');
  }

  async createUploads(
    filePaths: string[],
    target: RemoteUploadTarget,
    onRejected?: (index: number) => void,
  ): Promise<string[]> {
    this.requireActive();
    if (!Array.isArray(filePaths) || filePaths.length < 1 || filePaths.length > 100) throw new Error('上传文件数量无效');
    const normalizedTarget = normalizeRemoteUploadTarget(target);
    const account = this.account;
    const sources = await Promise.allSettled(filePaths.map(async (selected) => {
      const sourcePath = path.resolve(selected);
      const stat = await fs.promises.lstat(sourcePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('只能上传本机普通文件');
      return {
        sourcePath,
        stat,
        fingerprint: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      };
    }));
    this.requireActive();
    if (account !== this.account) throw new Error('账号已切换，请重新选择上传文件');
    const ids: string[] = [];
    const records: TransferRecord[] = [];
    for (const [index, result] of sources.entries()) {
      if (result.status === 'rejected') {
        if (!onRejected) throw new Error('无法读取所选文件，请重新选择');
        onRejected(index);
        continue;
      }
      const source = result.value;
      const record: TransferRecord = {
        id: randomUUID(), kind: 'upload', state: 'queued', sourcePath: source.sourcePath,
        sourceFingerprint: source.fingerprint,
        expectedSize: source.stat.size, totalBytes: source.stat.size, processedBytes: 0,
        phase: 'hashing', relativeName: path.basename(source.sourcePath),
        mimeType: 'application/octet-stream', idempotencyKey: randomUUID(), target: normalizedTarget,
        diagnosticActorUserId: this.currentUserId!,
      };
      records.push(record);
      ids.push(record.id);
    }
    this.account.transfers.push(...records);
    this.save();
    for (const record of records) this.track(record, () => this.runUpload(record));
    return ids;
  }

  private async withHashingTurn<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.hashTail;
    let release!: () => void;
    this.hashTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async runUpload(record: TransferRecord): Promise<void> {
    record.diagnosticPhase = 'registration';
    const abort = this.aborts.get(record.id)!;
    const stat = await fs.promises.lstat(record.sourcePath!);
    if (!stat.isFile() || stat.isSymbolicLink()) throw sourceChangedError();
    const fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (fingerprint !== record.sourceFingerprint) throw sourceChangedError();
    record.totalBytes = stat.size;
    if (!record.expectedSha256) {
      record.phase = 'hashing';
      record.processedBytes = 0;
      record.expectedSha256 = await this.withHashingTurn(() => hashFile(
        record.sourcePath!,
        (processedBytes) => { record.processedBytes = processedBytes; },
        abort.signal,
      ));
      abort.signal.throwIfAborted();
      const afterHash = await fs.promises.stat(record.sourcePath!);
      if (`${afterHash.size}:${afterHash.mtimeMs}:${afterHash.ctimeMs}` !== fingerprint) throw sourceChangedError();
      this.save();
    }
    // 进程可能在服务端落盘与本地回执保存之间退出。已登记的传输以服务端缺片清单为准。
    const response = record.uploadId
      ? await this.request('/api/team/uploads/' + encodeURIComponent(record.uploadId), { signal: abort.signal })
      : await this.request('/api/team/uploads', {
        method: 'POST', signal: abort.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target: record.target, targetKind: record.target?.targetKind,
          deviceId: await this.serverDeviceId(abort.signal),
          relativeName: record.relativeName, mimeType: record.mimeType,
          usage: REMOTE_UPLOAD_USAGE_BY_TARGET_KIND[record.target!.targetKind!],
          ...(record.target?.role ? { role: record.target.role } : {}),
          expectedSize: record.expectedSize, expectedSha256: record.expectedSha256,
          sourceFingerprint: record.sourceFingerprint, idempotencyKey: record.idempotencyKey,
        }),
      });
    const body = await response.json() as {
      id?: string; uploadId?: string; state?: string; partSize?: number; missingParts?: number[];
    };
    abort.signal.throwIfAborted();
    const uploadId = body.uploadId ?? body.id;
    if (!uploadId || typeof uploadId !== 'string' || (record.uploadId && record.uploadId !== uploadId)) {
      throw new Error('上传登记响应无效');
    }
    if (body.state === 'ready') {
      record.state = 'ready';
      record.processedBytes = record.expectedSize;
      return;
    }
    if (body.state === 'cancelled') {
      record.state = 'cancelled';
      return;
    }
    const partSize = body.partSize;
    if (!partSize || !Number.isSafeInteger(partSize) || partSize < 1 || !Array.isArray(body.missingParts)) {
      throw new Error('上传分片信息无效');
    }
    const totalParts = Math.ceil(stat.size / partSize);
    if (body.missingParts.some(part => !Number.isSafeInteger(part) || part < 1 || part > totalParts)) {
      throw new Error('上传分片编号无效');
    }
    record.uploadId = uploadId;
    record.partSize = partSize;
    record.missingParts = [...new Set(body.missingParts)];
    record.processedBytes = stat.size - record.missingParts.reduce(
      (sum, part) => sum + Math.min(partSize, stat.size - (part - 1) * partSize), 0,
    );
    this.save();
    const handle = await fs.promises.open(record.sourcePath!, 'r');
    record.phase = 'uploading';
    record.diagnosticPhase = 'parts';
    try {
      for (const part of record.missingParts ?? []) {
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const length = Math.min(record.partSize!, record.expectedSize! - (part - 1) * record.partSize!);
        const bytes = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(bytes, 0, length, (part - 1) * record.partSize!);
        abort.signal.throwIfAborted();
        if (bytesRead !== length) throw sourceChangedError();
        await this.request(`/api/team/uploads/${encodeURIComponent(record.uploadId)}/parts/${part}`, {
          method: 'PUT', signal: abort.signal, body: bytes,
          headers: { 'content-type': 'application/octet-stream' },
        });
        record.missingParts = record.missingParts!.filter((candidate) => candidate !== part);
        record.processedBytes = Math.min(record.totalBytes!, (record.processedBytes ?? 0) + length);
        this.save();
      }
    } finally { await handle.close(); }
    const finalStat = await fs.promises.stat(record.sourcePath!);
    if (`${finalStat.size}:${finalStat.mtimeMs}:${finalStat.ctimeMs}` !== record.sourceFingerprint) {
      throw sourceChangedError();
    }
    record.phase = 'completing';
    record.processedBytes = record.expectedSize;
    record.diagnosticPhase = 'completion';
    this.save();
    await this.request(`/api/team/uploads/${encodeURIComponent(record.uploadId)}/complete`, {
      method: 'POST', signal: abort.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedSha256: record.expectedSha256, sourceFingerprint: record.sourceFingerprint }),
    });
    record.state = 'ready';
    delete record.failureCode;
    delete record.failureMessage;
    delete record.pauseReason;
  }

  private async serverDeviceId(signal?: AbortSignal): Promise<string> {
    if (this.account.serverDeviceId) return this.account.serverDeviceId;
    const account = this.account;
    const user = this.currentUserId;
    const response = await this.request('/api/team/devices', {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientDeviceId: this.clientDeviceId, displayName: "林视 Lin's Vision 轻客户端", platform: this.platform,
      }),
    });
    const body = await response.json() as { id?: unknown };
    signal?.throwIfAborted();
    if (this.account !== account || this.currentUserId !== user) throw new Error('登录账号已切换');
    if (typeof body.id !== 'string' || !body.id) throw new Error('设备登记响应无效');
    this.account.serverDeviceId = body.id;
    this.save();
    return body.id;
  }

  getLastDownloadDirectory(): string | undefined {
    const candidate = this.account.lastDownloadDirectory;
    if (!candidate || !path.isAbsolute(candidate)) return undefined;
    try {
      return fs.statSync(candidate).isDirectory() ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  async createDownloads(
    manifests: TeamFileDownloadManifest[],
    options?: { targetRoot?: string },
  ): Promise<string[]> {
    this.requireActive();
    if (!Array.isArray(manifests)) throw new Error('下载清单无效');
    let customRoot: string | undefined;
    if (options?.targetRoot !== undefined) {
      if (typeof options.targetRoot !== 'string' || !path.isAbsolute(options.targetRoot)) {
        throw new Error('保存目录无效');
      }
      customRoot = fs.realpathSync(options.targetRoot);
      if (!fs.statSync(customRoot).isDirectory()) throw new Error('保存目录无效');
      this.account.lastDownloadDirectory = customRoot;
      this.save();
    }
    const ids: string[] = [];
    for (const manifest of manifests) {
      if (!manifest || typeof manifest.fileId !== 'string' || !Number.isSafeInteger(manifest.size) || manifest.size < 0
        || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !Number.isSafeInteger(manifest.version) || manifest.version < 1) {
        throw new Error('下载清单无效');
      }
      const displayName = safeDisplayName(manifest.displayName);
      const relativeDirectory = safeRelativeDirectory(manifest.relativeDirectory ?? '');
      if (customRoot) {
        const directory = relativeDirectory ? path.join(customRoot, relativeDirectory) : customRoot;
        const desiredPath = path.join(directory, displayName);
        const existing = this.account.transfers.find((record) => record.kind === 'download'
          && record.manifest?.fileId === manifest.fileId && record.manifest.version === manifest.version
          && record.customRoot === customRoot
          && record.manifest.displayName === displayName && record.manifest.relativeDirectory === relativeDirectory
          && record.state !== 'cancelled');
        if (existing) {
          if (existing.state === 'queued' || existing.state === 'running') {
            ids.push(existing.id);
            continue;
          }
          // runDownload 重新校验上次实际发布名（可能有同名后缀）。
          existing.state = 'queued';
          delete existing.pauseReason;
          delete existing.failureCode;
          delete existing.diagnosticEventId;
          delete existing.diagnosticPhase;
          existing.manifest = { ...manifest, displayName, relativeDirectory };
          existing.localPath ??= desiredPath;
          ids.push(existing.id);
          this.save();
          this.track(existing, () => this.runDownload(existing));
          continue;
        }
        const id = randomUUID();
        const record: TransferRecord = {
          id,
          kind: 'download',
          state: 'queued',
          totalBytes: manifest.size,
          processedBytes: 0,
          manifest: { ...manifest, displayName, relativeDirectory },
          customRoot,
          localPath: desiredPath,
          diagnosticActorUserId: this.currentUserId!,
        };
        this.account.transfers.push(record);
        ids.push(id);
        this.save();
        this.track(record, () => this.runDownload(record));
        continue;
      }
      const existing = this.account.transfers.find((record) => record.kind === 'download'
        && record.manifest?.fileId === manifest.fileId && record.manifest.version === manifest.version
        && !record.customRoot
        && record.state !== 'cancelled');
      if (existing) { ids.push(existing.id); continue; }
      const id = randomUUID();
      // 11 号票：按项目与导出版本分目录（`<账号>/downloads/<相对目录>/<文件名>`）。
      // 目录由受管分段拼成，落盘端仍用硬链接发布、EEXIST 换名，同名绝不覆盖。
      const directory = relativeDirectory
        ? path.join(this.accountRoot(), 'downloads', relativeDirectory)
        : path.join(this.accountRoot(), 'downloads', id);
      const record: TransferRecord = {
        id, kind: 'download', state: 'queued', totalBytes: manifest.size, processedBytes: 0,
        manifest: { ...manifest, displayName, relativeDirectory },
        localPath: path.join(directory, displayName), partPath: path.join(directory, `${displayName}.part`),
        diagnosticActorUserId: this.currentUserId!,
      };
      this.account.transfers.push(record);
      ids.push(id);
      this.save();
      this.track(record, () => this.runDownload(record));
    }
    return ids;
  }

  private async runDownload(record: TransferRecord): Promise<void> {
    const manifest = record.manifest!;
    const abort = this.aborts.get(record.id)!;
    record.totalBytes = manifest.size;
    record.processedBytes = 0;
    // 手选目录中的同名 .part 可能属于用户或旧版本，永远不接管它。
    const partPath = this.downloadPartPath(record);
    if (record.customRoot) checkDownloadTarget(record.customRoot, record.localPath!);
    record.diagnosticPhase = 'receipt';
    const receipt = async (): Promise<void> => {
      if (manifest.manual) return;
      record.phase = 'receipt';
      record.diagnosticPhase = 'receipt';
      await this.request('/api/team/downloads/receipts', {
        method: 'POST', signal: abort.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: await this.serverDeviceId(abort.signal), fileId: manifest.fileId,
          artifactVersion: manifest.version, state: 'completed', etag: manifest.etag, verifiedSha256: manifest.sha256,
        }),
      });
    };
    if (fs.existsSync(record.localPath!)) {
      record.phase = 'verifying';
      record.diagnosticPhase = 'verification';
      if (fs.statSync(record.localPath!).size === manifest.size
        && await hashFile(record.localPath!, undefined, abort.signal) === manifest.sha256) {
        record.processedBytes = manifest.size;
        await receipt();
        record.state = 'ready';
        return;
      }
      if (!record.customRoot) {
        throw new Error('既有交付文件与当前版本清单不符，拒绝覆盖');
      }
    }
    fs.mkdirSync(path.dirname(partPath), { recursive: true });
    record.phase = 'downloading';
    record.diagnosticPhase = 'content';
    const part = fs.statSync(partPath, { throwIfNoEntry: false });
    let offset = part?.size ?? 0;
    record.processedBytes = Math.min(offset, manifest.size);
    const publish = async () => {
      abort.signal.throwIfAborted();
      if (record.customRoot) checkDownloadTarget(record.customRoot, record.localPath!);
      fs.mkdirSync(path.dirname(record.localPath!), { recursive: true });
      record.phase = 'publishing';
      record.diagnosticPhase = 'publication';
      record.localPath = await publishWithoutOverwrite(partPath, record.localPath!);
      await receipt();
      record.state = 'ready';
    };
    if (part && offset >= manifest.size) {
      record.phase = 'verifying';
      if (offset === manifest.size && await hashFile(partPath, undefined, abort.signal) === manifest.sha256) {
        record.processedBytes = manifest.size;
        await publish();
        return;
      }
      fs.unlinkSync(partPath);
      offset = 0;
    }
    const headers: Record<string, string> = {};
    if (offset > 0) { headers.range = `bytes=${offset}-`; headers['if-range'] = manifest.etag; }
    const response = await this.request(`/api/team/files/${encodeURIComponent(manifest.fileId)}`, {
      signal: abort.signal, headers,
    });
    abort.signal.throwIfAborted();
    if (offset > 0 && response.status !== 206) { fs.unlinkSync(partPath); offset = 0; }
    if (offset === 0 && response.status !== 200 && response.status !== 206) throw new Error('下载响应无效');
    if (!response.body) throw new Error('下载响应没有内容');
    const hash = createHash('sha256');
    let total = offset;
    if (offset > 0) {
      const hashedBytes = await updateHashWithFile(hash, partPath, (processed) => {
        record.processedBytes = processed;
      }, abort.signal);
      if (hashedBytes !== offset) {
        throw new Error('下载续传文件长度已变化');
      }
    }
    const fd = fs.openSync(partPath, offset > 0 ? 'a' : 'w');
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        abort.signal.throwIfAborted();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > manifest.size) throw new Error('下载内容超过清单大小');
        fs.writeSync(fd, value);
        hash.update(value);
        record.processedBytes = total;
      }
    } finally { fs.closeSync(fd); }
    if (total !== manifest.size) throw new Error('下载内容不完整');
    if (hash.digest('hex') !== manifest.sha256) {
      fs.unlinkSync(partPath);
      throw new Error('下载哈希校验失败');
    }
    await publish();
  }

  private downloadPartPath(record: TransferRecord): string {
    return record.customRoot
      ? path.join(this.accountRoot(), 'download-staging', `${record.id}.part`)
      : record.partPath!;
  }

  async syncDeliveries(): Promise<string[]> {
    this.requireActive();
    const signal = this.pollSignal();
    const account = this.account;
    const user = this.currentUserId;
    const deviceId = await this.serverDeviceId(signal);
    const response = await this.request(`/api/team/downloads?deviceId=${encodeURIComponent(deviceId)}`, { signal });
    const body = await response.json() as {
      items?: Array<{ manifest?: TeamFileDownloadManifest; deliveryState?: string }>;
    };
    signal.throwIfAborted();
    if (account !== this.account || user !== this.currentUserId) return [];
    if (!Array.isArray(body.items)) throw new Error('设备交付清单响应无效');
    const manifests = body.items
      .filter((item) => item.deliveryState !== 'suppressed' && item.manifest)
      .map((item) => item.manifest!);
    const ids = await this.createDownloads(manifests);
    // 失败/暂停的自动下载不会在后台重试；不要把这类记录当成活跃交付，
    // 否则清单每次重放都会把轮询固定在 1 秒。
    return ids.filter((id) => {
      const record = this.account.transfers.find((candidate) => candidate.id === id);
      return record?.state === 'queued' || record?.state === 'running';
    });
  }

  async revealDownload(downloadId: string): Promise<boolean> {
    const record = this.requireRecord(downloadId, 'download');
    if (record.state !== 'ready' || !record.localPath || !fs.existsSync(record.localPath)) throw new Error('下载尚未完成或文件不存在');
    const allowedRoot = record.customRoot ? path.resolve(record.customRoot) : path.join(this.accountRoot(), 'downloads');
    if (record.customRoot) checkDownloadTarget(allowedRoot, record.localPath);
    if (!contained(allowedRoot, record.localPath)) throw new Error('只允许定位受管下载目录内的文件');
    await this.reveal(record.localPath);
    return true;
  }

  pauseTransfer(id: string): void {
    const record = this.requireRecord(id);
    if (record.state === 'ready' || record.state === 'cancelled') return;
    this.pendingUploads.delete(id);
    record.state = 'paused';
    record.pauseReason = 'manual';
    this.aborts.get(id)?.abort();
    this.save();
  }

  resumeTransfer(id: string): void {
    const record = this.requireRecord(id);
    if (record.state !== 'paused' && record.state !== 'failed') return;
    record.state = 'queued';
    delete record.pauseReason;
    delete record.failureCode;
    delete record.failureMessage;
    delete record.diagnosticEventId;
    delete record.diagnosticPhase;
    this.save();
    this.track(record, () => record.kind === 'upload' ? this.runUpload(record) : this.runDownload(record));
  }

  async cancelTransfer(id: string): Promise<void> {
    const record = this.requireRecord(id);
    this.pendingUploads.delete(id);
    record.state = 'cancelled';
    this.aborts.get(id)?.abort();
    if (record.kind === 'upload' && record.uploadId) {
      await this.request(`/api/team/uploads/${encodeURIComponent(record.uploadId)}`, { method: 'DELETE' });
    }
    const partPath = record.kind === 'download' ? this.downloadPartPath(record) : record.partPath;
    if (partPath && fs.existsSync(partPath)) fs.rmSync(partPath);
    this.save();
  }

  private resumeReason(reason: PauseReason): void {
    for (const record of this.account.transfers) {
      if (record.state !== 'paused' || record.pauseReason !== reason) continue;
      record.state = 'queued';
      delete record.pauseReason;
      this.track(record, () => record.kind === 'upload' ? this.runUpload(record) : this.runDownload(record));
    }
    this.save();
  }

  async pauseForUpdate(): Promise<void> {
    if (this.updateBlocked) {
      await this.waitForIdle();
      return;
    }
    this.updateBlocked = true;
    this.pendingUploads.clear();
    for (const record of this.account.transfers) {
      if (record.state !== 'queued' && record.state !== 'running') continue;
      record.state = 'paused';
      record.pauseReason = 'update';
      this.aborts.get(record.id)?.abort();
    }
    this.save();
    await this.waitForIdle();
  }

  resumeAfterUpdate(): void {
    if (!this.updateBlocked) return;
    this.updateBlocked = false;
    this.resumeReason('update');
  }

  async stop(): Promise<void> {
    this.pollLifetime.abort();
    this.pendingUploads.clear();
    if (!this.updateBlocked) this.pauseForIdentity();
    await this.waitForIdle();
    this.accountKey = null;
    this.currentUserId = null;
    this.identityResolved = false;
    this.account = emptyAccount();
  }
}
