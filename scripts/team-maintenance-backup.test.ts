import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'team-maintenance-backup-'));
const dataRoot = path.join(fixtureRoot, 'data-root');
const storageRoot = path.join(dataRoot, 'storage');
const backupRoot = path.join(fixtureRoot, 'backups');
fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
fs.mkdirSync(storageRoot, { recursive: true });
const db = new Database(path.join(dataRoot, 'data', 'workbench.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE team_users (id TEXT PRIMARY KEY, role TEXT NOT NULL);
  CREATE TABLE team_resource_scopes (
    resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, ownerUserId TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private', parentType TEXT, parentId TEXT,
    rootType TEXT NOT NULL, rootId TEXT NOT NULL, deletedAt TEXT, deletedBy TEXT,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
    PRIMARY KEY(resourceType, resourceId),
    FOREIGN KEY(ownerUserId) REFERENCES team_users(id)
  );
  CREATE TABLE team_files (
    id TEXT PRIMARY KEY, seriesId TEXT NOT NULL, version INTEGER NOT NULL,
    ownerUserId TEXT NOT NULL, relativePath TEXT NOT NULL UNIQUE, mimeType TEXT NOT NULL,
    byteSize INTEGER NOT NULL, sha256 TEXT NOT NULL, state TEXT NOT NULL,
    derivedFromFileId TEXT, readySeq INTEGER UNIQUE, createdAt TEXT NOT NULL, readyAt TEXT,
    verifiedIdentityJson TEXT,
    FOREIGN KEY(ownerUserId) REFERENCES team_users(id), UNIQUE(seriesId, version)
  );
  CREATE TABLE team_file_references (
    fileId TEXT NOT NULL, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL,
    role TEXT NOT NULL, pinKind TEXT NOT NULL, createdAt TEXT NOT NULL, releasedAt TEXT,
    FOREIGN KEY(fileId) REFERENCES team_files(id),
    FOREIGN KEY(resourceType, resourceId) REFERENCES team_resource_scopes(resourceType, resourceId)
  );
  CREATE UNIQUE INDEX idx_team_file_reference_active
    ON team_file_references(fileId, resourceType, resourceId, role, pinKind) WHERE releasedAt IS NULL;
  CREATE TABLE team_lifecycle_barriers (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, ownerUserId TEXT NOT NULL,
    metadataJson TEXT NOT NULL, createdAt TEXT NOT NULL, releasedAt TEXT,
    FOREIGN KEY(ownerUserId) REFERENCES team_users(id)
  );
  CREATE TABLE team_backup_pins (
    id TEXT PRIMARY KEY, ownerUserId TEXT NOT NULL, releaseId TEXT NOT NULL,
    configVersion TEXT NOT NULL, createdAt TEXT NOT NULL, releasedAt TEXT,
    FOREIGN KEY(ownerUserId) REFERENCES team_users(id)
  );
  CREATE TABLE team_cleanup_jobs (
    id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL,
    requestedBy TEXT NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL,
    blockersJson TEXT NOT NULL DEFAULT '[]', error TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
    FOREIGN KEY(requestedBy) REFERENCES team_users(id)
  );
  CREATE TABLE team_cleanup_files (
    jobId TEXT NOT NULL, fileId TEXT NOT NULL, relativePath TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT, updatedAt TEXT NOT NULL,
    PRIMARY KEY(jobId, fileId), FOREIGN KEY(jobId) REFERENCES team_cleanup_jobs(id),
    FOREIGN KEY(fileId) REFERENCES team_files(id)
  );
  INSERT INTO team_users VALUES ('admin', 'admin');
`);
const at = new Date().toISOString();
db.prepare(`INSERT INTO team_resource_scopes (
  resourceType, resourceId, ownerUserId, rootType, rootId, createdAt, updatedAt
) VALUES ('project', 'project-1', 'admin', 'project', 'project-1', ?, ?)`).run(at, at);

const { registerReadyTeamFile, teamFileResponse } = await import('../lib/team-service/files/index.ts');
const { acquireLifecycleBarrier, releaseLifecycleBarrier } = await import('../lib/team-service/lifecycle/index.ts');
const { createTeamBackup, TeamBackupSnapshotTimeoutError, verifyTeamBackup, createTeamSnapshotProgressCheck } = await import('../lib/team-service/maintenance/backup.ts');
const admin = { userId: 'admin', role: 'admin' as const };

function media(name: string, contents: string): string {
  const file = path.join(storageRoot, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

try {
  // 使用可控的单调时钟覆盖 4.60 GiB 的每日快照、无进展和累计期限。
  {
    const sourceBytes = 4_935_651_328;
    let clock = 0;
    const check = (kind: 'daily' | 'manual' | 'pre-upgrade' | 'pre-restore', bytes = sourceBytes, ms?: number) =>
      createTeamSnapshotProgressCheck(kind, bytes, ms, () => clock);
    const progressing = check('daily');
    clock = 65_000; progressing(300_000);
    clock = 122_000; progressing(1_000_000);
    clock = 153_000; progressing();
    clock = 0;
    const stalled = check('daily');
    clock = 10_000; stalled(200);
    clock = 90_000; stalled(200);
    clock = 125_000; stalled(100);
    clock = 130_000;
    assert.throws(() => stalled(200), TeamBackupSnapshotTimeoutError);
    clock = 0;
    const neverStarted = check('daily');
    clock = 90_000; neverStarted(0);
    clock = 120_000; assert.throws(() => neverStarted(0), TeamBackupSnapshotTimeoutError);
    for (const type of ['manual', 'pre-upgrade', 'pre-restore', 'daily'] as const) {
      clock = 0;
      const ordinary = check(type, type === 'daily' ? 512 * 1024 ** 2 : sourceBytes);
      clock = 100_000; ordinary(20);
      clock = 120_000; assert.throws(() => ordinary(1), TeamBackupSnapshotTimeoutError);
    }
    clock = 0;
    const limit = check('daily');
    clock = 100_000; limit(20);
    clock = 200_000; limit(25);
    clock = 294_999; limit(80);
    clock = 295_000; assert.throws(() => limit(), TeamBackupSnapshotTimeoutError);
    clock = 0;
    const hardCap = check('daily', 500 * 1024 ** 3);
    for (let t = 1; t < 6; t++) {
      clock = t * 100_000; hardCap(t);
    }
    clock = 600_000; assert.throws(() => hardCap(), TeamBackupSnapshotTimeoutError);
    clock = 0;
    const explicit = check('daily', sourceBytes, 15_000);
    clock = 15_000; assert.throws(() => explicit(50), TeamBackupSnapshotTimeoutError);
    assert.throws(() => check('daily', sourceBytes, -1), RangeError);
    assert.throws(() => check('daily', sourceBytes, Number.NaN), RangeError);
    assert.throws(() => check('daily', Number.NaN), RangeError);
  }

  const sourceA = media('media/a.bin', 'immutable-A');
  const fileA = registerReadyTeamFile(db, {
    storageRoot, absolutePath: sourceA, mimeType: 'application/octet-stream', ownerUserId: 'admin',
    references: [{ resourceType: 'project', resourceId: 'project-1' }],
  });

  db.prepare(`INSERT INTO team_cleanup_jobs (
    id, resourceType, resourceId, requestedBy, status, phase, createdAt, updatedAt
  ) VALUES ('cleanup-running', 'project', 'project-1', 'admin', 'running', 'files', ?, ?)`).run(at, at);
  await assert.rejects(() => createTeamBackup({
    db, principal: admin, dataRoot, storageRoot, backupRoot, deploymentId: 'deployment-b01', type: 'manual',
    release: { releaseId: 'release-1', packageSha256: 'a'.repeat(64) },
    config: { version: 'config-1', filePath: media('config-source.json', '{"fixture":true}') },
  }), /清理/);
  db.prepare("UPDATE team_cleanup_jobs SET status = 'completed' WHERE id = 'cleanup-running'").run();

  const barrier = acquireLifecycleBarrier(db, admin, 'backup', { fixture: true });
  assert.throws(() => acquireLifecycleBarrier(db, admin, 'config', { fixture: true }), /屏障/);
  assert.throws(() => registerReadyTeamFile(db, {
    storageRoot, absolutePath: media('media/blocked.bin', 'blocked'), mimeType: 'application/octet-stream',
    ownerUserId: 'admin', references: [{ resourceType: 'project', resourceId: 'project-1' }],
  }), /屏障/);
  assert.equal(releaseLifecycleBarrier(db, admin, barrier.id), true);

  const configPath = path.join(fixtureRoot, 'protected-config.json');
  fs.writeFileSync(configPath, '{"version":"config-1","fixtureSecret":"not-logged"}');
  const previewPath = '.preview-thumbnails/v2/480/' + fileA.sha256 + '.webp';
  media(previewPath, 'cache-only media preview');
  const videoFramePreviewPath = `.preview-thumbnails/video-frames/${fileA.sha256}-4-480.webp`;
  const legacyFramePath = media(videoFramePreviewPath, 'cache-only video frame preview');
  const legacyFrame = registerReadyTeamFile(db, {
    storageRoot, absolutePath: legacyFramePath, mimeType: 'image/webp', ownerUserId: 'admin',
    derivedFromFileId: fileA.id,
  });
  fs.unlinkSync(legacyFramePath);
  const stripPreviewPath = `.preview-thumbnails/video-strips/${fileA.sha256.slice(0, 40)}-strip.webp`;
  const legacyStripPath = media(stripPreviewPath, 'cache-only future strip');
  const legacyStrip = registerReadyTeamFile(db, {
    storageRoot, absolutePath: legacyStripPath, mimeType: 'image/webp', ownerUserId: 'admin',
    derivedFromFileId: fileA.id,
  });
  media(stripPreviewPath + '.access', 'cache access witness');
  media(stripPreviewPath + '.sha256', 'cache checksum');
  fs.unlinkSync(legacyStripPath);
  let copied = 0;
  const result = await createTeamBackup({
    db, principal: admin, dataRoot, storageRoot, backupRoot, deploymentId: 'deployment-b01', type: 'manual',
    release: async () => {
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM team_lifecycle_barriers WHERE releasedAt IS NULL').pluck().get(), 1);
      return { releaseId: 'release-1', packageSha256: 'a'.repeat(64) };
    },
    config: { version: 'config-1', filePath: configPath },
    async copyFile(source, destination) {
      copied += 1;
      if (copied === 1) {
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM team_lifecycle_barriers WHERE releasedAt IS NULL').pluck().get(), 0);
        const response = teamFileResponse(new Request('http://local/file'), db, admin, { storageRoot, fileId: fileA.id });
        assert.equal(Buffer.from(await response.arrayBuffer()).toString(), 'immutable-A');
        db.prepare("UPDATE team_files SET state = 'purge_pending' WHERE id = ?").run(fileA.id);
        fs.writeFileSync(configPath, '{"version":"config-2","fixtureSecret":"new"}');
        registerReadyTeamFile(db, {
          storageRoot, absolutePath: media('media/after.bin', 'after'), mimeType: 'application/octet-stream',
          ownerUserId: 'admin', references: [{ resourceType: 'project', resourceId: 'project-1' }],
        });
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
    },
  });

  assert.equal(result.manifest.files.length, 1);
  assert.equal(result.manifest.files[0]?.fileId, fileA.id);
  assert.equal(result.manifest.files[0]?.state, 'ready');
  assert.equal(result.manifest.config.version, 'config-1');
  assert.equal(result.manifest.journal.watermarkSeq, 0);
  assert.ok(result.manifest.pin?.id);
  assert.equal(fs.readFileSync(path.join(result.directory, 'config', 'deployment.json'), 'utf8').includes('config-1'), true);
  assert.equal(fs.existsSync(path.join(result.directory, 'files', 'media', 'after.bin')), false);
  assert.equal(fs.existsSync(path.join(result.directory, 'files', previewPath)), false);
  assert.equal(fs.existsSync(path.join(result.directory, 'files', videoFramePreviewPath)), false);
  assert.equal(result.manifest.files.some((entry) => entry.relativePath.startsWith('.preview-thumbnails/')), false);
  assert.equal(fs.readFileSync(path.join(result.directory, 'files', 'media', 'a.bin'), 'utf8'), 'immutable-A');
  assert.equal(JSON.stringify(result.manifest).includes('not-logged'), false);
  const backupDb = new Database(path.join(result.directory, 'data', 'workbench.db'), { readonly: true });
  try {
    assert.deepEqual(
      new Set(backupDb.prepare('SELECT id FROM team_files').pluck().all()),
      new Set([fileA.id, legacyFrame.id, legacyStrip.id]),
      '应保留数据库快照，且即使旧预览登记仍在、缓存文件已淘汰也能完成备份',
    );
  } finally {
    backupDb.close();
  }
  const verification = await verifyTeamBackup(result.directory);
  assert.equal(verification.verified, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.directory, 'success.json'), 'utf8')).status, 'success');
  const pin = db.prepare('SELECT releasedAt FROM team_backup_pins WHERE id = ?').get(result.manifest.pin!.id) as { releasedAt: string | null };
  assert.equal(pin.releasedAt, null);

  const deferredCleanup = await createTeamBackup({
    db, principal: admin, dataRoot, storageRoot, backupRoot, deploymentId: 'deployment-b01', type: 'manual',
    release: { releaseId: 'release-1', packageSha256: 'a'.repeat(64) },
    config: { version: 'config-2', filePath: configPath }, backupId: 'deferred-cleanup',
  });
  assert.equal(deferredCleanup.manifest.files.find((file) => file.fileId === fileA.id)?.state, 'purge_pending');
  assert.ok(deferredCleanup.manifest.pin?.id, '延期清理文件也必须在解冻前完成 pin');
  assert.equal((await verifyTeamBackup(deferredCleanup.directory)).verified, true);

  db.exec(`
    CREATE TABLE concurrent_backup_revision (revision INTEGER);
    INSERT INTO concurrent_backup_revision VALUES (0);
    CREATE TABLE concurrent_backup_payload (data BLOB);
    WITH RECURSIVE pages(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM pages WHERE n < 250)
    INSERT INTO concurrent_backup_payload SELECT zeroblob(4000) FROM pages;
  `);
  const writer = new Database(db.name, { fileMustExist: true });
  const commit = writer.prepare('UPDATE concurrent_backup_revision SET revision = revision + 1');
  const originalBackup = Database.prototype.backup;
  let committed = 0;
  const snapshotInput = {
    db, principal: admin, dataRoot, storageRoot, backupRoot, deploymentId: 'deployment-b01', type: 'manual' as const,
    release: { releaseId: 'release-1', packageSha256: 'a'.repeat(64) }, config: { filePath: configPath },
  };
  try {
    Database.prototype.backup = function (destination, options) {
      return originalBackup.call(this, destination, {
        ...options,
        progress(progress) {
          commit.run();
          committed += 1;
          assert.ok(committed < 50, '写入一直发生时仍必须在固定视图完成快照');
          return options?.progress?.(progress) ?? 100;
        },
      });
    };
    const concurrent = await createTeamBackup({ ...snapshotInput, backupId: 'concurrent-writes' });
    assert.ok(committed >= 3, '同一数据库必须在拷贝过程中通过第二连接真实提交');
    assert.equal(db.prepare('SELECT revision FROM concurrent_backup_revision').pluck().get(), committed);
    const snapshot = new Database(path.join(concurrent.directory, 'data', 'workbench.db'), { readonly: true });
    try {
      assert.equal(snapshot.prepare('SELECT revision FROM concurrent_backup_revision').pluck().get(), 0);
      assert.equal(snapshot.prepare('SELECT COUNT(*) FROM concurrent_backup_payload').pluck().get(), 250);
    } finally { snapshot.close(); }
    assert.equal((await verifyTeamBackup(concurrent.directory)).verified, true);
    await assert.rejects(() => createTeamBackup({ ...snapshotInput, backupId: 'snapshot-timeout', snapshotTimeoutMs: 0 }), TeamBackupSnapshotTimeoutError);
    assert.equal(db.prepare('SELECT COUNT(*) FROM team_lifecycle_barriers WHERE releasedAt IS NULL').pluck().get(), 0);
    assert.equal(fs.existsSync(path.join(backupRoot, 'manual', 'snapshot-timeout')), false);
    assert.equal(fs.existsSync(path.join(backupRoot, 'manual', '.snapshot-timeout.staging')), false);
    const receipts = fs.readFileSync(path.join(backupRoot, 'maintenance-receipts', 'deployment-b01.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(receipts.some((receipt) => receipt.operationId === 'snapshot-timeout'
      && receipt.phase === 'failed' && receipt.code === 'backup_snapshot_timeout'));
  } finally {
    Database.prototype.backup = originalBackup;
    writer.close();
  }

  const { createMaintenancePreviewReader } = await import('../lib/team-service/maintenance/preview.ts');
  const preview = createMaintenancePreviewReader({ cacheMs: 0 });
  try {
    const request = { kind: 'backups' as const, backupRoot, deploymentId: 'deployment-b01',
      currentRelease: { releaseId: 'release-1', packageSha256: 'a'.repeat(64) } };
    const before = await preview.read(request) as { backups: Array<{ id: string; restorable: boolean }> };
    assert.equal(before.backups.find(item => item.id === result.manifest.backupId)?.restorable, true);
    fs.appendFileSync(path.join(result.directory, 'files', 'media', 'a.bin'), 'tampered');
    const after = await preview.read(request) as { backups: Array<{ id: string; restorable: boolean; verification: string }> };
    assert.equal(after.backups.find(item => item.id === result.manifest.backupId)?.verification, 'invalid');
    assert.equal(after.backups.find(item => item.id === result.manifest.backupId)?.restorable, false);
  } finally { await preview.stop(); }

  console.log('team maintenance backup barrier tests passed');
} finally {
  db.close();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
