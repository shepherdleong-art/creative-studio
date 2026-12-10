import { headers } from 'next/headers';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { readProvidersAdminSeed } from '@/lib/team-service/provider-admin-seed';
import SettingsProvidersPanel from '@/components/settings/SettingsProvidersPanel';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

/**
 * 供应商配置。
 *
 * 团队版管理员：服务端在鉴权与统一读轮次闸门之后直接注入图片/脚本/视频供应商列表
 * （脱敏规则不变）与公司供应商运行状态，首屏不再出现「加载中…」闪烁（05 号票）。
 * 个人本地版：不注入任何数据，继续走原有客户端读取与交互路径（零回归）。
 */
export default async function SettingsPage() {
  if (readRuntimeConfig().mode !== 'server') return <SettingsProvidersPanel />;
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) return <SettingsProvidersPanel />;
  const seed = await readProvidersAdminSeed(principal);
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'admin', view: 'providers', data: seed }}
  />;
}
