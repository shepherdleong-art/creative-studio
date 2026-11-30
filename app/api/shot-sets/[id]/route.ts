import { requiresReassembledUpstreamRework, REASSEMBLED_REWORK_REQUIRED } from '@/lib/reassembled-shot-guard';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import path from 'path';
import { dataRoot } from '@/lib/data-root';
import { deleteShotSet } from '@/lib/shot-set-service';
import { resolveShotSetStatus } from '@/lib/shot-set-status';
import { toStorageImageUrl } from '@/lib/storage-url';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


function toImageUrl(storageRoot: string, imagePath: string | null | undefined): string {
  return imagePath ? `/api/images/${path.relative(storageRoot, path.resolve(imagePath)).split(path.sep).join('/')}` : '';
}

async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();

    const set = db.prepare(`SELECT * FROM shot_sets WHERE id = ?`).get(id) as { status: string; kind?: string } | undefined;
    if (!set) return NextResponse.json({ error: '分镜组不存在' }, { status: 404 });

    if (new URL(request.url).searchParams.get('view') === 'video') {
      const rows = db.prepare(`
        SELECT s.id, s.indexNum, s.sourceImageId, s.latestGeneratedImageId,
               COALESCE(g.path, i.path) AS imagePath
        FROM shots s
        LEFT JOIN image_assets g ON g.id = s.latestGeneratedImageId
        LEFT JOIN image_assets i ON i.id = s.sourceImageId
        WHERE s.shotSetId = ? ORDER BY s.indexNum
      `).all(id) as Array<{ id: string; indexNum: number; sourceImageId: string; latestGeneratedImageId: string | null; imagePath: string | null }>;
      return NextResponse.json({ shots: rows.map(({ imagePath, ...shot }) => ({ ...shot, imageUrl: toStorageImageUrl(imagePath) })) });
    }

    const shots = db.prepare(`
      SELECT s.*,
        sia.filename as sourceFilename,
        gia.filename as generatedFilename,
        sia.path as sourcePath,
        gia.path as generatedPath,
        j.status as jobStatus,
        j.errorMessage as jobErrorMessage,
        j.outputImageId,
        j.prompt as jobPrompt,
        j.referenceImageIds,
        j.providerId,
        j.model,
        j.unifiedModel,
        j.size,
        j.quality
      FROM shots s
      LEFT JOIN image_assets sia ON s.sourceImageId = sia.id
      LEFT JOIN image_assets gia ON s.latestGeneratedImageId = gia.id
      LEFT JOIN jobs j ON s.latestJobId = j.id
      WHERE s.shotSetId = ?
      ORDER BY s.indexNum
    `).all(id) as Array<Record<string, unknown> & { latestJobId?: string | null; latestGeneratedImageId?: string | null; jobStatus?: string | null }>;

    const storageRoot = path.resolve(dataRoot(), 'storage');

    // Fetch attached scene reference image info
    let sceneRefName: string | null = null;
    let sceneRefImageUrl: string | null = null;
    const shotSetRecord = set as { sceneReferenceId?: string };
    if (shotSetRecord.sceneReferenceId) {
      const sceneRef = db.prepare(`
        SELECT sr.name, ia.path as imagePath
        FROM scene_references sr
        LEFT JOIN image_assets ia ON sr.imageAssetId = ia.id
        WHERE sr.id = ?
      `).get(shotSetRecord.sceneReferenceId) as { name?: string; imagePath?: string } | undefined;
      if (sceneRef?.imagePath) {
        sceneRefName = sceneRef?.name || null;
        sceneRefImageUrl = `/api/images/${path.relative(storageRoot, path.resolve(sceneRef.imagePath)).split(path.sep).join('/')}`;
      }
    }

    const candidateRows = db.prepare(`
      SELECT
        c.shotId,
        c.jobId,
        c.imageAssetId,
        c.createdAt,
        ia.filename,
        ia.path as candidatePath,
        j.status as jobStatus,
        j.prompt as jobPrompt,
        j.referenceImageIds,
        j.providerId,
        j.model,
        j.unifiedModel,
        j.size,
        j.quality
      FROM shot_result_candidates c
      JOIN image_assets ia ON ia.id = c.imageAssetId
      LEFT JOIN jobs j ON j.id = c.jobId
      WHERE c.shotId IN (${(shots as Array<Record<string, unknown>>).map(() => '?').join(',') || "''"})
      ORDER BY c.createdAt ASC
    `).all(...(shots as Array<Record<string, unknown>>).map((s) => s.id)) as Array<Record<string, unknown>>;

    const candidatesByShotId = new Map<string, Array<Record<string, unknown>>>();
    for (const { candidatePath, ...row } of candidateRows) {
      const shotId = String(row.shotId || '');
      if (!shotId) continue;
      const list = candidatesByShotId.get(shotId) || [];
      list.push({
        ...row,
        imageUrl: toImageUrl(storageRoot, typeof candidatePath === 'string' ? candidatePath : null),
      });
      candidatesByShotId.set(shotId, list);
    }

    const shotsWithUrls = shots.map(({ sourcePath, generatedPath, ...shot }) => ({
      ...shot,
      sourceImageUrl: toImageUrl(storageRoot, typeof sourcePath === 'string' ? sourcePath : null),
      generatedImageUrl: toImageUrl(storageRoot, typeof generatedPath === 'string' ? generatedPath : null),
      resultCandidates: candidatesByShotId.get(String(shot.id)) || [],
    }));

    return NextResponse.json({ ...set, status: resolveShotSetStatus(set, shots), shots: shotsWithUrls, sceneRefName, sceneRefImageUrl });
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
