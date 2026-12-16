import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { canceledTeamReportResponse, readTeamReport } from '@/lib/team-service/report-reader';
import { teamServiceError } from '@/lib/team-service/http-error';

async function __teamRouteGET(request: Request): Promise<Response> {
  try {
    const access = requireAccessContext();
    const params = new URL(request.url).searchParams;
    const db = getDb();
    const members = await readTeamReport(db, access.actor, 'members', {
      search: params.get('search')?.trim() || undefined,
      attentionOnly: params.get('attentionOnly') === '1' || params.get('attentionOnly') === 'true',
    }, request.signal);
    const modelOptions = await readTeamReport(db, access.actor, 'models', undefined, request.signal);
    return Response.json({ ...members, modelOptions }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return canceledTeamReportResponse(error, request.signal) ?? teamServiceError(error, '成员用量读取失败。');
  }
}

export const GET = withTeamRoute('/api/team/members', 'GET', __teamRouteGET);
