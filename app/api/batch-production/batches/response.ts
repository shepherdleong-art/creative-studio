import { NextResponse } from 'next/server';
import { batchErrorResponse } from '@/lib/batch-production/http-errors';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';

export const BATCH_NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export function batchProjectIdFromRequest(request: Request | { nextUrl?: URL }): string | null {
  const url = 'nextUrl' in request && request.nextUrl
    ? request.nextUrl
    : new URL((request as Request).url);
  const projectId = url.searchParams.get('projectId');
  return projectId && projectId.length > 0 ? projectId : null;
}

export function batchRouteErrorResponse(
  error: unknown,
  fallbackError: string,
  fallbackMessage: string,
): NextResponse {
  if (error instanceof ResourceAccessError) {
    return NextResponse.json({ error: 'not_found', message: '资源不存在或不可用。' }, {
      status: 404, headers: BATCH_NO_STORE_HEADERS,
    });
  }
  const mapped = batchErrorResponse(error, { error: fallbackError, message: fallbackMessage });
  return NextResponse.json(mapped.body, { status: mapped.status, headers: BATCH_NO_STORE_HEADERS });
}
