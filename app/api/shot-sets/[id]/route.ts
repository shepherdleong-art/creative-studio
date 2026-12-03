import { requiresReassembledUpstreamRework, REASSEMBLED_REWORK_REQUIRED } from '@/lib/reassembled-shot-guard';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteShotSet } from '@/lib/shot-set-service';
import { readShotSetDetail, readShotSetVideoShots } from '@/lib/shot-set-read';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();

    if (new URL(request.url).searchParams.get('view') === 'video') {
      if (!db.prepare(`SELECT id FROM shot_sets WHERE id = ?`).get(id)) {
        return NextResponse.json({ error: '分镜组不存在' }, { status: 404 });
      }
      return NextResponse.json({ shots: readShotSetVideoShots(db, id) });
    }
    const detail = readShotSetDetail(db, id);
    return detail
      ? NextResponse.json(detail)
      : NextResponse.json({ error: '分镜组不存在' }, { status: 404 });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

async function __teamRoutePATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    if (requiresReassembledUpstreamRework(db, id)) return NextResponse.json({ error: REASSEMBLED_REWORK_REQUIRED }, { status: 409 });
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;

    if (typeof body.status === 'string') {
      db.prepare(`UPDATE shot_sets SET status = ? WHERE id = ?`).run(body.status, id);
    }

    // Update individual shot review
    if (body.shotId && body.reviewMark) {
      db.prepare(`UPDATE shots SET reviewMark = ? WHERE id = ? AND shotSetId = ?`)
        .run(body.reviewMark, body.shotId, id);
    }

    // Repoint a shot to a newly regenerated job (used by per-shot redo)
    if (body.shotId && typeof body.latestJobId === 'string' && body.latestJobId.length > 0) {
      db.prepare(`UPDATE shots SET latestJobId = ? WHERE id = ? AND shotSetId = ?`)
        .run(body.latestJobId, body.shotId, id);
    }

    if (body.shotId && typeof body.selectedImageAssetId === 'string' && body.selectedImageAssetId.length > 0) {
      const candidate = db.prepare(`
        SELECT jobId, imageAssetId
        FROM shot_result_candidates
        WHERE shotId = ? AND imageAssetId = ?
      `).get(body.shotId, body.selectedImageAssetId) as { jobId: string; imageAssetId: string } | undefined;
      if (!candidate) {
        return NextResponse.json({ error: '候选结果不存在' }, { status: 400 });
      }
      const result = db.prepare(`
        UPDATE shots
        SET latestGeneratedImageId = ?, latestJobId = ?
        WHERE id = ? AND shotSetId = ?
      `).run(candidate.imageAssetId, candidate.jobId, body.shotId, id);
      if (result.changes === 0) {
        return NextResponse.json({ error: '分镜不存在' }, { status: 404 });
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

async function __teamRouteDELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const result = deleteShotSet(getDb(), id);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/shot-sets/[id]', 'GET', __teamRouteGET);
export const PATCH = withTeamRoute('/api/shot-sets/[id]', 'PATCH', __teamRoutePATCH);
export const DELETE = withTeamRoute('/api/shot-sets/[id]', 'DELETE', __teamRouteDELETE);
