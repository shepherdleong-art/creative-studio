import assert from 'node:assert/strict';
import { loadPreparationProgressively } from '../components/batch-production/preparation-load.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

{
  const readiness = deferred<{ available: boolean; message?: string }>();
  const preparation = deferred<string>();
  const batches = deferred<string[]>();
  const scripts = deferred<string[]>();
  const tts = deferred<string[]>();
  const events: string[] = [];
  const running = loadPreparationProgressively({
    loadReadiness: () => readiness.promise,
    loadPreparation: () => preparation.promise,
    loadBatches: () => batches.promise,
    loadScriptModels: () => scripts.promise,
    loadTtsModels: () => tts.promise,
    onReadinessError: () => events.push('readiness-error'),
    onPreparation: value => events.push(`prepare:${value}`),
    onPreparationError: () => events.push('prepare-error'),
    onBatches: value => events.push(`batches:${value.join(',')}`),
    onBatchesError: () => events.push('batches-error'),
    onScriptModels: value => events.push(`scripts:${value.join(',')}`),
    onTtsModels: value => events.push(`tts:${value.join(',')}`),
    onModelsError: (kind) => events.push(`${kind}-error`),
  });

  readiness.resolve({ available: true });
  await tick();
  preparation.resolve('ready');
  await tick();
  assert.deepEqual(events, ['prepare:ready'], '素材就绪后立即展示，不等待批次或模型');

  batches.resolve(['b1']);
  scripts.resolve(['vision']);
  await tick();
  assert.deepEqual(events.slice(1), ['batches:b1', 'scripts:vision'], '非关键读取各自落地');

  tts.reject(new Error('tts down'));
  await tick();
  assert.deepEqual(events.slice(3), ['tts-error'], '单个模型接口失败只提示，不撤销准备区');
  await running;
}

{
  const readiness = deferred<{ available: boolean; message?: string }>();
  let preparationStarted = false;
  const events: string[] = [];
  const running = loadPreparationProgressively({
    loadReadiness: () => readiness.promise,
    loadPreparation: () => { preparationStarted = true; return Promise.resolve('prepare'); },
    loadBatches: () => Promise.resolve([]),
    loadScriptModels: () => Promise.resolve([]),
    loadTtsModels: () => Promise.resolve([]),
    onReadinessError: error => events.push(error instanceof Error ? error.message : 'error'),
    onPreparation: () => events.push('prepare'),
    onPreparationError: () => events.push('prepare-error'),
    onBatches: () => events.push('batches'),
    onBatchesError: () => events.push('batches-error'),
    onScriptModels: () => events.push('scripts'),
    onTtsModels: () => events.push('tts'),
    onModelsError: kind => events.push(`${kind}-error`),
  });
  readiness.resolve({ available: false, message: '批量功能未就绪' });
  await running;
  assert.deepEqual(events, ['批量功能未就绪'], 'readiness 失败时不发起其他读取');
  assert.equal(preparationStarted, false);
}

{
  const controller = new AbortController();
  const readiness = deferred<{ available: boolean }>();
  const preparation = deferred<string>();
  const events: string[] = [];
  const running = loadPreparationProgressively({
    signal: controller.signal,
    loadReadiness: () => readiness.promise,
    loadPreparation: () => preparation.promise,
    loadBatches: () => new Promise<string[]>(() => undefined),
    loadScriptModels: () => new Promise<string[]>(() => undefined),
    loadTtsModels: () => new Promise<string[]>(() => undefined),
    onReadinessError: () => events.push('readiness-error'),
    onPreparation: value => events.push(value),
    onPreparationError: () => events.push('prepare-error'),
    onBatches: () => events.push('batches'),
    onBatchesError: () => events.push('batches-error'),
    onScriptModels: () => events.push('scripts'),
    onTtsModels: () => events.push('tts'),
    onModelsError: kind => events.push(`${kind}-error`),
  });
  readiness.resolve({ available: true });
  await tick();
  controller.abort();
  preparation.resolve('stale');
  await running;
  assert.deepEqual(events, [], '切项目/卸载后到达的旧响应不得落地');
}

console.log('batch preparation progressive loading tests passed');
