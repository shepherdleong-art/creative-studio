import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { createShotSet } from '@/lib/shot-set-service';
import {
  firstStoryboardSetId,
  listProjectShotSets,
  readShotSetDetail,
  readShotSetVideoJobs,
  readShotSetVideoShots,
  videoInitialSetId,
} from '@/lib/shot-set-read';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    const sets = listProjectShotSets(db, id);
    const url = new URL(request.url);
    const include = url.searchParams.get('include');
    if (include === 'first-detail') {
      const initialSetId = firstStoryboardSetId(sets);
      return NextResponse.json({
        sets,
        initialSetId,
        initialDetail: initialSetId ? readShotSetDetail(db, initialSetId) : null,
      });
    }
    if (include === 'video-initial') {
      const initialSetId = videoInitialSetId(sets, url.searchParams.get('preferredSetId'));
      return NextResponse.json({
        sets,
        initialSetId,
        initialShots: initialSetId ? readShotSetVideoShots(db, initialSetId) : [],
        initialVideoJobs: initialSetId ? readShotSetVideoJobs(db, initialSetId) : [],
      });
    }
    return NextResponse.json(sets);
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
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;

    const result = createShotSet(getDb(), {
      projectId: id,
      name: body.name,
      shotImageIds: body.shotImageIds,
      kind: body.kind,
      productCode: body.productCode,
      category: body.category,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ id: result.id, name: result.name, kind: result.kind });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/projects/[id]/shot-sets', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/projects/[id]/shot-sets', 'POST', __teamRoutePOST);
