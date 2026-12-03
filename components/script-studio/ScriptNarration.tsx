'use client';

import { useEffect, useRef, type Ref } from 'react';
import type { TeamViewIdentity } from '@/components/team/TeamViewContext';
import { scheduleTeamStepIdle } from '@/lib/team-step-prefetch';
import type { TeamViewCache } from '@/lib/team-view-cache';

export function ScriptNarration({ text, ref }: { text?: string; ref?: Ref<HTMLPreElement> }) {
  return <pre ref={ref} className="max-h-72 overflow-y-auto whitespace-pre-wrap p-3.5 text-sm leading-7">{text}</pre>;
}

interface CachedWorkspace {
  tasks?: { projectId: string; status: string; inputSnapshot?: { extractOnly?: boolean } }[];
  scripts?: { projectId: string; currentRevisionId: string | null; currentRevision?: { id: string; contentJson: string } | null }[];
}

function firstSavedNarration(workspace: CachedWorkspace, projectId: string) {
  const task = workspace.tasks?.[0];
  const script = workspace.scripts?.[0];
  const revision = script?.currentRevision;
  if (task?.projectId !== projectId || task.status !== 'succeeded' || task.inputSnapshot?.extractOnly
    || script?.projectId !== projectId || !revision?.id || revision.id !== script.currentRevisionId) return;
  const json = revision.contentJson;
  if (typeof json !== 'string' || json.length > 64 * 1024) return;
  try {
    const text: unknown = JSON.parse(json)?.fullScript;
    if (typeof text === 'string' && text.length <= 4096 && text.trim()) return text;
  } catch { /* Old or incomplete revisions can still be opened normally. */ }
}

export function CachedScriptNarrationLayout({ cache, projectId, session, targetProject }: {
  cache: TeamViewCache;
  projectId: string;
  session: TeamViewIdentity;
  targetProject: () => string | undefined;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const { scope, expiresAt } = session;
  useEffect(() => {
    const pre = ref.current!;
    const expires = Date.parse(expiresAt);
    let disposed = false;
    let source: CachedWorkspace | undefined;
    let cancelIdle: (() => void) | undefined;
    const current = () => !disposed && pre.isConnected && cache.matches(scope)
      && Date.now() < expires && targetProject() === projectId && !cache.isRemoved(projectId)
      ? cache.peek<CachedWorkspace>('step:script-workspace', projectId) : undefined;
    const sync = () => {
      const workspace = current();
      if (source === workspace) return;
      cancelIdle?.();
      source = workspace;
      if (!workspace) return;
      const stamp = cache.routeStamp();
      cancelIdle = scheduleTeamStepIdle(() => {
        if (!cache.acceptsRoute(stamp) || current() !== workspace) return;
        const text = firstSavedNarration(workspace, projectId);
        if (!text) return;
        const { fontWeight, fontSize, fontFamily } = getComputedStyle(pre);
        if (!document.fonts.check(`${fontWeight} ${fontSize} ${fontFamily}`, text)) return;
        // Shape the actual lines during this idle callback; retain no copy in the DOM.
        pre.textContent = text;
        try {
          pre.getBoundingClientRect();
        } finally {
          pre.textContent = '';
        }
      });
    };
    const unsubscribe = cache.subscribe(sync);
    sync();
    return () => {
      disposed = true;
      unsubscribe();
      cancelIdle?.();
    };
  }, [cache, expiresAt, projectId, scope, targetProject]);

  // Match the two card borders and p-5/p-4 gutters of the visible result.
  return <div inert aria-hidden="true" style={{
    position: 'absolute', insetInline: 'calc(2.25rem + 2px)', top: 0, height: 0,
    visibility: 'hidden', overflow: 'hidden', contain: 'strict',
  }}>
    <ScriptNarration ref={ref} />
  </div>;
}
