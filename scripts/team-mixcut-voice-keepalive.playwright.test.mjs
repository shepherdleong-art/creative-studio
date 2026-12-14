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

    const modelList = page.waitForResponse('**/api/team/models?kind=tts');
    const wav = path.join(service.root, 'storage', 'fixtures', 'mixcut-real', 'narration.wav');
    await page.route('**/api/providers/tts/vapi-qwen3-tts/preview', route => route.fulfill({ path: wav, contentType: 'audio/wav' }));
    const query = new URLSearchParams({ tab: 'final-edit', filmShotSet: mixcut.shotSetA });
    await page.goto(service.origin + '/projects/' + a.id + '?' + query);
    const mixcutView = page.locator(`[data-mixcut-shot-set-id="${mixcut.shotSetA}"]`);
    await mixcutView.getByRole('button', { name: 'AI 智能创作', exact: true }).click();
    const providerSelect = mixcutView.getByLabel('配音服务', { exact: true });
    await providerSelect.selectOption('vapi-qwen3-tts');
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

    // 豆包音色使用正式模型清单和随包音频，禁止模拟试听接口掩盖团队版 404。
    const providers = await (await modelList).json();
    const voices = providers.find(provider => provider.id === 'doubao-seed-tts-2').voices;
    assert.equal(voices.length, 12);
    assert.ok(voices.some(voice => voice.label === '黑猫侦探社咪仔'));
    const synthRequests = [];
    page.on('request', request => {
      if (/\/api\/providers\/tts\/[^/]+\/preview/.test(request.url())) synthRequests.push(request.url());
    });
    await providerSelect.selectOption('doubao-seed-tts-2');
    await mixcutView.getByRole('button', { name: '查看全部 12 个音色' }).click();
    await mixcutView.getByLabel('语速', { exact: true }).fill('1.2');
    for (const voice of voices) {
      const card = mixcutView.locator('div[role="button"]').filter({ has: page.getByText(voice.label, { exact: true }) });
      await card.getByRole('button', { name: '试听', exact: true }).click();
      await page.waitForFunction(url => {
        const audio = window.voicePreviewAudios.at(-1);
        return audio && !audio.paused && audio.currentTime > 0.1 && audio.playbackRate === 1.2
          && new URL(audio.currentSrc).pathname === url && window.voicePreviewAudios.slice(0, -1).every(item => item.paused);
      }, voice.previewUrl, { timeout: 5_000 });
    }
    assert.deepEqual(synthRequests, []);
    await expect(page.getByText(/入口不存在，请使用受控传输/)).toHaveCount(0);
    console.log(JSON.stringify({ buildId: service.buildId, playing, hidden, resumedOnReturn: false, bundledVoices: voices.length, realPaidProviderCalls: 0 }));
  } finally {
    await browser.close();
  }
}, { configure: ({ env }) => { env.DOUBAO_TTS_API_KEY = 'fixture-offline-key'; } });
