import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  runTeamRelease, rollbackTeamRelease, writeTeamReleasePointer, readTeamReleasePointer,
  switchTeamReleasePointerIdempotent,
} = await import('../lib/team-service/maintenance/release.ts');
const { synchronizeCaddyConfiguration } = await import('./team-server/caddy-sync.mjs');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'team-maintenance-release-'));
const backupRoot = path.join(fixtureRoot, 'backups');
const deploymentRoot = path.join(fixtureRoot, 'deployment');
const serviceRoot = path.join(deploymentRoot, 'service');
type SpawnSyncLike = typeof import('node:child_process').spawnSync;
type FetchLike = typeof fetch;
const spawnResult = (status: number, stdout = '', stderr = '') => (
  { status, stdout, stderr } as Awaited<ReturnType<SpawnSyncLike>>
);
const jsonFetch = (value: unknown) => (
  { ok: true, status: 200, json: async () => value } as unknown as Awaited<ReturnType<FetchLike>>
);
fs.mkdirSync(path.join(deploymentRoot, 'releases', 'old'), { recursive: true });
fs.mkdirSync(path.join(deploymentRoot, 'releases', 'new'), { recursive: true });
fs.writeFileSync(path.join(deploymentRoot, 'releases', 'old', 'release.txt'), 'old-immutable');
fs.writeFileSync(path.join(deploymentRoot, 'releases', 'new', 'release.txt'), 'new-immutable');
const oldRelease = { releaseId: 'old', packageSha256: 'a'.repeat(64) };
const newRelease = { releaseId: 'new', packageSha256: 'b'.repeat(64) };
await writeTeamReleasePointer({ serviceRoot, release: oldRelease });

function operation(overrides = {}) {
  const events: string[] = [];
  let failSwitch = false;
  let failSelfCheck = false;
  let backupCalls = 0;
  const adapters = {
    async preflight() { events.push('preflight'); },
    async enterMaintenance() { events.push('maintenance'); },
    async drainInflight() { events.push('drain'); return { pendingTasks: 0, unknownAttemptIds: ['unknown-kept'] }; },
    async captureExecution() { events.push('capture'); return { evidenceSha256: 'c'.repeat(64), operationCount: 1 }; },
    async stopOldInstance() {
      events.push('stop');
      return { deploymentId: 'deployment-release', instanceId: 'old-instance', stopped: true, residualPids: [] };
    },
    async createPreUpgradeBackup() { backupCalls += 1; events.push('backup'); return { backupId: 'pre-upgrade-release', verified: true }; },
    async switchRelease() {
      events.push('switch');
      if (failSwitch) throw new Error('injected switch failure');
      await writeTeamReleasePointer({ serviceRoot, release: newRelease, expectedReleaseId: 'old' });
    },
    async startMaintenance() { events.push('start-maintenance'); },
    async migrate() { events.push('migrate'); },
    async selfCheck() {
      events.push('self-check');
      if (failSelfCheck) return { available: false, automaticRetries: 0 };
      return { available: true, automaticRetries: 0 };
    },
    async resume() { events.push('resume'); },
  };
  return {
    operationId: 'release-operation-1', deploymentId: 'deployment-release', backupRoot, stateDirectory: serviceRoot,
    fromRelease: oldRelease, toRelease: newRelease, adapters,
    events,
    failSwitchOnce() { failSwitch = true; },
    failSelfCheckOnce() { failSelfCheck = true; },
    clearFailures() { failSwitch = false; failSelfCheck = false; },
    get backupCalls() { return backupCalls; },
    ...overrides,
  };
}

try {
  const context = operation();
  context.failSwitchOnce();
  await assert.rejects(() => runTeamRelease(context), (error: unknown) => {
    assert.equal((error as { stage?: string }).stage, 'switch');
    return true;
  });
  const state = JSON.parse(fs.readFileSync(path.join(serviceRoot, 'release-operation-1.json'), 'utf8'));
  assert.equal(state.status, 'failed');
  assert.equal(state.maintenance, true);
  assert.equal(state.currentStage, 'switch');
  assert.equal((await readTeamReleasePointer(serviceRoot)).releaseId, 'old');
  assert.equal(context.events.includes('resume'), false);
  assert.equal(context.backupCalls, 0);

  context.clearFailures();
  const resumed = await runTeamRelease(context);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.maintenance, false);
  assert.equal(context.backupCalls, 0, '升级及续跑都不再创建完整备份');
  assert.equal(context.events.filter((event) => event === 'switch').length, 2);
  assert.equal(context.events.at(-1), 'resume');
  assert.equal((await readTeamReleasePointer(serviceRoot)).releaseId, 'new');
  assert.deepEqual(resumed.unknownAttemptIds, ['unknown-kept']);
  assert.equal(fs.readFileSync(path.join(deploymentRoot, 'releases', 'old', 'release.txt'), 'utf8'), 'old-immutable');
  assert.equal(fs.readFileSync(path.join(deploymentRoot, 'releases', 'new', 'release.txt'), 'utf8'), 'new-immutable');

  context.failSelfCheckOnce();
  const selfCheckRoot = path.join(fixtureRoot, 'self-check');
  const selfCheckFailure = operation({ operationId: 'release-operation-self-check', stateDirectory: selfCheckRoot });
  selfCheckFailure.adapters.switchRelease = async () => {};
  selfCheckFailure.failSelfCheckOnce();
  await assert.rejects(() => runTeamRelease(selfCheckFailure), (error: unknown) => (error as { stage?: string }).stage === 'self_check');
  const failedCheck = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'self-check', 'release-operation-self-check.json'), 'utf8'));
  assert.equal(failedCheck.actualRelease.releaseId, 'new');
  assert.equal(failedCheck.maintenance, true);
  assert.equal(failedCheck.recovery.automaticRollbackAllowed, false);
  assert.equal(selfCheckFailure.events.includes('resume'), false);
  selfCheckFailure.clearFailures();
  assert.equal((await runTeamRelease(selfCheckFailure)).status, 'completed');
  assert.equal(selfCheckFailure.backupCalls, 0);

  assert.equal('preUpgradeBackupId' in resumed, false, '新发布不能伪造备份回执');
  assert.deepEqual(context.events.slice(0, 6), ['preflight', 'maintenance', 'drain', 'capture', 'stop', 'switch']);
  const legacyRoot = path.join(fixtureRoot, 'legacy');
  const legacy = operation({ operationId: 'legacy-release', stateDirectory: legacyRoot });
  fs.mkdirSync(legacyRoot);
  fs.writeFileSync(path.join(legacyRoot, 'legacy-release.json'), JSON.stringify({
    ...state, operationId: 'legacy-release',
    completedStages: [...state.completedStages, 'backup'], preUpgradeBackupId: 'old-point',
  }));
  legacy.adapters.switchRelease = async () => {};
  const recovered = await runTeamRelease(legacy);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.preUpgradeBackupId, 'old-point');
  assert.equal(legacy.backupCalls, 0, '遇到旧发布状态也不重复备份');

  const migration = operation({ operationId: 'release-operation-migration', stateDirectory: path.join(fixtureRoot, 'migration') });
  migration.adapters.switchRelease = async () => {};
  let failMigration = true;
  migration.adapters.migrate = async () => {
    if (failMigration) throw new Error('injected migration failure');
  };
  await assert.rejects(() => runTeamRelease(migration), (error: unknown) => (error as { stage?: string }).stage === 'migrate');
  assert.equal(migration.events.includes('resume'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'migration', 'release-operation-migration.json'), 'utf8')).maintenance, true);
  failMigration = false;
  const afterMigration = await runTeamRelease(migration);
  assert.equal(afterMigration.status, 'completed');
  assert.equal(migration.backupCalls, 0);

  const stoppedRoot = path.join(fixtureRoot, 'stopped');
  const stoppedEvents: string[] = [];
  const stopped = operation({
    operationId: 'release-operation-stopped', stateDirectory: stoppedRoot,
    adapters: {
      async preflight() {},
      async enterMaintenance() { stoppedEvents.push('maintenance'); },
      async drainInflight() { return { pendingTasks: 0, unknownAttemptIds: [] }; },
      async captureExecution() { return { evidenceSha256: 'd'.repeat(64), operationCount: 0 }; },
      async stopOldInstance() {
        return { deploymentId: 'deployment-release', instanceId: 'old-instance', stopped: false, residualPids: [42] };
      },
      async createPreUpgradeBackup() { throw new Error('must not backup'); },
      async switchRelease() { stoppedEvents.push('switch'); },
      async startMaintenance() {}, async migrate() {},
      async selfCheck() { return { available: true, automaticRetries: 0 }; },
      async resume() { stoppedEvents.push('resume'); },
    },
  });
  await assert.rejects(() => runTeamRelease(stopped), (error: unknown) => (error as { stage?: string }).stage === 'stop');
  assert.equal(stoppedEvents.includes('switch'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stoppedRoot, 'release-operation-stopped.json'), 'utf8')).maintenance, true);

  let restoreCalls = 0;
  let rollbackSwitch = 0;
  const rollbackBase = {
    deploymentId: 'deployment-release', backupRoot, stateDirectory: serviceRoot,
    currentRelease: newRelease, targetRelease: oldRelease,
    adapters: {
      async stopCurrentInstance() { return { deploymentId: 'deployment-release', instanceId: 'new-instance', stopped: true, residualPids: [] }; },
      async switchRelease() { rollbackSwitch += 1; await writeTeamReleasePointer({ serviceRoot, release: oldRelease, expectedReleaseId: 'new' }); },
      async startMaintenance() {},
      async selfCheck() { return { available: true, automaticRetries: 0 }; },
      async resume() {},
      async restoreBackup() { restoreCalls += 1; return { restoreRoot: path.join(fixtureRoot, 'restored'), scheduling: false, automaticRetries: 0 }; },
    },
  };
  const compatible = await rollbackTeamRelease({
    ...rollbackBase, operationId: 'rollback-compatible', strategy: 'compatible',
    compatibility: { schemaCompatible: true, irreversibleChanges: false },
  });
  assert.equal(compatible.status, 'completed');
  assert.equal(rollbackSwitch, 1);
  assert.equal(restoreCalls, 0);

  await writeTeamReleasePointer({ serviceRoot, release: newRelease, expectedReleaseId: 'old' });
  const incompatible = await rollbackTeamRelease({
    ...rollbackBase, operationId: 'rollback-restore', strategy: 'restore',
    compatibility: { schemaCompatible: false, irreversibleChanges: true },
    adapters: {
      ...rollbackBase.adapters,
      async switchRelease() { throw new Error('数据不兼容恢复不得回切指针'); },
    },
  });
  assert.equal(incompatible.status, 'restore_hold');
  assert.equal(incompatible.maintenance, true);
  assert.equal(restoreCalls, 1);
  assert.equal((await readTeamReleasePointer(serviceRoot)).releaseId, 'new');
  assert.equal(incompatible.scheduling, false);
  assert.equal(incompatible.automaticRetries, 0);

  const idempotentRoot = path.join(fixtureRoot, 'idempotent');
  await writeTeamReleasePointer({ serviceRoot: idempotentRoot, release: oldRelease });
  const firstSwitch = await switchTeamReleasePointerIdempotent({
    serviceRoot: idempotentRoot, release: newRelease, expectedReleaseId: 'old',
  });
  const repeatedSwitch = await switchTeamReleasePointerIdempotent({
    serviceRoot: idempotentRoot, release: newRelease, expectedReleaseId: 'old',
  });
  assert.equal(firstSwitch.alreadyCurrent, false);
  assert.equal(repeatedSwitch.alreadyCurrent, true);
  assert.equal(repeatedSwitch.pointer.switchedAt, firstSwitch.pointer.switchedAt);

  const caddyUpgrade = operation({
    operationId: 'release-operation-caddy-sync',
    stateDirectory: path.join(fixtureRoot, 'caddy-sync-upgrade'),
  });
  caddyUpgrade.adapters.switchRelease = async () => { caddyUpgrade.events.push('switch'); };
  caddyUpgrade.adapters.startMaintenance = async () => {
    caddyUpgrade.events.push('start-maintenance');
    throw new Error('injected Caddy transport keepalive verification failure');
  };
  await assert.rejects(
    () => runTeamRelease(caddyUpgrade),
    (error: unknown) => (error as { stage?: string }).stage === 'start_maintenance',
  );
  assert.equal(caddyUpgrade.events.includes('resume'), false, 'Caddy 重载或核验失败时升级不得恢复接单');
  assert.equal(
    JSON.parse(fs.readFileSync(
      path.join(fixtureRoot, 'caddy-sync-upgrade', 'release-operation-caddy-sync.json'),
      'utf8',
    )).maintenance,
    true,
  );

  const caddyRoot = path.join(fixtureRoot, 'caddy');
  const caddyfile = path.join(caddyRoot, 'Caddyfile');
  fs.mkdirSync(caddyRoot, { recursive: true });
  const caddyContent = [
    'reverse_proxy 127.0.0.1:3300 {',
    '\tflush_interval -1',
    '\ttransport http {',
    '\t\tkeepalive 30s',
    '\t\tkeepalive_idle_conns_per_host 64',
    '\t}',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(caddyfile, caddyContent);
  const loadedConfig = (idleTimeout = 30_000_000_000) => ({
    apps: {
      http: {
        servers: {
          srv0: {
            routes: [{
              handle: [{
                handler: 'reverse_proxy',
                transport: {
                  protocol: 'http',
                  keep_alive: { idle_timeout: idleTimeout, max_idle_conns_per_host: 64 },
                },
                upstreams: [{ dial: '127.0.0.1:3300' }],
              }],
            }],
          },
        },
      },
    },
  });

  {
    const calls: string[] = [];
    let fetches = 0;
    const result = await synchronizeCaddyConfiguration({
      caddyfile,
      previousContent: 'previous Caddyfile',
      caddyExecutable: 'C:\\controlled\\caddy.exe',
      serviceId: 'CreativeStudioCaddy',
      spawn: ((executable: string, args: string[]) => {
        calls.push(`${executable} ${args.join(' ')}`);
        return spawnResult(0);
      }) as unknown as SpawnSyncLike,
      fetchImpl: (async () => {
        fetches += 1;
        return jsonFetch(loadedConfig());
      }) as unknown as FetchLike,
      restartService: async () => { throw new Error('restart must not be called'); },
    });
    assert.equal(result.changed, true);
    assert.equal(result.reloaded, true);
    assert.equal(result.restarted, false);
    assert.equal(result.keepaliveMs, 30_000);
    assert.equal(fetches, 1);
    assert.match(calls[0], /reload --config .*Caddyfile --adapter caddyfile --address 127\.0\.0\.1:2019/);
  }

  {
    let reloads = 0;
    let fetches = 0;
    const result = await synchronizeCaddyConfiguration({
      caddyfile,
      previousContent: caddyContent,
      caddyExecutable: 'C:\\controlled\\caddy.exe',
      serviceId: 'CreativeStudioCaddy',
      spawn: (() => {
        reloads += 1;
        return spawnResult(0);
      }) as unknown as SpawnSyncLike,
      fetchImpl: (async () => {
        fetches += 1;
        return jsonFetch(loadedConfig());
      }) as unknown as FetchLike,
      restartService: async () => undefined,
    });
    assert.equal(result.changed, false);
    assert.equal(reloads, 0, 'Caddyfile 内容未变化时不得重载');
    assert.equal(fetches, 0, 'Caddyfile 内容未变化时不得读取运行态配置');
  }

  {
    const stateFile = path.join(caddyRoot, 'Caddyfile.applied.sha256');
    fs.writeFileSync(stateFile, 'stale-applied-hash\n');
    let reloads = 0;
    const result = await synchronizeCaddyConfiguration({
      caddyfile,
      previousContent: caddyContent,
      stateFile,
      caddyExecutable: 'C:\\controlled\\caddy.exe',
      serviceId: 'CreativeStudioCaddy',
      spawn: (() => {
        reloads += 1;
        return spawnResult(0);
      }) as unknown as SpawnSyncLike,
      fetchImpl: (async () => jsonFetch(loadedConfig())) as unknown as FetchLike,
      restartService: async () => undefined,
    });
    assert.equal(result.reloaded, true, '上次核验未落盘时重试必须重新重载并核验');
    assert.equal(reloads, 1);
    assert.notEqual(fs.readFileSync(stateFile, 'utf8').trim(), 'stale-applied-hash');
  }

  {
    let restarts = 0;
    const result = await synchronizeCaddyConfiguration({
      caddyfile,
      previousContent: 'previous Caddyfile',
      caddyExecutable: 'C:\\controlled\\caddy.exe',
      serviceId: 'CreativeStudioCaddy',
      spawn: (() => spawnResult(1, '', 'admin endpoint unavailable')) as unknown as SpawnSyncLike,
      fetchImpl: (async () => jsonFetch(loadedConfig())) as unknown as FetchLike,
      restartService: async () => { restarts += 1; },
    });
    assert.equal(result.reloaded, false);
    assert.equal(result.restarted, true);
    assert.equal(restarts, 1, 'reload 失败时必须重启 Caddy 服务');
    assert.equal(result.verified, true);
  }

  {
    await assert.rejects(
      () => synchronizeCaddyConfiguration({
        caddyfile,
        previousContent: 'previous Caddyfile',
        caddyExecutable: 'C:\\controlled\\caddy.exe',
        serviceId: 'CreativeStudioCaddy',
        spawn: (() => spawnResult(1, '', 'reload failed')) as unknown as SpawnSyncLike,
        fetchImpl: (async () => jsonFetch(loadedConfig())) as unknown as FetchLike,
        restartService: async () => { throw new Error('restart failed'); },
      }),
      /reload.*重启失败|reload.*restart/i,
      'reload 与服务重启都失败时必须向上抛出',
    );
  }

  {
    await assert.rejects(
      () => synchronizeCaddyConfiguration({
        caddyfile,
        previousContent: 'previous Caddyfile',
        caddyExecutable: 'C:\\controlled\\caddy.exe',
        serviceId: 'CreativeStudioCaddy',
        spawn: (() => spawnResult(0)) as unknown as SpawnSyncLike,
        fetchImpl: (async () => jsonFetch(loadedConfig(120_000_000_000))) as unknown as FetchLike,
        restartService: async () => undefined,
        verificationTimeoutMs: 0,
        verificationPollMs: 0,
        sleep: async () => undefined,
      }),
      /keepalive|30|核验/i,
      '运行态 transport keepalive 不是 30 秒时升级必须失败',
    );
  }

  console.log('team maintenance release and rollback tests passed');
} finally {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
