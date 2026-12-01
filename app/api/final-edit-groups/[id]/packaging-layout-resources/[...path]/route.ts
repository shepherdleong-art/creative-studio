import { getDb } from '@/lib/db';
import { FinalEditError } from '@/lib/final-edit/errors';
import { finalEditErrorResponse } from '@/lib/final-edit/http';
import { parsePackagingConfig } from '@/lib/media-core/packaging-vars';
import { packagingPreviewAssetResponse } from '@/lib/media-core/packaging-preview-resources';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

async function resource(request: Request, { params }: { params: Promise<{ id: string; path: string[] }> }) {
  try {
    const { id, path } = await params;
    const row = getDb().prepare('SELECT packagingJson FROM final_edit_groups WHERE id=?')
      .get(id) as { packagingJson: string | null } | undefined;
    if (!row) throw new FinalEditError('group_not_found', '成片草稿不存在', 404);
    return packagingPreviewAssetResponse(parsePackagingConfig(row.packagingJson), path,
      `/api/final-edit-groups/${encodeURIComponent(id)}/packaging-layout-resources`, request);
  } catch (error) { return finalEditErrorResponse(error); }
}
export const GET = withTeamRoute('/api/final-edit-groups/[id]/packaging-layout-resources/[...path]', 'GET', resource);
