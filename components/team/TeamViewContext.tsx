'use client';

import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { TeamViewSeedData } from './TeamViewPresenter';
import type { TeamViewCache } from '@/lib/team-view-cache';

export interface TeamViewIdentity {
  scope: string;
  role: 'employee' | 'admin';
  expiresAt: string;
}

export interface TeamBadgeCounts { tasks: number | null; errors: number | null }

interface TeamViewWindow {
  cache: TeamViewCache;
  scope?: string;
  href?: string;
  beginNavigation: (href: string, history?: boolean) => void;
  updateProjectLocation: (href: string, replace?: boolean) => void;
  rejectProject: (projectId: string) => void;
  targetProject: () => string | undefined;
  clearSession: () => void;
  refreshIdentity: () => void;
  applyRouteSeed: (seed: TeamViewSeedData, requestStamp?: string) => void;
  refreshCounts: (force?: boolean) => void;
  counts?: TeamBadgeCounts;
  outlet?: React.ReactNode;
  sessionCleared?: boolean;
}

export const TeamViewContext = createContext<TeamViewWindow | null>(null);

export function useTeamView() {
  return useContext(TeamViewContext);
}

const emptySubscription = () => () => {};
const emptyVersion = () => 0;

export function useTeamViewCache() {
  const cache = useTeamView()?.cache;
  useSyncExternalStore(cache?.subscribe ?? emptySubscription, cache?.snapshot ?? emptyVersion, emptyVersion);
  return cache;
}

const emptyStamp = () => '';

function readViewStamp(cache: TeamViewCache | undefined) {
  return cache ? `${cache.generation()}:${cache.navigationVersion()}:${cache.mutationVersion()}` : '';
}

/** Subscribe to invalidation without repainting editors when another step warms up. */
export function useTeamViewConfigCache() {
  const cache = useTeamView()?.cache;
  useSyncExternalStore(cache?.subscribe ?? emptySubscription, () => cache
    ? `${readViewStamp(cache)}:${cache.modelVersion()}:${cache.templateVersion()}`
    : '', emptyStamp);
  return cache;
}

// Populate only small, already-authorized view projections.
export function useTeamStepPreview<T>(projectId: string | undefined, key: string) {
  const cache = useTeamView()?.cache;
  const projection = 'step:' + key;
  useSyncExternalStore(cache?.subscribe ?? emptySubscription, () => readViewStamp(cache), emptyStamp);
  const session = cache?.generation();
  const revision = cache?.mutationVersion();
  const navigation = cache?.navigationVersion();
  const initial = useSyncExternalStore(cache?.subscribe ?? emptySubscription,
    () => projectId ? cache?.peek<T>(projection, projectId) : undefined, () => undefined);
  const publish = useCallback((value: T) => {
    if (!projectId || !cache?.isBound() || cache.generation() !== session
      || cache.mutationVersion() !== revision || cache.navigationVersion() !== navigation || cache.isRemoved(projectId)) return false;
    cache.seed(projection, value, projectId);
    return true;
  }, [cache, navigation, projectId, projection, revision, session]);
  return [initial, publish] as const;
}

export function useTeamPathname() {
  const pathname = usePathname();
  const href = useTeamView()?.href;
  return href ? href.split('?')[0] : pathname;
}

export function useTeamNavigate() {
  const router = useRouter();
  const begin = useTeamView()?.beginNavigation;
  return (href: string) => {
    begin?.(href);
    router.push(href);
  };
}

export function TeamViewLink({ href, onNavigate, ...props }: Omit<React.ComponentProps<typeof Link>, 'href'> & { href: string }) {
  const view = useTeamView();
  return <Link
    {...props}
    href={href}
    prefetch={view ? false : props.prefetch}
    onNavigate={(event) => {
      let canceled = false;
      onNavigate?.({ preventDefault: () => { canceled = true; event.preventDefault(); } });
      if (!canceled) view?.beginNavigation(href);
    }}
  />;
}
