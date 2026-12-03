import { randomUUID } from 'node:crypto';
import type { TeamSessionConfigKind } from '../team-session-config.ts';

const key = Symbol.for('creative-studio.team-session-config-version');
const globals = globalThis as Record<symbol, { instance: string; models: number; templates: number } | undefined>;
const state = globals[key] ??= { instance: randomUUID(), models: 0, templates: 0 };

export function readTeamSessionConfigVersion(): string {
  return `${state.instance}/${state.models}/${state.templates}`;
}

export function bumpTeamSessionConfigVersion(kind: TeamSessionConfigKind): string {
  state[kind]++;
  return readTeamSessionConfigVersion();
}
