import { inspectCompanyProviderRuntime } from '../../company-provider-runtime.ts';
import { dataRoot } from '../../data-root.ts';
import type { ConsoleRuntimeHealth } from '../console-overview.ts';
const UNKNOWN: ConsoleRuntimeHealth = { proxyAvailable: null, cosConfigured: null };
const HEALTH_INTERVAL_MS = 15_000;
const HEALTH_KEY = Symbol.for('creative-studio.team-console-runtime-health');

interface HealthState {
  snapshot: ConsoleRuntimeHealth;
  inFlight?: Promise<ConsoleRuntimeHealth>;
  controller?: AbortController;
  timer?: ReturnType<typeof setInterval>;
  stopped: boolean;
}

function healthState(): HealthState {
  const scope = globalThis as typeof globalThis & { [HEALTH_KEY]?: Map<string, HealthState> };
  const states = scope[HEALTH_KEY] ??= new Map();
  const key = JSON.stringify([process.env.CREATIVE_STUDIO_DEPLOYMENT_ID ?? '', dataRoot()]);
  let state = states.get(key);
  if (!state) {
    state = { snapshot: UNKNOWN, stopped: false };
    states.set(key, state);
  }
  return state;
}

/** Ordinary API and RSC reads share the last completed status and never start a probe. */
export function readConsoleRuntimeHealth(): ConsoleRuntimeHealth {
  return { ...healthState().snapshot };
}

export function refreshConsoleRuntimeHealth(): Promise<ConsoleRuntimeHealth> {
  const state = healthState();
  if (state.stopped) return Promise.resolve(readConsoleRuntimeHealth());
  if (state.inFlight) return state.inFlight;

  const controller = new AbortController();
  state.controller = controller;
  state.inFlight = Promise.resolve()
    .then(async () => {
      if (controller.signal.aborted) return readConsoleRuntimeHealth();
      let next = UNKNOWN;
      try {
        const status = await inspectCompanyProviderRuntime({ root: dataRoot(), signal: controller.signal });
        next = { proxyAvailable: status.proxyAvailable, cosConfigured: status.cosConfigured };
      } catch {
        // An unexpected read error means the latest status could not be determined.
      }
      if (!controller.signal.aborted) state.snapshot = next;
      return { ...state.snapshot };
    })
    .finally(() => {
      state.inFlight = undefined;
      state.controller = undefined;
    });
  return state.inFlight;
}

export function startConsoleRuntimeHealth(): void {
  const state = healthState();
  if (state.timer) return;
  state.stopped = false;
  state.timer = setInterval(() => { void refreshConsoleRuntimeHealth(); }, HEALTH_INTERVAL_MS);
  state.timer.unref();
  void refreshConsoleRuntimeHealth();
}

export async function stopConsoleRuntimeHealth(): Promise<void> {
  const state = healthState();
  state.stopped = true;
  clearInterval(state.timer);
  state.timer = undefined;
  state.controller?.abort();
  await state.inFlight;
}
