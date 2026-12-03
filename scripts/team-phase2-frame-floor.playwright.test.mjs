// Measures the browser's irreducible click -> next-rAF visibility floor.
// Run: node scripts/team-phase2-frame-floor.playwright.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from '@playwright/test';

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
}

test('60 Hz click-to-paint floor without business work', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 720 } });
    await page.setContent(`<!doctype html><button id="probe" style="width:160px;height:48px">no-op</button>`);
    const samples = [];
    for (let index = 0; index < 20; index += 1) {
      const measured = page.evaluate(() => new Promise((resolve) => {
        document.getElementById('probe').addEventListener('click', () => {
          const clickedAt = performance.now();
          requestAnimationFrame(() => resolve(performance.now() - clickedAt));
        }, { once: true });
      }));
      await page.locator('#probe').click();
      samples.push(await measured);
    }
    const p50 = percentile(samples, 0.5);
    const p95 = percentile(samples, 0.95);
    assert.ok(p50 > 0);
    console.log(JSON.stringify({
      kind: 'phase2-click-to-raf-floor',
      samples: 20,
      p50Ms: p50,
      p95Ms: p95,
      minMs: Math.min(...samples),
      maxMs: Math.max(...samples),
      repeatedSamples: samples,
    }));
  } finally {
    await browser.close();
  }
});
