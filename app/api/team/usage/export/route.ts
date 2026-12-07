import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { teamServiceError } from '@/lib/team-service/http-error';
import { exportTeamCostCsv, exportTeamUsageCsv } from '@/lib/team-service/usage';
import { readTeamUsageExportView, readTeamUsageScope } from '@/lib/team-service/usage-request';

/**
 * 团队用量 CSV 导出，按 `view` 分派：
 *
 * - 缺省 / `detail`：原「调用明细 CSV」，列、表头、文件名（`team-usage.csv`）逐字节不变；
 * - `project`：项目维度成片成本（16 列，文件名 `team-usage-project-cost.csv`）；
 * - `member`：成员维度成片成本（固定 20 列，文件名 `team-usage-member-cost.csv`）；
 * - 非法视角 `400 invalid_usage_view`。
 *
 * 三种视角共用同一套范围裁决：`page`/`pageSize`/`section` 不参与导出，分页参数不截断内容；
 * `period`/`from`/`to`/`scope`/`actorUserId` 与页面一致（`defaultSelf: false` 保留成员管理页
 * 「导出本月 CSV」的既有团队口径）；员工请求任意视角一律 403（服务层再判一次，不只靠路由）。
 */
async function __teamRouteGET(request: Request): Promise<Response> {
  try {
    const access = requireAccessContext();
    const viewer = { userId: access.actor.userId, role: access.actor.role };
    const { filters } = readTeamUsageScope(request, viewer, { defaultSelf: false });
    const view = readTeamUsageExportView(request);
    const filename = view === 'project'
      ? 'team-usage-project-cost.csv'
      : view === 'member'
        ? 'team-usage-member-cost.csv'
        : 'team-usage.csv';
    const csv = view === 'detail'
      ? exportTeamUsageCsv(getDb(), viewer, filters)
      : exportTeamCostCsv(getDb(), viewer, filters, view);
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return teamServiceError(error, '团队用量导出失败。');
  }
}

export const GET = withTeamRoute('/api/team/usage/export', 'GET', __teamRouteGET);
