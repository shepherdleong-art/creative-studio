'use client';

import { useEffect } from 'react';
import { useTeamView } from '@/components/team/TeamViewContext';
import { clearWorkbenchImageModels } from '@/components/workbench/image-model-options';
import { withTeamCsrf } from '@/lib/team-fetch-client';

let csrfToken: string | null = null;
let csrfPromise: Promise<string> | null = null;

const READS_PROJECT = /^\/api\/projects\/([^/]+)(?:\/(?:run|workbench-progress|scene-references))?$/;
const MUTATES_PRODUCTION = /^\/api\/(?:projects(?:\/|$)|jobs(?:\/|$)|shot-sets(?:\/|$)|shots(?:\/|$)|images(?:\/|$)|scene-references(?:\/|$)|video-jobs(?:\/|$)|one-click-film(?:\/|$)|batch-production(?:\/|$)|final-edit-(?:groups|jobs|variants|assets)(?:\/|$)|canvas(?:\/|$)|reassembled-films(?:\/|$))/;
const PROJECT_SUBMISSION = /^\/api\/projects\/[^/]+\/(?:run|scene-jobs|video-run|video-jobs|script-studio\/tasks(?:\/[^/]+\/retry)?|script-studio\/scripts\/[^/]+\/regenerate|final-edit\/start)$/;
const CHILD_SUBMISSION = /^\/api\/(?:jobs\/[^/]+\/(?:retry|resume-poll|regenerate)|shot-sets\/[^/]+\/(?:apply-scene|video-jobs(?:\/batch)?)|video-jobs(?:\/[^/]+\/(?:retry|resume-poll))?|final-edit-(?:jobs\/[^/]+\/retry|variants\/[^/]+\/render)|canvas\/(?:[^/]+\/runs|tasks\/[^/]+\/(?:resume|download-retry))|one-click-film\/[^/]+\/(?:generation|scripts)|batch-production\/(?:batches\/[^/]+\/(?:exports|assets\/analyze)|tasks\/[^/]+\/retry))$/;

function isProductionSubmission(path: string, method: string, action?: string) {
  if (method === 'PUT') return /^\/api\/batch-production\/batches\/[^/]+\/start$/.test(path);
  if (method !== 'POST') return false;
  if (/\/projects\/[^/]+\/run$/.test(path)) return action === 'start' || action === 'resume';
  return PROJECT_SUBMISSION.test(path) || CHILD_SUBMISSION.test(path);
}

export default function TeamFetchBridge() {
  const view = useTeamView();
  const cache = view?.cache;
  const scope = view?.scope;
  const rejectProject = view?.rejectProject;
  const clearSession = view?.clearSession;
  const refreshCounts = view?.refreshCounts;
  const targetProject = view?.targetProject;
  useEffect(() => {
    if (document.documentElement.dataset.deploymentMode !== 'server') return;
    const originalFetch = window.fetch.bind(window);
    const tokenForWrite = async (): Promise<string> => {
      if (csrfToken) return csrfToken;
      csrfPromise ??= originalFetch('/api/team/auth/csrf', { credentials: 'same-origin' })
        .then(async (response) => {
          if (!response.ok) throw new Error('CSRF 初始化失败');
          const body = await response.json() as { csrfToken?: string };
          if (!body.csrfToken) throw new Error('CSRF 初始化失败');
          csrfToken = body.csrfToken;
          return csrfToken;
        })
        .finally(() => { csrfPromise = null; });
      return csrfPromise;
    };

    window.fetch = async (input, init) => {
      let request = new Request(input, init);
      const url = new URL(request.url, window.location.origin);
      const method = request.method.toUpperCase();
      const api = url.origin === window.location.origin && url.pathname.startsWith('/api/');
      const session = cache?.generation();
      const navigation = cache?.navigationVersion();
      const revision = cache?.mutationVersion();
      const path = url.pathname;
      if (api && cache?.isBound() && scope) request.headers.set('x-creative-studio-view-scope', scope);
      const activeProject = targetProject?.();
      const explicitProject = /^\/api\/(?:projects|one-click-film)\/([^/]+)/.exec(path)?.[1];
      const projectId = explicitProject ? decodeURIComponent(explicitProject) : activeProject;
      const restore = path === '/api/team/recycle-bin/restore' && method === 'POST'
        ? request.clone().json().catch(() => null) as Promise<{ resourceType?: string; resourceId?: string } | null>
        : undefined;
      const projectRun = method === 'POST' && /^\/api\/projects\/[^/]+\/run$/.test(path)
        ? request.clone().json().catch(() => null) as Promise<{ action?: string } | null>
        : undefined;
      // teamWrite and legacy forms share one token; independently issuing tokens
      // rotates the HttpOnly cookie and invalidates concurrent uploads.
      if (url.origin === window.location.origin && url.pathname === '/api/team/auth/csrf' && method === 'GET') {
        return Response.json({ csrfToken: await tokenForWrite() });
      }
      const needsCsrf = url.origin === window.location.origin
        && url.pathname.startsWith('/api/')
        && !['GET', 'HEAD', 'OPTIONS'].includes(method)
        && url.pathname !== '/api/team/auth/csrf';
      if (needsCsrf && !request.headers.has('x-csrf-token')) request = withTeamCsrf(request, await tokenForWrite());
      const response = await originalFetch(request);
      if (!api || cache?.generation() !== session) return response;
      if (response.status === 401 && !['/api/team/auth/login', '/api/team/auth/session'].includes(path)) {
        csrfToken = null;
        clearWorkbenchImageModels();
        clearSession?.();
        const next = `${window.location.pathname}${window.location.search}`;
        if (window.location.pathname !== '/team/login') window.location.assign(`/team/login?next=${encodeURIComponent(next)}`);
      }
      if (method === 'GET' && [403, 404].includes(response.status) && READS_PROJECT.test(path)
        && projectId && !request.signal.aborted && navigation === cache?.navigationVersion() && revision === cache?.mutationVersion()) {
        rejectProject?.(projectId);
      }
      if (response.ok && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        if (['/api/team/auth/logout', '/api/team/auth/login', '/api/team/auth/change-password'].includes(path)) {
          csrfToken = null;
          clearWorkbenchImageModels();
          clearSession?.();
        } else if (method === 'DELETE' && /^\/api\/projects\/[^/]+$/.test(path) && projectId) {
          cache?.removeProject(projectId);
          refreshCounts?.(true);
        } else if (restore) {
          const target = await restore;
          if (cache?.generation() !== session) return response;
          if (target?.resourceType === 'project' && target.resourceId) cache?.restoreProject(target.resourceId);
          cache?.invalidateBusiness(target?.resourceId);
        } else if (MUTATES_PRODUCTION.test(path)) {
          cache?.invalidateBusiness(projectId);
          const action = projectRun ? (await projectRun)?.action : undefined;
          if (cache?.generation() === session && isProductionSubmission(path, method, action)) {
            refreshCounts?.(true);
          }
        } else if (/^\/api\/team\/errors\/[^/]+\/resolve$/.test(path) || path === '/api/team/tasks/retry') {
          cache?.invalidateBusiness();
          refreshCounts?.(true);
        }
      }
      return response;
    };
    return () => { window.fetch = originalFetch; };
  }, [cache, clearSession, refreshCounts, rejectProject, scope, targetProject]);
  return null;
}
