import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { projectThumbnailSubquery } from '../lib/project-thumbnail-query.ts';

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, workflowType TEXT NOT NULL);
    CREATE TABLE image_assets (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      role TEXT NOT NULL,
      filename TEXT NOT NULL,
      path TEXT NOT NULL,
      usage TEXT,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE team_resource_scopes (
      resourceType TEXT NOT NULL,
      resourceId TEXT NOT NULL,
      deletedAt TEXT
    );
  `);
  return db;
}

function insertImage(
  db: Database.Database,
  image: { id: string; projectId: string; role: string; usage: string; path: string; createdAt: string },
) {
  db.prepare(`
    INSERT INTO image_assets (id, projectId, role, filename, path, usage, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    image.id,
    image.projectId,
    image.role,
    image.path.split('/').at(-1),
    image.path,
    image.usage,
    image.createdAt,
  );
}

function thumbnailPath(db: Database.Database, projectId: string, team = false) {
  return db.prepare(`
    SELECT ${projectThumbnailSubquery({ projectIdExpression: 'p.id', team })} AS thumbnailPath
    FROM projects p
    WHERE p.id = ?
  `).pluck().get(projectId) as string | null;
}

function insertImageScope(db: Database.Database, imageId: string, deletedAt: string | null = null) {
  db.prepare(`
    INSERT INTO team_resource_scopes (resourceType, resourceId, deletedAt)
    VALUES ('image', ?, ?)
  `).run(imageId, deletedAt);
}

const db = createDb();
try {
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('regular', 'complex_product')").run();
  insertImage(db, {
    id: 'regular-seed', projectId: 'regular', role: 'input', usage: 'scene_seed',
    path: 'inputs/regular-seed.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  insertImage(db, {
    id: 'regular-scene', projectId: 'regular', role: 'output', usage: 'scene_gen',
    path: 'outputs/regular-scene.png', createdAt: '2026-12-02T00:00:00.000Z',
  });
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('one-click', 'one_click_film')").run();
  insertImage(db, {
    id: 'one-click-seed', projectId: 'one-click', role: 'input', usage: 'scene_seed',
    path: 'inputs/one-click-seed.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('detail-only', 'one_click_film')").run();
  insertImage(db, {
    id: 'detail-only-page', projectId: 'detail-only', role: 'input', usage: 'detail_page',
    path: 'inputs/detail-only-page.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('ordered-seeds', 'one_click_film')").run();
  insertImage(db, {
    id: 'seed-later', projectId: 'ordered-seeds', role: 'input', usage: 'scene_seed',
    path: 'inputs/seed-later.png', createdAt: '2026-12-03T00:00:00.000Z',
  });
  insertImage(db, {
    id: 'seed-first', projectId: 'ordered-seeds', role: 'input', usage: 'scene_seed',
    path: 'inputs/seed-first.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('soft-deleted-first', 'one_click_film')").run();
  insertImage(db, {
    id: 'deleted-first', projectId: 'soft-deleted-first', role: 'input', usage: 'scene_seed',
    path: 'inputs/deleted-first.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  insertImage(db, {
    id: 'active-second', projectId: 'soft-deleted-first', role: 'input', usage: 'scene_seed',
    path: 'inputs/active-second.png', createdAt: '2026-12-02T00:00:00.000Z',
  });
  insertImageScope(db, 'deleted-first', '2026-12-03T00:00:00.000Z');
  insertImageScope(db, 'active-second');
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('deleted-scene', 'one_click_film')").run();
  insertImage(db, {
    id: 'deleted-scene-output', projectId: 'deleted-scene', role: 'output', usage: 'scene_gen',
    path: 'outputs/deleted-scene-output.png', createdAt: '2026-12-01T00:00:00.000Z',
  });
  insertImage(db, {
    id: 'active-scene-seed', projectId: 'deleted-scene', role: 'input', usage: 'scene_seed',
    path: 'inputs/active-scene-seed.png', createdAt: '2026-12-02T00:00:00.000Z',
  });
  insertImageScope(db, 'deleted-scene-output', '2026-12-03T00:00:00.000Z');
  insertImageScope(db, 'active-scene-seed');
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('empty-project', 'one_click_film')").run();
  db.prepare("INSERT INTO projects (id, workflowType) VALUES ('regular-input-only', 'complex_product')").run();
  insertImage(db, {
    id: 'regular-input-only-seed', projectId: 'regular-input-only', role: 'input', usage: 'scene_seed',
    path: 'inputs/regular-input-only-seed.png', createdAt: '2026-12-01T00:00:00.000Z',
  });

  assert.equal(thumbnailPath(db, 'regular'), 'outputs/regular-scene.png');
  assert.equal(thumbnailPath(db, 'regular-input-only'), null, '常规项目没有 scene_gen 时不得回退上传图');
  assert.equal(thumbnailPath(db, 'one-click'), 'inputs/one-click-seed.png');
  assert.equal(thumbnailPath(db, 'detail-only'), 'inputs/detail-only-page.png');
  assert.equal(thumbnailPath(db, 'ordered-seeds'), 'inputs/seed-first.png');
  assert.equal(thumbnailPath(db, 'soft-deleted-first'), 'inputs/deleted-first.png');
  assert.equal(thumbnailPath(db, 'soft-deleted-first', true), 'inputs/active-second.png');
  assert.equal(thumbnailPath(db, 'deleted-scene', true), 'inputs/active-scene-seed.png');
  assert.equal(thumbnailPath(db, 'empty-project'), null);
  console.log('one-click film thumbnail tests passed');
} finally {
  db.close();
}
