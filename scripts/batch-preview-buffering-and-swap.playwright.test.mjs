// Real preview dock and preparation panel, loopback HTTP/cache + media-boundary faults only.
// Run: node scripts/batch-preview-buffering-and-swap.playwright.test.mjs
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
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { installBrowserProbe } from './team-batch-preview-speed-benchmark.mjs';

const returnOnly = process.env.BATCH_REVIEW_RETURN_ONLY === '1';
const delayMs = returnOnly ? Number(process.env.BATCH_REVIEW_RETURN_DELAY_MS ?? 0) : 200;
// Optional larger public-return case; the frozen collector/fixtures stay read-only.
const largeReturn = returnOnly && process.env.BATCH_REVIEW_RETURN_SCALE === 'large';
const portraitReturn = largeReturn && process.env.BATCH_REVIEW_RETURN_PRESET === '9:16';
const returnMedia = largeReturn ? process.env.BATCH_REVIEW_RETURN_MEDIA_DIR : null;
if(largeReturn&&!returnMedia)throw Error('Large return requires the read-only fixture-media-v1 directory');

const root = process.cwd(), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'b06-'));
const modules = new Map(), styles = [];
function bundle(filename) {
  if (modules.has(filename)) return modules.get(filename).id;
  const entry = { id: modules.size, source: '', deps: {} };
  modules.set(filename, entry);
  const raw = fs.readFileSync(filename, 'utf8');
  if (filename.endsWith('.css')) {
    styles.push({filename,raw,entry});
    entry.source = 'module.exports=' + JSON.stringify(Object.fromEntries([...raw.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(m => [m[1], m[1]])));
    return entry.id;
  }
  entry.source = /\.tsx?$/.test(filename) ? ts.transpileModule(raw, { fileName: filename, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText : raw;
  const require = createRequire(filename);
  for (const [, request] of entry.source.matchAll(/require\(["']([^"']+)["']\)/g)) {
    if (request === 'next/link') {
      const key='fixture:next/link';
      if(!modules.has(key)) modules.set(key,{id:modules.size,source:'module.exports=function Link(p){return require("react").createElement("a",p,p.children)}',deps:{react:bundle(require.resolve('react'))}});
      entry.deps[request]=modules.get(key).id;continue;
    }
    const local = request.startsWith('@/') ? path.join(root, request.slice(2)) : request.startsWith('.') ? path.resolve(path.dirname(filename), request) : null;
    const resolved = local && ['', '.ts', '.tsx', '.js'].map(ext => local + ext).find(p => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
    entry.deps[request] = bundle(resolved || require.resolve(request));
  }
  return entry.id;
}
const dockId = bundle(path.join(root, 'components/batch-production/review/BatchReviewPreviewDock.tsx'));
const panelId = bundle(path.join(root, 'components/batch-production/BatchPreparationPanel.tsx'));
const contextId = bundle(path.join(root, 'components/team/TeamViewContext.tsx'));
const viewCacheId = bundle(path.join(root, 'lib/team-view-cache.ts'));
const require = createRequire(import.meta.url), reactId = bundle(require.resolve('react')), domId = bundle(require.resolve('react-dom/client'));
const localByDefault=require('next/dist/compiled/postcss-modules-local-by-default'),scope=require('next/dist/compiled/postcss-modules-scope');
const compiledCss=[];
for(const {filename,raw,entry} of styles){
  const result=await postcss([localByDefault({mode:'local'}),scope({generateScopedName:name=>`b06_${entry.id}_${name}`})]).process(raw,{from:filename});
  const exports={};result.root.walkRules(':export',rule=>{rule.walkDecls(d=>{exports[d.prop]=d.value;});rule.remove();});
  entry.source='module.exports='+JSON.stringify(exports);compiledCss.push(result.root.toString());
}
const cssInput=fs.readFileSync(path.join(root,'app/globals.css'),'utf8').replace('@import "tailwindcss";','@import "tailwindcss" source(none);')+'\n@source "../components/batch-production";\n@source "../components/mixcut";\n@source "../components/ui";\n@source "../components/timeline";\n@source "../components/audio";';
const globalCss=(await postcss([tailwind()]).process(cssInput,{from:path.join(root,'app/globals.css')})).css;
const clips = (largeReturn?['a','b','c','d','e']:['a', 'b', 'c']).map((assetId, i) => ({ clipId: assetId, assetId, sourceStartUs: largeReturn?0:1000000, sourceEndUs: largeReturn?2000000:3000000, timelineStartUs: i * 2000000, timelineEndUs: (i + 1) * 2000000, playbackRate: 1 }));
const view = { planId: 'one', outputVersionId: 'v1', editRevision: 0, editable: true, clips, preserveGaps: true, coverTimeUs: 0, subtitleCues: [], narration: { durationUs: 6000000, gainDb: 0, audioRelativePath: 'test.wav' }, music: { trackId: 'music', gainDb: -12, fadeInSec: 0, fadeOutSec: 0 }, musicLibrary: [{ id: 'music' }] };
const assets = (largeReturn?'abcdefghijkl'.split(''):['a', 'b', 'c', 'd', 'e']).map((assetId,i) => ({ assetId, displayName: assetId, durationSec: largeReturn?6:8, role:returnOnly&&(!largeReturn||i<4)?'opening':'body', useCountByPlanId:{},coverUsedByPlanIds:[], thumbnailUrl:'/thumb.svg', previewUrl: '/' + assetId + '.mp4' }));
const batch={id:'test',name:'06批次',status:'completed',controlState:'stopped',currentVersionId:'batch-v1'};
const cards=(largeReturn?['one','two','three','four']:['one','two']).map((planId,i)=>({planId,seq:i+1,versionId:'v1',arrangementRevision:'r1',scriptTitle:planId,status:'reviewable',reviewable:true,approvable:true,approved:false,coverStatus:'ready',warnings:[],blockers:[],sourceWarnings:[],sourceConflictAssetIds:[],sourceConflictGroups:[],narrationTask:null,coverTask:null,fullRenderTask:null}));
const workspace={batch,cards,counts:{total:cards.length,reviewable:cards.length,approvable:cards.length,approved:0,processing:0,needsAttention:0,failed:0},exclusions:[],allocationReport:null,phase:'review',exportDirName:''};
if(largeReturn){
  view.narration.durationUs=10000000;
  view.music.trackId=null;
  view.musicLibrary=[];
  view.subtitleCues=clips.map((c,i)=>({id:'cue-'+i,startUs:c.timelineStartUs,endUs:c.timelineEndUs,text:'第'+(i+1)+'段产品展示'}));
}
const script = `
const process={env:{NODE_ENV:'production'}};
const modules={${[...modules.values()].map(m => `${m.id}:[function(require,module,exports){${m.source}\n},${JSON.stringify(m.deps)}]`).join(',')}};
const cache={};function load(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};const[fn,deps]=modules[id];fn(r=>load(deps[r]),m,m.exports);return m.exports;}
const React=load(${reactId}),h=React.createElement,Dock=load(${dockId}).default;
const teamCache=new (load(${viewCacheId}).TeamViewCache)('A');window.teamCache=teamCache;
function App(){
 const [time,setTime]=React.useState(.3),[view,setView]=React.useState(${JSON.stringify(view)}),[plan,setPlan]=React.useState('one'),[active,setActive]=React.useState(true);
 window.fixture={time,seek:setTime,view,update:setView,plan:setPlan,active:setActive};
 if(new URL(location).searchParams.has('panel')) return h(load(${contextId}).TeamViewContext.Provider,{value:{cache:teamCache}},h(load(${panelId}).default,{projectId:'test',active}));
 return h('div',{style:{width:800,height:640}},h(Dock,{projectId:'test',batchId:'test',outputPreset:'3x4',previewFilm:{planId:plan,seq:1,durationSec:6,arrangement:view},previewAsset:null,onClearPreviewAsset:()=>{},playheadSec:time,onSeek:setTime,poolAssets:${JSON.stringify(assets)},active}));
}load(${domId}).createRoot(document.getElementById('root')).render(h(App));
`;
const requests = [], errors = [];
let browser, server;
let workspaceStatus=200;
let arrangementGate=Promise.resolve(), arrangementStatus=200;
let materialMode=false, proxyReady=false;
let thumbnailBodies=0;
const snapshot = page => page.evaluate(() => ({ time: window.fixture.time, audio: [...document.querySelectorAll('audio')].map(a => ({ paused: a.paused, time: a.currentTime })), videos: [...document.querySelectorAll('[data-media-frame] > video')].map(v => ({ src: v.getAttribute('src'), time: v.currentTime, paused: v.paused, ready: v.readyState, seeking: v.seeking })), buffering: [...document.querySelectorAll('[role=status]')].some(e => e.textContent.includes('缓冲中')) }));
async function fault(page, kind = 'waiting') {
  await page.evaluate(kind => {
    const v = [...document.querySelectorAll('[data-media-frame] > video')].find(v => !v.paused);
    if (!v) throw Error('No playing video for media-boundary fault');
    window.blocked = v;
    Object.defineProperty(v, 'readyState', { configurable: true, get: () => 2 });
    v.dispatchEvent(new Event(kind));
  }, kind);
}
async function release(page) {
  await page.evaluate(() => { delete window.blocked.readyState; window.blocked.dispatchEvent(new Event('canplay')); });
}
// BATCH_REVISION_ONLY=1 runs only the real panel revision/draft cases.
async function checkReviewRevisions() {
    const panel = await browser.newPage({viewport:{width:1280,height:900}});
    panel.on('pageerror',e=>{errors.push(e.message);console.error('panel pageerror:',e.message);});
    await panel.goto(`http://127.0.0.1:${server.address().port}/?panel=1`);
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForFunction(()=>document.querySelector('[data-media-frame] > video')?.readyState>=2,{},{timeout:5000}).catch(async e=>{console.error(await panel.locator('body').innerText());throw e;});
    await panel.getByRole('button',{name:'配音BGM',exact:true}).click();
    const musicPanel=panel.getByText('成片背景音乐',{exact:true}).locator('..').locator('..');
    assert.equal(await musicPanel.locator('select').inputValue(),'music','cold asynchronous arrangement must populate the saved BGM selection');
    assert.equal(await panel.getByText('音乐音量',{exact:true}).locator('..').locator('..').locator('input').inputValue(),'-12','cold asynchronous arrangement must populate saved BGM gain');
    const narrationDraft=panel.getByText('成片口播音量',{exact:true}).locator('..').locator('..').locator('input');
    const musicDraft=panel.getByText('音乐音量',{exact:true}).locator('..').locator('..').locator('input');
    await narrationDraft.focus();await narrationDraft.press('ArrowLeft');
    await musicDraft.focus();await musicDraft.press('ArrowLeft');
    const playhead=panel.getByRole('slider',{name:'播放位置',exact:true}).first();
    await playhead.evaluate(element=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,'2.5');
      element.dispatchEvent(new Event('input',{bubbles:true}));
      element.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await panel.waitForTimeout(80);
    await panel.evaluate(()=>{window.__revisionVideo=document.querySelector('[data-media-frame] > video');});
    view.narration.gainDb=3;view.music.gainDb=-25;
    workspace.cards=workspace.cards.map(card=>card.planId==='one'?{...card,arrangementRevision:'audio-external'}:card);
    const heldDetails=Promise.withResolvers();arrangementGate=heldDetails.promise;
    const received=panel.waitForResponse(r=>r.url().includes('/outputs/one/arrangement')&&r.ok());
    void received.catch(()=>undefined); // An earlier assertion may close the browser before the held HTTP reply.
    const revisedWorkspace=panel.waitForResponse(r=>r.url().includes('/workspace')&&r.ok());
    const twoReadsBefore=requests.filter(r=>r.path.endsWith('/outputs/two/arrangement')).length;
    await panel.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await revisedWorkspace;await panel.waitForTimeout(100);
    try {
      assert.equal(await panel.locator('[data-media-frame]').count(),1,'changed plan must keep the player instance while details load');
      assert.equal(await panel.evaluate(()=>window.__revisionVideo===document.querySelector('[data-media-frame] > video')),true,'player DOM instance must be retained');
      assert.ok(Math.abs(Number(await playhead.inputValue())-2.5)<.05,'playhead must stay at the current position');
      assert.equal(requests.filter(r=>r.path.endsWith('/outputs/two/arrangement')).length,twoReadsBefore,'unchanged film must not be re-read');
      assert.equal(await narrationDraft.inputValue(),'-1','old projection stays visible while revision is unconfirmed');
      assert.equal(await musicDraft.inputValue(),'-13','old BGM stays visible while revision is unconfirmed');
    } finally { heldDetails.resolve();arrangementGate=Promise.resolve(); }
    assert.equal((await (await received).json()).narration.gainDb,3);
    await panel.waitForTimeout(100);
    assert.equal(await narrationDraft.inputValue(),'-1','new saved narration must not overwrite an edited local draft');
    assert.equal(await musicDraft.inputValue(),'-13','new saved BGM must not overwrite an edited local draft');
    assert.equal(await panel.getByText('正在更新成片安排，播放器保持当前位置…').count(),0,'successful details clear the loading hint');
    view.narration.gainDb=0;view.music.gainDb=-12;
    workspace.cards=workspace.cards.map(card=>({...card,arrangementRevision:'audio-reset'}));
    const reset=panel.waitForResponse(r=>r.url().includes('/outputs/one/arrangement')&&r.ok());
    await panel.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await reset;await panel.waitForTimeout(100);
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.getByRole('button',{name:'配音BGM',exact:true}).click();
    assert.equal(await narrationDraft.inputValue(),'0','return initializes clean narration from saved projection');
    assert.equal(await musicDraft.inputValue(),'-12','return initializes clean BGM from saved projection');
    console.log('PASS inspector: asynchronous saved narration/BGM synchronize clean forms and preserve edited drafts');
    const reads=requests.filter(r=>r.path.endsWith('/arrangement')).length;
    const thumbnailBefore=thumbnailBodies;
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    assert.equal(await panel.locator('[data-media-frame] > video').count(),0,'hidden review must release media/DOM, retaining only light state');
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    assert.equal(await panel.locator('[data-media-frame]').count(),1,'cached review shell must render before the 200ms revision check completes');
    await panel.waitForTimeout(650);
    assert.equal(requests.filter(r=>r.path.endsWith('/arrangement')).length,reads,'same revision substep return must reuse loaded arrangements');
    assert.equal(thumbnailBodies,thumbnailBefore,'return must reuse thumbnail bytes through real HTTP validation');
    console.log('PASS substeps: same revision restores light projection without full arrangement reload');
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.setViewportSize({width:1024,height:720});
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForFunction(()=>{
      const stage=document.querySelector('[data-media-frame]'),r=stage?.getBoundingClientRect();
      return r&&r.width>=100&&r.x>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&Math.abs(r.width/r.height-.75)<.015;
    });
    assert.equal(requests.filter(r=>r.path.endsWith('/arrangement')).length,reads,'viewport-only changes must retain the valid arrangement projection');
    await panel.setViewportSize({width:1280,height:900});
    console.log('PASS viewport: hidden resize rejects stale geometry and restores an in-bounds 3:4 preview');
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForFunction(()=>document.querySelector('[data-media-frame] > video')?.readyState>=2);
    // 在工作区修订改变前选定真实片段，保留该选中态进入加载与错误窗口。
    const firstClip = panel.locator('[class*="_clipBlock"]').first();
    await firstClip.click();
    await panel.waitForFunction(() => document.querySelector('[class*="_clipBlockSelected"]'));
    const staleWrites = [];
    const blockStale = async route => {
      staleWrites.push(route.request().postDataJSON());
      await route.fulfill({ status: 409, json: { message: '过期编辑' } });
    };
    await panel.route('**/outputs/*/clips?*', blockStale);
    const assertNoStaleEdit = async () => {
      await panel.keyboard.press('Control+b');
      await panel.keyboard.press('Delete');
      await panel.waitForTimeout(100);
      assert.equal(staleWrites.length, 0, '刷新或失败时不得提交旧安排');
      assert.equal(await panel.locator('[class*="_clipBlockSelected"]').count(), 1);
    };
    const playheadBeforeFailure=Number(await playhead.inputValue());
    await panel.evaluate(()=>{window.__revisionVideo=document.querySelector('[data-media-frame] > video');});
    workspace.cards=workspace.cards.map(card=>card.planId==='one'?{...card,arrangementRevision:'r2'}:card);
    const failedDetails=Promise.withResolvers();arrangementGate=failedDetails.promise;arrangementStatus=500;
    const failedResponse=panel.waitForResponse(r=>r.url().includes('/outputs/one/arrangement')&&r.status()===500);
    void failedResponse.catch(()=>undefined);
    const changedWorkspace=panel.waitForResponse(r=>r.url().includes('/workspace')&&r.ok());
    await panel.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await changedWorkspace;await panel.waitForTimeout(100);
    try {
      await assertNoStaleEdit();
      assert.equal(await panel.locator('[data-media-frame]').count(),1,'5xx must keep the last usable player');
      assert.equal(await panel.evaluate(()=>window.__revisionVideo===document.querySelector('[data-media-frame] > video')),true,'5xx must not remount the player');
      assert.ok(Math.abs(Number(await playhead.inputValue())-playheadBeforeFailure)<.05,'5xx keeps the playhead');
    } finally { failedDetails.resolve();arrangementGate=Promise.resolve(); }
    await failedResponse;await panel.waitForTimeout(100);
    assert.equal(await panel.locator('[data-media-frame]').count(),1,'failed details keep the last usable frame');
    assert.ok(await panel.getByRole('button',{name:'重试',exact:true}).isVisible(),'failed details expose a retry action');
    await assertNoStaleEdit();
    await panel.unroute('**/outputs/*/clips?*', blockStale);
    arrangementStatus=200;
    view.narration.gainDb=4;view.music.gainDb=-26;
    const retried=panel.waitForResponse(r=>r.url().includes('/outputs/one/arrangement')&&r.ok());
    await panel.getByRole('button',{name:'重试',exact:true}).click();
    await retried;await panel.waitForTimeout(100);
    assert.equal(await panel.locator('[data-media-frame]').count(),1,'retry keeps the player mounted');
    assert.equal(await panel.getByText('成片安排更新失败，当前显示上次可用画面。').count(),0,'successful retry clears the error banner');
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.getByRole('button',{name:'配音BGM',exact:true}).click();
    assert.equal(await narrationDraft.inputValue(),'4','retry applies the latest saved narration');
    assert.equal(await musicDraft.inputValue(),'-26','retry applies the latest saved BGM');
    view.narration.gainDb=0;view.music.gainDb=-12;
    workspace.cards=workspace.cards.map(card=>card.planId==='one'?{...card,arrangementRevision:'audio-final'}:card);
    const finalReset=panel.waitForResponse(r=>r.url().includes('/outputs/one/arrangement')&&r.ok());
    await panel.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await finalReset;await panel.waitForTimeout(100);
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    console.log('PASS revisions: only the changed film reloads; player/playhead survive delayed and failed details; retry recovers');
    return panel;
}
try {
  const file = path.join(temp, 'source.mp4'), wav = path.join(temp, 'audio.wav');
  for (const args of [ ['-f','lavfi','-i','color=c=blue:s=96x128:r=24:d=8','-c:v','libx264','-g','24','-pix_fmt','yuv420p','-movflags','+faststart',file], ['-f','lavfi','-i','sine=frequency=440:duration=8',wav] ]) {
    const result = spawnSync(ffmpeg, ['-v','error','-y',...args], { windowsHide: true, encoding:'utf8',timeout:30000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
  }
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if(url.pathname==='/thumb.svg'){
      if(req.headers['if-none-match']==='"thumb"'){res.writeHead(304,{'ETag':'"thumb"','Cache-Control':'private,no-cache'}).end();return;}
      thumbnailBodies++;res.writeHead(200,{'Content-Type':'image/svg+xml','ETag':'"thumb"','Cache-Control':'private,no-cache'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="128"><rect width="96" height="128" fill="blue"/></svg>');return;
    }
    if (url.pathname === '/fixture.js') { res.setHeader('Content-Type','text/javascript'); res.end(script); return; }
    const previewMedia=url.pathname==='/api/batch-production/preview/a'&&!url.searchParams.has('previewInfo');
    if (url.pathname.startsWith('/api/')&&!url.pathname.endsWith('/file')&&!url.pathname.endsWith('/media')&&!previewMedia) {
      requests.push({path:url.pathname,at:Date.now()});
      await new Promise(resolve=>setTimeout(resolve,delayMs));
      if(url.pathname.endsWith('/workspace')&&workspaceStatus!==200){res.writeHead(workspaceStatus,{'Content-Type':'application/json'}).end(JSON.stringify({message:'Access revoked'}));return;}
      if(url.pathname.endsWith('/arrangement')){
        await arrangementGate;
        if(arrangementStatus!==200){res.writeHead(arrangementStatus,{'Content-Type':'application/json'}).end(JSON.stringify({message:'Detail temporarily unavailable'}));return;}
      }
      let data=[];
      if(url.pathname.endsWith('/clips')&&req.method==='POST'){
        let body='';for await(const chunk of req)body+=chunk;const edit=JSON.parse(body);
        await new Promise(resolve=>setTimeout(resolve,800));
        view.narration.gainDb=edit.gainDb;view.editRevision++;
        workspace.cards=workspace.cards.map(card=>({...card,arrangementRevision:'edited-'+view.editRevision}));
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify({outputVersionId:view.outputVersionId,editRevision:view.editRevision}));return;
      }
      if(url.pathname.endsWith('/readiness'))data={available:true};
      else if(url.pathname.endsWith('/prepare'))data={project:{id:'test',name:'06项目',productCode:'06'},assets:materialMode?[{id:'a',status:'online',mediaKind:'video',currentAnalysisId:null,analysisLevel:'none',previewUrl:'/a.mp4',thumbnailUrl:'',media:{displayName:'素材A',durationSec:8,width:96,height:128},sources:[]}]:[],scripts:[],warnings:[]};
      else if(url.pathname.endsWith('/workspace'))data={...workspace,batch:{...workspace.batch,id:url.pathname.split('/')[4]}};
      else if(url.pathname.endsWith('/arrangement')){
        const planId=url.pathname.split('/').at(-2),planIndex=cards.findIndex(c=>c.planId===planId);
        data={...view,planId,clips:largeReturn?clips.map((c,i)=>({...c,clipId:planId+'-'+i,assetId:assets[(Math.max(0,planIndex)+i)%10].assetId})):clips,poolAssets:assets,coverTitle:null,musicLibrary:largeReturn?[]:[{id:'music',filename:'测试配乐.wav',durationUs:8000000}],warnings:[],blockers:[]};
      }
      else if(url.pathname==='/api/batch-production/batches')data={projectId:'test',batches:[batch,{...batch,id:'other',name:'06另一批'}]};
      else if(/^\/api\/batch-production\/batches\/(test|other)$/.test(url.pathname))data={batch:{...batch,id:url.pathname.split('/')[4]},version:{id:batch.currentVersionId,inputState:materialMode?'draft':'frozen',defaultsJson:{}},outputPlans:cards.map(c=>({id:c.planId,seq:c.seq})),scriptSnapshots:[],assetPool:[]};
      else if(url.pathname.endsWith('/tasks'))data={tasks:[]};
      else if(url.pathname.endsWith('/luts'))data={luts:[]};
      else if(url.pathname.endsWith('/bgm'))data={tracks:[]};
      else if(url.pathname.endsWith('/usage'))data={count:0,totalBytes:0};
      else if(url.pathname.endsWith('/capabilities'))data={revealInFolder:false};
      else if(url.pathname.endsWith('/proxies'))data={requested:[{taskId:'proxy-task',requestId:'proxy-request'}]};
      else if(url.pathname.endsWith('/tasks/proxy-task'))data={status:proxyReady?'succeeded':'queued'};
      else if(url.searchParams.has('previewInfo'))data={kind:proxyReady?'proxy':'original',originalOnline:true};
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data));return;
    }
    if (url.pathname.endsWith('.mp4') || url.pathname.endsWith('/media') || url.pathname.endsWith('/file')||previewMedia) {
      requests.push({ path: url.pathname, range: req.headers.range, at: Date.now() });
      await new Promise(resolve => setTimeout(resolve, url.pathname==='/e.mp4'?800:delayMs));
      if (res.destroyed) return;
      const isAudio = !previewMedia&&url.pathname.startsWith('/api/');
      const assetIndex=Math.max(0,assets.findIndex(a=>url.pathname===`/${a.assetId}.mp4`));
      const bytes = fs.readFileSync(returnMedia
        ?path.join(returnMedia,isAudio?'benchmark-narration.wav':`source-videos/seed-20261203-${assetIndex}.mp4`)
        :isAudio ? wav : file);
      const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? ''), start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length-1) : bytes.length-1;
      res.writeHead(match ? 206 : 200, {'Content-Type':isAudio?'audio/wav':'video/mp4','Cache-Control':'private,max-age=3600','ETag':'"fixture-v1"','Accept-Ranges':'bytes','Content-Length':end-start+1,...(match?{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}:{})});
      res.end(bytes.subarray(start,end+1));return;
    }
    res.setHeader('Content-Type','text/html;charset=utf-8');res.end(`<html><head><style>${globalCss}\n${compiledCss.join('\n')}*{box-sizing:border-box}body{margin:0}html,body,#root{height:100%}#root{display:flex;flex-direction:column;min-height:0}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({headless:true});
  if (returnOnly) {
    const rows=[];
    for (let sampleIndex=0;sampleIndex<5;sampleIndex++) {
      const context=await browser.newContext({viewport:{width:1536,height:864},locale:'zh-CN',serviceWorkers:'block'});
      await installBrowserProbe(context);
      if(process.env.BATCH_REVIEW_RETURN_PROFILE)await context.addInitScript(()=>{
        window.returnProfile={draws:[],clicks:[],positions:[],playheadCommits:[],longTasks:[]};
        new MutationObserver(records=>{
          for(const {target}of records)if(target.matches?.('input[aria-label="播放位置"]'))window.returnProfile.playheadCommits.push({at:performance.now(),value:Number(target.value)});
        }).observe(document,{subtree:true,attributes:true,attributeFilter:['value']});
        new PerformanceObserver(list=>{for(const e of list.getEntries())window.returnProfile.longTasks.push({at:e.startTime,ms:e.duration});}).observe({type:'longtask',buffered:true});
        const draw=CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage=function(...args){
          const at=performance.now();try{return draw.apply(this,args);}finally{
            window.returnProfile.draws.push({at,ms:performance.now()-at,visible:!!this.canvas.closest('[aria-label="成片实时预览"]'),w:this.canvas.width,h:this.canvas.height,video:args[0] instanceof HTMLVideoElement,time:args[0] instanceof HTMLVideoElement?args[0].currentTime:null});
          }
        };
        document.addEventListener('click',event=>{const b=event.target.closest?.('button');if(b)window.returnProfile.clicks.push({at:performance.now(),name:b.getAttribute('aria-label')||b.textContent.trim()});},true);
        const sample=()=>{
          const buttons=[...document.querySelectorAll('button')].filter(b=>/^(播放|暂停|检查成片)$/.test(b.getAttribute('aria-label')||b.textContent.trim()));
          window.returnProfile.positions.push({at:performance.now(),rects:buttons.map(b=>{const r=b.getBoundingClientRect();return {name:b.getAttribute('aria-label')||b.textContent.trim(),x:r.x,y:r.y,w:r.width,h:r.height};})});
          requestAnimationFrame(sample);
        };requestAnimationFrame(sample);
      });
      const page=await context.newPage();
      const profiler=process.env.BATCH_REVIEW_RETURN_PROFILE?await context.newCDPSession(page):null;
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/?panel=1`);
      if(portraitReturn)await page.getByRole('button',{name:'9:16',exact:true}).click();
      await page.getByRole('button',{name:'检查成片',exact:true}).click();
      await page.waitForFunction(()=>{
        const imgs=[...document.querySelectorAll('section[aria-label="素材池"] article img')].filter(img=>{
          const r=img.getBoundingClientRect();return r.width>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth;
        });
        return imgs.length>=3&&imgs.every(i=>i.complete&&i.naturalWidth>0);
      },null,{timeout:5000}).catch(async error=>{console.log(await page.locator('body').innerText());throw error;});
      await page.waitForTimeout(500);
      const preview=page.locator('div[aria-label="成片实时预览"]');
      const spans=[];
      const timed=async(name,fn)=>{const at=performance.now();try{return await fn();}finally{spans.push({name,ms:performance.now()-at});}};
      const playFrame=async()=>{
        const since=await timed('since',()=>page.evaluate(()=>performance.now()));
        await timed('slider',()=>preview.getByRole('slider',{name:'播放位置'}).evaluate(element=>{
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(element,'3.4');
          element.dispatchEvent(new Event('input',{bubbles:true}));
          element.dispatchEvent(new Event('change',{bubbles:true}));
        }));
        const play=preview.getByRole('button',{name:'播放',exact:true});
        if(await play.count())await timed('play',()=>play.click());
        const handle=await timed('draw',()=>page.waitForFunction(since=>{
          const draw=window.__batchDraws?.find(d=>d.at>=since&&new URL(d.src).pathname==='/b.mp4');
          const canvas=document.querySelector('[aria-label="成片实时预览"] canvas');
          if(!draw||!canvas)return false;
          const pixels=canvas.getContext('2d').getImageData(Math.floor(canvas.width/4),Math.floor(canvas.height/4),8,8).data;
          return pixels.some((v,i)=>i%4!==3&&v>20)?draw:false;
        },since));
        const draw=await handle.jsonValue();
        const pause=preview.getByRole('button',{name:'暂停',exact:true});
        if(await pause.count())await timed('pause',()=>pause.click());
        return draw.at-since;
      };
      await playFrame();
      await page.getByRole('button',{name:/导出成片/}).first().click();
      let metricsBefore;
      if(profiler){
        await profiler.send('Profiler.enable');await profiler.send('Profiler.start');
        await profiler.send('Performance.enable');metricsBefore=await profiler.send('Performance.getMetrics');
        if(sampleIndex===0)await profiler.send('Tracing.start',{categories:'devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline',transferMode:'ReturnAsStream'});
      }
      const started=performance.now(),before=requests.length;
      spans.length=0;
      await timed('review',()=>page.getByRole('button',{name:'检查成片',exact:true}).click());
      await timed('visible',()=>preview.waitFor({state:'visible'}));
      const visibleMs=performance.now()-started;
      const frameMs=await playFrame();
      const durationMs=performance.now()-started;
      const scale=await page.evaluate(()=>{
        const c=document.querySelector('[aria-label="成片实时预览"] canvas'),r=c.getBoundingClientRect();
        return {renderedFilmRows:document.querySelectorAll('[aria-label="统一时间轴"] [class*="_filmRow"]').length,canvas:[c.width,c.height],css:[r.width,r.height],dpr:devicePixelRatio,preset:c.parentElement.dataset.outputPreset};
      });
      const output=portraitReturn?[1080,1920]:[1080,1440];
      assert.equal(scale.preset,portraitReturn?'9x16':'3x4');
      assert.ok(scale.canvas[0]>=Math.min(output[0],Math.ceil(scale.css[0]*scale.dpr))&&scale.canvas[0]<=Math.min(output[0],Math.ceil(scale.css[0]*scale.dpr)+(portraitReturn?9:3)),'preview must render all visible physical pixels, capped at output preset');
      assert.ok(scale.canvas[1]>=Math.min(output[1],Math.ceil(scale.css[1]*scale.dpr))&&scale.canvas[1]<=Math.min(output[1],Math.ceil(scale.css[1]*scale.dpr)+(portraitReturn?16:4)));
      const row={sampleIndex,delayMs,durationMs,visibleMs,frameMs,spans,scale:{plans:cards.length,clipsPerPlan:clips.length,pool:assets.length,...scale},requests:requests.slice(before)};
      rows.push(row);console.log('RETURN',JSON.stringify(row));
      if(profiler){
        const evidence=process.env.BATCH_REVIEW_RETURN_PROFILE;
        fs.writeFileSync(path.join(evidence,`return-${sampleIndex}.cpuprofile`),JSON.stringify((await profiler.send('Profiler.stop')).profile));
        fs.writeFileSync(path.join(evidence,`return-${sampleIndex}-metrics.json`),JSON.stringify({before:metricsBefore,after:await profiler.send('Performance.getMetrics')}));
        if(sampleIndex===0){
          const completed=new Promise(resolve=>profiler.once('Tracing.tracingComplete',resolve));await profiler.send('Tracing.end');
          const {stream}=await completed;let trace='';for(;;){const chunk=await profiler.send('IO.read',{handle:stream});trace+=chunk.data;if(chunk.eof)break;}
          await profiler.send('IO.close',{handle:stream});fs.writeFileSync(path.join(evidence,'return-0.trace.json'),trace);
        }
        fs.writeFileSync(path.join(evidence,`return-${sampleIndex}-browser.json`),JSON.stringify(await page.evaluate(()=>({...window.returnProfile,decoded:[...document.querySelectorAll('video')].map(v=>v.getVideoPlaybackQuality().totalVideoFrames)}))));
      }
      await context.close();
    }
    const p50=rows.map(r=>r.durationMs).sort((a,b)=>a-b)[2];
    const target=delayMs===0?269.343:377.420;
    console.log('RETURN_GATE',JSON.stringify({delayMs,p50,target,passed:p50<=target}));
    assert.ok(p50<=target,`public return through click/visible/seek 3.4/play/decoded pixels/pause p50 ${p50.toFixed(3)}ms must be <=${target}ms`);
  } else if (process.env.BATCH_REVISION_ONLY) {
    await (await checkReviewRevisions()).close();
  } else {
  // Use the same public path as opening an already auto-selected running batch.
  // Observe recovery before asserting so a red run records the polling delay.
  for (const status of ['running','completed']) {
  batch.status=status;
  const repeated = await browser.newPage({viewport:{width:1280,height:900}});
  repeated.on('pageerror',e=>errors.push(e.message));
  const initialDetail=repeated.waitForResponse(r=>new URL(r.url()).pathname==='/api/batch-production/batches/test'&&r.ok());
  const initialWorkspace=repeated.waitForResponse(r=>new URL(r.url()).pathname==='/api/batch-production/batches/test/workspace'&&r.ok());
  await repeated.goto(`http://127.0.0.1:${server.address().port}/?panel=1`);
  await Promise.all([initialDetail,initialWorkspace]);
  const reviewStep=repeated.getByRole('button',{name:'检查成片',exact:true});
  await repeated.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.includes('检查成片')&&!b.disabled));
  const selectedAt=Date.now(),beforeRequests=requests.length;
  await repeated.getByRole('button',{name:/06批次 /}).click();
  const disabledAfterRepeat=await reviewStep.isDisabled();
  await repeated.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.includes('检查成片')&&!b.disabled),null,{timeout:5000});
  const recoveredAfterMs=Date.now()-selectedAt;
  console.log('Repeated batch selection:',JSON.stringify({status,disabledAfterRepeat,recoveredAfterMs,requests:requests.slice(beforeRequests).map(r=>({path:r.path,afterMs:r.at-selectedAt}))}));
  assert.equal(disabledAfterRepeat,false,'reselecting the auto-selected batch must keep 检查成片 enabled without waiting for the 3s poll');
  assert.ok(recoveredAfterMs<1000,'same-batch selection must not wait for task/workspace polling');
  await reviewStep.click();
  await repeated.locator('[data-testid=batch-unified-review-screen]').waitFor();
  await repeated.waitForFunction(()=>document.querySelector('[data-media-frame] > video')?.readyState>=2);
  await repeated.getByRole('button',{name:'脚本与口播',exact:true}).click();
  await repeated.getByRole('button',{name:/06批次 /}).click();
  assert.equal(await repeated.getByRole('button',{name:'准备素材',exact:true}).getAttribute('aria-current'),'step','reselecting from another step must still return to preparation');
  assert.equal(await reviewStep.isDisabled(),false,'returning to preparation through the same batch must retain loaded plans');
  const arrangementReads=requests.filter(r=>r.path.endsWith('/arrangement')).length;
  await reviewStep.click();
  assert.equal(await repeated.locator('[data-media-frame]').count(),1,'same-batch return must restore the cached review immediately');
  await repeated.waitForTimeout(450);
  assert.equal(requests.filter(r=>r.path.endsWith('/arrangement')).length,arrangementReads,'same-batch return must retain arrangements until their revision changes');
  console.log(`PASS repeated selection: ${status} batch retains plans and review memory while returning to preparation`);
  await repeated.close();
  }
  batch.status='completed';
  if (!process.env.BATCH_REPEAT_SELECTION_ONLY) {
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-media-frame]>video')].every(v => v.readyState >= 2 && !v.seeking));
  await page.getByRole('button',{name:'播放',exact:true}).click();
  await page.waitForFunction(() => document.querySelector('audio')?.paused === false && window.fixture.time > .45);
  await fault(page);
  await page.waitForTimeout(80);
  const waiting = await snapshot(page);
  await page.waitForTimeout(350);
  const held = await snapshot(page);
  assert.ok(held.buffering, 'readyState=2 waiting must show the corner buffering hint');
  assert.ok(Math.abs(held.time-waiting.time)<.05, 'waiting must freeze the playhead');
  assert.ok(held.audio.every(a=>a.paused), 'waiting must pause narration and BGM');
  await release(page);
  await page.waitForFunction(time => window.fixture.time > time+.18, held.time);
  const resumed = await snapshot(page);
  assert.ok(!resumed.buffering && resumed.audio.every(a=>!a.paused), 'canplay must resume video, narration and BGM');
  assert.ok(Math.abs(resumed.audio[0].time-resumed.time)<.16,'resumed narration must align with body playhead');
  console.log('PASS buffering: readyState=2 waiting freezes audio/clock and canplay aligns continuation');
  if (process.env.TICKET06_SLICE === '1') process.exitCode = 0;
  else {
    // A compositor failure must preserve the last decoded frame, including the
    // case where drawImage throws after readiness checks have already passed.
    await page.getByRole('button',{name:'暂停',exact:true}).click();
    await page.evaluate(() => {
      const canvas = document.querySelector('[data-media-frame]>canvas');
      window.frameBefore = Array.from(canvas.getContext('2d').getImageData(40,40,1,1).data);
      window.drawImage = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function(source,...args) {
        if(source instanceof HTMLVideoElement) throw new DOMException('Injected decoder/compositor race','InvalidStateError');
        return window.drawImage.call(this,source,...args);
      };
      window.blocked.dispatchEvent(new Event('seeked'));
    });
    await page.waitForTimeout(80);
    const pixels = await page.evaluate(() => {
      const canvas=document.querySelector('[data-media-frame]>canvas');
      CanvasRenderingContext2D.prototype.drawImage=window.drawImage;
      return {before:window.frameBefore,after:Array.from(canvas.getContext('2d').getImageData(40,40,1,1).data)};
    });
    assert.deepEqual(pixels.after,pixels.before,'failed draw must retain the previous canvas pixels');
    assert.deepEqual(errors, [], 'decoder/compositor races must not escape the preview');
    console.log('PASS compositor: failed draw keeps the last valid canvas frame');
    // Both slots must silently warm at cover/paused entry, preserving the audio
    // and unrelated decoder when one clip is replaced, with no third source.
    await page.evaluate(() => {
      window.instances={videos:[...document.querySelectorAll('[data-media-frame]>video')],audio:[...document.querySelectorAll('audio')]};
      window.fixture.seek(-.5);
    });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-media-frame]>video')].every(v=>v.paused&&!v.seeking&&Math.abs(v.currentTime-1)<.05));
    assert.ok(!requests.some(r=>r.path==='/c.mp4'),'cover must not warm the third clip');
    await page.evaluate(() => window.fixture.update({...window.fixture.view,clips:window.fixture.view.clips.map((clip,i)=>i===0?{...clip,assetId:'d'}:clip)}));
    await page.waitForFunction(() => {
      const v=document.querySelector('[data-media-frame]>video');return v.getAttribute('src')==='/d.mp4'&&v.readyState>=2&&!v.seeking&&Math.abs(v.currentTime-1)<.05;
    });
    assert.ok(await page.evaluate(() => window.instances.audio.every((e,i)=>e===document.querySelectorAll('audio')[i])&&window.instances.videos.every((e,i)=>e===document.querySelectorAll('[data-media-frame]>video')[i])),'replacement must retain audio/decoder elements');
    const aRequests=requests.filter(r=>r.path==='/a.mp4').length;
    await page.evaluate(() => window.fixture.update({...window.fixture.view,clips:window.fixture.view.clips.map((clip,i)=>i===0?{...clip,assetId:'a'}:clip)}));
    await page.waitForFunction(() => document.querySelector('[data-media-frame]>video').getAttribute('src')==='/a.mp4'&&document.querySelector('[data-media-frame]>video').readyState>=2&&!document.querySelector('[data-media-frame]>video').seeking);
    assert.equal(requests.filter(r=>r.path==='/a.mp4').length,aRequests,'switching back must reuse the HTTP media cache');
    console.log('PASS warmup: cover/replacement warms only two slots and reuses cached media/element identity');
    await page.evaluate(()=>window.fixture.seek(.4));
    await page.getByRole('button',{name:'播放',exact:true}).click();
    await page.waitForFunction(()=>[...document.querySelectorAll('[data-media-frame]>video')].some(v=>!v.paused));
    await fault(page,'stalled');
    await page.waitForTimeout(80);
    assert.ok((await snapshot(page)).buffering,'readyState=2 stalled must also buffer');
    await page.getByRole('button',{name:'暂停',exact:true}).click();
    const paused=await snapshot(page);
    await release(page);
    await page.waitForTimeout(220);
    assert.equal((await snapshot(page)).time,paused.time,'pause during buffering must win over canplay');
    assert.ok((await snapshot(page)).audio.every(a=>a.paused),'canplay must not restart paused audio');
    console.log('PASS controls: pause during stalled wins over later readiness');
    // Delayed play() is a browser boundary fault, not an internal collaborator.
    await page.evaluate(()=>{
      window.originalPlay=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){return new Promise((resolve,reject)=>setTimeout(()=>window.originalPlay.call(this).then(resolve,reject),180));};
    });
    await page.getByRole('button',{name:'播放',exact:true}).click();
    await page.getByRole('button',{name:'暂停',exact:true}).click();
    await page.waitForTimeout(400);
    assert.ok((await snapshot(page)).audio.every(a=>a.paused),'late play promise after pause must not restart audio');
    assert.ok((await snapshot(page)).videos.every(v=>v.paused),'late play promise after pause must not restart video');
    await page.evaluate(()=>{HTMLMediaElement.prototype.play=window.originalPlay;});
    console.log('PASS asynchronous play: superseded promises cannot restart paused media');
    await page.getByRole('button',{name:'播放',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('audio')?.paused===false&&![...document.querySelectorAll('[role=status]')].some(e=>e.textContent.includes('缓冲中')));
    await page.evaluate(()=>{
      const canvas=document.querySelector('[data-media-frame]>canvas');window.lastFrame=Array.from(canvas.getContext('2d').getImageData(40,40,1,1).data);
      window.fixture.update({...window.fixture.view,clips:window.fixture.view.clips.map((c,i)=>i===0?{...c,assetId:'e'}:c)});
    });
    await page.waitForFunction(()=>document.querySelector('[data-media-frame]>video').getAttribute('src')==='/e.mp4'&&document.querySelector('[data-media-frame]>video').readyState<2);
    await page.waitForTimeout(100);
    const newSource=await page.evaluate(()=>{
      const stage=document.querySelector('[data-media-frame]'),rect=stage.getBoundingClientRect(),canvas=stage.querySelector('canvas');
      return {ready:stage.querySelector('video').readyState,before:window.lastFrame,after:Array.from(canvas.getContext('2d').getImageData(40,40,1,1).data),fullPending:[...stage.querySelectorAll('[role=status]')].some(e=>{const r=e.getBoundingClientRect();return r.width>rect.width*.8&&r.height>rect.height*.8;}),hint:[...stage.querySelectorAll('[role=status]')].some(e=>e.textContent.includes('缓冲中'))};
    });
    assert.ok(newSource.ready<2,'real delayed new source must still be undecoded');
    assert.deepEqual(newSource.after,newSource.before,'new source loading must retain the last decoded canvas frame');
    assert.ok(!newSource.fullPending,'undecoded new source must not cover the last frame with a fullscreen pending scrim');
    assert.ok(newSource.hint,'undecoded new source must show the corner buffering hint');
    await page.waitForFunction(()=>document.querySelector('audio')?.paused===false&&![...document.querySelectorAll('[role=status]')].some(e=>e.textContent.includes('缓冲中')));
    await page.getByRole('button',{name:'暂停',exact:true}).click();
    console.log('PASS delayed new source: readyState<2 retains the canvas with only a corner hint');
    const panel = await checkReviewRevisions();
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    const beforeAccount=requests.filter(r=>r.path.endsWith('/arrangement')).length;
    await panel.evaluate(()=>window.teamCache.bind('B'));
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForTimeout(800);
    assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>beforeAccount,'account generation must invalidate the prior review memory');
    console.log('PASS account: cache generation change cannot reuse previous account projection');
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    workspaceStatus=403;
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForTimeout(450);
    assert.equal(await panel.locator('[data-testid=batch-unified-review-screen]').count(),0,'403 must immediately discard the cached review UI');
    workspaceStatus=200;
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    const afterDenied=requests.filter(r=>r.path.endsWith('/arrangement')).length;
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForTimeout(650);
    assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>afterDenied,'re-authorized review must reload, never resurrect the revoked cache');
    console.log('PASS authorization: denial discards cache and reauthorization needs fresh arrangements');
    for(const status of [401,404]) {
      await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();workspaceStatus=status;
      await panel.getByRole('button',{name:'检查成片',exact:true}).click();await panel.waitForTimeout(450);
      assert.equal(await panel.locator('[data-testid=batch-unified-review-screen]').count(),0,`${status}: cached review must disappear`);
      workspaceStatus=200;await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
      const before=requests.filter(r=>r.path.endsWith('/arrangement')).length;
      await panel.getByRole('button',{name:'检查成片',exact:true}).click();await panel.waitForTimeout(700);
      assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>before,`${status}: revoked memory must not resurrect`);
    }
    for(const name of ['06另一批','06批次']) {
      await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
      await panel.getByRole('button',{name:new RegExp(name+' ')}).click();
      const before=requests.filter(r=>r.path.endsWith('/arrangement')).length;
      await panel.getByRole('button',{name:'检查成片',exact:true}).click();await panel.waitForTimeout(700);
      assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>before,'batch switch, including A→B→A, must read fresh arrangements');
    }
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();batch.currentVersionId='batch-v2';
    const beforeVersion=requests.filter(r=>r.path.endsWith('/arrangement')).length;
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();await panel.waitForTimeout(750);
    assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>beforeVersion,'batch version change must invalidate prior projection');
    console.log('PASS invalidation: 401/403/404, batch A→B→A and batch version all discard old memory');
    await panel.getByRole('button',{name:'配音BGM',exact:true}).click();
    const gainSlider=panel.getByText('成片口播音量',{exact:true}).locator('..').locator('..').locator('input[type=range]');
    await gainSlider.focus();await gainSlider.press('ArrowLeft');
    await panel.getByRole('button',{name:'应用音量',exact:true}).click();
    const beforeEditReturn=requests.filter(r=>r.path.endsWith('/arrangement')).length;
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForTimeout(600);
    assert.ok(requests.filter(r=>r.path.endsWith('/arrangement')).length>beforeEditReturn,'in-flight edit must invalidate memory before the server revision changes');
    await panel.waitForTimeout(1000);
    await panel.getByRole('button',{name:'配音BGM',exact:true}).click();
    assert.equal(await gainSlider.inputValue(),'-1','save completing after leaving the step must still refresh the outer revision and edited view');
    console.log('PASS edit intent: leaving during save cannot restore a pre-edit projection');
    for(const action of ['space','drag','switch']) {
      await panel.getByRole('button',{name:'成片',exact:true}).click();
      await panel.locator('[data-toggle-play]').click();
      await panel.waitForFunction(()=>[...document.querySelectorAll('[data-media-frame]>video')].some(v=>!v.paused)&&![...document.querySelectorAll('[role=status]')].some(e=>e.textContent.includes('缓冲中')));
      await fault(panel);
      await panel.getByText('缓冲中…',{exact:true}).waitFor();
      // Let canplay arrive, but keep the old run's video.play promise pending
      // so the user's actual operation must also revoke that continuation.
      await panel.evaluate(()=>{
        window.nativePlay=HTMLMediaElement.prototype.play;window.pendingPlay=false;
        HTMLMediaElement.prototype.play=function(){
          if(this!==window.blocked)return window.nativePlay.call(this);
          window.pendingPlay=true;
          return new Promise((resolve,reject)=>setTimeout(()=>window.nativePlay.call(this).then(resolve,reject),240));
        };
      });
      await release(panel);
      await panel.waitForFunction(()=>window.pendingPlay,{},{timeout:5000});
      assert.ok(await panel.getByText('缓冲中…',{exact:true}).isVisible(),'operation must occur during buffering');
      if(action==='space') {
        await panel.locator('[data-media-frame]').click();
        await panel.keyboard.press('Space');
      } else if(action==='drag') {
        const range=panel.getByRole('slider',{name:'播放位置',exact:true}),box=await range.boundingBox();
        const value=Number(await range.inputValue()),max=Number(await range.getAttribute('max'));
        await panel.mouse.move(box.x+box.width*(value/max),box.y+box.height/2);await panel.mouse.down();
        await panel.mouse.move(box.x+box.width*.65,box.y+box.height/2,{steps:8});await panel.mouse.up();
      } else {
        await panel.getByRole('button',{name:'隐藏此成片',exact:true}).first().click();
        await panel.getByRole('heading',{name:/视频预览 · 02 two/}).waitFor();
      }
      const afterAction=Number(await panel.getByRole('slider',{name:'播放位置',exact:true}).inputValue());
      await panel.waitForTimeout(380);
      assert.equal(await panel.locator('[data-toggle-play]').getAttribute('aria-label'),'播放',`${action}: user operation must stop/revoke the old run immediately`);
      assert.ok(Math.abs(Number(await panel.getByRole('slider',{name:'播放位置',exact:true}).inputValue())-afterAction)<.05,`${action}: no late clock continuation`);
      assert.ok(await panel.evaluate(()=>[...document.querySelectorAll('audio'),...document.querySelectorAll('[data-media-frame]>video'),window.blocked].every(v=>v.paused)),`${action}: old canplay/play promise cannot revive media`);
      await panel.evaluate(()=>{HTMLMediaElement.prototype.play=window.nativePlay;window.blocked.dispatchEvent(new Event('canplay'));});
      console.log(`PASS buffered ${action}: real user operation wins over old canplay and delayed play`);
    }
    batch.status='running';
    await panel.getByRole('button',{name:'脚本与口播',exact:true}).click();
    await panel.getByRole('button',{name:'检查成片',exact:true}).click();
    await panel.waitForTimeout(650);
    await panel.locator('[data-toggle-play]').click();
    await panel.waitForFunction(()=>[...document.querySelectorAll('[data-media-frame]>video')].some(v=>!v.paused));
    await panel.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
    await panel.waitForTimeout(300);const hiddenRequests=requests.length;
    await panel.waitForTimeout(3300);
    assert.equal(requests.length,hiddenRequests,'hidden page must stop nonessential task/workspace polling');
    assert.ok(await panel.evaluate(()=>[...document.querySelectorAll('audio,video')].every(v=>v.paused)),'hidden page must pause all media');
    await panel.evaluate(()=>{delete document.hidden;delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));});
    await panel.waitForTimeout(450);
    assert.equal(await panel.locator('[data-toggle-play]').getAttribute('aria-label'),'播放','restoring visibility must not auto-resume');
    assert.deepEqual(await panel.evaluate(()=>Object.keys(localStorage).filter(key=>!/theme|proxy-playback|^mixcut-layout-v2$/.test(key))),[],'review business state must never enter localStorage');
    const layout=await panel.evaluate(()=>JSON.parse(localStorage.getItem('mixcut-layout-v2')));
    assert.deepEqual(Object.keys(layout).sort(),['colOffA','navOff','repOff','repW','rgtOff','rgtW'],'existing layout key may contain only geometry/preferences');
    for(const key of ['navOff','colOffA','repOff','rgtOff'])assert.equal(typeof layout[key],'boolean');
    for(const key of ['repW','rgtW'])assert.ok(Number.isFinite(layout[key])&&layout[key]>0);
    await panel.evaluate(()=>window.teamCache.bind(null));
    assert.equal(await panel.locator('[data-testid=batch-unified-review-screen]').count(),0,'logout must synchronously drop review projection');
    console.log('PASS hidden/logout: media and polling stop, return stays paused, logout removes all projection');
    batch.status='completed';
    await panel.close();
    materialMode=true;
    const material=await browser.newPage({viewport:{width:1280,height:900}});
    material.on('pageerror',e=>{errors.push(e.message);console.error('material pageerror:',e.message);});
    await material.goto(`http://127.0.0.1:${server.address().port}/?panel=1`);
    await material.getByRole('button',{name:'预览素材 素材A',exact:true}).click({timeout:5000}).catch(async e=>{console.error(await material.locator('body').innerText());throw e;});
    const dialog=material.getByRole('dialog');
    await dialog.locator('video').waitFor();
    await material.waitForFunction(()=>document.querySelector('[role=dialog] video')?.readyState>=2);
    await dialog.getByRole('button',{name:'生成低清代理',exact:true}).click();
    await material.evaluate(async()=>{window.materialVideo=document.querySelector('[role=dialog] video');await window.materialVideo.play();});
    proxyReady=true;
    await material.getByText('低清代理 · 已就绪',{exact:true}).waitFor({timeout:5000});
    assert.ok(await material.evaluate(()=>window.materialVideo===document.querySelector('[role=dialog] video')),'background proxy completion must preserve the active video instance');
    assert.ok(await material.evaluate(()=>!window.materialVideo.paused&&window.materialVideo.currentTime>.3),'proxy-ready must not interrupt or reset playback');
    console.log('PASS proxy: real preparation task completion updates status without busting the playing source');
  }
  }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await new Promise(resolve=>server?server.close(resolve):resolve());
  fs.rmSync(temp,{recursive:true,force:true});
}
