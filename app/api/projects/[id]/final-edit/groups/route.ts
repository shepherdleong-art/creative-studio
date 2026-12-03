import { NextResponse } from 'next/server';
import { getFinalEditWorkspace, recoverFinalEditPrepareJobs } from '@/lib/final-edit/runtime';
import { finalEditErrorResponse } from '@/lib/final-edit/http';
import { startFinalEditFromHttp, type FinalEditStartBody } from '@/lib/final-edit/start-http';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    const query = new URL(request.url).searchParams;
    if (query.get('prefetch') !== '1') recoverFinalEditPrepareJobs();
    return NextResponse.json(await getFinalEditWorkspace().listGroupsForPreview(projectId, {
      shotSetId: query.get('shotSetId'),
      summaryOnly: query.get('summary') === '1',
    }));
  } catch (error) { return finalEditErrorResponse(error); }
}

async function __teamRoutePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await params;
    return NextResponse.json(await startFinalEditFromHttp(projectId, await request.json() as FinalEditStartBody), { status: 202 });
  } catch (error) { return finalEditErrorResponse(error); }
}
export const GET = withTeamRoute('/api/projects/[id]/final-edit/groups', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/projects/[id]/final-edit/groups', 'POST', __teamRoutePOST);
