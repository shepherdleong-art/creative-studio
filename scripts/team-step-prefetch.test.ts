import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { TeamViewCache } from '../lib/team-view-cache.ts';
import {
  TEAM_STEP_PREFETCH_START_DELAY_MS,
  TeamStepPrefetchController,
} from '../lib/team-step-prefetch.ts';

interface PendingRequest {
  init: RequestInit;
  release: (response?: Response) => void;
  url: string;
}

const projectId = 'project-a';
const cache = new TeamViewCache('employee-a/session-1');
const idleTasks: Array<() => void> = [];
const requests: PendingRequest[] = [];
let activeRequests = 0;
let maxActiveRequests = 0;
const preloadedSteps: string[] = [];
const storyboardModule = Promise.withResolvers<void>();

function responseFor(url: URL): Response {
  if (url.pathname.endsWith('/shot-sets')) {
    if (url.searchParams.get('include') === 'video-initial') {
      return Response.json({ sets: [], initialSetId: null, initialShots: [], initialVideoJobs: [] });
    }
    return Response.json({ sets: [{ id: 'free-only', kind: 'free' }], initialSetId: null, initialDetail: null });
  }
  if (url.pathname.endsWith('/script-studio/workspace')) {
    return Response.json({ scripts: [], library: null, tasks: [] });
  }
  if (url.pathname.endsWith('/final-edit/context')) {
    return Response.json({
      project: { id: projectId },
      shotSets: [],
      currentShotSetId: 'set-a',
      drafts: [],
      videoAssets: [],
    });
  }
  if (url.pathname.endsWith('/final-edit/groups')) {
    return Response.json({ groups: [], summaries: [] });
  }
  return Response.json({ error: 'unexpected' }, { status: 404 });
}

const controller = new TeamStepPrefetchController({
  projectId,
  cache,
  scheduleIdle: (run) => { idleTasks.push(run); },
  preloadStep: async (step) => {
    preloadedSteps.push(step);
    if (step === 'storyboard') await storyboardModule.promise;
  },
  fetch: async (input, init) => {
    const url = String(input);
    const pending = Promise.withResolvers<Response>();
    requests.push({
      init: init ?? {},
      release: (response) => pending.resolve(response ?? responseFor(new URL(url, 'http://localhost'))),
      url,
    });
    activeRequests += 1;
    maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
    try {
      return await pending.promise;
    } finally {
      activeRequests -= 1;
    }
  },
});

async function waitForRequest(count: number) {
  for (let attempt = 0; attempt < 100 && requests.length < count; attempt += 1) await sleep(2);
  assert.ok(requests.length >= count, `expected at least ${count} prefetch request(s)`);
  return requests[count - 1];
}

async function releaseRequest(index: number) {
  const request = requests[index];
  request.release(responseFor(new URL(request.url, 'http://localhost')));
  await sleep(5);
}

controller.start();
assert.equal(idleTasks.length, 1, 'idle warmup waits for the injected idle window');
idleTasks.shift()!();

const storyboard = await waitForRequest(1);
assert.match(storyboard.url, /\/shot-sets\?include=first-detail$/);
assert.equal(maxActiveRequests, 1, 'idle warmup must keep only one request in flight before hover work');
const hover = controller.prefetch('script', 'hover');
const script = await waitForRequest(2);
assert.match(script.url, /\/script-studio\/workspace$/);
assert.equal(maxActiveRequests, 2, 'prefetch fills up to two in-flight requests');
const videoHover = controller.prefetch('video', 'hover');
assert.equal(requests.length, 2, 'hover work waits for a free prefetch slot');

await releaseRequest(0);
const video = await waitForRequest(3);
assert.match(video.url, /include=video-initial/);
// A completed JSON request releases the HTTP slot while its editor is still loading.
storyboardModule.resolve();
await releaseRequest(1);
const context = await waitForRequest(4);
assert.match(context.url, /\/final-edit\/context\?prefetch=1$/);
await releaseRequest(2);
assert.equal(await videoHover, true);
await releaseRequest(3);
const summary = await waitForRequest(5);
assert.match(summary.url, /\/final-edit\/groups\?shotSetId=set-a&summary=1&prefetch=1$/);
await releaseRequest(4);

assert.equal(requests[0].init.method, 'GET');
assert.equal(script.init.method, 'GET');
assert.deepEqual(requests.slice(0, 2).map((request) => request.init.method), ['GET', 'GET']);
assert.equal(await hover, true);

assert.deepEqual(cache.peek('step:storyboard-initial', projectId), {
  sets: [], initialSetId: null, initialDetail: null,
}, 'a free-only project must render an empty storyboard even before revalidation');
assert.deepEqual(cache.peek('step:storyboard-sets', projectId), []);
assert.ok(cache.peek('step:script-workspace', projectId));
assert.ok(cache.peek('step:video-initial', projectId));
assert.ok(cache.peek('step:mixcut-default', projectId));
assert.ok(cache.peek('step:mixcut-shot-set:set-a', projectId));
assert.ok(cache.peek('step:mixcut-summary:set-a', projectId));
assert.equal(maxActiveRequests, 2);
assert.deepEqual(new Set(preloadedSteps), new Set(['storyboard', 'script', 'video', 'final-edit']));
assert.equal(preloadedSteps.length, 4, 'each step module is preloaded once');
assert.ok(requests.every((request) => request.init.method === 'GET'));
assert.ok(requests.every((request) => !request.url.includes('use-mixcut')));
assert.ok(requests.every((request) => !request.url.includes('/recover')));

const targetCache = new TeamViewCache('employee-a/target');
const targetRequests: string[] = [];
const targetIdleTasks: Array<() => void> = [];
const targetController = new TeamStepPrefetchController({
  projectId: 'project-target',
  cache: targetCache,
  preferredShotSetId: 'set-target',
  scheduleIdle: (run) => { targetIdleTasks.push(run); },
  fetch: async (input) => {
    const url = String(input);
    targetRequests.push(url);
    if (url.includes('/final-edit/context')) {
      return Response.json({
        project: { id: 'project-target' },
        shotSets: [{ id: 'set-target', name: '目标分镜组' }],
        currentShotSetId: 'set-target',
        drafts: [],
        videoAssets: [],
      });
    }
    return responseFor(new URL(url, 'http://localhost'));
  },
});
targetController.start();
targetIdleTasks.shift()!();
for (let attempt = 0; attempt < 100 && !targetCache.peek('step:mixcut-summary:set-target', 'project-target'); attempt += 1) {
  await sleep(2);
}
const targetContextUrl = targetRequests.find((url) => url.includes('/final-edit/context'));
assert.match(
  targetContextUrl ?? '',
  /\/final-edit\/context\?shotSetId=set-target&prefetch=1$/,
  'filmShotSet warmup must scope the context request to that shot set',
);
assert.ok(targetCache.peek('step:mixcut-shot-set:set-target', 'project-target'));
assert.equal(targetCache.peek('step:mixcut-default', 'project-target'), undefined,
  'a shot-set-scoped context must not pollute the default projection');
assert.ok(targetCache.peek('step:mixcut-summary:set-target', 'project-target'));
const requestsBeforeTargetHit = targetRequests.length;
assert.equal(await targetController.prefetch('final-edit', 'hover'), false);
assert.equal(targetRequests.length, requestsBeforeTargetHit, 'target projection cache must prevent duplicate final-edit warmup');
targetController.stop();

const timingCache = new TeamViewCache('employee-a/timing');
const timingRequests: Array<{ at: number; url: string }> = [];
const timingController = new TeamStepPrefetchController({
  projectId: 'project-timing',
  cache: timingCache,
  fetch: async (input) => {
    const url = String(input);
    timingRequests.push({ at: performance.now(), url });
    return responseFor(new URL(url, 'http://localhost'));
  },
});
const timingStartedAt = performance.now();
timingController.start();
await sleep(TEAM_STEP_PREFETCH_START_DELAY_MS + 220);
assert.ok(timingRequests.length >= 2, 'default warmup starts both nearest and next-step reads');
const firstWarmupDelay = timingRequests[0].at - timingStartedAt;
assert.ok(firstWarmupDelay >= 80 && firstWarmupDelay <= 300,
  `default warmup must start within 300ms, actual ${firstWarmupDelay.toFixed(1)}ms`);
timingController.stop();

const cancelledCache = new TeamViewCache('employee-a/session-1');
let cancelRelease!: (response: Response) => void;
const cancelled = new TeamStepPrefetchController({
  projectId: 'project-cancelled',
  cache: cancelledCache,
  fetch: async () => new Promise<Response>((resolve) => { cancelRelease = resolve; }),
});
const cancelledRead = cancelled.prefetch('storyboard', 'hover');
await sleep(5);
cancelled.stop();
cancelRelease(Response.json({ sets: [], initialSetId: null, initialDetail: null }));
assert.equal(await cancelledRead, false);
assert.equal(cancelledCache.peek('step:storyboard-initial', 'project-cancelled'), undefined,
  'a late response cannot populate a stopped project scope');

for (const status of [403, 404]) {
  const deniedCache = new TeamViewCache('employee-a/session-1');
  const denied = new TeamStepPrefetchController({
    projectId: `project-${status}`,
    cache: deniedCache,
    fetch: async () => Response.json({ error: 'denied' }, { status }),
  });
  assert.equal(await denied.prefetch('storyboard', 'hover'), false);
  assert.equal(deniedCache.peek('step:storyboard-initial', `project-${status}`), undefined,
    `${status} must never populate a step projection`);
  assert.equal(await denied.prefetch('script', 'hover'), false, `${status} must stop later warmups`);
}

const sessionCache = new TeamViewCache('employee-a/session-1');
let sessionRelease!: (response: Response) => void;
const sessionScoped = new TeamStepPrefetchController({
  projectId: 'project-session',
  cache: sessionCache,
  fetch: async () => new Promise<Response>((resolve) => { sessionRelease = resolve; }),
});
const sessionRead = sessionScoped.prefetch('storyboard', 'hover');
await sleep(5);
sessionCache.bind('employee-b/session-2');
sessionRelease(Response.json({ sets: [], initialSetId: null, initialDetail: null }));
assert.equal(await sessionRead, false);
assert.equal(sessionCache.peek('step:storyboard-initial', 'project-session'), undefined,
  'an account/session change must discard the in-flight warmup');

controller.stop();
console.log('team-step-prefetch: ordering, hover priority, concurrency, safe reads, denial and cancellation passed');
