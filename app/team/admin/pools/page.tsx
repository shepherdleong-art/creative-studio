import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { readPoolsAdminSeed } from '@/lib/team-service/admin-view-seed';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

/**
 * 模型与名额：服务端先校验身份与管理员权限，再把名额池状态与通道健康随首屏注入，
 * 页面首次挂载不再出现占位与重复拉取（04 号票）。
 */
export default async function TeamPoolsPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  const seed = await readPoolsAdminSeed(principal);
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'admin', view: 'pools', data: seed }}
  />;
}
