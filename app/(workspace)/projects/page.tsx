import { headers } from 'next/headers';
import ProjectsHome from '@/components/ProjectsHome';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { getDb } from '@/lib/db';
import { projectListItem } from '@/lib/project-list-item';
import { readProjectsList } from '@/lib/projects-list-query';
import { readImageModels } from '@/lib/team-image-models-query';
import { summarizeImageModels } from '@/lib/image-model-summary';
import { waitForTeamReadTurn } from '@/lib/team-service/read-turn';
import { TeamRouteView } from '@/components/team/TeamViewPresenter';
import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';

export default async function ProjectsPage() {
  const principal = await requireTeamPageAccess();
  if (!principal) return <ProjectsHome />;

  await waitForTeamReadTurn();
  const viewer = { userId: principal.userId, role: principal.role };
  let initialProjects;
  let initialProviderStatus;
  try {
    const db = getDb();
    initialProjects = readProjectsList(db, { kind: 'team', actor: viewer }).map(projectListItem);
    initialProviderStatus = summarizeImageModels(readImageModels(db, 'server'));
  } catch {
    // Keep any data already loaded. The missing reads retry after hydration.
  }
  return <TeamRouteView
    requestStamp={(await headers()).get('x-creative-studio-route-read') ?? undefined}
    identity={{ scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt }}
    seed={{ kind: 'projects', projects: initialProjects, models: initialProviderStatus }}
  />;
}
