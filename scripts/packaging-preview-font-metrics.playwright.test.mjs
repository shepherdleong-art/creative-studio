// Run: node scripts/packaging-preview-font-metrics.playwright.test.mjs
// Compares real f1-f4 cover/body text boxes with the original fonts and the
// preview-only full-glyph WOFF2 companions. No app service or user data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { packagingPreviewHtml } from '../lib/media-core/packaging-preview.ts';
import { rewritePackagingPreviewResources } from '../lib/media-core/packaging-preview-resources.ts';

const root = process.cwd();
const packagingDir = path.join(root, 'packaging');
const vars = {
  title: '舒适重卷沙发',
  subtitle: '洁净省心',
  point1: '2.82m',
  point2: '107°松腰',
  point3: '拟鲨鳍撞设计',
  accent1: '',
  accent2: '',
  accent3: '',
};
const config = {
  enabled: true,
  template: 'overlay-poster',
  varsOverrides: {},
  pointCues: [{ id: 'font_probe', text: '宽敞舒适好打理', startSec: 1, endSec: 4 }],
  pointCuesMode: 'timed',
};
const manifest = JSON.parse(fs.readFileSync(path.join(packagingDir, 'fonts/preview-woff2.json'), 'utf8'));
const woff2ByHash = new Map(manifest.fonts.map((entry) => [entry.woff2Sha256, path.join(packagingDir, 'fonts', entry.woff2)]));
const woff2BySource = new Map(manifest.fonts.map((entry) => [entry.source, entry]));
const sharedAssetHits = new Map();

const mime = {
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

function previewHtml(template, woff2) {
  const html = packagingPreviewHtml({
    config: { ...config, template },
    vars,
    totalSec: 6.833,
    coverSec: 20 / 24,
    edit: false,
  });
  if (!woff2) return html;
  return rewritePackagingPreviewResources(html, {
    packagingDir,
    templateDir: path.join(packagingDir, 'templates', template),
    fontRoot: path.join(packagingDir, 'fonts'),
    baseHref: `/api/packaging/templates/${template}/`,
    sharedAssetUrl: (relative) => relative.startsWith('fonts/')
      ? `/${relative.split('/').map(encodeURIComponent).join('/')}`
      : null,
    previewWoff2: (fontRelative) => {
      const entry = woff2BySource.get(fontRelative.slice('fonts/'.length));
      return entry ? { relative: `fonts/${entry.woff2}`, sha256: entry.woff2Sha256 } : null;
    },
    readAsset: (relative) => {
      const file = path.join(packagingDir, ...relative.split('/'));
      return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : null;
    },
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    const template = url.searchParams.get('template') || 'overlay-poster';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(previewHtml(template, url.searchParams.get('woff2') === '1'));
    return;
  }
  if (url.pathname.startsWith('/api/packaging/shared-assets/')) {
    const segments = url.pathname.split('/');
    const hash = segments[4];
    const relative = segments.slice(5).join('/');
    const file = relative === `fonts/${path.basename(woff2ByHash.get(hash) ?? '')}` ? woff2ByHash.get(hash) : null;
    if (!file) { res.writeHead(404).end(); return; }
    sharedAssetHits.set(relative, (sharedAssetHits.get(relative) ?? 0) + 1);
    res.setHeader('Content-Type', 'font/woff2');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.end(fs.readFileSync(file));
    return;
  }
  if (url.pathname.startsWith('/fonts/')) {
    const file = path.join(packagingDir, 'fonts', decodeURIComponent(url.pathname.slice('/fonts/'.length)));
    if (!file.startsWith(path.join(packagingDir, 'fonts') + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type', mime[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
    return;
  }
  const relative = decodeURIComponent(url.pathname).replace(/^\/api\/packaging\/templates\//, '');
  let file = path.resolve(packagingDir, 'templates', relative);
  if (!file.startsWith(path.join(packagingDir, 'templates') + path.sep)) { res.writeHead(404).end(); return; }
  if (!fs.existsSync(file) && relative.includes('/fonts/')) file = path.join(packagingDir, 'fonts', relative.split('/fonts/')[1]);
  if (!fs.existsSync(file) && relative.includes('/stickers/')) file = path.join(packagingDir, 'stickers', relative.split('/stickers/')[1]);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', mime[path.extname(file).toLowerCase()] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

async function sample(page, template, woff2) {
  networkErrors.length = 0;
  fontResponses.length = 0;
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(`${origin}/?template=${encodeURIComponent(template)}${woff2 ? '&woff2=1' : ''}`);
  await page.waitForFunction(() => Boolean(window.__timelines?.overlay));
  // packagingPreviewHtml injects a delayed autoplay for standalone previews;
  // let it fire before pausing so cover-note transforms cannot keep moving.
  await page.waitForTimeout(150);
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.__timelines.overlay.pause();
    window.__timelines.overlay.seek(0.4);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.waitForTimeout(400);
  const fontFaceSources = await page.evaluate(() => [...document.styleSheets]
    .flatMap((sheet) => {
      try {
        return [...sheet.cssRules];
      } catch {
        return [];
      }
    })
    .filter((rule) => rule instanceof CSSFontFaceRule)
    .map((rule) => rule.style.getPropertyValue('src')));
  const collect = () => page.evaluate(() => {
    const root = document.querySelector('#root').getBoundingClientRect();
    const seen = new Set();
    return Object.fromEntries([...document.querySelectorAll('[data-point-id], .brand, .ptxt, .note .txt')]
      .flatMap((element, index) => {
        const id = element.getAttribute('data-point-id')
          || `${element.tagName.toLowerCase()}.${String(element.className).trim() || 'text'}:${index}`;
        if (seen.has(id)) return [];
        seen.add(id);
        const rect = element.getBoundingClientRect();
        const css = getComputedStyle(element);
        return [[id, {
          x: rect.x - root.x,
          y: rect.y - root.y,
          width: rect.width,
          height: rect.height,
          fontSize: parseFloat(css.fontSize),
          lineHeight: parseFloat(css.lineHeight) || 0,
        }]];
      }));
  });
  const cover = await collect();
  await page.evaluate(async () => {
    window.__timelines.overlay.seek(2);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.waitForTimeout(120);
  const body = await collect();
  const resources = await page.evaluate(() => performance.getEntriesByType('resource')
    .map((entry) => new URL(entry.name).pathname));
  return {
    cover,
    body,
    resources,
    fontFaceSources,
    networkErrors: [...networkErrors],
    fontResponses: [...fontResponses],
  };
}

let browser;
let networkErrors = [];
let fontResponses = [];
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1080, height: 1440 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname;
    const contentType = response.headers()['content-type'] ?? '';
    if (response.status() >= 400) networkErrors.push(`${response.status()} ${pathname}`);
    if (['.ttf', '.otf', '.woff2'].includes(path.extname(pathname).toLowerCase())) {
      fontResponses.push({ pathname, status: response.status(), contentType });
    }
  });
  page.on('requestfailed', (request) => networkErrors.push(`failed ${request.url()}`));
  const failures = [];
  const expectedWoff2 = {
    'overlay-poster': ['FZY4JW.woff2', 'FZZDHJW.woff2'],
    'overlay-journal': ['FZZDHJW.woff2'],
    'overlay-minimal': ['FZLTKHJW.woff2'],
    'overlay-variety': [],
  };
  let totalWoff2Requests = 0;
  for (const template of ['overlay-poster', 'overlay-journal', 'overlay-minimal', 'overlay-variety']) {
    const original = await sample(page, template, false);
    const previewWoff2 = await sample(page, template, true);
    totalWoff2Requests += previewWoff2.fontResponses.filter((entry) => entry.pathname.endsWith('.woff2')).length;
    assert.deepEqual(original.networkErrors, [], `${template} original network errors`);
    assert.deepEqual(previewWoff2.networkErrors, [], `${template} WOFF2 network errors`);
    for (const font of expectedWoff2[template]) {
      assert.ok(previewWoff2.resources.some((entry) => entry.endsWith(`/${font}`)),
        `${template} must load ${font}, got ${previewWoff2.resources.join(' | ')}`);
      const response = previewWoff2.fontResponses.find((entry) => entry.pathname.endsWith(`/${font}`));
      assert.ok(response, `${template} must receive a response for ${font}`);
      assert.equal(response.status, 200, `${template} ${font} status`);
      assert.match(response.contentType, /font\/woff2/, `${template} ${font} content-type`);
      assert.ok(previewWoff2.fontFaceSources.some((src) => src.includes(font) && /format\(["']woff2["']\)/.test(src)),
        `${template} browser font-face must reference ${font}`);
    }
    assert.ok(original.resources.some((entry) => entry.endsWith(`/fonts/${template === 'overlay-minimal' ? 'FZLTKHJW.TTF' : 'FZZDHJW.TTF'}`))
      || expectedWoff2[template].length === 0,
    `${template} original face must load its shipped TTF`);
    let maxDelta = 0;
    let samples = 0;
    for (const phase of ['cover', 'body']) {
      for (const [id, before] of Object.entries(original[phase])) {
        const after = previewWoff2[phase][id];
        assert.ok(after, `${template} ${phase} ${id} must remain visible with WOFF2`);
        for (const field of ['x', 'y', 'width', 'height', 'fontSize', 'lineHeight']) {
          const delta = Math.abs(before[field] - after[field]);
          maxDelta = Math.max(maxDelta, delta);
          samples += 1;
          if (delta > 1) failures.push(`${template} ${phase} ${id}.${field}: ${before[field]} -> ${after[field]}`);
        }
      }
    }
    console.log(`${template}: ${samples} metric deltas checked, max ${maxDelta.toFixed(3)}px`);
  }
  assert.ok(totalWoff2Requests > 0, `expected nonzero WOFF2 requests, got ${totalWoff2Requests}`);
  const sharedJournalFont = manifest.fonts.find((entry) => entry.source === 'FZZDHJW.TTF');
  assert.ok(sharedJournalFont);
  assert.equal(
    sharedAssetHits.get(`fonts/${sharedJournalFont.woff2}`),
    1,
    'f1/f2 must reuse the same shared WOFF2 from the browser cache instead of downloading it again',
  );
  console.log(`WOFF2 font requests: ${totalWoff2Requests}`);
  assert.deepEqual(errors, [], `browser errors: ${errors.join(' | ')}`);
  assert.deepEqual(failures, [], `WOFF2 metrics drift >1px: ${failures.join(' | ')}`);
  console.log('PASS: f1-f4 cover/body text bounding boxes and metrics match the original fonts within 1px');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
