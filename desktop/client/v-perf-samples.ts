import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

export const PILOT_RELEASE = 'studio-prod-v-perf-20261210-r1';
const binding = '7ffd77d2085c2db906d448bb96955de1b44d2d2808b09d2735b8ce315f1fa87a';
const metrics = /^(layout|preview|script|image|project|route|longtask|styleframe|titleframe|zoom)_(\d{1,4})_(\d{1,6})_(\d{1,6})$/;
export function isPilotIdentity(release: string | undefined, deployment: string | undefined, user: string | null, device: string) {
  return release === PILOT_RELEASE && !!user && !!deployment &&
    createHash('sha256').update([deployment, user, device].join('\n')).digest('hex') === binding;
}

export class PilotSamples {
  private lastUpload = -Infinity;
  private pending = new Map<string, string>();
  private draining = false;
  private generation = 0;
  constructor(private readonly directory: string, private readonly upload: (code: string) => Promise<void>) {}
  clear() { this.generation++; this.pending.clear(); }
  accept(code: string) {
    const match = metrics.exec(code);
    if (!match || +match[2] < 1 || +match[3] > 600000 || +match[4] > +match[3]) return;
    this.pending.set(match[1], code);
    if (!this.draining) void this.drain();
  }
  private async drain() {
    this.draining = true;
    const file = path.join(this.directory, 'samples.jsonl');
    try {
      await mkdir(this.directory, { recursive: true });
      while (this.pending.size) {
        const generation = this.generation;
        const batch = [...this.pending.values()];
        this.pending.clear();
        const at = new Date().toISOString();
        if (((await stat(file).catch(() => null))?.size ?? 0) >= 512 * 1024) await rename(file, file + '.previous');
        if (generation !== this.generation) continue;
        await appendFile(file, batch.map(code => JSON.stringify({ at, code }) + '\n').join(''));
        const slow = batch.filter(code => {
          const [metric,, max] = code.split('_');
          return Number(max) >= (metric === 'longtask' ? 250 : 1000);
        }).sort((a,b) => Number(b.split('_')[2]) - Number(a.split('_')[2]))[0];
        if (slow && generation === this.generation && Date.now() - this.lastUpload >= 300000) {
          this.lastUpload = Date.now();
          await this.upload('vperf_' + slow).catch(() => {});
        }
      }
    } catch { this.pending.clear(); } finally { this.draining = false; }
  }
}
