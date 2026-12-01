import { teamViewSessionScope } from '@/lib/team-service/auth/view-scope';
import { requireTeamPageAccess } from '@/lib/team-service/page-guard';
import { getDb } from '@/lib/db';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { requireProjectAccess } from '@/lib/team-service/resource-scopes';
import { TeamDeniedProject, TeamRouteView } from '@/components/team/TeamViewPresenter';

export const dynamic = 'force-dynamic';

export default async function ProjectLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const principal = await requireTeamPageAccess();
  const identity = principal && {
    scope: teamViewSessionScope(principal), role: principal.role, expiresAt: principal.absoluteExpiresAt,
  };
  const requestStamp = (await headers()).get('x-creative-studio-route-read') ?? undefined;
  if (principal && identity) {
    try {
      requireProjectAccess(getDb(), principal, id, 'read');
    } catch {
      // Next consumes its own RSC headers. The workbench's request stamp
      // identifies a client navigation that can deliver the denial in place.
      if (requestStamp) return <TeamDeniedProject id={id} identity={identity} requestStamp={requestStamp} />;
      redirect('/');
    }
  }
  if (getDb().prepare('SELECT workflowType FROM projects WHERE id = ?').pluck().get(id) === 'one_click_film') {
    redirect(`/one-click-film/${encodeURIComponent(id)}`);
  }
  if (!identity) return children;
  return <TeamRouteView key={id}
    requestStamp={requestStamp}
    identity={identity}
    seed={{ kind: 'project', id }}
  />;
}
