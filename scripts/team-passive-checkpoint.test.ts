import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-passive-checkpoint-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
Object.assign(process.env, { NODE_ENV: 'production' });
const { trackCheckpointWriter, untrackCheckpointWriter, startTeamCheckpoints, stopTeamCheckpoints } =
  await import('../lib/team-service/runtime/checkpoint.ts');
const file = path.join(root, 'data', 'workbench.db');
fs.mkdirSync(path.dirname(file));
const db = new Database(file);
db.pragma('journal_mode=WAL');
db.pragma('synchronous=NORMAL');
db.exec('CREATE TABLE events(id INTEGER PRIMARY KEY, payload BLOB)');
const peer = new Database(file);
peer.pragma('synchronous=NORMAL');
const other = new Database(path.join(root, 'wrong.db'));
other.pragma('journal_mode=WAL');
const reader = new Database(file, { readonly: true, fileMustExist: true });
const threshold = (d: Database.Database) => d.pragma('wal_autocheckpoint', { simple: true });
const frames = () => (db.pragma('wal_checkpoint(NOOP)') as { log: number; checkpointed: number }[])[0];
async function eventually(ready: () => boolean) {
  const end = Date.now() + 8000;
  while (!ready()) {
    assert.ok(Date.now() < end, '后台写回没有在限定时间内完成');
    await sleep(35);
  }
}
const insert = db.prepare('INSERT INTO events(payload) VALUES(randomblob(4096))');
const write = db.transaction((count: number) => {
  for (let i = 0; i < count; i++) insert.run();
});
try {
  const defaults = [db, peer, other].map(threshold);
  trackCheckpointWriter(db);
  trackCheckpointWriter(other);
  assert.equal(threshold(db), defaults[0]);
  startTeamCheckpoints(db);
  startTeamCheckpoints(db);
  await eventually(() => threshold(db) === 8192);
  trackCheckpointWriter(peer);
  assert.equal(threshold(peer), 8192, '另一个路由连接应共享当前实例的写回线程');
  assert.equal(threshold(other), defaults[2], '只管理正式文件的连接');
  assert.equal(db.pragma('synchronous', { simple: true }), 1);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  const count = reader.prepare('SELECT count(*) FROM events').pluck();
  reader.exec('BEGIN');
  assert.equal(count.get(), 0);
  write(360);
  await sleep(450);
  assert.equal(count.get(), 0, '不打断已开始的读取');
  assert.ok(frames().log > frames().checkpointed);
  reader.exec('ROLLBACK');
  await eventually(() => { const v = frames(); return v.log === v.checkpointed; });
  assert.equal(count.get(), 360);
  reader.exec('BEGIN');
  assert.equal(count.get(), 360);
  write(1200);
  await eventually(() => threshold(db) === defaults[0] && threshold(peer) === defaults[1]);
  assert.equal(count.get(), 360, '积压时回退到默认策略也不能打断读者');
  reader.exec('ROLLBACK');
  await eventually(() => threshold(db) === 8192 && threshold(peer) === 8192);
  await eventually(() => { const v = frames(); return v.log === v.checkpointed; });
  assert.equal(count.get(), 1560);
  untrackCheckpointWriter(peer);
  assert.equal(threshold(peer), defaults[1]);
  await stopTeamCheckpoints();
  assert.deepEqual([db, peer, other].map(threshold), defaults);
  write(8);
  startTeamCheckpoints(db);
  await eventually(() => threshold(db) === 8192);
  await eventually(() => { const v = frames(); return v.log === v.checkpointed; });
  await stopTeamCheckpoints();
  assert.equal(threshold(db), defaults[0]);
  assert.equal(count.get(), 1568);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  console.log('PASS: two writers, pinned reader, release and restart, no loss of committed rows');
} finally {
  if (reader.inTransaction) reader.exec('ROLLBACK');
  await stopTeamCheckpoints();
  for (const handle of [db, peer, other, reader]) {
    untrackCheckpointWriter(handle);
    handle.close();
  }
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('team-passive-checkpoint-'));
  fs.rmSync(root, { recursive: true, force: true });
}
