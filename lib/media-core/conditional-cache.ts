import { createHash } from 'node:crypto';
import {
  optionalAccessContext,
  requireAccessContext,
  type ManagedFileGrant,
} from './access-context.ts';

export const TEAM_PRIVATE_REVALIDATE = 'private, no-cache';
export const TEAM_PRIVATE_NO_STORE = 'private, no-store';

export interface MediaFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

function sha256Etag(parts: Array<string | number>): string {
  return `"${createHash('sha256').update(parts.join('\0')).digest('hex')}"`;
}

export function currentTeamActorUserId(): string | null {
  const context = optionalAccessContext();
  return context?.kind === 'team' ? context.actor.userId : null;
}

export function requiredTeamActorUserId(): string {
  const context = requireAccessContext();
  if (context.kind !== 'team') throw new Error('受管文件授权缺少团队访问上下文。');
  return context.actor.userId;
}

export function managedMediaFileIdentity(stat: MediaFileIdentity): string[] {
  return [
    String(stat.dev),
    String(stat.ino),
    String(stat.size),
    String(stat.mtimeMs),
    String(stat.ctimeMs),
  ];
}

export function managedMediaEtag(
  grant: ManagedFileGrant,
  specs: Array<string | number> = [],
  identity: Array<string | number> = [],
): string {
  return sha256Etag([
    'managed-media-v1',
    requiredTeamActorUserId(),
    grant.fileId,
    grant.seriesId,
    String(grant.version),
    grant.sha256,
    ...identity,
    ...specs,
  ]);
}

export function actorScopedContentEtag(
  actorUserId: string | null,
  namespace: string,
  sha256: string,
  specs: Array<string | number> = [],
): string {
  return sha256Etag([
    'content-asset-v1',
    namespace,
    actorUserId ?? 'local',
    sha256,
    ...specs,
  ]);
}

export function ifNoneMatchMatches(headerValue: string, etag: string): boolean {
  return headerValue.trim() === '*'
    || headerValue.split(',').some((candidate) => candidate.trim() === etag);
}

export function requestAllowsConditionalRead(request: Request): boolean {
  return request.method === 'GET' || request.method === 'HEAD';
}

export function mergeVaryCookie(value: string | null): string {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.some((name) => name.toLowerCase() === 'cookie')) names.push('Cookie');
  return names.join(', ');
}

export function hasNoStoreCacheControl(value: string | null): boolean {
  return (value ?? '').toLowerCase().includes('no-store');
}
