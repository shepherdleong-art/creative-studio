import assert from 'node:assert/strict';
import { createArrangementLoader } from '../components/batch-production/review/arrangement-loader.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const revisionsFor = (revision: string, plans: readonly string[]) => Object.fromEntries(plans.map(planId => [planId, revision]));
const requests: Array<{ id: string; signal: AbortSignal; resolve(value: string): void }> = [];
const applied: Array<[string, string]> = [];
let active = 0, max = 0;
const loader = createArrangementLoader<string>({
  load(id, signal) {
    active++; max = Math.max(max, active);
    // Deliberately allow late responses after abort to exercise the stale guard.
    return new Promise<string>(resolve => requests.push({ id, signal, resolve })).finally(() => { active--; });
  },
  apply: (id, value) => applied.push([id, value]),
});
const plans = Array.from({ length: 100 }, (_, i) => 'plan-' + i);
loader.update(revisionsFor('A', plans), plans, ['plan-9']);
assert.equal(requests.length, 3);
assert.equal(requests[0].id, 'plan-9');
for (let i = 0; i < 50; i++) loader.update(revisionsFor('A', plans), [...plans], ['plan-9']);
assert.equal(requests.length, 3, 'Unchanged polling must coalesce queued and in-flight detail reads');
requests[0].resolve('first-visible'); await tick();
assert.deepEqual(applied, [['plan-9', 'first-visible']], 'First visible film must not wait for the other 99 films');
let consumed = 1;
while (consumed < 100) {
  const batch = requests.slice(consumed);
  for (const request of batch) request.resolve('cached');
  consumed += batch.length; await tick();
}
assert.equal(max, 3); assert.equal(applied.length, 100);
loader.update(revisionsFor('A', plans), [...plans]); assert.equal(requests.length, 100, 'Polling must reuse complete results');
loader.update(revisionsFor('B', plans), plans);
const stale = requests.slice(100);
loader.update(revisionsFor('A', plans), plans); // A -> B -> A; entry identity must guard old responses.
for (const request of stale) { assert.equal(request.signal.aborted, true); request.resolve('stale-B'); }
await tick();
assert.equal(applied.some(([, value]) => value === 'stale-B'), false);
const old = requests.slice(103);
const edited = loader.refresh(old[0].id);
old[0].resolve('pre-edit'); await tick();
assert.equal(applied.some(([, value]) => value === 'pre-edit'), false);
const fresh = requests.at(-1)!;
assert.equal(fresh.id, old[0].id); fresh.resolve('post-edit');
assert.equal(await edited, 'post-edit');
loader.dispose();
for (const request of requests) request.resolve('after-unmount');
await tick();
assert.equal(applied.some(([, value]) => value === 'after-unmount'), false);
assert.equal(active, 0); assert.ok(max <= 3);
// An edit waits for a fresh view for undo. A concurrent workspace revision must
// hand that waiter to the replacement read rather than resolving it as null.
const reads: Array<(value: string) => void> = [];
const editing = createArrangementLoader<string>({
  concurrency: 1,
  load: () => new Promise<string>(resolve => reads.push(resolve)),
  apply() {},
});
editing.update({ film: 'before-save' }, ['film']);
const afterEdit = editing.refresh('film');
reads[0]('old-background'); await tick();
editing.update({ film: 'after-save' }, ['film']);
reads[1]('superseded-refresh'); await tick();
reads[2]('latest-saved-view');
assert.equal(await afterEdit, 'latest-saved-view', 'Workspace invalidation must preserve the awaited post-edit snapshot for undo');
editing.dispose();

const pausedReads: Array<{ id: string; signal: AbortSignal; resolve: (value: string) => void }> = [];
const appliedWhileVisible: string[] = [];
const paused = createArrangementLoader<string>({
  concurrency: 1,
  load: (id, signal) => new Promise(resolve => pausedReads.push({ id, signal, resolve })),
  apply: (_, value) => { appliedWhileVisible.push(value); },
});
paused.update(revisionsFor('same-revision', ['a', 'b', 'c']), ['a', 'b', 'c']);
pausedReads[0].resolve('already-visible');
await tick();
const pendingEdit = paused.refresh('b');
paused.pause();
assert.equal(pausedReads[1].signal.aborted, true);
pausedReads[1].resolve('response-after-hide');
await tick();
assert.equal(pausedReads.length, 2, 'hidden review must not drain its queued arrangement reads');
assert.deepEqual(appliedWhileVisible, ['already-visible']);
paused.update(revisionsFor('same-revision', ['a', 'b', 'c']), ['a', 'b', 'c']);
assert.equal(pausedReads[2].id, 'b', 'resume should reuse the arrangement that already loaded');
pausedReads[2].resolve('post-edit-view');
assert.equal(await pendingEdit, 'post-edit-view', 'resume should complete an awaited edit refresh');
paused.dispose();

// 09：修订按 planId 比较。编辑 A 只重读 A，B/C 继续复用；
// 连续修订只允许最新响应落地，失败后保留旧值并可重试。
const perPlanReads: Array<{ id: string; revision: string; signal: AbortSignal; resolve(value: string): void; reject(error: Error): void }> = [];
const perPlanApplied: Array<[string, string, string]> = [];
const perPlan = createArrangementLoader<string>({
  retryDelayMs: 0,
  load: (id, signal) => new Promise<string>((resolve, reject) => {
    perPlanReads.push({ id, revision: '', signal, resolve, reject });
  }),
  apply: (id, value, revision) => perPlanApplied.push([id, value, revision]),
});
const perPlanIds = ['a', 'b', 'c'];
perPlan.update(revisionsFor('1', perPlanIds), perPlanIds);
assert.deepEqual(perPlanReads.map(({ id }) => id), perPlanIds, 'initial load reads every plan once');
for (const [index, read] of perPlanReads.entries()) read.resolve(`initial-${index}`);
await tick();
assert.deepEqual(perPlanApplied, [
  ['a', 'initial-0', '1'],
  ['b', 'initial-1', '1'],
  ['c', 'initial-2', '1'],
]);
perPlanApplied.length = 0;

const beforeChanged = perPlanReads.length;
perPlan.update({ a: '2', b: '1', c: '1' }, perPlanIds);
assert.equal(perPlanReads.length, beforeChanged + 1, 'only the changed plan is re-read');
assert.equal(perPlanReads.at(-1)!.id, 'a');
perPlanReads.at(-1)!.resolve('a-v2');
await tick();
assert.deepEqual(perPlanApplied, [['a', 'a-v2', '2']], 'unchanged plans keep their loaded details');

perPlan.update({ a: '3', b: '1', c: '1' }, perPlanIds);
const superseded = perPlanReads.at(-1)!;
perPlan.update({ a: '4', b: '1', c: '1' }, perPlanIds);
const latest = perPlanReads.at(-1)!;
assert.equal(superseded.signal.aborted, true, 'a newer revision aborts the older in-flight read');
superseded.resolve('stale-v3');
latest.resolve('latest-v4');
await tick();
assert.deepEqual(perPlanApplied.at(-1), ['a', 'latest-v4', '4'], 'only the latest legal response is applied');

const removedRefresh = perPlan.refresh('b');
perPlan.update({ a: '4', c: '1' }, ['a', 'c']);
assert.equal(await removedRefresh, null, 'removed plans resolve pending refresh waiters without applying stale data');

const failureReads: Array<{ resolve(value: string): void; reject(error: Error): void }> = [];
const failureApplied: string[] = [];
const failing = createArrangementLoader<string>({
  retryDelayMs: 0,
  load: () => new Promise<string>((resolve, reject) => failureReads.push({ resolve, reject })),
  apply: (_id, value) => failureApplied.push(value),
});
failing.update({ film: '1' }, ['film']);
failureReads[0].reject(new Error('503'));
await tick();
assert.deepEqual(failureApplied, [], 'a failed read never publishes a replacement');
failing.update({ film: '1' }, ['film']);
assert.equal(failureReads.length, 2, 'the same revision can be retried after a failure');
failureReads[1].resolve('recovered');
await tick();
assert.deepEqual(failureApplied, ['recovered']);
failing.dispose();
perPlan.dispose();

console.log('PASS: 100 films, three requests, progressive first film, polling reuse, per-plan revisions, latest-response guard, failure retry, edit race, post-edit waiter and unmount');
