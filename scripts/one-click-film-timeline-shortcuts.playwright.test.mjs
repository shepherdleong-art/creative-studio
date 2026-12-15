// Run: node scripts/one-click-film-timeline-shortcuts.playwright.test.mjs
// Real PackagingDraftEditor/CSS in an isolated browser fixture; no app service, user DB or paid provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { chromium, expect } from '@playwright/test';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import ts from 'typescript';

const root = process.cwd();
const modules = new Map();
const styles = [];
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(filename, entry);
  const raw = fs.readFileSync(filename, 'utf8');
  if (filename.endsWith('.css')) {
    styles.push({ filename, raw, entry });
    return entry.id;
  }
  entry.source = /\.tsx?$/.test(filename) ? ts.transpileModule(raw, {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText : raw;
  const require = createRequire(filename);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    if (request === 'uuid') {
      // hd.ts 只在服务端写任务时使用 v4，浏览器夹具不加载 Node ESM 入口。
      if (!modules.has(request)) modules.set(request, { id: modules.size, source: 'exports.v4=()=>crypto.randomUUID()', deps: {} });
      entry.deps[request] = modules.get(request).id;
      continue;
    }
    const local = request.startsWith('@/') ? path.join(root, request.slice(2))
      : request.startsWith('.') ? path.resolve(path.dirname(filename), request) : null;
    const resolved = local && ['', '.ts', '.tsx', '.js'].map(ext => local + ext).find(p => fs.existsSync(p) && fs.statSync(p).isFile());
    entry.deps[request] = bundle(resolved || require.resolve(request));
  }
  return entry.id;
}

const editorId = bundle(path.join(root, 'components/one-click-film/PackagingDraftEditor.tsx'));
const stageId = bundle(path.join(root, 'components/one-click-film/PackagingStage.tsx'));
const require = createRequire(import.meta.url);
const reactId = bundle(require.resolve('react'));
const domId = bundle(require.resolve('react-dom/client'));
// 与生产一致地隔离 CSS Modules。字体按钮和图片放大按钮都叫 trigger。
const localByDefault = require('next/dist/compiled/postcss-modules-local-by-default');
const scope = require('next/dist/compiled/postcss-modules-scope');
const compiledCss = [];
for (const { filename, raw, entry } of styles) {
  const result = await postcss([
    localByDefault({ mode: 'local' }),
    scope({ generateScopedName: name => 'ocf_' + entry.id + '_' + name }),
  ]).process(raw, { from: filename });
  const classes = {};
  result.root.walkRules(':export', rule => {
    rule.walkDecls(decl => { classes[decl.prop] = decl.value; });
    rule.remove();
  });
  entry.source = 'module.exports=' + JSON.stringify(classes);
  compiledCss.push(result.root.toString());
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'one-click-film-timeline-'));
const media = path.join(tmp, 'source.mp4');
const generated = spawnSync(require('ffmpeg-static'), [
  '-y', '-f', 'lavfi', '-i', 'testsrc2=size=216x288:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', media,
], { windowsHide: true });
assert.equal(generated.status, 0, generated.stderr?.toString());

const splitRequests = [];
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map(m => `${m.id}:[function(require,module,exports){${m.source}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};const [fn,deps]=modules[id];fn(r=>load(deps[r]),m,m.exports);return m.exports;}
const React=load(${reactId}),Editor=load(${editorId}).PackagingDraftEditor;
const longText='这是一条用于验证安全宽度告警的超长字幕文字，需要完整显示并定位到对应时间轴位置';
const initialDraft={
 id:'packaging-1',entryCode:'F01',status:'pending',template:'overlay-minimal',
 options:{template:'overlay-minimal',cover:false,subtitles:true,decoration:true,bgm:false,titleMode:'auto',title:'',
  bgmVolume:18,stickerDefaults:{animation:'follow-template'},
  stickers:[{id:'star-1',kind:'star',x:22,y:34,startSec:2,endSec:4}]},
 title:'时间轴交互测试',
 subtitleCues:[
  {id:'sub-0',text:'第一句，第二句',startSec:0,endSec:4},
  {id:'sub-1',text:'第三句配色柔和',startSec:4.2,endSec:6},
  {id:'sub-2',text:longText,startSec:7,endSec:9}],
 pointCues:[
  {id:'point-0',text:'稳固，承托',startSec:1,endSec:3},
  {id:'point-1',text:'柔软透气',startSec:4.5,endSec:6}],
 revision:1,ready:false,reason:null,errorMessage:null,videoUrl:null,canExport:true,subtitlesPrepared:true,soundMode:'native'
};
const review={jobId:'job-1',entryCode:'F01',durationUs:12000000,fps:24,detection:'cuts',detectionError:null,
 videoUrl:'/source.mp4',approved:true,reviewSourceId:'source',
 shots:[{id:'shot-1',index:1,startUs:0,endUs:4000000,origin:'detected',reviewMark:''},
  {id:'shot-2',index:2,startUs:4000000,endUs:8000000,origin:'detected',reviewMark:''},
  {id:'shot-3',index:3,startUs:8000000,endUs:12000000,origin:'detected',reviewMark:''}]};
const media={url:'/source.mp4',durationSec:12,sharedFonts:false,signature:'fixture-1',
 review:{...review,entryId:'entry-1',draft:false,hdApproved:true,hdVideoUrl:'/source.mp4',undoMergeId:null}};
const entry={id:'entry-1',code:'F01',title:'时间轴交互测试',subtitle:'',promptDurationSec:12,narration:'',soundMode:'native',sellingPointsSnapshot:[]};
function App(){
 const [draft,setDraft]=React.useState(initialDraft);
 window.draft=draft;
 const onChange=next=>{window.draft=next;window.draftChanges=(window.draftChanges||0)+1;setDraft(next)};
 return React.createElement(Editor,{projectId:'test',images:[],entry,initialShot:undefined,draft,media,tracks:[],busy:false,
  onChange,onRecognize:()=>{window.recognizeCount=(window.recognizeCount||0)+1},
  onRefresh:async()=>{window.refreshCount=(window.refreshCount||0)+1},
  onAdjustSound:()=>{},onRetryAutoCover:()=>{}});
}
window.cardFixture={record:{...initialDraft,subtitlesPrepared:false,autoCover:{status:'fallback',sourceSignature:media.signature}},media};
const screen=location.search==='?cards'
 ? React.createElement(load(${stageId}).PackagingStage,{state:{project:{id:'test'},entries:[entry],images:[]},leaveGuard:{current:null},onClearFocus:()=>{}})
 : React.createElement(App);
load(${domId}).createRoot(document.getElementById('root')).render(screen);
`;

const globalCss = (await postcss([tailwind()]).process(fs.readFileSync(path.join(root, 'app/globals.css'), 'utf8'), {
  from: path.join(root, 'app/globals.css'),
})).css;
const css = `${globalCss}*{box-sizing:border-box}body{margin:0;min-width:0}button,input,select,textarea{font:inherit}video{max-width:100%}${compiledCss.join('\n')}`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/fixture.js') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(script);
    return;
  }
  if (url.pathname === '/source.mp4') {
    const stat = fs.statSync(media);
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
    res.writeHead(match ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      ...(match ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}),
    });
    fs.createReadStream(media, { start, end }).pipe(res);
    return;
  }
  if (url.pathname === '/api/one-click-film/test/review' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    splitRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
    return;
  }
  if (url.pathname.startsWith('/api/one-click-film/') && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ html: '', coverImage: '' }));
    return;
  }
  if (url.pathname === '/api/packaging/stickers/catalog.json') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ assets: [] }));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1536, height: 864 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cards = await browser.newPage({ viewport: { width: 1536, height: 864 } });
  cards.on('pageerror', error => errors.push(error.message));
  let recognition = Promise.withResolvers();
  const composition = Promise.withResolvers();
  let calls = 0;
  const opens = [];
  const saves = [];
  let cold = false;
  await cards.route('**/card-covers/**', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="240"><rect width="180" height="240" fill="green"/></svg>',
  }));
  await cards.route('**/test/packaging', async route => {
    const body = route.request().postDataJSON();
    if (body?.action === 'preview') return route.fulfill({ json: { html: '', coverImage: '' } });
    const { record, media } = await cards.evaluate(() => window.cardFixture);
    if (!body) return route.fulfill({ json: { packaging: [record], previews: [{ entryCode: 'F01', signature: media.signature }] } });
    if (body.action === 'open') {
      opens.push(body.deferPreview);
      if (cold && body.deferPreview) media.url = null;
      if (cold && !body.deferPreview) await composition.promise;
    }
    if (body.action === 'edit') {
      saves.push(body);
      if (body.revision === 1) return route.fulfill({ status: 409, json: { message: '自动对时先落库' } });
      record.subtitleCues = body.subtitleCues;
      record.options.subtitleCuesEdited = true;
      record.subtitlesPrepared = true;
      record.revision = 3;
    }
    if (body.action === 'recognize-subtitles' || (body.action === 'open' && body.prepareSubtitles)) {
      calls++;
      await recognition.promise;
      record.subtitlesPrepared = true;
      record.revision++;
      record.subtitleCues[0].text = '对时完成';
    }
    await route.fulfill({ json: { record, media, packaging: [record] } });
  });
  await cards.goto(origin + '/?cards');
  const card = cards.getByRole('button', { name: '打开 F01 预览与编辑' });
  await card.click();
  const monitor = cards.locator('video[aria-label="F01 编辑预览"]');
  try {
    await expect(cards.getByRole('region', { name: '审片时间轴', exact: true }), '口播对时不能阻塞打开审片').toBeVisible({ timeout: 1500 });
    await expect.poll(() => monitor.evaluate(el => el.readyState)).toBeGreaterThanOrEqual(2);
    await expect.poll(() => calls).toBe(1);
  } finally {
    recognition.resolve();
  }
  await expect(cards.getByRole('group', { name: '字幕', exact: true })).toContainText('对时完成');
  assert.deepEqual(opens, [true], '已有预览只请求一次');
  const back = cards.getByRole('button', { name: '返回成片卡片' });
  await back.click();
  cold = true;
  await cards.evaluate(() => { window.cardFixture.record.subtitlesPrepared = true; });
  await cards.getByRole('button', { name: '预览与编辑', exact: true }).click();
  await expect(cards.getByText('正在合成预览…')).toBeVisible();
  await expect(cards.locator('[data-packaging-track="picture"]')).toBeVisible();
  await expect(monitor).toHaveAttribute('poster', /card-covers\/F01/);
  assert.equal(await monitor.getAttribute('src'), null, '不得把样片当作合成结果');
  await expect(cards.getByRole('button', { name: '选入导出' })).toBeDisabled();
  await expect.poll(() => opens.length).toBe(3);
  await back.click();
  await expect(card).toBeEnabled();
  await card.click();
  await expect.poll(() => opens.length).toBe(5);
  composition.resolve();
  await expect(monitor).toHaveAttribute('src', '/source.mp4');
  await expect(cards.getByRole('button', { name: '选入导出' })).toBeEnabled();
  assert.deepEqual(opens, [true, true, false, true, false]);
  assert.equal(calls, 1, '已对时的卡片不得重复识别');
  await back.click();
  cold = false;
  recognition = Promise.withResolvers();
  await cards.evaluate(() => { window.cardFixture.record.subtitlesPrepared = false; });
  await cards.route('**/test/packaging?autoCover=F01', async route => {
    const { record } = await cards.evaluate(() => window.cardFixture);
    record.revision = 2;
    record.subtitlesPrepared = true;
    record.subtitleCues[0].text = '自动对时的结果';
    await route.fulfill({ json: { record } });
  });
  await card.click();
  await expect.poll(() => calls).toBe(2);
  const captions = cards.getByRole('group', { name: '字幕', exact: true });
  await captions.getByRole('button').first().dblclick();
  const field = cards.getByRole('textbox', { name: '编辑字幕文字' });
  await field.fill('手工校对');
  await field.press('Enter');
  try {
    await expect.poll(() => saves.map(item => item.revision)).toEqual([1, 2]);
    assert.equal(saves[1].subtitleCues[0].text, '手工校对');
    await expect(cards.getByText('已自动保存', { exact: true })).toBeVisible();
  } finally {
    recognition.resolve();
  }
  await expect(captions).toContainText('手工校对');
  await cards.unrouteAll({ behavior: 'wait' });
  await cards.close();
  await page.goto(origin);

  const timeline = page.getByRole('region', { name: '审片时间轴', exact: true });
  await timeline.waitFor();
  const playhead = page.getByRole('slider', { name: '审片时间轴播放头' });
  const captionTrack = page.getByRole('group', { name: '字幕', exact: true });
  const packagingTrack = page.getByRole('group', { name: '花字包装', exact: true });
  const pictureTrack = page.getByRole('group', { name: '主画面', exact: true });
  const stickerTrack = page.getByRole('group', { name: '贴纸', exact: true });
  const toolbar = page.getByRole('toolbar', { name: '时间轴工具' });
  await expect(toolbar).toBeVisible();

  await playhead.fill('120');
  await captionTrack.getByRole('button').nth(1).click();
  await expect(playhead).toHaveValue('120');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-packaging-track]')?.dataset.packagingTrack), 'subtitle');

  await captionTrack.getByRole('button').first().dblclick();
  const inline = page.getByRole('textbox', { name: '编辑字幕文字' });
  await expect(inline).toBeVisible();
  await inline.fill('行内改字');
  await inline.press('Enter');
  await expect.poll(() => page.evaluate(() => window.draft.subtitleCues[0].text)).toBe('行内改字');

  await page.keyboard.press('Control+z');
  await expect.poll(() => page.evaluate(() => window.draft.subtitleCues[0].text)).toBe('第一句，第二句');
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => page.evaluate(() => window.draft.subtitleCues[0].text)).toBe('行内改字');

  const zoom = page.getByRole('slider', { name: '时间轴缩放' });
  await expect(zoom).toHaveValue('60');
  await page.getByText('审片时间轴', { exact: true }).click();
  await page.keyboard.press('=');
  await expect(zoom).toHaveValue('80');
  await page.keyboard.press('-');
  await expect(zoom).toHaveValue('60');

  await page.getByRole('button', { name: '快捷键说明' }).click();
  const shortcuts = page.getByRole('dialog', { name: '时间轴快捷键' });
  await expect(shortcuts).toBeVisible();
  assert.equal(await shortcuts.locator('kbd').count(), 10);
  await page.keyboard.press('Escape');
  await expect(shortcuts).toHaveCount(0);

  await page.keyboard.press('b');
  await expect(page.getByRole('button', { name: /切割/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /选择/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('b');
  const captionLane = captionTrack.locator('[data-track-lane]');
  let box = await captionLane.boundingBox();
  assert.ok(box);
  const splitCaptionX = box.x + box.width * 2 / 12;
  await page.mouse.move(splitCaptionX, box.y + box.height / 2);
  await expect(page.locator('[data-split-preview="subtitle"]')).toBeVisible();
  const captionsBeforeSplit = await captionTrack.getByRole('button').count();
  await page.mouse.click(splitCaptionX, box.y + box.height / 2);
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeSplit + 1);

  const packagingLane = packagingTrack.locator('[data-track-lane]');
  box = await packagingLane.boundingBox();
  assert.ok(box);
  const splitPointX = box.x + box.width * 2 / 12;
  await page.mouse.move(splitPointX, box.y + box.height / 2);
  await expect(page.locator('[data-split-preview="packaging"]')).toBeVisible();
  const pointsBeforeSplit = await packagingTrack.getByRole('button').count();
  await page.mouse.click(splitPointX, box.y + box.height / 2);
  await expect.poll(() => packagingTrack.getByRole('button').count()).toBe(pointsBeforeSplit + 1);

  const pictureLane = pictureTrack.locator('[data-track-lane]');
  box = await pictureLane.boundingBox();
  assert.ok(box);
  const splitShotX = box.x + box.width * 2 / 12;
  await page.mouse.move(splitShotX, box.y + box.height / 2);
  await expect(page.locator('[data-split-preview="picture"]')).toBeVisible();
  await page.mouse.click(splitShotX, box.y + box.height / 2);
  await expect.poll(() => splitRequests.length).toBe(1);
  assert.equal(splitRequests[0].action, 'split');
  assert.equal(splitRequests[0].shotId, 'shot-1');
  assert.equal(splitRequests[0].atUs, 2_000_000);
  await expect.poll(() => page.evaluate(() => window.refreshCount)).toBe(1);

  await page.keyboard.press('v');
  await expect(page.getByRole('button', { name: /选择/ })).toHaveAttribute('aria-pressed', 'true');
  await playhead.fill('150');
  const captionsBeforeAdd = await captionTrack.getByRole('button').count();
  await page.getByRole('button', { name: '+ 字幕' }).click();
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeAdd + 1);
  await expect(page.getByRole('button', { name: '合并下一句' })).toBeEnabled();
  await page.getByRole('button', { name: '合并下一句' }).click();
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeAdd);

  await playhead.fill('48');
  await page.getByText('审片时间轴', { exact: true }).click();
  await page.keyboard.press('ArrowRight');
  await expect(playhead).toHaveValue('49');
  await page.keyboard.press('Shift+ArrowRight');
  await expect(playhead).toHaveValue('59');

  await playhead.fill('24');
  await page.getByText('审片时间轴', { exact: true }).click();
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: '播放', exact: true })).toBeVisible();

  await captionTrack.getByRole('button').first().click();
  const captionsBeforeShortcut = await captionTrack.getByRole('button').count();
  await page.keyboard.press('Control+b');
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeShortcut + 1);

  const captionsBeforeDelete = await captionTrack.getByRole('button').count();
  await captionTrack.getByRole('button').first().click();
  await page.keyboard.press('Delete');
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeDelete - 1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeDelete);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => captionTrack.getByRole('button').count()).toBe(captionsBeforeDelete - 1);

  await stickerTrack.getByRole('button').first().click();
  await expect(stickerTrack.getByRole('button')).toHaveCount(1);
  await page.keyboard.press('Backspace');
  await expect(stickerTrack.getByRole('button')).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(stickerTrack.getByRole('button')).toHaveCount(1);

  const overflow = page.getByRole('combobox', { name: '超长字幕定位器' });
  await expect(overflow).toBeEnabled();
  const overflowId = await overflow.locator('option').nth(1).getAttribute('value');
  assert.ok(overflowId);
  const overflowFrame = await page.evaluate((id) => {
    const cueId = id.slice(id.indexOf(':') + 1);
    return Math.round(window.draft.subtitleCues.find(cue => cue.id === cueId).startSec * 24);
  }, overflowId);
  await overflow.selectOption(overflowId);
  await expect(playhead).toHaveValue(String(overflowFrame));
  await expect(captionTrack.locator('[aria-label="超出单行安全宽度"]')).toHaveCount(1);

  await page.getByRole('tab', { name: '字幕', exact: true }).click();
  await page.getByRole('button', { name: '重新识别口播' }).click();
  const confirm = page.getByRole('dialog', { name: '重新识别会覆盖已改字幕' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消' }).click();
  assert.equal(await page.evaluate(() => window.recognizeCount ?? 0), 0);
  await page.getByRole('button', { name: '重新识别口播' }).click();
  await confirm.getByRole('button', { name: '覆盖并重新识别' }).click();
  await expect.poll(() => page.evaluate(() => window.recognizeCount ?? 0)).toBe(1);

  const fontSize = page.getByRole('slider', { name: '字号', exact: true });
  const initialFontSize = await page.evaluate(() => window.draft.options.subtitleStyle?.fontSizePx ?? null);
  await fontSize.fill('40');
  await fontSize.fill('41');
  await fontSize.fill('42');
  await expect.poll(() => page.evaluate(() => window.draft.options.subtitleStyle?.fontSizePx)).toBe(42);
  await page.getByText('审片时间轴', { exact: true }).click();
  await page.keyboard.press('Control+z');
  await expect.poll(() => page.evaluate(() => window.draft.options.subtitleStyle?.fontSizePx ?? null)).toBe(initialFontSize);

  for (const theme of ['light', 'dark']) {
    for (const [width, height] of [[1536, 864], [1280, 800], [1024, 720]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true,
        `${theme} ${width}px 页面不得横向溢出`);
      assert.equal(await toolbar.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true,
        `${theme} ${width}px 时间轴工具栏不得溢出`);
    }
  }
  assert.deepEqual(errors, []);
  console.log('one-click-film timeline shortcuts Playwright tests passed');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
