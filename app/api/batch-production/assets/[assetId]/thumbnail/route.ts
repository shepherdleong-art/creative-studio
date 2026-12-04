import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import {
  materializeProjectAssetThumbnail,
} from '@/lib/batch-production/project-asset-media';
import { projectAssetMediaResponse, PROJECT_ASSET_THUMBNAIL_HEADERS } from '@/lib/batch-production/project-asset-media-response';
import { BATCH_NO_STORE_HEADERS, batchRouteErrorResponse } from '../../../batches/response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function __teamRouteGET(
  request: NextRequest,
  context: { params: Promise<{ assetId: string }> },
) {
  const { assetId } = await context.params;
  const projectId = request.nextUrl.searchParams.get('projectId');
  if (!projectId) {
    return NextResponse.json({ error: 'missing_project_id', message: '缺少 projectId 参数' }, {
      status: 400,
      headers: BATCH_NO_STORE_HEADERS,
    });
  }
  try {
    await assertBatchApiReady();
    const media = await materializeProjectAssetThumbnail(getDb(), projectId, assetId, request.signal);
    return projectAssetMediaResponse(request, media.absolutePath, media.mimeType, {}, undefined, {
      cacheControl: PROJECT_ASSET_THUMBNAIL_HEADERS['Cache-Control'],
      grant: media.grant,
      etagParts: media.etagParts,
    });
  } catch (error) {
    return batchRouteErrorResponse(error, 'asset_thumbnail_failed', '素材缩略图生成失败');
  }
}
export const GET = withTeamRoute('/api/batch-production/assets/[assetId]/thumbnail', 'GET', __teamRouteGET);
