import path from 'node:path';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { dataRoot } from '@/lib/data-root';
import { mediaResponse } from '@/lib/final-edit/media-response';
import { materializePreviewVideoFrame } from '@/lib/final-edit/video-frame';
import {
  PreviewVideoSourceError,
  resolveVerifiedPreviewVideoSourceForGroup,
} from '@/lib/final-edit/video-preview-source';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET(request: Request, { params }: { params: Promise<{ id: string; videoJobId: string }> }) {
  const { id, videoJobId } = await params;
  try {
    const storageRoot = path.join(dataRoot(), 'storage');
    const source = await resolveVerifiedPreviewVideoSourceForGroup({
      db: getDb(),
      storageRoot,
      groupId: id,
      videoJobId,
    });
    const frame = await materializePreviewVideoFrame({
      storageRoot,
      sourcePath: source.absolutePath,
      sourceFingerprint: source.fingerprint,
      frameUs: source.frameTimeUs,
      maxEdge: 480,
    });
    return mediaResponse(request, frame.relativePath, frame.mimeType);
  } catch (error) {
    if (error instanceof ResourceAccessError) {
      return NextResponse.json({ error: 'not_found', message: '视频缩略图不存在或不可用。' }, {
        status: 404, headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (error instanceof PreviewVideoSourceError) {
      return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'thumbnail_failed', message: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/final-edit-groups/[id]/assets/[videoJobId]/thumbnail', 'GET', __teamRouteGET);
