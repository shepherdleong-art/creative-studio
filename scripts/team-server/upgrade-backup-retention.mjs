import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const DAY = 86400000;
const here = path.dirname(fileURLToPath(import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const safeId = id => typeof id === 'string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(id) && !id.includes('..');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const children = dir => fs.readdirSync(dir, { withFileTypes: true });
const stages = ['preflight', 'maintenance', 'drain', 'capture', 'stop', 'backup', 'switch', 'start_maintenance', 'migrate', 'self_check', 'resume'];

function exactPath(file) {
  assert.equal(fs.realpathSync.native(file).toLowerCase(), path.resolve(file).toLowerCase(), 'Unexpected redirected path');
  for (let p = path.resolve(file); ; p = path.dirname(p)) {
    assert(!fs.lstatSync(p).isSymbolicLink(), 'Unexpected linked path');
    if (path.dirname(p) === p) return;
  }
}

function checkChild(root, id) {
  assert(safeId(id), 'Invalid backup ID');
  const child = path.resolve(root, id);
  assert.equal(path.dirname(child), path.resolve(root));
  return child;
}

function regular(file) {
  exactPath(file);
  assert(fs.lstatSync(file).isFile(), 'Expected regular file');
}

async function fileHash(file) {
  const sum = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) sum.update(bytes);
  return sum.digest('hex');
}

function roots(config) {
  const result = [path.join(config.backupRoot, 'pre-upgrade')];
  if (config.archiveVolume) {
    for (const e of children(config.archiveVolume)) {
      let dir;
      if (/^CreativeStudio-Archive-\d{8}(?:-[a-z\d-]+)?$/i.test(e.name)) dir = path.join(config.archiveVolume, e.name);
      if (/^CreativeStudio-UpgradeBackups-\d{8}-[a-z\d-]+$/i.test(e.name)) dir = path.join(config.archiveVolume, e.name, 'pre-upgrade');
      if (dir) { exactPath(dir); result.push(dir); }
    }
  }
  for (const dir of result) exactPath(dir);
  return result;
}

function readBackup(root, id, config) {
  const dir = checkChild(root, id);
  const manifestFile = path.join(dir, 'manifest.json');
  const successFile = path.join(dir, 'success.json');
  regular(manifestFile); regular(successFile);
  const raw = fs.readFileSync(manifestFile);
  const m = JSON.parse(raw);
  const s = json(successFile);
  assert(m.schemaVersion === 1 && m.kind === 'team-full-backup' && m.type === 'pre-upgrade' && s.type === m.type);
  assert(m.backupId === id && s.backupId === id && s.status === 'success' && m.deploymentId === config.deploymentId);
  assert.equal(s.manifestSha256, hash(raw));
  assert.equal(m.dataRootIdentity, hash(path.resolve(config.dataRoot)));
  assert(Number.isFinite(Date.parse(m.createdAt)) && safeId(m.release.releaseId) && digest(m.release.packageSha256));
  return { m, sha: s.manifestSha256, dir, root, id, pin: m.pin?.id ?? null, created: Date.parse(m.createdAt), bytes: s.totalBytes };
}

function releaseStates(config) {
  const states = new Map();
  const locations = [path.join(config.deploymentRoot, 'service'), path.join(config.backupRoot, 'maintenance-control', 'release-state', config.deploymentId)];
  for (const dir of locations) {
    if (!fs.existsSync(dir)) continue;
    exactPath(dir);
    for (const e of children(dir).filter(e => e.name.endsWith('.json'))) {
      const file = path.join(dir, e.name);
      regular(file);
      const s = json(file);
      if (!s.operationId || !(s.fromRelease || s.toRelease || s.preUpgradeBackupId)) continue;
      if (s.deploymentId !== config.deploymentId) continue;
      assert(safeId(s.operationId) && Number.isFinite(Date.parse(s.updatedAt)), 'Invalid release state');
      const old = states.get(s.operationId);
      if (old && JSON.stringify(old) !== JSON.stringify(s)) throw Error('Conflicting release records: ' + s.operationId);
      states.set(s.operationId, s);
    }
  }
  return [...states.values()];
}

export function retentionPlan(items, states, current, now) {
  const completed = states.filter(s => s.status === 'completed' && s.preUpgradeBackupId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const protectedIds = new Set(states.filter(s => s.status !== 'completed').map(s => s.preUpgradeBackupId));
  const latest = [];
  for (const s of completed) {
    if (latest.includes(s.preUpgradeBackupId)) continue;
    assert(s.currentStage === 'done' && s.actualRelease?.packageSha256 === s.toRelease.packageSha256 &&
      stages.every(stage => s.completedStages.includes(stage)), 'Incomplete successful release');
    const item = items.find(x => x.id === s.preUpgradeBackupId && x.release === s.fromRelease.releaseId && x.packageSha256 === s.fromRelease.packageSha256);
    assert(item, 'Protected rollback point unavailable: ' + s.preUpgradeBackupId);
    latest.push(item.id); protectedIds.add(item.id);
    if (latest.length === 3) break;
  }
  assert(latest.length > 0 && states.some(s => s.status === 'completed' && s.toRelease.releaseId === current.releaseId &&
    s.toRelease.packageSha256 === current.packageSha256), 'Current release history unavailable');
  for (const s of completed.filter(s => s.toRelease.releaseId === current.releaseId)) protectedIds.add(s.preUpgradeBackupId);
  const eligible = items.filter(item => item.created < now - 30 * DAY && !protectedIds.has(item.id));
  return { latest, eligible };
}

function inspect(config) {
  const all = [];
  const exceptions = [];
  const sourceRoots = roots(config);
  for (const root of sourceRoots) {
    for (const entry of children(root)) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      try {
        const { m, ...item } = readBackup(root, entry.name, config);
        all.push({ ...item, release: m.release.releaseId, packageSha256: m.release.packageSha256 });
      } catch { exceptions.push(entry.name); }
    }
  }
  const states = releaseStates(config);
  const current = json(path.join(config.deploymentRoot, 'service', 'current-release.json'));
  const plan = retentionPlan(all, states, current, Date.now());
  const eligible = plan.eligible.filter(item => !exceptions.includes(item.id) &&
    all.filter(x => x.id === item.id || (item.pin && x.pin === item.pin)).length === 1);
  return { all, exceptions, sourceRoots, latest: plan.latest, eligible };
}

function manifestFiles(m) {
  const expected = new Map();
  for (const item of [m.database, m.config, { relativePath: m.journal.evidenceRelativePath, sha256: m.journal.sha256 }, ...m.files.map(f => ({ ...f, relativePath: 'files/' + f.relativePath }))]) {
    const rel = item.relativePath;
    assert(typeof rel === 'string' && rel.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part)));
    assert(digest(item.sha256) && !expected.has(rel));
    expected.set(rel, item);
  }
  assert(m.database.relativePath === 'data/workbench.db' && m.config.relativePath === 'config/deployment.json' && m.journal.evidenceRelativePath === 'evidence/execution-journal.jsonl');
  return expected;
}

async function verifyCandidate(record) {
  const expected = manifestFiles(record.m);
  const stack = [record.dir];
  while (stack.length) {
    const parent = stack.pop();
    for (const entry of children(parent)) {
      const file = path.join(parent, entry.name);
      assert(!entry.isSymbolicLink(), 'Linked backup entry');
      if (entry.isDirectory()) { stack.push(file); continue; }
      assert(entry.isFile());
      const relative = path.relative(record.dir, file).split(path.sep).join('/');
      if (['success.json', 'manifest.json'].includes(relative)) continue;
      if (relative === 'data/workbench.db-shm' || (relative === 'data/workbench.db-wal' && fs.statSync(file).size === 0)) continue;
      const item = expected.get(relative);
      assert(item, 'Untracked backup file');
      if (item.byteSize !== undefined) assert.equal(fs.statSync(file).size, item.byteSize);
      assert.equal(await fileHash(file), item.sha256, 'Backup content mismatch');
      expected.delete(relative);
    }
  }
  assert.equal(expected.size, 0, 'Missing backup file');
}

function readonly(file) { regular(file); return new DatabaseSync(file, { readOnly: true }); }

function checkIdle(config) {
  const deployment = json(path.join(config.deploymentRoot, 'config', 'deployment.json'));
  for (const key of ['deploymentId', 'dataRoot', 'backupRoot', 'deploymentRoot']) assert.equal(deployment[key], config[key], 'Deployment identity changed');
  assert(!fs.existsSync(path.join(config.dataRoot, 'storage', 'maintenance', 'restore-hold.json')), 'Restore hold');
  assert(!releaseStates(config).some(s => s.status === 'running' || s.status === 'restore_hold'), 'Release operation active');
  const db = readonly(path.join(config.backupRoot, 'maintenance-control', 'jobs.db'));
  try {
    assert(!db.prepare("SELECT 1 FROM maintenance_jobs WHERE deploymentId=? AND status IN ('queued','running','awaiting_confirmation','needs_review') LIMIT 1").get(config.deploymentId), 'Maintenance job active');
  } finally { db.close(); }
}

function releasePin(config, record, apply) {
  if (!record.pin) return;
  const file = path.join(config.dataRoot, 'data', 'workbench.db');
  regular(file);
  const db = new DatabaseSync(file, { readOnly: !apply });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (apply) db.exec('BEGIN IMMEDIATE');
    const pin = db.prepare('SELECT releaseId,configVersion,releasedAt FROM team_backup_pins WHERE id=?').get(record.pin);
    assert(pin && pin.releaseId === record.release && pin.configVersion === record.configVersion, 'Backup pin identity mismatch');
    if (apply && !pin.releasedAt) {
      const at = new Date().toISOString();
      db.prepare('UPDATE team_backup_pins SET releasedAt=? WHERE id=? AND releasedAt IS NULL').run(at, record.pin);
      db.prepare("UPDATE team_file_references SET releasedAt=? WHERE resourceType='backup_pin' AND resourceId=? AND releasedAt IS NULL").run(at, record.pin);
    }
    if (apply) db.exec('COMMIT');
  } finally { db.close(); }
}

function writeIntent(work, record) {
  const intent = path.join(work, record.id + '.pending.json');
  const temp = intent + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(record), { flush: true });
  fs.renameSync(temp, intent);
}

async function finish(config, work, record) {
  assert(roots(config).includes(record.root) && safeId(record.id) && digest(record.sha) && record.deploymentId === config.deploymentId);
  const source = checkChild(record.root, record.id);
  const detached = path.join(record.root, '.retiring-' + record.id);
  assert(!fs.existsSync(source), 'Original backup still published');
  exactPath(record.root);
  if (fs.existsSync(detached)) {
    exactPath(detached);
    const manifestFile = path.join(detached, 'manifest.json');
    if (!record.detached || fs.existsSync(manifestFile)) {
      assert.equal(await fileHash(manifestFile), record.sha);
    }
    if (record.detached !== true) {
      record.detached = true;
      writeIntent(work, record);
    }
    fs.rmSync(detached, { recursive: true, maxRetries: 3 });
  }
  assert(record.detached === true, 'Missing proof of atomic retirement');
  releasePin(config, record, true);
  fs.appendFileSync(path.join(work, 'retired.jsonl'), JSON.stringify({ ...record, finished: new Date().toISOString() }) + '\n');
  fs.unlinkSync(path.join(work, record.id + '.pending.json'));
}

export async function run(config, work, apply) {
  // This is the legacy full-backup rotator. A bound baseline is never age-eligible.
  assert(!fs.existsSync(path.join(config.backupRoot, 'incremental-base.json')),
    'Incremental baseline is protected; disable the legacy upgrade retention task');
  const locks = [];
  try {
    if (apply) {
      for (const file of [path.join(config.backupRoot, 'maintenance-control', 'global.lock.db'), path.join(config.dataRoot, 'data', 'team-backup.lock.db')]) {
        regular(file);
        const lock = new DatabaseSync(file);
        locks.push(lock);
        lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      }
      checkIdle(config);
    }
    const plan = inspect(config);
    const summary = { at: new Date().toISOString(), latest: plan.latest, scanned: plan.all.length,
      exceptions: plan.exceptions, eligible: plan.eligible.map(x => x.id), retired: [], failed: [] };
    if (!apply) return summary;
    for (const e of children(work).filter(e => e.name.endsWith('.pending.json'))) {
      const file = path.join(work, e.name);
      regular(file);
      const r = json(file);
      assert(e.name === r.id + '.pending.json' && plan.sourceRoots.includes(r.root) && safeId(r.id));
      if (!fs.existsSync(checkChild(r.root, r.id))) await finish(config, work, r);
      else { assert(!fs.existsSync(path.join(r.root, '.retiring-' + r.id))); fs.unlinkSync(file); }
    }
    for (const item of plan.eligible) {
      try {
        checkIdle(config);
        const current = readBackup(item.root, item.id, config);
        assert.equal(current.sha, item.sha);
        await verifyCandidate(current);
        const fresh = readBackup(item.root, item.id, config);
        assert.equal(fresh.sha, item.sha);
        // Direct release tooling also persists its state outside the maintenance worker.
        const livePlan = retentionPlan(plan.all, releaseStates(config), json(path.join(config.deploymentRoot, 'service', 'current-release.json')), Date.now());
        assert(livePlan.eligible.includes(item), 'Rollback point now protected');
        checkIdle(config);
        const record = { deploymentId: config.deploymentId, id: item.id, root: item.root, sha: item.sha, pin: item.pin, release: item.release, configVersion: fresh.m.config.version };
        releasePin(config, record, false);
        const detached = path.join(item.root, '.retiring-' + item.id);
        assert(!fs.existsSync(detached));
        writeIntent(work, record);
        exactPath(current.dir);
        fs.renameSync(current.dir, detached);
        await finish(config, work, record);
        summary.retired.push(item.id);
      } catch (error) { summary.failed.push({ id: item.id, reason: error.message.slice(0, 200) }); }
    }
    return summary;
  } finally { for (const lock of locks.reverse()) lock.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = json(path.join(here, 'policy.json'));
  const apply = process.argv[2] === '--apply';
  assert(process.argv.length === 3 && (apply || process.argv[2] === '--preview'));
  let result;
  try {
    result = await run(config, here, apply);
    if (result.failed.length || result.exceptions.length) process.exitCode = 1;
  } catch (error) {
    result = { at: new Date().toISOString(), error: error.message };
    process.exitCode = 1;
  }
  if (apply) {
    const file = path.join(here, 'last-run.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(result, null, 2), { flush: true });
    fs.renameSync(file + '.tmp', file);
  }
  console.log(JSON.stringify(result));
}
