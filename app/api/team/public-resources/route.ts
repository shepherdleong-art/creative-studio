import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { canceledTeamReportResponse, readTeamReport } from '@/lib/team-service/report-reader';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { requirePrincipal } from '@/lib/team-service/auth/request';
import { publishTeamResource, withdrawTeamResource } from '@/lib/team-service/files/publication';
import { softDeleteResource } from '@/lib/team-service/lifecycle';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

const PUBLISHABLE = new Set(['bgm', 'video_prompt_template', 'title_preset', 'lut']);
const VERSIONED = new Set([
  'script_catalog', 'script_catalog_revision', 'script_template_asset',
  'viral_template_library', 'viral_template_revision', 'viral_template_entry',
]);

async function __teamRouteGET(request: Request) {
  if (readRuntimeConfig().mode !== 'server') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const principal = requirePrincipal(request, { admin: true });
  try {
    const candidates = await readTeamReport(getDb(), principal, 'resources', undefined, request.signal);
    return NextResponse.json({ candidates }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const canceled = canceledTeamReportResponse(error, request.signal);
    if (canceled) return canceled;
    throw error;
  }
}

async function __teamRoutePOST(request: Request) {
  if (readRuntimeConfig().mode !== 'server') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const principal = requirePrincipal(request, { admin: true });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.resourceType !== 'string' || typeof body.resourceId !== 'string'
    || !body.resourceId.trim()) {
    return NextResponse.json({ error: 'invalid_resource', message: '请从候选列表选择有效资源。' }, { status: 400 });
  }
  const action = body.action ?? 'publish';
  if (!['publish', 'withdraw', 'trash'].includes(String(action))) {
    return NextResponse.json({ error: 'invalid_action', message: '不支持此资源操作。' }, { status: 400 });
  }
  if (VERSIONED.has(body.resourceType)) {
    if (action === 'trash') return NextResponse.json({ error: 'invalid_action', message: '版本资源请使用撤回发布，保留历史任务引用。' }, { status: 400 });
    if (body.resourceType !== 'script_catalog_revision' && body.resourceType !== 'viral_template_revision') {
      return NextResponse.json({ error: 'versioned_publication_required', message: '请从候选列表选择完整版本，不能单独发布库根或条目。' }, { status: 409 });
    }
    try {
      const { listPublicResourceCandidates } = await import('@/lib/team-service/resource-candidates');
      const candidate = (await listPublicResourceCandidates(getDb(), principal))
        .find((item) => item.resourceType === body.resourceType && item.resourceId === body.resourceId);
      if (!candidate) return NextResponse.json({ error: 'candidate_unavailable', message: '目标版本不存在、无权处理或已失效，请刷新候选列表。' }, { status: 404 });
      if (action === 'withdraw') {
        const { withdrawVersionedTeamResource } = await import('@/lib/team-service/versioned-publication');
        withdrawVersionedTeamResource(getDb(), principal, {
          resourceType: body.resourceType, resourceId: body.resourceId,
          baseRevisionId: typeof body.baseRevisionId === 'string' ? body.baseRevisionId : null,
        });
        return NextResponse.json({ published: false });
      }
      const { publishVersionedTeamResource } = await import('@/lib/team-service/versioned-publication');
      const result = publishVersionedTeamResource(getDb(), principal, {
        resourceType: body.resourceType, resourceId: body.resourceId,
        baseRevisionId: typeof body.baseRevisionId === 'string' ? body.baseRevisionId : null,
      });
      return NextResponse.json({ published: true, ...result });
    } catch (error) {
      if (error instanceof ResourceAccessError) return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
      const { teamPublicationConflict } = await import('@/lib/script-studio/team-publications');
      return NextResponse.json({
        error: teamPublicationConflict(error) ? 'publication_conflict' : 'publish_failed',
        message: error instanceof Error ? error.message : '完整版本发布失败，团队当前版本未改变。',
      }, { status: 409 });
    }
  }
  if (!PUBLISHABLE.has(body.resourceType)) {
    return NextResponse.json({ error: 'invalid_resource', message: '请从候选列表选择有效资源。' }, { status: 400 });
  }
  try {
    const db = getDb();
    const { listPublicResourceCandidates } = await import('@/lib/team-service/resource-candidates');
    const candidate = (await listPublicResourceCandidates(db, principal))
      .find((item) => item.resourceType === body.resourceType && item.resourceId === body.resourceId);
    if (!candidate) {
      const scope = db.prepare('SELECT 1 FROM team_resource_scopes WHERE resourceType = ? AND resourceId = ?').get(body.resourceType, body.resourceId);
      return NextResponse.json({
        error: scope ? 'candidate_unavailable' : 'resource_not_found',
        message: '资源不存在、文件已失效或当前不可发布，请刷新候选列表。',
      }, { status: scope ? 409 : 404 });
    }
    if (action === 'withdraw') {
      withdrawTeamResource(db, principal, { resourceType: body.resourceType, resourceId: body.resourceId });
      return NextResponse.json({ published: false });
    }
    if (action === 'trash') {
      const result = softDeleteResource(db, principal, { resourceType: body.resourceType, resourceId: body.resourceId });
      return NextResponse.json({ trashed: true, ...result });
    }
    const result = publishTeamResource(db, principal, { resourceType: body.resourceType, resourceId: body.resourceId });
    return NextResponse.json({ published: true, ...result });
  } catch (error) {
    if (error instanceof ResourceAccessError) {
      return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    }
    return NextResponse.json({
      error: 'publish_failed',
      message: error instanceof Error ? error.message : '资源不存在或当前不可用，请刷新候选列表。',
    }, { status: 409 });
  }
}

export const GET = withTeamRoute('/api/team/public-resources', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/team/public-resources', 'POST', __teamRoutePOST);
