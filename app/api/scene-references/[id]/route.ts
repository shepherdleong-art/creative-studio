import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { assertSceneReferenceProjectWrite, ResourceAccessError } from '@/lib/team-service/resource-scopes';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


function sceneReferenceWriteError(error: unknown) {
  if (error instanceof ResourceAccessError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return NextResponse.json({ error: String(error) }, { status: 500 });
}

async function __teamRoutePATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    assertSceneReferenceProjectWrite(db, requireAccessContext(), id);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;

    if (body.status === 'archived') {
      db.prepare(`UPDATE scene_references SET status = 'archived' WHERE id = ?`).run(id);
    }
    if (body.status === 'active') {
      db.prepare(`UPDATE scene_references SET status = 'active' WHERE id = ?`).run(id);
    }
    if (typeof body.name === 'string' && body.name.trim()) {
      db.prepare(`UPDATE scene_references SET name = ? WHERE id = ?`).run(body.name.trim(), id);
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return sceneReferenceWriteError(err);
  }
}

async function __teamRouteDELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    assertSceneReferenceProjectWrite(db, requireAccessContext(), id);
    db.prepare(`DELETE FROM scene_references WHERE id = ?`).run(id);
    return NextResponse.json({ success: true });
  } catch (err) {
    return sceneReferenceWriteError(err);
  }
}
export const PATCH = withTeamRoute('/api/scene-references/[id]', 'PATCH', __teamRoutePATCH);
export const DELETE = withTeamRoute('/api/scene-references/[id]', 'DELETE', __teamRouteDELETE);
