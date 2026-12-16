// 运行：node scripts/packaging-stickers-editor.playwright.test.mjs（仅批量封面加 --batch-cover-only）
// 使用临时 CREATIVE_STUDIO_DATA_ROOT、真实 Next API 与真实项目 fixture；不读写开发数据库。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import Database from 'better-sqlite3';
import { ensureDevApiRoutes } from './runtime/dev-route-readiness.mjs';
import { stickerTestServerLaunch, setupStickerTeamBrowser, verifySingleStickerProductionExport } from './packaging-sticker-production-test.mjs';

const fixturePath = 'scripts/final-edit-mixcut-real-project.fixture.ts';
const loaderPath = pathToFileURL(path.resolve('scripts/typescript-extension-loader.mjs')).href;
const chrome = path.resolve('packaging/runtime/chrome-headless-shell', process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell');
const batchCoverOnly = process.argv.includes('--batch-cover-only');
const testDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-sticker-editor-'));
const coverFixtureToken = randomUUID();
fs.writeFileSync(path.join(testDataRoot, '.batch-cover-fixture'), coverFixtureToken, { flag: 'wx' });
const testEnv = { ...process.env, CREATIVE_STUDIO_DATA_ROOT: testDataRoot, NEXT_TELEMETRY_DISABLED: '1',
  STICKER_FIXTURE_VARIANTS: '2', STICKER_BATCH_COVER_FIXTURE_TOKEN: coverFixtureToken,
  ...(process.env.STICKER_TEST_STANDALONE ? { STICKER_FIXTURE_EXPORT_FONT: 'Arial' } : {}),
};
let browser;
let page;
let server;
let passed = false;

async function getFreePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

function verifyBatchCoverFixtureIsolation() {
  const inheritedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inherited-data-root-test-'));
  try {
    const child = spawnSync(process.execPath,
      ['--no-warnings', '--experimental-loader', loaderPath, 'scripts/batch-packaging-cover.fixture.ts'], {
        cwd: process.cwd(), env: { ...testEnv, CREATIVE_STUDIO_DATA_ROOT: inheritedRoot },
        encoding: 'utf8', timeout: 30_000, windowsHide: true,
      });
    assert.equal(child.status, 1, '夹具不能只凭继承的数据根启动');
    assert.match(child.stderr, /批量封面 fixture 需要/);
    assert.deepEqual(fs.readdirSync(inheritedRoot), []);
  } finally {
    fs.rmSync(inheritedRoot, { recursive: true, force: true });
  }
}

async function startServer() {
  const port = await getFreePort();
  const launch = batchCoverOnly ? {
    args: ['--no-warnings', '--experimental-loader', loaderPath, 'scripts/batch-packaging-cover.fixture.ts', String(port)],
    options: { cwd: process.cwd(), env: { ...testEnv, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'local' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  } : stickerTestServerLaunch(testEnv, port);
  const child = spawn(process.execPath, launch.args, launch.options);
  let output = '';
  child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-20_000); });
  child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-20_000); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Next dev 启动失败：${output}`);
    let ready = false;
    try {
      const response = await fetch(batchCoverOnly ? baseUrl + '/__fixture' : baseUrl, { redirect: 'manual' });
      ready = response.status < 500;
    } catch { /* 等待启动 */ }
    if (ready) {
      try {
        if (!batchCoverOnly && !process.env.STICKER_TEST_STANDALONE) await ensureDevApiRoutes(process.cwd());
        return { child, baseUrl, output: () => output, browserOptions: await setupStickerTeamBrowser(baseUrl, launch) };
      }
      catch (error) { await stopServer(child); throw error; }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopServer(child);
  throw new Error(`测试服务启动超时：${output}`);
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function eventually(check, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (lastError) throw lastError;
  assert.fail(message);
}

async function verifyTitleOnlyPreview(baseUrl, page, fixture, planId) {
  const url = action => `${baseUrl}/api/batch-production/batches/${fixture.batchId}/outputs/${planId}/${action}?projectId=${fixture.projectId}`;
  const read = async () => (await page.request.get(url('arrangement'))).json();
  const before = await read();
  assert.equal(before.packaging.pointCues?.length ?? 0, 0);
  assert.equal(before.packaging.stickers?.length ?? 0, 0);
  assert.equal(before.stickerRecovery?.action, 'revalidate_packaging_layout', '只有标题时仍需提供布局入口');
  const response = await page.request.post(url('clips'), { data: {
    type: before.stickerRecovery.action, expectedOutputVersionId: before.outputVersionId,
    expectedEditRevision: before.editRevision,
  } });
  assert.equal((await response.json()).status, 'resolved');
  const after = await read();
  assert.equal(after.editRevision, before.editRevision);
  assert.deepEqual(after.packaging.varsOverrides, before.packaging.varsOverrides);
  assert.deepEqual(after.packaging.stickers, before.packaging.stickers);
  const preview = await page.request.get(url('packaging-preview') + '&format=html');
  assert.equal(preview.status(), 200);
  const html = await preview.text();
  assert.doesNotMatch(html, /data-packaging-layout-pending/);
  assert.ok(html.includes(before.packaging.varsOverrides.title));
}

async function verifyShortBatchPackaging(baseUrl, page) {
  const fixture = await (await page.request.get(baseUrl + '/__short_fixture')).json();
  await verifyTitleOnlyPreview(baseUrl, page, fixture, fixture.planIds[1]);
  const output = `${baseUrl}/api/batch-production/batches/${fixture.batchId}/outputs/${fixture.planIds[0]}`;
  const scope = `?projectId=${fixture.projectId}`;
  const read = async () => (await page.request.get(`${output}/arrangement${scope}`)).json();
  const before = await read();
  assert.equal(before.packaging.pointCues.length, 1);
  assert.equal(before.stickerRecovery?.action, 'revalidate_packaging_layout', '143 帧正文应能重算卖点布局');
  const response = await page.request.post(`${output}/clips${scope}`, { data: {
    type: before.stickerRecovery.action,
    expectedOutputVersionId: before.outputVersionId, expectedEditRevision: before.editRevision,
  } });
  assert.equal((await response.json()).status, 'resolved');
  const current = await read();
  assert.equal(current.editRevision, before.editRevision);
  assert.deepEqual(current.packaging.pointCues, before.packaging.pointCues);
  assert.deepEqual(current.packaging.varsOverrides, before.packaging.varsOverrides);
  assert.equal(current.packaging.stickers?.length ?? 0, 0);
  assert.equal(current.stickerRecovery.reason, 'short');
  const preview = await (await page.request.get(`${output}/packaging-preview${scope}&format=html`)).text();
  assert.doesNotMatch(preview, /data-packaging-layout-pending/);
}

async function verifyBatchStickerRecovery(baseUrl, page) {
  const fixture = await (await page.request.get(baseUrl + '/__recovery_fixture')).json();
  const outputUrl = (planId, action) => baseUrl + '/api/batch-production/batches/'
    + fixture.batchId + '/outputs/' + planId + '/' + action + '?projectId=' + fixture.projectId;
  async function read(planId) {
    const response = await page.request.get(outputUrl(planId, 'arrangement'));
    assert.equal(response.status(), 200);
    return response.json();
  }
  const [first, second] = fixture.planIds;
  for (const id of [first, second]) await verifyTitleOnlyPreview(baseUrl, page, fixture, id);
  const reviewed = await read(first);
  const cleared = await read(second);
  assert.deepEqual(reviewed.stickerRecovery, { status: 'manual', reason: 'reviewed' });
  assert.deepEqual(cleared.stickerRecovery, { status: 'unneeded', reason: 'handled' });
  async function post(planId, view, type, details = {}) {
    return page.request.post(outputUrl(planId, 'clips'), { timeout: 150_000, data: {
      type, expectedEditRevision: view.editRevision, expectedOutputVersionId: view.outputVersionId, ...details,
    } });
  }
  assert.equal((await post(first, reviewed, 'recover_initial_stickers')).status(), 409);
  assert.equal((await post(second, cleared, 'recover_initial_stickers')).status(), 409);
  assert.equal((await page.request.post(baseUrl + '/__recovery_fixture/rework')).status(), 204);
  const rework = await read(first);
  assert.equal(rework.stickerRecovery.action, 'recover_initial_stickers');
  for (const type of ['recover_initial_stickers', 'auto_layout_stickers']) {
    const malformed = await post(first, rework, type, { candidatePayload: { autoGroupId: 'empty', stickers: [] } });
    assert.equal(malformed.status(), 400, `${type} 拒绝零张候选`);
  }
  assert.deepEqual(await read(first), rework, '无效候选不能写入贴纸或修改修订');
  const placement = await post(first, rework, 'recover_initial_stickers');
  const result = await placement.json();
  assert.equal(result.status, 'resolved', JSON.stringify(result));
  const completed = await read(first);
  assert.equal(completed.stickerRecovery.status, 'completed');
  assert.equal(completed.packaging.stickers.length, 6);
  assert.equal(completed.editRevision, rework.editRevision + 1);
  assert.equal(completed.packaging.varsOverrides.title, rework.packaging.varsOverrides.title);
  const mismatched = await post(first, completed, 'auto_layout_stickers', {
    candidatePayload: { ...result.candidatePayload, autoGroupId: 'different-group' },
  });
  assert.equal(mismatched.status(), 400, '六张候选也必须属于本次同一组');
  assert.deepEqual(await read(first), completed);
  const manual = { ...completed.packaging.stickers[0], origin: { kind: 'manual' }, centerXPct: 7, centerYPct: 78 };
  assert.ok((await post(first, completed, 'set_packaging', { config: {
    ...completed.packaging, stickers: [manual, ...completed.packaging.stickers.slice(1)],
  } })).ok());
  const stale = await read(first);
  assert.equal(stale.stickerRecovery.action, 'revalidate_packaging_layout');
  const relayout = await post(first, stale, 'revalidate_packaging_layout');
  const relayoutResult = await relayout.json();
  assert.equal(relayoutResult.status, 'resolved', JSON.stringify(relayoutResult));
  const revalidated = await read(first);
  assert.equal(revalidated.editRevision, stale.editRevision);
  assert.deepEqual(revalidated.packaging.stickers, stale.packaging.stickers, '仅更新派生布局，保留贴纸及手动坐标');
  assert.equal(revalidated.stickerRecovery.status, 'completed');
  assert.deepEqual(await read(second), cleared, '其他成片的明确清空与内容保持原样');
  console.log('批量真实布局恢复通过：审核先返工、旧成片显式补齐、持久布局重算、手动位置与清空保护。');
}

async function verifyBatchCoverTitles(baseUrl, page) {
  let fixture;
  if (batchCoverOnly) {
    const response = await page.request.get(baseUrl + '/__fixture');
    assert.equal(response.status(), 200);
    fixture = await response.json();
  } else {
    const seeded = spawnSync(process.execPath, ['--no-warnings', '--experimental-loader', loaderPath, 'scripts/batch-packaging-cover.fixture.ts'], {
      cwd: process.cwd(), env: testEnv, encoding: 'utf8', timeout: 120_000,
    });
    assert.equal(seeded.status, 0, '批量封面 fixture 初始化失败：' + seeded.stderr);
    fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
  }
  const { projectId, batchId, planIds } = fixture;
  const url = (planId, route) => baseUrl + '/api/batch-production/batches/' + batchId + '/outputs/' + planId + '/' + route + '?projectId=' + projectId;
  const read = async (planId, route = 'arrangement') => {
    const response = await page.request.get(url(planId, route));
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const save = async (planId, view, edit) => {
    const response = await page.request.post(url(planId, 'clips'), { data: {
      ...edit, expectedOutputVersionId: view.outputVersionId, expectedEditRevision: view.editRevision,
    } });
    assert.equal(response.status(), 200, await response.text());
    const result = await response.json();
    const current = await read(planId);
    assert.equal(current.editRevision, result.editRevision);
    return current;
  };
  const [firstId, secondId] = planIds;
  const expectTitle = async (planId, expected, enabled) => {
    const { vars, config } = await read(planId, 'packaging-preview');
    assert.deepEqual([vars.title, vars.subtitle], expected);
    assert.equal(config.enabled, enabled);
  };
  const firstTitle = ['桌边好收纳', '取放更方便'];
  const secondTitle = ['沙发旁留白', '走动更轻松'];
  const first = await read(firstId);
  assert.equal(first.coverTitle?.primary || '', '', '普通封面默认无主标题');
  assert.equal(first.coverTitle?.secondary || '', '', '普通封面默认无副标题');
  await expectTitle(firstId, firstTitle, true);
  await expectTitle(secondId, secondTitle, true);
  const second = await read(secondId);
  const expectPreview = async (planId, view, expected) => {
    const response = await page.request.post(url(planId, 'packaging-preview'), {
      data: { config: view.packaging, assetId: view.coverAssetId },
    });
    assert.equal(response.status(), 200, await response.text());
    const preview = await response.json();
    await page.goto(batchCoverOnly ? baseUrl + '/__fixture' : baseUrl + '/api/batch-production/readiness');
    await page.setContent(preview.html);
    await page.waitForFunction(() => Boolean(window.__timelines?.overlay));
    await page.evaluate(() => { window.__timelines.overlay.seek(10 / 24); });
    for (const [index, part] of ['title', 'subtitle'].entries()) {
      const title = page.locator('[data-point-id="cover:' + part + '"]');
      await eventually(async () => await title.count() === 1 && await title.isVisible() && (await title.textContent()).trim() === expected[index],
        '包装模板只呈现一份所属' + part);
    }
  };
  await expectPreview(firstId, first, firstTitle);
  await expectPreview(secondId, second, secondTitle);

  const reframed = await save(firstId, first, { type: 'set_cover', assetId: first.coverAssetId, timeUs: 1_000_000 });
  assert.equal(reframed.coverTimeUs, 1_000_000);
  assert.deepEqual(reframed.packaging, first.packaging, '换帧完整保留已保存的包装');
  const disabled = await save(firstId, reframed, {
    type: 'set_cover', assetId: first.coverAssetId, timeUs: reframed.coverTimeUs,
    packaging: { ...reframed.packaging, enabled: false },
  });
  assert.equal(disabled.coverTitleOverride, false);
  await expectTitle(firstId, firstTitle, false);
  const enabled = await save(firstId, disabled, { type: 'set_packaging', config: { ...disabled.packaging, enabled: true } });
  await expectTitle(firstId, firstTitle, true);
  await save(firstId, enabled, { type: 'set_packaging',
    config: { ...enabled.packaging, varsOverrides: { ...enabled.packaging.varsOverrides, title: '' } } });
  await expectTitle(secondId, secondTitle, true);
  await expectTitle(firstId, ['', firstTitle[1]], true);
  const cleared = await read(firstId);
  const closedWithClear = await save(firstId, cleared, {
    type: 'set_packaging', config: { ...cleared.packaging, enabled: false },
  });
  const reallocation = await page.request.post(url(firstId, 'reallocate'), { data: { reason: '验收重分配' } });
  assert.equal(reallocation.status(), 200, await reallocation.text());
  const reallocated = await read(firstId);
  assert.notEqual(reallocated.outputVersionId, closedWithClear.outputVersionId);
  await expectTitle(firstId, ['', firstTitle[1]], false);
  const secondAfter = await read(secondId);
  for (const field of ['outputVersionId', 'editRevision', 'clips', 'packaging', 'coverAssetId', 'coverTimeUs', 'coverTitle']) {
    assert.deepEqual(secondAfter[field], second[field], '重新分配第一条不得改变第二条的 ' + field);
  }
  console.log('批量封面真实 API：两份手动脚本、单层标题、换帧、关闭/开启重读、显式留空及跨片隔离通过');
}

async function verifySingleStickerEditor() {
  const seeded = spawnSync(process.execPath, ['--no-warnings', '--experimental-loader', loaderPath, fixturePath], {
    cwd: process.cwd(), env: testEnv, encoding: 'utf8', timeout: 120_000, maxBuffer: 10 * 1024 * 1024,
  });
  assert.equal(seeded.status, 0, `fixture 初始化失败：\n${seeded.stderr}\n${seeded.stdout}`);
  const fixture = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
  const groupPath = `/api/final-edit-groups/${fixture.groupId}`;
  const groupUrl = new URL(groupPath, server.baseUrl).href;
  const overlayUrl = `${groupUrl}/packaging-preview?variantId=${encodeURIComponent(fixture.variantId)}&format=html&sync=1&edit=1`;
  // Simulate a narration edit while the saved v2 layout still looks resolved.
  const db = new Database(fixture.dbPath);
  const readNarration = db.prepare('SELECT editedNarrationText FROM final_edit_groups WHERE id=?');
  const writeNarration = db.prepare('UPDATE final_edit_groups SET editedNarrationText=? WHERE id=?');
  const { editedNarrationText } = readNarration.get(fixture.groupId);
  try {
    writeNarration.run(`${editedNarrationText} 新版口播校验`, fixture.groupId);
    const savedLayout = await page.request.get(overlayUrl);
    assert.equal(savedLayout.status(), 200);
    const savedHtml = await savedLayout.text();
    assert.doesNotMatch(savedHtml, /data-packaging-layout-pending/, '卖点待更新期间继续展示当前版式');
    assert.match(savedHtml, /window\.__hyperframes/, '当前包装叠加层仍应包含模板变量');
  } finally {
    writeNarration.run(editedNarrationText, fixture.groupId);
    db.close();
  }
  await page.goto(`${server.baseUrl}/projects/${fixture.projectId}?tab=final-edit`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: '确认本次混剪要用的素材' }).waitFor();
  await page.getByLabel('选择分镜组').selectOption(fixture.shotSetA);
  await page.locator(`[data-mixcut-shot-set-id="${fixture.shotSetA}"]`).waitFor();
  const settingsPending = Promise.withResolvers();
  const delaySettings = async (route) => {
    if (new URL(route.request().url()).searchParams.get('format') !== 'html') await settingsPending.promise;
    await route.continue().catch(() => {});
  };
  const overlay = page.frameLocator('iframe[data-packaging-overlay]');
  await page.route('**/packaging-preview?**', delaySettings);
  try {
    const settingsRequest = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith('/packaging-preview') && url.searchParams.get('format') !== 'html';
    });
    await page.getByRole('button', { name: /预览调整/ }).click();
    await settingsRequest;
    const title = overlay.locator('[data-point-id="cover:title"]');
    await title.waitFor({ state: 'visible' });
    await overlay.locator('.packaging-sticker').first().waitFor({ state: 'attached' });
    await page.getByRole('button', { name: '跳到封面', exact: true }).click();
    const position = page.getByRole('slider', { name: '播放位置' });
    const frame = 1 / 24;
    await eventually(async () => Math.abs(Number(await position.inputValue()) - 10 * frame) < frame, '设置等待时也能跳到封面中点');
    const automaticTitle = (await title.innerText()).trim();
    await title.dblclick();
    const editor = page.getByPlaceholder('留空则该元素不显示');
    assert.equal(await editor.inputValue(), automaticTitle);
    const noTitleWrite = page.waitForRequest((request) => request.method() === 'PATCH'
      && new URL(request.url()).pathname === groupPath
      && (request.postData() || '').includes('"set_packaging_config"'), { timeout: 500 })
      .then(() => false, (error) => error.name === 'TimeoutError');
    await editor.press('Enter');
    await editor.waitFor({ state: 'hidden' });
    assert.equal(await noTitleWrite, true, '确认原文应关闭输入框，无需保存包装配置');
  } finally {
    settingsPending.resolve();
    await page.unroute('**/packaging-preview?**', delaySettings);
  }
  await page.locator('[data-track="video"]').waitFor();

  const readPatch = async (action, requireStickers = true) => {
    const pending = page.waitForResponse((response) => {
      if (response.request().method() !== 'PATCH' || new URL(response.url()).pathname !== groupPath) return false;
      return !requireStickers || (response.request().postData() || '').includes('"stickers"');
    });
    await action();
    const response = await pending;
    assert.equal(response.status(), 200);
    const request = JSON.parse(response.request().postData() || '{}');
    const body = await response.json();
    await eventually(() => page.getByRole('button', { name: '下一步：导出', exact: true }).isEnabled(), '收到保存响应后须等界面写入互斥结束');
    return { request, view: body.view };
  };
  const historyShortcut = async (redo = false) => {
    await eventually(() => page.getByRole('button', { name: redo ? '重做' : '撤销', exact: true }).isEnabled(), '前一条历史命令须完全保存后再执行下一条');
    await page.keyboard.press(redo ? 'Control+Shift+z' : 'Control+z');
  };
  const readLayoutCommand = async (action) => {
    const pending = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `/api/final-edit-groups/${fixture.groupId}/packaging-layout`
      && (response.request().postData() || '').includes('"operation":"auto-stickers"'));
    await action();
    const response = await pending;
    assert.equal(response.status(), 200);
    const request = JSON.parse(response.request().postData() || '{}');
    const body = await response.json();
    assert.equal(body.status, 'resolved', body.message || '自动布局命令必须成功');
    return { request, view: body.view, result: body };
  };
  const panel = page.locator('#packaging-stickers-panel');
  const assetButtons = panel.getByRole('button', { name: /^添加贴纸 / });

  const initialGroup = await (await page.request.get(groupUrl)).json();
  assert.equal(initialGroup.packaging.enabled, true);
  const warning = '未检测到可靠口播气口，本次未吸附切点';
  assert.equal(await page.getByText(warning, { exact: true }).isVisible(), false, '预览默认收起告警明细');
  const preview = page.locator('[data-output-preset]').first();
  const previewBox = await preview.boundingBox();
  assert.ok(previewBox);
  await page.getByRole('button', { name: /\d+ 条提醒/ }).click();
  const diagnostics = page.getByRole('dialog', { name: '预览诊断' });
  await diagnostics.getByText(warning, { exact: true }).waitFor();
  assert.deepEqual(await preview.boundingBox(), previewBox, '打开告警明细不得压缩或移动画面');
  await page.keyboard.press('Escape');
  await diagnostics.waitFor({ state: 'hidden' });

  assert.equal(initialGroup.packaging.stickers?.length, 6, '生成好的草稿应自动保存六张贴纸');
  assert.equal(initialGroup.packaging.layoutResolution?.status, 'resolved', '首次读取必须已经保存可重放的规范布局');
  assert.equal(await page.locator('[data-sticker-clip-id]').count(), 6, '首次进预览应已有六个贴纸片段');
  await overlay.locator('.packaging-sticker').first().waitFor({ state: 'attached' });
  assert.equal(await overlay.locator('.packaging-sticker').count(), 6, '首次进预览应自动挂载包装贴纸');
  const firstAuto = initialGroup.packaging.stickers[0];
  const { bodyFrames, introFrames } = initialGroup.variants[0].timeline;
  const playhead = page.getByRole('slider', { name: '播放位置' });
  const playheadBox = await playhead.boundingBox();
  assert.ok(playheadBox);
  const progress = (firstAuto.startFrame + firstAuto.endFrame) / 2 / (bodyFrames + introFrames);
  await playhead.click({ position: { x: playheadBox.width * progress, y: playheadBox.height / 2 } });
  await eventually(async () => overlay.locator(`[data-sticker-id="${firstAuto.id}"]`).evaluate((element) => (
    Number(getComputedStyle(element).opacity) > 0.9 && element.querySelector('img').naturalWidth > 0
  )), '播放头进入自动贴纸区间时，贴纸应直接显示在成片画面上');
  console.log('包装首屏通过：卖点待更新时沿用当前布局，设置延迟时仍可查看封面和同步播放头。');
  // 清空初始布置，以便继续验证手动添加和一键布置的交互。
  const cleared = await page.request.patch(groupUrl, { data: {
    type: 'set_packaging_config', expectedRevision: initialGroup.revision, variantId: fixture.variantId,
    config: { enabled: true, stickers: [] },
  } });
  assert.equal(cleared.status(), 200);
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByLabel('选择分镜组').selectOption(fixture.shotSetA);
  await page.locator(`[data-mixcut-shot-set-id="${fixture.shotSetA}"]`).waitFor();
  await page.getByRole('button', { name: /预览调整/ }).click();
  await page.locator('[data-track="video"]').waitFor();
  assert.equal(await page.locator('[data-sticker-clip-id]').count(), 0, '刷新不得重新补上已清空的贴纸');
  await page.getByRole('tab', { name: '贴纸', exact: true }).click();
  await assetButtons.first().waitFor();
  assert.equal(await assetButtons.count(), 28, '默认只显示当前 comic 模板的 28 张素材');
  await panel.getByRole('button', { name: '全部风格', exact: true }).click();
  assert.equal(await assetButtons.count(), 115, '全部风格必须展示完整 115 张素材');
  await panel.getByRole('button', { name: '当前模板', exact: true }).click();
  assert.equal(await assetButtons.count(), 28);
  await panel.getByLabel('搜索贴纸名称').fill('好物来了');
  assert.equal(await assetButtons.count(), 1, '关键词必须筛选中文素材名');
  await panel.getByLabel('搜索贴纸名称').fill('');
  await panel.getByRole('button', { name: '手势', exact: true }).click();
  assert.equal(await assetButtons.count(), 6, '手势分类必须显示 6 张素材');
  await panel.getByRole('button', { name: '全部', exact: true }).click();

  const firstAdd = await readPatch(() => panel.getByRole('button', { name: '添加贴纸 推荐', exact: true }).click());
  assert.equal(firstAdd.request.variantId, fixture.variantId);
  assert.equal(firstAdd.request.type, 'set_packaging_config');
  assert.equal(firstAdd.view.packaging.stickers.length, 1);
  const first = firstAdd.view.packaging.stickers[0];
  assert.equal(first.startFrame, 20);
  assert.equal(first.endFrame, 68);
  assert.equal(first.centerXPct, 50);
  assert.equal(first.centerYPct, 50);
  assert.equal(first.visualWidthPct, 30);
  assert.equal(first.styleMode, 'follow-template');
  assert.equal(first.trackIndex, 0);
  await eventually(async () => await overlay.locator('.packaging-sticker').count() === 1, '点击添加后 overlay 必须出现一张贴纸', 120_000);
  await overlay.locator('[data-sticker-edit-ui]').waitFor();

  const iframe = page.locator('iframe[data-packaging-overlay]');
  const frameBox = await iframe.boundingBox();
  assert.ok(frameBox);
  const secondAdd = await readPatch(() => panel.getByRole('button', { name: '添加贴纸 好物来了', exact: true }).dragTo(iframe, { targetPosition: { x: 120, y: 180 } }));
  assert.equal(secondAdd.view.packaging.stickers.length, 2, '拖放必须新增而不是替换当前贴纸');
  const second = secondAdd.view.packaging.stickers.find((item) => item.id !== first.id);
  assert.ok(Math.abs(second.centerXPct - 120 / frameBox.width * 100) < 1, `拖放 X 坐标错误：${second.centerXPct}`);
  assert.ok(Math.abs(second.centerYPct - 180 / frameBox.height * 100) < 1, `拖放 Y 坐标错误：${second.centerYPct}`);
  assert.equal(second.startFrame, Math.floor((first.startFrame + first.endFrame) / 2), '选中停在稳定中点后，新贴纸应从当前播放头添加');
  await eventually(async () => await overlay.locator('.packaging-sticker').count() === 2, '拖放后 overlay 必须出现第二张贴纸', 120_000);
  await overlay.locator('[data-sticker-edit-ui]').waitFor();

  await eventually(async () => Number(await overlay.locator(`[data-sticker-id="${second.id}"]`).evaluate((element) => getComputedStyle(element).opacity)) === 1, '拖动前必须等到新贴纸处于稳定可见段');
  const moveFrameBox = await iframe.boundingBox();
  assert.ok(moveFrameBox);
  const moveStart = {
    x: moveFrameBox.x + second.centerXPct / 100 * moveFrameBox.width,
    y: moveFrameBox.y + second.centerYPct / 100 * moveFrameBox.height,
  };
  const moveEnd = { x: moveStart.x + 60, y: moveStart.y + 40 };
  // 文档身份探针：几何拖动保存若重载 iframe，会在 seek 回当前播放头之前闪出封面帧。
  const previewFrame = page.frames().find((item) => item.url().includes('packaging-preview') && item.url().includes('format=html'));
  assert.ok(previewFrame, '拖动前必须存在包装预览 frame');
  await previewFrame.evaluate(() => { window.__overlayDocumentMarker = 'before-move'; });
  const movedResult = await readPatch(async () => {
    await page.mouse.move(moveStart.x, moveStart.y);
    await page.mouse.down();
    await page.mouse.move(moveEnd.x, moveEnd.y, { steps: 8 });
    await page.mouse.up();
  });
  assert.equal(await previewFrame.evaluate(() => window.__overlayDocumentMarker ?? null), 'before-move', '拖动保存不得重载包装 iframe（重载会先闪出封面帧）');
  const moved = movedResult.view.packaging.stickers.find((item) => item.id === second.id);
  const expectedMoveX = (moveEnd.x - moveFrameBox.x) / moveFrameBox.width * 100;
  const expectedMoveY = (moveEnd.y - moveFrameBox.y) / moveFrameBox.height * 100;
  assert.ok(Math.abs(moved.centerXPct - expectedMoveX) < 2, `移动 X 未按预览提交：${moved.centerXPct} vs ${expectedMoveX}`);
  assert.ok(Math.abs(moved.centerYPct - expectedMoveY) < 2, `移动 Y 未按预览提交：${moved.centerYPct} vs ${expectedMoveY}`);

  await overlay.locator('[data-sticker-edit-ui]').waitFor();
  const savedSticker = overlay.locator(`[data-sticker-id="${second.id}"]`);
  await eventually(() => page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), '移动完整保存后才能测试失败回滚');
  await page.locator(`[data-sticker-clip-id="${second.id}"]`).click({ position: { x: 20, y: 10 } });
  await eventually(async () => Number(await savedSticker.evaluate(element => getComputedStyle(element).opacity)) === 1, '失败回滚应作用于选中的可见贴纸');
  await eventually(async () => await savedSticker.evaluate((element, expected) => Math.abs(parseFloat(element.style.left) - expected.centerXPct) < 0.01
    && Math.abs(parseFloat(element.style.top) - expected.centerYPct) < 0.01, moved), '失败回滚前先等待权威保存几何同步');
  const savedGeometry = await savedSticker.evaluate(element => [element.style.left, element.style.top, element.style.width]);
  const failedSaveUrl = `${server.baseUrl}/api/final-edit-groups/${fixture.groupId}`;
  const rejectStickerSave = async route => {
    if (route.request().method() === 'PATCH') await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: '测试保存失败' }) });
    else await route.continue();
  };
  await page.route(failedSaveUrl, rejectStickerSave);
  const failedResponse = page.waitForResponse(response => response.url() === failedSaveUrl && response.request().method() === 'PATCH');
  const failedBox = await savedSticker.locator('[data-sticker-edit-ui]').boundingBox();
  await page.mouse.move(failedBox.x + failedBox.width / 2, failedBox.y + failedBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(failedBox.x + failedBox.width / 2 + 30, failedBox.y + failedBox.height / 2 + 25, { steps: 6 });
  await page.mouse.up();
  assert.equal((await failedResponse).status(), 500);
  await page.unroute(failedSaveUrl, rejectStickerSave);
  await eventually(async () => JSON.stringify(await savedSticker.evaluate(element => [element.style.left, element.style.top, element.style.width])) === JSON.stringify(savedGeometry), '单条贴纸保存失败必须恢复已保存几何');

  await overlay.locator('[data-sticker-handle="scale"]').waitFor();
  const scaleBox = await overlay.locator('[data-sticker-handle="scale"]').boundingBox();
  assert.ok(scaleBox);
  const scaledResult = await readPatch(async () => {
    await page.mouse.move(scaleBox.x + scaleBox.width / 2, scaleBox.y + scaleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(scaleBox.x + scaleBox.width / 2 + 36, scaleBox.y + scaleBox.height / 2 + 24, { steps: 6 });
    await page.mouse.up();
  });
  const scaled = scaledResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.ok(scaled.visualWidthPct > moved.visualWidthPct, '角点拖动必须等比放大视觉宽度');

  await overlay.locator('[data-sticker-handle="rotate"]').waitFor();
  const rotateBox = await overlay.locator('[data-sticker-handle="rotate"]').boundingBox();
  assert.ok(rotateBox);
  const rotatedResult = await readPatch(async () => {
    await page.mouse.move(rotateBox.x + rotateBox.width / 2, rotateBox.y + rotateBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(rotateBox.x + rotateBox.width / 2 + 42, rotateBox.y + rotateBox.height / 2 + 30, { steps: 6 });
    await page.mouse.up();
  });
  const rotated = rotatedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.ok(Math.abs(rotated.rotationDeg) > 1, '顶部手柄必须改变旋转角度');
  await eventually(async () => {
    const transform = await overlay.locator(`[data-sticker-id="${second.id}"] .packaging-sticker-rotation`).getAttribute('style');
    return Boolean(transform?.includes(`rotate(${rotated.rotationDeg}deg)`));
  }, '旋转保存后必须等到最新 overlay 几何恢复');
  await overlay.locator('[data-sticker-edit-ui]').waitFor();

  const snapFrameBox = await iframe.boundingBox();
  assert.ok(snapFrameBox);
  const snapStart = {
    x: snapFrameBox.x + rotated.centerXPct / 100 * snapFrameBox.width,
    y: snapFrameBox.y + rotated.centerYPct / 100 * snapFrameBox.height,
  };
  const snappedResult = await readPatch(async () => {
    await page.mouse.move(snapStart.x, snapStart.y);
    await page.mouse.down();
    await page.mouse.move(snapFrameBox.x + snapFrameBox.width / 2 + 4, snapFrameBox.y + snapFrameBox.height / 2 + 4, { steps: 10 });
    await overlay.locator('[data-sticker-guide="x"]').waitFor({ state: 'visible' });
    await overlay.locator('[data-sticker-guide="y"]').waitFor({ state: 'visible' });
    await page.mouse.up();
  });
  const snapped = snappedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.ok(Math.abs(snapped.centerXPct - 50) < 0.2, `画布中心 X 吸附失败：${snapped.centerXPct}`);
  assert.ok(Math.abs(snapped.centerYPct - 50) < 0.2, `画布中心 Y 吸附失败：${snapped.centerYPct}`);

  await overlay.locator('[data-sticker-edit-ui]').waitFor();
  const contextFrame = page.frames().find((frame) => frame.url().includes('packaging-preview') && frame.url().includes('format=html'));
  assert.ok(contextFrame);
  await contextFrame.evaluate(() => {
    window.__stickerContextMenuPrevented = false;
    document.addEventListener('contextmenu', (event) => { window.__stickerContextMenuPrevented = event.defaultPrevented; }, true);
  });
  const cancelFrameBox = await iframe.boundingBox();
  assert.ok(cancelFrameBox);
  const cancelRequests = [];
  const watchCancelRequests = (request) => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === groupPath && (request.postData() || '').includes('"stickers"')) cancelRequests.push(request);
  };
  page.on('request', watchCancelRequests);
  await page.mouse.move(cancelFrameBox.x + cancelFrameBox.width / 2, cancelFrameBox.y + cancelFrameBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(cancelFrameBox.x + cancelFrameBox.width / 2 + 70, cancelFrameBox.y + cancelFrameBox.height / 2 + 50, { steps: 6 });
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  await page.mouse.up();
  await page.waitForTimeout(350);
  page.off('request', watchCancelRequests);
  assert.equal(cancelRequests.length, 0, '右键取消空间拖拽不得产生保存请求');
  const afterCancel = await page.evaluate(async (groupId) => (await (await fetch(`/api/final-edit-groups/${groupId}`)).json()), fixture.groupId);
  assert.equal(afterCancel.revision, snappedResult.view.revision, '右键取消不得推进 revision');
  const cancelled = afterCancel.packaging.stickers.find((item) => item.id === second.id);
  assert.equal(cancelled.centerXPct, snapped.centerXPct);
  assert.equal(cancelled.centerYPct, snapped.centerYPct);
  const contextMenuPrevented = await contextFrame.evaluate(() => {
    const synthetic = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.dispatchEvent(synthetic);
    return window.__stickerContextMenuPrevented || synthetic.defaultPrevented;
  });
  assert.equal(contextMenuPrevented, true, '右键取消必须同时阻止浏览器右键菜单');
  const restoredStyle = await overlay.locator(`[data-sticker-id="${second.id}"]`).evaluate((element) => ({ left: element.style.left, top: element.style.top }));
  assert.equal(parseFloat(restoredStyle.left), snapped.centerXPct);
  assert.equal(parseFloat(restoredStyle.top), snapped.centerYPct);

  const stickerTrackToggle = page.locator('[aria-controls="mixcut-sticker-tracks"]');
  await stickerTrackToggle.click();
  assert.equal(await page.locator('[data-track="sticker"]').getAttribute('data-expanded'), 'false');
  assert.equal(await page.locator('[data-sticker-clip-id]').count(), 0, '收起轨道组后隐藏贴纸块但保留数据');
  await stickerTrackToggle.click();
  const timelineBlock = page.locator(`[data-sticker-clip-id="${second.id}"]`);
  await timelineBlock.waitFor();
  assert.equal(await page.locator('[data-sticker-clip-id]').count(), 2, '重叠贴纸必须分行显示');
  await eventually(async () => (await timelineBlock.innerText()).includes('好物来了'), '时间轴贴纸块必须显示中文素材名');
  assert.match(await page.locator(`[data-sticker-clip-id="${first.id}"]`).innerText(), /推荐/, '另一张贴纸也必须使用中文素材名');
  assert.equal(await timelineBlock.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(15, 118, 110)', '贴纸轨道必须使用固定青绿色');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.equal(await timelineBlock.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(45, 212, 191)', '深色模式必须使用对应贴纸轨道令牌');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  assert.equal(await panel.getByText('当前贴纸', { exact: true }).count(), 0, '右栏不得再出现当前贴纸卡片');
  for (const label of ['中心 X', '中心 Y', '视觉宽度', '旋转', '素材风格']) {
    assert.equal(await panel.getByLabel(label, { exact: true }).count(), 0, `右栏不得再提供属性：${label}`);
  }
  assert.equal(await panel.getByRole('button', { name: '复制', exact: true }).count(), 0);
  assert.equal(await panel.getByRole('button', { name: '删除', exact: true }).count(), 0);

  await page.getByRole('button', { name: '磁吸开', exact: true }).click();
  const beforeTimelineMove = afterCancel.packaging.stickers.find((item) => item.id === second.id);
  await timelineBlock.scrollIntoViewIfNeeded();
  let blockBox = await timelineBlock.boundingBox();
  assert.ok(blockBox);
  const timelineMovedResult = await readPatch(async () => {
    await page.mouse.move(blockBox.x + blockBox.width * 0.25, blockBox.y + blockBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(blockBox.x + blockBox.width * 0.25 + 60, blockBox.y + blockBox.height / 2, { steps: 6 });
    await page.mouse.up();
  });
  const timelineMoved = timelineMovedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.equal(timelineMoved.startFrame, beforeTimelineMove.startFrame + 24, '磁吸关闭时 60px 必须按 60px/s 移动 24 整帧');
  assert.equal(timelineMoved.endFrame, beforeTimelineMove.endFrame + 24);

  await page.getByRole('button', { name: '磁吸关', exact: true }).click();
  blockBox = await timelineBlock.boundingBox();
  assert.ok(blockBox);
  const timelineSnappedResult = await readPatch(async () => {
    await page.mouse.move(blockBox.x + blockBox.width * 0.25, blockBox.y + blockBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(blockBox.x + blockBox.width * 0.25 - 113, blockBox.y + blockBox.height / 2, { steps: 6 });
    await page.getByTestId('sticker-time-snap-line').waitFor({ state: 'visible' });
    await page.mouse.up();
  });
  const timelineSnapped = timelineSnappedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.equal(timelineSnapped.startFrame, first.startFrame, '磁吸开启后必须吸附到其他贴纸起点');
  assert.equal(timelineSnapped.endFrame, first.endFrame);

  await page.getByRole('button', { name: '磁吸开', exact: true }).click();
  const trimHandle = timelineBlock.locator('[aria-label="修剪贴纸结尾"]');
  const trimBox = await trimHandle.boundingBox();
  assert.ok(trimBox);
  const timelineTrimmedResult = await readPatch(async () => {
    await page.mouse.move(trimBox.x + trimBox.width / 2, trimBox.y + trimBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(trimBox.x + trimBox.width / 2 + 30, trimBox.y + trimBox.height / 2, { steps: 5 });
    await page.mouse.up();
  });
  const timelineTrimmed = timelineTrimmedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.equal(timelineTrimmed.startFrame, timelineSnapped.startFrame, '修剪结尾不得改变起点');
  assert.equal(timelineTrimmed.endFrame, timelineSnapped.endFrame + 12, '修剪必须按整帧提交');

  const sourceTrack = timelineTrimmed.trackIndex;
  const targetTrack = sourceTrack === 0 ? 1 : 0;
  blockBox = await timelineBlock.boundingBox();
  assert.ok(blockBox);
  const reorderedResult = await readPatch(async () => {
    await page.mouse.move(blockBox.x + blockBox.width * 0.25, blockBox.y + blockBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(blockBox.x + blockBox.width * 0.25, blockBox.y + blockBox.height / 2 + (targetTrack - sourceTrack) * 28, { steps: 6 });
    await page.getByTestId('sticker-track-insert-line').waitFor({ state: 'visible' });
    await page.getByTestId('sticker-track-placeholder').waitFor({ state: 'visible' });
    assert.equal(await page.locator(`[data-sticker-lane="${targetTrack}"]`).getAttribute('data-drop-target'), 'true', '换轨必须高亮目标轨');
    await page.mouse.up();
  });
  const reordered = reorderedResult.view.packaging.stickers.find((item) => item.id === second.id);
  assert.equal(reordered.trackIndex, targetTrack, '上下拖动必须改变轨道层级');
  assert.equal(reordered.startFrame, timelineTrimmed.startFrame, '换轨不得改变开始帧');
  assert.equal(reordered.endFrame, timelineTrimmed.endFrame, '换轨不得改变时长');
  const reorderedFirst = reorderedResult.view.packaging.stickers.find((item) => item.id === first.id);
  await eventually(async () => {
    const secondZ = await overlay.locator(`[data-sticker-id="${second.id}"]`).evaluate((element) => Number(element.style.zIndex));
    const firstZ = await overlay.locator(`[data-sticker-id="${first.id}"]`).evaluate((element) => Number(element.style.zIndex));
    return secondZ === 1000 - reordered.trackIndex && firstZ === 1000 - reorderedFirst.trackIndex;
  }, 'overlay 层级必须与时间轴轨道顺序一致');

  await eventually(async () => await page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), '换轨保存后撤销必须可用');
  const undoTrackResult = await readPatch(() => historyShortcut(), false);
  assert.equal(undoTrackResult.request.type, 'restore_packaging_revision');
  assert.equal(undoTrackResult.view.packaging.stickers.find((item) => item.id === second.id).trackIndex, sourceTrack, '一次撤销必须恢复整个换轨操作');
  const redoTrackResult = await readPatch(() => historyShortcut(true), false);
  assert.equal(redoTrackResult.request.type, 'restore_packaging_revision');
  assert.equal(redoTrackResult.view.packaging.stickers.find((item) => item.id === second.id).trackIndex, targetTrack, '重做必须恢复换轨后的层级');

  const beforeTimelineCancel = redoTrackResult.view.packaging.stickers.find((item) => item.id === second.id);
  blockBox = await timelineBlock.boundingBox();
  assert.ok(blockBox);
  const timelineCancelRequests = [];
  const watchTimelineCancelRequests = (request) => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === groupPath && (request.postData() || '').includes('"stickers"')) timelineCancelRequests.push(request);
  };
  page.on('request', watchTimelineCancelRequests);
  await page.mouse.move(blockBox.x + blockBox.width * 0.25, blockBox.y + blockBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(blockBox.x + blockBox.width * 0.25 + 60, blockBox.y + blockBox.height / 2 + (beforeTimelineCancel.trackIndex === 0 ? 28 : -28), { steps: 6 });
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  await page.mouse.up();
  await page.waitForTimeout(350);
  page.off('request', watchTimelineCancelRequests);
  assert.equal(timelineCancelRequests.length, 0, `右键取消时间轴拖拽不得产生保存请求：${timelineCancelRequests.map((request) => request.postData()).join('\n')}`);
  const afterTimelineCancel = await page.evaluate(async (groupId) => (await (await fetch(`/api/final-edit-groups/${groupId}`)).json()), fixture.groupId);
  assert.equal(afterTimelineCancel.revision, redoTrackResult.view.revision, '右键取消时间轴拖拽不得推进 revision');
  const cancelledTimelineSticker = afterTimelineCancel.packaging.stickers.find((item) => item.id === second.id);
  assert.deepEqual(
    { startFrame: cancelledTimelineSticker.startFrame, endFrame: cancelledTimelineSticker.endFrame, trackIndex: cancelledTimelineSticker.trackIndex },
    { startFrame: beforeTimelineCancel.startFrame, endFrame: beforeTimelineCancel.endFrame, trackIndex: beforeTimelineCancel.trackIndex },
    '右键取消必须同时恢复时间和层级',
  );
  const timelineContextMenuPrevented = await page.evaluate(() => {
    const synthetic = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    document.dispatchEvent(synthetic);
    return synthetic.defaultPrevented;
  });
  assert.equal(timelineContextMenuPrevented, true, '时间轴右键取消必须阻止浏览器原生菜单');

  const copyRequests = [];
  const watchCopyRequests = (request) => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === groupPath) copyRequests.push(request);
  };
  page.on('request', watchCopyRequests);
  await page.keyboard.press('Control+d');
  await page.waitForTimeout(350);
  page.off('request', watchCopyRequests);
  assert.equal(copyRequests.length, 0, 'Ctrl+D 不得再复制或产生保存请求');
  const afterCopyAttempt = await page.evaluate(async (groupId) => (await (await fetch(`/api/final-edit-groups/${groupId}`)).json()), fixture.groupId);
  assert.equal(afterCopyAttempt.packaging.stickers.length, 2);
  assert.equal(afterCopyAttempt.revision, afterTimelineCancel.revision);

  await overlay.locator('[data-sticker-delete]').waitFor();
  const deletedResult = await readPatch(() => overlay.locator('[data-sticker-delete]').click({ force: true }));
  assert.equal(deletedResult.view.packaging.stickers.length, 1, '预览调整框删除按钮必须删除当前贴纸');
  assert.equal(deletedResult.view.packaging.stickers[0].id, first.id);

  await eventually(async () => await page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), '删除后撤销必须可用');
  const undoDeleteResult = await readPatch(() => historyShortcut(), false);
  assert.equal(undoDeleteResult.view.packaging.stickers.length, 2, '一次撤销必须恢复被删除贴纸');
  const redoDeleteResult = await readPatch(() => historyShortcut(true), false);
  assert.equal(redoDeleteResult.view.packaging.stickers.length, 1, '重做必须再次删除当前贴纸');
  const restoredForAnimationResult = await readPatch(() => historyShortcut(), false);
  assert.equal(restoredForAnimationResult.view.packaging.stickers.length, 2, '后续动效测试前恢复两张贴纸');

  const defaultAnimationTrigger = panel.getByRole('button', { name: /^预览动效 / }).first();
  await defaultAnimationTrigger.click();
  const animationDialog = page.getByRole('dialog', { name: '选择贴纸动效' });
  await animationDialog.waitFor();
  assert.equal(await animationDialog.locator('[data-animation-card]').count(), 6, '浮窗必须同时展示六张动效卡');
  assert.equal(Math.round((await animationDialog.boundingBox()).width), 206, '动效浮窗宽度必须为 206px');
  const demoStates = await animationDialog.locator('[data-animation-demo]').evaluateAll((images) => images.map((image) => ({
    src: image.getAttribute('src'),
    animationName: getComputedStyle(image).animationName,
    iterations: getComputedStyle(image).animationIterationCount,
  })));
  assert.ok(demoStates.every((state) => state.src === '/api/packaging/stickers/show/highlight.png'), '所有示例必须使用固定 show/highlight 原图');
  assert.ok(demoStates.filter((state) => state.animationName !== 'none').every((state) => state.iterations === 'infinite'), '五张动态示例必须同时循环');
  await page.getByRole('button', { name: '关闭动效选择' }).click();
  assert.equal(await animationDialog.count(), 0);
  assert.equal(await page.locator('[data-animation-demo]').count(), 0, '关闭浮窗必须卸载并停止示例动画');
  await defaultAnimationTrigger.click();
  await animationDialog.waitFor();
  await page.locator('body').click({ position: { x: 4, y: 4 } });
  await animationDialog.waitFor({ state: 'detached' }, '点击浮窗外部必须关闭');

  const defaultAnimationResult = await readPatch(async () => {
    await defaultAnimationTrigger.click();
    await animationDialog.getByRole('button', { name: '选择动效 上浮', exact: true }).click();
  }, false);
  assert.equal(defaultAnimationResult.view.packaging.stickerDefaults.animation, 'rise');
  assert.ok(defaultAnimationResult.view.packaging.stickers.every((item) => item.animation === 'follow-template'), '修改默认动效不得暗改已有贴纸');
  assert.equal(await animationDialog.count(), 0, '选择动效后浮窗必须关闭');

  const idsBeforeAnimationAdd = new Set(defaultAnimationResult.view.packaging.stickers.map((item) => item.id));
  const animationAddResult = await readPatch(() => panel.getByRole('button', { name: '添加贴纸 推荐', exact: true }).click());
  const animationAdded = animationAddResult.view.packaging.stickers.find((item) => !idsBeforeAnimationAdd.has(item.id));
  assert.equal(animationAdded.animation, 'rise', '新增贴纸必须复制当前统一动效');
  await eventually(async () => await page.locator(`[data-sticker-clip-id="${animationAdded.id}"]`).getAttribute('data-selected') === 'true', '新增后的自动选中完成后才能按 Delete');
  const animationAddDeleteResult = await readPatch(() => page.keyboard.press('Delete'));
  assert.equal(animationAddDeleteResult.view.packaging.stickers.length, 2);

  await timelineBlock.click({ position: { x: 20, y: 10 } });
  await panel.getByText(/动效 · 当前贴纸（/).waitFor();
  assert.equal(await panel.getByRole('button', { name: '取消选中', exact: true }).count(), 0, '不得提供额外的取消选中按钮');
  await overlay.locator('[data-sticker-handle="scale"]').waitFor({ state: 'visible' });
  await overlay.locator('#root').click({ position: { x: 6, y: 6 }, force: true });
  await panel.getByText('动效 · 新贴纸默认', { exact: true }).waitFor();
  await timelineBlock.click({ position: { x: 20, y: 10 } });
  const selectedAnimationTrigger = panel.getByRole('button', { name: /^预览动效 / }).last();
  const layoutUrl = `**${groupPath}/packaging-layout`;
  const isSlideRevalidation = (request) => {
    const body = request.postDataJSON();
    return body?.operation === 'revalidate' && body.expectedPackaging?.stickers?.some((item) => item.id === second.id && item.animation === 'slide');
  };
  const releaseLayout = Promise.withResolvers();
  const delaySlideLayout = async (route) => {
    if (isSlideRevalidation(route.request())) await releaseLayout.promise;
    await route.continue();
  };
  await page.route(layoutUrl, delaySlideLayout);
  try {
    const requested = page.waitForRequest((request) => request.url().endsWith('/packaging-layout') && isSlideRevalidation(request));
    const singleAnimationResult = await readPatch(async () => {
      await selectedAnimationTrigger.click();
      await animationDialog.getByRole('button', { name: '选择动效 滑入', exact: true }).click();
    });
    assert.equal(singleAnimationResult.view.packaging.stickers.find((item) => item.id === second.id).animation, 'slide', '单张覆盖必须只修改当前贴纸');
    assert.equal(singleAnimationResult.view.packaging.stickers.find((item) => item.id === first.id).animation, 'follow-template');
    await requested;
    // 超过原有四秒等待上限，验证布局计算和预览加载各自的等待行为。
    await page.waitForTimeout(4_500);
    assert.equal(await overlay.locator('#root').count(), 1, '重算期间应继续显示上一份包装');
    assert.equal(await page.getByRole('button', { name: '暂停', exact: true }).count(), 0, '旧布局不应开始播放新动效');
    const resolved = page.waitForResponse((response) => response.url().endsWith('/packaging-layout') && isSlideRevalidation(response.request()));
    releaseLayout.resolve();
    const layout = await (await resolved).json();
    assert.equal(layout.status, 'resolved', layout.message);
    assert.equal(layout.view.packaging.layoutResolution.inputHash, layout.view.variants[0].layoutInputHash);
    await eventually(async () => await page.getByRole('button', { name: '暂停', exact: true }).count() === 1, '慢布局完成后也必须从起点播放新动效');
  } finally {
    releaseLayout.resolve();
    await page.unroute(layoutUrl, delaySlideLayout);
  }
  await page.getByRole('button', { name: '暂停', exact: true }).click();

  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /重置这些覆盖/);
    await dialog.accept();
  });
  const applyAllButton = panel.getByRole('button', { name: '应用到全部贴纸', exact: true });
  assert.equal(await applyAllButton.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(0, 113, 227)', '应用全部必须是醒目的实心主按钮');
  const applyAllAnimationResult = await readPatch(() => applyAllButton.click());
  assert.ok(applyAllAnimationResult.view.packaging.stickers.every((item) => item.animation === 'slide'), '选中贴纸时，应用全部必须使用当前动效区的值');
  await eventually(async () => await page.getByRole('button', { name: '暂停', exact: true }).count() === 1, '应用全部后必须播放实际贴纸效果');
  await page.getByRole('button', { name: '暂停', exact: true }).click();

  const individualAfterAllResult = await readPatch(async () => {
    await selectedAnimationTrigger.click();
    await animationDialog.getByRole('button', { name: '选择动效 缩放', exact: true }).click();
  });
  assert.equal(individualAfterAllResult.view.packaging.stickers.find((item) => item.id === second.id).animation, 'zoom', '应用全部后必须仍能覆盖单张动效');
  assert.equal(individualAfterAllResult.view.packaging.stickers.find((item) => item.id === first.id).animation, 'slide', '单张覆盖不得改动其他贴纸');
  await eventually(async () => {
    const frame = page.frames().find((item) => item.url().includes('packaging-preview') && item.url().includes('format=html'));
    if (!frame) return false;
    return frame.evaluate((id) => {
      const vars = window.compositionVariables || window.__hyperframes?.getVariables?.() || {};
      const sticker = (vars.stickers || []).find((item) => item.id === id);
      return sticker?.animation === 'zoom' && Boolean(window.__timelines?.overlay);
    }, second.id);
  }, '预览必须加载单张修改后的新时间线，而不是继续播放旧动效');
  await eventually(async () => await page.getByRole('button', { name: '暂停', exact: true }).count() === 1, '应用全部后的单张修改必须播放新动效');
  await page.getByRole('button', { name: '暂停', exact: true }).click();

  const autoBodyFrames = individualAfterAllResult.view.variants.find((item) => item.id === fixture.variantId).timeline.bodyFrames;
  // Hold the old variant's new iframe until after switching to another variant sharing its stickers.
  let releaseOldPreview;
  const heldPreview = new Promise(resolve => { releaseOldPreview = resolve; });
  const holdOldPreview = async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('format') === 'html' && url.searchParams.get('variantId') === fixture.variantId) await heldPreview;
    await route.continue().catch(() => {});
  };
  await page.route('**/packaging-preview?**', holdOldPreview);
  await readPatch(async () => {
    await selectedAnimationTrigger.click();
    await animationDialog.getByRole('button', { name: '选择动效 柔和', exact: true }).click();
  });
  const otherVariant = individualAfterAllResult.view.variants.find(item => item.id !== fixture.variantId);
  assert.ok(otherVariant, '切换回归需要同组第二条成片草稿');
  await page.getByLabel('选择成片草稿').selectOption(otherVariant.id);
  await eventually(async () => page.frames().some(frame => frame.url().includes(`variantId=${otherVariant.id}`) && frame.url().includes('format=html')), '新草稿包装预览必须就绪');
  releaseOldPreview();
  await page.unroute('**/packaging-preview?**', holdOldPreview);
  await page.waitForTimeout(300);
  assert.equal(await page.getByRole('button', { name: '暂停', exact: true }).count(), 0, '旧动效请求不得启动新草稿');
  await page.getByLabel('选择成片草稿').selectOption(fixture.variantId);
  await overlay.locator('.packaging-sticker').first().waitFor();
  assert.ok(autoBodyFrames >= 144, '自动布置验收 fixture 正文必须至少 6 秒');
  const autoLayoutResult = await readLayoutCommand(() => panel.getByRole('button', { name: '一键基础布置', exact: true }).click());
  assert.equal(autoLayoutResult.view.packaging.stickers.length, 8, '首次自动布置必须新增 6 张并保留 2 张手动贴纸');
  const automatic = autoLayoutResult.view.packaging.stickers.filter((item) => item.origin.kind === 'auto');
  assert.equal(automatic.length, 6);
  assert.deepEqual(automatic.slice(4).map((item) => item.centerYPct), [65, 81], '单条结尾两张自动贴纸必须位于下半部');
  const autoGroupId = automatic[0].origin.autoGroupId;
  assert.ok(automatic.every((item) => item.origin.autoGroupId === autoGroupId && item.origin.autoEdited === false));
  assert.ok(automatic.every((item) => item.animation === 'rise'), '自动实例必须继承生成时的统一动效');
  assert.ok(automatic.every((item) => item.startFrame >= 20 && item.endFrame <= 20 + autoBodyFrames));
  for (let index = 1; index < automatic.length; index += 1) assert.ok(automatic[index].startFrame >= automatic[index - 1].endFrame, '自动布置六张默认不得时间重叠');
  for (const manual of [first, second]) {
    const retained = autoLayoutResult.view.packaging.stickers.find((item) => item.id === manual.id);
    assert.equal(retained.origin.kind, 'manual');
    assert.equal(retained.centerXPct, applyAllAnimationResult.view.packaging.stickers.find((item) => item.id === manual.id).centerXPct);
  }
  await panel.getByRole('button', { name: '换一组基础贴纸', exact: true }).waitFor();
  await eventually(async () => await page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), '自动布置后撤销必须可用');
  const undoAutoLayoutResult = await readPatch(() => historyShortcut(), false);
  assert.equal(undoAutoLayoutResult.view.packaging.stickers.length, 2, '一次撤销必须恢复自动布置前的手动贴纸');
  const redoAutoLayoutResult = await readPatch(() => historyShortcut(true), false);
  assert.equal(redoAutoLayoutResult.view.packaging.stickers.length, 8, '一次重做必须恢复完整自动组合');

  const editedAuto = automatic[0];
  const editedAutoBlock = page.locator(`[data-sticker-clip-id="${editedAuto.id}"]`);
  await eventually(() => page.getByRole('button', { name: '撤销', exact: true }).isEnabled(), '重做完成后才能开始自动贴纸空间编辑');
  await editedAutoBlock.click({ position: { x: 20, y: 10 } });
  await eventually(async () => await editedAutoBlock.getAttribute('data-selected') === 'true', '自动贴纸必须选中后才能测试空间编辑');
  const waitForLayout = async (revision) => {
    let expectedHash;
    await eventually(async () => {
      const view = await page.evaluate(async (id) => (await fetch(`/api/final-edit-groups/${id}`)).json(), fixture.groupId);
      if (view.revision !== revision || view.packaging.layoutResolution?.status !== 'resolved') return false;
      expectedHash = view.packaging.layoutResolution.inputHash;
      return true;
    }, '几何保存后的 stale 布局必须重新解析', 60_000);
    await eventually(async () => iframe.evaluate((frame, hash) => frame.contentDocument?.readyState === 'complete'
      && frame.contentWindow.__packagingAutoLayoutReplay?.getResolution()?.inputHash === hash, expectedHash),
    '身份检查前须等预览真正应用当前解析结果', 60_000);
  };
  await waitForLayout(redoAutoLayoutResult.view.revision);
  await eventually(async () => await overlay.locator('[data-sticker-edit-ui]').count() === 1, '自动贴纸编辑桥必须就绪');
  await eventually(async () => Number(await overlay.locator(`[data-sticker-id="${editedAuto.id}"]`).evaluate(element => getComputedStyle(element).opacity)) === 1, '自动贴纸须处于稳定可见段');
  await page.evaluate(() => {
    const frame = document.querySelector('iframe[data-packaging-overlay]');
    window.__layoutV2Identity = { frame, document: frame.contentDocument, videos: [...document.querySelectorAll('#mixcut-preview-panel video')] };
  });
  const assertStableDocument = async () => {
    const identity = await page.evaluate(() => {
      const saved = window.__layoutV2Identity;
      const frame = document.querySelector('iframe[data-packaging-overlay]');
      const videos = [...document.querySelectorAll('#mixcut-preview-panel video')];
      return { frame: saved.frame === frame, document: saved.document === frame.contentDocument,
        videoCount: saved.videos.length, sameVideoCount: saved.videos.length === videos.length,
        videos: saved.videos.every((video, i) => video === videos[i]) };
    });
    assert.ok(identity.videoCount > 0 && identity.frame && identity.document && identity.sameVideoCount && identity.videos,
      `v2 几何保存、重算和历史恢复必须复用 PR #14 的 iframe、Document 与视频节点：${JSON.stringify(identity)}`);
  };
  const autoSticker = overlay.locator(`[data-sticker-id="${editedAuto.id}"]`);
  const dragFrom = async (locator, dx, dy) => {
    const box = await locator.boundingBox();
    const viewport = await iframe.boundingBox();
    assert.ok(box && viewport);
    // 自动元素靠近上边缘时，旋转柄中心可能在 iframe 外；使用实际可点击部分，不能点进相邻文档。
    const left = Math.max(box.x, viewport.x), right = Math.min(box.x + box.width, viewport.x + viewport.width);
    const top = Math.max(box.y, viewport.y), bottom = Math.min(box.y + box.height, viewport.y + viewport.height);
    assert.ok(right - left > 2 && bottom - top > 2, '空间编辑控件必须有可见可点击区域');
    const x = (left + right) / 2, y = (top + bottom) / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
  };
  const autoMoved = await readPatch(() => dragFrom(autoSticker.locator('[data-sticker-edit-ui]'), 30, 25));
  const pinned = autoMoved.view.packaging.stickers.find(item => item.id === editedAuto.id);
  assert.equal(pinned.origin.positionPinned, true, '空间拖动必须固定自动贴纸位置');
  await waitForLayout(autoMoved.view.revision);
  await assertStableDocument();
  const autoScaled = await readPatch(() => dragFrom(overlay.locator('[data-sticker-handle="scale"]'), 15, 10));
  assert.ok(autoScaled.view.packaging.stickers.find(item => item.id === editedAuto.id).visualWidthPct > pinned.visualWidthPct);
  await waitForLayout(autoScaled.view.revision);
  await assertStableDocument();
  const autoRotated = await readPatch(() => dragFrom(overlay.locator('[data-sticker-handle="rotate"]'), 20, 15));
  const rotatedAuto = autoRotated.view.packaging.stickers.find(item => item.id === editedAuto.id);
  assert.notEqual(rotatedAuto.rotationDeg, autoScaled.view.packaging.stickers.find(item => item.id === editedAuto.id).rotationDeg);
  await waitForLayout(autoRotated.view.revision);
  await assertStableDocument();
  const undoAutoGeometry = await readPatch(() => historyShortcut(), false);
  assert.equal(undoAutoGeometry.view.packaging.stickers.find(item => item.id === editedAuto.id).rotationDeg,
    autoScaled.view.packaging.stickers.find(item => item.id === editedAuto.id).rotationDeg);
  await waitForLayout(undoAutoGeometry.view.revision);
  await assertStableDocument();
  const redoAutoGeometry = await readPatch(() => historyShortcut(true), false);
  assert.equal(redoAutoGeometry.view.packaging.stickers.find(item => item.id === editedAuto.id).rotationDeg, rotatedAuto.rotationDeg);
  await waitForLayout(redoAutoGeometry.view.revision);
  await assertStableDocument();

  // 历史恢复沿用主线行为，会清空选中；先验证文档身份，再重新选中后测试下一次手势。
  await editedAutoBlock.click({ position: { x: 20, y: 10 } });
  await eventually(async () => await editedAutoBlock.getAttribute('data-selected') === 'true'
    && await autoSticker.locator('[data-sticker-edit-ui]').count() === 1, '历史恢复后重新选中自动贴纸才能继续空间编辑');

  // 模拟卖点刷新产生的同修订 stale 响应；失败保存必须回滚，而且不能被旧去重键拦住重算。
  await page.waitForLoadState('networkidle');
  const autoSavedGeometry = await autoSticker.evaluate(element => [element.style.left, element.style.top, element.style.width]);
  let staleReloadServed = false;
  const failAutoAndReloadStale = async route => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'v2 失败回滚回归' }) });
    } else if (route.request().method() === 'GET' && !staleReloadServed) {
      const response = await route.fetch();
      const view = await response.json();
      view.packaging.layoutResolution.status = 'stale';
      staleReloadServed = true;
      await route.fulfill({ response, json: view });
    } else await route.continue();
  };
  await page.route(failedSaveUrl, failAutoAndReloadStale);
  const failedAuto = page.waitForResponse(response => response.url() === failedSaveUrl && response.request().method() === 'PATCH');
  const sameRevisionRevalidation = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === `/api/final-edit-groups/${fixture.groupId}/packaging-layout`
    && JSON.parse(response.request().postData() || '{}').expectedRevision === redoAutoGeometry.view.revision);
  await dragFrom(autoSticker.locator('[data-sticker-edit-ui]'), 25, 20);
  assert.equal((await failedAuto).status(), 500);
  const sameRevisionResult = await (await sameRevisionRevalidation).json();
  assert.equal(staleReloadServed, true);
  assert.equal(sameRevisionResult.status, 'resolved', '同修订 stale 必须触发重算，不能被旧的 resolved 去重键跳过');
  await page.unroute(failedSaveUrl, failAutoAndReloadStale);
  await eventually(async () => JSON.stringify(await autoSticker.evaluate(element => [element.style.left, element.style.top, element.style.width])) === JSON.stringify(autoSavedGeometry), 'v2 保存失败必须恢复已保存几何');
  await assertStableDocument();
  if (process.env.STICKER_TEST_EVIDENCE_DIR) {
    fs.mkdirSync(process.env.STICKER_TEST_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.STICKER_TEST_EVIDENCE_DIR, 'single-v2-geometry.png') });
  }
  console.log('v2 文档稳定性通过：拖动、缩放、旋转、撤销/重做、失败回滚及同修订 stale 重算。');

  const autoTrimHandle = editedAutoBlock.locator('[aria-label="修剪贴纸结尾"]');
  const autoTrimBox = await autoTrimHandle.boundingBox();
  assert.ok(autoTrimBox);
  const autoEditResult = await readPatch(async () => {
    await page.mouse.move(autoTrimBox.x + autoTrimBox.width / 2, autoTrimBox.y + autoTrimBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(autoTrimBox.x + autoTrimBox.width / 2 - 30, autoTrimBox.y + autoTrimBox.height / 2, { steps: 5 });
    await page.mouse.up();
  });
  assert.equal(autoEditResult.view.packaging.stickers.find((item) => item.id === editedAuto.id).origin.autoEdited, true, '编辑自动实例必须设置保护标记');
  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /重置这些调整/);
    await dialog.accept();
  });
  const replacedAutoResult = await readLayoutCommand(() => panel.getByRole('button', { name: '换一组基础贴纸', exact: true }).click());
  assert.equal(replacedAutoResult.view.packaging.stickers.length, 8, '换一组不得叠加为 12 张');
  const replacedAutomatic = replacedAutoResult.view.packaging.stickers.filter((item) => item.origin.kind === 'auto');
  assert.equal(replacedAutomatic.length, 6);
  const replacedGroupId = replacedAutomatic[0].origin.autoGroupId;
  assert.notEqual(replacedGroupId, autoGroupId);
  assert.ok(replacedAutomatic.every((item) => item.origin.autoGroupId === replacedGroupId && item.origin.autoEdited === false));
  assert.equal(replacedAutomatic.some((item) => item.id === editedAuto.id), false, '换一组必须替换已编辑自动实例');
  assert.equal(replacedAutoResult.view.packaging.stickers.filter((item) => item.origin.kind === 'manual').length, 2, '换一组必须保留手动贴纸');
  const undoReplaceResult = await readPatch(() => historyShortcut(), false);
  assert.equal(undoReplaceResult.view.packaging.stickers.find((item) => item.id === editedAuto.id).origin.autoEdited, true, '一次撤销必须恢复换一组前的已编辑组合');
  const redoReplaceResult = await readPatch(() => historyShortcut(true), false);
  assert.equal(redoReplaceResult.view.packaging.stickers.filter((item) => item.origin.kind === 'auto')[0].origin.autoGroupId, replacedGroupId);

  let afterAutoDeleteResult = redoReplaceResult;
  const replacedAutoIds = replacedAutomatic.map((item) => item.id);
  for (const stickerId of replacedAutoIds) {
    const autoBlock = page.locator(`[data-sticker-clip-id="${stickerId}"]`);
    await autoBlock.click({ position: { x: 20, y: 10 } });
    await eventually(async () => await autoBlock.getAttribute('data-selected') === 'true', '删除前必须等待选中与保存队列就绪');
    afterAutoDeleteResult = await readPatch(() => page.keyboard.press('Delete'));
  }
  assert.equal(afterAutoDeleteResult.view.packaging.stickers.length, 2, '删除全部自动实例后只保留手动贴纸');
  assert.equal(afterAutoDeleteResult.view.packaging.stickers.every((item) => item.origin.kind === 'manual'), true);
  await panel.getByRole('button', { name: '一键基础布置', exact: true }).waitFor();

  const disabledResult = await readPatch(() => page.getByRole('switch', { name: '启用视频包装' }).click(), false);
  assert.equal(disabledResult.view.packaging.enabled, false);
  assert.equal(disabledResult.view.packaging.stickers.length, 2, '关闭包装不得删除贴纸');
  await eventually(async () => await page.locator('iframe[data-packaging-overlay]').count() === 0, '关闭包装后必须卸载 overlay');
  const reenabledResult = await readPatch(() => page.getByRole('switch', { name: '启用视频包装' }).click(), false);
  assert.equal(reenabledResult.view.packaging.stickers.length, 2, '重新开启包装必须原样恢复贴纸');

  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: '确认本次混剪要用的素材' }).waitFor();
  await page.getByLabel('选择分镜组').selectOption(fixture.shotSetA);
  await page.locator(`[data-mixcut-shot-set-id="${fixture.shotSetA}"]`).waitFor();
  await page.getByRole('button', { name: /预览调整/ }).click();
  await page.locator('[data-track="video"]').waitFor();
  await page.getByRole('tab', { name: '贴纸', exact: true }).click();
  await panel.getByText('2 张已放置', { exact: true }).waitFor();
  const persisted = await page.evaluate(async (groupId) => {
    const response = await fetch(`/api/final-edit-groups/${groupId}`);
    const group = await response.json();
    return group.packaging.stickers;
  }, fixture.groupId);
  assert.equal(persisted.length, 2, '刷新后必须从服务端恢复全部贴纸');
  assert.equal(persisted.find((item) => item.id === second.id).centerXPct, beforeTimelineCancel.centerXPct);

  let lastLayoutHash = (await page.evaluate(async id => (await fetch(`/api/final-edit-groups/${id}`)).json(), fixture.groupId)).packaging.layoutResolution?.inputHash;
  for (const rate of [0.5, 2, 1]) {
    const rateChange = await readPatch(async () => {
      await page.getByLabel('右侧音频倍速数值', { exact: true }).fill(String(rate));
      await page.getByLabel('右侧音频倍速数值', { exact: true }).press('Enter');
    }, false);
    await eventually(async () => {
      const view = await page.evaluate(async id => (await fetch(`/api/final-edit-groups/${id}`)).json(), fixture.groupId);
      return view.revision === rateChange.view.revision && view.packaging.layoutResolution?.status === 'resolved'
        && view.packaging.layoutResolution.inputHash !== lastLayoutHash;
    }, '仅修改口播倍速也必须按实际成片时长重新验证布局', 120_000);
    const afterRate = await page.evaluate(async id => (await fetch(`/api/final-edit-groups/${id}`)).json(), fixture.groupId);
    const previewTiming = await page.evaluate(async ({ groupId, variantId }) =>
      (await fetch(`/api/final-edit-groups/${groupId}/packaging-preview?variantId=${variantId}`)).json(), fixture);
    assert.equal(previewTiming.timeline.totalSec, afterRate.totalDurationUs / 1e6);
    assert.equal(afterRate.variants[0].timeline.bodyFrames, rateChange.view.variants[0].timeline.bodyFrames);
    lastLayoutHash = afterRate.packaging.layoutResolution.inputHash;
  }
  console.log('单条有效时长回归通过：0.5x、2x、1x 均重算布局且与预览时长一致。');

  await verifySingleStickerProductionExport(page, fixture.groupId);
  if (process.env.STICKER_TEST_EVIDENCE_DIR) await page.screenshot({ path: path.join(process.env.STICKER_TEST_EVIDENCE_DIR, 'single-editor.png') });
  console.log('贴纸编辑器真实 E2E 通过：素材目录、空间编辑、时间轴与历史、六卡动效浮窗、统一/单张/全部设置、自动 6 张与换一组、实际播放、包装开关与刷新恢复。');
}

try {
  assert.ok(!batchCoverOnly || process.env.STICKER_TEST_TEAM !== '1', '批量封面单独验收使用本地隔离实例');
  if (batchCoverOnly) verifyBatchCoverFixtureIsolation();
  server = await startServer();
  browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  page = await browser.newPage({ ...server.browserOptions, viewport: { width: 1600, height: 1100 }, deviceScaleFactor: 1 });
  await page.route(url => ['http:', 'https:'].includes(url.protocol) && url.origin !== server.baseUrl, route => route.abort());
  page.setDefaultTimeout(30_000);
  if (process.env.STICKER_TEST_TEAM !== '1') await verifyBatchCoverTitles(server.baseUrl, page);
  if (batchCoverOnly) {
    await verifyShortBatchPackaging(server.baseUrl, page);
    await verifyBatchStickerRecovery(server.baseUrl, page);
  }
  if (!batchCoverOnly) await verifySingleStickerEditor();
  passed = true;
} catch (error) {
  if (server) console.error(server.output());
  if (page) {
    console.error('单条预览诊断：' + JSON.stringify(await page.evaluate(() => ({
      selected: [...document.querySelectorAll('[data-sticker-clip-id][data-selected="true"]')].map(element => element.getAttribute('data-sticker-clip-id')),
      frames: [...document.querySelectorAll('iframe[data-packaging-overlay]')].map(frame => ({
        src: frame.src, text: frame.contentDocument?.body.innerText.slice(0, 220),
        editing: frame.contentWindow?.__stickerEditMode,
        ready: frame.contentWindow?.__packagingAutoLayoutReady,
        stickers: [...(frame.contentDocument?.querySelectorAll('[data-sticker-id]') ?? [])].map(element => ({ id: element.dataset.stickerId, opacity: element.style.opacity })),
      })),
    })).catch(() => '无法读取')));
  }
  throw error;
} finally {
  if (browser) await browser.close();
  if (server) await stopServer(server.child);
  if (passed) {
    try { fs.rmSync(testDataRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); }
    catch { console.warn(`Windows 文件锁未释放，临时测试目录保留：${testDataRoot}`); }
  } else console.error(`临时测试数据保留供排查：${testDataRoot}`);
}
