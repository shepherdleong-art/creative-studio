import { redirect } from 'next/navigation';
import TeamPoolsPanel from '@/components/team/TeamPoolsPanel';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';

export const dynamic = 'force-dynamic';

export default async function TeamPoolsPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  return <TeamPoolsPanel />;
}
