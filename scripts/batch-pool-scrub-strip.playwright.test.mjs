// Run: node scripts/batch-pool-scrub-strip.playwright.test.mjs
// Real PoolDock, React and CSS Modules; loopback HTTP preserves the browser cache (no route interception).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import sharp from 'sharp';
import { chromium, webkit } from 'playwright';

const root = process.cwd(), require = createRequire(import.meta.url);
const out = path.resolve(process.env.BATCH_SCRUB_EVIDENCE_DIR || 'outputs/batch-pool-scrub-strip');
fs.mkdirSync(out, { recursive: true });
const modules = new Map(), cssEntries = [];
function bundle(file) {
  if (modules.has(file)) return modules.get(file).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(file, entry);
  const raw = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.css')) { cssEntries.push({ file, raw, entry }); return entry.id; }
  entry.source = /\.tsx?$/.test(file) ? ts.transpileModule(raw, { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : raw;
  const resolve = createRequire(file);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const local = request.startsWith('@/') ? path.join(root, request.slice(2)) : request.startsWith('.') ? path.resolve(path.dirname(file), request) : null;
    const found = local && ['', '.ts', '.tsx', '.js'].map(ext => local + ext).find(p => fs.existsSync(p) && fs.statSync(p).isFile());
    entry.deps[request] = bundle(found || resolve.resolve(request));
  }
  return entry.id;
}
const poolId = bundle(path.join(root, 'components/batch-production/review/BatchReviewPoolDock.tsx'));
const reactId = bundle(require.resolve('react')), domId = bundle(require.resolve('react-dom/client'));
const css = [];
for (const { file, raw, entry } of cssEntries) {
  const local = require('next/dist/compiled/postcss-modules-local-by-default');
  const scope = require('next/dist/compiled/postcss-modules-scope');
  const prefix = createHash('sha256').update(file).digest('hex').slice(0, 8);
  const result = await postcss([local(), scope({ generateScopedName: name => `p${prefix}_${name}` })]).process(raw, { from: file });
  const exports = {};
  result.root.walkRules(':export', rule => { rule.walkDecls(d => { exports[d.prop] = d.value; }); rule.remove(); });
  entry.source = `module.exports=${JSON.stringify(exports)}`;
  css.push(result.root.toString());
}
const globals = fs.readFileSync(path.join(root, 'app/globals.css'), 'utf8').replace('@import "tailwindcss";', '@import "tailwindcss" source(none);')
  + '\n@source "../components/batch-production/review";\n@source "../components/ui";';
css.unshift((await postcss([tailwind()]).process(globals, { from: path.join(root, 'app/globals.css') })).css);
const pixels = Buffer.alloc(2400 * 180 * 3);
for (let y = 0; y < 180; y++) for (let x = 0; x < 2400; x++) {
  const offset = (y * 2400 + x) * 3;
  pixels[offset] = Math.floor(x / 240) * 24; pixels[offset + 1] = 80; pixels[offset + 2] = 40;
}
const strip = await sharp(pixels, { raw: { width: 2400, height: 180, channels: 3 } }).webp({ quality: 72 }).toBuffer();
const thumb = await sharp({ create: { width: 240, height: 180, channels: 3, background: '#5b7180' } }).webp().toBuffer();
const assets = Array.from({ length: 13 }, (_, i) => ({ assetId: `asset-${i}`, displayName: i === 12 ? '图片素材' : `视频素材 ${i}`,
  durationSec: i === 9 ? 0.125 : 10, role: 'opening', thumbnailUrl: `/thumbnail/${i}.webp`,
  scrubStripUrl: i === 12 ? null : `/scrub-strip/${i}.webp`, previewUrl: `/video/${i}.mp4`,
  useCountByPlanId: { film: 1 }, coverUsedByPlanIds: [] }));
const script = `const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map(m => `${m.id}:[function(require,module,exports){${m.source}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};const[fn,deps]=modules[id];fn(r=>load(deps[r]),m,m.exports);return m.exports}
const React=load(${reactId}),h=React.createElement,Pool=load(${poolId}).default;
function Harness(){const[assets,setAssets]=React.useState(${JSON.stringify(assets)});window.changeSource=()=>setAssets(a=>a.map((v,i)=>i===10?{...v,scrubStripUrl:'/scrub-strip/new.webp'}:v));window.unmountPool=()=>setAssets([]);
return h(Pool,{projectId:'p',batchId:'b',selectedPlanId:'film',poolAssets:assets,focusedAssetId:null,
onSelectFocusedAsset:id=>document.querySelector('#focused').textContent=id||'',onPreviewAsset:a=>document.querySelector('#preview').textContent=a?.assetId||''})}
load(${domId}).createRoot(document.querySelector('#pool')).render(h(Harness));`;
const requests = [], measurements = [];
// Hold HTTP responses, rather than delaying the UI: the first fetch must outlive hover.
const held = new Map();
async function waitUntil(predicate, message) {
  const deadline = performance.now() + 5000;
  while (!predicate() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(predicate(), message);
}
const flushPaint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/fixture.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(script); }
  if (url.pathname.startsWith('/scrub-strip/')) {
    const entry = { path: url.pathname, conditional: req.headers['if-none-match'] ?? null, status: 0, bytes: 0, finished: false, aborted: false,
      concurrent: requests.filter(r => r.path === url.pathname && !r.finished && !r.aborted).length + 1 };
    requests.push(entry);
    res.on('finish', () => { entry.finished = true; });
    res.on('close', () => { if (!res.writableFinished) entry.aborted = true; held.delete(entry); });
    const serve = () => {
      const etag = '"' + createHash('sha256').update(url.pathname).digest('hex') + '"';
      res.setHeader('Cache-Control', 'private, no-cache'); res.setHeader('Vary', 'Cookie');
      if (url.pathname.endsWith('/11.webp')) { entry.status = 500; res.setHeader('Cache-Control', 'no-store'); res.writeHead(500); return res.end('unavailable'); }
      res.setHeader('ETag', etag); res.setHeader('Content-Type', 'image/webp');
      if (req.headers['if-none-match'] === etag) { entry.status = 304; res.writeHead(304); return res.end(); }
      entry.status = 200; entry.bytes = strip.length; res.setHeader('Content-Length', strip.length); res.end(strip);
    };
    if (/\/[123]\.webp$/.test(url.pathname)) held.set(entry, serve);
    else if (url.pathname.endsWith('/10.webp')) setTimeout(serve, 250); else serve();
    return;
  }
  if (url.pathname.startsWith('/thumbnail/')) { res.setHeader('Content-Type', 'image/webp'); return res.end(thumb); }
  if (url.pathname.startsWith('/video/')) { requests.push({ path: url.pathname }); res.writeHead(404); return res.end(); }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<html><head><meta charset="utf-8"><style>${css.join('\n')}body{margin:0;background:var(--color-window)}#pool{width:520px;height:660px}*{box-sizing:border-box}</style></head><body><main id="pool"></main><output id="preview"></output><output id="focused"></output><script src="/fixture.js"></script></body></html>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
    const browser = await engine.launch({ headless: true });
    try { for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width: 1024, height: 720 } });
      await context.addInitScript(() => {
        window.blobAudit = { created: [], revoked: [] };
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = b => { const u = create(b); window.blobAudit.created.push(u); return u; };
        URL.revokeObjectURL = u => { window.blobAudit.revoked.push(u); revoke(u); };
      });
      const page = await context.newPage(), errors = [];
      page.setDefaultTimeout(15000);
      page.on('pageerror', e => errors.push(e.message));
      const start = requests.length;
      await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      await page.locator('article').last().waitFor();
      assert.equal(await page.locator('article').count(), 13);
      assert.equal(await page.locator('article video').count(), 0, 'pool mounts no hidden videos');
      assert.equal(requests.slice(start).filter(r => /scrub-strip|video/.test(r.path)).length, 0, 'mount is entirely static');
      const poster = page.locator('article').first().locator('[class*="poolPoster"]').first();
      const box = await poster.boundingBox();
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await poster.locator('[data-scrub-frame]').waitFor();
      await poster.evaluate(el => {
        window.scrubPaintMs = [];
        window.scrubPaintFrames = [];
        window.scrubSynchronousFrames = [];
        window.addEventListener('pointermove', event => {
          if (el.contains(event.target)) {
            const cell = el.querySelector('[data-scrub-frame]');
            window.scrubSynchronousFrames.push({ frame: Number(cell?.dataset.scrubFrame), position: cell ? getComputedStyle(cell).backgroundPositionX : null });
          }
        });
        el.addEventListener('pointermove', () => {
          const start = performance.now();
          requestAnimationFrame(() => { const cell = el.querySelector('[data-scrub-frame]'); if (cell) { const position = getComputedStyle(cell).backgroundPositionX; if (position) { window.scrubPaintMs.push(performance.now() - start); window.scrubPaintFrames.push({ frame: Number(cell.dataset.scrubFrame), position }); } } });
        });
      });
      const latencies = [];
      for (let i = 0; i < 10; i++) {
        const x = box.x + box.width * (i === 9 ? .999 : (i + .1) / 10);
        const t = performance.now();
        await page.mouse.move(x, box.y + box.height / 2);
        await page.waitForFunction(expected => {
          const cell = document.querySelector('[data-scrub-frame]');
          const progress = document.querySelector('[class*="poolPosterScrubProgress"]');
          return cell?.dataset.scrubFrame === String(expected) && Math.abs(parseFloat(progress?.style.width) - (expected === 9 ? 99.9 : expected * 10 + 1)) < 1;
        }, i);
        latencies.push(performance.now() - t);
        const position = await poster.locator('[data-scrub-frame]').evaluate(el => getComputedStyle(el).backgroundPositionX);
        assert.ok(Math.abs(parseFloat(position) - i * 100 / 9) < .01, `correct cell ${i}`);
      }
      assert.equal(requests.slice(start).filter(r => r.path === '/scrub-strip/0.webp').length, 1);
      const synchronousFrames = await page.evaluate(() => window.scrubSynchronousFrames);
      const firstRafFrames = await page.evaluate(() => window.scrubPaintFrames);
      assert.deepEqual(firstRafFrames.map(s => s.frame), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'first rAF after each public pointermove already shows the new cell');
      firstRafFrames.forEach((s, i) => assert.ok(Math.abs(parseFloat(s.position) - i * 100 / 9) < .01, `first rAF computed background cell ${i}`));
      const paintMs = await page.evaluate(() => window.scrubPaintMs);
      assert.ok(paintMs.length >= 10, 'ten real pointer-to-CSS-paint samples');
      const p95Ms = [...paintMs].sort((a, b) => a - b)[Math.ceil(paintMs.length * .95) - 1];
      await page.mouse.move(900, 700);
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.waitForFunction(() => !!document.querySelector('[data-scrub-frame]'));
      const revalidation = requests.slice(start).filter(r => r.path === '/scrub-strip/0.webp');
      assert.deepEqual(revalidation.map(r => [r.status, r.bytes]), [[200, strip.length], [304, 0]], 'second entry really reaches HTTP conditional cache');
      assert.ok(revalidation[1].conditional, 'browser sends a real validator');
      const lifecycle = [];
      for (const [assetIndex, reenterPending] of [[1, true], [2, false]]) {
        const card = page.locator('article').nth(assetIndex);
        await page.mouse.move(900, 700);
        await card.scrollIntoViewIfNeeded();
        const target = card.locator('[class*="poolPoster"]').first(), rect = await target.boundingBox();
        const blobsBefore = await page.evaluate(() => window.blobAudit.created.length);
        const enter = () => page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const records = () => requests.slice(start).filter(r => r.path === `/scrub-strip/${assetIndex}.webp`);
        const releaseResponse = entry => { const serve = held.get(entry); assert.ok(serve, 'HTTP response is still held'); held.delete(entry); serve(); };
        await enter();
        await waitUntil(() => records().length === 1, 'first hover reaches the HTTP server');
        const first = records()[0];
        await page.mouse.move(900, 700);
        await flushPaint(page);
        assert.equal(await target.locator('[data-scrub-frame]').count(), 0, 'leave immediately restores the static thumbnail');
        assert.ok(await target.locator('img').isVisible());
        if (reenterPending) { await enter(); await flushPaint(page); }
        assert.equal(first.aborted, false, 'pointerleave must not abort a slow scrub fetch before it can populate cache');
        assert.equal(records().length, 1, 'quick reentry joins the single active fetch');
        releaseResponse(first);
        await waitUntil(() => first.finished, 'initial WebP response completes');
        if (reenterPending) {
          await waitUntil(() => records().length === 2, 'reentry revalidates after joining the first fetch');
          const joined = records()[1];
          assert.ok(joined.conditional, 'joined entry sends the completed response validator');
          await flushPaint(page);
          assert.equal(await target.locator('[data-scrub-frame]').count(), 0, 'old entry blob cannot display before this entry revalidates');
          await page.mouse.move(900, 700);
          const completed = page.waitForResponse(r => r.url().endsWith(`/scrub-strip/${assetIndex}.webp`));
          releaseResponse(joined);
          await completed;
          await waitUntil(() => joined.finished, 'joined entry HTTP revalidation completes');
        }
        await flushPaint(page);
        assert.equal(await target.locator('[data-scrub-frame]').count(), 0, 'completion while not hovering remains static');
        assert.equal(await page.evaluate(() => window.blobAudit.created.length), blobsBefore, 'off-hover completion never creates a display URL');
        const count = records().length;
        await enter();
        await waitUntil(() => records().length === count + 1, 'next entry always reaches the server');
        await flushPaint(page);
        assert.equal(await target.locator('[data-scrub-frame]').count(), 0, 'cached blob stays hidden during revalidation');
        releaseResponse(records().at(-1));
        await target.locator('[data-scrub-frame]').waitFor();
        assert.deepEqual(records().map(r => [r.status, r.bytes]), reenterPending
          ? [[200, strip.length], [304, 0], [304, 0]] : [[200, strip.length], [304, 0]], 'completed cache gives real HTTP 304 with zero body');
        assert.ok(records().every(r => !r.aborted && r.finished && r.concurrent === 1), 'at most one fetch per card, with no hover cancellation');
        await page.mouse.move(900, 700);
        await flushPaint(page);
        assert.equal(await target.locator('[data-scrub-frame]').count(), 0);
        lifecycle.push({ assetIndex, reenterPending, requests: records() });
      }
      await page.locator('article').first().getByRole('button', { name: '预览', exact: true }).click();
      assert.equal(await page.locator('#preview').textContent(), 'asset-0');
      await page.locator('article').first().getByRole('button', { name: '高亮定位', exact: true }).click();
      assert.equal(await page.locator('#focused').textContent(), 'asset-0');
      const drag = await page.locator('article').first().evaluate(el => { const dt = new DataTransfer(); el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); return { payload: JSON.parse(dt.getData('application/json')), effect: dt.effectAllowed }; });
      assert.equal(drag.payload.assetId, 'asset-0'); assert.equal(drag.payload.previewUrl, '/video/0.mp4');
      // Image cards issue no strip request, short clips remain valid, failures retain the original poster.
      const image = page.locator('article').nth(12); await image.scrollIntoViewIfNeeded(); await image.locator('img').hover();
      assert.equal(requests.slice(start).filter(r => r.path === '/scrub-strip/12.webp').length, 0);
      const short = page.locator('article').nth(9); await short.scrollIntoViewIfNeeded(); await short.locator('img').hover();
      await short.locator('[data-scrub-frame]').waitFor();
      const failed = page.locator('article').nth(11); await failed.scrollIntoViewIfNeeded();
      const failureResponse = page.waitForResponse(r => r.url().endsWith('/scrub-strip/11.webp') && r.status() === 500);
      await failed.locator('img').hover(); await failureResponse;
      assert.ok(await failed.locator('img').isVisible(), 'failed strip retains the original thumbnail');
      assert.equal(await failed.locator('[data-scrub-frame]').count(), 0);
      const late = page.locator('article').nth(10); await late.scrollIntoViewIfNeeded(); await late.locator('img').hover();
      await waitUntil(() => requests.slice(start).some(r => r.path === '/scrub-strip/10.webp'), 'old source request reaches HTTP before changing identity');
      assert.ok(await late.locator('img').isVisible());
      assert.equal(await late.locator('[data-scrub-frame]').count(), 0, 'pending strip keeps its thumbnail');
      await page.evaluate(() => window.changeSource());
      await page.mouse.move(900, 700);
      await late.locator('img').hover();
      await late.locator('[data-scrub-frame]').waitFor();
      const currentBackground = await late.locator('[data-scrub-frame]').evaluate(el => el.style.backgroundImage);
      const lateDeadline = performance.now() + 2000;
      while (requests.slice(start).some(r => r.path === '/scrub-strip/10.webp' && !r.status) && performance.now() < lateDeadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(await late.locator('[data-scrub-frame]').evaluate(el => el.style.backgroundImage), currentBackground, 'late old response cannot replace a changed source');
      assert.ok(requests.slice(start).filter(r => r.path === '/scrub-strip/10.webp').every(r => r.aborted), 'source identity change still aborts old HTTP requests');
      assert.equal(requests.slice(start).filter(r => r.path.startsWith('/video/')).length, 0);
      await page.screenshot({ path: path.join(out, `${name}-1024-${theme}.png`) });
      const geometry = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, controls: [...document.querySelectorAll('button')].filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth + 1); }).length }));
      assert.ok(geometry.width <= 1025); assert.equal(geometry.controls, 0);
      const pending = page.locator('article').nth(3);
      await pending.scrollIntoViewIfNeeded(); await pending.locator('img').hover();
      await waitUntil(() => requests.slice(start).some(r => r.path === '/scrub-strip/3.webp'), 'unmount fixture has an active request');
      await page.evaluate(() => window.unmountPool());
      await waitUntil(() => requests.slice(start).filter(r => r.path === '/scrub-strip/3.webp').every(r => r.aborted), 'unmount aborts the remaining fetch');
      await page.waitForFunction(() => window.blobAudit.created.length === window.blobAudit.revoked.length);
      assert.deepEqual(errors, []);
      measurements.push({ engine: name, theme, cards: 13, revalidation, lifecycle, synchronousFrames, firstRafFrames, pointerRoundTripMs: latencies, pointerToCssPaintMs: paintMs, p95Ms, geometry, requests: requests.slice(start) });
      console.log(`PASS ${name}/${theme}: slow hover/reentry, actual 304/zero body, source/unmount cleanup; pointer paint p95 ${p95Ms}ms`);
      await context.close();
    } } finally { await browser.close(); }
  }
  for (const { engine, theme, p95Ms } of measurements) {
    assert.ok(p95Ms <= 30, `${engine}/${theme} pointer-to-CSS-paint p95 ${p95Ms}ms exceeds 30ms`);
  }
  console.log('PASS 13 cards, zero video requests, 10 CSS cells, slow hover cache completion, single-fetch reentry with fresh revalidation, real HTTP 304/zero body, image/short/failure/source/unmount cleanup, Chromium+WebKit 1024 light/dark');
} finally {
  fs.writeFileSync(path.join(out, 'scrub-browser-evidence.json'), JSON.stringify({ measurements, requests }, null, 2));
  await new Promise(resolve => server.close(resolve));
}
