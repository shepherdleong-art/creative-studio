import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { v4 as uuidv4 } from 'uuid';
import { referenceManagedFile, requireAccessContext } from '@/lib/media-core/access-context';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { buildDefaultSceneReferenceName } from '@/lib/workbench-shots';
import { readProjectSceneReferences } from '@/lib/scene-references-query';


async function __teamRouteGET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    return NextResponse.json(readProjectSceneReferences(getDb(), id, requireAccessContext().kind === 'team'));
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

async function __teamRoutePOST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('project', id, 'write');
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;

    const explicitName = typeof body.name === 'string' ? body.name.trim() : '';
    const scenePrompt = typeof body.scenePrompt === 'string' ? body.scenePrompt : null;
    const imageAssetId = body.imageAssetId as string;
    const sourceJobId = (body.sourceJobId as string) || null;

    if (!explicitName && scenePrompt === null) {
      return NextResponse.json({ error: '名称不能为空' }, { status: 400 });
    }
    if (!imageAssetId) return NextResponse.json({ error: '缺少图片' }, { status: 400 });

    // Verify image belongs to project
    const img = db.prepare(`SELECT id, path FROM image_assets WHERE id = ? AND projectId = ?`).get(imageAssetId, id) as { id: string; path: string } | undefined;
    if (!img) return NextResponse.json({ error: '图片不属于当前项目' }, { status: 400 });
    if (access.kind === 'team') {
      access.assertAccess('image', imageAssetId, 'read');
      if (sourceJobId) access.assertAccess('job', sourceJobId, 'read');
    }

    const create = db.transaction(() => {
      let name = explicitName;
      if (!name && scenePrompt !== null) {
        const lifecycle = access.kind === 'team' ? `AND EXISTS (
          SELECT 1 FROM team_resource_scopes scope
          WHERE scope.resourceType = 'scene_reference' AND scope.resourceId = sr.id
            AND scope.deletedAt IS NULL
        )` : '';
        const activeRefs = db.prepare(`
          SELECT sr.id, sr.name, sr.imageAssetId FROM scene_references sr
          WHERE sr.projectId = ? AND sr.status = 'active' ${lifecycle}
          ORDER BY sr.createdAt DESC, sr.id
        `).all(id) as Array<{ id: string; name: string; imageAssetId: string }>;
        const existing = activeRefs.find((ref) => ref.imageAssetId === imageAssetId);
        if (existing) return { id: existing.id, name: existing.name };
        name = buildDefaultSceneReferenceName(scenePrompt, activeRefs.map((ref) => ref.name));
      }

      const refId = uuidv4();
      db.prepare(`
        INSERT INTO scene_references (id, projectId, imageAssetId, sourceJobId, name, productCode, category)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(refId, id, imageAssetId, sourceJobId, name, (body.productCode as string) || '', (body.category as string) || '');
      access.registerInheritedScope({
        resourceType: 'scene_reference', resourceId: refId,
        parent: { resourceType: 'project', resourceId: id },
      });
      if (access.kind === 'team') {
        referenceManagedFile(img.path, {
          resourceType: 'scene_reference', resourceId: refId, role: 'input',
        });
      }
      return { id: refId, name };
    });

    return NextResponse.json(create.immediate());
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/projects/[id]/scene-references', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/projects/[id]/scene-references', 'POST', __teamRoutePOST);
