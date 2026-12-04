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
const lutProps=new URL(location).searchParams.has('lut')?{lutId:'identity',lutUrl:'/identity.cube'}:{};
function App(){
 const[time,setTime]=React.useState(20/24+.3),[asset,setAsset]=React.useState('a'),[shown,setShown]=React.useState(true);
 const clip={clipId:'one',assetId:asset,sourceStartUs:0,sourceEndUs:3000000,timelineStartUs:0,timelineEndUs:3000000,playbackRate:1,framing:{scale:.75,offsetX:.25,offsetY:-.25}};
 return h(React.Fragment,null,h('button',{onClick:()=>setAsset(a=>a==='a'?'b':'a')},'替换测试素材'),h('button',{onClick:()=>setShown(s=>!s)},'切换测试步骤'),shown&&h(Preview,{clips:[clip],assetsById:{a:{previewUrl:'/a.mp4',...lutProps},b:{previewUrl:'/b.mp4',...lutProps}},preserveGaps:true,coverUrl:null,subtitleCues:[],narrationUrl:null,narrationGainDb:0,bgm:null,outputPreset:'3x4',playheadSec:time,onSeek:setTime,compact:true}));
}load(${domId}).createRoot(document.getElementById('root')).render(h(App));`;
let browser, server;
const errors = [];
let cubeRequests=0;
async function lutResizeRetention() {
  const lutBrowser=await chromium.launch({headless:true,args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  try {
    const page=await lutBrowser.newPage({viewport:{width:1200,height:800}});
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{
      const probe=window.__lutProbe={uploads:0,draws:0,composites:0,glError:null,canvases:new WeakSet()};
      const upload=WebGL2RenderingContext.prototype.texImage2D;
      WebGL2RenderingContext.prototype.texImage2D=function(...args){
        const result=upload.apply(this,args);
        if(args.at(-1) instanceof HTMLVideoElement){probe.uploads++;probe.canvases.add(this.canvas);}
        return result;
      };
      const draw=WebGL2RenderingContext.prototype.drawArrays;
      WebGL2RenderingContext.prototype.drawArrays=function(...args){
        const result=draw.apply(this,args);probe.draws++;probe.glError=this.getError();return result;
      };
      const composite=CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage=function(...args){
        const result=composite.apply(this,args);
        if(probe.canvases.has(args[0])&&this.canvas.closest('[aria-label="成片实时预览"]'))probe.composites++;
        return result;
      };
    });
    const response=await page.goto(`http://127.0.0.1:${server.address().port}/?lut=1`);
    assert.equal(response.status(),200,'the LUT fixture page must load before checking product behavior');
    await page.getByRole('button',{name:'播放',exact:true}).click();
    await page.waitForFunction(()=>window.__lutProbe.uploads>0&&window.__lutProbe.draws>0&&window.__lutProbe.composites>0);
    await page.getByRole('button',{name:'暂停',exact:true}).click();
    assert.ok(cubeRequests>0,'real identity .cube must be fetched and parsed');
    const cdp=await page.context().newCDPSession(page);
    for(const fault of ['not-ready','seeking'])for(const change of ['css-resize','dpr-change']){
      await cdp.send('Emulation.setDeviceMetricsOverride',{width:1200,height:800,deviceScaleFactor:1,mobile:false});
      await page.evaluate(()=>{const s=document.querySelector('[data-media-frame]');s.style.width='384px';s.style.height='512px';});
      await page.waitForFunction(()=>document.querySelector('[data-media-frame]>canvas').width===384);
      const before=await page.evaluate(()=>window.__lutProbe.composites);
      await page.evaluate(()=>document.querySelector('[data-media-frame]>video').dispatchEvent(new Event('seeked')));
      await page.waitForFunction(before=>window.__lutProbe.composites>before,before);
      const started=await page.evaluate(fault=>{
        const c=document.querySelector('[data-media-frame]>canvas'),v=document.querySelector('[data-media-frame]>video');
        const held=document.createElement('canvas');held.width=c.width;held.height=c.height;held.getContext('2d').drawImage(c,0,0);
        const pixels=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        let colored=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i]+pixels[i+1]+pixels[i+2]>60)colored++;
        window.__lutHeldVideo=v;
        Object.defineProperty(v,fault==='not-ready'?'readyState':'seeking',{configurable:true,get:()=>fault==='not-ready'?1:true});
        v.dispatchEvent(new Event(fault==='not-ready'?'waiting':'seeking'));
        const oldWidth=c.width,oldHeight=c.height;window.__lutResizeFrames=[];
        const observe=()=>{
          if(c.width!==oldWidth||c.height!==oldHeight){
            const expected=document.createElement('canvas');expected.width=c.width;expected.height=c.height;
            expected.getContext('2d').drawImage(held,0,0,c.width,c.height);
            window.__lutResizeFrames.push({equal:c.toDataURL()===expected.toDataURL(),width:c.width,height:c.height});
          }
          if(window.__lutResizeFrames.length<3)requestAnimationFrame(observe);
        };requestAnimationFrame(observe);
        return {colored,uploads:window.__lutProbe.uploads,glError:window.__lutProbe.glError};
      },fault);
      assert.ok(started.colored>1000,'the retained real LUT output must contain decoded colored video pixels');
      assert.equal(started.glError,0,'the real WebGL2 LUT draw must succeed');
      if(change==='css-resize')await page.evaluate(()=>{const s=document.querySelector('[data-media-frame]');s.style.width='300px';s.style.height='400px';});
      else await cdp.send('Emulation.setDeviceMetricsOverride',{width:1000,height:600,deviceScaleFactor:2,mobile:false});
      await page.waitForFunction(()=>window.__lutResizeFrames.length===3);
      const observed=await page.evaluate(()=>({frames:window.__lutResizeFrames,uploads:window.__lutProbe.uploads,composites:window.__lutProbe.composites}));
      assert.deepEqual(observed.frames.map(frame=>frame.equal),[true,true,true],`real LUT ${fault} ${change}: first resized presentation frames must equal the complete retained snapshot`);
      assert.equal(observed.uploads,started.uploads,'unready/seeking video must not be uploaded to WebGL');
      await page.evaluate(()=>{delete window.__lutHeldVideo.readyState;delete window.__lutHeldVideo.seeking;window.__lutHeldVideo.dispatchEvent(new Event('seeked'));window.__lutHeldVideo.dispatchEvent(new Event('canplay'));});
      await page.waitForFunction(before=>window.__lutProbe.composites>before,observed.composites);
      console.log('PASS real identity-LUT pixel retention:',JSON.stringify({fault,change,started,observed}));
    }
    await page.close();
  } finally {await lutBrowser.close();}
}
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
    if (req.url === '/identity.cube') {cubeRequests++;res.setHeader('Content-Type','text/plain');res.end('LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n');return;}
    if (req.url.endsWith('.mp4')) {
      const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? ''), start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length-1) : bytes.length-1;
      res.writeHead(match ? 206 : 200, { 'Content-Type':'video/mp4','Accept-Ranges':'bytes','Cache-Control':'private,max-age=3600','Content-Length':end-start+1,...(match ? {'Content-Range':`bytes ${start}-${end}/${bytes.length}`} : {}) });
      res.end(bytes.subarray(start,end+1)); return;
    }
    if (new URL(req.url,'http://127.0.0.1').pathname !== '/') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type','text/html;charset=utf-8');
    res.end(`<html><head><style>${styles.join('\n')}[data-media-frame]{position:relative;width:384px;height:512px}[data-media-frame]>canvas{position:absolute;width:100%;height:100%}[data-media-frame]>video{position:absolute;width:1px;height:1px;opacity:0}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  if(!process.env.BATCH_LUT_FRAME_ONLY){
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
  await browser.close();browser=null;
  }
  await lutResizeRetention();
  assert.deepEqual(errors, [], 'real LUT rendering failures must not escape the component');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  fs.rmSync(temp, { recursive:true, force:true });
}
