/** A decode/publication belongs to its live readers, never its first caller. */
export interface SharedPreviewJob<T> {
  controller: AbortController;
  promise: Promise<T>;
  consumers: number;
}

export interface PreviewJobLifecycle {
  generation: number;
  operations: Set<Promise<unknown>>;
  draining?: Promise<void>;
}

export function createPreviewJobLifecycle(): PreviewJobLifecycle {
  return { generation: 0, operations: new Set() };
}

/** Include pre-join cache/source reads in shutdown, and fence old pending callers. */
export async function runPreviewOperation<T>(
  lifecycle: PreviewJobLifecycle,
  work: (assertActive: () => void) => Promise<T>,
): Promise<T> {
  const generation = lifecycle.generation;
  const assertActive = () => {
    if (lifecycle.draining || lifecycle.generation !== generation) {
      throw new DOMException('预览任务已停止', 'AbortError');
    }
  };
  assertActive();
  const operation = work(assertActive);
  lifecycle.operations.add(operation);
  try {
    const result = await operation;
    assertActive();
    return result;
  } finally {
    lifecycle.operations.delete(operation);
  }
}

export function stopPreviewJobs(
  lifecycle: PreviewJobLifecycle,
  jobs: Iterable<SharedPreviewJob<unknown>>,
): Promise<void> {
  if (lifecycle.draining) return lifecycle.draining;
  lifecycle.generation += 1;
  const current = [...jobs];
  for (const job of current) job.controller.abort();
  const drain = Promise.allSettled([
    ...current.map(job => job.promise), ...lifecycle.operations,
  ]).then(() => undefined).finally(() => {
    if (lifecycle.draining === drain) lifecycle.draining = undefined;
  });
  lifecycle.draining = drain;
  return drain;
}

// Public adapters do source verification before joining a derived media job,
// and reverify it after that job exits. Both media shutdown entry points own
// these complete calls, including foreground readers that never joined a job.
const sourceOperationsKey = Symbol.for('creative-studio.preview-source-operations');
const sourceGlobals = globalThis as Record<PropertyKey, unknown>;
const sourceOperations = (sourceGlobals[sourceOperationsKey] ??= {
  lifecycle: createPreviewJobLifecycle(), jobs: new Set<SharedPreviewJob<unknown>>(),
}) as { lifecycle: PreviewJobLifecycle; jobs: Set<SharedPreviewJob<unknown>> };

export function runPreviewSourceOperation<T>(
  work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  return runPreviewOperation(sourceOperations.lifecycle, async (assertActive) => {
    const controller = new AbortController();
    const ownedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const promise = Promise.resolve().then(() => { ownedSignal.throwIfAborted(); return work(ownedSignal); });
    const job: SharedPreviewJob<T> = { controller, promise, consumers: 1 };
    sourceOperations.jobs.add(job);
    try {
      const result = await promise;
      ownedSignal.throwIfAborted();
      assertActive();
      return result;
    } finally {
      sourceOperations.jobs.delete(job);
    }
  });
}

export function stopPreviewSourceOperations(): Promise<void> {
  return stopPreviewJobs(sourceOperations.lifecycle, sourceOperations.jobs);
}

export async function waitForPreviewJob<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

export async function consumePreviewJob<T>(job: SharedPreviewJob<T>, signal?: AbortSignal): Promise<T> {
  job.consumers += 1;
  try {
    return await waitForPreviewJob(job.promise, signal);
  } finally {
    job.consumers -= 1;
    if (job.consumers === 0 && signal?.aborted) {
      job.controller.abort();
      // The last reader drains real decoding, fd I/O and staging cleanup.
      await job.promise.catch(() => undefined);
    }
  }
}
