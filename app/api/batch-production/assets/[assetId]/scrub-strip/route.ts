import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import { materializeProjectAssetScrubStrip } from '@/lib/batch-production/project-asset-media';
import { projectAssetMediaResponse } from '@/lib/batch-production/project-asset-media-response';
import { BATCH_NO_STORE_HEADERS, batchRouteErrorResponse } from '../../../batches/response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function __teamRouteGET(request: NextRequest, context: { params: Promise<{ assetId: string }> }) {
  const { assetId } = await context.params;
  const projectId = request.nextUrl.searchParams.get('projectId');
  if (!projectId) return NextResponse.json({ error: 'missing_project_id', message: '缺少 projectId 参数' },
    { status: 400, headers: BATCH_NO_STORE_HEADERS });
  try {
    await assertBatchApiReady();
    const strip = await materializeProjectAssetScrubStrip(getDb(), projectId, assetId, request.signal);
    return projectAssetMediaResponse(request, strip.absolutePath, strip.mimeType,
      { 'X-Scrub-Strip-Frames': '10' }, undefined, {
        cacheControl: 'private, no-cache', grant: strip.grant, etagParts: strip.etagParts,
      });
  } catch (error) {
    return batchRouteErrorResponse(error, 'asset_scrub_strip_failed', '素材划屏预览生成失败');
  }
}
export const GET = withTeamRoute('/api/batch-production/assets/[assetId]/scrub-strip', 'GET', __teamRouteGET);
