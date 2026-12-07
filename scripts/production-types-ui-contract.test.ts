/**
 * 生产类型「AI主图」：三处入口共用同一枚举（01 号票）。
 *
 * 三处下拉框（常规新建项目 / 一键成片新建项目 / 项目信息编辑弹窗）都必须从
 * `PRODUCTION_TYPES` 渲染选项，禁止在页面里硬编码第二份列表；服务端错误必须
 * 映射成 400 `invalid_project_info`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');

const { PRODUCTION_TYPES } = await import('../lib/project-production-identity.ts');

assert.deepEqual(
  [...PRODUCTION_TYPES],
  ['新品种草', 'AI种草', 'AI主图'],
  '「AI主图」必须与现有两项并列，并追加在末尾',
);

const entryPoints = [
  ['常规新建项目', 'app/(workspace)/projects/new/page.tsx'],
  ['一键成片新建项目', 'app/(workspace)/one-click-film/new/page.tsx'],
  ['项目信息编辑弹窗', 'components/ProjectInfoDialog.tsx'],
] as const;
for (const [label, file] of entryPoints) {
  assert.match(read(file), /PRODUCTION_TYPES\.map\(/, `${label}的生产类型选项必须由共享常量渲染，不得硬编码`);
}

// 一键成片与常规项目共用 POST /api/projects：workflowType 分支必须透传生产类型。
const postSource = read('app/api/projects/route.ts');
assert.match(postSource, /productionType: submitted\.productionType/, '一键成片建项目必须把生产类型交给统一身份校验');

console.log('production types UI contract tests passed');
