'use client';

import { Suspense, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter } from 'next/navigation';
import { TeamViewCache, teamProjectPath } from '@/lib/team-view-cache';
import type { EmployeeDashboard } from '@/lib/team-service/dashboard';
import type { ConsoleOverviewView } from '@/lib/team-service/console-overview';
import type { ProjectListItem } from '@/lib/projects-list-query';
import type { ImageModelSummary } from '@/lib/image-model-summary';
import type { ProjectWorkbenchBundle } from '@/components/workbench/ProjectDetailPage';
import { TeamViewContext, useTeamView, type TeamBadgeCounts, type TeamViewIdentity } from './TeamViewContext';
import { workspaceBadgeCounts } from '@/lib/workspace-navigation';

const TeamDashboard = dynamic(() => import('./TeamDashboard'));
const ProjectsHome = dynamic(() => import('@/components/ProjectsHome'));
const ProjectDetailPage = dynamic(() => import('@/components/workbench/ProjectDetailPage'));

export type TeamViewSeedData =
  | { kind: 'home'; displayName: string; canvasEnabled: boolean; dashboard?: EmployeeDashboard; overview?: ConsoleOverviewView }
  | { kind: 'projects'; projects?: ProjectListItem[]; models?: ImageModelSummary }
  | { kind: 'project'; id: string; bundle?: ProjectWorkbenchBundle };

interface Selection {
  href: string;
  originalPath: string;
  targetPath: string;
  seed?: TeamViewSeedData;
  revalidate?: boolean;
  committed?: boolean;
}

const homeProjection = (identity: TeamViewIdentity) => identity.role === 'admin' ? 'overview' : 'dashboard';

function View({ seed, identity, href, revalidate = false }: {
  seed: TeamViewSeedData;
  identity: TeamViewIdentity;
  href?: string;
  revalidate?: boolean;
}) {
  switch (seed.kind) {
    case 'home':
      return <TeamDashboard admin={identity.role === 'admin'} role={identity.role} displayName={seed.displayName}
        canvasEnabled={seed.canvasEnabled} initialDashboard={seed.dashboard} initialOverview={seed.overview} revalidate={revalidate} />;
    case 'projects':
      return <ProjectsHome team canManageProviders={identity.role === 'admin'} initialProjects={seed.projects}
        initialProviderStatus={seed.models} revalidate={revalidate} />;
    case 'project':
      return <ProjectDetailPage id={seed.id} session={identity} initialBundle={seed.bundle} navigationHref={href} />;
  }
}

export function TeamRouteView({ seed, identity }: { seed: TeamViewSeedData; identity: TeamViewIdentity }) {
  const view = useTeamView();
  const cache = view?.cache;
  // Once a write has invalidated an RSC read, use the existing authorized client read.
  const safe = !cache || cache.mutationVersion() === 0;
  const liveIdentity = !cache || cache.matches(identity.scope);
  useLayoutEffect(() => {
    if (!cache || !liveIdentity) return;
    if (seed.kind === 'home') cache.seed('home-shell', { displayName: seed.displayName, canvasEnabled: seed.canvasEnabled });
    if (!safe || cache.mutationVersion() !== 0) return;
    if (seed.kind === 'home') {
      const data = identity.role === 'admin' ? seed.overview : seed.dashboard;
      if (data && !cache.peek(homeProjection(identity))) cache.seed(homeProjection(identity), data);
    } else if (seed.kind === 'projects') {
      if (seed.projects && !cache.peek('projects')) cache.seed('projects', seed.projects);
      if (seed.models && !cache.peek('model-summary')) cache.seed('model-summary', seed.models);
    }
  }, [cache, identity, liveIdentity, safe, seed]);

  if (!liveIdentity || view?.outlet) return null;
  const cold = safe ? seed : seed.kind === 'home'
    ? { kind: 'home' as const, displayName: seed.displayName, canvasEnabled: seed.canvasEnabled }
    : seed.kind === 'projects' ? { kind: 'projects' as const } : { kind: 'project' as const, id: seed.id };
  return <View seed={cold} identity={identity} />;
}

export function TeamDeniedProject({ id, scope }: { id: string; scope: string }) {
  const view = useTeamView();
  const reject = view?.rejectProject;
  const target = view?.targetProject;
  const cache = view?.cache;
  useLayoutEffect(() => {
    if (cache?.matches(scope) && target?.() === id) reject?.(id);
  }, [cache, id, reject, scope, target]);
  return null;
}

export function TeamViewHeader({ children }: { children: ReactNode }) {
  return useTeamView()?.sessionCleared ? null : children;
}

export function TeamViewOutlet({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const view = useTeamView();
  if (view?.sessionCleared && pathname !== '/team/login') return null;
  if (!view?.outlet) return children;
  // Let Next complete the route (including redirects), without mounting a second
  // workbench. TeamRouteView renders no content while the outlet owns the view.
  return <>
    {view.outlet}
    {view.waitingForRoute && <div hidden inert style={{ display: 'none' }}>
      <Suspense fallback={null}>{children}</Suspense>
    </div>}
  </>;
}

export default function TeamViewPresenter({ children, identity }: { children: ReactNode; identity: TeamViewIdentity | null }) {
  const pathname = usePathname();
  const router = useRouter();
  const [cache] = useState(() => new TeamViewCache(identity?.scope ?? null));
  const [selection, setSelection] = useState<Selection | undefined>();
  const selectionRef = useRef<Selection | undefined>(undefined);
  const [counts, setCounts] = useState<TeamBadgeCounts>();
  const [sessionCleared, setSessionCleared] = useState(false);
  const countsRequest = useRef<{ pending: boolean } | null>(null);
  const updateSelection = useCallback((next: Selection | undefined) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);

  const clearSession = useCallback(() => {
    cache.bind(null);
    if (identity) setSessionCleared(true);
    updateSelection(undefined);
    setCounts(undefined);
  }, [cache, identity, updateSelection]);

  const refreshCounts = useCallback(function requestCounts(force = false) {
    if (!cache.isBound()) return;
    const recent = cache.peek<number>('counts-time') ?? 0;
    if (!force && Date.now() - recent < 15_000) return;
    const inFlight = countsRequest.current;
    if (inFlight) {
      if (force) inFlight.pending = true;
      return;
    }
    const read = cache.beginRead('counts');
    const run = { pending: false };
    countsRequest.current = run;
    void fetch('/api/team/workspace-counts', { cache: 'no-store', signal: read.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('角标读取失败');
        const next = workspaceBadgeCounts(await response.json());
        if (cache.write(read, next)) {
          cache.seed('counts-time', Date.now());
          setCounts(next);
        }
      })
      .catch(() => {
        if (cache.accepts(read)) setCounts((current) => current ?? { tasks: null, errors: null });
      })
      .finally(() => {
        if (countsRequest.current !== run) return;
        countsRequest.current = null;
        if (run.pending && cache.isBound()) requestCounts(true);
      });
  }, [cache]);

  const currentPath = selection?.targetPath ?? pathname;
  const beginNavigation = useCallback((href: string, history = false) => {
    const dest = new URL(href, window.location.href);
    if (dest.origin !== window.location.origin) return;
    const targetPath = dest.pathname;
    const projectId = teamProjectPath(targetPath);
    const selected = selectionRef.current;
    if (projectId && targetPath === (selected?.targetPath ?? pathname)) {
      if (selected?.seed) updateSelection({ ...selected, href: targetPath + dest.search });
      return;
    }
    cache.navigate();
    if (!identity || !cache.matches(identity.scope) || Date.parse(identity.expiresAt) <= Date.now()) {
      clearSession();
      return;
    }
    let seed: TeamViewSeedData | undefined;
    if (targetPath === '/') {
      const shell = cache.peek<{ displayName: string; canvasEnabled: boolean }>('home-shell');
      const data = cache.peek<EmployeeDashboard | ConsoleOverviewView>(homeProjection(identity));
      if (shell && data) {
        seed = identity.role === 'admin'
          ? { kind: 'home', ...shell, overview: data as ConsoleOverviewView }
          : { kind: 'home', ...shell, dashboard: data as EmployeeDashboard };
      }
    } else if (targetPath === '/projects') {
      const projects = cache.peek<ProjectListItem[]>('projects');
      if (projects) seed = { kind: 'projects', projects, models: cache.peek('model-summary') };
    } else if (projectId) {
      const bundle = cache.peek<ProjectWorkbenchBundle>('project', projectId);
      if (bundle) {
        cache.visit(projectId);
        seed = { kind: 'project', id: projectId, bundle };
      }
    }
    if (!seed && targetPath === pathname && !history) {
      updateSelection(undefined);
    } else {
      updateSelection({ href: targetPath + dest.search, originalPath: pathname, targetPath, seed });
    }
  }, [cache, clearSession, identity, pathname, updateSelection]);

  const updateProjectLocation = useCallback((href: string, replace = false) => {
    const selected = selectionRef.current;
    if (selected?.seed?.kind === 'project') {
      updateSelection({ ...selected, href });
      if (!selected.committed && window.location.pathname !== selected.targetPath) {
        router.replace(href, { scroll: false });
        return;
      }
    }
    if (replace) window.history.replaceState(null, '', href);
    else window.history.pushState(null, '', href);
  }, [router, updateSelection]);

  const rejectProject = useCallback((projectId: string) => {
    cache.removeProject(projectId);
    if (teamProjectPath(selectionRef.current?.targetPath ?? window.location.pathname) !== projectId) return;
    const session = cache.generation();
    const navigation = cache.navigationVersion();
    updateSelection(undefined);
    // Let the denied RSC commit before dispatching a new App Router action.
    // A later user navigation can supersede this exit.
    window.setTimeout(() => {
      if (cache.generation() === session && cache.navigationVersion() === navigation && cache.isRemoved(projectId)) {
        router.replace('/');
      }
    }, 0);
  }, [cache, router, updateSelection]);

  useLayoutEffect(() => {
    const current = selectionRef.current;
    if (pathname === '/team/login') {
      if (cache.isBound()) queueMicrotask(clearSession);
      return;
    }
    if (!current) return;
    if (pathname === current.targetPath) {
      if (current.seed && !current.committed) updateSelection({ ...current, committed: true });
      if (!current.seed) updateSelection(undefined);
    } else if (pathname !== current.originalPath || current.committed) {
      const projectId = teamProjectPath(current.targetPath);
      if (!current.committed && projectId && pathname !== '/one-click-film/' + encodeURIComponent(projectId)) {
        cache.removeProject(projectId);
      }
      updateSelection(undefined);
    }
  }, [cache, clearSession, pathname, selection?.targetPath, updateSelection]);

  useLayoutEffect(() => {
    if (!identity) return;
    const pop = () => beginNavigation(location.pathname + location.search, true);
    const suspend = (event: PageTransitionEvent) => {
      if (event.persisted) document.body.style.visibility = 'hidden';
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    const expire = () => {
      clearSession();
      const next = location.pathname + location.search;
      location.assign('/team/login?next=' + encodeURIComponent(next));
    };
    const deadline = Date.parse(identity.expiresAt);
    let timer = 0;
    const scheduleExpiration = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) expire();
      else timer = window.setTimeout(scheduleExpiration, Math.min(remaining, 0x7fffffff));
    };
    scheduleExpiration();
    window.addEventListener('popstate', pop);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('popstate', pop);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', restore);
    };
  }, [beginNavigation, clearSession, identity]);

  const seed = selection?.seed;
  const outlet = identity && cache.matches(identity.scope) && seed
    ? <View seed={seed} identity={identity} key={currentPath} href={selection.href} revalidate />
    : undefined;
  const targetProject = useCallback(() => teamProjectPath(selectionRef.current?.targetPath ?? window.location.pathname), []);
  return <TeamViewContext.Provider value={{
    cache, href: outlet ? selection?.href : undefined, beginNavigation, updateProjectLocation, rejectProject,
    clearSession, refreshCounts, counts, outlet, targetProject, scope: identity?.scope,
    waitingForRoute: Boolean(selection && !selection.committed), sessionCleared,
  }}>{children}</TeamViewContext.Provider>;
}
