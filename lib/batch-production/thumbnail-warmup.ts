import type Database from 'better-sqlite3';
import { requireAccessContext, runWithAccessContext, type ResourceAccessContext } from '../media-core/access-context.ts';
import { materializeProjectAssetThumbnail, materializeProjectAssetScrubStrip } from './project-asset-media.ts';
import { getAsset } from './assets.ts';

interface Warmup {
  db: Database.Database;
  projectId: string;
  assetId: string;
  access: ResourceAccessContext;
  signal?: AbortSignal;
}
interface WarmupState {
  queued: Map<string, Warmup>;
  active: Map<string, { controller: AbortController; done: Promise<void> }>;
  dbIds: WeakMap<Database.Database, number>;
  nextDbId: number;
  timer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
}
const key = Symbol.for('creative-studio.batch-thumbnail-warmup');
function state(): WarmupState {
  const globals = globalThis as Record<PropertyKey, unknown>;
  return (globals[key] ??= { queued: new Map(), active: new Map(), dbIds: new WeakMap(),
    nextDbId: 0, timer: null, stopping: false }) as WarmupState;
}

function pump(): void {
  const current = state();
  if (current.stopping || current.timer || !current.queued.size) return;
  current.timer = setTimeout(() => {
    current.timer = null;
    for (const [id, job] of current.queued) {
      if (current.active.size >= 2) break;
      if (job.db.inTransaction) continue;
      current.queued.delete(id);
      if (!job.db.open || job.signal?.aborted) continue;
      const controller = new AbortController();
      const abort = () => controller.abort(job.signal?.reason);
      job.signal?.addEventListener('abort', abort, { once: true });
      const done = runWithAccessContext(job.access, async () => {
        try {
          // Both derivatives share the same <=2 jobs and cancellation/drain contract.
          const materializers = [materializeProjectAssetThumbnail];
          if (getAsset(job.db, job.projectId, job.assetId)?.mediaKind === 'video') materializers.push(materializeProjectAssetScrubStrip);
          for (const materialize of materializers) {
            if (controller.signal.aborted) break;
            try { await materialize(job.db, job.projectId, job.assetId, controller.signal); }
            catch {
              if (!controller.signal.aborted) console.warn('[batch-thumbnail] 素材预览图预热失败', job.assetId);
            }
          }
        } catch {
          if (!controller.signal.aborted) console.warn('[batch-thumbnail] 素材预览图预热失败', job.assetId);
        } finally {
          job.signal?.removeEventListener('abort', abort);
          current.active.delete(id);
          pump();
        }
      });
      current.active.set(id, { controller, done });
    }
    if (current.active.size < 2) pump();
  }, 10);
  // Publication transactions finish before the first pump; no pending job pins Node.
  current.timer.unref();
}

/** Best effort, process-wide <=2 concurrency, with each publisher's access context. */
export function scheduleAssetThumbnailWarmup(
  db: Database.Database, projectId: string, assetId: string, signal?: AbortSignal,
): void {
  const current = state();
  if (current.stopping || signal?.aborted) return;
  let dbId = current.dbIds.get(db);
  if (dbId === undefined) current.dbIds.set(db, dbId = ++current.nextDbId);
  const id = JSON.stringify([dbId, projectId, assetId]);
  if (current.active.has(id) || current.queued.has(id)) return;
  if (current.queued.size >= 256) current.queued.delete(current.queued.keys().next().value!);
  current.queued.set(id, { db, projectId, assetId, signal, access: requireAccessContext() });
  pump();
}

/** Abort media waits/children before shutdown closes SQLite. */
export async function stopAssetThumbnailWarmup(): Promise<void> {
  const current = state();
  current.stopping = true;
  current.queued.clear();
  if (current.timer) clearTimeout(current.timer);
  current.timer = null;
  for (const entry of current.active.values()) entry.controller.abort();
  await Promise.all(Array.from(current.active.values(), entry => entry.done));
}
