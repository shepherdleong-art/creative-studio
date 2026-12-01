'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { WorkspaceRole } from '@/lib/workspace-navigation';

type WorkbenchSession = { role: WorkspaceRole; scope: string };
const ProjectWorkbenchSession = createContext<WorkbenchSession | null>(null);

export function ProjectWorkbenchSessionProvider({ value, children }: { value: WorkbenchSession; children: ReactNode }) {
  return <ProjectWorkbenchSession.Provider value={value}>{children}</ProjectWorkbenchSession.Provider>;
}

export function useProjectWorkbenchSession() {
  return useContext(ProjectWorkbenchSession);
}
