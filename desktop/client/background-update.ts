import fs from 'node:fs';
import path from 'node:path';
import type { ClientUpdateNotice } from '../bridge-types';
import { readClientUpdate } from './update-check';
import { matchesArchive, preparedArchive, saveUpdateArchive } from './update-archive';
import type { SignedUpdateManifest } from './update-package';

type CheckOptions = Parameters<typeof readClientUpdate>[0];

export class BackgroundClientUpdate {
  private pending?: Promise<SignedUpdateManifest | null>;
  private readonly abort = new AbortController();
  private verified?: string;
  notice: ClientUpdateNotice = { phase: 'idle' };

  constructor(private readonly options: Omit<CheckOptions, 'manifestUrl'>,
    private readonly changed: (notice: ClientUpdateNotice) => void) {}

  prepare(manifestUrl: string): Promise<SignedUpdateManifest | null> {
    this.pending ??= this.prepareOnce(manifestUrl).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private publish(notice: ClientUpdateNotice): void {
    this.notice = notice;
    if (!this.abort.signal.aborted) this.changed(notice);
  }

  private async prepareOnce(manifestUrl: string): Promise<SignedUpdateManifest | null> {
    const { latest, upToDate } = await readClientUpdate({ ...this.options, manifestUrl });
    this.abort.signal.throwIfAborted();
    const archive = preparedArchive(this.options.installRoot, latest.sha256);
    const cache = path.dirname(archive);
    // Only this install's single-instance client writes this dedicated cache.
    if (fs.existsSync(cache)) {
      for (const name of await fs.promises.readdir(cache)) {
        if (/^[a-f0-9]{64}\.zip(?:\.part)?$/.test(name) && (upToDate || name !== path.basename(archive))) {
          await fs.promises.rm(path.join(cache, name), { force: true }).catch(() => undefined);
        }
      }
    }
    if (upToDate) {
      this.verified = undefined;
      this.publish({ phase: 'idle' });
      return null;
    }
    const base = { releaseId: latest.releaseId, sha256: latest.sha256, total: latest.size };
    const temporary = archive + '.part';
    try {
      if (this.verified !== latest.sha256 || !fs.existsSync(archive)) {
        if (!await matchesArchive(archive, latest)) {
          await fs.promises.rm(archive, { force: true });
          const space = await fs.promises.statfs(this.options.installRoot);
          if (space.bavail * space.bsize < latest.size + 64 * 1024 ** 2) throw new Error('下载更新的磁盘空间不足');
          this.publish({ ...base, phase: 'downloading', received: 0 });
          const response = await this.options.fetch(latest.packageUrl, {
            redirect: 'error', credentials: 'omit', cache: 'no-store',
            signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30 * 60_000)]),
          });
          let last = 0;
          await saveUpdateArchive(latest, temporary, response, received => {
            if (Date.now() - last >= 200 || received === latest.size) {
              last = Date.now();
              this.publish({ ...base, phase: 'downloading', received });
            }
          });
          this.abort.signal.throwIfAborted();
          await fs.promises.rename(temporary, archive);
        }
        this.verified = latest.sha256;
      }
      this.publish({ ...base, phase: 'ready', received: latest.size });
      return latest;
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
      this.publish({ ...base, phase: 'failed', received: 0 });
      throw error;
    }
  }

  installing(): void {
    if (this.notice.phase === 'ready') this.publish({ ...this.notice, phase: 'installing' });
  }

  installFailed(): void {
    this.verified = undefined;
    if (this.notice.phase === 'installing') this.publish({ ...this.notice, phase: 'failed' });
  }

  stop(): void { this.abort.abort(); }
}
