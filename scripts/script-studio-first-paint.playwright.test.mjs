// Run from source: node scripts/script-studio-first-paint.playwright.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const modules = new Map();
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, code: '', deps: {} };
  modules.set(filename, entry);
  const source = fs.readFileSync(filename, 'utf8');
  entry.code = /\.tsx?$/.test(filename) ? ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText : source;
  for (const [, name] of entry.code.matchAll(/require\(["']([^"']+)["']\)/g)) {
    if (name === 'next/link' || name === 'next/navigation') continue;
    const base = name.startsWith('@/') ? path.resolve(root, name.slice(2))
      : name.startsWith('.') ? path.resolve(path.dirname(filename), name) : null;
    const resolved = base && ['', '.ts', '.tsx', '.js'].map(ext => base + ext).find(file => fs.existsSync(file) && fs.statSync(file).isFile());
    entry.deps[name] = bundle(resolved || createRequire(filename).resolve(name));
  }
  return entry.id;
}
const panel = bundle(path.join(root, 'components/script-studio/ScriptStudioPanel.tsx'));
const context = bundle(path.join(root, 'components/team/TeamViewContext.tsx'));
const cache = bundle(path.join(root, 'lib/team-view-cache.ts'));
const react = bundle(require.resolve('react'));
const dom = bundle(require.resolve('react-dom/client'));
const script = `
const process = { env: { NODE_ENV: 'production' } };
const modules = {${[...modules.values()].map(m => `${m.id}:[function(require,module,exports){${m.code}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const loaded = {};
function load(id) {
  if (id === undefined) return {};
  if (loaded[id]) return loaded[id].exports;
  const module = loaded[id] = { exports: {} };
  const [factory, deps] = modules[id];
  factory(name => load(deps[name]), module, module.exports);
  return module.exports;
}
const React = load(${react}), view = { cache: new (load(${cache}).TeamViewCache)('employee') };
view.cache.seed('step:script-workspace', window.workspace, 'project');
view.cache.seed('models:script', []);
const root = load(${dom}).createRoot(document.body.appendChild(document.createElement('main')));
window.showPanel = active => root.render(React.createElement(load(${context}).TeamViewContext.Provider, { value: view },
  React.createElement('div', { hidden: !active }, React.createElement(load(${panel}).default, { projectId: 'project', active }))));
window.showPanel(true);
`;

const fullScript = '这是已经保存的真实配音稿。';
const workspace = {
  scripts: [{ id: 'first', currentRevision: { revisionNumber: 1, contentJson: JSON.stringify({
    title: '第一条方案', fullScript, segments: [], targetDurationSec: 15,
  }) } }],
  tasks: [{ id: 'task', status: 'succeeded', mode: 'reuse', inputSnapshot: {}, stages: [] }],
  library: { id: 'library', revisionNumber: 1, sellingPoints: [{ id: 'point', title: '耐磨', usable: 1, evidenceGate: 'passed' }] },
};
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [1280, 768]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    const reads = [];
    let saved;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>脚本首屏</title>' });
      if (pathname.endsWith('/workspace')) {
        reads.push(pathname);
        return route.fulfill({ json: workspace });
      }
      if (pathname.endsWith('/scripts/first') && route.request().method() === 'POST') {
        saved = route.request().postDataJSON();
        return route.fulfill({ json: {} });
      }
      if (pathname.endsWith('/scripts')) return route.fulfill({ json: { scripts: workspace.scripts } });
      throw new Error('Unexpected fixture request: ' + pathname);
    });
    await page.goto('http://fixture.test/');
    await page.evaluate(data => {
      window.workspace = data;
      const frames = window.framesToPaint = new Map();
      let next = 0;
      window.requestAnimationFrame = callback => { frames.set(++next, callback); return next; };
      window.cancelAnimationFrame = id => frames.delete(id);
      window.paint = () => {
        const callbacks = [...frames.values()];
        frames.clear();
        for (const callback of callbacks) callback(performance.now());
      };
    }, workspace);
    await page.addScriptTag({ content: script });
    const library = page.getByTestId('selling-point-library');
    const editor = page.getByRole('textbox', { name: '完整配音稿（可手改）' });
    await expect(page.locator('article pre')).toHaveText(fullScript);
    await expect(page.getByTestId('script-live-metrics')).toHaveCount(0);
    await expect(library).toHaveCount(width === 768 ? 1 : 0);
    await expect(page.getByRole('button', { name: '版本历史' })).toHaveCount(0);
    if (width === 768) {
      await library.getByRole('button', { name: '展开卖点' }).dispatchEvent('click');
      await expect(library.getByRole('heading', { name: '耐磨' })).toBeVisible();
    }
    await page.getByRole('button', { name: '编辑', exact: true }).dispatchEvent('click');
    await expect(editor).toHaveValue(fullScript);
    await editor.focus();
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('未保存修改');
    const draft = fullScript + '未保存修改';
    await expect(editor).toHaveValue(draft);
    const characterCount = draft.replace('。', '').length;
    await expect(page.getByTestId('script-character-count')).toHaveText(String(characterCount));
    await expect.poll(() => page.evaluate(() => window.framesToPaint.size)).toBeGreaterThan(0);
    await page.evaluate(() => window.showPanel(false));
    await expect.poll(() => page.evaluate(() => window.framesToPaint.size)).toBe(0);
    await page.evaluate(() => window.paint());
    assert.deepEqual(reads, []);
    await page.evaluate(() => window.showPanel(true));
    await expect(editor).toHaveValue(draft);
    await expect.poll(() => page.evaluate(() => window.framesToPaint.size)).toBeGreaterThan(0);
    await page.evaluate(() => window.paint());
    await expect(library.getByTestId('selling-point-summary')).toContainText('1 个有效卖点');
    await expect(page.getByRole('button', { name: '版本历史' })).toBeVisible();
    if (width === 768) await expect(library.getByRole('heading', { name: '耐磨' })).toBeVisible();
    await expect.poll(() => reads.length).toBe(1);
    await expect(editor).toHaveValue(draft);
    await page.getByRole('button', { name: '保存为新版本' }).dispatchEvent('click');
    await expect.poll(() => saved?.contentJson.fullScript).toBe(draft);
    assert.equal(saved.contentJson.contentCharacterCount, characterCount);
    assert.equal(saved.origin, 'manual_edit');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('script-studio-first-paint: desktop and narrow layouts passed');
} finally {
  await browser.close();
}
