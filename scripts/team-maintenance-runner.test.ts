import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { writeReleaseManifest } from './team-server/distribution.mjs';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'team-maintenance-runner-'));
const deploymentRoot = path.join(fixture, 'deployment');
const dataRoot = path.join(fixture, 'data');
const backupRoot = path.join(fixture, 'backup');
const releaseRoot = path.join(deploymentRoot, 'releases', 'release-1');
const deploymentId = 'deployment-runner';
const configPath = path.join(fixture, 'deployment.json');
const runner = path.resolve('scripts/team-server/maintenance.mjs');
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const databases = new Set<Database.Database>();
const jobStores = new Set<{ close(): void }>();

function write(relative: string, content: string): string {
  const file = path.join(releaseRoot, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function makeFixtureRelease(): void {
  write('app/server.js', '// fixture\n');
  write('runtime/process-tree.mjs', '// fixture\n');
  write('app/runtime/team-server-entry.cjs', '// fixture entry\n');
  write('app/scripts/team-server/maintenance.mjs', '// fixture maintenance\n');
  const node = write('runtimes/node/node.exe', 'fixture node');
  const caddy = write('tools/caddy/caddy.exe', 'fixture caddy');
  const winsw = write('tools/winsw/WinSW.exe', 'fixture winsw');
  const lock = JSON.parse(fs.readFileSync(path.resolve('scripts/team-server/distribution-lock.json'), 'utf8')) as {
    fixture: boolean; media: unknown[];
    node: { binarySha256: string }; caddy: { binarySha256: string }; winsw: { sha256: string };
  };
  lock.fixture = true;
  lock.media = [];
  lock.node.binarySha256 = sha256(node);
  lock.caddy.binarySha256 = sha256(caddy);
  lock.winsw.sha256 = sha256(winsw);
  write('service/distribution-lock.json', JSON.stringify(lock));
  write('service/packaging/forbidden-paths.json', fs.readFileSync(path.resolve('scripts/packaging/forbidden-paths.json'), 'utf8'));
  write('START-HERE.md', '# fixture server package\n');
  write('deployment.example.json', '{"schemaVersion":1}\n');
  writeReleaseManifest(releaseRoot, {
    releaseId: 'release-1', appVersion: '0.7.1', sourceCommit: 'fixture', fixture: true,
    compatibility: { minAppVersion: '0.7.1', maxAppVersion: '0.7.1', dataSchemaMin: 1, dataSchemaMax: 1 },
  });
}

function invoke(...args: string[]) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true, timeout: 120_000,
    env: { ...process.env, CREATIVE_STUDIO_DATA_ROOT: dataRoot },
  });
}

try {
  makeFixtureRelease();
  const config = {
    schemaVersion: 1,
    deploymentId,
    releaseId: 'release-1',
    deploymentRoot,
    dataRoot,
    backupRoot,
    oldRoots: [path.join(fixture, 'old')],
    origin: 'https://studio.example.test',
    appPort: 3300,
    liteLLMPort: 4300,
    servicePrefix: 'CreativeStudioRunner',
    serviceAccount: 'NT AUTHORITY\\NetworkService',
    certificate: { certPath: 'C:\\controlled\\studio.crt', keyPath: 'C:\\controlled\\studio.key' },
    allowedNetworks: ['192.0.2.0/24'],
    enableLiteLLM: false,
    stopTimeoutSeconds: 240,
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
  const db = new Database(path.join(dataRoot, 'data', 'workbench.db'));
  databases.add(db);
  db.pragma('foreign_keys = ON');
  const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
  const { checkTeamServiceReadiness } = await import('../lib/team-service/readiness.ts');
  const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
  assert.equal((await checkTeamServiceReadiness({ db, ...schemaUpgradeRuntimePaths(dataRoot) })).available, true);
  assert.equal((await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(dataRoot) })).available, true);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO team_users (
    id, employeeId, displayName, role, status, passwordHash, mustChangePassword, sessionVersion, createdAt, updatedAt
  ) VALUES ('admin', 'admin', 'Admin', 'admin', 'active', 'fixture', 0, 1, ?, ?)`).run(at, at);
  const journalDirectory = path.join(dataRoot, 'storage', 'execution-journal', deploymentId);
  fs.mkdirSync(journalDirectory, { recursive: true });

  const { MaintenanceJobStore } = await import('../lib/team-service/maintenance/jobs.ts');
  const jobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  const submitted = jobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' },
    idempotencyKey: 'frontend-request-10',
  });
  assert.equal(submitted.job.progress, null);
  const worker = invoke('worker', '--config', configPath, '--job-id', submitted.job.id, '--once', '--allow-fixture-release');
  assert.equal(worker.status, 0, `${worker.stdout}${worker.stderr}`);
  const finished = jobs.get(submitted.job.id).job;
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.requestedBy.displayName, '真实网页管理员');
  const manualBackupId = String(finished.result?.backupId);
  assert.ok(manualBackupId);
  const manualDirectory = path.join(backupRoot, 'manual', manualBackupId);
  const { verifyTeamBackup } = await import('../lib/team-service/maintenance/backup.ts');
  assert.equal((await verifyTeamBackup(manualDirectory)).verified, true);
  const { listTeamBackups } = await import('../lib/team-service/maintenance/catalog.ts');
  assert.equal((await listTeamBackups(backupRoot, deploymentId)).backups.find((backup) => backup.id === manualBackupId)?.restorable, true);
  const manualDb = new Database(path.join(manualDirectory, 'data', 'workbench.db'), { readonly: true });
  databases.add(manualDb);
  assert.equal(manualDb.pragma('integrity_check', { simple: true }), 'ok');
  assert.equal(manualDb.prepare("SELECT displayName FROM team_users WHERE id = 'admin'").pluck().get(), 'Admin');
  const persistedBackupPin = db.prepare('SELECT ownerUserId FROM team_backup_pins ORDER BY createdAt DESC LIMIT 1').get() as { ownerUserId: string } | undefined;
  assert.equal(persistedBackupPin, undefined, '空媒体快照不应伪造 pin');
  assert.equal(jobs.audit(submitted.job.id).some((record) => record.event === 'verifying'), true);
  const repeated = invoke('worker', '--config', configPath, '--job-id', submitted.job.id, '--once', '--allow-fixture-release');
  assert.equal(repeated.status, 0, `${repeated.stdout}${repeated.stderr}`);
  assert.equal(fs.readdirSync(path.join(backupRoot, 'manual')).length, 1, '重复领取不得重复备份');
  const duplicate = jobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' },
    idempotencyKey: 'frontend-request-10',
  });
  assert.equal(duplicate.job.id, submitted.job.id);
  assert.equal(duplicate.created, false);
  jobs.close();

  const { acquireSchemaUpgradeLock } = await import('../lib/schema-upgrade/lock.ts');
  const { maintenanceGlobalLockPath } = await import('../lib/team-service/maintenance/worker.ts');
  const globalLock = await acquireSchemaUpgradeLock({ lockDatabasePath: maintenanceGlobalLockPath(backupRoot) });
  const blockedJobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  blockedJobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' }, idempotencyKey: 'blocked-global-lock-10',
  });
  blockedJobs.close();
  const overlappingWeb = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.notEqual(overlappingWeb.status, 0, '全局维护锁被持有时不能另起网页备份');
  assert.match(overlappingWeb.stderr, /维护|锁|冲突/);
  const overlappingDaily = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', 'daily-locked-global', '--allow-fixture-release');
  assert.notEqual(overlappingDaily.status, 0, '定时备份也必须服从全局维护锁');
  assert.equal(fs.existsSync(path.join(backupRoot, 'daily', 'daily-locked-global')), false);
  globalLock.release();
  const heldJobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  const resumedBlocked = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.equal(resumedBlocked.status, 0, resumedBlocked.stderr);
  assert.equal(heldJobs.list().jobs.find((job) => job.status === 'queued'), undefined);
  const waiting = heldJobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' }, idempotencyKey: 'waiting-for-global-lock',
  });
  const held = await acquireSchemaUpgradeLock({ lockDatabasePath: maintenanceGlobalLockPath(backupRoot) });
  const waitingWorker = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  held.release();
  assert.notEqual(waitingWorker.status, 0, '锁冲突必须明确退出，不得假成功');
  assert.equal(heldJobs.get(waiting.job.id).job.status, 'queued', '锁冲突必须保留原作业等待重试，不能伪造失败或成功');
  const resumed = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(heldJobs.get(waiting.job.id).job.status, 'succeeded');
  heldJobs.close();

  const failedJobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  const failedSubmission = failedJobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' }, idempotencyKey: 'disk-space-failure-10',
  });
  const diskFailure = invoke('worker', '--config', configPath, '--job-id', failedSubmission.job.id, '--once', '--test-disk-space-zero', '--allow-fixture-release');
  assert.notEqual(diskFailure.status, 0);
  const failedJob = failedJobs.get(failedSubmission.job.id).job;
  assert.equal(failedJob.status, 'failed');
  assert.match(failedJob.error?.message ?? '', /空间不足/);
  assert.equal(failedJob.result, null);
  assert.equal(fs.existsSync(path.join(backupRoot, 'manual', `job-${failedSubmission.job.id}`)), false);
  assert.equal((await listTeamBackups(backupRoot, deploymentId)).backups.some((backup) => backup.id === `job-${failedSubmission.job.id}`), false);
  assert.equal(failedJobs.submit({
    action: 'backup.create', target: { kind: 'backup', backupType: 'manual' },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' }, idempotencyKey: 'disk-space-failure-10',
  }).job.id, failedSubmission.job.id);
  failedJobs.close();

  const interruptedId = 'daily-interrupted-snapshot';
  const pausedBackup = path.join(fixture, 'pause-inside-snapshot.mjs');
  fs.writeFileSync(pausedBackup, `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createRequire } from 'node:module';
    const Database = createRequire(path.resolve('package.json'))('better-sqlite3');
    const originalBackup = Database.prototype.backup;
    Database.prototype.backup = function (destination, options) {
      return originalBackup.call(this, destination, {
        ...options,
        progress() {
          fs.writeSync(1, 'snapshot-barrier-active\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          return 100;
        },
      });
    };
  `);
  const child = spawn(process.execPath, ['--import', pathToFileURL(pausedBackup).href, runner, 'backup', '--config', configPath,
    '--type', 'daily', '--backup-id', interruptedId, '--allow-fixture-release'], {
    cwd: path.resolve('.'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childError = '';
  child.stderr!.on('data', (chunk) => { childError = (childError + String(chunk)).slice(-2000); });
  const childExited = once(child, 'exit');
  const activeBarriers = db.prepare('SELECT COUNT(*) FROM team_lifecycle_barriers WHERE releasedAt IS NULL').pluck();
  const { recoverInterruptedTeamBackup } = await import('../lib/team-service/maintenance/backup.ts');
  const readDailyJob = () => JSON.parse(fs.readFileSync(path.join(backupRoot, 'daily-job.json'), 'utf8'));
  try {
    const signal = AbortSignal.timeout(15_000);
    const [message] = await Promise.race([
      once(child.stdout!, 'data', { signal }),
      childExited.then(([code]) => { throw new Error(`备份进程提前退出 ${code}：${childError}`); }),
    ]);
    assert.match(String(message), /snapshot-barrier-active/);
    assert.equal(activeBarriers.get(), 1);
    assert.equal(readDailyJob().backupId, interruptedId);
    assert.equal(readDailyJob().status, 'running');
    const liveOwner = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
    assert.notEqual(liveOwner.status, 0, '定时备份在快照期间仍持有全局维护锁');
    assert.equal(await recoverInterruptedTeamBackup({ db, dataRoot, backupRoot, deploymentId }), null);
    assert.equal(activeBarriers.get(), 1, '备份进程仍持锁时必须保留屏障');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await childExited;
  }
  const recoveredOwner = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.equal(recoveredOwner.status, 0, recoveredOwner.stderr);
  assert.equal(activeBarriers.get(), 0, '后台维护进程必须回收被强停备份的屏障');
  assert.equal(readDailyJob().status, 'failed');
  assert.equal(readDailyJob().code, 'backup_interrupted');
  assert.equal(fs.existsSync(path.join(backupRoot, 'daily', `.${interruptedId}.staging`, 'maintenance-staging.json')), true);
  assert.equal(fs.existsSync(path.join(backupRoot, 'daily', interruptedId)), false, '中断副本不能作为可还原备份');
  const receipts = fs.readFileSync(path.join(backupRoot, 'maintenance-receipts', `${deploymentId}.jsonl`), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(receipts.some((receipt) => receipt.operationId === interruptedId
    && receipt.phase === 'failed' && receipt.code === 'backup_interrupted'));
  const { acquireLifecycleBarrier, releaseLifecycleBarrier } = await import('../lib/team-service/lifecycle/index.ts');
  const admin = { userId: 'admin', role: 'admin' as const };
  const manualBarrier = acquireLifecycleBarrier(db, admin, 'backup', { backupId: interruptedId });
  assert.equal(await recoverInterruptedTeamBackup({ db, dataRoot, backupRoot, deploymentId }), null);
  assert.equal(activeBarriers.get(), 1, '单凭 backupId 或创建时间不能清理手动屏障');
  releaseLifecycleBarrier(db, admin, manualBarrier.id);
  const restartedBackup = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', interruptedId, '--allow-fixture-release');
  assert.equal(restartedBackup.status, 0, restartedBackup.stderr);
  assert.equal((await verifyTeamBackup(path.join(backupRoot, 'daily', interruptedId))).verified, true);

  const mediaName = 'interrupted-copy-fixture.bin';
  const mediaFile = path.join(dataRoot, 'storage', mediaName);
  fs.writeFileSync(mediaFile, 'managed backup media');
  db.prepare(`INSERT INTO team_files (id, seriesId, version, ownerUserId, relativePath, mimeType, byteSize, sha256, state, readySeq, readyAt, createdAt)
    VALUES ('interrupted-media', 'interrupted-media', 1, 'admin', ?, 'application/octet-stream', ?, ?, 'ready', 1, ?, ?)`)
    .run(mediaName, fs.statSync(mediaFile).size, sha256(mediaFile), at, at);
  const pausedCopy = path.join(fixture, 'pause-inside-media-copy.mjs');
  fs.writeFileSync(pausedCopy, `
    import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import path from 'node:path';
    const originalCopy = promises.copyFile;
    promises.copyFile = (source, ...args) => {
      if (path.basename(source) === ${JSON.stringify(mediaName)}) {
        fs.writeSync(1, 'copying-media\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      return originalCopy(source, ...args);
    };
  `);
  const copiedBackupId = 'daily-interrupted-media';
  const copyingChild = spawn(process.execPath, ['--import', pathToFileURL(pausedCopy).href, runner, 'backup', '--config', configPath,
    '--type', 'daily', '--backup-id', copiedBackupId, '--allow-fixture-release'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const copyingExited = once(copyingChild, 'exit');
  const activeMediaPins = db.prepare("SELECT count(*) FROM team_file_references WHERE fileId = 'interrupted-media' AND pinKind = 'backup' AND releasedAt IS NULL").pluck();
  try {
    const [message] = await Promise.race([
      once(copyingChild.stdout!, 'data', { signal: AbortSignal.timeout(15_000) }),
      copyingExited.then(([code]) => { throw new Error(`备份在复制素材前退出 ${code}`); }),
    ]);
    assert.match(String(message), /copying-media/);
    assert.equal(activeBarriers.get(), 0);
    assert.equal(activeMediaPins.get(), 1);
    assert.equal(await recoverInterruptedTeamBackup({ db, dataRoot, backupRoot, deploymentId }), null);
    assert.equal(activeMediaPins.get(), 1, '活跃备份必须继续锁定素材');
  } finally {
    if (copyingChild.exitCode === null) copyingChild.kill('SIGKILL');
    await copyingExited;
  }
  const recoverCopy = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.equal(recoverCopy.status, 0, recoverCopy.stderr);
  assert.equal(activeMediaPins.get(), 0, '复制中断后，后台维护必须释放该备份拥有的素材 pin');
  assert.equal(readDailyJob().code, 'backup_interrupted');
  assert.equal(fs.existsSync(path.join(backupRoot, 'daily', copiedBackupId)), false);

  const publishedBackupId = 'daily-interrupted-after-publish';
  const publishedDirectory = path.join(backupRoot, 'daily', publishedBackupId);
  const pausedPublish = path.join(fixture, 'pause-after-publish.mjs');
  fs.writeFileSync(pausedPublish, `
    import fs from 'node:fs';
    import promises from 'node:fs/promises';
    const rename = promises.rename;
    promises.rename = async (source, destination) => {
      await rename(source, destination);
      if (destination === ${JSON.stringify(publishedDirectory)}) {
        fs.writeSync(1, 'backup-published\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    };
  `);
  const publishingChild = spawn(process.execPath, ['--import', pathToFileURL(pausedPublish).href, runner, 'backup', '--config', configPath,
    '--type', 'daily', '--backup-id', publishedBackupId, '--allow-fixture-release'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const publishingExited = once(publishingChild, 'exit');
  try {
    const [message] = await Promise.race([
      once(publishingChild.stdout!, 'data', { signal: AbortSignal.timeout(15_000) }),
      publishingExited.then(([code]) => { throw new Error(`备份在发布前退出 ${code}`); }),
    ]);
    assert.match(String(message), /backup-published/);
    assert.equal((await verifyTeamBackup(publishedDirectory)).verified, true);
    assert.equal(readDailyJob().status, 'running');
  } finally {
    if (publishingChild.exitCode === null) publishingChild.kill('SIGKILL');
    await publishingExited;
  }
  const recoverPublication = invoke('worker', '--config', configPath, '--once', '--allow-fixture-release');
  assert.equal(recoverPublication.status, 0, recoverPublication.stderr);
  assert.equal(activeMediaPins.get(), 1, '已发布还原点必须保留素材 pin');
  assert.equal(readDailyJob().backupId, publishedBackupId);
  assert.equal(readDailyJob().status, 'success');

  const restoreJobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  jobStores.add(restoreJobs);
  const restoreSubmission = restoreJobs.submit({
    action: 'restore.execute', target: { kind: 'restore', backupType: 'manual', backupId: manualBackupId },
    principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' }, idempotencyKey: 'full-restore-operation-13',
  });
  const prepare = invoke('worker', '--config', configPath, '--job-id', restoreSubmission.job.id, '--once', '--allow-fixture-release', '--test-isolated-cutover');
  assert.equal(prepare.status, 0, `${prepare.stdout}${prepare.stderr}`);
  const waitingRestore = restoreJobs.get(restoreSubmission.job.id).job;
  assert.equal(waitingRestore.status, 'awaiting_confirmation');
  assert.equal(waitingRestore.result?.awaitingConfirmation, true);
  assert.ok(waitingRestore.result?.preRestoreBackupId);
  assert.equal(restoreJobs.audit(restoreSubmission.job.id)[0]?.actor.displayName, '真实网页管理员');
  const repeatWaiting = invoke('worker', '--config', configPath, '--job-id', restoreSubmission.job.id, '--once', '--allow-fixture-release', '--test-isolated-cutover');
  assert.equal(repeatWaiting.status, 0, `${repeatWaiting.stdout}${repeatWaiting.stderr}`);
  assert.equal(restoreJobs.get(restoreSubmission.job.id).job.status, 'awaiting_confirmation');
  restoreJobs.confirm({ jobId: restoreSubmission.job.id, principal: { userId: 'admin', employeeId: '00042', displayName: '真实网页管理员', role: 'admin' } });
  const cutover = invoke('worker', '--config', configPath, '--job-id', restoreSubmission.job.id, '--once', '--allow-fixture-release', '--test-isolated-cutover');
  assert.notEqual(cutover.status, 0, '未经受控重新认证不得实际切换');
  assert.equal(restoreJobs.get(restoreSubmission.job.id).job.status, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).dataRoot, dataRoot);
  restoreJobs.close();

  const first = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', 'daily-1', '--allow-fixture-release');
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  assert.equal(JSON.parse(first.stdout.trim()).status, 'success');
  const dailyJobPath = path.join(backupRoot, 'daily-job.json');
  let dailyJob = JSON.parse(fs.readFileSync(dailyJobPath, 'utf8'));
  assert.equal(dailyJob.status, 'success');
  assert.equal(dailyJob.backupId, 'daily-1');
  assert.ok(dailyJob.durationMs >= 0);
  assert.ok(dailyJob.totalBytes > 0);
  assert.ok(dailyJob.availableBytes > 0);
  assert.equal(dailyJob.latestRecoveryEvidence.backupId, manualBackupId);
  assert.notDeepEqual([...fs.readFileSync(dailyJobPath).subarray(0, 3)], [0xef, 0xbb, 0xbf]);

  const lockFile = path.join(backupRoot, 'locks', 'daily.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ schemaVersion: 1, pid: 1, startedAt: new Date().toISOString() }));
  const overlapping = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', 'daily-locked', '--allow-fixture-release');
  assert.equal(overlapping.status, 0, `${overlapping.stdout}${overlapping.stderr}`);
  assert.equal(JSON.parse(overlapping.stdout.trim()).status, 'skipped');
  assert.equal(fs.existsSync(path.join(backupRoot, 'daily', 'daily-locked')), false, '重叠执行不得产生第二份备份');
  assert.equal(JSON.parse(fs.readFileSync(dailyJobPath, 'utf8')).backupId, 'daily-1', '重叠执行不得覆盖最近成功状态');
  const stale = new Date(Date.now() - 13 * 60 * 60 * 1000);
  fs.utimesSync(lockFile, stale, stale);
  const recovered = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', 'daily-stale', '--allow-fixture-release');
  assert.equal(recovered.status, 0, `${recovered.stdout}${recovered.stderr}`);
  assert.equal(JSON.parse(recovered.stdout.trim()).status, 'success', '过期锁必须可自愈');
  assert.equal(fs.existsSync(lockFile), false, '成功或失败后都必须释放每日锁');

  const serviceRoot = path.join(deploymentRoot, 'service');
  fs.mkdirSync(serviceRoot, { recursive: true });
  fs.writeFileSync(path.join(serviceRoot, 'current-release.json'), JSON.stringify({
    schemaVersion: 1, releaseId: 'release-1', packageSha256: sha256(path.join(releaseRoot, 'release-manifest.json')),
    switchedAt: new Date().toISOString(),
  }));
  const staleConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { releaseId: string };
  staleConfig.releaseId = 'stale-release-not-installed';
  fs.writeFileSync(configPath, JSON.stringify(staleConfig));

  const restoreRoot = path.join(fixture, 'restored');
  const restored = invoke('restore', '--config', configPath, '--backup-type', 'daily', '--backup-id', 'daily-stale',
    '--restore-root', restoreRoot, '--allow-fixture-release');
  assert.equal(restored.status, 0, `${restored.stdout}${restored.stderr}`);
  const restoreResult = JSON.parse(restored.stdout.trim());
  assert.equal(restoreResult.status, 'reconciled');
  assert.equal(restoreResult.scheduling, false);
  assert.equal(restoreResult.automaticRetries, 0);
  assert.equal(fs.existsSync(path.join(restoreRoot, 'storage', 'maintenance', 'restore-hold.json')), true);
  const restoredDb = new Database(path.join(restoreRoot, 'data', 'workbench.db'), { readonly: true });
  databases.add(restoredDb);
  assert.equal(restoredDb.prepare('SELECT COUNT(*) FROM team_lifecycle_barriers WHERE releasedAt IS NULL').pluck().get(), 0);

  const second = invoke('backup', '--config', configPath, '--type', 'daily', '--backup-id', 'daily-2', '--allow-fixture-release');
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
  const secondManifest = JSON.parse(fs.readFileSync(path.join(backupRoot, 'daily', 'daily-2', 'manifest.json'), 'utf8'));
  assert.equal(secondManifest.release.releaseId, 'release-1', '备份必须固定 current release，而非过期配置 releaseId');
  dailyJob = JSON.parse(fs.readFileSync(dailyJobPath, 'utf8'));
  assert.equal(dailyJob.backupId, 'daily-2');
  assert.equal(dailyJob.latestRecoveryEvidence.backupId, 'daily-stale');
  assert.equal(dailyJob.latestRecoveryEvidence.evidenceStatus, 'complete');

  // Rehearse an active-root change with a worker whose cwd is neither data root.
  const activeRoot = path.join(fixture, 'active-after-restore');
  const activeStorage = path.join(activeRoot, 'storage');
  const workerDirectory = path.join(fixture, 'cleanup-worker-cwd');
  fs.mkdirSync(path.join(activeRoot, 'data'), { recursive: true });
  fs.mkdirSync(workerDirectory);
  const activeDb = new Database(path.join(activeRoot, 'data', 'workbench.db'));
  databases.add(activeDb);
  assert.equal((await checkTeamServiceReadiness({ db: activeDb, ...schemaUpgradeRuntimePaths(activeRoot) })).available, true);
  assert.equal((await checkExecutionReadiness({ db: activeDb, ...schemaUpgradeRuntimePaths(activeRoot) })).available, true);
  activeDb.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); CREATE TABLE image_assets (id TEXT PRIMARY KEY, projectId TEXT, path TEXT, originalPath TEXT, processedPath TEXT); INSERT INTO projects VALUES ('cache-cleanup')");
  activeDb.prepare("INSERT INTO team_users (id, employeeId, displayName, role, status, passwordHash, mustChangePassword, sessionVersion, createdAt, updatedAt) VALUES ('admin', 'admin', 'Admin', 'admin', 'active', 'fixture', 0, 1, ?, ?)").run(at, at);
  const { createCleanupPreview, CleanupPreviewStore } = await import('../lib/team-service/maintenance/cleanup.ts');
  const { registerRootScope } = await import('../lib/team-service/resource-scopes.ts');
  const { registerReadyTeamFile } = await import('../lib/team-service/files/registry.ts');
  const { softDeleteResource } = await import('../lib/team-service/lifecycle/index.ts');
  const cleanupActor = { userId: 'admin', employeeId: 'admin', displayName: 'Admin', role: 'admin' as const };
  const project = { resourceType: 'project', resourceId: 'cache-cleanup' };
  registerRootScope(activeDb, { ...project, ownerUserId: cleanupActor.userId });
  const original = path.join(activeStorage, 'inputs', 'cleanup.png');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  const png = await sharp({ create: { width: 700, height: 400, channels: 3, background: '#ad6049' } }).png().toBuffer();
  fs.writeFileSync(original, png);
  const registered = registerReadyTeamFile(activeDb, {
    storageRoot: activeStorage, absolutePath: original, mimeType: 'image/png',
    ownerUserId: cleanupActor.userId, references: [project],
  });
  const renditions = [path.join(dataRoot, 'storage'), activeStorage, path.join(workerDirectory, 'storage')].map(storageRoot =>
    path.join(storageRoot, '.preview-thumbnails', 'v2', '480', registered.sha256 + '.webp'));
  const webp = await sharp(png).resize(480).webp().toBuffer();
  for (const copy of renditions) {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, webp);
  }
  softDeleteResource(activeDb, cleanupActor, project);
  const preview = createCleanupPreview({ db: activeDb, storageRoot: activeStorage, backupRoot, protectedDataRoots: [dataRoot, activeRoot] });
  assert.equal(preview.categories.find(category => category.kind === 'recycle_bin')?.cleanableCount, 1);
  const previewStore = new CleanupPreviewStore(backupRoot);
  try {
    previewStore.bind(preview.id, cleanupActor.userId);
  } finally { previewStore.close(); }
  const cleanupJobs = new MaintenanceJobStore({ backupRoot, deploymentId });
  jobStores.add(cleanupJobs);
  const cleanup = cleanupJobs.submit({
    action: 'cleanup.execute', target: { kind: 'cleanup', previewId: preview.id },
    principal: cleanupActor, idempotencyKey: 'active-root-preview-cleanup',
  });
  fs.writeFileSync(configPath, JSON.stringify({ ...config, dataRoot: activeRoot, oldRoots: [dataRoot] }));
  for (const attempt of [1, 2]) {
    const executed = spawnSync(process.execPath, [runner, 'worker', '--config', configPath, '--job-id', cleanup.job.id, '--once', '--allow-fixture-release'], {
      cwd: workerDirectory, encoding: 'utf8', windowsHide: true, timeout: 120_000,
      env: { ...process.env, CREATIVE_STUDIO_DATA_ROOT: dataRoot },
    });
    assert.equal(executed.status, 0, executed.error?.message ?? executed.stderr);
    assert.equal(cleanupJobs.get(cleanup.job.id).job.status, 'succeeded', 'cleanup must finish on attempt ' + attempt);
    assert.equal(fs.existsSync(original), false);
    assert.equal(fs.existsSync(renditions[1]), false, 'only the active storage-root cache should be removed');
    assert.deepEqual(fs.readFileSync(renditions[0]), webp);
    assert.deepEqual(fs.readFileSync(renditions[2]), webp);
  }
  console.log('PASS: independent cleanup worker used restored root; old-root and working-directory caches remained intact');

  assert.doesNotMatch(first.stdout + first.stderr + restored.stdout + restored.stderr + second.stdout + second.stderr,
    /fixtureSecret|apiKey|Bearer\s+/i);
  console.log('team maintenance runner daily job and restore tests passed');
} catch (error) {
  console.error('maintenance runner assertion', error);
  throw error;
} finally {
  for (const store of jobStores) store.close();
  for (const db of databases) if (db.open) db.close();
  fs.rmSync(fixture, { recursive: true, force: true });
}
