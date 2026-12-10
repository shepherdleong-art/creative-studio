import { redirect } from 'next/navigation';
import { readCurrentTeamPrincipal } from '@/lib/team-service/auth/session-request';
import TeamReconcilePanel from '@/components/team/TeamReconcilePanel';
import { readRuntimeConfig } from '@/lib/team-service/config';

export const dynamic = 'force-dynamic';

export default async function TeamReconcilePage() {
  if (readRuntimeConfig().mode !== 'server') redirect('/');
  const principal = await readCurrentTeamPrincipal();
  if (!principal || principal.mustChangePassword) redirect('/team/login');
  if (principal.role !== 'admin') redirect('/');
  return <TeamReconcilePanel />;
}
