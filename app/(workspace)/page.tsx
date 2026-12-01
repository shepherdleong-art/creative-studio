import ProjectsHome from '@/components/ProjectsHome';
import TeamDashboard from '@/components/team/TeamDashboard';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { canvasFeatureEnabled } from '@/lib/creative-canvas/config';
import { getDb } from '@/lib/db';
import { readProjectProgress } from '@/lib/project-progress-query';
import { workbenchTabForStep } from '@/lib/project-progress';
import { readEmployeeDashboard } from '@/lib/team-service/dashboard';
import { readConsoleOverview } from '@/lib/team-service/console-overview';
import { readProductionDefaults } from '@/lib/team-service/console-defaults';
import { readConsoleRuntimeHealth } from '@/lib/team-service/runtime/console-health';
import { waitForTeamReadTurn } from '@/lib/team-service/read-turn';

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
  // withTeamRoute covers API reads. This RSC is its own read entry.
  await waitForTeamReadTurn();
  const viewer = { userId: principal.userId, role: principal.role };
  const admin = principal.role === 'admin';
  let initialDashboard;
  let initialOverview;
  try {
    if (admin) {
      initialOverview = readConsoleOverview(getDb(), viewer, {
        runtime: readConsoleRuntimeHealth(),
        productionDefaults: readProductionDefaults(),
      });
    } else {
      initialDashboard = readEmployeeDashboard(getDb(), viewer);
    }
  } catch {
    // Auth has already succeeded. Let the client retry the aggregate.
  }
  return <TeamDashboard
    admin={admin}
    displayName={principal.displayName}
    canvasEnabled={canvasFeatureEnabled()}
    role={principal.role}
    initialDashboard={initialDashboard}
    initialOverview={initialOverview}
  />;
}
