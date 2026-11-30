import ProjectsHome from '@/components/ProjectsHome';
import TeamDashboard from '@/components/team/TeamDashboard';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { canvasFeatureEnabled } from '@/lib/creative-canvas/config';
import { getDb } from '@/lib/db';
import { readProjectProgress } from '@/lib/project-progress-query';
import { workbenchTabForStep } from '@/lib/project-progress';

export default async function HomePage() {
  const principal = await requireTeamPageAccess();
  if (!principal) {
    const db = getDb();
    const projectIds = db.prepare("SELECT id FROM projects WHERE workflowType = 'complex_product'").pluck().all() as string[];
    const resumeTabs = Object.fromEntries(
      Array.from(readProjectProgress(db, projectIds), ([id, progress]) => [id, workbenchTabForStep(progress.step)]),
    );
    return <ProjectsHome resumeTabs={resumeTabs} />;
  }
  return <TeamDashboard
    admin={principal.role === 'admin'}
    displayName={principal.displayName}
    canvasEnabled={canvasFeatureEnabled()}
    role={principal.role}
  />;
}
