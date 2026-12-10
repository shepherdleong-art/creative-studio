import { redirect } from 'next/navigation';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import TeamTasksPanel from '@/components/team/TeamTasksPanel';
import { readRuntimeConfig } from '@/lib/team-service/config';

export const dynamic = 'force-dynamic';

/**
 * 全员任务 / 我的任务（12 号票）。
 *
 * 同一页服务两种身份：管理员看全员（`role="admin"`，工具栏标题由外壳解析成「全员任务」），
 * 员工只看自己（`role="employee"`，标题「我的任务」）。可见范围完全由服务端
 * `listTeamTasks` 决定，页面不参与权限判断——员工即使改 URL 也拿不到别人的任务。
 *
 * 详情直链形态：`/team/tasks?taskId=<operationId>`（运行总览的最近任务行就跳这里）。
 */
export default async function TeamTasksPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  return <TeamTasksPanel role={principal.role} />;
}
