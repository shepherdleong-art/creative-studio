import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { assertScriptStudioApiReady, errorResponse } from '@/lib/script-studio/http';
import { getCurrentLibraryRevision } from '@/lib/script-studio/libraries';
import { listProjectScripts } from '@/lib/script-studio/scripts';
import { toTaskSnapshot } from '@/lib/script-studio/snapshot';
import { listRecentTasks } from '@/lib/script-studio/tasks';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function __teamRouteGET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await assertScriptStudioApiReady();
    const { id: projectId } = await params;
    const db = getDb();
    return NextResponse.json({
      scripts: listProjectScripts(db, projectId, { limit: 100 }).scripts,
      library: getCurrentLibraryRevision(db, projectId) ?? null,
      tasks: listRecentTasks(db, projectId, 10).map(toTaskSnapshot),
    });
  } catch (error) {
    const result = errorResponse(error);
    return NextResponse.json(result.body, { status: result.status });
  }
}

export const GET = withTeamRoute('/api/projects/[id]/script-studio/workspace', 'GET', __teamRouteGET);
