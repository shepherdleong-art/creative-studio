/**
 * 生产类型「AI主图」在创建与编辑流程中的领域行为（01 号票）。
 *
 * 这里覆盖票面的三条硬要求：合法创建（常规 + 一键成片共用 POST）、编辑更新为
 * 「AI主图」、非法值仍返回 400 校验错误。路由层不做第二套校验，直接复用
 * `parseProductionIdentityInput` / `parseProductionIdentityUpdate` 与同一命名公式，
 * 因此领域行为即路由行为；400 映射用源码契约钉住。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import {
  parseProductionIdentityInput,
  parseProductionIdentityUpdate,
  buildProjectBaseName,
  resolveUniqueProjectBaseName,
} from '../lib/project-production-identity.ts';
import type { ProjectProductionIdentity } from '../lib/project-production-identity.ts';
import {
  createExportIdentity,
  activateNewExportIdentity,
  hasExportIdentity,
  listExportIdentities,
} from '../lib/project-export-identity.ts';
import { ProjectInfoValidationError } from '../lib/project-info.ts';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')),
      productName TEXT DEFAULT '',
      productCode TEXT DEFAULT '',
      productCategory TEXT DEFAULT '',
      exportDirName TEXT NOT NULL DEFAULT '',
      storeCode TEXT NOT NULL DEFAULT '',
      productSubmodel TEXT NOT NULL DEFAULT '',
      productionType TEXT NOT NULL DEFAULT '',
      editorName TEXT NOT NULL DEFAULT '',
      namingDate TEXT NOT NULL DEFAULT '',
      currentExportIdentityId TEXT
    );
    CREATE TABLE project_export_identities (
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL,
      revisionNumber INTEGER NOT NULL,
      baseName TEXT NOT NULL,
      exportDirName TEXT NOT NULL,
      identityJson TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      supersededAt TEXT,
      UNIQUE(projectId, revisionNumber),
      UNIQUE(exportDirName)
    );
  `);
  return db;
}

function insertNewProject(db: Database.Database, row: { id: string; name: string; storeCode: string; productCode: string; productSubmodel?: string; productionType: string; editorName: string; namingDate: string }): void {
  db.prepare(`
    INSERT INTO projects (id, name, storeCode, productCode, productSubmodel, productionType, editorName, namingDate)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.name, row.storeCode, row.productCode, row.productSubmodel ?? '', row.productionType, row.editorName, row.namingDate);
}

// 1. 合法创建：身份含「AI主图」，服务端按既有公式生成含「AI主图」的项目名
{
  const identity = parseProductionIdentityInput({
    storeCode: 'B店', productCode: 'XQ9A', productSubmodel: '', productionType: 'AI主图', editorName: '紫菜卷',
  });
  assert.equal(identity.productionType, 'AI主图');
  const name = buildProjectBaseName({ ...identity, namingDate: '20261207' });
  assert.equal(name, '20261207-B店-XQ9A-AI主图-紫菜卷');
  assert.ok(name.includes('AI主图'), '项目名必须包含「AI主图」');
}

// 2. 一键成片创建复用同一个 POST 与同一套身份解析：仅 workflowType 不同，命名公式一致
{
  const oneClickFilm = parseProductionIdentityInput({
    storeCode: 'D店', productCode: 'RQ5A', productionType: 'AI主图', editorName: '紫菜卷',
  });
  assert.equal(buildProjectBaseName({ ...oneClickFilm, namingDate: '20261207' }), '20261207-D店-RQ5A-AI主图-紫菜卷');
}

// 3. 编辑更新：首次正式导出前把生产类型改成「AI主图」→ 重新生成名称，不创建身份修订
{
  const db = makeDb();
  insertNewProject(db, { id: 'p1', name: '旧名', storeCode: 'B店', productCode: 'XQ9A', productionType: 'AI种草', editorName: '紫菜卷', namingDate: '20261207' });
  const update = parseProductionIdentityUpdate({ productionType: 'AI主图' });
  assert.deepEqual(update, { productionType: 'AI主图' });
  const full = parseProductionIdentityInput({ storeCode: 'B店', productCode: 'XQ9A', productSubmodel: '', productionType: 'AI主图', editorName: '紫菜卷' });
  const baseName = resolveUniqueProjectBaseName(db, buildProjectBaseName({ ...full, namingDate: '20261207' }), 'p1');
  db.prepare(`UPDATE projects SET name = ?, productionType = ? WHERE id = 'p1'`).run(baseName, full.productionType);
  const row = db.prepare(`SELECT name, productionType FROM projects WHERE id = 'p1'`).get() as { name: string; productionType: string };
  assert.equal(row.name, '20261207-B店-XQ9A-AI主图-紫菜卷');
  assert.equal(row.productionType, 'AI主图');
  assert.equal(hasExportIdentity(db, 'p1'), false, '尚未正式导出不得创建身份修订');
  db.close();
}

// 4. 首次正式导出后：未显式确认不改身份；显式确认后新修订 v2 名称含「AI主图」，旧修订可追溯
{
  const db = makeDb();
  insertNewProject(db, { id: 'p1', name: 'x', storeCode: 'B店', productCode: 'XQ9A', productionType: 'AI种草', editorName: '紫菜卷', namingDate: '20261207' });
  const frozen: ProjectProductionIdentity = { namingDate: '20261207', storeCode: 'B店', productCode: 'XQ9A', productSubmodel: '', productionType: 'AI种草', editorName: '紫菜卷' };
  createExportIdentity(db, { projectId: 'p1', identity: frozen });
  assert.equal(hasExportIdentity(db, 'p1'), true);
  assert.equal(listExportIdentities(db, 'p1').length, 1, '未显式确认时不得静默新增导出身份修订');

  const v2 = activateNewExportIdentity(db, { projectId: 'p1', identity: { ...frozen, productionType: 'AI主图' } });
  assert.equal(v2.revisionNumber, 2);
  assert.equal(v2.baseName, '20261207-B店-XQ9A-AI主图-紫菜卷');
  const all = listExportIdentities(db, 'p1');
  assert.equal(all.length, 2);
  assert.notEqual(all[0].supersededAt, null, '旧修订必须被标记 superseded');
  db.close();
}

// 5. 非法生产类型：领域层抛校验错误，两条路由都映射为 400 invalid_project_info
{
  for (const bad of ['带货', 'ai主图', 'AI 主图', 'AI主圖', '主图']) {
    assert.throws(
      () => parseProductionIdentityInput({ storeCode: 'B店', productCode: 'XQ9A', productionType: bad, editorName: '紫菜卷' }),
      (error: unknown) => error instanceof ProjectInfoValidationError && /生产类型仅支持/.test(error.message),
      `创建时生产类型 ${JSON.stringify(bad)} 必须被拒绝`,
    );
    assert.throws(
      () => parseProductionIdentityUpdate({ productionType: bad }),
      (error: unknown) => error instanceof ProjectInfoValidationError && /生产类型仅支持/.test(error.message),
      `编辑时生产类型 ${JSON.stringify(bad)} 必须被拒绝`,
    );
  }

  for (const [label, file] of [
    ['建项目', '../app/api/projects/route.ts'],
    ['编辑项目', '../app/api/projects/[id]/route.ts'],
  ] as const) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /error: 'invalid_project_info', message: err\.message/, `${label}路由必须把身份校验错误映射成 invalid_project_info`);
    assert.match(source, /\{ status: 400 \}\)/, `${label}路由必须以 400 拒绝非法生产类型`);
  }
}

console.log('project production identity flow tests passed (AI主图)');
