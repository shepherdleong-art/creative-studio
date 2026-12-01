// Uses the same isolated standalone and managed fixture as the team speed benchmark.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { prepareFixtures, withLocalService } from './team-server/page-speed-fixtures.mjs';

await withLocalService(async (service) => {
  const { a, employee, mixcut } = await prepareFixtures(service, []);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === service.origin
      ? route.continue() : route.abort('blockedbyclient'));
    await context.addInitScript(() => {
      const original = HTMLMediaElement.prototype.play;
      window.voicePreviewAudios = [];
      HTMLMediaElement.prototype.play = function play() {
        if (this instanceof HTMLAudioElement && !this.isConnected) window.voicePreviewAudios.push(this);
        return original.call(this);
      };
    });
    const page = await context.newPage();
    await page.goto(service.origin + '/team/login', { waitUntil: 'networkidle' });
    await page.locator('input[autocomplete="username"]').fill(employee.id);
    await page.locator('input[autocomplete="current-password"]').fill(employee.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/');

    await page.route('**/api/team/models?kind=tts', async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const providers = await response.json();
      await route.fulfill({
        response,
        json: providers.map(provider => provider.id === 'vapi-qwen3-tts'
          ? { ...provider, voices: [{ id: 'Cherry', label: '本地测试音色' }] }
          : provider),
      });
    });
    const wav = path.join(service.root, 'storage', 'fixtures', 'mixcut-real', 'narration.wav');
    await page.route('**/api/providers/tts/*/preview', route => route.fulfill({ path: wav, contentType: 'audio/wav' }));
    const query = new URLSearchParams({ tab: 'final-edit', filmShotSet: mixcut.shotSetA });
    await page.goto(service.origin + '/projects/' + a.id + '?' + query);
    const mixcutView = page.locator(`[data-mixcut-shot-set-id="${mixcut.shotSetA}"]`);
    await mixcutView.getByRole('button', { name: 'AI 智能创作', exact: true }).click();
    await mixcutView.getByRole('button', { name: '试听', exact: true }).first().click();
    await page.waitForFunction(() => {
      const audio = window.voicePreviewAudios[0];
      return audio && !audio.paused && !audio.muted && audio.volume > 0 && audio.currentTime > 0.3;
    });
    const snapshot = () => page.evaluate(() => window.voicePreviewAudios.map(audio => ({
      paused: audio.paused, atSec: audio.currentTime, muted: audio.muted, volume: audio.volume,
      detached: !audio.isConnected,
    })));
    const playing = await snapshot();
    assert.equal(playing.length, 1);
    assert.equal(playing[0].detached, true);
    await page.getByRole('tab', { name: '视频', exact: true }).click();
    await expect.poll(async () => (await snapshot())[0].paused).toBe(true);
    const hidden = await snapshot();
    await page.waitForTimeout(600);
    assert.deepEqual(await snapshot(), hidden, '隐藏后真实试听播放头停止');
    await page.getByRole('tab', { name: '混剪', exact: true }).click();
    await mixcutView.getByRole('button', { name: '试听', exact: true }).first().waitFor();
    assert.deepEqual(await snapshot(), hidden, '切回不会自行重播上次试听');
    console.log(JSON.stringify({ buildId: service.buildId, playing, hidden, resumedOnReturn: false, realPaidProviderCalls: 0 }));
  } finally {
    await browser.close();
  }
});
