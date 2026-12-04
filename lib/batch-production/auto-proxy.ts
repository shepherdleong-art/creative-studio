import type Database from 'better-sqlite3';
import { readRuntimeConfig } from '../team-service/config.ts';
import { computeProxyKey, requestProxy } from './proxy-cache.ts';
import { PROXY_PROFILE_VERSION, shouldSkipAutoProxyForMedia } from './proxy-executor.ts';
import { wakeBatchScheduler } from './runner.ts';

/** 仅补齐当前冻结池中从未请求过的素材。失败/取消/淘汰后只允许显式重试，
 * 稳定请求行就是持久的尝试凭据，workspace 轮询不会反复重建同一份代理。 */
export function enqueueAutoProxiesForBatchPool(
  db: Database.Database,
  projectId: string,
  batchId: string,
): { enqueued: number } {
  let enqueued = 0;
  try {
    if (readRuntimeConfig().mode !== 'server' || process.env.CREATIVE_STUDIO_TEAM_AUTO_PROXY === '0') return { enqueued };
    const assets = db.prepare(`
      SELECT a.id, a.contentFingerprint, a.mediaJson
      FROM batch_productions b
      JOIN batch_production_versions v ON v.id = b.currentVersionId AND v.batchId = b.id
      JOIN batch_asset_pool_items pool ON pool.batchVersionId = v.id
      JOIN batch_assets a ON a.id = pool.assetId AND a.projectId = b.projectId
      WHERE b.id = ? AND b.projectId = ? AND b.deletedAt IS NULL
        AND v.inputState = 'frozen' AND pool.selectionState = 'selected'
        AND a.status = 'online' AND a.mediaKind = 'video'
      ORDER BY pool.createdAt, pool.id
    `).all(batchId, projectId) as Array<{ id: string; contentFingerprint: string; mediaJson: string }>;
    for (const asset of assets) {
      try {
        const proxyKey = computeProxyKey({ assetId: asset.id, contentFingerprint: asset.contentFingerprint, profileVersion: PROXY_PROFILE_VERSION });
        const attempted = db.prepare(`SELECT 1 FROM batch_proxy_requests WHERE projectId = ? AND assetId = ? AND proxyKey = ? LIMIT 1`)
          .get(projectId, asset.id, proxyKey);
        const cached = db.prepare(`SELECT 1 FROM batch_proxy_cache_items WHERE proxyKey = ? AND status IN ('pending', 'ready') AND pendingDeleteAt IS NULL`)
          .get(proxyKey);
        if (attempted || cached) continue;
        const media = JSON.parse(asset.mediaJson)?.autoProxyMedia;
        if (media && shouldSkipAutoProxyForMedia(media)) continue;
        requestProxy(db, projectId, null, {
          assetId: asset.id, contentFingerprint: asset.contentFingerprint, profileVersion: PROXY_PROFILE_VERSION, automatic: true,
        });
        enqueued++;
      } catch {
        // 不输出路径、请求头或供应商异常；辅助预热不能改变主生产结果。
        console.warn('[batch-auto-proxy] 素材代理预热入队失败', asset.id);
      }
    }
    if (enqueued > 0) wakeBatchScheduler();
  } catch {
    console.warn('[batch-auto-proxy] 批次代理预热未完成', batchId);
  }
  return { enqueued };
}
