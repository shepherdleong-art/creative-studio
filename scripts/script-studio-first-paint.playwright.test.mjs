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
const narration = bundle(path.join(root, 'components/script-studio/ScriptNarration.tsx'));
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
if (window.workspace) view.cache.seed('step:script-workspace', window.workspace, 'project');
view.cache.seed('models:script', []);
const root = load(${dom}).createRoot(document.body.appendChild(document.createElement('main')));
window.showPanel = active => root.render(React.createElement(load(${context}).TeamViewContext.Provider, { value: view },
  React.createElement('div', { hidden: !active }, React.createElement(load(${panel}).default, { projectId: 'project', active }))));
if (window.layoutOnly) {
  window.testCache = view.cache;
  const session = { scope: 'employee', expiresAt: new Date(Date.now() + 60000).toISOString() };
  const targetProject = () => window.selectedProject;
  window.showLayout = projectId => root.render(React.createElement(load(${narration}).CachedScriptNarrationLayout,
    { cache: view.cache, session, projectId, targetProject }));
  window.selectedProject = 'project';
  window.showLayout('project');
  window.panelLoaded = () => Boolean(loaded[${panel}]);
} else window.showPanel(true);
`;

const fullScript = '这是已经保存的真实配音稿。';
const workspace = {
  scripts: [{ id: 'first', projectId: 'project', currentRevisionId: 'revision', currentRevision: { id: 'revision', revisionNumber: 1, contentJson: JSON.stringify({
    title: '第一条方案', fullScript, segments: [], targetDurationSec: 15,
  }) } }],
  tasks: [{ id: 'task', projectId: 'project', status: 'succeeded', mode: 'reuse', inputSnapshot: {}, stages: [] }],
  library: { id: 'library', revisionNumber: 1, sellingPoints: [{ id: 'point', title: '耐磨', usable: 1, evidenceGate: 'passed' }] },
};
const browser = await chromium.launch({ headless: true });
try {
  const layoutPage = await browser.newPage();
  const requests = [];
  const errors = [];
  layoutPage.on('pageerror', error => errors.push(error.message));
  await layoutPage.route('**/*', route => {
    if (route.request().url() === 'http://fixture.test/') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><main>当前步骤</main>' });
    }
    requests.push(route.request().url());
    return route.abort();
  });
  await layoutPage.goto('http://fixture.test/');
  await layoutPage.evaluate(() => {
    window.layoutOnly = true;
    const jobs = new Map();
    let next = 0;
    window.requestIdleCallback = callback => { jobs.set(++next, callback); return next; };
    window.cancelIdleCallback = id => { jobs.delete(id); };
    window.pendingIdle = () => jobs.size;
    window.releaseIdle = () => { for (const run of jobs.values()) run(); jobs.clear(); };
    window.lateIdle = () => Array.from(jobs.values()).at(-1);
  });
  await layoutPage.addScriptTag({ content: script });
  const pre = layoutPage.locator('[inert][aria-hidden="true"] pre');
  await expect(pre).toHaveText('');
  assert.equal(await layoutPage.evaluate(() => window.pendingIdle()), 0);
  const checks = await layoutPage.evaluate(data => {
    const results = {};
    const cache = window.testCache;
    const key = 'step:script-workspace';
    const node = document.querySelector('[inert] pre');
    const measured = window.measured = [];
    const bounds = node.getBoundingClientRect.bind(node);
    node.getBoundingClientRect = () => {
      const box = bounds();
      const range = document.createRange();
      range.selectNodeContents(node);
      measured.push([node.textContent, range.getBoundingClientRect().width > 0]);
      return box;
    };
    const publish = workspace => cache.write(cache.beginRead(key, 'project'), workspace);
    const valid = structuredClone(data);
    valid.scripts.push({ ...valid.scripts[0], currentRevision: { id: 'revision', contentJson: '{"fullScript":"第二条"}' } });
    for (const [name, change] of Object.entries({
      running: w => { w.tasks[0].status = 'running'; },
      partial: w => { w.tasks[0].status = 'partial'; },
      extraction: w => { w.tasks[0].inputSnapshot.extractOnly = true; },
      wrongTask: w => { w.tasks[0].projectId = 'other'; },
      wrongScript: w => { w.scripts[0].projectId = 'other'; },
      wrongRevision: w => { w.scripts[0].currentRevisionId = 'old'; },
      malformed: w => { w.scripts[0].currentRevision.contentJson = '{'; },
      oversized: w => { w.scripts[0].currentRevision.contentJson = JSON.stringify({ fullScript: '文'.repeat(4097) }); },
      oversizedJson: w => { w.scripts[0].currentRevision.contentJson = JSON.stringify({ fullScript: '短文', meta: 'x'.repeat(65536) }); },
    })) {
      const w = structuredClone(valid);
      change(w);
      publish(w);
      window.releaseIdle();
      results[name] = measured.length;
    }
    publish(valid);
    results.beforeIdle = measured.length;
    window.releaseIdle();
    results.ready = measured.slice();
    results.afterIdle = node.textContent;
    results.zeroHeight = node.parentElement.getBoundingClientRect().height === 0;
    results.visibleText = document.body.innerText.trim();
    results.editor = window.panelLoaded();
    results.controls = document.querySelectorAll('input, textarea, button, select, img, video, audio, iframe, canvas').length;
    publish(structuredClone(valid));
    const afterRevoke = window.lateIdle();
    cache.invalidateBusiness('project');
    afterRevoke();
    results.invalidated = measured.length;
    const style = document.createElement('style');
    style.textContent = '@font-face{font-family:Cold;src:url(/unused.woff2)} pre{font-family:Cold}';
    document.head.append(style);
    publish(valid);
    window.releaseIdle();
    results.missingFont = measured.length;
    style.remove();
    publish(structuredClone(valid));
    const afterNavigation = window.lateIdle();
    cache.navigate();
    afterNavigation();
    window.releaseIdle();
    results.navigated = measured.length;
    return results;
  }, workspace);
  assert.deepEqual(checks, {
    running: 0, partial: 0, extraction: 0, wrongTask: 0, wrongScript: 0, wrongRevision: 0, malformed: 0,
    oversized: 0, oversizedJson: 0, beforeIdle: 0, ready: [[fullScript, true]], afterIdle: '', zeroHeight: true,
    visibleText: '当前步骤', editor: false, controls: 0, invalidated: 1, missingFont: 1, navigated: 1,
  });
  await layoutPage.evaluate(data => {
    window.selectedProject = 'second';
    data.tasks[0].projectId = data.scripts[0].projectId = 'second';
    window.testCache.seed('step:script-workspace', data, 'second');
    window.showLayout('second');
  }, workspace);
  await expect.poll(() => layoutPage.evaluate(() => window.pendingIdle())).toBe(1);
  await layoutPage.evaluate(() => { window.stale = window.lateIdle(); });
  await expect(pre).toBeHidden();
  assert.ok(!(await layoutPage.locator('body').ariaSnapshot()).includes(fullScript));
  await layoutPage.evaluate(() => { window.testCache.removeProject('second'); window.stale(); });
  await expect(pre).toHaveText('');
  await layoutPage.evaluate(data => {
    const cache = window.testCache;
    cache.restoreProject('second');
    data.tasks[0].projectId = data.scripts[0].projectId = 'second';
    const key = 'step:script-workspace';
    cache.write(cache.beginRead(key, 'second'), data);
    const outstanding = window.lateIdle();
    cache.bind('other-employee');
    cache.seed(key, data, 'second');
    outstanding();
  }, workspace);
  await expect(pre).toHaveText('');
  assert.equal(await layoutPage.evaluate(() => window.measured.length), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  await layoutPage.close();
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
    const steps = page.getByRole('group', { name: '脚本生成步骤' });
    for (const name of ['1 上传详情页', '2 挑选模板与生成']) {
      const completed = steps.getByRole('button', { name, exact: true });
      await expect(completed.locator('svg[aria-hidden="true"]')).toHaveCount(1);
      await expect(completed).not.toContainText('✓');
    }
    const current = steps.getByRole('button', { name: '3 脚本方案', exact: true });
    await expect(current).toHaveAttribute('aria-current', 'step');
    await expect(current.locator('[aria-hidden="true"]')).toHaveText('3');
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
  console.log('script-studio-first-paint: isolated cached text layout, desktop and narrow editors passed');
} finally {
  await browser.close();
}
