import { headers } from 'next/headers';
import UsageDashboard from '@/components/UsageDashboard';
import TeamUsagePanel from '@/components/team/TeamUsagePanel';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { readUsageAdminSeed } from '@/lib/team-service/admin-view-seed';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

/**
 * 用量看板。
 *
 * 团队版：服务端随首屏注入默认视角（本月、仅本人）的摘要与制作任务第 1 页，
 * 冷开不再白屏、挂载不再重复请求；切账期/筛选/页签/翻页继续按需实时拉取（03 号票）。
 * 个人本地版：保持原样渲染本地用量看板（零回归）。
 */
export default async function UsagePage() {
  if (readRuntimeConfig().mode !== 'server') return <UsageDashboard />;
  const principal = await readCurrentTeamPrincipal();
  if (!principal) return <TeamUsagePanel />;
  const seed = await readUsageAdminSeed(principal);
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'admin', view: 'usage', data: seed }}
  />;
}
