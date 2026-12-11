import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  assertExecutionPayloadAggregatesUnchanged,
  captureExecutionPayloadAggregates,
  runExecutionPayloadMigration,
} from './team-server/migrate-execution-payloads.ts';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-payload-migration-'));
const previousRoot = process.env.CREATIVE_STUDIO_DATA_ROOT;
process.env.CREATIVE_STUDIO_DATA_ROOT = fixtureRoot;

const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { restoreStoredSnapshot } = await import('../lib/media-core/execution/payloads.ts');

const root = path.join(fixtureRoot, 'db');
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const db = new Database(path.join(root, 'data', 'workbench.db'));
db.pragma('foreign_keys = ON');

function insertLegacyOperation(id: string, snapshot: unknown, readySeq: number): void {
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO execution_operations (
    id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision,
    businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey,
    providerSnapshotJson, requiredPoolsJson, quoteJson, status, readySeq, createdAt, updatedAt
  ) VALUES (?, ?, 'user-migration', 'project', 'project-migration', 'llm', ?, 'analyze', 'r1',
    ?, 1, 'hash-migration', ?, 'llm.analyze', '{}', '[]', '{}', 'succeeded', ?, ?, ?)`).run(
    id, `llm/${id}/analyze/r1`, id, `attempt-${id}`, JSON.stringify(snapshot), readySeq, at, at,
  );
  db.prepare(`INSERT INTO execution_attempts (
    id, operationId, permitId, actorId, businessAttemptNo, submitRound, transportSeq,
    providerSnapshotJson, submissionState, instanceId, fence, leaseOwner, leaseUntil,
    policyVersion, accountingPeriod, currency, reservedMinor, actualMinor, costState, createdAt, updatedAt
  ) VALUES (?, ?, ?, 'user-migration', 1, 1, 1, '{}', 'terminal', 'instance-migration', 1,
    'instance-migration', ?, 1, '2026-12', 'CNY', 25, 20, 'settled', ?, ?)`).run(
    `attempt-row-${id}`, id, `permit-${id}`, at, at, at,
  );
  db.prepare(`INSERT INTO execution_reservations (
    id, operationId, permitId, attemptId, actorId, kind, poolKey, state,
    accountingPeriod, currency, reservedMinor, actualMinor, costState, policyVersion, createdAt, settledAt
  ) VALUES (?, ?, ?, ?, 'user-migration', 'cost', 'actor:user-migration:cost', 'settled',
    '2026-12', 'CNY', 25, 20, 'settled', 1, ?, ?)`).run(
    `reservation-${id}`, id, `permit-${id}`, `attempt-row-${id}`, at, at,
  );
}

try {
  const readiness = await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(root) });
  assert.equal(readiness.available, true);

  const shared = `data:image/png;base64,${'S'.repeat(2048)}`;
  insertLegacyOperation('legacy-one', {
    prompt: 'one',
    images: [{ mimeType: 'image/png', imageUrl: shared }],
  }, 1);
  insertLegacyOperation('legacy-two', {
    prompt: 'two',
    images: [
      { mimeType: 'image/png', imageUrl: shared },
      { mimeType: 'image/jpeg', imageBase64: 'U'.repeat(2048) },
    ],
  }, 2);
  insertLegacyOperation('legacy-plain', { prompt: 'plain snapshot' }, 3);

  const before = captureExecutionPayloadAggregates(db);
  const changedOptionalModels = structuredClone(before);
  changedOptionalModels.optionalModels[0] = {
    ...changedOptionalModels.optionalModels[0]!,
    model: 'changed-optional-model',
  };
  assert.throws(
    () => assertExecutionPayloadAggregatesUnchanged(before, changedOptionalModels),
    /optional models/,
  );
  const changedFilmCost = structuredClone(before);
  changedFilmCost.filmCost.totals.chargedMinor += 1;
  assert.throws(
    () => assertExecutionPayloadAggregatesUnchanged(before, changedFilmCost),
    /film-cost totals/,
  );
  const changedExport = structuredClone(before);
  changedExport.costExports.projectCsvSha256 = 'f'.repeat(64);
  assert.throws(
    () => assertExecutionPayloadAggregatesUnchanged(before, changedExport),
    /project cost CSV/,
  );
  const first = runExecutionPayloadMigration(db, { batchSize: 1, maxRows: 1 });
  assert.equal(first.rowsMigrated, 1);
  assert.equal(db.prepare(
    'SELECT COUNT(*) FROM execution_operations WHERE inputSnapshotSha256 IS NULL',
  ).pluck().get(), 2, 'a run can stop after a bounded batch and resume');

  const second = runExecutionPayloadMigration(db, { batchSize: 1 });
  assert.equal(second.rowsMigrated, 2);
  const third = runExecutionPayloadMigration(db, { batchSize: 1 });
  assert.equal(third.rowsMigrated, 0, 'rerun is idempotent');

  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_operations').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_attempts').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_reservations').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_operation_payloads').pluck().get(), 2,
    'the shared image is stored once across operations');
  assertExecutionPayloadAggregatesUnchanged(before, captureExecutionPayloadAggregates(db));

  const rows = db.prepare(
    'SELECT inputSnapshotJson, inputSnapshotSha256 FROM execution_operations ORDER BY id',
  ).all() as Array<{ inputSnapshotJson: string; inputSnapshotSha256: string }>;
  for (const row of rows) {
    assert.match(row.inputSnapshotSha256, /^[0-9a-f]{64}$/);
    assert.ok(!row.inputSnapshotJson.includes('base64,'));
    restoreStoredSnapshot(db, JSON.parse(row.inputSnapshotJson), row.inputSnapshotSha256);
  }
  assert.deepEqual(
    restoreStoredSnapshot(
      db,
      JSON.parse(rows.find(row => row.inputSnapshotJson.includes('"one"'))!.inputSnapshotJson),
      rows.find(row => row.inputSnapshotJson.includes('"one"'))!.inputSnapshotSha256,
    ),
    { prompt: 'one', images: [{ mimeType: 'image/png', imageUrl: shared }] },
  );

  console.log('execution payload migration tests passed');
} finally {
  db.close();
  if (previousRoot === undefined) delete process.env.CREATIVE_STUDIO_DATA_ROOT;
  else process.env.CREATIVE_STUDIO_DATA_ROOT = previousRoot;
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
