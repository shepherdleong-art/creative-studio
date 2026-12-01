import { NextRequest } from 'next/server';
import { getDb } from '@/lib/db';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import { parsePackagingConfig } from '@/lib/media-core/packaging-vars';
import { packagingPreviewAssetResponse } from '@/lib/media-core/packaging-preview-resources';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { batchRouteErrorResponse } from '../../../../../response';
import { BatchDomainError } from '@/lib/batch-production/errors';

async function resource(request: NextRequest, { params }: { params: Promise<{ id: string; planId: string; path: string[] }> }) {
  try {
    await assertBatchApiReady();
    const { id, planId, path } = await params;
    const db = getDb();
    const row = db.prepare(`
      SELECT o.arrangementJson
      FROM batch_output_plans p
      JOIN batch_production_versions v ON v.id = p.batchVersionId
      JOIN batch_productions b ON b.id = v.batchId
      JOIN batch_output_versions o ON o.id = p.currentVersionId
      WHERE p.id = ? AND b.id = ? AND b.deletedAt IS NULL
    `).get(planId, id) as { arrangementJson: string } | undefined;
    if (!row) throw new BatchDomainError('not_found', '成片计划不存在');
    let arrangement: unknown;
    try { arrangement = JSON.parse(row.arrangementJson); }
    catch { throw new BatchDomainError('conflict', '成片安排数据无效'); }
    const packaging = arrangement && typeof arrangement === 'object' && !Array.isArray(arrangement)
      ? (arrangement as { packaging?: unknown }).packaging
      : undefined;
    return packagingPreviewAssetResponse(parsePackagingConfig(packaging), path,
      `/api/batch-production/batches/${encodeURIComponent(id)}/outputs/${encodeURIComponent(planId)}/packaging-layout-resources`, request);
  } catch (error) { return batchRouteErrorResponse(error, 'packaging_resource_failed', '读取布局资源失败'); }
}
export const GET = withTeamRoute('/api/batch-production/batches/[id]/outputs/[planId]/packaging-layout-resources/[...path]', 'GET', resource);
