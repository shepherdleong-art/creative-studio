import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server.js';

register('./typescript-extension-loader.mjs', import.meta.url);
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === 'next/server' ? 'next/server.js' : specifier, context);
  }
`), import.meta.url);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-detail-bundle-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';

const { getDb, closeDb } = await import('../lib/db.ts');
const detailRoute = await import('../app/api/projects/[id]/route.ts');
const queueRoute = await import('../app/api/projects/[id]/run/route.ts');
const progressRoute = await import('../app/api/projects/[id]/workbench-progress/route.ts');
const referenceRoute = await import('../app/api/projects/[id]/scene-references/route.ts');
const { runQueue, pauseQueue } = await import('../lib/queue.ts');
const db = getDb();
const id = 'bundle-project';
const providerSecret = ['bundle-fixture', 'secret-sentinel'].join('-');
const context = { params: Promise.resolve({ id }) };

async function read(
  route: { GET: (request: NextRequest, routeContext: typeof context) => Promise<Response> },
  suffix = '',
) {
  const response = await route.GET(new NextRequest(`http://localhost/api/projects/${id}${suffix}`), context);
  assert.equal(response.status, 200);
  return response.json();
}

async function readDetailWithQueries(suffix = '') {
  const statements: string[] = [];
  const prepare = db.prepare;
  db.prepare = ((sql: string) => {
    statements.push(sql);
    return prepare.call(db, sql);
  }) as typeof db.prepare;
  try {
    return { body: await read(detailRoute, suffix), statements };
  } finally {
    db.prepare = prepare;
  }
}

try {
  db.prepare('INSERT INTO providers (id, name, baseUrl, apiKey, model) VALUES (?, ?, ?, ?, ?)')
    .run('fixture', '测试模型', 'http://127.0.0.1:9', providerSecret, 'gpt-image-2');
  for (const projectId of [id, 'other-project']) {
    db.prepare('INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, projectId, 'fixture', 'gpt-image-2', '');
    db.prepare("INSERT INTO image_assets (id, projectId, role, filename, path) VALUES (?, ?, 'output', ?, ?)")
      .run(`image-${projectId}`, projectId, `${projectId}.png`, path.join(root, `${projectId}.png`));
  }
  for (const [refId, projectId, status, createdAt] of [
    ['first-active', id, 'active', '2026-01-01'],
    ['archived', id, 'archived', '2026-02-01'],
    ['last-active', id, 'active', '2026-03-01'],
    ['other-active', 'other-project', 'active', '2026-04-01'],
  ]) {
    db.prepare('INSERT INTO scene_references (id, projectId, imageAssetId, name, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(refId, projectId, `image-${projectId}`, refId, status, createdAt);
  }
  const defaultDetail = await readDetailWithQueries();
  const bundled = await readDetailWithQueries('?include=workbench');
  const { queueStatus, workbenchProgress, sceneReferences, ...detail } = bundled.body;
  assert.equal(queueStatus, 'idle');
  assert.deepEqual(await read(queueRoute, '/run'), { queueStatus });
  assert.deepEqual(await read(progressRoute, '/workbench-progress'), workbenchProgress);
  const independentReferences = await read(referenceRoute, '/scene-references');
  assert.deepEqual(independentReferences.map((ref: { id: string }) => ref.id), ['last-active', 'archived', 'first-active']);
  assert.deepEqual(sceneReferences, [independentReferences[0], independentReferences[2]]);
  assert.deepEqual(detail, defaultDetail.body);
  const progressQueries = (sql: string) => /\bAS sceneRefs\b/.test(sql);
  const referenceQueries = (sql: string) => /\bFROM scene_references sr\b/.test(sql);
  for (const query of [progressQueries, referenceQueries]) {
    assert.equal(defaultDetail.statements.filter(query).length, 0);
    assert.equal(bundled.statements.filter(query).length, 1);
  }
  assert.deepEqual(bundled.statements.slice(0, defaultDetail.statements.length), defaultDetail.statements);
  assert.equal(detail.provider.hasApiKey, true);
  assert.ok(!JSON.stringify(bundled.body).includes(providerSecret));

  // Queue startup yields before completing its empty worker pool. Read the
  // response during that turn, then start a separate paused interval.
  const options = { projectId: id, concurrency: 1, timeoutMs: 1000, maxAttempts: 1 };
  const running = runQueue(options);
  const [runningBundle, runningStatus] = await Promise.all([
    read(detailRoute, '?include=workbench'), read(queueRoute, '/run'),
  ]);
  assert.equal(runningBundle.queueStatus, 'running');
  assert.deepEqual(runningStatus, { queueStatus: 'running' });
  await running;
  const paused = runQueue(options);
  pauseQueue(id);
  const [pausedBundle, pausedStatus] = await Promise.all([
    read(detailRoute, '?include=workbench'), read(queueRoute, '/run'),
  ]);
  assert.equal(pausedBundle.queueStatus, 'paused');
  assert.deepEqual(pausedStatus, { queueStatus: 'paused' });
  await paused;
} finally {
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('project detail bundle tests passed');
