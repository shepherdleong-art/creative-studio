// Run: node scripts/batch-preview-visible-frame.playwright.test.mjs
// Real public TimelinePreview props/controls, H.264 decoder and visible canvas.
// The frozen benchmark's draw observer is reproduced without changing its collector.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { chromium } from 'playwright';
import ffmpeg from 'ffmpeg-static';

const root = process.cwd(), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'b06-frame-'));
const modules = new Map(), styles = [];
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(filename, entry);
  const raw = fs.readFileSync(filename, 'utf8');
  if (filename.endsWith('.css')) {
    styles.push(raw);
    entry.source = 'module.exports=' + JSON.stringify(Object.fromEntries([...raw.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(m => [m[1], m[1]])));
    return entry.id;
  }
  entry.source = /\.tsx?$/.test(filename) ? ts.transpileModule(raw, { fileName: filename, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : raw;
  const require = createRequire(filename);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const local = request.startsWith('@/') ? path.join(root, request.slice(2)) : request.startsWith('.') ? path.resolve(path.dirname(filename), request) : null;
    const resolved = local && ['', '.ts', '.tsx', '.js'].map(ext => local + ext).find(p => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
    entry.deps[request] = bundle(resolved || require.resolve(request));
  }
  return entry.id;
}
const previewId = bundle(path.join(root, 'components/batch-production/BatchTimelinePreview.tsx'));
const require = createRequire(import.meta.url), reactId = bundle(require.resolve('react')), domId = bundle(require.resolve('react-dom/client'));
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map(m => `${m.id}:[function(require,module,exports){${m.source}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};const[fn,deps]=modules[id];fn(r=>load(deps[r]),m,m.exports);return m.exports;}
const React=load(${reactId}),h=React.createElement,Preview=load(${previewId}).default;
function App(){
 const[time,setTime]=React.useState(20/24+.3),[asset,setAsset]=React.useState('a'),[shown,setShown]=React.useState(true);
 const clip={clipId:'one',assetId:asset,sourceStartUs:0,sourceEndUs:3000000,timelineStartUs:0,timelineEndUs:3000000,playbackRate:1,framing:{scale:.75,offsetX:.25,offsetY:-.25}};
 return h(React.Fragment,null,h('button',{onClick:()=>setAsset(a=>a==='a'?'b':'a')},'替换测试素材'),h('button',{onClick:()=>setShown(s=>!s)},'切换测试步骤'),shown&&h(Preview,{clips:[clip],assetsById:{a:{previewUrl:'/a.mp4'},b:{previewUrl:'/b.mp4'}},preserveGaps:true,coverUrl:null,subtitleCues:[],narrationUrl:null,narrationGainDb:0,bgm:null,outputPreset:'3x4',playheadSec:time,onSeek:setTime,compact:true}));
}load(${domId}).createRoot(document.getElementById('root')).render(h(App));`;
let browser, server;
const errors = [];
async function visibleFrame(page, src, since) {
  // Same observation seam as frozen paintedFrame(), with a short local-loop timeout.
  await page.waitForFunction(({ src, since }) => window.__batchDraws.some(d => d.at >= since && d.src.endsWith(src)), { src, since }, { timeout: 3000 }).catch(async error => {
    console.error('VISIBLE_FRAME_DIAGNOSTIC', await page.evaluate(() => ({ draws: window.__batchDraws, videos: [...document.querySelectorAll('[data-media-frame]>video')].map(v => ({ src: v.currentSrc, ready: v.readyState, seeking: v.seeking, time: v.currentTime })), colored: [...document.querySelector('[data-media-frame]>canvas').getContext('2d').getImageData(300,300,1,1).data] })));
    throw error;
  });
  const result = await page.evaluate(() => {
    const output = document.querySelector('[data-media-frame]>canvas');
    const draw = window.__batchDraws.at(-1);
    const pixels = output.getContext('2d').getImageData(0, 0, output.width, output.height).data;
    const expected = window.expectedFrame;
    let mismatches = 0, colored = 0, black = 0;
    for (let i = 0; i < pixels.length; i++) if (pixels[i] !== expected[i]) mismatches++;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] + pixels[i+1] + pixels[i+2] > 60) colored++;
      if (pixels[i] + pixels[i+1] + pixels[i+2] === 0 && pixels[i+3] === 255) black++;
    }
    return { draw, width: output.width, height: output.height, mismatches, colored, black };
  });
  assert.equal(result.mismatches, 0, 'the entire displayed frame must equal the independently composed video frame, including framing/background');
  assert.ok(result.colored > 1000 && result.black > 1000, 'fixture must exercise both visible video and black framing margins');
  console.log('PASS visible full frame:', JSON.stringify(result));
}
try {
  const file = path.join(temp, 'source.mp4');
  const generated = spawnSync(ffmpeg, ['-v','error','-y','-f','lavfi','-i','testsrc2=s=96x128:r=24:d=4','-c:v','libx264','-g','24','-pix_fmt','yuv420p','-movflags','+faststart',file], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(generated.status, 0, generated.error?.message || generated.stderr);
  const bytes = fs.readFileSync(file);
  server = http.createServer((req, res) => {
    if (req.url === '/fixture.js') { res.setHeader('Content-Type','text/javascript'); res.end(script); return; }
    if (req.url.endsWith('.mp4')) {
      const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? ''), start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length-1) : bytes.length-1;
      res.writeHead(match ? 206 : 200, { 'Content-Type':'video/mp4','Accept-Ranges':'bytes','Cache-Control':'private,max-age=3600','Content-Length':end-start+1,...(match ? {'Content-Range':`bytes ${start}-${end}/${bytes.length}`} : {}) });
      res.end(bytes.subarray(start,end+1)); return;
    }
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type','text/html;charset=utf-8');
    res.end(`<html><head><style>${styles.join('\n')}[data-media-frame]{position:relative;width:384px;height:512px}[data-media-frame]>canvas{position:absolute;width:100%;height:100%}[data-media-frame]>video{position:absolute;width:1px;height:1px;opacity:0}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.__batchDraws = [];
    const original = CanvasRenderingContext2D.prototype.drawImage;
    // Frozen collector logic: actual native drawing first, then only a video
    // drawn onto the real preview canvas counts. No synthetic markers/draws.
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      const result = original.apply(this, args);
      const source = args[0];
      if (source instanceof HTMLVideoElement && source.readyState >= 2 && !source.seeking
          && this.canvas.closest('[aria-label="成片实时预览"]')) {
        window.__batchDraws.push({ at: performance.now(), src: source.currentSrc, time: source.currentTime });
        if (window.__batchDraws.length > 2000) window.__batchDraws.shift();
        // An independent, disconnected canvas encodes the known fixture framing:
        // video occupies the upper-right 3/4 of the complete black output.
        const expected = document.createElement('canvas');
        expected.width = this.canvas.width; expected.height = this.canvas.height;
        const context = expected.getContext('2d');
        context.fillStyle = 'black'; context.fillRect(0,0,expected.width,expected.height);
        original.call(context,source,expected.width/4,0,expected.width*3/4,expected.height*3/4);
        window.expectedFrame = context.getImageData(0,0,expected.width,expected.height).data;
      }
      return result;
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await visibleFrame(page, '/a.mp4', 0);
  assert.ok(await page.locator('[data-media-frame]>canvas').isVisible(), 'pixel assertions must target the displayed canvas');
  const density=await page.evaluate(()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),r=c.getBoundingClientRect();
    return {width:c.width,height:c.height,cssWidth:r.width,cssHeight:r.height,dpr:devicePixelRatio};
  });
  assert.ok(density.width>=Math.min(1080,Math.ceil(density.cssWidth*density.dpr))&&density.width<=Math.min(1080,Math.ceil(density.cssWidth*density.dpr)+3),'preview backing must cover visible physical pixels without rendering the full preset in a small viewport');
  assert.ok(density.height>=Math.min(1440,Math.ceil(density.cssHeight*density.dpr))&&density.height<=Math.min(1440,Math.ceil(density.cssHeight*density.dpr)+4));

  // Faults occur only at browser boundaries; no business collaborator is replaced.
  for (const fault of ['not-ready', 'seeking', 'native-draw-throws']) {
    const held = await page.evaluate(async fault => {
      const canvas = document.querySelector('[data-media-frame]>canvas'), video = document.querySelector('[data-media-frame]>video');
      const before = canvas.toDataURL();
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      let throws = 0;
      if (fault === 'native-draw-throws') CanvasRenderingContext2D.prototype.drawImage = function(source,...args) {
        if (source instanceof HTMLVideoElement) { throws++; throw new DOMException('Injected decoder race','InvalidStateError'); }
        return draw.call(this,source,...args);
      };
      else Object.defineProperty(video, fault === 'not-ready' ? 'readyState' : 'seeking', { configurable:true, get:()=>fault === 'not-ready' ? 1 : true });
      const frames = [];
      for (let i = 0; i < 3; i++) {
        video.dispatchEvent(new Event('seeked'));
        // Observe at presentation boundaries, after the same synchronous paint.
        frames.push(await new Promise(resolve=>requestAnimationFrame(()=>resolve(canvas.toDataURL() === before))));
      }
      CanvasRenderingContext2D.prototype.drawImage = draw;
      delete video.readyState; delete video.seeking;
      video.dispatchEvent(new Event('seeked'));
      return { frames, throws };
    }, fault);
    assert.deepEqual(held.frames, [true,true,true], `${fault}: every complete visible frame must retain last-good pixels before browser presentation`);
    if (fault === 'native-draw-throws') assert.ok(held.throws >= 3, 'must exercise repeated real draw failures after readiness checks');
    console.log('PASS synchronous last-good recovery:', fault, JSON.stringify(held));
    await visibleFrame(page, '/a.mp4', 0);
  }

  // Seek/play/replay, replacement and remount must all remain observable through
  // the frozen draw seam, with final pixels matching the complete real frame.
  let since = await page.evaluate(() => performance.now());
  await page.getByRole('slider', { name:'播放位置' }).fill('2');
  await visibleFrame(page, '/a.mp4', since);
  await page.getByRole('button', { name:'播放', exact:true }).click();
  await page.waitForTimeout(250);
  await page.getByRole('button', { name:'暂停', exact:true }).click();
  await visibleFrame(page, '/a.mp4', since);
  await page.getByRole('button', { name:'播放', exact:true }).click();
  await page.getByRole('button', { name:'播放', exact:true }).waitFor({ timeout:6000 });
  since = await page.evaluate(() => performance.now());
  await page.getByRole('button', { name:'播放', exact:true }).click();
  await page.waitForFunction(since => window.__batchDraws.some(d => d.at >= since && d.time > .1 && d.time < .6), since, { timeout:3000 });
  await page.getByRole('button', { name:'暂停', exact:true }).click();
  await visibleFrame(page, '/a.mp4', since);
  assert.ok(await page.evaluate(() => window.__batchDraws.at(-1).time < .6), 'replay from the end must display the first body frames');
  since = await page.evaluate(() => performance.now());
  await page.getByRole('button', { name:'替换测试素材' }).click();
  await visibleFrame(page, '/b.mp4', since);
  const cdp=await page.context().newCDPSession(page);
  since=await page.evaluate(()=>performance.now());
  await page.evaluate(()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),held=document.createElement('canvas');
    held.width=c.width;held.height=c.height;held.getContext('2d').drawImage(c,0,0);window.heldResizeFrame=held;
    const video=document.querySelector('[data-media-frame]>video');
    window.resizeFaultVideo=video;Object.defineProperty(video,'readyState',{configurable:true,get:()=>1});
  });
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1000,height:600,deviceScaleFactor:2,mobile:false});
  await page.waitForFunction(()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),r=c.getBoundingClientRect();
    return devicePixelRatio===2&&c.width>=Math.min(1080,Math.ceil(r.width*2))&&c.width<=Math.min(1080,Math.ceil(r.width*2)+3);
  });
  const resizeFrames=await page.evaluate(async()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),expected=document.createElement('canvas');
    expected.width=c.width;expected.height=c.height;expected.getContext('2d').drawImage(window.heldResizeFrame,0,0,c.width,c.height);
    const wanted=expected.toDataURL(),frames=[];
    for(let i=0;i<3;i++)frames.push(await new Promise(resolve=>requestAnimationFrame(()=>resolve(c.toDataURL()===wanted))));
    delete window.resizeFaultVideo.readyState;window.resizeFaultVideo.dispatchEvent(new Event('seeked'));
    return frames;
  });
  assert.deepEqual(resizeFrames,[true,true,true],'resize during undecoded video must synchronously retain the complete last-good image at the new density');
  await visibleFrame(page,'/b.mp4',since);
  const beforeFullscreen=await page.locator('[data-media-frame]>canvas').evaluate(c=>c.width);
  since=await page.evaluate(()=>performance.now());
  await page.getByRole('button',{name:'全屏',exact:true}).click();
  await page.waitForFunction(()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),r=c.getBoundingClientRect();
    return document.fullscreenElement&&c.width>=Math.min(1080,Math.ceil(r.width*devicePixelRatio))&&c.width<=1080;
  });
  assert.ok(await page.locator('[data-media-frame]>canvas').evaluate((c,before)=>c.width>before||before===1080,beforeFullscreen),'fullscreen must increase backing pixels up to the preset cap');
  await visibleFrame(page,'/b.mp4',since);
  await page.getByRole('button',{name:'退出全屏',exact:true}).click();
  await page.waitForFunction(()=>{
    const c=document.querySelector('[data-media-frame]>canvas'),r=c.getBoundingClientRect();
    return !document.fullscreenElement&&c.width>=Math.min(1080,Math.ceil(r.width*devicePixelRatio))&&c.width<=Math.min(1080,Math.ceil(r.width*devicePixelRatio)+3);
  });
  console.log('PASS preview density: CSS pixels × DPR, DPR change and fullscreen grow/shrink backing at unchanged output preset');
  since = await page.evaluate(() => performance.now());
  await page.getByRole('button', { name:'切换测试步骤' }).click();
  assert.equal(await page.locator('[data-media-frame]>canvas').count(), 0);
  await page.getByRole('button', { name:'切换测试步骤' }).click();
  await visibleFrame(page, '/b.mp4', since);
  assert.deepEqual(errors, [], 'browser rendering failures must not escape the component');
  console.log('PASS public preview: frozen draw observation, full pixels, fault recovery, seek/play, replacement and review return');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  fs.rmSync(temp, { recursive:true, force:true });
}
