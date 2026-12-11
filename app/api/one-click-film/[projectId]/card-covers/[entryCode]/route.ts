import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { actorScopedContentEtag, ifNoneMatchMatches } from '@/lib/media-core/conditional-cache';
import { playableFilmBody, readFilmBody } from '@/lib/one-click-film/composition';
import { previewFilmCardCover } from '@/lib/one-click-film/cover-render';
import { OneClickFilmError } from '@/lib/one-click-film/errors';
import { assertOneClickFilmApiReady, jsonError } from '@/lib/one-click-film/http';
import { parsePackagingOptions } from '@/lib/one-click-film/packaging';
import { getRunForProject } from '@/lib/one-click-film/store';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

/**
 * 成片卡片的 240 缩略图。单独成路由，只有这张受管预览图走团队 B 级条件缓存；
 * 包装接口的其余读取仍是 no-store 业务数据。
 */
async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string; entryCode: string }> },
) {
  try {
    await assertOneClickFilmApiReady();
    const { projectId, entryCode } = await params;
    const db = getDb();
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('project', projectId, 'read');
    const run = getRunForProject(db, projectId);
    const saved = run && readFilmBody(db, run, entryCode);
    if (!run || !saved) throw new OneClickFilmError('not_found', '还没有生成原片', 404);
    const body = await playableFilmBody(saved);
    const rawOptions = db.prepare('SELECT optionsJson FROM one_click_film_packaging WHERE runId=? AND entryId=?')
      .pluck().get(run.id, body.entryId) as string | undefined;
    const options = rawOptions ? parsePackagingOptions(rawOptions) : undefined;
    const cover = await previewFilmCardCover(db, run, body, options?.cover ? options.coverMedia : undefined);
    const etag = actorScopedContentEtag(access.kind === 'team' ? access.actor.userId : null,
      'one-click-film-card-cover', createHash('sha256').update(cover).digest('hex'), [projectId, entryCode]);
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-cache', ETag: etag };
    if (ifNoneMatchMatches(request.headers.get('if-none-match') ?? '', etag)) {
      return new NextResponse(null, { status: 304, headers });
    }
    return new NextResponse(new Uint8Array(cover), { headers });
  } catch (error) {
    return jsonError(error);
  }
}

export const GET = withTeamRoute('/api/one-click-film/[projectId]/card-covers/[entryCode]', 'GET', __teamRouteGET);
