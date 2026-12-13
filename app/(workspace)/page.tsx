import { headers } from 'next/headers';
import ProjectsHome from '@/components/ProjectsHome';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { canvasFeatureEnabled } from '@/lib/creative-canvas/config';
import { getDb } from '@/lib/db';
import { readProjectProgress } from '@/lib/project-progress-query';
import { workbenchTabForStep } from '@/lib/project-progress';
import { readEmployeeDashboard } from '@/lib/team-service/dashboard';
import { readTeamReport } from '@/lib/team-service/report-reader';
import { readProductionDefaults } from '@/lib/team-service/console-defaults';
import { readConsoleRuntimeHealth } from '@/lib/team-service/runtime/console-health';
import { waitForTeamReadTurn } from '@/lib/team-service/read-turn';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';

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
      initialOverview = await readTeamReport(getDb(), viewer, 'overview', {
        runtime: readConsoleRuntimeHealth(),
        productionDefaults: readProductionDefaults(),
      });
    } else {
      initialDashboard = readEmployeeDashboard(getDb(), viewer);
    }
  } catch {
    // Auth has already succeeded. Let the client retry the aggregate.
  }
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'home', displayName: principal.displayName, canvasEnabled: canvasFeatureEnabled(),
    dashboard: initialDashboard, overview: initialOverview }}
  />;
}
