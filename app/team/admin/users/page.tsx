import { redirect } from 'next/navigation';
import TeamUsersPanel from '@/components/team/TeamUsersPanel';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';

export const dynamic = 'force-dynamic';

export default async function TeamUsersPage() {
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  return <TeamUsersPanel role={principal.role} />;
}
