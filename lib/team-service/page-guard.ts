import { getDb } from '@/lib/db';
import { hasTeamSessionCookie, readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { requireCanvasAccess, requireProjectAccess } from '@/lib/team-service/resource-scopes';
import { redirect } from 'next/navigation';

/**
 * 团队版页面访问闸门。
 *
 * 会话解析走 `readCurrentTeamPrincipal()`：同一次服务端渲染里根布局、工作区布局、
 * 页面标题与页面主体共享同一次会话查库（01 号票的请求级去重），不再各查一遍。
 */
export async function requireTeamPageAccess(options: { admin?: boolean; projectId?: string; canvasId?: string } = {}) {
  if (readRuntimeConfig().mode === 'local') return null;
  const principal = await readCurrentTeamPrincipal();
  if (!principal) {
    redirect(await hasTeamSessionCookie() ? '/team/login?reason=session-expired' : '/team/login');
  }
  if (principal.mustChangePassword) redirect('/team/login');
  if (options.admin && principal.role !== 'admin') redirect('/');
  if (options.projectId) {
    try { requireProjectAccess(getDb(), principal, options.projectId, 'read'); }
    catch { redirect('/'); }
  }
  if (options.canvasId) {
    try { requireCanvasAccess(getDb(), principal, options.canvasId, 'read'); }
    catch { redirect('/'); }
  }
  return principal;
}
