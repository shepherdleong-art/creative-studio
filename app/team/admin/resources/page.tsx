import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { readResourcesAdminSeed } from '@/lib/team-service/admin-view-seed';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

/**
 * 公共资源：服务端在鉴权与管理员校验之后直接注入候选资源列表，
 * 页面首次挂载立即显示分类与条目统计，不再出现「正在读取资源…」（06 号票）。
 */
export default async function TeamPublicResourcesPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  const seed = await readResourcesAdminSeed(principal);
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'admin', view: 'resources', data: seed }}
  />;
}
