import { authError, authJson, principalBody } from '../../../../../lib/team-service/auth/http.ts';
import { optionalPrincipal, refreshedSessionCookie } from '../../../../../lib/team-service/auth/request.ts';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { TEAM_SESSION_CONFIG_HEADER } from '@/lib/team-session-config';
import { readTeamSessionConfigVersion } from '@/lib/team-service/session-config-version';


async function __teamRouteGET(request: Request): Promise<Response> {
  try {
    const principal = optionalPrincipal(request);
    // 网页和客户端都会定时问这个接口：顺手把旧 30 天 Cookie 升级、把快到 400 天上限的续上，
    // 只要还在用，记住登录就一直有效。
    const response = authJson(principal
      ? { authenticated: true, ...principalBody(principal) }
      : { authenticated: false }, { setCookie: principal ? refreshedSessionCookie(request) ?? undefined : undefined });
    if (principal) response.headers.set(TEAM_SESSION_CONFIG_HEADER, readTeamSessionConfigVersion());
    return response;
  } catch (error) {
    return authError(error);
  }
}
export const GET = withTeamRoute('/api/team/auth/session', 'GET', __teamRouteGET);
