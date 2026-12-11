// Run: node scripts/packaging-preview-text-sync.playwright.test.mjs
// Real iframe DOM text sync used by the single-film packaging preview.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { chromium } from 'playwright';

const root = process.cwd();
const modules = new Map();
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(filename, entry);
  const raw = fs.readFileSync(filename, 'utf8');
  entry.source = /\.tsx?$/.test(filename) ? ts.transpileModule(raw, {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText : raw;
  const require = createRequire(filename);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const local = request.startsWith('@/') ? path.join(root, request.slice(2))
      : request.startsWith('.') ? path.resolve(path.dirname(filename), request) : null;
    const resolved = local && ['', '.ts', '.tsx', '.js'].map((extension) => local + extension)
      .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    entry.deps[request] = bundle(resolved || require.resolve(request));
  }
  return entry.id;
}

const geometryId = bundle(path.join(root, 'components/packaging/usePackagingPreviewGeometry.ts'));
const require = createRequire(import.meta.url);
const reactId = bundle(require.resolve('react'));
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map((module) => `${module.id}:[function(require,module,exports){${module.source}\n},${JSON.stringify(module.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const module=cache[id]={exports:{}};const [fn,deps]=modules[id];fn((request)=>load(deps[request]),module,module.exports);return module.exports;}
load(${reactId});
window.syncPackagingPreviewText=load(${geometryId}).syncPackagingPreviewText;
`;

const server = http.createServer((request, response) => {
  if (request.url === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.end(script);
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><html><head><meta charset="utf-8"></head><body>
    <iframe id="overlay" srcdoc="<!doctype html><html><body>
      <div data-point-id='cover:title' data-text='旧标题'><span class='ch' data-ch='旧' style='transform:rotate(-4deg)'>旧</span><span class='ch' data-ch='标' style='transform:rotate(3deg)'>标</span><span class='ch' data-ch='题' style='transform:rotate(-1deg)'>题</span></div>
      <div data-point-id='cover:subtitle'><span id='subtitle'>旧副标题</span><i class='brush'></i></div>
      <div data-point-id='cover:point1'><span class='ptxt'>旧卖点</span></div>
      <div data-point-id='cue:p1'><span class='ptxt'>旧正片卖点</span></div>
      <script>window.refitCount=0;window.__pointLayout={refit:function(){window.refitCount+=1;}};<\/script>
    </body></html>"></iframe>
    <script src="/fixture.js"></script>
  </body></html>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => document.querySelector('#overlay')?.contentDocument?.querySelector('[data-point-id="cover:title"]'));
  const result = await page.evaluate(() => {
    const frame = document.querySelector('#overlay');
    window.syncPackagingPreviewText(frame,
      { title: '新标题', subtitle: '', point1: '新卖点', point2: '', point3: '' },
      [{ id: 'p1', text: '新正片卖点', startSec: 1, endSec: 2 }]);
    const doc = frame.contentDocument;
    const title = doc.querySelector('[data-point-id="cover:title"]');
    const subtitle = doc.querySelector('[data-point-id="cover:subtitle"]');
    const point1 = doc.querySelector('[data-point-id="cover:point1"]');
    const cue = doc.querySelector('[data-point-id="cue:p1"]');
    return {
      title: title.textContent,
      titleData: title.dataset.text,
      titleChars: [...title.querySelectorAll('.ch')].map((char) => char.textContent).join(''),
      titleStyle: title.querySelector('.ch').getAttribute('style'),
      subtitle: subtitle.querySelector('#subtitle').textContent,
      subtitlePlaceholder: subtitle.dataset.placeholder,
      subtitleKeepsBrush: Boolean(subtitle.querySelector('.brush')),
      point1: point1.querySelector('.ptxt').textContent,
      point1KeepsChild: Boolean(point1.querySelector('.ptxt')),
      cue: cue.querySelector('.ptxt').textContent,
      cueKeepsChild: Boolean(cue.querySelector('.ptxt')),
      refitCount: frame.contentWindow.refitCount,
    };
  });
  assert.deepEqual(result, {
    title: '新标题',
    titleData: '新标题',
    titleChars: '新标题',
    titleStyle: 'transform:rotate(-4deg)',
    subtitle: '副标题需修改',
    subtitlePlaceholder: '1',
    subtitleKeepsBrush: true,
    point1: '新卖点',
    point1KeepsChild: true,
    cue: '新正片卖点',
    cueKeepsChild: true,
    refitCount: 1,
  });
  console.log('packaging preview text sync browser regression passed');
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
