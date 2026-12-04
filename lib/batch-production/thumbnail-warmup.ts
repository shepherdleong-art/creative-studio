import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dataRoot } from '../data-root.ts';
import { previewThumbnailCachePath } from '../media-core/image-thumbnail.ts';
import { requireAccessContext, runWithAccessContext, type ResourceAccessContext } from '../media-core/access-context.ts';
import { materializeProjectAssetThumbnail, materializeProjectAssetScrubStrip } from './project-asset-media.ts';
import { getAsset } from './assets.ts';

interface Warmup {
  db: Database.Database;
  projectId: string;
  assetId: string;
  access: ResourceAccessContext;
  signal?: AbortSignal;
  /** An accepted workspace catchup owns its lifetime, independent of HTTP. */
  historyReceipt?: string;
}
interface WarmupState {
  queued: Map<string, Warmup>;
  active: Map<string, { controller: AbortController; done: Promise<void>; job: Warmup }>;
  pools: Map<string, { controller: AbortController; done: Promise<void> }>;
  dbIds: WeakMap<Database.Database, number>;
  nextDbId: number;
  timer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
}
const key = Symbol.for('creative-studio.batch-thumbnail-warmup');
function state(): WarmupState {
  const globals = globalThis as Record<PropertyKey, unknown>;
  return (globals[key] ??= { queued: new Map(), active: new Map(), pools: new Map(), dbIds: new WeakMap(),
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
      if (!job.db.open || (!job.historyReceipt && job.signal?.aborted)) continue;
      const controller = new AbortController();
      const abort = () => { if (!job.historyReceipt) controller.abort(job.signal?.reason); };
      job.signal?.addEventListener('abort', abort, { once: true });
      const done = runWithAccessContext(job.access, async () => {
        try {
          // Install active ownership before synchronous authorization can fail.
          await Promise.resolve();
          if (job.access.kind === 'team') {
            job.access.assertAccess('project', job.projectId, 'read');
            job.access.assertAccess('batch_asset', job.assetId, 'read');
          }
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
          // A best-effort catchup is attempted once per asset/content/specification.
          // Keep this tiny receipt outside the WebP LRU: eviction must not turn
          // every 3s workspace poll into a fresh encode. Direct preview reads
          // still repair missing/failed derivatives through the normal API.
          if (job.historyReceipt && !controller.signal.aborted) {
            await mkdir(path.dirname(job.historyReceipt), { recursive: true });
            await writeFile(job.historyReceipt, '', { signal: controller.signal });
          }
        } catch {
          if (!controller.signal.aborted) console.warn('[batch-thumbnail] 素材预览图预热失败', job.assetId);
        } finally {
          job.signal?.removeEventListener('abort', abort);
          current.active.delete(id);
          pump();
        }
      });
      current.active.set(id, { controller, done, job });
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
  if (current.queued.size >= 256) return;
  current.queued.set(id, { db, projectId, assetId, signal, access: requireAccessContext() });
  pump();
}

/** Current selected pool only; metadata enumeration never runs on the HTTP turn.
 * Page 32 rows, share the existing 256 waiting / <=2 running jobs, and retain at
 * most 16 concurrent pool enumerations. Later polls can admit a busy workspace.
 */
export function scheduleBatchPoolThumbnailWarmup(
  db: Database.Database, projectId: string, batchId: string,
): void {
  const current = state();
  if (current.stopping || !db.open) return;
  const access = requireAccessContext();
  if (access.kind === 'team') {
    access.assertAccess('project', projectId, 'read');
    access.assertAccess('batch', batchId, 'read');
  }
  let dbId = current.dbIds.get(db);
  if (dbId === undefined) current.dbIds.set(db, dbId = ++current.nextDbId);
  const poolKey = JSON.stringify([dbId, projectId, batchId]);
  if (current.pools.has(poolKey) || current.pools.size >= 16) return;
  const controller = new AbortController();
  const done = runWithAccessContext(access, async () => {
    try {
      // Yield before any pool query or filesystem work; never bind request.signal.
      await delay(10, undefined, { signal: controller.signal });
      let after = '';
      while (!current.stopping && db.open) {
        if (access.kind === 'team') access.assertAccess('batch', batchId, 'read');
        const rows = db.prepare(`
          SELECT pool.id AS poolId, a.id AS assetId, a.contentFingerprint
          FROM batch_productions b
          JOIN batch_production_versions v ON v.id = b.currentVersionId AND v.batchId = b.id
          JOIN batch_asset_pool_items pool ON pool.batchVersionId = v.id
          JOIN batch_assets a ON a.id = pool.assetId AND a.projectId = b.projectId
          WHERE b.id = ? AND b.projectId = ? AND b.deletedAt IS NULL
            AND pool.selectionState = 'selected' AND a.status = 'online' AND pool.id > ?
          ORDER BY pool.id LIMIT 32
        `).all(batchId, projectId, after) as Array<{ poolId: string; assetId: string; contentFingerprint: string }>;
        if (!rows.length) break;
        for (const row of rows) {
          controller.signal.throwIfAborted();
          const receiptKey = createHash('sha256').update(JSON.stringify([
            'thumbnail-v2-strip-v1', projectId, row.assetId, row.contentFingerprint,
          ])).digest('hex');
          const receipt = previewThumbnailCachePath(path.join(dataRoot(), 'storage'), `history-warmup/${receiptKey}.done`);
          if (await stat(receipt).then(() => true, (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          })) continue;
          const id = JSON.stringify([dbId, projectId, row.assetId]);
          // Do not evict already accepted work when a pool exceeds queue capacity.
          while (!current.stopping && current.queued.size >= 256 && !current.queued.has(id)) {
            await delay(10, undefined, { signal: controller.signal });
          }
          controller.signal.throwIfAborted();
          if (current.stopping || !db.open) break;
          const active = current.active.get(id);
          if (active?.controller.signal.aborted) { await active.done; }
          controller.signal.throwIfAborted();
          const existing = current.active.get(id)?.job ?? current.queued.get(id);
          if (existing) {
            existing.historyReceipt = receipt;
            // Upgrade a short import-request subscription to accepted background work.
          } else {
            current.queued.set(id, { db, projectId, assetId: row.assetId, access, historyReceipt: receipt });
          }
          pump();
        }
        after = rows[rows.length - 1].poolId;
      }
    } catch {
      if (!controller.signal.aborted) console.warn('[batch-thumbnail] 历史素材池预热未完成', batchId);
    } finally {
      current.pools.delete(poolKey);
    }
  });
  current.pools.set(poolKey, { controller, done });
}

/** Abort media waits/children before shutdown closes SQLite. */
export async function stopAssetThumbnailWarmup(): Promise<void> {
  const current = state();
  current.stopping = true;
  for (const entry of current.pools.values()) entry.controller.abort();
  current.queued.clear();
  if (current.timer) clearTimeout(current.timer);
  current.timer = null;
  for (const entry of current.active.values()) entry.controller.abort();
  await Promise.all([...Array.from(current.pools.values(), entry => entry.done),
    ...Array.from(current.active.values(), entry => entry.done)]);
}
