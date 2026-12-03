import { getTeamRuntimeState } from '../../../../../lib/team-service/runtime/state.ts';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { warmTeamHttpRoutes } from '@/lib/team-service/http-warmup';


async function __teamRouteGET(): Promise<Response> {
  const state = getTeamRuntimeState();
  if (state.ready) await warmTeamHttpRoutes();
  return Response.json(
    {
      ready: state.ready,
      maintenance: state.maintenance,
      phase: state.phase,
    },
    {
      status: state.ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
export const GET = withTeamRoute('/api/team/health/ready', 'GET', __teamRouteGET);
