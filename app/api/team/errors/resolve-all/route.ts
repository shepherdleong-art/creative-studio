import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { resolveAllTeamErrors } from '@/lib/team-service/diagnostics';
import { teamServiceError } from '@/lib/team-service/http-error';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

async function handlePost(request: Request): Promise<Response> {
  try {
    const access = requireAccessContext();
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    return Response.json(resolveAllTeamErrors(getDb(), access.actor, {
      errorId: typeof body.errorId === 'string' ? body.errorId.trim() || undefined : undefined,
      actorUserId: typeof body.actorUserId === 'string' ? body.actorUserId.trim() || undefined : undefined,
    }), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return teamServiceError(error, '全部标记已处理失败。');
  }
}

export const POST = withTeamRoute('/api/team/errors/resolve-all', 'POST', handlePost);
