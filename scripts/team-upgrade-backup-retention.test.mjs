import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { run, retentionPlan } from './team-server/upgrade-backup-retention.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-retention-'));
const day = 86400000;
const now = Date.now();
const hash = data => createHash('sha256').update(data).digest('hex');
const put = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const write = (file, value) => put(file, JSON.stringify(value));
const config = {
  deploymentId: 'test', dataRoot: path.join(root, 'business'), backupRoot: path.join(root, 'bak'),
  deploymentRoot: path.join(root, 'deployment'), archiveVolume: path.join(root, 'vol')
};
const stageList = ['preflight', 'maintenance', 'drain', 'capture', 'stop', 'backup', 'switch', 'start_maintenance', 'migrate', 'self_check', 'resume'];
const home = path.join(config.backupRoot, 'pre-upgrade');
const archive = path.join(config.archiveVolume, 'CreativeStudio-Archive-20261210');
const work = path.join(root, 'work');
const service = path.join(config.deploymentRoot, 'service');
const previous = { releaseId: 'r0', packageSha256: hash('r0') };
const current = { releaseId: 'r4', packageSha256: hash('r4') };
const media = Buffer.from('immutable media');
function snapshot(dir, id, age, pin = null) {
  const key = name => ({ relativePath: name, sha256: hash(media), byteSize: media.length });
  const m = {
    schemaVersion: 1, kind: 'team-full-backup', type: 'pre-upgrade', backupId: id, deploymentId: config.deploymentId,
    dataRootIdentity: hash(path.resolve(config.dataRoot)), createdAt: new Date(now - age * day).toISOString(),
    release: previous, config: { ...key('config/deployment.json'), version: 'v1' }, database: key('data/workbench.db'),
    journal: { evidenceRelativePath: 'evidence/execution-journal.jsonl', sha256: hash(media) }, files: [key('asset.mov')], pin
  };
  for (const name of ['files/asset.mov', m.config.relativePath, m.database.relativePath, m.journal.evidenceRelativePath]) put(path.join(dir, id, name), media);
  const raw = JSON.stringify(m);
  put(path.join(dir, id, 'manifest.json'), raw);
  write(path.join(dir, id, 'success.json'), { type: m.type, backupId: id, status: 'success', manifestSha256: hash(raw), totalBytes: media.length * 4 });
}
try {
  fs.mkdirSync(work);
  write(path.join(config.deploymentRoot, 'config', 'deployment.json'), config);
  write(path.join(service, 'current-release.json'), current);
  const states = [];
  for (let i = 1; i <= 4; i++) {
    const backupId = 'b' + i;
    const state = {
      schemaVersion: 1, deploymentId: 'test', operationId: 'op' + i, status: 'completed', currentStage: 'done', completedStages: stageList,
      updatedAt: new Date(now - (70 - i) * day).toISOString(), fromRelease: previous, toRelease: { releaseId: 'r' + i, packageSha256: hash('r' + i) }, preUpgradeBackupId: backupId
    };
    state.actualRelease = state.toRelease;
    states.push(state); write(path.join(service, state.operationId + '.json'), state);
    snapshot(i === 4 ? archive : home, backupId, 70 - i, {id: 'pin-' + i});
  }
  snapshot(home, 'recent', 29); snapshot(home, 'damaged', 40); snapshot(home, 'failed-release', 40);
  put(path.join(home, 'damaged/files/asset.mov'), 'tampered');
  write(path.join(service, 'failed.json'), { ...states[0], operationId: 'failed', status: 'failed', preUpgradeBackupId: 'failed-release' });
  for (const lock of [path.join(config.backupRoot, 'maintenance-control/global.lock.db'), path.join(config.dataRoot, 'data/team-backup.lock.db')]) {
    fs.mkdirSync(path.dirname(lock), { recursive: true }); new DatabaseSync(lock).close();
  }
  const jobs = new DatabaseSync(path.join(config.backupRoot, 'maintenance-control/jobs.db'));
  jobs.exec('CREATE TABLE maintenance_jobs(deploymentId TEXT,status TEXT)'); jobs.close();
  const p = await run(config, work, false);
  assert.deepEqual(p.latest, ['b4', 'b3', 'b2']);
  assert.deepEqual(p.eligible.sort(), ['b1', 'damaged']);
  assert(fs.existsSync(path.join(home, 'b1')));
  const items = ['b1', 'b2', 'b3', 'b4'].map(id => ({ id, created: now - 30 * day, release: 'r0', packageSha256: previous.packageSha256 }));
  assert.equal(retentionPlan(items, states, current, now).eligible.length, 0);
  assert.throws(() => retentionPlan(items.slice(0, 3), states, current, now), /unavailable/);
  const business = new DatabaseSync(path.join(config.dataRoot,'data','workbench.db'));
  business.exec(`CREATE TABLE team_backup_pins (id,releaseId,configVersion,releasedAt);
    CREATE TABLE team_file_references (resourceType,resourceId,releasedAt)`);
  for (let i=1; i<=4; i++) {
    business.prepare("INSERT INTO team_backup_pins VALUES(?, 'r0', 'v1', NULL)").run('pin-'+i);
    business.prepare("INSERT INTO team_file_references VALUES('backup_pin', ?, NULL)").run('pin-'+i);
  }
  business.close();
  const applied = await run(config, work, true);
  assert.deepEqual(applied.retired, ['b1']);
  assert.deepEqual(applied.failed.map(f => f.id), ['damaged']);
  const pins = new DatabaseSync(path.join(config.dataRoot,'data','workbench.db'),{readOnly:true});
  assert.deepEqual(pins.prepare('SELECT id FROM team_backup_pins WHERE releasedAt IS NOT NULL').all().map(r=>r.id),['pin-1']);
  assert.deepEqual(pins.prepare('SELECT resourceId FROM team_file_references WHERE releasedAt IS NOT NULL').all().map(r=>r.resourceId),['pin-1']);
  pins.close();
  for (const id of ['b2', 'b3', 'damaged', 'recent', 'failed-release']) assert(fs.existsSync(path.join(home, id)));
  assert(fs.existsSync(path.join(archive, 'b4')));
  const retry = await run(config, work, true); assert.deepEqual(retry.retired, []);
  snapshot(home, 'interrupted', 50);
  const old = path.join(home, 'interrupted');
  const intent = {
    deploymentId: 'test', id: 'interrupted', root: home, sha: hash(fs.readFileSync(path.join(old, 'manifest.json'))),
    pin: null, release: 'r0', configVersion: 'v1'
  };
  write(path.join(work, 'interrupted.pending.json'), intent);
  fs.renameSync(old, path.join(home, '.retiring-interrupted'));
  await run(config, work, true);
  assert(!fs.existsSync(path.join(work, 'interrupted.pending.json')));
  assert(!fs.existsSync(path.join(home, '.retiring-interrupted')));
  write(path.join(work, 'interrupted.pending.json'), intent);
  await assert.rejects(run(config, work, true), /proof of atomic retirement/);
  fs.unlinkSync(path.join(work, 'interrupted.pending.json'));
  const active = new DatabaseSync(path.join(config.backupRoot, 'maintenance-control/jobs.db'));
  active.exec("INSERT INTO maintenance_jobs VALUES('test','awaiting_confirmation')"); active.close();
  await assert.rejects(run(config, work, true), /Maintenance job active/);
  write(path.join(config.backupRoot, 'incremental-base.json'), { backupId: 'b2' });
  await assert.rejects(run(config, work, true), /Incremental baseline is protected/);
  await assert.rejects(run(config, work, false), /Incremental baseline is protected/);
  assert(fs.existsSync(path.join(home, 'b2')));
  console.log('Upgrade backup retention passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
