import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { readMembersAdminSeed } from '@/lib/team-service/admin-view-seed';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

/**
 * 成员与账号：服务端在身份与管理员校验之后直接注入成员列表、可选模型与团队并发默认，
 * 页面首次挂载不再展示空表、也不再重复发起首轮拉取（02 号票）。
 */
export default async function TeamUsersPage() {
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  const seed = await readMembersAdminSeed(principal);
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'admin', view: 'members', data: seed }}
  />;
}
