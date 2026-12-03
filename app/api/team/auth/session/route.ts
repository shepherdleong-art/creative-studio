import { authError, authJson, principalBody } from '../../../../../lib/team-service/auth/http.ts';
import { optionalPrincipal } from '../../../../../lib/team-service/auth/request.ts';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { TEAM_SESSION_CONFIG_HEADER } from '@/lib/team-session-config';
import { readTeamSessionConfigVersion } from '@/lib/team-service/session-config-version';


async function __teamRouteGET(request: Request): Promise<Response> {
  try {
    const principal = optionalPrincipal(request);
    const response = authJson(principal
      ? { authenticated: true, ...principalBody(principal) }
      : { authenticated: false });
    if (principal) response.headers.set(TEAM_SESSION_CONFIG_HEADER, readTeamSessionConfigVersion());
    return response;
  } catch (error) {
    return authError(error);
  }
}
export const GET = withTeamRoute('/api/team/auth/session', 'GET', __teamRouteGET);
