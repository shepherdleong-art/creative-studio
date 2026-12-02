// Cache-enabled supplement to the frozen project-workflow benchmark.
// Run: node scripts/team-phase2-cache-aware-benchmark.mjs --out outputs/.../cache-aware.json
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { prepareFixtures, withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi, makeSolidPng } from './team-server/ui-acceptance-fixtures.mjs';

const SAMPLE_COUNT = 20;
const BASELINE_PATH = 'outputs/2026-12-02-project-workflow-speed-after-final/local-before.json';

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
}

function cookiesFor(origin, session) {
  return session.cookies.map((cookie) => {
    const separator = cookie.indexOf('=');
    return { url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1) };
  });
}

function finalEditUrl(fixtures, origin) {
  return `${origin}/projects/${encodeURIComponent(fixtures.a.id)}`
    + `?tab=final-edit&filmShotSet=${encodeURIComponent(fixtures.mixcut.shotSetA)}`
    + `&filmGroup=${encodeURIComponent(fixtures.mixcut.groupId)}`;
}

async function installIframeProbe(context) {
  await context.addInitScript(() => {
    window.__phase2PackagingMountEpoch = null;
    const remember = () => {
      if (window.__phase2PackagingMountEpoch !== null) return;
      if (!document.querySelector('iframe[data-packaging-overlay]')) return;
      window.__phase2PackagingMountEpoch = performance.timeOrigin + performance.now();
    };
    new MutationObserver(remember).observe(document, { childList: true, subtree: true });
    requestAnimationFrame(remember);
  });
}

async function waitPackagingReady(page, expected, timeoutMs = 60_000) {
  await page.waitForFunction(() => Number.isFinite(window.__phase2PackagingMountEpoch), null, { timeout: timeoutMs });
  return page.evaluate(async ({ expected, timeoutMs }) => {
    const started = window.__phase2PackagingMountEpoch;
    while (performance.timeOrigin + performance.now() - started <= timeoutMs) {
      const frame = document.querySelector('iframe[data-packaging-overlay]');
      const doc = frame?.contentDocument;
      if (frame && doc?.readyState === 'complete' && doc.fonts?.status === 'loaded') {
        const text = doc.body?.innerText?.replace(/\s+/g, ' ') ?? '';
        if (text.includes(expected.title) && (!expected.point || text.includes(expected.point))) {
          return { status: 'measured', ms: performance.timeOrigin + performance.now() - started };
        }
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return { status: 'invalid', reason: 'packaging iframe did not become ready' };
  }, { expected, timeoutMs });
}

async function navigatePackaging(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  assert.equal(response?.status(), 200, `packaging page response ${url}`);
}

const { values } = parseArgs({
  options: { out: { type: 'string' } },
  allowPositionals: false,
});
if (!values.out) throw new Error('--out <cache-aware.json> is required');
const outPath = path.resolve(values.out);
const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
const baselineSecondA = baseline.scenarios['packaging-ready'].delays['200'].breakdown['second-a'].summary?.p50Ms
  ?? baseline.scenarios['packaging-ready'].delays['200'].breakdown['second-a'].p50Ms;
const targetP50Ms = baselineSecondA * 0.25;

await withLocalService(async (service) => {
  const fixtures = await prepareFixtures(service, []);
  const api = createUiAcceptanceApi(service.origin);
  const groupPath = `/api/final-edit-groups/${encodeURIComponent(fixtures.mixcut.groupId)}`;
  let group = await api.json(fixtures.employeeSession, groupPath);
  if (group.packaging?.layoutResolution?.status !== 'resolved') {
    const resolved = await api.json(fixtures.employeeSession, `${groupPath}/packaging-layout`, 'POST', {
      operation: 'revalidate',
      expectedRevision: group.revision,
      variantId: fixtures.mixcut.variantId,
      expectedPackaging: group.packaging,
    });
    assert.equal(resolved.status, 'resolved');
    group = resolved.view ?? await api.json(fixtures.employeeSession, groupPath);
  }
  assert.equal(group.packaging?.enabled, true, 'packaging must be enabled');
  assert.equal(group.packaging.layoutResolution?.status, 'resolved');

  const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-features=Translate'] });
  try {
    const context = await browser.newContext({
      viewport: { width: 1536, height: 864 },
      locale: 'zh-CN',
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    await context.addCookies(cookiesFor(service.origin, fixtures.employeeSession));
    await installIframeProbe(context);
    const page = await context.newPage();

    const expected = {
      title: group.coverTitle.primary.text,
      point: group.packaging.pointCues?.[0]?.text ?? '',
    };
    const url = finalEditUrl(fixtures, service.origin);
    await navigatePackaging(page, url);
    const warmup = await waitPackagingReady(page, expected);
    assert.equal(warmup.status, 'measured', warmup.reason);

    const samples = [];
    const sharedAssetBytes = [];
    const sharedAssetRequests = [];
    const sharedAssetCacheHits = [];
    const sharedAssetDetail = [];
    for (let index = 0; index < SAMPLE_COUNT; index += 1) {
      await navigatePackaging(page, `${service.origin}/projects`);
      await navigatePackaging(page, url);
      const measured = await waitPackagingReady(page, expected);
      assert.equal(measured.status, 'measured', measured.reason);
      const shared = await page.evaluate(() => performance.getEntriesByType('resource')
        .filter((entry) => new URL(entry.name).pathname.startsWith('/api/packaging/shared-assets/'))
        .map((entry) => ({
          url: entry.name,
          transferSize: Number(entry.transferSize ?? 0),
          encodedBodySize: Number(entry.encodedBodySize ?? 0),
          decodedBodySize: Number(entry.decodedBodySize ?? 0),
        })));
      samples.push(measured.ms);
      sharedAssetRequests.push(shared.length);
      sharedAssetBytes.push(shared.reduce((total, entry) => total + entry.transferSize, 0));
      sharedAssetCacheHits.push(shared.filter((entry) => entry.transferSize === 0 && entry.decodedBodySize > 0).length);
      if (index === 0) sharedAssetDetail.push(...shared);
    }

    const media = await api.uploadProjectImage(fixtures.employeeSession, fixtures.a.id, {
      bytes: makeSolidPng(211, 73, [54, 116, 171]),
      name: '二期缓存感知补充媒体.png',
    });
    const mediaFirst = await page.evaluate(async (mediaUrl) => {
      const response = await fetch(mediaUrl, { cache: 'default' });
      return {
        status: response.status,
        bytes: (await response.arrayBuffer()).byteLength,
        etag: response.headers.get('etag'),
        cacheControl: response.headers.get('cache-control'),
      };
    }, media.imageUrl);
    await page.waitForTimeout(100);
    const mediaSecond = await page.evaluate(async ({ mediaUrl, etag }) => {
      const response = await fetch(mediaUrl, {
        cache: 'no-store',
        headers: { 'If-None-Match': etag },
      });
      return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
    }, { mediaUrl: media.imageUrl, etag: mediaFirst.etag });

    const p50 = percentile(samples, 0.5);
    const p95 = percentile(samples, 0.95);
    const report = {
      schemaVersion: 1,
      kind: 'phase2-cache-aware-supplement',
      generatedAt: new Date().toISOString(),
      source: {
        commit: process.env.GIT_HEAD ?? '',
        buildId: service.buildId,
      },
      options: {
        samples: SAMPLE_COUNT,
        cacheInterception: false,
        routeLatencyMs: 0,
      },
      packagingSecondOpen: {
        baselineP50Ms: baselineSecondA,
        targetP50Ms,
        p50Ms: p50,
        p95Ms: p95,
        maxMs: Math.max(...samples),
        dropRatio: 1 - p50 / baselineSecondA,
        pass: p50 <= targetP50Ms,
        sharedAssetNetworkBytesP50: percentile(sharedAssetBytes, 0.5),
        sharedAssetRequestCountP50: percentile(sharedAssetRequests, 0.5),
        sharedAssetCacheHitsP50: percentile(sharedAssetCacheHits, 0.5),
        firstSampleSharedAssetResponses: sharedAssetDetail,
        samples,
      },
      managedMedia: {
        firstStatus: mediaFirst.status,
        firstBytes: mediaFirst.bytes,
        cacheControl: mediaFirst.cacheControl,
        etag: mediaFirst.etag,
        secondStatus: mediaSecond.status,
        secondBytes: mediaSecond.bytes,
        conditional304Observed: mediaSecond.status === 304,
        pass: mediaSecond.status === 304 && mediaSecond.bytes === 0,
      },
      limitation: {
        frozenBenchmarkUsesContextRoute: true,
        explanation: 'Playwright context.route() disables Chromium HTTP cache; this supplement performs no request interception or CDP network emulation, so browser cache reuse is measured directly.',
      },
    };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
});
