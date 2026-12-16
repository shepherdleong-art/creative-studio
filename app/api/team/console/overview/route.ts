import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { teamServiceError } from '@/lib/team-service/http-error';
import { readConsoleRuntimeHealth, refreshConsoleRuntimeHealth } from '@/lib/team-service/runtime/console-health';
import { canceledTeamReportResponse, readTeamReport } from '@/lib/team-service/report-reader';
import { readProductionDefaults } from '@/lib/team-service/console-defaults';

/**
 * 控制台运行总览（12 号票）：一次读取数量卡、最近任务、今天的成员、名额占用、
 * 开工前清单和只读服务器默认值。
 *
 * 只对管理员开放（策略表里归 admin）。就绪数据沿用现有检查：
 * `/api/company-provider/health` 的同一函数 `inspectCompanyProviderRuntime`，
 * 名额沿用 `readPoolAdminState`，不另开口径。
 */

async function __teamRouteGET(request: Request): Promise<Response> {
  if (readRuntimeConfig().mode !== 'server') return Response.json({ error: 'not_found' }, { status: 404 });
  try {
    const access = requireAccessContext();
    const viewer = { userId: access.actor.userId, role: access.actor.role };
    const runtime = new URL(request.url).searchParams.get('refresh') === '1'
      ? await refreshConsoleRuntimeHealth()
      : readConsoleRuntimeHealth();
    return Response.json(await readTeamReport(getDb(), viewer, 'overview', {
      runtime,
      productionDefaults: readProductionDefaults(),
    }, request.signal), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return canceledTeamReportResponse(error, request.signal) ?? teamServiceError(error, '运行总览读取失败。');
  }
}

export const GET = withTeamRoute('/api/team/console/overview', 'GET', __teamRouteGET);
