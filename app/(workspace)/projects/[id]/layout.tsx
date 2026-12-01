import { createHash } from 'node:crypto';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { getDb } from '@/lib/db';
import { redirect } from 'next/navigation';
import { ProjectWorkbenchSessionProvider } from '@/components/workbench/ProjectWorkbenchSession';

export const dynamic = 'force-dynamic';

export default async function ProjectLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const principal = await requireTeamPageAccess({ projectId: id });
  if (getDb().prepare('SELECT workflowType FROM projects WHERE id = ?').pluck().get(id) === 'one_click_film') {
    redirect(`/one-click-film/${encodeURIComponent(id)}`);
  }
  if (!principal) return children;
  const scope = createHash('sha256').update(principal.sessionId).digest('hex');
  return <ProjectWorkbenchSessionProvider key={id} value={{ role: principal.role, scope }}>
    {children}
  </ProjectWorkbenchSessionProvider>;
}
