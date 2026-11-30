import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { readWorkbenchProgress } from '@/lib/project-progress-query';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

async function __teamRouteGET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) {
    return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  }
  const progress = readWorkbenchProgress(db, id, requireAccessContext().kind === 'team');
  return NextResponse.json(progress, { headers: { 'Cache-Control': 'no-store' } });
}

export const GET = withTeamRoute('/api/projects/[id]/workbench-progress', 'GET', __teamRouteGET);
