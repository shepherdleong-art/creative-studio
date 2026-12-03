import path from 'node:path';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { dataRoot } from '@/lib/data-root';
import { CoverFrameError, materializeCoverFrame } from '@/lib/final-edit/cover-frame';
import { mediaResponse, previewVideoFrameResponse } from '@/lib/final-edit/media-response';
import type { OutputPresetId } from '@/lib/final-edit/types';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const sourceKey = query.get('sourceKey') || '';
  const rawTimeUs = query.get('timeUs');
  const timeUs = rawTimeUs == null || rawTimeUs === '' ? 0 : Number(rawTimeUs);
  const preset = (query.get('preset') || '') as OutputPresetId;
  const preview = query.get('preview') === '1';
  try {
    const frame = await materializeCoverFrame({
      db: getDb(),
      storageRoot: path.join(dataRoot(), 'storage'),
      groupId: id,
      sourceKey,
      timeUs,
      preset,
      preview,
    });
    return preview ? previewVideoFrameResponse(request, frame) : mediaResponse(request, frame.relativePath, frame.mimeType);
  } catch (error) {
    if (error instanceof ResourceAccessError) {
      return NextResponse.json({ error: 'not_found', message: '封面帧不存在或不可用。' }, {
        status: 404, headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (error instanceof CoverFrameError) {
      return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'cover_frame_failed', message: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/final-edit-groups/[id]/cover-frame', 'GET', __teamRouteGET);
