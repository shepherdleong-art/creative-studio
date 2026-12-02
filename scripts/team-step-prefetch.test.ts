import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { TeamViewCache } from '../lib/team-view-cache.ts';
import { TeamStepPrefetchController } from '../lib/team-step-prefetch.ts';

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

function responseFor(url: URL): Response {
  if (url.pathname.endsWith('/shot-sets')) {
    if (url.searchParams.get('include') === 'video-initial') {
      return Response.json({ sets: [], initialSetId: null, initialShots: [], initialVideoJobs: [] });
    }
    return Response.json({ sets: [], initialSetId: null, initialDetail: null });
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
  assert.equal(requests.length, count, `expected ${count} prefetch request(s)`);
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

const hover = controller.prefetch('script', 'hover');
await releaseRequest(0);
const script = await waitForRequest(2);
assert.match(script.url, /\/script-studio\/workspace$/);
assert.equal(maxActiveRequests, 1, 'prefetch never exceeds one in-flight request');
assert.equal(requests[0].init.method, 'GET');
assert.equal(script.init.method, 'GET');
assert.deepEqual(requests.slice(0, 2).map((request) => request.init.method), ['GET', 'GET']);
await releaseRequest(1);
assert.equal(await hover, true);

const video = await waitForRequest(3);
assert.match(video.url, /include=video-initial/);
await releaseRequest(2);

const context = await waitForRequest(4);
assert.match(context.url, /\/final-edit\/context\?prefetch=1$/);
await releaseRequest(3);

const summary = await waitForRequest(5);
assert.match(summary.url, /\/final-edit\/groups\?shotSetId=set-a&summary=1&prefetch=1$/);
await releaseRequest(4);

assert.ok(cache.peek('step:storyboard-initial', projectId));
assert.ok(cache.peek('step:script-workspace', projectId));
assert.ok(cache.peek('step:video-initial', projectId));
assert.ok(cache.peek('step:mixcut-default', projectId));
assert.ok(cache.peek('step:mixcut-shot-set:set-a', projectId));
assert.ok(cache.peek('step:mixcut-summary:set-a', projectId));
assert.equal(maxActiveRequests, 1);
assert.ok(requests.every((request) => request.init.method === 'GET'));
assert.ok(requests.every((request) => !request.url.includes('use-mixcut')));
assert.ok(requests.every((request) => !request.url.includes('/recover')));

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
