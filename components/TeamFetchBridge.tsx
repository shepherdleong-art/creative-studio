'use client';

import { useEffect } from 'react';
import { useTeamView } from '@/components/team/TeamViewContext';
import { isTeamProductionSubmission, teamSubmissionCommand } from '@/lib/team-production-submission';
import { withTeamCsrf } from '@/lib/team-fetch-client';

let csrfToken: string | null = null;
let csrfPromise: Promise<string> | null = null;

// These collections return an empty list for an authorized project with no children.
const READS_PROJECT = /^\/api\/projects\/([^/]+)(?:\/(?:run|workbench-progress|scene-references|shot-sets))?$/;
const MUTATES_PRODUCTION = /^\/api\/(?:projects(?:\/|$)|jobs(?:\/|$)|shot-sets(?:\/|$)|shots(?:\/|$)|images(?:\/|$)|scene-references(?:\/|$)|video-jobs(?:\/|$)|one-click-film(?:\/|$)|batch-production(?:\/|$)|final-edit-(?:groups|jobs|variants|assets)(?:\/|$)|canvas(?:\/|$)|reassembled-films(?:\/|$))/;
const MUTATES_SESSION_MODELS = /^\/api\/(?:providers(?:\/|$)|team\/(?:channel-health|pools|production-control)(?:\/|$))/;
const MUTATES_VIDEO_PROMPT_TEMPLATES = /^\/api\/video-prompt-templates(?:\/|$)/;
const CHILD_DELETE = /^\/api\/(images|scene-references)\/([^/]+)$/;

export default function TeamFetchBridge() {
  const view = useTeamView();
  const cache = view?.cache;
  const scope = view?.scope;
  const rejectProject = view?.rejectProject;
  const clearSession = view?.clearSession;
  const refreshCounts = view?.refreshCounts;
  const refreshIdentity = view?.refreshIdentity;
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
      if (url.origin === window.location.origin && request.headers.get('rsc') === '1' && cache?.isBound()) {
        request.headers.set('x-creative-studio-route-read', cache.routeStamp());
      }
      if (api && cache?.isBound() && scope) request.headers.set('x-creative-studio-view-scope', scope);
      const removedAsset = method === 'DELETE' ? CHILD_DELETE.exec(path) : null;
      const activeProject = targetProject?.();
      const explicitProject = /^\/api\/(?:projects|one-click-film)\/([^/]+)/.exec(path)?.[1];
      const projectId = explicitProject ? decodeURIComponent(explicitProject) : activeProject;
      const restore = path === '/api/team/recycle-bin/restore' && method === 'POST'
        ? request.clone().json().catch(() => null) as Promise<{ resourceType?: string; resourceId?: string } | null>
        : undefined;
      const commandKey = teamSubmissionCommand(path, method);
      const command = commandKey
        ? request.clone().json().then((body) => typeof body?.[commandKey] === 'string' ? body[commandKey] as string : undefined)
          .catch(() => undefined)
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
      if (response.headers.get('x-creative-studio-view-changed') === '1'
        || (response.status === 403 && path === '/api/team/console/overview')) {
        csrfToken = null;
        refreshIdentity?.();
        return response;
      }
      if (response.status === 401 && !['/api/team/auth/login', '/api/team/auth/session'].includes(path)) {
        csrfToken = null;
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
          clearSession?.();
        } else if (method === 'DELETE' && /^\/api\/projects\/[^/]+$/.test(path) && projectId) {
          cache?.removeProject(projectId);
          refreshCounts?.(true);
        } else if (removedAsset) {
          cache?.removeProjectAsset(removedAsset[1] === 'images' ? 'image' : 'scene_reference', decodeURIComponent(removedAsset[2]), projectId);
        } else if (restore) {
          const target = await restore;
          if (cache?.generation() !== session) return response;
          if (target?.resourceType === 'project' && target.resourceId) cache?.restoreProject(target.resourceId);
          if ((target?.resourceType === 'image' || target?.resourceType === 'scene_reference') && target.resourceId) {
            cache?.restoreProjectAsset(target.resourceType, target.resourceId);
          }
          cache?.invalidateBusiness(target?.resourceType === 'project' ? target.resourceId : undefined);
        } else if (MUTATES_SESSION_MODELS.test(path)) {
          cache?.invalidateModels();
        } else if (MUTATES_VIDEO_PROMPT_TEMPLATES.test(path)) {
          cache?.invalidateVideoPromptTemplates();
        } else if (MUTATES_PRODUCTION.test(path)) {
          cache?.invalidateBusiness(projectId);
          const submitted = isTeamProductionSubmission(path, method, command && await command);
          if (cache?.generation() === session && submitted) {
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
  }, [cache, clearSession, refreshCounts, refreshIdentity, rejectProject, scope, targetProject]);
  return null;
}
