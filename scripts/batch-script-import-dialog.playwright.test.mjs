// Run: node scripts/batch-script-import-dialog.playwright.test.mjs
// Real BatchScriptImportDialog in Chromium; no app service or user DB.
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

const dialogId = bundle(path.join(root, 'components/batch-production/BatchScriptImportDialog.tsx'));
const require = createRequire(import.meta.url);
const reactId = bundle(require.resolve('react'));
const domId = bundle(require.resolve('react-dom/client'));
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map((module) => `${module.id}:[function(require,module,exports){${module.source}\n},${JSON.stringify(module.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const module=cache[id]={exports:{}};const [fn,deps]=modules[id];fn((request)=>load(deps[request]),module,module.exports);return module.exports;}
const React=load(${reactId}), Dialog=load(${dialogId}).BatchScriptImportDialog, dom=load(${domId});
window.fetchCalls=[];window.closedCount=0;window.createdCount=0;window.updatedIds=[];
window.fetchDelay=0;
window.fetch=async(url,init)=>{window.fetchCalls.push({url:String(url),method:init?.method||'GET',body:init?.body});if(window.fetchDelay)await new Promise((resolve)=>setTimeout(resolve,window.fetchDelay));return {ok:true,status:200,json:async()=>({created:[{id:'created-1',title:'标题'}]})};};
function App(){
  const [open,setOpen]=React.useState(true);
  const [editScript,setEditScript]=React.useState(null);
  window.__openNew=()=>{setEditScript(null);setOpen(true);};
  window.__openEdit=(script)=>{setEditScript(script);setOpen(true);};
  return React.createElement(Dialog,{
    open,projectId:'project-1',editScript,
    onClose:()=>{setOpen(false);window.closedCount+=1;},
    onCreated:()=>{window.createdCount+=1;},
    onUpdated:(id)=>{window.updatedIds.push(id);},
  });
}
dom.createRoot(document.getElementById('root')).render(React.createElement(App));
`;

const server = http.createServer((request, response) => {
  if (request.url === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.end(script);
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}textarea{white-space:pre-wrap}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.getByRole('dialog').waitFor();

  const title = page.getByLabel('脚本标题');
  const duration = page.getByLabel('目标时长（秒）');
  const body = page.getByLabel('脚本正文');

  await title.fill('测试标题');
  await duration.fill('20');
  await title.press('Enter');
  await duration.press('Enter');
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '标题/时长 Enter 不得提交');
  assert.equal(await page.getByRole('dialog').count(), 1, '标题/时长 Enter 不得关窗');

  await body.fill('第一行');
  await body.press('Enter');
  await body.type('第二行');
  assert.match(await body.inputValue(), /第一行\n第二行/, '正文 Enter 必须换行');
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '正文换行不得提交');

  await title.focus();
  await page.evaluate(() => {
    const input = document.querySelector('input[aria-label="脚本标题"]');
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 229, which: 229, isComposing: true, bubbles: true, cancelable: true,
    }));
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测试标题' }));
  });
  await title.evaluate((element) => element.setSelectionRange(element.value.length, element.value.length));
  await title.type('继续');
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '输入法确认及随后输入不得误提交');

  await page.getByRole('button', { name: '导入' }).click();
  await page.waitForFunction(() => window.fetchCalls.length === 1);
  const created = await page.evaluate(() => window.fetchCalls[0]);
  assert.equal(created.method, 'POST');
  assert.equal(created.url, '/api/batch-production/scripts');
  const createdBody = JSON.parse(created.body);
  assert.equal(createdBody.projectId, 'project-1');
  assert.equal(createdBody.scripts.length, 1);
  assert.equal(createdBody.scripts[0].title, '测试标题继续');
  assert.equal(createdBody.scripts[0].bodyText, '第一行\n第二行');
  assert.equal(createdBody.scripts[0].targetDurationSec, 20);
  assert.equal(await page.evaluate(() => window.createdCount), 1);
  assert.equal(await page.getByRole('dialog').count(), 0, '保存成功必须关窗');

  await page.evaluate(() => { window.fetchCalls.length = 0; window.__openNew(); });
  await page.getByRole('dialog').waitFor();
  await page.getByLabel('脚本正文').fill('校验失败也要保留');
  await page.getByRole('button', { name: '导入' }).click();
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '校验失败不得发请求');
  assert.equal(await page.getByRole('dialog').count(), 1, '校验失败必须保留弹窗');
  assert.equal(await page.getByLabel('脚本正文').inputValue(), '校验失败也要保留', '校验失败必须保留正文');
  assert.match(await page.getByRole('dialog').innerText(), /标题不能为空/);

  await page.getByLabel('脚本标题').fill('补标题');
  await page.getByRole('button', { name: '导入' }).click();
  await page.waitForFunction(() => window.fetchCalls.length === 1);
  assert.equal(await page.evaluate(() => window.createdCount), 2, '补全后保存恰好提交一次');

  await page.evaluate(() => { window.fetchCalls.length = 0; window.__openNew(); });
  await page.getByRole('dialog').waitFor();
  const closedBefore = await page.evaluate(() => window.closedCount);
  await page.getByRole('button', { name: '取消' }).click();
  assert.equal(await page.evaluate(() => window.closedCount), closedBefore + 1, '取消仍关闭弹窗');
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '取消不得提交');

  await page.evaluate(() => { window.fetchCalls.length = 0; window.fetchDelay = 120; window.__openNew(); });
  await page.getByRole('dialog').waitFor();
  await page.getByLabel('脚本标题').fill('双击标题');
  await page.getByLabel('脚本正文').fill('双击正文');
  await page.getByRole('button', { name: '导入' }).dblclick();
  await page.waitForTimeout(160);
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 1, '双击保存恰好提交一次');
  await page.evaluate(() => { window.fetchDelay = 0; });

  await page.evaluate(() => {
    window.fetchCalls.length = 0;
    window.__openEdit({ id: 'script-1', title: '旧标题', bodyText: '旧正文', targetDurationSec: 15 });
  });
  await page.getByRole('dialog').waitFor();
  await page.getByLabel('脚本标题').fill('新标题');
  await page.getByLabel('脚本标题').press('Enter');
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.fetchCalls.length), 0, '编辑态标题 Enter 不得提交');
  await page.getByRole('button', { name: '保存' }).click();
  await page.waitForFunction(() => window.fetchCalls.length === 1);
  const updated = await page.evaluate(() => window.fetchCalls[0]);
  assert.equal(updated.method, 'PUT');
  assert.equal(updated.url, '/api/batch-production/scripts/script-1?projectId=project-1');
  assert.equal(JSON.parse(updated.body).title, '新标题');
  assert.deepEqual(await page.evaluate(() => window.updatedIds), ['script-1']);

  assert.deepEqual(errors, []);
  console.log('batch script import dialog Enter/IME/save/cancel browser regression passed');
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
