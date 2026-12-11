import assert from 'node:assert/strict';
import { projectListItem } from '../lib/project-list-item.ts';
import { isTeamProductionSubmission, teamSubmissionCommand } from '../lib/team-production-submission.ts';
import { TeamViewCache } from '../lib/team-view-cache.ts';
import { SessionSnapshotCache, TEAM_USAGE_SNAPSHOT_CAPACITY } from '../lib/team-usage-snapshot-cache.ts';

const usageSnapshots = new SessionSnapshotCache<{ label: string }>('admin-a/session-1');
assert.equal(TEAM_USAGE_SNAPSHOT_CAPACITY, 8);
for (let index = 1; index <= TEAM_USAGE_SNAPSHOT_CAPACITY; index++) {
  usageSnapshots.set(`self/month/member-${index}`, { label: String(index) });
}
assert.deepEqual(usageSnapshots.get('self/month/member-1'), { label: '1' });
usageSnapshots.set('team/month', { label: 'team' });
assert.equal(usageSnapshots.get('self/month/member-2'), undefined, 'least recently used query is evicted');
assert.deepEqual(usageSnapshots.get('self/month/member-1'), { label: '1' }, 'reading a snapshot refreshes its recency');
assert.deepEqual(usageSnapshots.get('team/month'), { label: 'team' });
assert.equal(usageSnapshots.bind('admin-a/session-1'), false, 'the same session keeps query snapshots');
assert.ok(usageSnapshots.get('team/month'));
assert.equal(usageSnapshots.bind('admin-b/session-2'), true, 'another session invalidates every usage snapshot');
assert.equal(usageSnapshots.size, 0);

const cache = new TeamViewCache('employee-a/session-1');
for (let index = 1; index <= 9; index++) {
  const id = String(index);
  const read = cache.beginRead('project', id);
  assert.ok(cache.write(read, { name: '项目 ' + id }));
}
assert.equal(cache.peek('project', '1'), undefined, 'the ninth project evicts the least recently visited');
assert.deepEqual(cache.peek('project', '2'), { name: '项目 2' });
cache.visit('2');
assert.ok(cache.write(cache.beginRead('project', '10'), { name: '项目 10' }));
assert.deepEqual(cache.peek('project', '2'), { name: '项目 2' });
assert.equal(cache.peek('project', '3'), undefined);

const listRead = cache.beginRead('projects');
const projectRead = cache.beginRead('project', '9');
const oldHome = cache.beginRead('dashboard');
cache.seed('projects', [{ id: '9' }, { id: '8' }]);
cache.seed('dashboard', { projects: [{ id: '9' }, { id: '8' }] });
cache.removeProject('9');
assert.equal(cache.peek('project', '9'), undefined);
assert.deepEqual(cache.peek('projects'), [{ id: '8' }]);
assert.deepEqual(cache.peek('dashboard'), { projects: [{ id: '8' }] });
assert.equal(cache.isRemoved('9'), true);
assert.equal(cache.write(projectRead, { name: '已删除项目' }), false);
assert.equal(cache.write(listRead, [{ id: '9' }]), false);
assert.equal(cache.write(oldHome, [{ id: '9' }]), false);
assert.equal(projectRead.signal.aborted, true);
assert.equal(cache.write(cache.beginRead('project', '9'), { name: '被撤下项目' }), false);

cache.navigate();
const beforeNavigation = cache.beginRead('project', '8');
cache.navigate();
assert.equal(cache.write(beforeNavigation, { name: '迟到页面' }), false);
const stale = cache.beginRead('project', '8');
const newest = cache.beginRead('project', '8');
assert.equal(cache.write(newest, { name: '新详情' }), true);
assert.equal(cache.write(stale, { name: '旧详情' }), false);
assert.deepEqual(cache.peek('project', '8'), { name: '新详情' });

const fresh = new TeamViewCache('user/session');
assert.equal(fresh.acceptsRoute(undefined), true, 'initial document is an authorized server seed');
fresh.navigate();
const beforeWrite = fresh.routeStamp();
fresh.seed('projects', [{ id: '10' }]);
const active = fresh.beginRead('projects');
fresh.invalidateBusiness('10');
assert.deepEqual(fresh.peek('projects'), [{ id: '10' }], 'an update preserves an authorized warm list');
assert.equal(fresh.accepts(active), false);
assert.equal(fresh.acceptsRoute(beforeWrite), false, 'an RSC response started before a write is stale');
assert.equal(fresh.acceptsRoute(undefined), false, 'a router replay without request evidence is stale');
fresh.navigate();
assert.equal(fresh.acceptsRoute(fresh.routeStamp()), true, 'a subsequent navigation can reuse its new RSC seed');
fresh.removeProject('10');
fresh.seed('projects', [{ id: '10' }, { id: '11' }]);
assert.deepEqual(fresh.peek('projects'), [{ id: '11' }], 'known removed projects cannot return through a list seed');
fresh.publishRoute(beforeWrite, [['projects', [{ id: '10' }]]]);
assert.equal(fresh.isRemoved('10'), true);
fresh.publishRoute(fresh.routeStamp(), [['projects', [{ id: '10' }, { id: '11' }]]]);
assert.deepEqual(fresh.peek('projects'), [{ id: '10' }, { id: '11' }]);
assert.equal(fresh.isRemoved('10'), false, 'a current route can confirm a restore by another session');
fresh.removeProject('10');
assert.ok(fresh.write(fresh.beginRead('dashboard'), { projects: [{ id: '10' }] }));
assert.equal(fresh.isRemoved('10'), false, 'a fresh dashboard GET can confirm a restore');

const adminCache = new TeamViewCache('admin/session');
const adminUsageRead = adminCache.beginRead('admin:usage-summary');
adminCache.navigate();
assert.equal(adminCache.write(adminUsageRead, { summary: 'refreshed' }), true,
  'an admin refresh may populate the window cache after a navigation');
assert.deepEqual(adminCache.peek('admin:usage-summary'), { summary: 'refreshed' });
const staleAdminRead = adminCache.beginRead('admin:usage-summary');
adminCache.bind('admin/another-session');
assert.equal(adminCache.write(staleAdminRead, { summary: 'late' }), false,
  'logout or account switch invalidates an in-flight admin refresh');
assert.equal(adminCache.peek('admin:usage-summary'), undefined);

const previousSession = cache.beginRead('overview');
const snapshots: unknown[] = [];
cache.subscribe(() => snapshots.push(cache.peek('dashboard')));
cache.bind('employee-b/session-2');
assert.equal(cache.write(previousSession, { user: 'employee-a' }), false);
assert.equal(cache.peek('project', '8'), undefined);
assert.equal(cache.isRemoved('9'), false);
assert.deepEqual(snapshots, [undefined], 'binding another session clears every projection before publication');
console.log('team-view-cache: project LRU, navigation, deletion, and session races passed');

const assetSnapshot = { images: [{ id: 'deleted-image' }, { id: 'visible-image' }],
  jobs: [{ inputImageId: 'deleted-image' }, { outputImageId: 'visible-image' }],
  sceneReferences: [{ id: 'linked-reference', imageAssetId: 'deleted-image' }, { id: 'visible-reference' }] };
fresh.seed('project', assetSnapshot, '10');
fresh.seed('project', { images: [{ id: 'other-project-image' }] }, '11');
fresh.removeProjectAsset('image', 'deleted-image', '10');
assert.deepEqual(fresh.peek('project', '10'), { images: [{ id: 'visible-image' }],
  jobs: [{ outputImageId: 'visible-image' }], sceneReferences: [{ id: 'visible-reference' }] });
fresh.seed('project', assetSnapshot, '10');
assert.deepEqual(fresh.peek<typeof assetSnapshot>('project', '10')?.images, [{ id: 'visible-image' }]);
assert.deepEqual(fresh.peek<{ images: { id: string }[] }>('project', '11')?.images, [{ id: 'other-project-image' }]);

const oldModelRead = fresh.beginRead('models');
fresh.seed('model-summary', { total: 1, configured: 1 });
fresh.invalidateBusiness('11');
assert.equal(fresh.accepts(oldModelRead), true, 'unrelated writes retain coalesced model reads');
fresh.invalidateModels();
assert.equal(fresh.peek('model-summary'), undefined);
assert.equal(fresh.write(oldModelRead, []), false, 'previous model options cannot repaint after configuration changes');
assert.equal(fresh.write(fresh.beginRead('models'), [{ id: 'new-model' }]), true);
for (const kind of ['image', 'script', 'video', 'tts']) fresh.seed(`models:${kind}`, [{ id: `${kind}-model` }]);
fresh.seed('video-prompt-templates', [{ id: 'template-a' }]);
fresh.invalidateModels();
for (const kind of ['image', 'script', 'video', 'tts']) {
  assert.equal(fresh.peek(`models:${kind}`), undefined, `${kind} model cache is invalidated by provider/admin changes`);
}
assert.deepEqual(fresh.peek('video-prompt-templates'), [{ id: 'template-a' }], 'model changes do not discard template configuration');
fresh.invalidateVideoPromptTemplates();
assert.equal(fresh.peek('video-prompt-templates'), undefined, 'template writes invalidate the template cache');
fresh.seed('models:script', [{ id: 'script-model' }]);
fresh.seed('video-prompt-templates', [{ id: 'template-b' }]);
fresh.bind('employee-c/session-3');
assert.equal(fresh.peek('models:script'), undefined, 'account switch clears model configuration');
assert.equal(fresh.peek('video-prompt-templates'), undefined, 'account switch clears template configuration');

const configInstance = '00000000-0000-4000-8000-000000000001';
const otherWindow = new TeamViewCache('employee-c/another-window');
assert.equal(otherWindow.observeSessionConfigVersion(`${configInstance}/0/0`), true);
otherWindow.seed('models:video', [{ id: 'video-old' }]);
otherWindow.seed('video-prompt-templates', [{ id: 'template-old' }]);
otherWindow.observeSessionConfigVersion(`${configInstance}/1/0`);
assert.equal(otherWindow.peek('models:video'), undefined, 'a server-side model write invalidates another window');
assert.ok(otherWindow.peek('video-prompt-templates'));
otherWindow.seed('models:video', [{ id: 'video-new' }]);
otherWindow.observeSessionConfigVersion(`${configInstance}/0/0`);
assert.ok(otherWindow.peek('models:video'), 'a slower version response must not invalidate refreshed models');
otherWindow.observeSessionConfigVersion(`${configInstance}/1/1`);
assert.equal(otherWindow.peek('video-prompt-templates'), undefined, 'a server-side template write invalidates another window');
otherWindow.observeSessionConfigVersion('00000000-0000-4000-8000-000000000002/0/0');
assert.equal(otherWindow.peek('models:video'), undefined, 'a server restart requires a fresh configuration');

const apiProject = { id: 'project', name: '产品', model: 'model', status: 'idle', createdAt: '2026-12-01',
  totalJobs: 0, completedJobs: 0, failedJobs: 0, totalUsageCostMicros: 0, prompt: 'raw prompt', other: 'private row column' };
assert.deepEqual(Object.keys(projectListItem(apiProject)).sort(), [
  'completedJobs', 'createdAt', 'failedJobs', 'id', 'lastOpenedAt', 'model', 'name', 'status', 'thumbnailImageUrl',
  'totalJobs', 'totalUsageCostMicros', 'workflowType',
]);

const rework = '/api/final-edit-groups/group/rework/clip';
const duration = '/api/final-edit-groups/group/duration-resolution';
const film = '/api/one-click-film/project/rework';
const packaging = '/api/one-click-film/project/packaging';
assert.equal(teamSubmissionCommand(packaging, 'POST'), 'action');
assert.equal(isTeamProductionSubmission(packaging, 'POST', 'generate-cover'), true);
assert.equal(isTeamProductionSubmission(packaging, 'POST', 'save'), false);
assert.equal(isTeamProductionSubmission('/api/projects/project/script-generation', 'POST'), true);
assert.equal(teamSubmissionCommand(rework, 'POST'), 'type');
assert.equal(teamSubmissionCommand(film, 'POST'), 'action');
assert.equal(teamSubmissionCommand(rework, 'GET'), undefined);
for (const [path, command] of [[rework, 'generate_image'], [rework, 'generate_video'], [duration, 'smart_fit'],
  [duration, 'retry_with_changes'], [duration, 'accept_actual'], [film, 'create'], [film, 'convert-hd']]) {
  assert.equal(isTeamProductionSubmission(path, 'POST', command), true);
}
for (const [path, command] of [[rework, 'adopt'], [film, 'approve-hd'], [film, 'preview'], [film, 'trim']]) {
  assert.equal(isTeamProductionSubmission(path, 'POST', command), false);
}
