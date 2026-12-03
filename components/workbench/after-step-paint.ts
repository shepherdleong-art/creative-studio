/** Let the cached editor paint before starting background revalidation. */
export function afterStepPaint(run: () => void): () => void {
  let task: number | undefined;
  const frame = window.requestAnimationFrame(() => {
    task = window.setTimeout(run, 0);
  });
  return () => {
    window.cancelAnimationFrame(frame);
    if (task !== undefined) window.clearTimeout(task);
  };
}
