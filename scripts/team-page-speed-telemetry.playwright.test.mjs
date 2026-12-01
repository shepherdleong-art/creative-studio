import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from '@playwright/test';
import * as benchmark from './team-server/page-speed-browser.mjs';

const scenario = { url: '/', markers: [{ selector: '#result', text: '运行总览 12' }] };

test('a saturated browser timing buffer and a cached view preserve separate click and response evidence', async () => {
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end([
        '<main><p id="result">运行总览 12</p><button id="refresh">刷新</button><button id="link">回到项目</button></main>',
        '<script>',
        'refresh.onclick=()=>fetch("/api/team/console/overview").then(r=>r.json());',
        'link.onclick=()=>{fetch("/target?_rsc=fixture",{headers:{RSC:"1"}});result.textContent="目标项目 A";};',
        '</script>',
      ].join('\n'));
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end('{"running":12}');
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const window = await benchmark.openWarmBenchmarkWindow(browser, origin, undefined, 200, scenario);
    try {
      const { page } = window;
      await page.evaluate(async () => {
        performance.setResourceTimingBufferSize(1);
        performance.clearResourceTimings();
        await (await fetch('/fill-timing-buffer')).text();
      });
      await page.waitForFunction(() => performance.getEntriesByType('resource').length === 1);
      const refreshed = await benchmark.measureWarmClick(window, page.locator('#refresh'), { ...scenario, refresh: true });
      assert.equal(refreshed.status, 'measured');
      assert.ok(refreshed.durationMs >= 200, 'manual refresh waits for the new overview response');
      assert.deepEqual(refreshed.routeDelays.map(delay => delay.responseHeld), [true]);

      const cached = await benchmark.measureWarmClick(window, page.locator('#link'), {
        url: '/target', markers: [{ selector: '#result', text: '目标项目 A' }],
      });
      assert.equal(cached.status, 'measured');
      assert.equal(cached.routeDelays.length, 1);
      const [route] = cached.routeDelays;
      assert.equal(route.kind, 'rsc');
      assert.equal(route.responseHeld, true);
      assert.ok(route.milliseconds >= 200);
      assert.ok(cached.durationMs < route.milliseconds, 'route proof cannot extend click-to-frame timing');
      assert.ok(cached.requests.filter(request => request.path === '/target').every(request => request.endMs === undefined));
    } finally {
      await window.context.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
