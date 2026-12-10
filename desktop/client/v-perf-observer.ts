/** Installed in the trusted top-level document only while the pilot identity is active. */
export function observePilot(active: boolean) {
  type PilotWindow = Window & { stopStudioPerfPilot?: () => void; desktopBridge?: {
    reportClientError(event: { stage: string; phase: string; code: string }): Promise<void>
  } };
  const host = window as PilotWindow;
  host.stopStudioPerfPilot?.();
  if (!active) return;
  const controller = new AbortController();
  const capture = { capture: true, signal: controller.signal };
  const observers: PerformanceObserver[] = [];
  const samples = new Map<string, { count: number; max: number; first: number }>();
  function record(metric: string, duration: number, first = 0) {
    if (document.hidden || duration < 0 || !Number.isFinite(duration)) return;
    const ms = Math.min(600000, Math.round(duration));
    const current = samples.get(metric) ?? { count: 0, max: 0, first: 0 };
    current.count = Math.min(9999, current.count + 1);
    if (ms >= current.max) { current.max = ms; current.first = Math.max(0, Math.min(ms, Math.round(first))); }
    samples.set(metric, current);
  }
  function flush() {
    for (const [metric, row] of samples) {
      const code = [metric, row.count, row.max, row.first].join('_');
      void host.desktopBridge?.reportClientError({ stage: 'client_ui', phase: 'vperf', code }).catch(() => {});
    }
    samples.clear();
  }
  function watch(type: string, visit: (entry: PerformanceEntry) => void) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
    const observer = new PerformanceObserver(list => list.getEntries().forEach(visit));
    observer.observe({ type, buffered: false });
    observers.push(observer);
  }
  watch('resource', entry => {
    const r = entry as PerformanceResourceTiming;
    let url: URL;
    try { url = new URL(r.name); } catch { return; }
    if (url.origin !== location.origin) return;
    let metric: string;
    if (/\/packaging-layout(?:\/|$)/.test(url.pathname)) metric = 'layout';
    else if (/\/packaging-preview(?:\/|$)/.test(url.pathname)) metric = 'preview';
    else if (/\/script-studio\/tasks(?:\/|$)/.test(url.pathname)) metric = 'script';
    else if (/^\/api\/images\//.test(url.pathname)) metric = 'image';
    else if (/^\/api\/(?:projects|shot-sets|final-edit-groups)(?:\/|$)/.test(url.pathname)) metric = 'project';
    else if (url.searchParams.has('_rsc')) metric = 'route';
    else return;
    record(metric, r.duration, r.responseStart ? r.responseStart - r.startTime : 0);
  });
  watch('longtask', e => record('longtask', e.duration));
  let zoomAt: number | null = null;
  let layout: { metric: string; at: number } | null = null;
  document.addEventListener('click', e => {
    if (!(e.target instanceof Element)) return;
    zoomAt = e.target.closest('button[aria-label^="放大预览"]') ? performance.now() : null;
    if (e.target.closest('[aria-label="包装模板"] [role="radio"][aria-checked="false"]')) {
      layout = { metric: 'styleframe', at: performance.now() };
    }
  }, capture);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') zoomAt = null;
    if (e.key === 'Enter' && !e.isComposing && e.target instanceof Element
      && e.target.matches('input[placeholder="留空则该元素不显示"], input[placeholder="卖点文字不能为空"]')) {
      layout = { metric: 'titleframe', at: performance.now() };
    }
  }, capture);
  document.addEventListener('load', e => {
    const el = e.target;
    if (zoomAt !== null && el instanceof HTMLImageElement && el.closest('[role="dialog"], dialog') && el.naturalWidth > 0) {
      const duration = performance.now() - zoomAt;
      if (duration < 60000) record('zoom', duration);
      zoomAt = null;
    }
    if (layout && el instanceof HTMLIFrameElement && el.matches('[title="包装版式编辑"],[title="包装效果叠加层"]')) {
      const duration = performance.now() - layout.at;
      if (duration < 60000) record(layout.metric, duration);
      layout = null;
    }
  }, capture);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { zoomAt = null; layout = null; flush(); }
  }, { signal: controller.signal });
  window.addEventListener('pagehide', flush, { signal: controller.signal });
  const timer = window.setInterval(flush, 60000);
  host.stopStudioPerfPilot = () => {
    clearInterval(timer);
    controller.abort();
    observers.forEach(o => o.disconnect());
    samples.clear();
    delete host.stopStudioPerfPilot;
  };
}
