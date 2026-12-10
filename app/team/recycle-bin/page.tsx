import { redirect } from 'next/navigation';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import TeamRecycleBinPanel from '@/components/team/TeamRecycleBinPanel';
import { readRuntimeConfig } from '@/lib/team-service/config';

export const dynamic = 'force-dynamic';

export default async function TeamRecycleBinPage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  return <TeamRecycleBinPanel role={principal.role} />;
}
