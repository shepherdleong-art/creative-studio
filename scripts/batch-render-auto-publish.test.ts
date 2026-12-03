import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';

register('./typescript-extension-loader.mjs', import.meta.url);

delete process.env.CREATIVE_STUDIO_MEDIA_CONCURRENCY;
delete process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-render-auto-publish-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;

const { getMediaResourceSnapshot } = await import('../lib/media-core/media-resource-gate.ts');
assert.equal(getMediaResourceSnapshot().capacity, 2, 'default media concurrency should allow 2 parallel renders');

const { getDb, closeDb } = await import('../lib/db.ts');
const { ensureBatchSchemaReady } = await import('../lib/batch-production/schema.ts');
const { createBatchProduction, createBatchProductionVersion } = await import('../lib/batch-production/versions.ts');
const { createProjectScript, snapshotScriptIntoBatch } = await import('../lib/batch-production/scripts.ts');
const { createOutputPlansForSnapshot, createOutputVersion } = await import('../lib/batch-production/plans.ts');
const { createBatchTask } = await import('../lib/batch-production/tasks.ts');
const { runPendingOnce } = await import('../lib/batch-production/runner.ts');

const db = getDb();
const readiness = await ensureBatchSchemaReady({ db, backupRoot: path.join(root, 'backups') });
assert.notEqual(readiness.state, 'compatibility_only');

db.prepare("INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES ('p1', 'test', '', 'k', 'm')").run();
db.prepare("INSERT INTO projects (id, name, productCode, providerId, model, prompt) VALUES ('proj-auto', '测试项目', 'XQ22A', 'p1', 'm', '')").run();

const batchId = createBatchProduction(db, 'proj-auto', '批次1');
const batchVersionId = createBatchProductionVersion(db, batchId, { copyCount: 2 });
const scriptId = createProjectScript(db, 'proj-auto', {
  sourceKind: 'script_draft',
  sourceId: 's-1',
  title: '脚本1',
  bodyText: JSON.stringify({ segments: [{ id: 'seg-1', text: '正文', startUs: 0, endUs: 2_000_000 }] }),
  sourceVersion: 'v1',
});
const snapshotId = snapshotScriptIntoBatch(db, batchVersionId, { scriptId, copyCount: 2 });
const [plan1, plan2] = createOutputPlansForSnapshot(db, batchVersionId, snapshotId);
const ver1 = createOutputVersion(db, plan1, { arrangementJson: {} });
const ver2 = createOutputVersion(db, plan2, { arrangementJson: {} });

// 1. afterSucceeded runs AFTER task status is committed as succeeded
const task1 = createBatchTask(db, 'proj-auto', {
  batchId,
  workType: 'render',
  targetKind: 'output_version',
  targetId: ver1,
});

let statusObservedInAfterSucceeded: string | null = null;
const handled1 = await runPendingOnce({
  db,
  workerId: 'w-auto-1',
  concurrency: 1,
  executors: [{
    workTypes: ['render'],
    async execute() {
      return {
        resultJson: { ok: true },
        afterSucceeded: async () => {
          const row = db.prepare('SELECT status FROM batch_tasks WHERE id = ?').get(task1) as { status: string } | undefined;
          statusObservedInAfterSucceeded = row?.status ?? null;
        },
      };
    },
  }],
});
assert.equal(handled1, 1);
assert.equal(statusObservedInAfterSucceeded, 'succeeded', 'afterSucceeded must observe committed succeeded status');

// 2. A failure inside afterSucceeded logs a warning without failing the succeeded render task
const task2 = createBatchTask(db, 'proj-auto', {
  batchId,
  workType: 'render',
  targetKind: 'output_version',
  targetId: ver2,
});
const warnings: string[] = [];
const handled2 = await runPendingOnce({
  db,
  workerId: 'w-auto-2',
  concurrency: 1,
  log: (entry) => {
    if (entry.level === 'warn') warnings.push(entry.message);
  },
  executors: [{
    workTypes: ['render'],
    async execute() {
      return {
        resultJson: { ok: true },
        afterSucceeded: async () => {
          throw new Error('simulated publish error');
        },
      };
    },
  }],
});
assert.equal(handled2, 1);
const task2Row = db.prepare('SELECT status FROM batch_tasks WHERE id = ?').get(task2) as { status: string };
assert.equal(task2Row.status, 'succeeded', 'afterSucceeded failure must not fail the succeeded render task');
assert.ok(warnings.some((msg) => msg.includes('simulated publish error')), 'afterSucceeded failure should be logged as warning');

closeDb();
fs.rmSync(root, { recursive: true, force: true });
console.log('batch-render-auto-publish.test.ts passed');
