'use client';

import { Suspense, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { ADMIN_VIEW_PROJECTION_KEYS as ADMIN_KEYS, TeamViewCache, teamProjectPath } from '@/lib/team-view-cache';
import type { EmployeeDashboard } from '@/lib/team-service/dashboard';
import type { ConsoleOverviewView } from '@/lib/team-service/console-overview';
import type { ProjectListItem } from '@/lib/project-list-item';
import type { ImageModelSummary } from '@/lib/image-model-summary';
import type { ProjectWorkbenchBundle } from '@/components/workbench/ProjectDetailPage';
import TeamDashboard from './TeamDashboard';
import AdminViewSkeleton from './AdminViewSkeleton';
import { TeamViewContext, useTeamView, type TeamBadgeCounts, type TeamViewIdentity } from './TeamViewContext';
import { ADMIN_VIEW_PATHS, adminViewForPath, workspaceBadgeCounts, type AdminViewKind } from '@/lib/workspace-navigation';

const ProjectsHome = dynamic(() => import('@/components/ProjectsHome'));
const ProjectDetailPage = dynamic(() => import('@/components/workbench/ProjectDetailPage'));
const TeamPoolsPanel = dynamic(() => import('./TeamPoolsPanel'));
const TeamUsersPanel = dynamic(() => import('./TeamUsersPanel'));
const TeamPublicResourcesPanel = dynamic(() => import('./TeamPublicResourcesPanel'));
const TeamUsagePanel = dynamic(() => import('./TeamUsagePanel'));
const SettingsProvidersPanel = dynamic(() => import('@/components/settings/SettingsProvidersPanel'));

/**
 * 每个管理页的暖切投影与首屏数据字段的映射：提交快照、拼装冷开 seed、写后失效三处共用，
 * 避免各页各写一份 key 而漏失效（01 号票）。
 */
export const ADMIN_VIEW_PROJECTIONS: Record<AdminViewKind, Array<[string, string]>> = {
  pools: [
    [ADMIN_KEYS.pools, 'pools'],
    [ADMIN_KEYS.channelHealth, 'channelHealth'],
  ],
  members: [
    [ADMIN_KEYS.members, 'members'],
    [ADMIN_KEYS.modelOptions, 'modelOptions'],
    [ADMIN_KEYS.concurrencyPolicy, 'concurrencyPolicy'],
  ],
  resources: [[ADMIN_KEYS.resources, 'candidates']],
  usage: [
    [ADMIN_KEYS.usageSummary, 'summary'],
    [ADMIN_KEYS.usageTasks, 'tasks'],
  ],
  providers: [
    [ADMIN_KEYS.providers, 'providers'],
    [ADMIN_KEYS.companyStatus, 'companyStatus'],
  ],
};

/** 从暖切缓存拼一次客户端 seed：任一投影缺失就由目标页骨架接管。 */
function adminSeed(view: AdminViewKind, data: AdminViewData): TeamViewSeedData {
  return { kind: 'admin', view, data };
}

function peekAdminData(cache: TeamViewCache, view: AdminViewKind): AdminViewData | undefined {
  const entries = ADMIN_VIEW_PROJECTIONS[view];
  const data: AdminViewData = {};
  for (const [projection, field] of entries) {
    const value = cache.peek(projection);
    if (value === undefined) return undefined;
    data[field] = value;
  }
  return data;
}

export type AdminViewData = { [key: string]: unknown };

export type TeamViewSeedData =
  | { kind: 'home'; displayName: string; canvasEnabled: boolean; dashboard?: EmployeeDashboard; overview?: ConsoleOverviewView }
  | { kind: 'projects'; projects?: ProjectListItem[]; models?: ImageModelSummary }
  | { kind: 'project'; id: string; bundle?: ProjectWorkbenchBundle }
  | { kind: 'admin'; view: AdminViewKind; data: AdminViewData };
interface Selection {
  href: string;
  originalPath: string;
  targetPath: string;
  seed?: TeamViewSeedData;
  skeleton?: AdminViewKind;
  revalidate?: boolean;
  committed?: boolean;
  seededRoute?: boolean;
  pendingTabs?: Array<{ href: string; replace: boolean }>;
}

const homeProjection = (identity: TeamViewIdentity) => identity.role === 'admin' ? 'overview' : 'dashboard';

function AdminView({ view, data, role, revalidate }: {
  view: AdminViewKind;
  data: AdminViewData;
  role: TeamViewIdentity['role'];
  revalidate: boolean;
}) {
  switch (view) {
    case 'pools':
      return <TeamPoolsPanel
        initialPools={data.pools as never}
        initialChannelHealth={data.channelHealth as never}
        revalidate={revalidate}
      />;
    case 'members':
      return <TeamUsersPanel role="admin"
        initialMembers={data.members as never}
        initialModelOptions={data.modelOptions as never}
        initialConcurrencyPolicy={data.concurrencyPolicy as never}
        revalidate={revalidate}
      />;
    case 'resources':
      return <TeamPublicResourcesPanel role="admin" initialCandidates={data.candidates as never} revalidate={revalidate} />;
    case 'usage':
      return <TeamUsagePanel
        role={role}
        initialSummary={data.summary as never}
        initialTasks={data.tasks as never}
        revalidate={revalidate}
      />;
    case 'providers':
      return <SettingsProvidersPanel
        role={role}
        initialProviders={data.providers as never}
        initialCompanyStatus={data.companyStatus as never}
        revalidate={revalidate}
      />;
  }
}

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
    case 'admin':
      return <AdminView view={seed.view} data={seed.data} role={identity.role} revalidate={revalidate} />;
  }
}

export function TeamRouteView({ seed, identity, requestStamp }: {
  seed: TeamViewSeedData;
  identity: TeamViewIdentity;
  requestStamp?: string;
}) {
  const view = useTeamView();
  const cache = view?.cache;
  const safe = !cache || cache.acceptsRoute(requestStamp);
  const liveIdentity = !cache || cache.matches(identity.scope);
  const applyRouteSeed = view?.applyRouteSeed;
  const refreshIdentity = view?.refreshIdentity;
  useLayoutEffect(() => {
    if (!cache?.isBound()) return;
    if (!liveIdentity) {
      refreshIdentity?.();
      return;
    }
    if (safe) applyRouteSeed?.(seed, requestStamp);
  }, [applyRouteSeed, cache, liveIdentity, refreshIdentity, requestStamp, safe, seed]);

  if (!liveIdentity || view?.outlet) return null;
  const cold = safe ? seed : seed.kind === 'home'
    ? { kind: 'home' as const, displayName: seed.displayName, canvasEnabled: seed.canvasEnabled }
    : seed.kind === 'projects' ? { kind: 'projects' as const }
      : seed.kind === 'admin' ? { kind: 'admin' as const, view: seed.view, data: {} }
        : { kind: 'project' as const, id: seed.id };
  return <View seed={cold} identity={identity} />;
}

export function TeamDeniedProject({ id, identity, requestStamp }: {
  id: string;
  identity: TeamViewIdentity;
  requestStamp?: string;
}) {
  const view = useTeamView();
  const reject = view?.rejectProject;
  const target = view?.targetProject;
  const refreshIdentity = view?.refreshIdentity;
  const cache = view?.cache;
  const fresh = cache?.acceptsRoute(requestStamp);
  useLayoutEffect(() => {
    if (!cache?.isBound() || target?.() !== id) return;
    if (!cache.matches(identity.scope)) refreshIdentity?.();
    else if (fresh) reject?.(id);
  }, [cache, fresh, id, identity.scope, refreshIdentity, reject, target]);
  // A router replay can retain the old denial after this project is restored.
  // An authorized workbench read resolves that case before any data is rendered.
  return fresh ? null : <TeamRouteView seed={{ kind: 'project', id }} identity={identity} />;
}

export function TeamViewHeader({ children }: { children: ReactNode }) {
  return useTeamView()?.sessionCleared ? null : children;
}

export function TeamViewOutlet({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const view = useTeamView();
  if (view?.sessionCleared && pathname !== '/team/login') return null;
  if (!view?.outlet) return children;
  // An RSC seed or denial can commit after usePathname updates. Keep the route
  // observer mounted while the outlet owns the view. TeamRouteView suppresses
  // the second workbench and lets the authorized snapshot or denial arrive.
  return <>
    {view.outlet}
    <div hidden inert>
      <Suspense fallback={null}>{children}</Suspense>
    </div>
  </>;
}

export default function TeamViewPresenter({ children, identity }: { children: ReactNode; identity: TeamViewIdentity | null }) {
  const pathname = usePathname();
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

  const refreshIdentity = useCallback(() => {
    if (!cache.isBound()) return;
    clearSession();
    window.location.reload();
  }, [cache, clearSession]);

  const applyRouteSeed = useCallback((seed: TeamViewSeedData, stamp?: string) => {
    if (!identity || !cache.acceptsRoute(stamp)) return;
    const current = selectionRef.current;
    const path = seed.kind === 'home' ? '/' : seed.kind === 'projects' ? '/projects'
      : seed.kind === 'admin' ? ADMIN_VIEW_PATHS[seed.view] : '/projects/' + encodeURIComponent(seed.id);
    if (current && current.targetPath !== path) return;
    const entries: Array<[string, unknown]> = [];
    let complete = false;
    if (seed.kind === 'home') {
      entries.push(['home-shell', { displayName: seed.displayName, canvasEnabled: seed.canvasEnabled }]);
      const data = identity.role === 'admin' ? seed.overview : seed.dashboard;
      if (data) entries.push([homeProjection(identity), data]);
      complete = Boolean(data);
    } else if (seed.kind === 'projects') {
      if (seed.projects) entries.push(['projects', seed.projects]);
      if (seed.models) entries.push(['model-summary', seed.models]);
      complete = Boolean(seed.projects);
    } else if (seed.kind === 'admin') {
      const projections = ADMIN_VIEW_PROJECTIONS[seed.view];
      let filled = 0;
      for (const [projection, field] of projections) {
        if (seed.data[field] === undefined) continue;
        entries.push([projection, seed.data[field]]);
        filled += 1;
      }
      complete = filled > 0;
    }
    cache.publishRoute(stamp, entries);
    if (current?.seed && complete && !current.seededRoute) updateSelection({ ...current, seededRoute: true });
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
    } else {
      const adminView = adminViewForPath(targetPath);
      if (adminView) {
        const data = peekAdminData(cache, adminView);
        if (data) seed = adminSeed(adminView, data);
      }
    }
    const skeleton = !seed ? adminViewForPath(targetPath) : undefined;
    if (!seed && targetPath === pathname && !history) {
      updateSelection(undefined);
    } else {
      updateSelection({ href: targetPath + dest.search, originalPath: pathname, targetPath, seed, skeleton });
    }
  }, [cache, clearSession, identity, pathname, updateSelection]);

  const updateProjectLocation = useCallback((href: string, replace = false) => {
    const selected = selectionRef.current;
    if (selected?.seed?.kind === 'project') {
      if (!selected.committed && window.location.pathname !== selected.targetPath) {
        updateSelection({ ...selected, href, pendingTabs: [...(selected.pendingTabs ?? []), { href, replace }] });
        return;
      }
      updateSelection({ ...selected, href });
    }
    if (replace) window.history.replaceState(null, '', href);
    else window.history.pushState(null, '', href);
  }, [updateSelection]);

  const rejectProject = useCallback((projectId: string) => {
    cache.removeProject(projectId);
    if (teamProjectPath(selectionRef.current?.targetPath ?? window.location.pathname) !== projectId) return;
    const session = cache.generation();
    const navigation = cache.navigationVersion();
    updateSelection(undefined);
    // A newer navigation can supersede this exit. Otherwise restart from a
    // fresh authorized document, outside the action queue handling the denial.
    window.setTimeout(() => {
      if (cache.generation() === session && cache.navigationVersion() === navigation && cache.isRemoved(projectId)) {
        clearSession();
        window.location.replace('/');
      }
    }, 0);
  }, [cache, clearSession, updateSelection]);

  useLayoutEffect(() => {
    const current = selectionRef.current;
    if (pathname === '/team/login') {
      if (cache.isBound()) queueMicrotask(clearSession);
      return;
    }
    if (!current) return;
    if (pathname === current.targetPath) {
      if (current.seed && !current.committed) {
        for (const { href, replace } of current.pendingTabs ?? []) {
          if (replace) window.history.replaceState(null, '', href);
          else window.history.pushState(null, '', href);
        }
        updateSelection({ ...current, committed: true, pendingTabs: undefined });
      }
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
  const revalidate = Boolean(selection?.committed && !selection.seededRoute);
  const outlet = identity && cache.matches(identity.scope) && seed
    ? <View seed={seed} identity={identity} key={currentPath} href={selection.href} revalidate={revalidate} />
    : identity && cache.matches(identity.scope) && selection?.skeleton
      ? <AdminViewSkeleton view={selection.skeleton} role={identity.role} />
    : undefined;
  const targetProject = useCallback(() => teamProjectPath(selectionRef.current?.targetPath ?? window.location.pathname), []);
  return <TeamViewContext.Provider value={{
    cache, href: outlet ? selection?.href : undefined, beginNavigation, updateProjectLocation, rejectProject,
    clearSession, refreshIdentity, applyRouteSeed, refreshCounts, counts, outlet, targetProject, scope: identity?.scope,
    sessionCleared,
  }}>{children}</TeamViewContext.Provider>;
}
