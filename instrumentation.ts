const SHUTDOWN_TIMEOUT_MS = 15_000;
let processShutdownHandlersRegistered = false;

type GracefulShutdown = (opts: { timeoutMs: number }) => Promise<unknown>;
type ProcessSignalHost = {
  once(event: 'SIGTERM' | 'SIGINT', listener: () => void): void;
  exit(code?: number): never;
};

function registerProcessShutdownHandlers(gracefulShutdown: GracefulShutdown): void {
  if (processShutdownHandlersRegistered) return;
  processShutdownHandlersRegistered = true;
  const runtimeProcess = (globalThis as typeof globalThis & { process?: ProcessSignalHost }).process;
  if (!runtimeProcess) return;

  const handleSignal = () => {
    void gracefulShutdown({ timeoutMs: SHUTDOWN_TIMEOUT_MS }).then(
      () => runtimeProcess.exit(0),
      () => runtimeProcess.exit(0),
    );
  };
  runtimeProcess.once('SIGTERM', handleSignal);
  runtimeProcess.once('SIGINT', handleSignal);
}

/** Next.js Node 运行时启动后恢复批量调度;Edge/浏览器运行时不得加载本地 SQLite。 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server') {
    registerProcessShutdownHandlers(async (opts) => {
      const { gracefulShutdown } = await import('./lib/shutdown');
      return gracefulShutdown(opts);
    });
    const { startTeamServiceRuntime } = await import('./lib/team-service/runtime/index.ts');
    await startTeamServiceRuntime();
    // Pay the one-time route-module load before readiness instead of on the
    // first employee document after a service restart.
    try {
      await import('./app/layout.tsx');
      await import('./app/(workspace)/layout.tsx');
      await import('./app/(workspace)/projects/[id]/page.tsx');
      await import('./components/workbench/ProjectDetailPage.tsx');
    } catch {
      // Route warming is best-effort; do not gate service readiness on it.
    }
    return;
  }
  const { gracefulShutdown } = await import('./lib/shutdown');
  registerProcessShutdownHandlers(gracefulShutdown);
  try {
    const [{ getDb }, { reconcileUsageLedger }] = await Promise.all([
      import('./lib/db'),
      import('./lib/usage-ledger'),
    ]);
    const db = getDb();
    const { upgradeFinalEditSchema } = await import('./lib/final-edit/schema');
    const readiness = await upgradeFinalEditSchema(db);
    if (!readiness.available) console.warn('[final-edit]', readiness.message);
    reconcileUsageLedger(db);
  } catch {
    // Usage accounting is deliberately best-effort at startup; it must never
    // prevent the existing batch scheduler from recovering its work.
    console.error('[usage-ledger] startup reconciliation skipped');
  }
  const { startBatchSchedulerAfterReadiness } = await import('./lib/batch-production/bootstrap');
  void startBatchSchedulerAfterReadiness();
  const { startScriptStudioSchedulerAfterReadiness } = await import('./lib/script-studio/bootstrap');
  void startScriptStudioSchedulerAfterReadiness();
  // 创作画布：开关关闭时这里立即返回，不创建画布表、不启动画布 worker。
  const { startCanvasAfterReadiness } = await import('./lib/creative-canvas/bootstrap');
  void startCanvasAfterReadiness();
  const { startFilmCoverGenerationAfterReadiness } = await import('./lib/one-click-film/cover-generation-worker');
  void startFilmCoverGenerationAfterReadiness();
}
