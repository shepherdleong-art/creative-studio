import { redirect } from 'next/navigation';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import TeamErrorsPanel from '@/components/team/TeamErrorsPanel';
import { readRuntimeConfig } from '@/lib/team-service/config';

export const dynamic = 'force-dynamic';

export default async function TeamErrorsPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  return <TeamErrorsPanel role={principal.role} />;
}
