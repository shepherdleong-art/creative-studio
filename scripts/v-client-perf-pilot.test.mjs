import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { observePilot } from '../dist-desktop/client/v-perf-observer.js';
import { PilotSamples, isPilotIdentity, PILOT_RELEASE } from '../dist-desktop/client/v-perf-samples.js';

assert.equal(isPilotIdentity(PILOT_RELEASE, 'studio-prod', 'V', 'another-device'), false);
assert.equal(isPilotIdentity(PILOT_RELEASE, 'studio-prod', null, 'another-device'), false);
assert.equal(isPilotIdentity('ordinary', 'studio-prod', 'V', 'another-device'), false);
const dir = await mkdtemp(path.join(os.tmpdir(), 'v-perf-test-'));
const browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
try {
  const uploads = [];
  const samples = new PilotSamples(dir, async code => { uploads.push(code); });
  const page = await browser.newPage();
  const sent = [];
  await page.exposeFunction('receiveSample', event => {sent.push(event.code); samples.accept(event.code);});
  await page.route('https://fixture.test/**', async route => {
    if (route.request().url().includes('/api/images/')) {
      await delay(1100);
      await route.fulfill({contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHJkAAAAASUVORK5CYII=', 'base64')});
    } else {
      await route.fulfill({contentType: 'text/html',body: '<meta charset="utf-8"><button aria-label="放大预览：私有文件名">放大</button><div role="dialog"></div>'});
    }
  });
  await page.goto('https://fixture.test/');
  await page.evaluate(() => {
    window.desktopBridge = {reportClientError: window.receiveSample};
    document.querySelector('button').onclick = () => {
      const image = new Image(); image.src = '/api/images/private?token=hidden'; document.querySelector('[role=dialog]').append(image);
    };
  });
  assert.equal(await page.locator('button[aria-label^="放大预览"]').count(), 1);
  await page.evaluate(observePilot, true);
  await page.locator('button').click();
  await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
  await delay(100);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  for (let i=0;i<30 && !uploads.length;i++) await delay(50);
  assert(sent.some(code => /^zoom_1_/.test(code)));
  assert(sent.some(code => /^image_1_/.test(code)));
  assert.equal(uploads.length, 1);
  samples.accept('project_1_4000_3000');
  samples.accept('private-data-here');
  await delay(150);
  const rows = await readFile(path.join(dir,'samples.jsonl'),'utf8');
  assert.match(rows, /project_1_4000_3000/);
  assert.doesNotMatch(rows, /private|hidden|token|私有/);
  assert.equal(uploads.length, 1);
  await page.evaluate(observePilot, false);
  const before = sent.length;
  await page.locator('button').click();
  await delay(1300);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  assert.equal(sent.length, before);
  console.log('PASS: delayed image, click-to-load, local projection, one slow report, identity negatives and stop');
} finally { await browser.close(); await rm(dir,{recursive:true,force:true}); }
