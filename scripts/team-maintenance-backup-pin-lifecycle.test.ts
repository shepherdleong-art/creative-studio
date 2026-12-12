import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AccessActor } from '../lib/media-core/access-context.ts';
import { TEAM_SERVICE_MIGRATIONS } from '../lib/team-service/schema.ts';
import { registerInheritedScope, registerRootScope, type TeamResourceScope } from '../lib/team-service/resource-scopes.ts';
import { registerReadyTeamFile } from '../lib/team-service/files/registry.ts';
import {
  cleanupReferenceBlockers,
  createBackupPin,
  releaseBackupPin,
} from '../lib/team-service/lifecycle/index.ts';
import { createTeamBackup } from '../lib/team-service/maintenance/backup.ts';
import {
  deleteTeamBackupAndReleasePin,
  inspectTeamBackupDeletion,
  inspectBackupPinInventory,
  pruneReleasedBackupPinHistory,
  releaseMissingBackupPins,
} from '../lib/team-service/maintenance/backup-pin-retention.ts';
import { runMaintenanceWorker } from '../lib/team-service/maintenance/worker.ts';

const DAY = 86_400_000;
const admin: AccessActor = { userId: 'admin', role: 'admin' };
const now = new Date('2026-12-11T12:00:00.000Z');

interface Fixture {
  root: string;
  dataRoot: string;
  storageRoot: string;
  backupRoot: string;
  db: Database.Database;
  addFile(name: string, contents?: string): { fileId: string; relativePath: string };
  close(): void;
}

function createFixture(label: string): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `team-backup-pins-${label}-`));
  const dataRoot = path.join(root, 'data-root');
  const storageRoot = path.join(dataRoot, 'storage');
  const backupRoot = path.join(root, 'backups');
  fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
  fs.mkdirSync(storageRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  const db = new Database(path.join(dataRoot, 'data', 'workbench.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  for (const migration of TEAM_SERVICE_MIGRATIONS) db.exec(migration.sql);
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY); CREATE TABLE image_assets (id TEXT PRIMARY KEY, projectId TEXT)');
  const at = now.toISOString();
  db.prepare(`INSERT INTO team_users (
    id, employeeId, displayName, role, status, passwordHash, mustChangePassword, sessionVersion, createdAt, updatedAt
  ) VALUES ('admin', '0000', '管理员', 'admin', 'active', 'x', 0, 1, ?, ?)`).run(at, at);
  db.prepare("INSERT INTO projects VALUES ('project-1')").run();
  registerRootScope(db, { resourceType: 'project', resourceId: 'project-1', ownerUserId: 'admin' });
  let sequence = 0;
  return {
    root, dataRoot, storageRoot, backupRoot, db,
    addFile(name, contents = name) {
      sequence += 1;
      const imageId = `image-${label}-${sequence}`;
      db.prepare('INSERT INTO image_assets VALUES (?, ?)').run(imageId, 'project-1');
      registerInheritedScope(db, {
        resourceType: 'image', resourceId: imageId, ownerUserId: 'admin',
        parent: { resourceType: 'project', resourceId: 'project-1' },
      });
      const absolutePath = path.join(storageRoot, 'team-files', imageId, name);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, contents);
      const file = registerReadyTeamFile(db, {
        storageRoot, absolutePath, mimeType: 'application/octet-stream', ownerUserId: 'admin',
        references: [{ resourceType: 'image', resourceId: imageId, role: 'output' }],
      });
      return { fileId: file.id, relativePath: file.relativePath };
    },
    close() {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function createPin(fixture: Fixture, fileId: string, releaseId: string, releasedAt?: Date) {
  const pin = createBackupPin(fixture.db, admin, {
    releaseId, configVersion: 'config-1', fileIds: [fileId],
  }, () => now);
  if (releasedAt) assert.equal(releaseBackupPin(fixture.db, admin, pin.id, () => releasedAt), true);
  return pin;
}

function backupConfig(fixture: Fixture) {
  const filePath = path.join(fixture.root, 'deployment.json');
  fs.writeFileSync(filePath, JSON.stringify({ fixture: true }));
  return { filePath };
}

function readScope(fixture: Fixture, resourceType: string, resourceId: string): TeamResourceScope {
  return fixture.db.prepare(`SELECT * FROM team_resource_scopes
    WHERE resourceType = ? AND resourceId = ?`).get(resourceType, resourceId) as TeamResourceScope;
}

try {
  const fixture = createFixture('history');
  try {
    const releasedOld = fixture.addFile('released-old.bin');
    const unreleased = fixture.addFile('unreleased.bin');
    const releasedRecent = fixture.addFile('released-recent.bin');
    const dependent = fixture.addFile('dependent.bin');
    const taskDependent = fixture.addFile('task-dependent.bin');
    const inconsistentRef = fixture.addFile('inconsistent-ref.bin');
    const inconsistentPinRef = fixture.addFile('inconsistent-pin-ref.bin');

    const releasedOldPin = createPin(fixture, releasedOld.fileId, 'release-old', new Date(now.getTime() - 30 * DAY));
    const unreleasedPin = createPin(fixture, unreleased.fileId, 'release-active');
    const releasedRecentPin = createPin(fixture, releasedRecent.fileId, 'release-recent', new Date(now.getTime() - DAY));
    const dependentPin = createPin(fixture, dependent.fileId, 'release-dependent', new Date(now.getTime() - 30 * DAY));
    const taskDependentPin = createPin(fixture, taskDependent.fileId, 'release-task-dependent', new Date(now.getTime() - 30 * DAY));
    const inconsistentRefPin = createPin(fixture, inconsistentRef.fileId, 'release-inconsistent-ref');
    const inconsistentPinRefPin = createPin(fixture, inconsistentPinRef.fileId, 'release-inconsistent-pin', new Date(now.getTime() - 30 * DAY));

    const at = new Date(now.getTime() - 30 * DAY).toISOString();
    fixture.db.prepare(`UPDATE team_file_references SET releasedAt = ?
      WHERE fileId = ? AND resourceType = 'backup_pin' AND resourceId = ?`)
      .run(at, inconsistentRef.fileId, inconsistentRefPin.id);
    fixture.db.prepare(`UPDATE team_file_references SET releasedAt = NULL
      WHERE fileId = ? AND resourceType = 'backup_pin' AND resourceId = ?`)
      .run(inconsistentPinRef.fileId, inconsistentPinRefPin.id);
    fixture.db.prepare(`INSERT INTO team_resource_scopes (
      resourceType, resourceId, ownerUserId, visibility, parentType, parentId, rootType, rootId, createdAt, updatedAt
    ) VALUES ('image', 'dependent-child', 'admin', 'private', 'backup_pin', ?, 'backup_pin', ?, ?, ?)`)
      .run(dependentPin.id, dependentPin.id, at, at);
    fixture.db.prepare(`INSERT INTO team_task_principals (
      module, taskId, actorUserId, scopeType, scopeId, creationSnapshot, createdAt, roleAtAcceptance
    ) VALUES ('backup-pin-test', 'task-dependent', 'admin', 'backup_pin', ?, '{}', ?, 'admin')`)
      .run(taskDependentPin.id, at);

    const releasedOldScope = readScope(fixture, 'image', 'image-history-1');
    const unreleasedScope = readScope(fixture, 'image', 'image-history-2');
    assert.deepEqual(cleanupReferenceBlockers(fixture.db, [releasedOldScope!], [releasedOld.fileId]), []);
    assert.equal(cleanupReferenceBlockers(fixture.db, [unreleasedScope!], [unreleased.fileId]).length, 1);

    const preview = pruneReleasedBackupPinHistory(fixture.db, {
      retentionDays: 7, referenceBatchSize: 1, maxBatches: 100, now: () => now,
    });
    assert.equal(preview.applied, false);
    assert.ok(preview.eligibleReferences >= 2);
    assert.equal(fixture.db.prepare(`SELECT COUNT(*) FROM team_file_references
      WHERE resourceType = 'backup_pin' AND resourceId = ?`).pluck().get(releasedOldPin.id), 1);

    const cleaned = pruneReleasedBackupPinHistory(fixture.db, {
      apply: true, retentionDays: 7, referenceBatchSize: 1, maxBatches: 100, now: () => now,
    });
    assert.equal(cleaned.applied, true);
    assert.ok(cleaned.referenceBatches >= 2);
    assert.ok(cleaned.deletedReferences >= 2);
    assert.ok(cleaned.deletedPins >= 1);
    assert.ok(cleaned.deletedScopes >= 1);

    const referenceCount = (pinId: string) => Number(fixture.db.prepare(`SELECT COUNT(*)
      FROM team_file_references WHERE resourceType = 'backup_pin' AND resourceId = ?`).pluck().get(pinId));
    const pinExists = (pinId: string) => Boolean(fixture.db.prepare('SELECT 1 FROM team_backup_pins WHERE id = ?').get(pinId));
    const scopeExists = (pinId: string) => Boolean(fixture.db.prepare(`SELECT 1 FROM team_resource_scopes
      WHERE resourceType = 'backup_pin' AND resourceId = ?`).get(pinId));

    assert.equal(referenceCount(releasedOldPin.id), 0);
    assert.equal(pinExists(releasedOldPin.id), false);
    assert.equal(scopeExists(releasedOldPin.id), false);
    assert.equal(referenceCount(dependentPin.id), 0);
    assert.equal(pinExists(dependentPin.id), true);
    assert.equal(scopeExists(dependentPin.id), true);
    assert.equal(referenceCount(taskDependentPin.id), 0);
    assert.equal(pinExists(taskDependentPin.id), true);
    assert.equal(scopeExists(taskDependentPin.id), true);
    assert.equal(referenceCount(unreleasedPin.id), 1);
    assert.equal(pinExists(unreleasedPin.id), true);
    assert.equal(referenceCount(releasedRecentPin.id), 1);
    assert.equal(pinExists(releasedRecentPin.id), true);
    assert.equal(referenceCount(inconsistentRefPin.id), 1);
    assert.equal(pinExists(inconsistentRefPin.id), true);
    assert.equal(referenceCount(inconsistentPinRefPin.id), 1);
    assert.equal(pinExists(inconsistentPinRefPin.id), true);

    assert.deepEqual(cleanupReferenceBlockers(fixture.db, [releasedOldScope!], [releasedOld.fileId]), []);
    assert.equal(cleanupReferenceBlockers(fixture.db, [unreleasedScope!], [unreleased.fileId]).length, 1);

    fixture.db.prepare("DELETE FROM team_resource_scopes WHERE resourceType = 'image' AND resourceId = 'dependent-child'").run();
    fixture.db.prepare("DELETE FROM team_task_principals WHERE module = 'backup-pin-test' AND taskId = 'task-dependent'").run();
    const rerun = pruneReleasedBackupPinHistory(fixture.db, {
      apply: true, retentionDays: 7, referenceBatchSize: 10, maxBatches: 10, now: () => now,
    });
    assert.equal(rerun.deletedPins, 2);
    assert.equal(rerun.deletedScopes, 2);
    assert.equal(pinExists(dependentPin.id), false);
    assert.equal(scopeExists(dependentPin.id), false);
    assert.equal(pinExists(taskDependentPin.id), false);
    assert.equal(scopeExists(taskDependentPin.id), false);
  } finally {
    fixture.close();
  }

  const race = createFixture('race');
  try {
    const taskFile = race.addFile('race-task.bin');
    const referenceFile = race.addFile('race-reference.bin');
    const uploadFile = race.addFile('race-upload.bin');
    const releasedAt = new Date(now.getTime() - 30 * DAY);
    const taskPin = createPin(race, taskFile.fileId, 'release-race-task', releasedAt);
    const referencePin = createPin(race, referenceFile.fileId, 'release-race-reference', releasedAt);
    const uploadPin = createPin(race, uploadFile.fileId, 'release-race-upload', releasedAt);
    const originalPrepare = race.db.prepare.bind(race.db);
    let injected = false;
    race.db.prepare = ((sql: string) => {
      const statement = originalPrepare(sql);
      if (!sql.includes('SELECT p.id FROM team_backup_pins p')) return statement;
      const originalAll = statement.all.bind(statement);
      statement.all = ((...args: unknown[]) => {
        const rows = originalAll(...args);
        if (!injected && rows.length >= 3) {
          injected = true;
          const at = new Date(now.getTime() - DAY).toISOString();
          race.db.prepare(`INSERT INTO team_task_principals (
            module, taskId, actorUserId, scopeType, scopeId, creationSnapshot, createdAt, roleAtAcceptance
          ) VALUES ('backup-pin-race', 'race-task', 'admin', 'backup_pin', ?, '{}', ?, 'admin')`)
            .run(taskPin.id, at);
          race.db.prepare(`INSERT INTO team_file_references (
            fileId, resourceType, resourceId, role, pinKind, createdAt, releasedAt
          ) VALUES (?, 'backup_pin', ?, 'backup', 'backup', ?, NULL)`)
            .run(referenceFile.fileId, referencePin.id, at);
          race.db.prepare(`INSERT INTO team_uploads (
            id, userId, deviceId, targetResourceType, targetResourceId, usage, relativeName,
            mimeType, expectedSize, expectedSha256, sourceFingerprint, partSize, idempotencyKey,
            state, fileId, createdAt, updatedAt
          ) VALUES ('race-upload', 'admin', NULL, 'backup_pin', ?, 'backup', 'race.bin',
            'application/octet-stream', 1, ?, 'fixture', 1, 'race-upload-key',
            'receiving', ?, ?, ?)`).run(
            uploadPin.id, 'a'.repeat(64), uploadFile.fileId, at, at,
          );
        }
        return rows;
      }) as typeof statement.all;
      return statement;
    }) as typeof race.db.prepare;
    try {
      const result = pruneReleasedBackupPinHistory(race.db, {
        apply: true, retentionDays: 7, referenceBatchSize: 100, entityBatchSize: 100,
        maxBatches: 10, now: () => now,
      });
      assert.equal(injected, true, 'the test must interleave dependencies after candidate selection');
      assert.equal(result.deletedPins, 0, 'dependencies inserted after selection must block every pin delete');
      assert.equal(result.deletedScopes, 0, 'dependencies inserted after selection must block every scope delete');
      for (const pin of [taskPin, referencePin, uploadPin]) {
        assert.ok(race.db.prepare('SELECT 1 FROM team_backup_pins WHERE id = ?').get(pin.id),
          `released pin ${pin.id} must remain while a dependency exists`);
        assert.ok(race.db.prepare(`SELECT 1 FROM team_resource_scopes
          WHERE resourceType = 'backup_pin' AND resourceId = ?`).get(pin.id),
        `scope ${pin.id} must remain while a dependency exists`);
      }
      assert.equal(race.db.prepare(`SELECT COUNT(*) FROM team_file_references
        WHERE resourceType = 'backup_pin' AND resourceId = ? AND releasedAt IS NULL`).pluck().get(referencePin.id),
      1, 'the concurrently inserted active reference must be preserved');
    } finally {
      race.db.prepare = originalPrepare;
    }
  } finally {
    race.close();
  }

  const deletion = createFixture('deletion');
  try {
    deletion.addFile('manual-delete.bin');
    const config = backupConfig(deletion);
    const created = await createTeamBackup({
      db: deletion.db, principal: admin, dataRoot: deletion.dataRoot, storageRoot: deletion.storageRoot,
      backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete', type: 'manual',
      backupId: 'manual-delete', release: { releaseId: 'release-delete', packageSha256: 'a'.repeat(64) },
      config: { version: 'config-1', filePath: config.filePath }, now: () => now,
    });
    const upgrade = await createTeamBackup({
      db: deletion.db, principal: admin, dataRoot: deletion.dataRoot, storageRoot: deletion.storageRoot,
      backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete', type: 'pre-upgrade',
      backupId: 'protected-upgrade', release: { releaseId: 'release-delete', packageSha256: 'a'.repeat(64) },
      config: { version: 'config-1', filePath: config.filePath }, now: () => now,
    });
    const protectedBackup = {
      db: deletion.db, principal: admin, backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete',
      type: 'pre-upgrade' as const, backupId: upgrade.manifest.backupId, now: () => now,
    };
    await assert.rejects(inspectTeamBackupDeletion(protectedBackup), /升级前备份/);
    await assert.rejects(deleteTeamBackupAndReleasePin(protectedBackup), /升级前备份/);
    assert.ok(fs.existsSync(upgrade.directory));
    assert.equal(deletion.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(upgrade.manifest.pin!.id), null);

    const deleted = await deleteTeamBackupAndReleasePin({
      db: deletion.db, principal: admin, backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete',
      type: 'manual', backupId: created.manifest.backupId, now: () => now,
    });
    assert.equal(deleted.pinId, created.manifest.pin?.id);
    assert.equal(deleted.pinReleased, true);
    assert.equal(fs.existsSync(created.directory), false);
    assert.notEqual(deletion.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(created.manifest.pin!.id), null);

    const failing = await createTeamBackup({
      db: deletion.db, principal: admin, dataRoot: deletion.dataRoot, storageRoot: deletion.storageRoot,
      backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete', type: 'manual',
      backupId: 'manual-delete-retry', release: { releaseId: 'release-delete-retry', packageSha256: 'b'.repeat(64) },
      config: { version: 'config-1', filePath: config.filePath }, now: () => now,
    });
    await assert.rejects(() => deleteTeamBackupAndReleasePin({
      db: deletion.db, principal: admin, backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete',
      type: 'manual', backupId: failing.manifest.backupId, now: () => now,
      removeDirectory: async () => { throw new Error('injected delete failure'); },
    }), /injected delete failure/);
    assert.equal(fs.existsSync(failing.directory), false);
    assert.equal(fs.existsSync(path.join(deletion.backupRoot, 'manual', '.retiring-manual-delete-retry')), true);
    assert.equal(deletion.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(failing.manifest.pin!.id), null);
    const retried = await deleteTeamBackupAndReleasePin({
      db: deletion.db, principal: admin, backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete',
      type: 'manual', backupId: failing.manifest.backupId, now: () => now,
    });
    assert.equal(retried.pinReleased, true);
    assert.equal(fs.existsSync(path.join(deletion.backupRoot, 'manual', '.retiring-manual-delete-retry')), false);
    assert.notEqual(deletion.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(failing.manifest.pin!.id), null);

    const failurePinBefore = deletion.db.prepare('SELECT COUNT(*) FROM team_backup_pins WHERE releaseId = ?')
      .pluck().get('release-failed-copy');
    await assert.rejects(() => createTeamBackup({
      db: deletion.db, principal: admin, dataRoot: deletion.dataRoot, storageRoot: deletion.storageRoot,
      backupRoot: deletion.backupRoot, deploymentId: 'deployment-delete', type: 'manual',
      backupId: 'failed-copy', release: { releaseId: 'release-failed-copy', packageSha256: 'c'.repeat(64) },
      config: { version: 'config-1', filePath: config.filePath }, now: () => now,
      copyFile: async () => { throw new Error('injected copy failure'); },
    }), /injected copy failure/);
    assert.equal(failurePinBefore, 0);
    const failedPin = deletion.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE releaseId = ?')
      .get('release-failed-copy') as { releasedAt: string | null } | undefined;
    assert.ok(failedPin);
    assert.notEqual(failedPin.releasedAt, null);
  } finally {
    deletion.close();
  }

  const inventory = createFixture('inventory');
  try {
    const file = inventory.addFile('inventory.bin');
    const config = backupConfig(inventory);
    const present = await createTeamBackup({
      db: inventory.db, principal: admin, dataRoot: inventory.dataRoot, storageRoot: inventory.storageRoot,
      backupRoot: inventory.backupRoot, deploymentId: 'deployment-inventory', type: 'manual',
      backupId: 'present-backup', release: { releaseId: 'release-present', packageSha256: 'd'.repeat(64) },
      config: { version: 'config-1', filePath: config.filePath }, now: () => now,
    });
    const missing = createPin(inventory, file.fileId, 'release-missing');
    const pending = createPin(inventory, file.fileId, 'release-pending');
    const pendingDirectory = path.join(inventory.backupRoot, 'daily-retired-v1', 'deployment-inventory', 'pending-backup');
    fs.mkdirSync(pendingDirectory, { recursive: true });
    fs.writeFileSync(path.join(pendingDirectory, 'intent.json'), JSON.stringify({
      version: 1, backupId: 'pending-backup', deploymentId: 'deployment-inventory',
      manifestSha256: 'e'.repeat(64), configSha256: 'f'.repeat(64), pinId: pending.id,
    }));

    const audited = await inspectBackupPinInventory({
      db: inventory.db, backupRoot: inventory.backupRoot, deploymentId: 'deployment-inventory',
    });
    assert.equal(audited.safeToApply, true);
    assert.deepEqual(audited.missingPinIds.sort(), [missing.id].sort());
    assert.equal(audited.presentPinIds.has(present.manifest.pin!.id), true);
    assert.equal(audited.pendingPinIds.has(pending.id), true);
    assert.ok(audited.stats.byBackupType.some((item) => item.type === 'manual' && item.pins >= 1));

    const released = await releaseMissingBackupPins({
      db: inventory.db, principal: admin, backupRoot: inventory.backupRoot,
      deploymentId: 'deployment-inventory', pinIds: [missing.id], completeScan: true, now: () => now,
    });
    assert.deepEqual(released.releasedPinIds, [missing.id]);
    assert.notEqual(inventory.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(missing.id), null);
    assert.equal(inventory.db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?')
      .pluck().get(present.manifest.pin!.id), null);
    const pendingRelease = await releaseMissingBackupPins({
      db: inventory.db, principal: admin, backupRoot: inventory.backupRoot,
      deploymentId: 'deployment-inventory', pinIds: [pending.id], completeScan: true, now: () => now,
    });
    assert.deepEqual(pendingRelease.releasedPinIds, []);
    assert.deepEqual(pendingRelease.refused, [{ pinId: pending.id, reason: 'retirement_pending' }]);

    const invalidDirectory = path.join(inventory.backupRoot, 'manual', 'not-a-backup');
    fs.mkdirSync(invalidDirectory, { recursive: true });
    const unsafe = await inspectBackupPinInventory({
      db: inventory.db, backupRoot: inventory.backupRoot, deploymentId: 'deployment-inventory',
    });
    assert.equal(unsafe.safeToApply, false);
    assert.ok(unsafe.invalidEntries.some((entry) => entry.includes('not-a-backup')));
    await assert.rejects(() => releaseMissingBackupPins({
      db: inventory.db, principal: admin, backupRoot: inventory.backupRoot,
      deploymentId: 'deployment-inventory', pinIds: [pending.id], completeScan: true, now: () => now,
    }), /无法安全核对/);
    await assert.rejects(() => releaseMissingBackupPins({
      db: inventory.db, principal: admin, backupRoot: inventory.backupRoot,
      deploymentId: 'deployment-inventory', pinIds: [pending.id], now: () => now,
    }), /全部备份及归档根/);
  } finally {
    inventory.close();
  }

  const workerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'team-backup-pins-worker-'));
  try {
    const configPath = path.join(workerRoot, 'maintenance-deployment.json');
    fs.writeFileSync(configPath, JSON.stringify({ backupRoot: path.join(workerRoot, 'backups'), deploymentId: 'deployment-worker' }));
    let calls = 0;
    await runMaintenanceWorker({
      configPath, once: true,
      makeBackup: async () => { throw new Error('unexpected backup'); },
      periodicMaintenance: async () => { calls += 1; },
    });
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(workerRoot, { recursive: true, force: true });
  }

  console.log('team maintenance backup pin lifecycle tests passed');
} finally {
  assert.ok(fs.existsSync(os.tmpdir()));
}
