import path from 'node:path';
import { getDb } from '@/lib/db';
import { dataRoot } from '@/lib/data-root';
import { listReadyFinalEditBgmTracks } from '@/lib/final-edit/bgm';
import { importFinalEditBgmFiles } from '@/lib/final-edit/bgm-import';
import { importFinalEditBgmFromFormData, bgmImportResponseStatus } from '@/lib/final-edit/bgm-import-http';
import { FinalEditError } from '@/lib/final-edit/errors';
import { finalEditErrorResponse } from '@/lib/final-edit/http';
import { hasBgmCategory } from '@/lib/media-core/bgm-catalog';
import { cleanBgmCategory } from '@/lib/media-core/bgm-category';
import { requirePrincipal } from '@/lib/team-service/auth/request';
import { publishTeamResource } from '@/lib/team-service/files/publication';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

export const runtime = 'nodejs';
function tracks() {
  const db = getDb();
  return listReadyFinalEditBgmTracks(db).map(({ id, filename, durationUs, category }) => ({
    id, filename, durationUs, category,
    published: db.prepare("SELECT visibility FROM team_resource_scopes WHERE resourceType='bgm' AND resourceId=?").pluck().get(id) === 'public',
  }));
}
async function read() {
  return Response.json({ tracks: tracks() }, { headers: { 'Cache-Control': 'no-store' } });
}
async function upload(request: Request) {
  try {
    const db = getDb();
    const principal = requirePrincipal(request, { admin: true });
    const result = await importFinalEditBgmFromFormData(request, async (files) => {
      const batch = await importFinalEditBgmFiles({ db, storageRoot: path.join(dataRoot(), 'storage') }, files);
      for (const track of [...batch.imported, ...batch.reused]) publishTeamResource(db, principal, { resourceType: 'bgm', resourceId: track.id });
      return batch;
    });
    return Response.json({ ...result, tracks: tracks() }, { status: bgmImportResponseStatus(result), headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return finalEditErrorResponse(error); }
}
async function updateCategories(request: Request) {
  try {
    requirePrincipal(request, { admin: true });
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.trackIds) || typeof body.category !== 'string') {
      throw new FinalEditError('invalid_input', '请选择曲目并填写分类');
    }
    if (body.trackIds.length > 500) {
      throw new FinalEditError('invalid_input', '单次最多修改 500 首曲目的分类');
    }
    const trackIds = [...new Set(body.trackIds.flatMap((value) =>
      typeof value === 'string' && value.trim() ? [value.trim()] : []))];
    if (!trackIds.length) throw new FinalEditError('invalid_input', '请选择至少一首曲目');
    const category = cleanBgmCategory(body.category);
    const db = getDb();
    if (!hasBgmCategory(db)) throw new FinalEditError('schema_unavailable', '音乐分类尚未完成安全升级', 503);
    const placeholders = trackIds.map(() => '?').join(',');
    const found = db.prepare(`SELECT COUNT(*) AS count FROM final_edit_bgm_tracks
      WHERE status='ready' AND id IN (${placeholders})`).get(...trackIds) as { count: number };
    if (found.count !== trackIds.length) {
      throw new FinalEditError('bgm_not_found', '部分曲目不存在或已不可用，请刷新后重试', 404);
    }
    const update = db.transaction(() => db.prepare(`UPDATE final_edit_bgm_tracks
      SET category = ? WHERE status='ready' AND id IN (${placeholders})`).run(category, ...trackIds).changes);
    const updated = update.immediate();
    return Response.json({ updated, tracks: tracks() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return finalEditErrorResponse(error); }
}
export const GET = withTeamRoute('/api/team/public-resources/bgm', 'GET', read);
export const POST = withTeamRoute('/api/team/public-resources/bgm', 'POST', upload);
export const PATCH = withTeamRoute('/api/team/public-resources/bgm', 'PATCH', updateCategories);
