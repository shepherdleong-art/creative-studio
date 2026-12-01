import { NextResponse } from 'next/server';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import {
  ifNoneMatchMatches,
  requestAllowsConditionalRead,
} from '@/lib/media-core/conditional-cache';
import { readPackagingSharedAsset } from '@/lib/media-core/packaging-shared-assets';

async function sharedAsset(
  request: Request,
  { params }: { params: Promise<{ hash: string; path: string[] }> },
) {
  const { hash, path: segments } = await params;
  const asset = readPackagingSharedAsset(segments);
  if (!asset || !/^[a-f0-9]{64}$/.test(hash) || asset.sha256 !== hash) {
    return NextResponse.json(
      { error: 'not_found', message: '包装资源不存在' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const etag = `"${asset.sha256}"`;
  const headers = new Headers({
    'Content-Type': asset.contentType,
    'Content-Length': String(asset.bytes.length),
    'Cache-Control': readRuntimeConfig().mode === 'local'
      ? 'public, max-age=31536000, immutable'
      : 'private, max-age=31536000, immutable',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  });
  if (requestAllowsConditionalRead(request)) {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch !== null && ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(new Uint8Array(asset.bytes), { headers });
}

export const GET = withTeamRoute(
  '/api/packaging/shared-assets/[hash]/[...path]',
  'GET',
  sharedAsset,
);
