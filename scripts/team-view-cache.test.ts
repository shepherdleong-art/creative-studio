import assert from 'node:assert/strict';
import { TeamViewCache } from '../lib/team-view-cache.ts';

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

const previousSession = cache.beginRead('overview');
const snapshots: unknown[] = [];
cache.subscribe(() => snapshots.push(cache.peek('dashboard')));
cache.bind('employee-b/session-2');
assert.equal(cache.write(previousSession, { user: 'employee-a' }), false);
assert.equal(cache.peek('project', '8'), undefined);
assert.equal(cache.isRemoved('9'), false);
assert.deepEqual(snapshots, [undefined], 'binding another session clears every projection before publication');
console.log('team-view-cache: project LRU, navigation, deletion, and session races passed');
