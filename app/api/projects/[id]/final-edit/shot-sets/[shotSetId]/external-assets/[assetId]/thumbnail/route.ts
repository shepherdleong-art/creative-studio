import { finalEditErrorResponse } from '@/lib/final-edit/http';
import { mediaResponse } from '@/lib/final-edit/media-response';
import { getFinalEditWorkspace } from '@/lib/final-edit/runtime';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(
  request: Request,
  { params }: { params: Promise<{ id: string; shotSetId: string; assetId: string }> },
) {
  try {
    const { id: projectId, shotSetId, assetId } = await params;
    const media = getFinalEditWorkspace().resolveShotSetExternalAssetMedia(projectId, shotSetId, assetId, 'thumbnail');
    return mediaResponse(request, media.relativePath, media.mimeType);
  } catch (error) {
    if (error instanceof ResourceAccessError) {
      return Response.json({ error: 'not_found', message: '缩略图不存在或不可用。' }, {
        status: 404, headers: { 'Cache-Control': 'no-store' },
      });
    }
    return finalEditErrorResponse(error);
  }
}
export const GET = withTeamRoute('/api/projects/[id]/final-edit/shot-sets/[shotSetId]/external-assets/[assetId]/thumbnail', 'GET', __teamRouteGET);
