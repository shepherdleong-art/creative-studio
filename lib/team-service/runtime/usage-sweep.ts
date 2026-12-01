import path from 'node:path';
import type Database from 'better-sqlite3';
import { dataRoot } from '../../data-root.ts';
import { replayTeamUsageEvidence, type UsageDrainResult } from '../../usage-ledger.ts';
import { getTeamRuntimeState } from './state.ts';

const USAGE_SWEEP_INTERVAL_MS = 5 * 60_000;
const SWEEPS_KEY = Symbol.for('creative-studio.team-usage-sweeps');

interface SweepState {
  stopped: boolean;
  controller?: AbortController;
  pending?: Promise<UsageDrainResult>;
  timer?: ReturnType<typeof setInterval>;
}

function sweepState(db?: Database.Database): SweepState {
  // Next instrumentation and route bundles can own different connections to the same data root.
  const scope = globalThis as typeof globalThis & { [SWEEPS_KEY]?: Map<string | Database.Database, SweepState> };
  const sweeps = scope[SWEEPS_KEY] ??= new Map();
  const key = db?.memory ? db : db?.name ?? path.join(dataRoot(), 'data', 'workbench.db');
  let state = sweeps.get(key);
  if (!state) {
    state = { stopped: false };
    sweeps.set(key, state);
  }
  return state;
}

export function runTeamUsageSweep(db: Database.Database): Promise<UsageDrainResult> {
  const state = sweepState(db);
  if (state.stopped || !getTeamRuntimeState().ready) {
    return Promise.resolve({ ok: true, recorded: 0, uncertain: 0, failed: 0 });
  }
  if (state.pending) return state.pending;

  const controller = new AbortController();
  state.controller = controller;
  state.pending = replayTeamUsageEvidence(db, controller.signal).finally(() => {
    state.pending = undefined;
    state.controller = undefined;
  });
  return state.pending;
}

export function startTeamUsageSweep(db: Database.Database): void {
  const state = sweepState(db);
  if (state.timer) return;
  state.stopped = false;
  state.timer = setInterval(() => { void runTeamUsageSweep(db); }, USAGE_SWEEP_INTERVAL_MS);
  state.timer.unref();
  void runTeamUsageSweep(db);
}

export async function stopTeamUsageSweep(db?: Database.Database): Promise<void> {
  const state = sweepState(db);
  state.stopped = true;
  clearInterval(state.timer);
  state.timer = undefined;
  state.controller?.abort();
  await state.pending;
}
