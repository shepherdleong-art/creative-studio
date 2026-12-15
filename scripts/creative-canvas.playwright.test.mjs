#!/usr/bin/env node
/**
 * 创作画布浏览器验收（验收清单 T3）。
 *
 * 用法：
 *   node scripts/creative-canvas.playwright.test.mjs --suite assets
 *   node scripts/creative-canvas.playwright.test.mjs --suite editor
 *   node scripts/creative-canvas.playwright.test.mjs --suite execution
 *   node scripts/creative-canvas.playwright.test.mjs --suite all
 *
 * 前置：先执行 `npm run build`（harness 直接启动 .next/standalone/server.js）。
 * 独立构建可用 CREATIVE_STUDIO_CANVAS_TEST_STANDALONE 指定含 server.js 的产物目录。
 *
 * 长时间观察（performance 套件）在 macOS 上必须用 caffeinate 运行，否则后台进程会被
 * App Nap 冻结（心跳出现规律的 15 秒空洞），测到的是「进程被挂起」而不是产品表现：
 *   caffeinate -dimsu node scripts/creative-canvas.playwright.test.mjs --suite performance
 * harness 自身检测到心跳空洞时会把空洞单独记录，不当作产品停顿。
 *
 * 隔离约定（验收清单 §1）：
 * - 自建临时数据根、空闲回环端口与 fixture 执行器；
 * - 不调用 npm run dev／npm run start／.command，也不 source canvas-profile.sh；
 * - 不继承真实供应商凭据，不连接 3100／4100 上可能存在的实例。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { configuredCanvasImages } from '../lib/creative-canvas/adapters/configured-images.ts';
import { configuredCanvasVideos } from '../lib/creative-canvas/adapters/configured-videos.ts';
import {
  COMPANY_CANVAS_UNIFIED_IMAGE2_CAPABILITY,
  COMPANY_CANVAS_UNIFIED_KLING3_CAPABILITY,
} from '../lib/creative-canvas/adapters/company-capabilities.ts';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import { directSeedanceCapability } from '../lib/creative-canvas/adapters/seedance-capabilities.ts';
import { SEEDANCE_20, SEEDANCE_25, SEEDANCE_FAST } from '../lib/video-providers/seedance-contract.ts';

const SUITES = ['assets', 'interaction', 'editor', 'resilience', 'execution', 'recovery', 'export', 'performance', 'legacy', 'regression', 'seedance', 'mentions', 'all'];
const IMPLEMENTED_SUITES = ['assets', 'interaction', 'editor', 'resilience', 'execution', 'recovery', 'export', 'performance', 'legacy', 'regression', 'seedance', 'mentions'];

const suiteArgIndex = process.argv.indexOf('--suite');
const suite = suiteArgIndex >= 0 ? process.argv[suiteArgIndex + 1] : 'all';
if (!suite || !SUITES.includes(suite)) {
  console.error(`用法：node scripts/creative-canvas.playwright.test.mjs --suite ${SUITES.join('|')}`);
  process.exit(2);
}
const requested = suite === 'all' ? SUITES.filter((name) => name !== 'all') : [suite];
const unimplemented = requested.filter((name) => !IMPLEMENTED_SUITES.includes(name));
if (unimplemented.length > 0) {
  console.error(`以下 suite 尚未实现，未执行（不视为通过）：${unimplemented.join('、')}`);
  console.error('已实现：editor、execution（P3）、recovery（P5）、export、performance、legacy（P6）、regression。');
  process.exit(2);
}

const repoRoot = process.cwd();
const standaloneServer = process.env.CREATIVE_STUDIO_CANVAS_TEST_STANDALONE
  ? path.resolve(process.env.CREATIVE_STUDIO_CANVAS_TEST_STANDALONE, 'server.js')
  : path.join(repoRoot, '.next', 'standalone', 'server.js');
if (!fs.existsSync(standaloneServer)) {
  console.error('缺少 .next/standalone/server.js：请先运行 npm run build。');
  process.exit(2);
}

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-ui-'));
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-canvas-ui-fixtures-'));

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

/** 只保留运行必需的变量：真实供应商凭据不进测试子进程。 */
function sanitizedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/API_KEY|_KEY$|SECRET|COS_|TOKEN/i.test(key)) delete env[key];
  }
  return env;
}

const port = await reservePort();
const baseUrl = `http://127.0.0.1:${port}`;
const serverOutput = [];
let server = null;

function baseServerEnv(extra = {}) {
  return {
    ...sanitizedEnv(),
    NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    CREATIVE_STUDIO_DATA_ROOT: dataRoot,
    CREATIVE_STUDIO_CANVAS_ENABLE: '1',
    CREATIVE_STUDIO_CANVAS_EXECUTOR: 'fixture',
    CREATIVE_STUDIO_CANVAS_TEST_ROOT: '1',
    // 让任务有「确实在运行」的窗口，验证运行时仍可编辑
    CREATIVE_STUDIO_CANVAS_FIXTURE_DELAY_MS: '800',
    CREATIVE_STUDIO_CANVAS_FIXTURE_POLLS: '3',
    ...extra,
  };
}

async function stopServer() {
  if (!server) return;
  const current = server;
  server = null;
  current.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      current.kill('SIGKILL');
      resolve(undefined);
    }, 5_000);
    current.once('exit', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    // 有界等待：即使子进程没退出也不阻塞收尾
    setTimeout(resolve, 8_000);
  });
}

/**
 * 全局看门狗：性能套件要跑几分钟，任何一步卡住都必须能让进程退出并留下证据，
 * 不能像上一次那样挂住两小时。
 */
const suiteTimeoutMs = (Number(process.env.CANVAS_PERF_SECONDS ?? '300') + 600) * 1000;
// `--suite all` runs the long performance observation after every other suite;
// its watchdog must cover the whole process, not just the performance window.
const WATCHDOG_MS = Number(process.env.CANVAS_SUITE_TIMEOUT_MS ?? String(suite === 'all' ? 3_600_000 : suiteTimeoutMs));
const watchdog = setTimeout(() => {
  console.error(`看门狗触发：${Math.round(WATCHDOG_MS / 1000)} 秒内没有结束，强制退出。`);
  console.error(serverOutput.join('').split('\n').slice(-20).join('\n'));
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

async function waitForServer() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (server && server.exitCode !== null) {
      throw new Error(`画布服务提前退出 exit=${server.exitCode}\n${serverOutput.join('')}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/canvas`);
      if (response.ok) return;
      if (response.status === 503) {
        const body = await response.json().catch(() => null);
        if (body?.reason !== 'upgrade_in_progress') {
          throw new Error(`画布 API 不可用：${JSON.stringify(body)}\n${serverOutput.join('')}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('画布 API')) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`画布服务未在 30 秒内就绪\n${serverOutput.join('')}`);
}

async function startServer(extraEnv = {}) {
  // 先卸载上一套件的轮询页面，再重启 fixture，避免主动停服被误记成产品网络错误。
  if (page && !page.isClosed()) await page.goto('about:blank');
  await stopServer();
  server = spawn(process.execPath, [standaloneServer], {
    cwd: repoRoot,
    env: baseServerEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => serverOutput.push(String(chunk)));
  server.stderr.on('data', (chunk) => serverOutput.push(String(chunk)));
  await waitForServer();
}

// --- 页面辅助 ---------------------------------------------------------------

const runPosts = [];
const expectedHttpErrors = [];

function expectHttpError(url, method, status = 409, errorCode = 'conflict') {
  const expectation = {
    url,
    method,
    status,
    expectedMatches: 1,
    errorCode,
    matches: 0,
    bodyMatches: 0,
    consoleAllowance: 0,
  };
  expectedHttpErrors.push(expectation);
  return expectation;
}

function expectHttpStatus(url, method, status, expectedMatches = 1) {
  const expectation = {
    url,
    method,
    status,
    expectedMatches,
    errorCode: null,
    matches: 0,
    bodyMatches: 0,
    consoleAllowance: 0,
  };
  expectedHttpErrors.push(expectation);
  return expectation;
}

async function assertExpectedHttpError(expectation, label) {
  const bodyReady = () => !expectation.errorCode || expectation.bodyMatches >= 1;
  for (let attempt = 0; attempt < 40 && (expectation.matches < expectation.expectedMatches || !bodyReady()); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(
    expectation.matches,
    expectation.expectedMatches,
    `${label} 应精确命中 ${expectation.expectedMatches} 次 ${expectation.method} ${expectation.url} ${expectation.status}`,
  );
  if (expectation.errorCode) {
    assert.equal(expectation.bodyMatches, 1, `${label} 响应应包含 error=${expectation.errorCode}`);
  }
  const index = expectedHttpErrors.indexOf(expectation);
  if (index >= 0) expectedHttpErrors.splice(index, 1);
}

function trackRunRequests(page) {
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/canvas\/[^/]+\/runs$/.test(new URL(request.url()).pathname)) {
      runPosts.push(request.url());
    }
    if (request.method() === 'POST' && /\/api\/canvas\/[^/]+\/plan$/.test(new URL(request.url()).pathname)) {
      runPosts.push(request.url());
    }
  });
}

/** 选中节点：用 DOM 事件而不是 Playwright click —— 高负载下节点持续重渲染，
 * 可操作性／稳定性检查会一直等不到「稳定」，直接把用例拖到超时。 */
/**
 * 等节点出结果。媒体是按视口加载的（50 节点时视口外不请求），
 * 所以先等「当前结果身份」出现，再适配视图把媒体拉进视口。
 */
async function waitForResult(page, nodeId, mediaKind = 'image', timeout = 30_000) {
  await page.waitForSelector(
    `.react-flow__node[data-id="${nodeId}"] [data-canvas-result]`,
    { timeout },
  );
  await page.evaluate(() => {
    document.querySelector('[data-testid="fit-view"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  // 结果大图已不在生成节点内：等物化素材节点把这份产物渲染出来
  const assetId = await nodeAttribute(page, nodeId, 'data-canvas-result');
  if (assetId) {
    await page.waitForSelector(
      `.react-flow__node:has([data-node-kind="material"]) ${mediaKind === 'video' ? 'video' : 'img'}[src*="${assetId}"]`,
      { timeout },
    );
  }
}

async function selectNode(page, nodeId) {
  await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    if (!node) return;
    // 先把焦点从输入框移开：焦点在文本框时 Cmd+C/V 会被当成文本复制，
    // 画布的复制粘贴快捷键不会触发。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (node instanceof HTMLElement) node.focus();
    node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, nodeId);
  await new Promise((resolve) => setTimeout(resolve, 150));
}

async function nodeIds(page, kind) {
  return page.$$eval(
    `.react-flow__node:has([data-node-kind="${kind}"])`,
    (elements) => elements.map((element) => element.getAttribute('data-id')),
  );
}

async function soleNodeId(page, kind) {
  const ids = await nodeIds(page, kind);
  assert.equal(ids.length, 1, `期望恰好一个 ${kind} 节点，实际 ${ids.length}`);
  return ids[0];
}

async function handleBox(page, nodeId, type) {
  const selector = `.react-flow__node[data-id="${nodeId}"] .react-flow__handle.${type}`;
  const box = await page.locator(selector).first().boundingBox();
  assert.ok(box, `找不到 ${nodeId} 的 ${type} 手柄`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function connect(page, sourceId, targetId) {
  const from = await handleBox(page, sourceId, 'source');
  const to = await handleBox(page, targetId, 'target');
  if (process.env.CANVAS_DEBUG === '1') {
    const nodeBoxes = await page.$$eval('.react-flow__node', (els) => els.map((e) => ({
      id: e.getAttribute('data-id'),
      box: e.getBoundingClientRect().toJSON(),
    })));
    console.log('[debug] connect', sourceId, from, '->', targetId, to, JSON.stringify(nodeBoxes));
  }
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(200);
}

async function edgePathPoint(page, edgeId, fraction = 0.33) {
  return page.locator(`.react-flow__edge[data-id="${edgeId}"] .react-flow__edge-path`).evaluate((path, ratio) => {
    if (!(path instanceof SVGPathElement)) throw new Error('edge path missing');
    const matrix = path.getScreenCTM();
    if (!matrix) throw new Error('edge path has no screen matrix');
    const local = path.getPointAtLength(path.getTotalLength() * ratio);
    const point = new DOMPoint(local.x, local.y).matrixTransform(matrix);
    return { x: point.x, y: point.y };
  }, fraction);
}

async function edgeInteractionState(page, edgeId) {
  return page.evaluate((id) => {
    const path = document.querySelector(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`);
    const hitArea = document.querySelector(`.react-flow__edge[data-id="${id}"] .react-flow__edge-interaction`);
    const button = document.querySelector(`[data-testid="edge-delete-${id}"]`);
    if (!(path instanceof SVGPathElement) || !(hitArea instanceof SVGPathElement) || !(button instanceof HTMLElement)) {
      throw new Error(`edge ${id} presentation missing`);
    }
    const pathStyle = getComputedStyle(path);
    const hitStyle = getComputedStyle(hitArea);
    const buttonStyle = getComputedStyle(button);
    const buttonBox = button.getBoundingClientRect();
    return {
      stroke: pathStyle.stroke,
      strokeWidth: Number.parseFloat(pathStyle.strokeWidth),
      hitWidth: Number.parseFloat(hitStyle.strokeWidth),
      buttonColor: buttonStyle.color,
      buttonOpacity: Number(buttonStyle.opacity),
      buttonWidth: buttonBox.width,
      buttonHeight: buttonBox.height,
    };
  }, edgeId);
}

function controlMetaKey() {
  return process.platform === 'darwin' ? 'Meta' : 'Control';
}

async function dragElementTo(page, source, target) {
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  assert.ok(from && to, '拖拽元素必须可见');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(200);
}

/** 从输出端拉线到空白处松手：用于验证落点菜单。 */
async function dragToEmpty(page, sourceId, offset = { x: 240, y: 160 }) {
  const from = await handleBox(page, sourceId, 'source');
  const surface = await surfaceBox(page);
  const target = await page.evaluate(({ surfaceBox, sourcePoint, delta }) => {
    const margin = 16;
    const inside = (point) => point.x >= surfaceBox.x + margin
      && point.x <= surfaceBox.x + surfaceBox.width - margin
      && point.y >= surfaceBox.y + margin
      && point.y <= surfaceBox.y + surfaceBox.height - margin;
    const candidates = [
      { x: sourcePoint.x + delta.x, y: sourcePoint.y + delta.y },
      ...[0.75, 0.5, 0.25, 0.9, 0.1].flatMap((ratioY) =>
        [0.75, 0.6, 0.9, 0.4, 0.2].map((ratioX) => ({
          x: surfaceBox.x + surfaceBox.width * ratioX,
          y: surfaceBox.y + surfaceBox.height * ratioY,
        }))),
    ];
    return candidates.find((point) => {
      if (!inside(point)) return false;
      const element = document.elementFromPoint(point.x, point.y);
      return !element?.closest('.react-flow__node, button, a, input, textarea, select');
    }) ?? null;
  }, { surfaceBox: surface, sourcePoint: from, delta: offset });
  assert.ok(target, '画布内找不到可用的空白落点');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(200);
}

async function cardPoint(page, nodeId, ratioX = 0.55, ratioY = 0.5) {
  const box = await nodeBox(page, nodeId);
  return { x: box.x + box.width * ratioX, y: box.y + box.height * ratioY };
}

async function dragFromHandleToPoint(page, nodeId, handleType, point, inspect) {
  const from = await handleBox(page, nodeId, handleType);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(point.x, point.y, { steps: 14 });
  await page.waitForTimeout(140);
  if (inspect) await inspect();
  await page.mouse.up();
  await page.waitForTimeout(220);
}

async function waitSaved(page) {
  // 先让自动保存的防抖窗口过去，再等「已保存」，避免读到还在内存里的草稿
  await page.waitForTimeout(750);
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-testid="save-state"]');
    return element && element.textContent?.includes('已保存');
  }, null, { timeout: 15_000 });
}

async function waitUntil(predicate, timeout = 15_000, interval = 50, message = null) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  assert.fail(message ?? `等待条件超时（${timeout}ms）`);
}

async function domClick(page, selector) {
  await page.evaluate((value) => {
    const element = document.querySelector(value);
    if (!(element instanceof HTMLElement)) throw new Error(`找不到可点击元素：${value}`);
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, selector);
}

async function addNode(page, kind) {
  const before = await nodeIds(page, kind);
  await page.click(`[data-testid="add-${kind}"]`);
  await page.waitForFunction(
    ({ selector, count }) => document.querySelectorAll(selector).length > count,
    { selector: `.react-flow__node:has([data-node-kind="${kind}"])`, count: before.length },
  );
  // 新增节点后适配视图，保证手柄都在可点击范围内（也是界面上的真实操作）
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(350);
  const after = await nodeIds(page, kind);
  return after.find((id) => !before.includes(id));
}

async function serverCanvas(page, canvasId) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/canvas/${id}`);
    const payload = await response.json();
    return payload.canvas;
  }, canvasId);
}

async function createCanvas(page, name) {
  await page.goto(`${baseUrl}/canvas`);
  await page.fill('[data-testid="new-canvas-name"]', name);
  await page.click('[data-testid="create-canvas-button"]');
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 0);
  return new URL(page.url()).pathname.split('/').pop();
}

async function addMaterialWithImage(page, fixturePath) {
  const nodeId = await addNode(page, 'material');
  await page.setInputFiles(
    `.react-flow__node[data-id="${nodeId}"] [data-testid="material-file-input"]`,
    fixturePath,
    { force: true },
  );
  await page.waitForSelector(`.react-flow__node[data-id="${nodeId}"] img`, { timeout: 15_000 });
  return nodeId;
}

async function selectModel(page, nodeId, capabilityKey) {
  await page.selectOption(`.react-flow__node[data-id="${nodeId}"] [data-testid="model-select"]`, capabilityKey);
}

async function openSpecPanel(page, nodeId) {
  const node = `.react-flow__node[data-id="${nodeId}"]`;
  await page.waitForSelector(`${node} [data-testid="spec-summary"]`);
  const expanded = await page.locator(`${node} [data-testid="spec-summary"]`).getAttribute('aria-expanded');
  if (expanded !== 'true') {
    await page.locator(`${node} [data-testid="spec-summary"]`).evaluate((button) => button.click());
  }
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.getAttribute('aria-expanded') === 'true',
    `${node} [data-testid="spec-summary"]`,
  );
  await page.waitForSelector(`${node} [data-testid="spec-popover"]`);
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.matches(':popover-open') === true,
    `${node} [data-testid="spec-popover"]`,
  );
  return page.locator(`${node} [data-testid="spec-popover"]`);
}

async function closeSpecPanel(page) {
  if (await page.locator('[data-testid="spec-popover"]').count()) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="spec-popover"]', { state: 'hidden' });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="spec-popover"]')?.matches(':popover-open') === false,
    );
  }
}

async function checkSpecPanelScroll(page, nodeId, model, mode, { mustOverflow = false } = {}) {
  await selectModel(page, nodeId, model);
  const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  if (mode) await node.getByTestId('mode-select').selectOption(mode);
  const popover = await openSpecPanel(page, nodeId);
  try {
    const scrollRange = await popover.evaluate((panel) => panel.scrollHeight - panel.clientHeight);
    if (mustOverflow) assert.ok(scrollRange > 0, `${model} 的生成规格必须溢出以覆盖滚动路径`);
    if (scrollRange <= 0) return false;

    const box = await popover.boundingBox();
    assert.ok(box);
    const canvasViewport = page.locator('.react-flow__viewport');
    const transformBefore = await canvasViewport.evaluate((element) => element.style.transform);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, scrollRange + 100);
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-testid="spec-popover"]:popover-open');
      return panel && panel.scrollTop > 0 && panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 1;
    }, null, { timeout: 1500 });
    assert.equal(await canvasViewport.evaluate((element) => element.style.transform), transformBefore,
      `${model} 向下滚动生成规格时不得移动画布`);
    await page.mouse.wheel(0, 100);
    await page.mouse.wheel(0, -scrollRange - 100);
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-testid="spec-popover"]:popover-open');
      return panel && panel.scrollTop === 0;
    }, null, { timeout: 1500 });
    assert.equal(await canvasViewport.evaluate((element) => element.style.transform), transformBefore,
      `${model} 滚动生成规格时不得移动画布`);
    assert.equal(await popover.isVisible(), true);
    return true;
  } finally {
    await closeSpecPanel(page);
  }
}

async function specClick(page, nodeId, testId) {
  const selector = `.react-flow__node[data-id="${nodeId}"] [data-testid="spec-popover"] [data-testid="${testId}"]`;
  await page.waitForSelector(selector);
  await page.locator(selector).evaluate((element) => element.click());
}

async function edgeInteractionSuite(page) {
  const pngA = path.join(fixtureDir, '连线A.png');
  const pngB = path.join(fixtureDir, '连线B.png');
  const draftVideo = path.join(fixtureDir, '固定样片.mp4');
  fs.writeFileSync(pngA, await sharp({ create: { width: 48, height: 32, channels: 3, background: '#8a6f4e' } }).png().toBuffer());
  fs.writeFileSync(pngB, await sharp({ create: { width: 48, height: 32, channels: 3, background: '#4e6f8a' } }).png().toBuffer());
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.2', '-an',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', draftVideo,
  ]);
  const draftVideoBytes = fs.readFileSync(draftVideo);
  await page.route('**/api/canvas/assets/missing-draft-asset**', async (route) => {
    if (new URL(route.request().url()).pathname.endsWith('/draft')) {
      await route.fulfill({ status: 200, json: { source: null, metadata: null, result: null } });
    } else {
      await route.fulfill({ status: 200, contentType: 'video/mp4', body: draftVideoBytes });
    }
  });

  const canvasId = await createCanvas(page, '连线悬停与双击裁断');
  const materialA = await addMaterialWithImage(page, pngA);
  const materialB = await addMaterialWithImage(page, pngB);
  const generation = await addNode(page, 'image-generation');
  await selectModel(page, generation, 'fixture-image-edit');
  await fillPrompt(page, generation, '保留 @参考2，删除 @参考1');
  await applyLayout(page, {
    [materialA]: { x: 0, y: 0 },
    [materialB]: { x: 0, y: 420 },
    [generation]: { x: 440, y: 0 },
  });
  await connect(page, materialA, generation);
  await connect(page, materialB, generation);
  await page.waitForFunction(
    (id) => document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-reference]`).length === 2,
    generation,
  );
  await waitSaved(page);

  const current = (await (await page.request.get(`${baseUrl}/api/canvas/${canvasId}`)).json()).canvas;
  const edgeA = current.graph.edges.find((edge) => edge.source === materialA && edge.target === generation)?.id;
  const edgeB = current.graph.edges.find((edge) => edge.source === materialB && edge.target === generation)?.id;
  assert.ok(edgeA && edgeB, '两条普通参考连线都应已保存');

  await page.mouse.move(4, 4);
  const pointA = await edgePathPoint(page, edgeA, 0.28);
  const beforeHover = await edgeInteractionState(page, edgeA);
  await page.mouse.move(pointA.x, pointA.y);
  await page.waitForTimeout(120);
  const lineHover = await edgeInteractionState(page, edgeA);
  const accent = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-accent)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  assert.ok(beforeHover.hitWidth >= 32, `连线透明热区应至少 32px，实际 ${beforeHover.hitWidth}px`);
  assert.equal(lineHover.stroke, accent, '悬停连线任意一段时整条线应变为强调色');
  assert.ok(lineHover.strokeWidth > beforeHover.strokeWidth, '悬停时连线应同步加粗');
  assert.ok(lineHover.buttonWidth >= 24 && lineHover.buttonHeight >= 24, '中点 × 应放大到至少 24px');
  assert.ok(lineHover.buttonOpacity >= 0.9, '悬停时中点 × 应清晰浮现');

  const deleteButton = page.locator(`[data-testid="edge-delete-${edgeA}"]`);
  await deleteButton.hover();
  await page.waitForTimeout(260);
  const buttonHover = await edgeInteractionState(page, edgeA);
  const fail = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-fail)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  assert.equal(buttonHover.stroke, accent, '悬停中点 × 时整条线也应保持强调色');
  assert.equal(buttonHover.buttonColor, fail, '悬停中点 × 时按钮应转为警示红');
  await page.mouse.move(4, 4);

  // 双击普通参考连线：两端节点与结果保留，参考重排，删除的引用变为失效引用。
  const edgesBeforeCut = await page.locator('.react-flow__edge').count();
  await page.mouse.dblclick(pointA.x, pointA.y, { delay: 40 });
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count - 1, edgesBeforeCut);
  assert.equal(await page.locator('.react-flow__node').count(), 3, '裁断连线不得删除任何节点或结果');
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="generation-prompt"]`)?.value
      === '保留 @参考1，删除 @失效参考1',
    generation,
  );
  assert.deepEqual(
    await page.locator(`.react-flow__node[data-id="${generation}"] [data-reference]`).evaluateAll((rows) => rows.map((row) => row.dataset.reference)),
    ['1'],
    '双击裁断后剩余参考应从 1 重新连续编号',
  );
  await page.locator(`.react-flow__node[data-id="${generation}"] [data-testid="mention-unknown"]`).waitFor();

  await page.keyboard.press(`${controlMetaKey()}+z`);
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, edgesBeforeCut);
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="generation-prompt"]`)?.value
      === '保留 @参考2，删除 @参考1',
    generation,
  );
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${generation}"] [data-reference]`).count(),
    2,
    '撤销应恢复连线、参考与提示词编号',
  );

  // 右键删除与 Delete 仍是既有入口，并共用同一个撤销栈。
  const pointB = await edgePathPoint(page, edgeB, 0.3);
  await page.mouse.click(pointB.x, pointB.y, { button: 'right' });
  await page.waitForSelector('[data-testid="context-delete-edge"]');
  await page.click('[data-testid="context-delete-edge"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count - 1, edgesBeforeCut);
  await page.keyboard.press(`${controlMetaKey()}+z`);
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, edgesBeforeCut);

  const pointBAfterUndo = await edgePathPoint(page, edgeB, 0.3);
  await page.mouse.click(pointBAfterUndo.x, pointBAfterUndo.y);
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__edge[data-id="${id}"]`)?.classList.contains('selected') === true,
    edgeB,
  );
  await page.keyboard.press('Delete');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count - 1, edgesBeforeCut);
  await page.keyboard.press(`${controlMetaKey()}+z`);
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, edgesBeforeCut);

  await page.locator(`[data-testid="edge-delete-${edgeB}"]`).click();
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count - 1, edgesBeforeCut);
  await page.keyboard.press(`${controlMetaKey()}+z`);
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, edgesBeforeCut);

  // 溯源连线与固定样片虚线只读：无双击、右键、Delete 或 × 删除入口。
  await waitSaved(page);
  const withProtected = (await (await page.request.get(`${baseUrl}/api/canvas/${canvasId}`)).json()).canvas;
  withProtected.graph.nodes.push(
    {
      id: 'protected-result',
      kind: 'material',
      position: { x: 840, y: 0 },
      data: { title: '来源结果', assetId: null, mediaKind: 'image' },
    },
    {
      id: 'protected-draft',
      kind: 'material',
      position: { x: 0, y: 820 },
      data: { title: '固定样片', assetId: 'missing-draft-asset', mediaKind: 'video' },
    },
    {
      id: 'protected-final',
      kind: 'video-generation',
      position: { x: 420, y: 820 },
      data: {
        title: '固定样片正式版',
        modelKey: 'external-jimeng-seedance-2-5',
        generationMode: 'reference-to-video',
        prompt: '',
        parameters: { generationStage: 'final-from-draft', draftAssetId: 'missing-draft-asset' },
        references: [],
        referenceLabelCounter: 0,
      },
    },
  );
  withProtected.graph.edges.push({ id: 'provenance-edge', source: generation, target: 'protected-result' });
  const patched = await page.request.patch(`${baseUrl}/api/canvas/${canvasId}`, {
    data: { expectedGraphRevision: withProtected.graphRevision, graph: withProtected.graph },
  });
  const patchedText = await patched.text();
  assert.equal(patched.status(), 200, patchedText);
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 6);
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__edge').length === 4);
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(300);
  const protectedEdgeIds = ['provenance-edge', 'draft-binding:protected-final'];
  assert.equal(await page.locator('[data-testid^="edge-delete-"]').count(), 2, '只有两条普通参考连线显示 ×');
  for (const id of protectedEdgeIds) {
    assert.equal(await page.locator(`[data-testid="edge-delete-${id}"]`).count(), 0, `${id} 不得出现删除按钮`);
  }
  for (const id of protectedEdgeIds) {
    const point = await edgePathPoint(page, id, 0.4);
    await page.mouse.dblclick(point.x, point.y, { delay: 40 });
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await page.keyboard.press('Delete');
    await page.waitForTimeout(160);
    assert.equal(await page.locator('.react-flow__edge').count(), 4, `${id} 必须保持只读`);
  }
  assert.equal(await page.locator('[data-testid="context-delete-edge"]').count(), 0, '受保护连线不提供右键删除');

  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(250);
  const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', 'edge-cut-interaction.png');
  await page.screenshot({ path: screenshot });
  // 固定样片节点可能留下延迟缩略图请求；路由必须活到页面生命周期结束，
  // 否则 --suite all 会在后续套件的全局 browser-error 检查看到 404。
  return {
    hitAreaPx: beforeHover.hitWidth,
    doubleClickCut: true,
    protectedEdges: protectedEdgeIds,
    undoRestored: true,
    screenshot,
  };
}

async function assetsSuite(page) {
  const png = path.join(fixtureDir, '大尺寸产品图.png');
  const tall = path.join(fixtureDir, '超长详情图.png');
  const audio = path.join(fixtureDir, '环境声.wav');
  fs.writeFileSync(png, await sharp({ create: { width: 4096, height: 3072, channels: 3, background: '#8a6f4e' } }).png().toBuffer());
  fs.writeFileSync(tall, await sharp({ create: { width: 600, height: 9000, channels: 3, background: '#4e6f8a' } }).png().toBuffer());
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', audio], { timeoutMs: 60_000 });
  await createCanvas(page, '素材尺寸与下载命名');
  await page.click('[data-testid="add-material"]');
  await page.waitForSelector('.react-flow__node:has([data-node-kind="material"])');
  const id = await soleNodeId(page, 'material');
  const viewport = await readViewportTransform(page);
  const material = page.locator(`.react-flow__node[data-id="${id}"]`);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    material.locator('[data-testid="material-upload"]').click(),
  ]);
  await chooser.setFiles(png);
  await page.waitForFunction((id) => document.querySelector(`.react-flow__node[data-id="${id}"] img`)?.naturalWidth === 4096, id);
  assert.equal(await material.evaluate((node) => node.offsetWidth), 260, '刚导入的 4K 图片必须使用系统宽度，无需刷新');
  assertViewportClose(await readViewportTransform(page), viewport, '导入不改变用户视口');
  const actions = material.locator('[data-testid="material-actions"]');
  await page.mouse.move(2, 2);
  await page.waitForFunction((id) => {
    const element = document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="material-actions"]`);
    return element instanceof HTMLElement && getComputedStyle(element).opacity === '0';
  }, id);
  assert.equal(await actions.evaluate((element) => getComputedStyle(element).opacity), '0', '素材操作条默认应收起');
  await material.locator('[data-testid="material-media"]').hover();
  await page.waitForFunction((id) => {
    const element = document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="material-actions"]`);
    return element instanceof HTMLElement && getComputedStyle(element).opacity === '1';
  }, id);
  assert.equal(await actions.locator('button, a').count(), 3, '图片悬停操作条应包含预览、替换、下载');
  await actions.locator('[data-testid="preview-material"]').click();
  await page.getByRole('dialog', { name: '图片全屏预览' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: '图片全屏预览' }).waitFor({ state: 'detached' });
  const downloading = page.waitForEvent('download');
  await material.locator('[data-testid="material-media"]').hover();
  await actions.locator('[data-testid="download-material"]').click();
  const download = await downloading;
  assert.ok(download.suggestedFilename().startsWith('大尺寸产品图_'), download.suggestedFilename());
  const downloaded = await download.path();
  assert.deepEqual(fs.readFileSync(downloaded), fs.readFileSync(png), '下载保留完整原图');
  await material.locator('[data-testid="material-file-input"]').setInputFiles(tall);
  await page.waitForFunction((id) => document.querySelector(`.react-flow__node[data-id="${id}"] img`)?.naturalHeight === 9000, id);
  const metrics = await material.evaluate((node) => {
    const img = node.querySelector('img');
    return {
      width: node.offsetWidth,
      mediaWidth: img.clientWidth,
      height: img.clientHeight,
      ratio: img.clientWidth / img.clientHeight,
    };
  });
  assert.equal(metrics.width, 260);
  assert.ok(metrics.mediaWidth <= 260, `素材预览宽度不得超过 260px：${JSON.stringify(metrics)}`);
  assert.ok(metrics.height <= 320, `长图预览不能撑满画布：${JSON.stringify(metrics)}`);
  assert.ok(Math.abs(metrics.ratio - 600 / 9000) < 0.01, '长图完整等比缩小');
  await waitSaved(page);
  await page.reload();
  await material.locator('img').waitFor();
  assert.equal(await material.evaluate((node) => node.offsetWidth), 260, '刷新前后宽度一致');
  const generation = await addNode(page, 'image-generation');
  await selectModel(page, generation, 'fixture-image-edit');
  await page.selectOption(`.react-flow__node[data-id="${generation}"] [data-testid="mode-select"]`, 'text-to-image');
  await fillPrompt(page, generation, '暖光卧室里的孩子');
  await page.locator(`.react-flow__node[data-id="${generation}"] [data-testid="run-node"]`)
    .evaluate((button) => button.click());
  await waitForResult(page, generation, 'image', 140_000);
  const resultAssetId = await nodeAttribute(page, generation, 'data-canvas-result');
  const resultNode = page.locator(`.react-flow__node:has(img[src*="${resultAssetId}"])`);
  assert.equal(await resultNode.evaluate((node) => node.offsetWidth), 260, '自动生成的结果节点也不能按图片原尺寸撑开');
  const dismissResults = page.locator('button[aria-label="关闭生成成功提醒"]');
  if (await dismissResults.count()) await dismissResults.click();
  const resultDownload = page.waitForEvent('download');
  await resultNode.locator('[data-testid="material-media"]').hover();
  await resultNode.locator('[data-testid="download-material"]').click();
  assert.ok((await resultDownload).suggestedFilename().startsWith('暖光卧室里的孩子_'));
  const audioId = await addNode(page, 'material');
  const audioNode = page.locator(`.react-flow__node[data-id="${audioId}"]`);
  await audioNode.locator('[data-testid="material-file-input"]').setInputFiles(audio);
  await audioNode.locator('audio').waitFor();
  assert.equal(await audioNode.evaluate((node) => node.offsetWidth), 240, '音频素材节点固定宽 240px');
  assert.equal(await audioNode.locator('[data-testid="preview-material"]').count(), 0, '音频不提供图片全屏入口');
  await audioNode.locator('[data-testid="material-media"]').hover();
  assert.equal(await audioNode.locator('[data-testid="material-actions"] button, [data-testid="material-actions"] a').count(), 2, '音频悬停操作条应包含替换、下载');
  const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', 'assets.png');
  await page.screenshot({ path: screenshot });
  return { screenshot, metrics, materialActions: true, audioWidth: true };
}

async function fillPrompt(page, nodeId, text) {
  const selector = `.react-flow__node[data-id="${nodeId}"] [data-testid="generation-prompt"]`;
  await page.fill(selector, text);
  await page.locator(selector).blur();
}

async function fillTextPrompt(page, nodeId, text) {
  const selector = `.react-flow__node[data-id="${nodeId}"] [data-testid="prompt-text"]`;
  await page.fill(selector, text);
  await page.locator(selector).blur();
}

async function nodeAttribute(page, nodeId, attribute) {
  const locator = page.locator(`.react-flow__node[data-id="${nodeId}"] [${attribute}]`).first();
  // 不等待：元素不存在时要立刻返回 null（调用方先用 waitForSelector 等结果出现）
  if (await locator.count() === 0) return null;
  return locator.getAttribute(attribute);
}

async function surfaceBox(page) {
  const box = await page.locator('[data-testid="canvas-surface"]').boundingBox();
  assert.ok(box, '找不到画布区域');
  return box;
}

function mockedCanvasTasks({ count, canvasId, nodeId }) {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const failed = number % 3 === 0;
    const longError = '上游返回失败：参考图处理超时，请检查尺寸、格式与网络后重试。'
      + '\n第二行保留换行，用来确认长错误在有限高度内可读。';
    return {
      id: `mock-task-${number}`,
      runId: `mock-run-${number}`,
      canvasId,
      canvasName: '任务面板滚动隔离',
      nodeId,
      mediaKind: number % 2 === 0 ? 'video' : 'image',
      phase: failed ? 'failed' : 'succeeded',
      submissionState: 'accepted',
      slotHeld: false,
      outputAssetId: null,
      errorCode: failed ? 'mock_failure' : null,
      errorMessage: failed ? longError : null,
      cancelRequestedAt: null,
      variantIndex: 0,
      createdAt: new Date(Date.UTC(2026, 11, 15, 8, 0, number)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 15, 8, 1, number)).toISOString(),
    };
  });
}

async function readCanvasLayout(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!(element instanceof Element)) return null;
      const box = element.getBoundingClientRect();
      return {
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        left: box.left,
        width: box.width,
        height: box.height,
      };
    };
    const metrics = (element) => {
      if (!(element instanceof Element)) return null;
      const style = getComputedStyle(element);
      return {
        tag: element.tagName.toLowerCase(),
        testId: element.getAttribute('data-testid'),
        className: typeof element.className === 'string' ? element.className : '',
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowY: style.overflowY,
        overflowX: style.overflowX,
        minHeight: style.minHeight,
        height: style.height,
        display: style.display,
        flex: style.flex,
      };
    };
    const editor = document.querySelector('[data-testid="canvas-editor"]');
    const toolbar = editor?.querySelector('.sc-canvas-toolbar') ?? null;
    const surface = document.querySelector('[data-testid="canvas-surface"]');
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    const scrollingElement = document.scrollingElement;
    const ancestors = [];
    let current = editor?.parentElement ?? null;
    while (current && current !== document.documentElement && ancestors.length < 12) {
      ancestors.push(metrics(current));
      current = current.parentElement;
    }
    return {
      page: {
        clientHeight: scrollingElement?.clientHeight ?? 0,
        scrollHeight: scrollingElement?.scrollHeight ?? 0,
        clientWidth: scrollingElement?.clientWidth ?? 0,
        scrollWidth: scrollingElement?.scrollWidth ?? 0,
        scrollTop: scrollingElement?.scrollTop ?? 0,
        scrollLeft: scrollingElement?.scrollLeft ?? 0,
        innerHeight: window.innerHeight,
        innerWidth: window.innerWidth,
      },
      toolbar: rect(toolbar),
      editor: rect(editor),
      surface: rect(surface),
      drawer: rect(drawer),
      drawerMetrics: metrics(drawer),
      ancestors,
    };
  });
}

async function waitForMockedTaskRows(page, count) {
  await page.waitForFunction((expected) => (
    document.querySelectorAll('[data-testid="task-drawer"] .sc-canvas-task-row').length === expected
  ), count, { timeout: 15_000 });
}

async function setTaskDrawerOpen(page, open) {
  const currentlyOpen = await page.locator('[data-testid="task-drawer"]').count() > 0;
  if (currentlyOpen === open) return;
  await page.getByTestId('toggle-tasks').click();
  if (open) await page.getByTestId('task-drawer').waitFor();
  else await page.getByTestId('task-drawer').waitFor({ state: 'detached' });
}

async function assertNoPageOverflow(layout, label) {
  assert.ok(layout.page.scrollHeight <= layout.page.clientHeight + 1,
    `${label} 整页不得纵向溢出：${JSON.stringify({ page: layout.page, ancestors: layout.ancestors })}`);
  assert.ok(layout.page.scrollWidth <= layout.page.clientWidth + 1,
    `${label} 整页不得横向溢出：scrollWidth=${layout.page.scrollWidth} clientWidth=${layout.page.clientWidth}`);
  assert.equal(layout.page.scrollTop, 0, `${label} 整页滚动位置应保持在顶部`);
  assert.ok(layout.toolbar, `${label} 找不到编辑器工具栏`);
  assert.ok(layout.toolbar.top >= -1 && layout.toolbar.bottom <= layout.page.clientHeight + 1,
    `${label} 工具栏必须在窗口内`);
  assert.ok(layout.editor, `${label} 找不到画布编辑器`);
  assert.ok(layout.editor.bottom <= layout.page.clientHeight + 1,
    `${label} 编辑器底边必须留在窗口内：${JSON.stringify({ editor: layout.editor, page: layout.page })}`);
}

async function canvasTaskDrawerRegression(page) {
  const canvasId = await createCanvas(page, '任务面板滚动隔离回归');
  const nodeId = await addNode(page, 'prompt');
  const viewportBefore = await readViewportTransform(page);
  const tasks = { count: 0 };
  const taskRoute = '**/api/canvas/tasks*';
  await page.route(taskRoute, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tasks: mockedCanvasTasks({ count: tasks.count, canvasId, nodeId }),
      }),
    });
  });
  try {
    await setTaskDrawerOpen(page, true);
    await waitForMockedTaskRows(page, 0);
    const empty = await readCanvasLayout(page);
    assertNoPageOverflow(empty, '空列表');

    await setTaskDrawerOpen(page, false);
    tasks.count = 2;
    await setTaskDrawerOpen(page, true);
    await waitForMockedTaskRows(page, 2);
    const short = await readCanvasLayout(page);
    assertNoPageOverflow(short, '短列表');
    assert.ok(short.drawerMetrics && short.drawerMetrics.scrollHeight <= short.drawerMetrics.clientHeight + 1,
      `短列表不应让任务面板自身产生滚动：${JSON.stringify(short.drawerMetrics)}`);
    const shortDrawerBox = await page.getByTestId('task-drawer').boundingBox();
    assert.ok(shortDrawerBox, '找不到任务面板');
    await page.mouse.move(shortDrawerBox.x + shortDrawerBox.width / 2, shortDrawerBox.y + shortDrawerBox.height / 2);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const shortAfterWheel = await readCanvasLayout(page);
    assertNoPageOverflow(shortAfterWheel, '短列表滚轮后');
    assertViewportClose(await readViewportTransform(page), viewportBefore, '短列表滚动不得传给画布');

    tasks.count = 50;
    await waitForMockedTaskRows(page, 50);
    const long = await readCanvasLayout(page);
    assertNoPageOverflow(long, '长列表');
    assert.ok(long.drawerMetrics && long.drawerMetrics.scrollHeight > long.drawerMetrics.clientHeight,
      `长列表必须由任务面板内部滚动：${JSON.stringify(long.drawerMetrics)}`);
    assert.ok(Math.abs(long.toolbar.top - short.toolbar.top) <= 1,
      `2 条变 50 条不得移动工具栏：short=${short.toolbar.top} long=${long.toolbar.top}`);
    assert.ok(Math.abs(long.surface.height - short.surface.height) <= 1,
      `2 条变 50 条不得改变画布高度：short=${short.surface.height} long=${long.surface.height}`);

    const longDrawerBox = await page.getByTestId('task-drawer').boundingBox();
    assert.ok(longDrawerBox, '找不到长列表任务面板');
    await page.mouse.move(longDrawerBox.x + longDrawerBox.width / 2, longDrawerBox.y + longDrawerBox.height / 2);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await page.mouse.wheel(0, 700);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(200);
    const atBottom = await readCanvasLayout(page);
    assert.ok(atBottom.drawerMetrics.scrollTop > 0, '滚轮必须改变任务面板 scrollTop');
    assert.ok(atBottom.drawerMetrics.scrollTop + atBottom.drawerMetrics.clientHeight
      >= atBottom.drawerMetrics.scrollHeight - 1, '滚轮必须能到达任务列表底部');
    assert.equal(atBottom.page.scrollTop, 0, '滚到任务列表底部后不得带动整页');
    assertViewportClose(await readViewportTransform(page), viewportBefore, '任务面板滚动不得平移画布');
    assert.equal(await page.getByTestId('task-logs-mock-task-50').isVisible(), true, '最后一条「查看日志」必须可见');

    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(200);
    const afterBoundary = await readCanvasLayout(page);
    assert.equal(afterBoundary.page.scrollTop, 0, '任务列表到底后继续滚不得带动整页');
    assertViewportClose(await readViewportTransform(page), viewportBefore, '任务列表到底后不得平移画布');

    for (let attempt = 0; attempt < 20; attempt += 1) {
      await page.mouse.wheel(0, -700);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(200);
    const atTop = await readCanvasLayout(page);
    assert.ok(atTop.drawerMetrics.scrollTop <= 1, '滚轮必须能回到任务列表顶部');
    assert.equal(atTop.page.scrollTop, 0, '滚回任务列表顶部不得带动整页');
    assertViewportClose(await readViewportTransform(page), viewportBefore, '任务面板回滚不得平移画布');
    assert.equal(await page.getByTestId('task-mock-task-1').isVisible(), true, '首条任务必须可见');

    const viewportAtTop = await readViewportTransform(page);
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.waitForTimeout(250);
    const narrow = await readCanvasLayout(page);
    assertNoPageOverflow(narrow, '1024×720 长列表');
    assert.ok(narrow.drawerMetrics.scrollHeight > narrow.drawerMetrics.clientHeight,
      '1024×720 下任务面板仍应独立滚动');
    assert.equal(await page.getByTestId('fixture-banner').isVisible(), true, '运行提示条必须可见');
    assertViewportClose(await readViewportTransform(page), viewportAtTop, '窗口缩放不得自动适配画布');

    await page.setViewportSize({ width: 900, height: 640 });
    await page.waitForTimeout(250);
    const wrapped = await readCanvasLayout(page);
    assertNoPageOverflow(wrapped, '900×640 工具栏换行');
    assert.ok(wrapped.toolbar.height > long.toolbar.height,
      `窄窗口工具栏应换行增高：normal=${long.toolbar.height} wrapped=${wrapped.toolbar.height}`);
    assertViewportClose(await readViewportTransform(page), viewportAtTop, '工具栏换行不得移动画布视口');

    await setTaskDrawerOpen(page, false);
    const closed = await readCanvasLayout(page);
    assertNoPageOverflow(closed, '关闭面板');
    assert.ok(Math.abs(closed.toolbar.top - short.toolbar.top) <= 1, '关闭面板不得移动工具栏');
    assertViewportClose(await readViewportTransform(page), viewportBefore, '关闭任务面板不得重置视口');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/canvas`);
    await page.waitForSelector('[data-testid="canvas-list"]');
    const regularPage = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.dataset.test = 'scroll-probe';
      probe.style.height = '2400px';
      document.body.appendChild(probe);
      window.scrollTo(0, 500);
      const scrollingElement = document.scrollingElement;
      const bodyStyle = getComputedStyle(document.body);
      return {
        editorCount: document.querySelectorAll('[data-testid="canvas-editor"]').length,
        bodyOverflowY: bodyStyle.overflowY,
        bodyHeight: bodyStyle.height,
        clientHeight: scrollingElement?.clientHeight ?? 0,
        scrollHeight: scrollingElement?.scrollHeight ?? 0,
        scrollTop: scrollingElement?.scrollTop ?? 0,
      };
    });
    assert.equal(regularPage.editorCount, 0, '离开编辑器后不应残留可见画布');
    assert.notEqual(regularPage.bodyOverflowY, 'hidden', '普通页面不得继承画布锁滚动');
    assert.ok(regularPage.scrollHeight > regularPage.clientHeight, '普通长页面必须能纵向滚动');
    assert.ok(regularPage.scrollTop > 0, '普通长页面滚动位置必须实际改变');

    await page.goto(`${baseUrl}/canvas/${canvasId}`);
    await page.waitForSelector('[data-testid="canvas-editor"]');
    const returned = await readCanvasLayout(page);
    assertNoPageOverflow(returned, '返回编辑器');
    await setTaskDrawerOpen(page, true);
    await waitForMockedTaskRows(page, 50);
    const returnedWithDrawer = await readCanvasLayout(page);
    assertNoPageOverflow(returnedWithDrawer, '返回编辑器并打开任务');
    assert.equal(returnedWithDrawer.page.scrollTop, 0, '返回编辑器后页面应保持在顶部');
    await setTaskDrawerOpen(page, false);

    return {
      empty,
      short,
      long,
      atBottom,
      afterBoundary,
      atTop,
      narrow,
      wrapped,
      closed,
      regularPage,
      returnedWithDrawer,
    };
  } finally {
    await page.unroute(taskRoute);
  }
}

async function visibleTaskRows(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    if (!(drawer instanceof HTMLElement)) return [];
    const drawerBox = drawer.getBoundingClientRect();
    return [...drawer.querySelectorAll('.sc-canvas-task-row')]
      .map((row) => {
        const box = row.getBoundingClientRect();
        const button = row.querySelector('[data-testid^="task-mock-task-"]');
        return {
          id: button?.getAttribute('data-testid')?.replace(/^task-/, '') ?? '',
          top: box.top,
          bottom: box.bottom,
          visible: box.top >= drawerBox.top && box.bottom <= drawerBox.bottom,
        };
      })
      .filter((row) => row.visible && row.id);
  });
}

async function taskRowTop(page, taskId) {
  return page.evaluate((id) => {
    const row = document.querySelector(`[data-testid="task-${id}"]`)?.closest('.sc-canvas-task-row');
    return row ? row.getBoundingClientRect().top : null;
  }, taskId);
}

async function findBlankCanvasPoint(page) {
  return page.evaluate(() => {
    const surface = document.querySelector('[data-testid="canvas-surface"]');
    if (!(surface instanceof HTMLElement)) throw new Error('找不到画布区域');
    const box = surface.getBoundingClientRect();
    const fractionsX = [0.08, 0.16, 0.24, 0.32, 0.4, 0.5, 0.6, 0.7];
    const fractionsY = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85];
    for (const fractionY of fractionsY) {
      for (const fractionX of fractionsX) {
        const x = box.left + box.width * fractionX;
        const y = box.top + box.height * fractionY;
        const element = document.elementFromPoint(x, y);
        if (!(element instanceof Element)) continue;
        if (!element.closest('[data-testid="canvas-surface"]')) continue;
        if (element.closest('.react-flow__node, .react-flow__edge, .react-flow__minimap, .react-flow__controls,'
          + ' .react-flow__panel, [data-testid="task-drawer"], [role="dialog"], button, a, input, textarea, select')) {
          continue;
        }
        return { x, y };
      }
    }
    throw new Error('找不到无遮挡的画布空白点');
  });
}

async function middleDragCanvas(page, point) {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(point.x + 140, point.y + 90, { steps: 10 });
  await page.mouse.up({ button: 'middle' });
  await page.waitForTimeout(250);
}

async function canvasTaskInteractionRegression(page) {
  const canvasId = await createCanvas(page, '任务面板交互回归');
  const nodeId = await addNode(page, 'prompt');
  let taskList = mockedCanvasTasks({ count: 50, canvasId, nodeId });
  taskList[taskList.length - 2].outputAssetId = 'mock-task-thumb';
  const taskState = { requests: 0 };
  const taskRoute = '**/api/canvas/tasks*';
  const logsRoute = '**/api/canvas/*/logs*';
  const assetRoute = '**/api/canvas/assets/mock-task-thumb*';
  const thumbnail = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pNwUYQAAAAASUVORK5CYII=',
    'base64',
  );
  await page.route(taskRoute, async (route) => {
    taskState.requests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tasks: taskList }),
    });
  });
  await page.route(logsRoute, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  await page.route(assetRoute, async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: thumbnail });
  });
  try {
    const surface = await surfaceBox(page);
    await page.mouse.move(surface.x + surface.width / 2, surface.y + surface.height / 2);
    await page.mouse.wheel(100, 80);
    await page.keyboard.down('Control');
    try {
      await page.mouse.wheel(0, 60);
    } finally {
      await page.keyboard.up('Control');
    }
    await page.waitForTimeout(300);

    await setTaskDrawerOpen(page, true);
    await waitForMockedTaskRows(page, 50);
    const drawerBox = await page.getByTestId('task-drawer').boundingBox();
    assert.ok(drawerBox, '找不到任务面板');
    await page.mouse.move(drawerBox.x + drawerBox.width / 2, drawerBox.y + drawerBox.height / 2);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await page.mouse.wheel(0, 700);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(150);
    const midLayout = await readCanvasLayout(page);
    assert.ok(midLayout.drawerMetrics.scrollTop > 0, '任务列表应滚到中段');
    const readingRows = await visibleTaskRows(page);
    assert.ok(readingRows.length >= 4, `中段应有多条可读任务：${JSON.stringify(readingRows)}`);
    const readingTask = readingRows[Math.max(0, readingRows.length - 2)];
    const readingTop = await taskRowTop(page, readingTask.id);
    assert.ok(readingTop !== null, '找不到阅读任务的行位置');

    const beforeMiddle = await readViewportTransform(page);
    const beforeMiddleLayout = await readCanvasLayout(page);
    const blank = await findBlankCanvasPoint(page);
    await middleDragCanvas(page, blank);
    const afterMiddle = await readViewportTransform(page);
    const afterMiddleLayout = await readCanvasLayout(page);
    assert.ok(afterMiddle.x - beforeMiddle.x > 20 && afterMiddle.y - beforeMiddle.y > 20,
      `中键斜拖应让 x、y 沿拖动方向移动：before=${JSON.stringify(beforeMiddle)} after=${JSON.stringify(afterMiddle)}`);
    assert.ok(Math.abs(afterMiddle.zoom - beforeMiddle.zoom) < 0.01, '中键平移不得改变缩放');
    assert.equal(afterMiddleLayout.page.scrollTop, beforeMiddleLayout.page.scrollTop, '中键平移不得滚动整页');
    assert.ok(Math.abs(afterMiddleLayout.drawerMetrics.scrollTop - beforeMiddleLayout.drawerMetrics.scrollTop) <= 1,
      '中键平移不得滚动任务面板');
    assert.ok(Math.abs(afterMiddleLayout.toolbar.top - beforeMiddleLayout.toolbar.top) <= 1,
      '中键平移不得移动工具栏');

    await page.mouse.move(blank.x + 260, blank.y + 180);
    await page.waitForTimeout(250);
    assertViewportClose(await readViewportTransform(page), afterMiddle, '松开中键后移动指针不得继续平移');

    const sameListRequests = taskState.requests;
    taskList = taskList.map((task) => ({ ...task }));
    await waitUntil(() => taskState.requests > sameListRequests, 6_000, 50, '等待同一批任务轮询');
    await page.waitForTimeout(120);
    let stableLayout = await readCanvasLayout(page);
    assert.ok(Math.abs(stableLayout.drawerMetrics.scrollTop - afterMiddleLayout.drawerMetrics.scrollTop) <= 1,
      '同一批任务轮询不得重置任务面板');
    assert.ok(Math.abs((await taskRowTop(page, readingTask.id)) - readingTop) <= 1,
      '同一批任务轮询不得移动当前阅读任务');

    const statusRequests = taskState.requests;
    taskList = taskList.map((task) => task.id === readingTask.id
      ? { ...task, phase: 'polling', errorMessage: null, updatedAt: new Date().toISOString() }
      : task);
    await waitUntil(() => taskState.requests > statusRequests, 6_000, 50, '等待任务状态轮询');
    await page.waitForTimeout(120);
    stableLayout = await readCanvasLayout(page);
    assert.ok(Math.abs(stableLayout.drawerMetrics.scrollTop - afterMiddleLayout.drawerMetrics.scrollTop) <= 1,
      '任务状态更新不得重置任务面板');
    assert.equal(
      await page.getByTestId(`task-${readingTask.id}`).evaluate((element) => (
        element.closest('.sc-canvas-task-row')?.getAttribute('data-task-phase') ?? null
      )),
      'polling',
    );

    const insertRequests = taskState.requests;
    const topBeforeInsert = await taskRowTop(page, readingTask.id);
    const inserted = {
      ...mockedCanvasTasks({ count: 1, canvasId, nodeId })[0],
      id: 'mock-task-new',
      runId: 'mock-run-new',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    taskList = [inserted, ...taskList.slice(0, -1)];
    await waitUntil(() => taskState.requests > insertRequests, 6_000, 50, '等待顶部插入轮询');
    await page.waitForSelector('[data-testid="task-mock-task-new"]');
    await page.waitForTimeout(120);
    const topAfterInsert = await taskRowTop(page, readingTask.id);
    assert.ok(topAfterInsert !== null, '顶部插入并移除末条后，阅读任务仍应存在');
    assert.ok(Math.abs(topAfterInsert - topBeforeInsert) <= 2,
      `顶部插入应保持阅读任务位置：before=${topBeforeInsert} after=${topAfterInsert}`);

    const beforeClose = await readViewportTransform(page);
    await setTaskDrawerOpen(page, false);
    await page.waitForTimeout(200);
    assertViewportClose(await readViewportTransform(page), beforeClose, '关闭任务面板不得重置视口');
    await page.mouse.move(blank.x, blank.y);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(blank.x - 120, blank.y - 70, { steps: 10 });
    await page.mouse.up({ button: 'middle' });
    await page.waitForTimeout(250);
    const afterClosedPan = await readViewportTransform(page);
    assert.ok(afterClosedPan.x - beforeClose.x < -20 && afterClosedPan.y - beforeClose.y < -20,
      `关闭面板后中键仍应平移：before=${JSON.stringify(beforeClose)} after=${JSON.stringify(afterClosedPan)}`);
    await setTaskDrawerOpen(page, true);
    await waitForMockedTaskRows(page, 50);
    assertViewportClose(await readViewportTransform(page), afterClosedPan, '重新打开任务面板不得重置视口');

    const beforeLocate = await readViewportTransform(page);
    await page.getByTestId(`task-${readingTask.id}`).scrollIntoViewIfNeeded();
    await page.getByTestId(`task-${readingTask.id}`).click();
    await page.waitForTimeout(450);
    const afterLocate = await readViewportTransform(page);
    assert.notDeepEqual(afterLocate, beforeLocate, '点击当前画布任务应主动定位节点');

    const bottomDrawerBox = await page.getByTestId('task-drawer').boundingBox();
    assert.ok(bottomDrawerBox, '定位后找不到任务面板');
    await page.mouse.move(
      bottomDrawerBox.x + bottomDrawerBox.width / 2,
      bottomDrawerBox.y + bottomDrawerBox.height / 2,
    );
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await page.mouse.wheel(0, 700);
      await page.waitForTimeout(40);
    }
    await page.getByTestId('task-thumb-mock-task-49').click();
    const preview = page.getByTestId('task-lightbox');
    await preview.waitFor();
    await preview.getByRole('button', { name: '关闭全屏预览' }).click();
    await preview.waitFor({ state: 'detached' });
    await page.getByTestId('task-logs-mock-task-49').click();
    const logs = page.getByRole('dialog', { name: '运行日志' });
    await logs.waitFor();
    await logs.getByRole('button', { name: '关闭', exact: true }).click();
    await logs.waitFor({ state: 'detached' });

    return {
      middleDrag: {
        before: beforeMiddle,
        after: afterMiddle,
        pageScrollTop: afterMiddleLayout.page.scrollTop,
        drawerScrollTop: afterMiddleLayout.drawerMetrics.scrollTop,
      },
      readingTask: readingTask.id,
      topInsertShift: Math.abs(topAfterInsert - topBeforeInsert),
      closedPanelMiddleDrag: {
        before: beforeClose,
        after: afterClosedPan,
      },
      locateChangedViewport: true,
      taskPreviewAndLogs: true,
    };
  } finally {
    await page.unroute(taskRoute);
    await page.unroute(logsRoute);
    await page.unroute(assetRoute);
  }
}

async function readViewportTransform(page) {
  const style = await page.locator('.react-flow__viewport').getAttribute('style');
  assert.ok(style, '找不到 React Flow 视口样式');
  const match = style.match(/translate\(([-+\d.]+)px,\s*([-+\d.]+)px\)\s*scale\(([-+\d.]+)\)/);
  assert.ok(match, `无法解析视口变换：${style}`);
  return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
}

function assertViewportClose(actual, expected, message) {
  assert.ok(Math.abs(actual.x - expected.x) < 1, `${message} x=${actual.x} expected=${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < 1, `${message} y=${actual.y} expected=${expected.y}`);
  assert.ok(Math.abs(actual.zoom - expected.zoom) < 0.01, `${message} zoom=${actual.zoom} expected=${expected.zoom}`);
}

async function dropFileOnCanvas(page, filePath, fileName, point) {
  const dataTransfer = await page.evaluateHandle(async ({ base64, name }) => {
    const response = await fetch(`data:image/png;base64,${base64}`);
    const blob = await response.blob();
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], name, { type: 'image/png' }));
    return transfer;
  }, { base64: fs.readFileSync(filePath).toString('base64'), name: fileName });
  const box = await surfaceBox(page);
  await page.dispatchEvent('[data-testid="canvas-surface"]', 'drop', {
    dataTransfer,
    clientX: box.x + (point?.x ?? 60),
    clientY: box.y + (point?.y ?? 60),
  });
  await page.waitForTimeout(400);
}

/**
 * 用真实 PATCH 接口给节点设定固定坐标后刷新页面。
 * 直接依赖界面拖拽做布局会让「谁盖在谁上面」变得不确定，拖拽本身另有独立用例。
 */
async function applyLayout(page, positions) {
  // 先把客户端未落盘的编辑保存掉，否则会按旧图重写并丢掉刚才的修改
  await waitSaved(page);
  const canvasId = new URL(page.url()).pathname.split('/').pop();
  const result = await page.evaluate(async ({ id, layout }) => {
    const current = await (await fetch(`/api/canvas/${id}`)).json();
    const graph = current.canvas.graph;
    const missing = Object.keys(layout).filter((id) => !graph.nodes.some((node) => node.id === id));
    if (missing.length > 0) return { status: 0, body: { error: 'layout_nodes_missing', missing } };
    graph.nodes = graph.nodes.map((node) => (layout[node.id] ? { ...node, position: layout[node.id] } : node));
    const response = await fetch(`/api/canvas/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedGraphRevision: current.canvas.graphRevision, graph }),
    });
    return { status: response.status, body: await response.json() };
  }, { id: canvasId, layout: positions });
  assert.equal(result.status, 200, `布局保存失败：${JSON.stringify(result.body)}`);
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count,
    Object.keys(positions).length);
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(300);
}

async function nodeBox(page, nodeId) {
  const box = await page.locator(`.react-flow__node[data-id="${nodeId}"]`).first().boundingBox();
  assert.ok(box, `找不到节点 ${nodeId}`);
  return box;
}

/** 节点在画布坐标系里的位置（与缩放无关，直接反映保存的编辑定义）。 */
async function nodePosition(page, nodeId) {
  const value = await page.locator(`.react-flow__node[data-id="${nodeId}"] [data-node-position]`).first()
    .getAttribute('data-node-position');
  assert.ok(value, `找不到节点 ${nodeId} 的位置`);
  return value;
}

/** 按拖拽把手把节点移到指定位置（画布区域内的相对坐标）。 */
async function moveNode(page, nodeId, point) {
  const box = await surfaceBox(page);
  const handle = await page.locator(`.react-flow__node[data-id="${nodeId}"] [data-testid="node-drag-handle"]`).first().boundingBox();
  assert.ok(handle, `找不到 ${nodeId} 的拖拽把手`);
  const nodeBox = await page.locator(`.react-flow__node[data-id="${nodeId}"]`).first().boundingBox();
  assert.ok(nodeBox);
  assert.ok(
    handle.y > box.y && handle.y + handle.height < box.y + box.height
    && handle.x > box.x && handle.x + handle.width < box.x + box.width,
    `${nodeId} 的拖拽把手不在画布可视区域内：handle=${JSON.stringify(handle)} surface=${JSON.stringify(box)}`,
  );
  const deltaX = box.x + point.x - nodeBox.x;
  const deltaY = box.y + point.y - nodeBox.y;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + deltaX, handle.y + handle.height / 2 + deltaY, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(250);
}

// --- 用例 -------------------------------------------------------------------

async function interactionSuite(page) {
  // Capability-only fixture for switching to a taller parameter form; never submit a task.
  await page.route('**/api/canvas/models', async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    await route.fulfill({ response, json: { ...value, models: [...value.models, directSeedanceCapability(SEEDANCE_25)] } });
  });
  const assertActionsVisible = async (node) => {
    const bounds = await node.evaluate((element) => {
      const card = element.querySelector('.sc-canvas-node').getBoundingClientRect();
      const wrapper = element.getBoundingClientRect();
      const body = element.querySelector('.sc-canvas-node-body').getBoundingClientRect();
      const action = element.querySelector('[data-testid="run-node"]').getBoundingClientRect();
      return { card: card.toJSON(), wrapper: wrapper.toJSON(), body: body.toJSON(), action: action.toJSON() };
    });
    for (const area of [bounds.card, bounds.wrapper, bounds.body]) {
      assert.ok(bounds.action.top >= area.top && bounds.action.bottom <= area.bottom + 1,
        `缩小后生成按钮必须直接可见，不能依赖滚动：${JSON.stringify(bounds)}`);
    }
  };

  await createCanvas(page, '生成规格底栏');
  const specNodeId = await addNode(page, 'video-generation');
  await selectModel(page, specNodeId, 'external-jimeng-seedance-2-5');
  await page.selectOption(`.react-flow__node[data-id="${specNodeId}"] [data-testid="mode-select"]`, 'text-to-video');
  const specNode = page.locator(`.react-flow__node[data-id="${specNodeId}"]`);
  assert.equal(await specNode.locator('.sc-canvas-generation-footer-row').count(), 2, '生成节点底栏必须固定两排');
  assert.equal(await specNode.locator('[data-testid="run-branch"]').count(), 0, '卡片不得再显示运行分支按钮');
  assert.equal(await specNode.getByRole('button', { name: '运行分支', exact: true }).count(), 0);
  const evidenceDot = specNode.locator('[data-testid="capability-evidence"]');
  assert.equal((await evidenceDot.textContent())?.trim(), '', '能力说明不得常驻占一行文字');
  assert.match(String(await evidenceDot.getAttribute('title')), /能力状态：.+官方教程/);
  assert.ok((await evidenceDot.boundingBox()).width <= 12, '能力证据必须收敛为小状态点');

  let popover = await openSpecPanel(page, specNodeId);
  const firstPopoverBox = await popover.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(firstPopoverBox && viewport);
  assert.ok(firstPopoverBox.x >= 0 && firstPopoverBox.y >= 0
    && firstPopoverBox.x + firstPopoverBox.width <= viewport.width
    && firstPopoverBox.y + firstPopoverBox.height <= viewport.height,
  `规格面板必须完整落在视口内：${JSON.stringify({ firstPopoverBox, viewport })}`);

  const durationSlider = popover.locator('[data-testid="duration-slider"]');
  assert.equal(await durationSlider.getAttribute('step'), '1');
  assert.equal(await popover.locator('[data-testid="duration-control"]').getByText('自动', { exact: true }).count(), 0,
    '时长控件不得再出现自动选项');
  const initialDuration = await durationSlider.inputValue();
  const historyBefore = String(await page.locator('[data-testid="undo"]').getAttribute('data-history')).split('/').map(Number);
  const sliderBox = await durationSlider.boundingBox();
  assert.ok(sliderBox);
  await page.mouse.move(sliderBox.x + sliderBox.width * 0.2, sliderBox.y + sliderBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sliderBox.x + sliderBox.width * 0.65, sliderBox.y + sliderBox.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(
    ({ before }) => {
      const raw = document.querySelector('[data-testid="undo"]')?.getAttribute('data-history');
      const steps = String(raw ?? '').split('/').map(Number);
      return steps[0] === before + 1;
    },
    { before: historyBefore[0] },
  );
  assert.notEqual(await durationSlider.inputValue(), initialDuration, '拖动滑块必须实时改变时长');
  assert.equal(await popover.isVisible(), true, '内部拖动不得关闭规格面板');
  await closeSpecPanel(page);
  await page.click('[data-testid="undo"]');
  popover = await openSpecPanel(page, specNodeId);
  assert.equal(await popover.locator('[data-testid="duration-slider"]').inputValue(), initialDuration,
    '一次撤销必须恢复整段滑块拖动');

  await specClick(page, specNodeId, 'ratio-option-3:4');
  await specClick(page, specNodeId, 'resolution-option-720p');
  await specClick(page, specNodeId, 'audio-disabled');
  assert.equal(await popover.isVisible(), true, '连续切换参数不得关闭规格面板');
  assert.equal(await popover.locator('[data-testid="audio-disabled"]').getAttribute('aria-pressed'), 'true');
  await specClick(page, specNodeId, 'audio-enabled');
  await specClick(page, specNodeId, 'draft-stage-toggle');
  assert.equal(await popover.locator('[data-testid="resolution-option-480p"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await popover.locator('[data-testid="resolution-option-480p"]').isDisabled(), true);
  assert.match(await specNode.locator('[data-testid="spec-summary"]').textContent(), /样片·480P/);
  await specClick(page, specNodeId, 'draft-stage-toggle');
  assert.equal(await popover.locator('[data-testid="resolution-option-720p"]').getAttribute('aria-pressed'), 'true');
  await specClick(page, specNodeId, 'advanced-watermark');
  assert.equal(await popover.isVisible(), true, '高级开关也不得关闭规格面板');

  const surface = await surfaceBox(page);
  await page.mouse.move(surface.x + 8, surface.y + 8);
  await page.mouse.wheel(0, 60);
  await page.waitForTimeout(250);
  assert.equal(await popover.isVisible(), true, '画布平移时规格面板必须保持打开');
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, 40);
  } finally {
    await page.keyboard.up('Control');
  }
  await page.waitForTimeout(250);
  assert.equal(await popover.isVisible(), true, '画布缩放时规格面板必须保持打开');
  const pannedBox = await popover.boundingBox();
  assert.ok(pannedBox && pannedBox.x >= 0 && pannedBox.y >= 0
    && pannedBox.x + pannedBox.width <= viewport.width
    && pannedBox.y + pannedBox.height <= viewport.height,
  `平移缩放后规格面板仍须完整可见：${JSON.stringify({ pannedBox, viewport })}`);

  await specNode.locator('[data-testid="spec-summary"]').evaluate((button) => button.click());
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="spec-popover"]`)?.matches(':popover-open') === false,
    specNodeId,
  );
  await openSpecPanel(page, specNodeId);
  await page.mouse.click(2, 2);
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="spec-summary"]`)?.getAttribute('aria-expanded') === 'false',
    specNodeId,
  );
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="spec-popover"]`)?.matches(':popover-open') === false,
    specNodeId,
  );
  await selectNode(page, specNodeId);
  popover = await openSpecPanel(page, specNodeId);
  const ratioButton = popover.getByRole('button', { name: '比例 16:9', exact: true });
  await ratioButton.click();
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true,
    '真实鼠标点击后应覆盖全局 blur 令焦点回到 body 的路径');
  const historyAfterClick = await page.getByTestId('undo').getAttribute('data-history');
  await page.keyboard.press('ControlOrMeta+z');
  assert.equal(await page.getByTestId('undo').getAttribute('data-history'), historyAfterClick,
    '面板打开且按钮失焦时，撤销不得操作画布');
  assert.equal(await ratioButton.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Backspace');
  assert.equal(await specNode.count(), 1, '按钮失焦时 Backspace 不得删除已选节点');

  await ratioButton.press('Delete');
  assert.equal(await popover.isVisible(), true, '按钮聚焦时 Delete 不得删除节点');
  const secondsBeforeKey = Number(await durationSlider.inputValue());
  await durationSlider.press('ArrowRight');
  assert.equal(Number(await durationSlider.inputValue()), secondsBeforeKey + 1);
  assert.match(await specNode.getByTestId('spec-summary').innerText(), new RegExp(`\\b${secondsBeforeKey + 1}s\\b`),
    '滑块方向键应按原生步进调节并提交时长');
  await page.keyboard.press('Escape');
  await page.waitForSelector(`.react-flow__node[data-id="${specNodeId}"] [data-testid="spec-popover"]`, { state: 'hidden' });
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="spec-popover"]`)?.matches(':popover-open') === false,
    specNodeId,
  );

  // 焦点回到画布后，验证关闭面板已解除快捷键隔离。
  await specNode.focus();
  await page.keyboard.press('Delete');
  await specNode.waitFor({ state: 'detached' });

  const results = [];
  const readNodeSize = (node) => node.evaluate((element) => ({ width: element.offsetWidth, height: element.offsetHeight }));
  for (const kind of ['prompt', 'image-generation', 'video-generation']) {
    const canvasId = await createCanvas(page, `系统尺寸-${kind}`);
    const id = await addNode(page, kind);
    const node = page.locator(`.react-flow__node[data-id="${id}"]`);
    if (kind !== 'prompt') await selectModel(page, id, kind === 'image-generation' ? 'fixture-image-edit' : 'fixture-video');
    await page.click('[data-testid="fit-view"]');
    await page.waitForTimeout(300);
    const input = node.locator('textarea');
    await selectNode(page, id);
    const isPrompt = kind === 'prompt';
    const resizeHandle = node.locator('.react-flow__resize-control');
    const initialSize = await readNodeSize(node);
    assert.equal(await resizeHandle.count(), isPrompt ? 1 : 0, '仅提示词节点显示拖拽手柄');
    assert.equal(initialSize.width, isPrompt ? 380 : 360);
    if (isPrompt) assert.equal(initialSize.height, 260);
    await input.fill(Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行：查看完整提示词内容`).join('\n'));
    await input.blur();
    const textareaLayout = await input.evaluate((element) => {
      const style = getComputedStyle(element);
      const lineHeight = Number.parseFloat(style.lineHeight) || 18;
      const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
      return {
        height: element.clientHeight,
        lineHeight,
        padding,
        overflowY: style.overflowY,
        scrollHeight: element.scrollHeight,
      };
    });
    const eightLineHeight = textareaLayout.lineHeight * 8 + textareaLayout.padding + 2;
    if (isPrompt) {
      assert.ok(textareaLayout.height > eightLineHeight, '提示词节点默认应显示超过 8 行');
    } else {
      assert.ok(textareaLayout.height > textareaLayout.lineHeight * 4, '多行生成提示词必须自动增高');
      assert.ok(textareaLayout.height <= eightLineHeight, `生成提示词高度上限约为 8 行：${JSON.stringify(textareaLayout)}`);
    }
    assert.equal(textareaLayout.overflowY, 'auto', '超过上限后必须在文本框内滚动');
    await input.evaluate((element) => { element.scrollTop = 0; });
    const viewport = await readViewportTransform(page);
    await input.hover();
    await page.mouse.wheel(0, 150);
    await page.waitForTimeout(300);
    assert.ok(await input.evaluate((element) => element.scrollTop > 0), '双指滚动必须滚动文字');
    assertViewportClose(await readViewportTransform(page), viewport, '文字滚动不得缩放或平移画布');
    for (const end of [true, false]) {
      await input.evaluate((element, end) => { element.scrollTop = end ? element.scrollHeight : 0; }, end);
      await page.mouse.wheel(0, end ? 400 : -400);
      await page.waitForTimeout(250);
      assertViewportClose(await readViewportTransform(page), viewport, '滚到文字边界也不得误缩放');
    }
    let customSize;
    if (isPrompt) {
      await selectNode(page, id);
      const positionBefore = await node.locator('[data-node-kind="prompt"]').getAttribute('data-node-position');
      const textBefore = await input.inputValue();
      const historyBefore = Number((await page.getByTestId('undo').getAttribute('data-history')).split('/')[0]);
      const handle = await resizeHandle.boundingBox();
      const card = await node.boundingBox();
      assert.ok(handle && card);
      assert.ok(handle.x + handle.width <= card.x + card.width + 1
        && handle.y + handle.height <= card.y + card.height + 1, '拖拽手柄应位于卡片右下角内侧');
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 126, y + 96, { steps: 10 });
      await page.mouse.up();
      customSize = await readNodeSize(node);
      assert.ok(customSize.width > initialSize.width && customSize.height > initialSize.height, '拖动手柄同时放大节点宽高');
      assert.ok(await input.evaluate((element) => element.clientHeight) > textareaLayout.height, '输入框应填满新增高度');
      assert.equal(await input.inputValue(), textBefore, '调整尺寸须保留提示词内容');
      assert.equal(await node.locator('[data-node-kind="prompt"]').getAttribute('data-node-position'), positionBefore);
      assertViewportClose(await readViewportTransform(page), viewport, '调整节点尺寸不得移动或缩放画布');
      assert.equal(Number((await page.getByTestId('undo').getAttribute('data-history')).split('/')[0]), historyBefore + 1,
        '一次拖动只记录一个撤销步骤');
      await waitSaved(page);
      const resizedGraph = (await (await page.request.get(`${baseUrl}/api/canvas/${canvasId}`)).json()).canvas.graph;
      assert.deepEqual(resizedGraph.nodes.find((candidate) => candidate.id === id).size, customSize, '松手后立即纳入自动保存');
      await page.getByTestId('undo').click();
      assert.deepEqual(await readNodeSize(node), initialSize);
      await page.getByTestId('redo').click();
      assert.deepEqual(await readNodeSize(node), customSize);
    }
    // Trackpad scrolling pans in both axes without changing zoom.
    const surface = await surfaceBox(page);
    const beforePan = await readViewportTransform(page);
    await page.mouse.move(surface.x + 20, surface.y + 20);
    await page.mouse.wheel(80, 120);
    await page.waitForTimeout(300);
    const afterPan = await readViewportTransform(page);
    assert.ok(afterPan.x < beforePan.x && afterPan.y < beforePan.y, '双指滑动应沿横纵两个方向平移');
    assert.equal(afterPan.zoom, beforePan.zoom, '双指滑动不应缩放');
    // Chromium exposes trackpad pinch as a Ctrl-modified wheel event.
    const beforeZoom = await readViewportTransform(page);
    await page.keyboard.down('Control');
    try {
      await page.mouse.wheel(0, 60);
    } finally {
      await page.keyboard.up('Control');
    }
    await page.waitForTimeout(300);
    assert.ok((await readViewportTransform(page)).zoom < beforeZoom.zoom, '双指捏合应继续缩放');
    await page.click('[data-testid="fit-view"]');
    await page.waitForTimeout(300);
    if (kind !== 'prompt') {
      await assertActionsVisible(node);
      if (kind === 'video-generation') {
        await selectModel(page, id, 'external-jimeng-seedance-2-5');
        await page.waitForTimeout(100);
        await assertActionsVisible(node);
      }
    }
    await waitSaved(page);
    const graph = (await (await page.request.get(`${baseUrl}/api/canvas/${canvasId}`)).json()).canvas.graph;
    const saved = graph.nodes.find((candidate) => candidate.id === id);
    assert.deepEqual(saved.size, customSize, '仅手动调整过的提示词节点保存尺寸');
    await page.reload();
    await node.waitFor();
    assert.equal(
      await node.evaluate((element) => element.offsetWidth),
      customSize?.width ?? 360,
      `${kind} 刷新后须恢复宽度`,
    );
    if (customSize) {
      assert.deepEqual(await readNodeSize(node), customSize);
      assert.equal(await input.inputValue(), saved.data.text);
    } else {
      assert.equal(await node.evaluate((element) => element.style.height), '', `${kind} 不得保存固定高度`);
    }
    await selectNode(page, id);
    assert.equal(await resizeHandle.count(), isPrompt ? 1 : 0);
    if (kind !== 'prompt') {
      await node.locator('[data-testid="run-node"]').waitFor();
      const restoredModel = kind === 'video-generation' ? 'external-jimeng-seedance-2-5' : 'fixture-image-edit';
      await node.locator(`[data-testid="model-select"] option[value="${restoredModel}"]`).waitFor({ state: 'attached' });
      await assertActionsVisible(node);
    }
    await page.click('[data-testid="fit-view"]');
    await page.waitForTimeout(350);
    const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', `system-sizing-${kind}.png`);
    await page.screenshot({ path: screenshot });
    results.push({ kind, width: customSize?.width ?? 360, savedSize: saved.size });
  }

  // 历史尺寸仅在提示词节点恢复，素材与生成节点继续使用系统尺寸。
  const portrait = path.join(fixtureDir, 'portrait.png');
  const landscape = path.join(fixtureDir, 'landscape.png');
  fs.writeFileSync(portrait, await sharp({ create: { width: 300, height: 400, channels: 3, background: '#8a6f4e' } }).png().toBuffer());
  fs.writeFileSync(landscape, await sharp({ create: { width: 400, height: 300, channels: 3, background: '#4e6f8a' } }).png().toBuffer());
  const materialCanvasId = await createCanvas(page, '历史尺寸兼容');
  const materialId = await addMaterialWithImage(page, portrait);
  const promptId = await addNode(page, 'prompt');
  const imageId = await addNode(page, 'image-generation');
  const videoId = await addNode(page, 'video-generation');
  await waitSaved(page);
  const current = (await (await page.request.get(`${baseUrl}/api/canvas/${materialCanvasId}`)).json()).canvas;
  for (const node of current.graph.nodes) {
    node.size = node.id === materialId
      ? { width: 320, height: 1100 }
      : { width: 500, height: 820 };
  }
  const patched = await page.request.patch(`${baseUrl}/api/canvas/${materialCanvasId}`, {
    data: { expectedGraphRevision: current.graphRevision, graph: current.graph },
  });
  assert.equal(patched.status(), 200, '服务端必须继续接受历史 size 字段');
  await page.reload();
  const material = page.locator(`.react-flow__node[data-id="${materialId}"]`);
  await material.locator('img').waitFor();
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(350);
  const assertMaterialFits = async () => {
    const metrics = await material.evaluate((node) => {
      const card = node.getBoundingClientRect();
      const media = node.querySelector('[data-testid="material-media"]').getBoundingClientRect();
      const img = node.querySelector('img');
      return {
        gap: (card.bottom - media.bottom) / card.width,
        width: node.offsetWidth,
        mediaHeight: img.clientHeight,
        renderedRatio: img.clientHeight / img.clientWidth,
        mediaRatio: img.naturalHeight / img.naturalWidth,
      };
    });
    assert.ok(metrics.gap < 0.08, `素材按钮下方不应有大块空白：${JSON.stringify(metrics)}`);
    assert.equal(metrics.width, 260, '历史 size.width 必须忽略');
    assert.ok(metrics.mediaHeight <= 320, `历史 size.height 必须忽略：${JSON.stringify(metrics)}`);
    assert.ok(Math.abs(metrics.renderedRatio - metrics.mediaRatio) < 0.02, '素材必须保持原始比例');
  };
  await assertMaterialFits();
  for (const [nodeId, width] of [[materialId, 260], [promptId, 500], [imageId, 360], [videoId, 360]]) {
    await selectNode(page, nodeId);
    const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    assert.equal(await node.evaluate((element) => element.offsetWidth), width);
    assert.equal(await node.locator('.react-flow__resize-control').count(), nodeId === promptId ? 1 : 0);
    if (nodeId === promptId) assert.equal((await readNodeSize(node)).height, 820);
    else assert.ok((await readNodeSize(node)).height < 900, `${nodeId} 不得保留历史高度空白`);
  }
  await material.locator('[data-testid="material-file-input"]').setInputFiles(landscape);
  await page.waitForFunction((id) => {
    const img = document.querySelector(`.react-flow__node[data-id="${id}"] img`);
    return img?.naturalWidth === 400 && img?.naturalHeight === 300;
  }, materialId);
  await assertMaterialFits();
  await moveNode(page, promptId, { x: 760, y: 520 });
  await waitSaved(page);
  const savedGraph = (await (await page.request.get(`${baseUrl}/api/canvas/${materialCanvasId}`)).json()).canvas.graph;
  for (const node of savedGraph.nodes) {
    assert.deepEqual(node.size, node.id === promptId ? { width: 500, height: 820 } : undefined);
  }
  await page.reload();
  await material.locator('img').waitFor();
  await page.waitForFunction((id) => document.querySelector(`.react-flow__node[data-id="${id}"] img`)?.naturalWidth === 400, materialId);
  await assertMaterialFits();
  assert.equal(runPosts.length, 0, '交互操作不得提交生成请求');
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(350);
  const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', 'interaction.png');
  await page.screenshot({ path: screenshot });
  await page.unroute('**/api/canvas/models');
  return {
    results,
    scrollIsolated: true,
    edgeScrollIsolated: true,
    promptResizes: true,
    onlyPromptHasResizeControl: true,
    legacySizeCompatible: true,
    screenshot,
  };
}

async function seedanceSuite(page) {
  const providerDb = new Database(':memory:');
  providerDb.exec(`CREATE TABLE providers (id TEXT, name TEXT, model TEXT, type TEXT, baseUrl TEXT, apiKey TEXT, enabled INTEGER);
    CREATE TABLE video_providers (id TEXT, name TEXT, defaultModel TEXT, type TEXT, baseUrl TEXT, apiKey TEXT, enabled INTEGER);`);
  for (const model of ['image2-medium', 'qiniuyun/gpt-image-2-medium', 'doubao-seedream-5-0-pro-image', 'nano-banana-3.0', 'nano-banana-3.1']) {
    providerDb.prepare(`INSERT INTO providers VALUES (?, ?, ?, 'gateway-task-image', 'http://127.0.0.1:1', 'test-key', 1)`).run(model, model, model);
  }
  for (const model of ['doubao-seedance-2-0-260128', 'doubao-seedance-2-5-260628', 'doubao-seedance-2-0-fast-260128']) {
    providerDb.prepare(`INSERT INTO video_providers VALUES (?, ?, ?, 'openai-video', 'http://127.0.0.1:1', 'test-key', 1)`).run(model, model, model);
  }
  const companyImages = configuredCanvasImages(providerDb);
  const companyVideos = configuredCanvasVideos(providerDb);
  providerDb.prepare(`INSERT INTO video_providers VALUES (?, ?, ?, 'openai-video', 'http://127.0.0.1:1', 'test-key', 1)`)
    .run('company-qiniuyun-kling-4-0', '公司七牛可灵 4.0', 'qiniuyun/kling-4.0');
  providerDb.prepare(`INSERT INTO video_providers VALUES (?, ?, ?, 'openai-video', 'http://127.0.0.1:1', 'test-key', 1)`)
    .run('company-kling-2-5', '公司可灵 2.5', 'kling-2.5');
  const configurableVideos = configuredCanvasVideos(providerDb);
  const kling4Video = configurableVideos.find((capability) => capability.modelAlias === 'qiniuyun/kling-4.0');
  const kling25Video = configurableVideos.find((capability) => capability.modelAlias === 'kling-2.5');
  assert.ok(kling4Video && kling25Video);
  for (const model of ['minimax-h3', 'wan-3.0']) {
    providerDb.prepare(`INSERT INTO video_providers VALUES (?, ?, ?, 'openai-video', 'http://127.0.0.1:1', 'test-key', 1)`).run(model, model, model);
  }
  const nativeVideos = configuredCanvasVideos(providerDb).filter((capability) => ['minimax-h3', 'wan-3.0'].includes(capability.modelAlias));
  providerDb.close();
  const videoOptions = [
    ...[SEEDANCE_25, SEEDANCE_20, SEEDANCE_FAST].map(directSeedanceCapability),
    ...companyVideos, kling4Video, kling25Video, ...nativeVideos, COMPANY_CANVAS_UNIFIED_KLING3_CAPABILITY,
  ];
  let imageOptions = companyImages;
  // UI-only capabilities over the fixture server. No generation API is exercised here.
  await page.route('**/api/canvas/models', async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    await route.fulfill({ response, json: { ...value, models: [...value.models, ...imageOptions, COMPANY_CANVAS_UNIFIED_IMAGE2_CAPABILITY, ...videoOptions] } });
  });
  const viewport = page.viewportSize();
  assert.ok(viewport);
  const scrollResults = { scrolled: [], fits: [] };
  const scrollFailures = [];
  try {
    await page.setViewportSize({ width: 1024, height: 460 });
    for (const [kind, capabilities] of [
      ['video-generation', videoOptions],
      ['image-generation', [...companyImages, COMPANY_CANVAS_UNIFIED_IMAGE2_CAPABILITY]],
    ]) {
      await createCanvas(page, `生成规格滚动-${kind}`);
      const nodeId = await addNode(page, kind);
      for (const capability of capabilities) {
        const mode = capability.modes.includes('reference-to-video') ? 'reference-to-video' : capability.modes[0];
        const label = `${capability.displayName} (${capability.modelAlias}, ${mode})`;
        try {
          const scrolled = await checkSpecPanelScroll(page, nodeId, capability.key, mode, {
            mustOverflow: capability.key === 'external-jimeng-seedance-2-5',
          });
          scrollResults[scrolled ? 'scrolled' : 'fits'].push(label);
        } catch (error) {
          scrollFailures.push(`${label}: ${error.message}`);
        }
      }
    }
  } finally {
    await page.setViewportSize(viewport);
  }
  assert.deepEqual(scrollFailures, [], `生成规格滚动失败。成功或无需滚动的模型：${JSON.stringify(scrollResults)}`);
  console.log(`短窗口生成规格检查：${JSON.stringify(scrollResults)}`);

  await createCanvas(page, 'Seedance 参数验收');
  const id = await addNode(page, 'video-generation');
  await selectModel(page, id, 'external-jimeng-seedance-2-5');
  const node = page.locator(`.react-flow__node[data-id="${id}"]`);
  assert.equal(await node.locator('[data-testid="run-branch"]').count(), 0);
  assert.equal((await node.locator('[data-testid="capability-evidence"]').textContent())?.trim(), '');
  const modes = await node.locator('[data-testid="mode-select"] option').allTextContents();
  assert.equal(modes.length, 6);
  assert.ok(modes.includes('全能参考') && modes.includes('视频延长'));
  let spec = await openSpecPanel(page, id);
  assert.equal(await spec.locator('[data-testid="audio-enabled"]').getAttribute('aria-pressed'), 'true');
  const durationSlider = spec.locator('[data-testid="duration-slider"]');
  assert.equal(await durationSlider.getAttribute('min'), '4');
  assert.equal(await durationSlider.getAttribute('max'), '30');
  assert.equal(await durationSlider.getAttribute('step'), '1');
  assert.equal(await spec.locator('[data-testid="duration-control"]').getByText('自动', { exact: true }).count(), 0);
  await specClick(page, id, 'resolution-option-720p');
  await specClick(page, id, 'draft-stage-toggle');
  assert.equal(await spec.locator('[data-testid="resolution-option-480p"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await spec.locator('[data-testid="resolution-option-480p"]').isDisabled(), true);
  assert.match(await node.locator('[data-testid="spec-summary"]').textContent(), /样片·480P/);
  await specClick(page, id, 'draft-stage-toggle');
  assert.equal(await spec.locator('[data-testid="resolution-option-720p"]').getAttribute('aria-pressed'), 'true');
  await specClick(page, id, 'draft-stage-toggle');
  assert.equal(await spec.locator('[data-testid="resolution-option-480p"]').getAttribute('aria-pressed'), 'true');
  await closeSpecPanel(page);
  await selectModel(page, id, 'external-jimeng-seedance-2-0');
  spec = await openSpecPanel(page, id);
  assert.equal(await spec.locator('[data-testid="draft-stage-toggle"]').count(), 0);
  assert.equal(await spec.locator('[data-testid="resolution-option-720p"]').getAttribute('aria-pressed'), 'true');
  assert.match(await node.locator('[role="status"]').textContent(), /已切换为直接生成/);
  await specClick(page, id, 'resolution-option-4k');
  await closeSpecPanel(page);
  await selectModel(page, id, 'external-jimeng-seedance-2-5');
  spec = await openSpecPanel(page, id);
  assert.equal(await spec.locator('[data-testid="resolution-option-1080p"]').getAttribute('aria-pressed'), 'true');
  assert.match(await node.locator('[role="status"]').textContent(), /1080p/);
  await closeSpecPanel(page);
  for (const capability of companyVideos) {
    await selectModel(page, id, capability.key);
    const companyModes = await node.locator('[data-testid="mode-select"] option').allTextContents();
    assert.equal(companyModes.length, 6);
    assert.ok(companyModes.includes('全能参考') && companyModes.includes('智能编辑') && companyModes.includes('视频延长'));
    spec = await openSpecPanel(page, id);
    const resolutions = await spec.locator('[data-testid^="resolution-option-"]')
      .evaluateAll((options) => options.map((option) => option.getAttribute('data-testid')?.replace('resolution-option-', '')));
    assert.deepEqual(resolutions, capability.parameters.find((parameter) => parameter.key === 'resolution').options);
    assert.equal(await spec.locator('[data-testid="advanced-outputFormat-mp4"]').count(), 0,
      '公司通道不得泄露网关禁止的输出格式字段');
    assert.equal(await spec.locator('[data-testid="advanced-watermark"]').count(), 0,
      '公司通道不得泄露网关禁止的水印字段');
    await closeSpecPanel(page);
  }
  for (const capability of nativeVideos) {
    await selectModel(page, id, capability.key);
    spec = await openSpecPanel(page, id);
    const duration = spec.locator('[data-testid="duration-slider"]');
    assert.equal(await duration.getAttribute('tagName'), null);
    assert.equal(await duration.evaluate((element) => element.tagName), 'INPUT');
    assert.equal(await duration.getAttribute('min'), String(capability.modelAlias === 'minimax-h3' ? 4 : 2));
    assert.equal(await duration.getAttribute('max'), String(capability.modelAlias === 'minimax-h3' ? 15 : 30));
    assert.equal(await duration.getAttribute('step'), '1');
    await closeSpecPanel(page);
  }
  await selectModel(page, id, kling4Video.key);
  spec = await openSpecPanel(page, id);
  const kling4Duration = spec.locator('[data-testid="duration-slider"]');
  assert.equal(await kling4Duration.getAttribute('min'), '3');
  assert.equal(await kling4Duration.getAttribute('max'), '30');
  const kling4DurationBox = await kling4Duration.boundingBox();
  assert.ok(kling4DurationBox);
  await page.mouse.move(kling4DurationBox.x + kling4DurationBox.width * 0.1, kling4DurationBox.y + kling4DurationBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(kling4DurationBox.x + kling4DurationBox.width * 0.4, kling4DurationBox.y + kling4DurationBox.height / 2, { steps: 8 });
  await page.mouse.up();
  const kling4DurationAfter = await kling4Duration.inputValue();
  assert.notEqual(kling4DurationAfter, '5');
  await specClick(page, id, 'ratio-option-3:4');
  assert.equal(await spec.locator('[data-testid="resolution-option-1080p"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await spec.locator('[data-testid="resolution-option-1080p"]').isDisabled(), true);
  await closeSpecPanel(page);
  await waitSaved(page);
  const kling4Saved = await page.evaluate(async ({ canvasId, nodeId }) => {
    const payload = await (await fetch(`/api/canvas/${canvasId}`)).json();
    return payload.canvas.graph.nodes.find((candidate) => candidate.id === nodeId)?.data?.parameters ?? null;
  }, { canvasId: new URL(page.url()).pathname.split('/').pop(), nodeId: id });
  assert.equal(kling4Saved?.durationSec, kling4DurationAfter, '七牛可灵 4.0 的连续字符串枚举必须写回字符串');

  await selectModel(page, id, kling25Video.key);
  spec = await openSpecPanel(page, id);
  assert.equal(await spec.locator('[data-testid="duration-slider"]').count(), 0);
  const duration5 = spec.locator('[data-testid="duration-option-5"]');
  const duration10 = spec.locator('[data-testid="duration-option-10"]');
  await duration5.waitFor();
  await duration10.waitFor();
  const [duration5Box, duration10Box] = await Promise.all([duration5.boundingBox(), duration10.boundingBox()]);
  assert.ok(duration5Box && duration10Box);
  assert.ok(Math.abs(duration5Box.width - duration10Box.width) < 2, '2–3 档时长必须使用等宽分段按钮');
  await closeSpecPanel(page);

  const imageId = await addNode(page, 'image-generation');
  const imageNode = page.locator(`.react-flow__node[data-id="${imageId}"]`);
  for (const capability of companyImages) {
    await selectModel(page, imageId, capability.key);
    assert.equal(await imageNode.locator('[data-testid="model-select"]').inputValue(), capability.key);
  }
  imageOptions = companyImages.slice(0, -1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction((key) => ![...document.querySelectorAll('[data-testid="model-select"] option')].some((option) => option.value === key && !option.textContent.includes('重新选择')), companyImages.at(-1).key);
  assert.match(await imageNode.locator('[data-testid="model-select"] option:checked').textContent(), /重新选择模型/);
  assert.equal(runPosts.length, 0);
  await waitSaved(page);
  const movPath = path.join(fixtureDir, '播放验证.mov');
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=blue:size=640x640:rate=24:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-shortest', movPath], { timeoutMs: 60_000 });
  const materialId = await addNode(page, 'material');
  const material = page.locator(`.react-flow__node[data-id="${materialId}"]`);
  const sourceCapability = companyVideos.find((capability) => capability.modelAlias === SEEDANCE_25);
  await page.route('**/api/canvas/assets/*/draft', async (route) => {
    const assetId = new URL(route.request().url()).pathname.split('/').at(-2);
    await route.fulfill({ json: { source: {
      assetId, taskId: 'fixed-draft-task', providerTaskId: 'remote-draft',
      capabilityKey: sourceCapability.key, providerIdentity: sourceCapability.providerIdentity, model: SEEDANCE_25,
      remoteCreatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), expired: false,
      generationMode: 'text-to-video', prompt: '固定样片', parameters: { durationSec: 5, aspectRatio: '3:4', withAudio: false },
    }, metadata: { stage: 'draft', tailAssetId: 'missing-tail-asset' } } });
  });
  await material.locator('[data-testid="material-file-input"]').setInputFiles(movPath);
  const video = material.locator('video');
  await video.waitFor();
  await page.waitForFunction((id) => {
    const element = document.querySelector(`.react-flow__node[data-id="${id}"] video`);
    return element instanceof HTMLVideoElement && element.videoWidth === 640 && element.videoHeight === 640;
  }, materialId);
  const videoMetrics = await material.evaluate((node) => {
    const element = node.querySelector('video');
    return {
      width: node.offsetWidth,
      mediaWidth: element.clientWidth,
      mediaHeight: element.clientHeight,
      ratio: element.clientWidth / element.clientHeight,
    };
  });
  assert.equal(videoMetrics.width, 260, '视频素材节点固定宽 260px');
  assert.ok(videoMetrics.mediaWidth <= 260 && videoMetrics.mediaHeight <= 320, `视频素材超出统一边界：${JSON.stringify(videoMetrics)}`);
  assert.ok(Math.abs(videoMetrics.ratio - 1) < 0.02, `视频素材必须保持原始比例：${JSON.stringify(videoMetrics)}`);
  await material.locator('[data-testid="draft-source"]').waitFor();
  const validity = material.locator('[data-testid="draft-validity"]');
  await validity.waitFor();
  assert.match(await validity.textContent(), /有效至/, '未过期样片必须显示紧凑有效期');
  assert.equal(await material.locator('[data-testid="add-tail-frame"]').count(), 1, '有附属尾帧时保留轻量展开入口');
  await video.evaluate(async (element) => { element.muted = true; await element.play(); });
  await page.waitForFunction((id) => { const video = document.querySelector(`.react-flow__node[data-id="${id}"] video`); return video?.readyState >= 2 && video.currentTime > 0.1; }, materialId);
  await video.evaluate((element) => element.pause());
  const download = await page.request.get(new URL(await material.locator('[data-testid="download-material"]').getAttribute('href'), baseUrl).href);
  assert.match(download.headers()['content-type'], /video\/quicktime/);
  assert.deepEqual(await download.body(), fs.readFileSync(movPath), '下载必须保留 MOV 原件字节');
  await waitSaved(page);
  await page.click('[data-testid="fit-view"]');
  const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', '2026-10-03-local-final', 'seedance-ui.png');
  fs.mkdirSync(path.dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });
  await page.unroute('**/api/canvas/models');
  const beforeFormal = await nodeIds(page, 'video-generation');
  // UI-only promotion: the real planner/adapter contract has separate regression tests.
  await page.route('**/api/canvas/*/runs', route => route.fulfill({ json: {} }));
  await material.getByRole('button', { name: '生成正式版', exact: true }).evaluate((element) => element.click());
  await page.waitForFunction(() => document.querySelector('[data-testid="status-message"]')?.textContent?.includes('正式版任务已提交'));
  assert.deepEqual(await nodeIds(page, 'video-generation'), beforeFormal, '转正式不新增生成节点');
  assert.equal(runPosts.length, 1, '一次点击直接提交一个正式版任务');
  await waitSaved(page);
  await page.reload();
  await page.locator('[data-testid="draft-source"]').waitFor();
  await page.locator('[data-testid="draft-validity"]').waitFor();
  assert.equal(runPosts.length, 1, '刷新不重复提交');
  await page.unroute('**/api/canvas/*/runs');
  await page.unroute('**/api/canvas/assets/*/draft');
  await page.route('**/api/canvas/assets/*/draft', async (route) => {
    const assetId = new URL(route.request().url()).pathname.split('/').at(-2);
    await route.fulfill({ json: { source: {
      assetId, taskId: 'fixed-draft-task', providerTaskId: 'remote-draft',
      capabilityKey: sourceCapability.key, providerIdentity: sourceCapability.providerIdentity, model: SEEDANCE_25,
      remoteCreatedAt: new Date(Date.now() - 8 * 86400_000).toISOString(),
      expiresAt: new Date(Date.now() - 86400_000).toISOString(), expired: true,
      generationMode: 'text-to-video', prompt: '固定样片', parameters: { durationSec: 5, aspectRatio: '3:4', withAudio: false },
    }, metadata: { stage: 'draft' }, result: null } });
  });
  await page.reload();
  const expired = page.locator('[data-testid="draft-expired-guide"]');
  await expired.waitFor();
  assert.match(await expired.textContent(), /样片已过期/, '过期样片只保留简洁新建样片引导');
  assert.equal(await page.getByRole('button', { name: '生成正式版', exact: true }).count(), 0, '过期样片不得继续提供转正式按钮');
  await page.unroute('**/api/canvas/assets/*/draft');
  return { sixModes: true, companySixModes: true, configuredImages: 5, refreshOnFocus: true, newAudioEnabled: true, draftResolutionLocked: true, directPreferenceRestored: true, modelSwitchExplained: true, movPlaybackProgress: true, originalMovDownloadPreserved: true, draftExpiryGuide: true, generationRequests: 1, screenshot };
}

async function mentionsSuite(page) {
  const canvasId = await createCanvas(page, '提示词引用与参考重连');
  const result = await page.evaluate(async (id) => {
    const { canvas } = await (await fetch(`/api/canvas/${id}`)).json();
    const graph = {
      schemaVersion: 1,
      nodes: [
        { id: 'image', kind: 'material', position: { x: 0, y: 0 }, data: { title: '产品图', assetId: null, mediaKind: 'image' } },
        { id: 'image-b', kind: 'material', position: { x: 0, y: 150 }, data: { title: '场景图', assetId: null, mediaKind: 'image' } },
        { id: 'image-c', kind: 'material', position: { x: 0, y: 300 }, data: { title: '新图', assetId: null, mediaKind: 'image' } },
        { id: 'image-d', kind: 'material', position: { x: 0, y: 430 }, data: { title: '第四张', assetId: null, mediaKind: 'image' } },
        { id: 'image-e', kind: 'material', position: { x: 0, y: 520 }, data: { title: '第五张', assetId: null, mediaKind: 'image' } },
        { id: 'clip', kind: 'material', position: { x: 0, y: 600 }, data: { title: '参考片段', assetId: null, mediaKind: 'video' } },
        { id: 'voice', kind: 'material', position: { x: 0, y: 750 }, data: { title: '环境声', assetId: null, mediaKind: 'audio' } },
        { id: 'prompt', kind: 'prompt', position: { x: 290, y: 230 }, data: { title: '提示词', text: '' } },
        { id: 'video', kind: 'video-generation', position: { x: 500, y: 0 }, data: {
          title: '视频', modelKey: 'fixture-video', generationMode: 'image-to-video', prompt: '',
          parameters: {}, references: [], referenceLabelCounter: 0,
        } },
        { id: 'kinds-video', kind: 'video-generation', position: { x: 500, y: 500 }, data: {
          title: '多模态参考', modelKey: 'fixture-video', generationMode: 'reference-to-video', prompt: '',
          parameters: {}, references: [], referenceLabelCounter: 0,
        } },
      ],
      edges: [
        { id: 'prompt-video', source: 'prompt', target: 'video' },
        { id: 'image-video', source: 'image', target: 'video' },
        { id: 'b-video', source: 'image-b', target: 'video' },
        { id: 'clip-kinds', source: 'clip', target: 'kinds-video' },
        { id: 'voice-kinds', source: 'voice', target: 'kinds-video' },
        { id: 'image-kinds', source: 'image-c', target: 'kinds-video' },
        { id: 'image-d-kinds', source: 'image-d', target: 'kinds-video' },
        { id: 'image-e-kinds', source: 'image-e', target: 'kinds-video' },
      ],
    };
    return (await fetch(`/api/canvas/${id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedGraphRevision: canvas.graphRevision, graph }),
    })).status;
  }, canvasId);
  assert.equal(result, 200);
  await page.reload();
  const prompt = page.locator('.react-flow__node[data-id="prompt"]');
  const video = page.locator('.react-flow__node[data-id="video"]');
  await video.locator('[data-testid="reference-strip"]').waitFor();
  assert.deepEqual(
    await video.locator('[data-reference]').evaluateAll((cards) => cards.map((card) => ({
      label: card.getAttribute('data-reference'),
      source: card.getAttribute('data-source-node'),
      kind: card.getAttribute('data-reference-kind'),
      frame: card.getAttribute('data-frame-role'),
    }))),
    [
      { label: '1', source: 'image', kind: 'image', frame: 'first' },
      { label: '2', source: 'image-b', kind: 'image', frame: 'last' },
    ],
    '媒体先编号并显示首尾帧，文本提示词不占方格',
  );
  const firstCard = await video.locator('[data-reference="1"]').boundingBox();
  assert.ok(firstCard && Math.abs(firstCard.width - 56) < 1 && Math.abs(firstCard.height - 56) < 1, '参考卡必须是 56×56');
  const referenceLabelSizes = await Promise.all([
    video.locator('[data-testid="reference-badge-1"]').evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
    video.locator('[data-reference="1"] .sc-canvas-reference-frame').evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
    video.locator('[data-testid^="attached-prompt-ref-"]').evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
  ]);
  assert.ok(referenceLabelSizes.every((size) => size >= 12), `参考卡标签不得小于 12px：${referenceLabelSizes.join(',')}`);
  assert.ok(
    await video.locator('[data-testid="generation-prompt"]').evaluate((element) => parseFloat(getComputedStyle(element).fontSize)) >= 13,
    '生成节点提示词输入不得小于 13px',
  );
  assert.equal(await video.locator('[data-testid="reference-add-slot"]').count(), 1);
  assert.equal(await video.locator('[data-testid="reference-list"]').count(), 0, '旧纵向参考列表必须移除');
  assert.equal(await video.locator('input[placeholder="说明（可选）"]').count(), 0, '常驻说明输入框必须移除');
  assert.equal(await video.locator('[data-testid^="attached-prompt-ref-"]').count(), 1, '提示词节点显示为胶囊');
  const attachedText = prompt.locator('[data-testid="prompt-text"]');
  await attachedText.fill('保留桌椅，换风格');
  await attachedText.evaluate((element) => element.setSelectionRange(5, 5));
  await attachedText.blur();
  await video.locator('[data-reference="2"]').getByRole('button', { name: '在光标处插入 @参考2' }).click();
  assert.equal(await attachedText.inputValue(), '保留桌椅，@参考2 换风格', '点参考图应写入连线接入的提示词节点');
  assert.equal(await attachedText.evaluate((element) => document.activeElement === element && element.selectionStart === 10), true,
    '插入后应把光标留在外部提示词节点中');
  assert.equal(await video.locator('[data-testid="generation-prompt"]').inputValue(), '', '引用只写到目标提示词输入框');
  const kinds = page.locator('.react-flow__node[data-id="kinds-video"]');
  assert.deepEqual(
    await kinds.locator('[data-reference]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-reference-kind'))),
    ['video', 'audio', 'image', 'image', 'image'],
    '视频、音频、图片参考要有明确视觉种类，且五张能排在同一行',
  );
  const rowTops = await kinds.locator('[data-reference]').evaluateAll((cards) => (
    cards.map((card) => Math.round(card.getBoundingClientRect().top))
  ));
  assert.equal(new Set(rowTops).size, 1, '生成节点宽度内应容纳五张参考卡而不换行');
  await prompt.locator('[data-testid="prompt-text"]').fill('@');
  await prompt.locator('[data-testid="mention-option-image"]').waitFor();
  assert.deepEqual(
    await prompt.locator('[data-testid^="mention-option-"]').evaluateAll((options) => (
      options.map((option) => option.getAttribute('data-testid'))
    )),
    ['mention-option-image', 'mention-option-image-b'],
    '提示词节点必须继续提供自身继承的媒体 @ 候选',
  );
  await prompt.locator('[data-testid="prompt-text"]').fill('');
  await video.locator('[data-testid="generation-prompt"]').fill('@');
  await video.locator('[data-testid="mention-option-image"]').waitFor();
  assert.deepEqual(
    await video.locator('[data-testid^="mention-option-"]').evaluateAll((options) => (
      options.map((option) => option.getAttribute('data-testid'))
    )),
    ['mention-option-image', 'mention-option-image-b'],
    '生成节点的 @ 候选只包含媒体，不包含提示词胶囊',
  );
  await video.locator('[data-testid="generation-prompt"]').fill('');
  const menuChecks = [];
  const screenshotRoot = path.join(repoRoot, 'outputs', 'canvas-validation', 'reference-fix');
  fs.mkdirSync(screenshotRoot, { recursive: true });
  for (const theme of ['light', 'dark']) {
    for (const width of [1536, 1280, 1024]) {
      await page.setViewportSize({ width, height: 864 });
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      await prompt.locator('[data-testid="prompt-text"]').fill('@产品');
      await prompt.locator('[data-testid="mention-option-image"]').waitFor({ timeout: 3000 });
      const menu = prompt.locator('[data-testid="mention-menu"]');
      assert.equal(await menu.evaluate((element) => element.matches(':popover-open')), true, '候选菜单不能被节点滚动容器裁掉');
      const box = await menu.boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 864);
      await page.screenshot({ path: path.join(screenshotRoot, `mentions-${theme}-${width}.png`) });
      await prompt.locator('[data-testid="mention-option-image"]').click();
      assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '@参考1 ');
      menuChecks.push({ theme, width, menuVisible: true, mouseSelection: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const generationPrompt = video.locator('[data-testid="generation-prompt"]');
  await generationPrompt.fill('主体，场景');
  await generationPrompt.evaluate((element) => {
    element.focus();
    element.setSelectionRange(3, 3);
  });
  await video.locator('[data-reference="1"]').click();
  await page.waitForFunction(() => document.querySelector('.react-flow__node[data-id="video"] [data-testid="generation-prompt"]')?.value === '主体，@参考1 场景');
  assert.equal(await generationPrompt.inputValue(), '主体，@参考1 场景', '点击参考卡应在当前光标处插入 @参考N');
  await generationPrompt.fill('');

  const undoPast = async () => Number(
    ((await page.locator('[data-testid="undo"]').getAttribute('data-history')) ?? '0/0').split('/')[0],
  );
  const historyBeforeDrag = await undoPast();
  await dragElementTo(page, video.locator('[data-reference="2"]'), video.locator('[data-reference="1"]'));
  await page.waitForFunction(() => (
    document.querySelector('.react-flow__node[data-id="video"] [data-reference]')?.getAttribute('data-source-node') === 'image-b'
  ));
  assert.deepEqual(
    await video.locator('[data-reference]').evaluateAll((cards) => cards.map((card) => ({
      source: card.getAttribute('data-source-node'),
      label: card.getAttribute('data-reference'),
      frame: card.getAttribute('data-frame-role'),
    }))),
    [
      { source: 'image-b', label: '2', frame: 'first' },
      { source: 'image', label: '1', frame: 'last' },
    ],
    '拖拽调序只改提交顺序，角标和提及指向保持；首尾帧随可视顺序互换',
  );
  assert.equal(await undoPast(), historyBeforeDrag + 1, '一次拖拽只增加一条撤销记录');
  await page.locator('[data-testid="undo"]').click();
  await page.waitForFunction(() => (
    document.querySelector('.react-flow__node[data-id="video"] [data-reference]')?.getAttribute('data-source-node') === 'image'
  ));
  assert.equal(await undoPast(), historyBeforeDrag, '撤销一次恢复原参考顺序');
  const videoOrderBeforeCrossNodeDrag = await video.locator('[data-reference]').evaluateAll((cards) => (
    cards.map((card) => card.getAttribute('data-source-node'))
  ));
  const kindsOrderBeforeCrossNodeDrag = await kinds.locator('[data-reference]').evaluateAll((cards) => (
    cards.map((card) => card.getAttribute('data-source-node'))
  ));
  await dragElementTo(page, video.locator('[data-reference="2"]'), kinds.locator('[data-reference="3"]'));
  await page.waitForTimeout(250);
  assert.deepEqual(
    await video.locator('[data-reference]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-source-node'))),
    videoOrderBeforeCrossNodeDrag,
    '跨节点拖到另一条参考条不得重排来源节点',
  );
  assert.deepEqual(
    await kinds.locator('[data-reference]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-source-node'))),
    kindsOrderBeforeCrossNodeDrag,
    '目标生成节点的参考顺序也不得被跨节点拖拽改变',
  );

  await prompt.locator('[data-testid="prompt-text"]').fill('附带提示词预览');
  await prompt.locator('[data-testid="prompt-text"]').blur();
  const promptCapsule = video.locator('[data-testid^="attached-prompt-ref-"]');
  await page.waitForFunction(() => (
    document.querySelector('.react-flow__node[data-id="video"] [data-testid^="attached-prompt-ref-"]')?.getAttribute('title') === '附带提示词预览'
  ));
  await promptCapsule.getByRole('button', { name: /解除提示词/ }).click();
  await page.waitForSelector('.react-flow__node[data-id="video"] [data-testid^="attached-prompt-ref-"]', { state: 'detached' });
  await connect(page, 'prompt', 'video');
  await video.locator('[data-testid="attached-prompt-ref-3"]').waitFor();
  await prompt.locator('[data-testid="prompt-text"]').fill('@产品');
  await prompt.locator('[data-testid="mention-option-image"]').waitFor();
  await prompt.locator('[data-testid="prompt-text"]').press('Enter');
  assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '@参考1 ');
  await prompt.locator('[data-testid="prompt-text"]').fill('@场景');
  await prompt.locator('[data-testid="mention-option-image-b"]').click();
  assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '@参考2 ');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await prompt.locator('[data-testid="prompt-text"]').fill('@场景');
    await prompt.locator('[data-testid="mention-option-image-b"]').click();
    // 选中后立即替换正文，迟到的光标回写不能把旧引用留在新文本前面。
    await prompt.locator('[data-testid="prompt-text"]').fill('连续编辑');
    assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '连续编辑');
  }
  await prompt.locator('[data-testid="prompt-text"]').fill('保留 @参考2，移除 @参考1');
  await prompt.locator('[data-testid="prompt-text"]').blur();
  await waitSaved(page);
  await page.reload();
  assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '保留 @参考2，移除 @参考1');
  await video.locator('[data-testid="generation-prompt"]').fill('@场景');
  await video.locator('[data-testid="generation-prompt"]').press('Enter');
  assert.equal(await video.locator('[data-testid="generation-prompt"]').inputValue(), '@参考2 ');
  await video.locator('[data-testid="generation-prompt"]').fill('保留 @参考2，移除 @参考1');
  await video.locator('[data-testid="generation-prompt"]').blur();
  await video.locator('[data-testid="detach-ref-1"]').click();
  await page.waitForFunction(() => document.querySelector('.react-flow__node[data-id="video"] [data-testid="generation-prompt"]')?.value === '保留 @参考1，移除 @失效参考1');
  assert.equal(await prompt.locator('[data-testid="prompt-text"]').inputValue(), '保留 @参考1，移除 @失效参考1');
  assert.deepEqual(await video.locator('[data-reference]').evaluateAll((rows) => rows.map((row) => row.dataset.reference)), ['1']);
  await prompt.locator('[data-testid="mention-unknown"]').waitFor();
  await video.locator('[data-testid="mention-unknown"]').waitFor();
  await connect(page, 'image-c', 'video');
  await video.locator('[data-reference="2"]').waitFor();
  await waitSaved(page);
  await page.reload();
  await video.locator('[data-reference="2"]').waitFor();
  assert.deepEqual(await video.locator('[data-reference]').evaluateAll((rows) => rows.map((row) => row.dataset.reference)), ['1', '2']);
  assert.equal(await video.locator('[data-testid="attached-prompt-ref-3"]').count(), 1);
  // 清空后重连同一来源：新的参考从 1 开始。
  while (await video.locator('[data-reference]').count()) {
    await video.locator('[data-reference]').first().getByRole('button', { name: /^移除/ }).click();
  }
  await connect(page, 'image-c', 'video');
  await video.locator('[data-reference="1"]').waitFor();
  assert.equal(await video.locator('[data-reference]').count(), 1);
  await connect(page, 'prompt', 'kinds-video');
  await kinds.locator('[data-testid^="attached-prompt-ref-"]').waitFor();
  await attachedText.fill('搭配 ');
  await attachedText.blur();
  await kinds.locator('[data-source-node="image-c"]').getByRole('button', { name: '在光标处插入 @参考3' }).click();
  assert.equal(await attachedText.inputValue(), '搭配 @参考1 ', '共享提示词按素材身份使用自己的编号');
  await waitSaved(page);
  await page.reload();
  assert.equal(await attachedText.inputValue(), '搭配 @参考1 ', '缩略图写入的共享提示词随画布保存');
  assert.equal(runPosts.length, 0, '选择引用不应触发生成');
  return { promptMentions: true, mouseAndKeyboard: true, persisted: true, continuousLabels: true, removedMentionsInvalid: true,
    menuChecks, screenshotRoot, generationRequests: 0 };
}

async function editorSuite(page) {
  const pngA = path.join(fixtureDir, '沙发A.png');
  const pngB = path.join(fixtureDir, '沙发B.png');
  fs.writeFileSync(pngA, await sharp({ create: { width: 48, height: 32, channels: 3, background: '#8a6f4e' } }).png().toBuffer());
  fs.writeFileSync(pngB, await sharp({ create: { width: 48, height: 32, channels: 3, background: '#4e6f8a' } }).png().toBuffer());

  const evidenceCanvasId = await createCanvas(page, '沙发场景探索');
  runPosts.length = 0;

  // 1. 素材节点：拖入本地文件
  await dropFileOnCanvas(page, pngA, '沙发A.png', { x: 60, y: 60 });
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 1);
  const materialA = await soleNodeId(page, 'material');
  await page.waitForSelector(`.react-flow__node[data-id="${materialA}"] img`, { timeout: 15_000 });
  assert.ok(await nodeAttribute(page, materialA, 'data-canvas-result') === null);

  // 2. 提示词节点：填写文本
  const promptId = await addNode(page, 'prompt');
  await page.fill(`.react-flow__node[data-id="${promptId}"] [data-testid="prompt-text"]`, '暖色调、午后光线');
  await page.locator(`.react-flow__node[data-id="${promptId}"] [data-testid="prompt-text"]`).blur();

  // 3. 生成节点 + 模型 + 提示词
  const imageNodeId = await addNode(page, 'image-generation');
  await selectModel(page, imageNodeId, 'fixture-image-edit');
  await fillPrompt(page, imageNodeId, '把 @参考1 放到客厅');
  await page.waitForFunction((id) => {
    const select = document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="model-select"]`);
    return select instanceof HTMLSelectElement && select.title === '测试图片模型（fixture）';
  }, imageNodeId);
  const footerTypography = await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    const selects = [...(node?.querySelectorAll('.sc-canvas-footer-select') ?? [])];
    const summary = node?.querySelector('[data-testid="spec-summary"]');
    return {
      selectSizes: selects.map((select) => parseFloat(getComputedStyle(select).fontSize)),
      selectOverflow: selects.map((select) => getComputedStyle(select).textOverflow),
      summaryDigits: summary ? getComputedStyle(summary).fontVariantNumeric : '',
    };
  }, imageNodeId);
  assert.ok(footerTypography.selectSizes.every((size) => size >= 13), '模型/模式 select 不得小于 13px');
  assert.ok(footerTypography.selectOverflow.every((value) => value !== 'ellipsis'), '模型/模式 select 不得显式使用省略号');
  assert.equal(footerTypography.summaryDigits, 'tabular-nums', '规格汇总必须使用等宽数字');

  // 固定布局（走真实保存接口 + 刷新），避免节点互相遮挡导致手柄点不到
  await applyLayout(page, {
    [materialA]: { x: 0, y: 0 },
    [promptId]: { x: 0, y: 420 },
    [imageNodeId]: { x: 420, y: 0 },
  });

  // 4. 连线：素材 → 生成节点
  await connect(page, materialA, imageNodeId);
  await page.waitForSelector(`.react-flow__node[data-id="${imageNodeId}"] [data-testid="reference-strip"]`);
  assert.equal(await page.locator('.react-flow__edge').count(), 1);
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${imageNodeId}"] [data-reference]`).first().getAttribute('data-reference'),
    '1',
  );

  // 5. 编辑不发生成请求
  await waitSaved(page);
  assert.equal(runPosts.length, 0, `编辑阶段不应有生成请求：${runPosts.join(',')}`);

  // 6. 第二份参考与排序
  const materialB = await addMaterialWithImage(page, pngB);
  await applyLayout(page, {
    [materialA]: { x: 0, y: 0 },
    [promptId]: { x: 0, y: 420 },
    [imageNodeId]: { x: 420, y: 0 },
    [materialB]: { x: 0, y: 800 },
  });
  await connect(page, materialB, imageNodeId);
  await page.waitForFunction(
    (id) => document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-reference]`).length === 2,
    imageNodeId,
  );
  const firstRow = page.locator(`.react-flow__node[data-id="${imageNodeId}"] [data-reference]`).first();
  assert.equal(await firstRow.getAttribute('data-reference'), '1');
  await dragElementTo(page, firstRow, page.locator(`.react-flow__node[data-id="${imageNodeId}"] [data-reference="2"]`));
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-reference]`)?.getAttribute('data-reference') === '2',
    imageNodeId,
  );

  // 7. 断线 → 槽位移除、连续编号 → 提及未知编号给出提示
  await page.locator(`.react-flow__node[data-id="${imageNodeId}"] [data-testid="detach-ref-1"]`).click();
  await page.waitForFunction(
    (id) => {
      const cards = document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-reference]`);
      return cards.length === 1 && cards[0].getAttribute('data-reference') === '1';
    },
    imageNodeId,
  );
  await fillPrompt(page, imageNodeId, '把 @参考9 放到客厅');
  await page.waitForSelector(`.react-flow__node[data-id="${imageNodeId}"] [data-testid="mention-unknown"]`);
  await waitSaved(page);
  assert.equal(runPosts.length, 0);

  // 8. 重新连接 → 在剩余参考之后连续编号
  await connect(page, materialA, imageNodeId);
  await page.waitForSelector(`.react-flow__node[data-id="${imageNodeId}"] [data-reference="2"]`);
  await fillPrompt(page, imageNodeId, '把 @参考1 放到客厅');

  // 9. 连线上的 × 只解除引用：节点与结果保留
  const edgeCountBefore = await page.locator('.react-flow__edge').count();
  await page.locator('[data-testid^="edge-delete-"]').first().click();
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count - 1, edgeCountBefore);
  assert.equal(await nodeIds(page, 'material').then((ids) => ids.length), 2);

  // 10. 撤销恢复连线
  await page.keyboard.press('Meta+z');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, edgeCountBefore);

  // 11. 拉线到空白处弹菜单；Esc 取消
  await dragToEmpty(page, materialB);
  await page.waitForSelector('[data-testid="connection-menu"]');
  await page.waitForSelector('[data-testid="connection-pending-line"]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="connection-menu"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="connection-pending-line"]', { state: 'detached' });

  // 12. 菜单创建并自动连接
  const nodesBefore = await page.locator('.react-flow__node').count();
  await dragToEmpty(page, materialB, { x: 260, y: 220 });
  await page.waitForSelector('[data-testid="connection-menu"]');
  await page.waitForSelector('[data-testid="connection-pending-line"]');
  await page.click('[data-testid="menu-image-generation"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count + 1, nodesBefore);
  const created = (await nodeIds(page, 'image-generation')).find((id) => id !== imageNodeId);
  assert.ok(created);
  assert.equal(await page.locator(`.react-flow__node[data-id="${created}"] [data-reference]`).count(), 1);
  assert.equal(await page.locator('[data-testid="connection-pending-line"]').count(), 0);

  // 13. 复制粘贴（无结果时也保留设置）
  // 用 DOM 事件选中节点：点节点中心可能落在提示词输入框上，Cmd+C 会变成复制文本
  await selectNode(page, imageNodeId);
  // 用「粘贴前后新增的节点 id」定位副本，不要靠排除法猜
  const beforePaste = await nodeIds(page, 'image-generation');
  await page.keyboard.press('Meta+c');
  await page.keyboard.press('Meta+v');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count + 1, nodesBefore + 1);
  const afterPaste = await nodeIds(page, 'image-generation');
  const pasted = afterPaste.find((id) => !beforePaste.includes(id));
  assert.ok(pasted, `粘贴后应出现新的生成节点：${afterPaste.join(',')}`);
  // 断言服务端已持久化的副本内容（比逐帧轮询 DOM 值稳定，也更能说明「副本拿到了设置」）
  const pastedPrompt = await page.evaluate(async ({ canvasId, nodeId }) => {
    const payload = await (await fetch(`/api/canvas/${canvasId}`)).json();
    return payload.canvas.graph.nodes.find((node) => node.id === nodeId)?.data?.prompt ?? null;
  }, { canvasId: new URL(page.url()).pathname.split('/').pop(), nodeId: pasted });
  assert.equal(pastedPrompt, '把 @参考1 放到客厅', '副本应保留复制时的提示词');

  // 13.5 拖动节点并撤销：在独立画布上验证，避免受前面累积历史的影响
  const dragCanvasId = await createCanvas(page, '拖拽撤销画布');
  const dragNodeId = await addNode(page, 'prompt');
  await applyLayout(page, { [dragNodeId]: { x: 120, y: 120 } });
  const positionBefore = await nodePosition(page, dragNodeId);
  const boxBefore = await nodeBox(page, dragNodeId);
  const surface = await surfaceBox(page);
  await moveNode(page, dragNodeId, {
    x: boxBefore.x - surface.x + 26,
    y: boxBefore.y - surface.y + 18,
  });
  const positionAfter = await nodePosition(page, dragNodeId);
  assert.notEqual(positionAfter, positionBefore, '拖动后画布坐标应发生变化');

  const historyDepth = async () => {
    const raw = await page.locator('[data-testid="undo"]').getAttribute('data-history');
    const [undoSteps, redoSteps] = String(raw).split('/').map(Number);
    return { undoSteps, redoSteps };
  };
  const before = await historyDepth();
  assert.equal(before.undoSteps, 1, '拖动应留下一个可撤销步骤');

  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(400);
  assert.equal(await nodePosition(page, dragNodeId), positionBefore, '撤销应回到拖动前的位置');
  assert.equal((await historyDepth()).redoSteps, 1, '撤销后应可以重做');

  await page.keyboard.press('Meta+Shift+z');
  await page.waitForTimeout(400);
  assert.equal(await nodePosition(page, dragNodeId), positionAfter, '重做应回到拖动后的位置');

  // 回到主画布继续后面的断言
  await page.goto(`${baseUrl}/canvas/${evidenceCanvasId}`);
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count, nodesBefore + 2);
  void dragCanvasId;

  // 13.6 IME 组合输入：拼音组合过程不能被提前提交成字母
  // （回归：受控值经 StoreUpdater 被动 effect 回传滞后一拍，组合期间 React 受控恢复
  // 会用旧值回写 DOM，每敲一键拼音就被固化；组合守卫要求组合结束才提交）
  const imeCanvasId = await createCanvas(page, 'IME 组合输入');
  const imePromptId = await addNode(page, 'prompt');
  const imeGenId = await addNode(page, 'image-generation');
  const cdp = await page.context().newCDPSession(page);
  /** 用 CDP 模拟真实输入法：逐键更新组合文本，最后提交候选。 */
  const imeInput = async (selector, committedText) => {
    await page.click(selector);
    for (const step of ['n', 'ni', 'nih', 'niha', 'nihao']) {
      await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
      await page.waitForTimeout(40);
    }
    await cdp.send('Input.insertText', { text: committedText });
    await page.waitForTimeout(80);
  };
  await imeInput(`.react-flow__node[data-id="${imePromptId}"] [data-testid="prompt-text"]`, '你好');
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${imePromptId}"] [data-testid="prompt-text"]`).inputValue(),
    '你好',
    '提示词文本域：IME 组合不应被拆成字母',
  );
  const imeTitle = page.locator(`.react-flow__node[data-id="${imePromptId}"] [data-testid="node-title"]`);
  await imeTitle.click();
  await imeTitle.dblclick();
  assert.equal(await page.locator('[data-testid="node-title-input"]').count(), 0, '单击或双击标题不得进入重命名');
  await imeTitle.click({ button: 'right' });
  await page.click('[data-testid="context-rename"]');
  const titleInput = page.locator('[data-testid="node-title-input"]');
  // Rename selects the existing title; explicitly move the caret to test appending Chinese.
  await titleInput.press('ArrowRight');
  await imeInput('[data-testid="node-title-input"]', '名称');
  assert.equal(
    await titleInput.inputValue(),
    '提示词名称',
    '节点标题：IME 组合不应被拆成字母',
  );
  await titleInput.press('Enter');
  assert.equal(await imeTitle.textContent(), '提示词名称');
  await imeTitle.click({ button: 'right' });
  await page.click('[data-testid="context-rename"]');
  await titleInput.fill('不应保存的名称');
  await titleInput.press('Escape');
  assert.equal(await imeTitle.textContent(), '提示词名称', 'Esc 取消不得保存草稿');
  await imeInput(`.react-flow__node[data-id="${imeGenId}"] [data-testid="generation-prompt"]`, '你好世界');
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${imeGenId}"] [data-testid="generation-prompt"]`).inputValue(),
    '你好世界',
    '生成节点提示词：IME 组合不应被拆成字母',
  );
  // 提交发生在 compositionend：保存后服务端图里必须是完整中文，而不是拼音残片
  await waitSaved(page);
  const savedIme = await page.evaluate(async ({ canvasId, promptId, genId }) => {
    const payload = await (await fetch(`/api/canvas/${canvasId}`)).json();
    const nodes = payload.canvas.graph.nodes;
    return {
      text: nodes.find((node) => node.id === promptId)?.data?.text ?? null,
      title: nodes.find((node) => node.id === promptId)?.data?.title ?? null,
      prompt: nodes.find((node) => node.id === genId)?.data?.prompt ?? null,
    };
  }, { canvasId: imeCanvasId, promptId: imePromptId, genId: imeGenId });
  assert.deepEqual(savedIme, { text: '你好', title: '提示词名称', prompt: '你好世界' },
    `IME 提交后的持久化内容不对：${JSON.stringify(savedIme)}`);

  // 回到主画布继续后面的断言
  await page.goto(`${baseUrl}/canvas/${evidenceCanvasId}`);
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count, nodesBefore + 2);

  // 14. 没有历史版本入口
  const bodyText = await page.locator('body').innerText();
  assert.equal(/历史版本|版本切换|恢复上一版/.test(bodyText), false, '首版不应出现历史版本入口');

  await waitSaved(page);
  const finalEdgeCount = await page.locator('.react-flow__edge').count();

  // 15. 刷新后恢复节点、连线与文本
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count, nodesBefore + 2);
  // 连线与文本可能比节点晚一帧渲染，等它们出现再断言
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count, finalEdgeCount);
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="generation-prompt"]`)?.value === '把 @参考1 放到客厅',
    imageNodeId,
  );

  await connectionDropSuite(page, pngA);
  assert.equal(runPosts.length, 0, '整个编辑流程不应产生生成请求');
  const edgeInteraction = await edgeInteractionSuite(page);
  return { canvasId: evidenceCanvasId, edgeInteraction };
}

async function selectionOverlayReproduction(page) {
  const canvasId = await createCanvas(page, '框选释放残留复现');
  const nodeId = await addNode(page, 'image-generation');
  await page.waitForSelector(`.react-flow__node[data-id="${nodeId}"] [data-testid="run-node"]`);
  await waitSaved(page);

  const surface = await surfaceBox(page);
  const start = await page.evaluate(({ box }) => {
    for (const yRatio of [0.12, 0.2, 0.78, 0.86]) {
      for (const xRatio of [0.12, 0.2, 0.78, 0.86]) {
        const point = { x: box.x + box.width * xRatio, y: box.y + box.height * yRatio };
        const element = document.elementFromPoint(point.x, point.y);
        if (element?.closest('.react-flow__pane') && !element.closest('.react-flow__node, button, input, textarea, select')) {
          return point;
        }
      }
    }
    throw new Error('找不到可开始框选的空白点');
  }, { box: surface });
  const end = {
    x: surface.x + surface.width - 20,
    y: surface.y + surface.height + 18,
  };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 16 });
  await page.mouse.up();
  await page.waitForTimeout(180);

  const residue = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="run-node"]');
    if (!(button instanceof HTMLElement)) throw new Error('找不到生成按钮');
    const rect = button.getBoundingClientRect();
    const selectors = '.react-flow__selection, .react-flow__selectionpane';
    const visibleSelection = [...document.querySelectorAll(selectors)].filter((element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    });
    const blockers = document.elementsFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      .map((element) => element.closest(selectors))
      .filter(Boolean);
    const stack = document.elementsFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      .slice(0, 8)
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        className: typeof element.className === 'string' ? element.className : '',
        pointerEvents: getComputedStyle(element).pointerEvents,
      }));
    return { visibleSelection: visibleSelection.length, blockers: blockers.length, stack };
  });
  assert.equal(residue.visibleSelection, 0, '框选拖出画布释放后不应残留选择矩形');
  assert.equal(residue.blockers, 0, '框选残留层不得覆盖生成按钮');

  const before = runPosts.length;
  const button = await page.locator(`.react-flow__node[data-id="${nodeId}"] [data-testid="run-node"]`).boundingBox();
  assert.ok(button);
  await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
  await waitUntil(
    () => runPosts.length === before + 1,
    10_000,
    50,
    `框选释放后的第一次生成点击被吞；命中栈：${JSON.stringify(residue.stack)}`,
  );
  return { ...residue, firstClickSubmitted: true, canvasId };
}

async function imeButtonShiftReproduction(page) {
  const canvasId = await createCanvas(page, '输入法按钮位移复现');
  const nodeId = await addNode(page, 'image-generation');
  await page.waitForSelector(`.react-flow__node[data-id="${nodeId}"] [data-testid="run-node"]`);
  await waitSaved(page);

  const inputSelector = `.react-flow__node[data-id="${nodeId}"] [data-testid="generation-prompt"]`;
  const buttonSelector = `.react-flow__node[data-id="${nodeId}"] [data-testid="run-node"]`;
  await page.click(inputSelector);
  const beforeBox = await page.locator(buttonSelector).boundingBox();
  assert.ok(beforeBox);
  const cdp = await page.context().newCDPSession(page);
  const composition = '这是输入法组合状态下的长文本用于推动生成按钮位移'.repeat(5);
  await cdp.send('Input.imeSetComposition', {
    text: composition,
    selectionStart: composition.length,
    selectionEnd: composition.length,
  });
  await page.waitForTimeout(120);
  const duringBox = await page.locator(buttonSelector).boundingBox();
  assert.ok(duringBox);
  await cdp.send('Input.insertText', { text: composition });
  await page.waitForTimeout(100);
  const afterBox = await page.locator(buttonSelector).boundingBox();
  assert.ok(afterBox);

  const before = runPosts.length;
  await page.mouse.click(afterBox.x + afterBox.width / 2, afterBox.y + afterBox.height / 2);
  await waitUntil(() => runPosts.length === before + 1, 10_000);
  return {
    canvasId,
    shifted: Math.abs(afterBox.y - beforeBox.y) > 2,
    beforeY: beforeBox.y,
    duringY: duringBox.y,
    afterY: afterBox.y,
    firstClickSubmitted: true,
  };
}

async function resilienceSuite(page) {
  // Ticket 07 asks for reproduction before any UI change. These two probes
  // intentionally fail if the suspected overlay/IME click loss is real.
  const selectionReproduction = await selectionOverlayReproduction(page);
  const imeReproduction = await imeButtonShiftReproduction(page);

  const defaultsCanvasId = await createCanvas(page, '新建节点默认参数');
  const imageNodeId = await addNode(page, 'image-generation');
  const videoNodeId = await addNode(page, 'video-generation');
  await waitSaved(page);
  const defaultsCanvas = await serverCanvas(page, defaultsCanvasId);
  const imageNode = defaultsCanvas.graph.nodes.find((node) => node.id === imageNodeId);
  const videoNode = defaultsCanvas.graph.nodes.find((node) => node.id === videoNodeId);
  assert.deepEqual(imageNode?.data.parameters, { ratio: '1:1' }, '图片生成节点创建时应带模型默认参数');
  assert.deepEqual(videoNode?.data.parameters, { durationSec: 5, withAudio: false }, '视频生成节点创建时应带模型默认参数');

  const lostResponseCanvasId = await createCanvas(page, '保存响应丢失后继续生成');
  const lostResponseNodeId = await addNode(page, 'image-generation');
  await waitSaved(page);
  let lostResponseIntercepted = false;
  const lostResponsePattern = `**/api/canvas/${lostResponseCanvasId}`;
  const lostResponseUrl = `${baseUrl}/api/canvas/${lostResponseCanvasId}`;
  const lostResponse502 = expectHttpStatus(lostResponseUrl, 'PATCH', 502, 1);
  const lostResponse409 = expectHttpStatus(lostResponseUrl, 'PATCH', 409, 1);
  await page.route(lostResponsePattern, async (route) => {
    const request = route.request();
    const payload = request.method() === 'PATCH' ? request.postDataJSON() : null;
    if (!payload?.graph || lostResponseIntercepted) {
      await route.continue();
      return;
    }
    lostResponseIntercepted = true;
    // 让服务端真实落库，但把成功响应替换成代理式非 JSON 502。
    await route.fetch();
    await route.fulfill({
      status: 502,
      contentType: 'text/html',
      body: '<html><body>Bad gateway</body></html>',
    });
  });
  const lostResponseRuns = runPosts.length;
  await fillPrompt(page, lostResponseNodeId, '保存响应丢失后仍只点一次生成');
  await domClick(page, `.react-flow__node[data-id="${lostResponseNodeId}"] [data-testid="run-node"]`);
  await waitUntil(() => runPosts.length === lostResponseRuns + 1, 20_000);
  assert.equal(lostResponseIntercepted, true, '测试必须真实命中一次“服务端已落库但响应 502”');
  assert.equal(await page.locator('[data-testid="save-conflict"]').count(), 0,
    '上次保存已落库时，重试撞 409 不应显示真实冲突横幅');
  await page.unroute(lostResponsePattern);
  await assertExpectedHttpError(lostResponse502, '丢失响应后的代理式 502');
  await assertExpectedHttpError(lostResponse409, '丢失响应后的真实 409');

  const persistentCanvasId = await createCanvas(page, '持续保存失败不生成');
  const persistentNodeId = await addNode(page, 'image-generation');
  await waitSaved(page);
  let persistentAttempts = 0;
  const persistentPattern = `**/api/canvas/${persistentCanvasId}`;
  const persistentUrl = `${baseUrl}/api/canvas/${persistentCanvasId}`;
  const persistent502 = expectHttpStatus(persistentUrl, 'PATCH', 502, 4);
  await page.route(persistentPattern, async (route) => {
    const request = route.request();
    const payload = request.method() === 'PATCH' ? request.postDataJSON() : null;
    if (!payload?.graph) {
      await route.continue();
      return;
    }
    persistentAttempts += 1;
    await route.fulfill({
      status: 502,
      contentType: 'text/html',
      body: '<html><body>Bad gateway</body></html>',
    });
  });
  const persistentRuns = runPosts.length;
  await fillPrompt(page, persistentNodeId, '持续失败时不得提交');
  await domClick(page, `.react-flow__node[data-id="${persistentNodeId}"] [data-testid="run-node"]`);
  await page.waitForFunction(() => {
    const message = document.querySelector('[data-testid="status-message"]');
    return message?.textContent?.includes('保存失败，未提交生成。') === true;
  }, null, { timeout: 20_000 });
  assert.equal(persistentAttempts, 4, '瞬时保存错误应首发后最多退避重试三次');
  assert.equal(runPosts.length, persistentRuns, '保存最终失败时不得提交生成');
  assert.equal(await page.locator('.sc-canvas-toast-error').count(), 1, '保存失败与未提交生成必须合并为一条提示');
  await page.unroute(persistentPattern);
  await assertExpectedHttpError(persistent502, '持续保存失败的四次 502');

  const retryEntryRuns = runPosts.length;
  await domClick(page, `.react-flow__node[data-id="${persistentNodeId}"] [data-testid="run-node"]`);
  await waitUntil(() => runPosts.length === retryEntryRuns + 1, 15_000);

  const submittingCanvasId = await createCanvas(page, '单击即时提交');
  const submittingNodeId = await addNode(page, 'image-generation');
  await waitSaved(page);
  let releaseRun;
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  let runIntercepted = false;
  const runPattern = `**/api/canvas/${submittingCanvasId}/runs`;
  await page.route(runPattern, async (route) => {
    runIntercepted = true;
    await runGate;
    await route.continue();
  });
  const submittingRuns = runPosts.length;
  try {
    await domClick(page, `.react-flow__node[data-id="${submittingNodeId}"] [data-testid="run-node"]`);
    await waitUntil(() => runIntercepted, 10_000);
    const button = page.locator(`.react-flow__node[data-id="${submittingNodeId}"] [data-testid="run-node"]`);
    await page.waitForFunction((selector) => {
      const element = document.querySelector(selector);
      return element?.textContent?.includes('提交中…') === true
        && element instanceof HTMLButtonElement
        && element.disabled;
    }, `.react-flow__node[data-id="${submittingNodeId}"] [data-testid="run-node"]`, { timeout: 2_000 });
    await domClick(page, `.react-flow__node[data-id="${submittingNodeId}"] [data-testid="run-node"]`);
    await page.waitForTimeout(180);
    assert.equal(runPosts.length, submittingRuns + 1, '提交中再次点击不得重复提交');
    assert.equal(await button.isDisabled(), true, '生成提交期间按钮必须禁用');
  } finally {
    releaseRun?.();
  }
  await waitUntil(() => runPosts.length === submittingRuns + 1, 15_000);
  await page.unroute(runPattern);

  const conflictCanvasId = await createCanvas(page, '上次保存不一致保留草稿');
  const conflictNodeId = await addNode(page, 'image-generation');
  await waitSaved(page);
  let conflictIntercepted = false;
  const conflictPattern = `**/api/canvas/${conflictCanvasId}`;
  const conflictUrl = `${baseUrl}/api/canvas/${conflictCanvasId}`;
  const conflict502 = expectHttpStatus(conflictUrl, 'PATCH', 502, 1);
  const conflict409 = expectHttpStatus(conflictUrl, 'PATCH', 409, 1);
  await page.route(conflictPattern, async (route) => {
    const request = route.request();
    const payload = request.method() === 'PATCH' ? request.postDataJSON() : null;
    if (!payload?.graph || conflictIntercepted) {
      await route.continue();
      return;
    }
    conflictIntercepted = true;
    const generation = payload.graph.nodes.find((node) => node.kind === 'image-generation');
    generation.data.title = '另一个窗口改过的标题';
    await route.fetch({ postData: JSON.stringify(payload) });
    await route.fulfill({
      status: 502,
      contentType: 'text/html',
      body: '<html><body>Bad gateway</body></html>',
    });
  });
  const conflictRuns = runPosts.length;
  const localPrompt = '本地草稿必须保留';
  await fillPrompt(page, conflictNodeId, localPrompt);
  await domClick(page, `.react-flow__node[data-id="${conflictNodeId}"] [data-testid="run-node"]`);
  await page.waitForSelector('[data-testid="save-conflict"]', { timeout: 20_000 });
  assert.equal(runPosts.length, conflictRuns, '真实保存冲突时不得提交生成');
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${conflictNodeId}"] [data-testid="generation-prompt"]`).inputValue(),
    localPrompt,
    '真实冲突不得用服务端图覆盖本地草稿',
  );
  const conflictServer = await serverCanvas(page, conflictCanvasId);
  assert.equal(
    conflictServer.graph.nodes.find((node) => node.id === conflictNodeId)?.data?.title,
    '另一个窗口改过的标题',
  );
  await page.unroute(conflictPattern);
  await assertExpectedHttpError(conflict502, '真实冲突前的丢失响应 502');
  await assertExpectedHttpError(conflict409, '真实冲突的 409');

  return {
    selectionReproduction,
    imeReproduction,
    nodeDefaults: true,
    lostResponseRetry: true,
    persistentSaveFailure: { attempts: persistentAttempts, retryEntrySubmitted: true },
    instantSubmitting: true,
    trueConflictPreservedDraft: true,
  };
}

async function connectionDropSuite(page, imagePath) {
  await createCanvas(page, '整框连线与快捷新建');
  const materialId = await addMaterialWithImage(page, imagePath);
  const generationId = await addNode(page, 'image-generation');
  const promptId = await addNode(page, 'prompt');
  await selectModel(page, generationId, 'fixture-image-edit');
  await applyLayout(page, {
    [materialId]: { x: 60, y: 80 },
    [promptId]: { x: 60, y: 420 },
    [generationId]: { x: 560, y: 90 },
  });

  const surface = await surfaceBox(page);
  await page.mouse.move(surface.x + 8, surface.y + 8);
  const sourcePort = page.locator(
    `.react-flow__node[data-id="${materialId}"] [data-testid="connection-handle-source"]`,
  );
  const idlePort = await sourcePort.evaluate((element) => {
    const glyph = element.querySelector('.sc-canvas-port-glyph');
    return {
      width: getComputedStyle(element).width,
      height: getComputedStyle(element).height,
      opacity: Number(getComputedStyle(element).opacity),
      glyphWidth: glyph ? getComputedStyle(glyph).width : null,
      glyphHeight: glyph ? getComputedStyle(glyph).height : null,
      glyphText: glyph?.textContent,
      glyphBackground: glyph ? getComputedStyle(glyph).backgroundColor : null,
    };
  });
  assert.deepEqual(
    {
      width: idlePort.width,
      height: idlePort.height,
      glyphWidth: idlePort.glyphWidth,
      glyphHeight: idlePort.glyphHeight,
      glyphText: idlePort.glyphText,
    },
    { width: '28px', height: '28px', glyphWidth: '20px', glyphHeight: '20px', glyphText: '+' },
    '连接锚点必须是 28px 热区内的 20px + 圆圈',
  );
  assert.ok(idlePort.opacity < 1, '未悬停节点时连接锚点应保持低存在感');
  await page.locator(`.react-flow__node[data-id="${materialId}"]`).hover();
  await page.waitForTimeout(220);
  const hoverOpacity = Number(await sourcePort.evaluate((element) => getComputedStyle(element).opacity));
  assert.equal(hoverOpacity, 1, '悬停节点时连接锚点必须清晰可见');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  const darkGlyphBackground = await sourcePort.locator('.sc-canvas-port-glyph').evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  assert.notEqual(darkGlyphBackground, idlePort.glyphBackground, '连接锚点必须随深浅主题切换背景令牌');
  assert.notEqual(darkGlyphBackground, 'rgba(0, 0, 0, 0)', '深色下连接锚点不得变成透明背景');

  const generationCardPoint = await cardPoint(page, generationId, 0.56, 0.46);
  await dragFromHandleToPoint(page, materialId, 'source', generationCardPoint, async () => {
    await page.waitForSelector(
      `.react-flow__node[data-id="${generationId}"] [data-connect-status="valid"]`,
      { timeout: 5000 },
    );
    assert.match(
      await page.locator(`.react-flow__node[data-id="${generationId}"] [data-testid="connect-target-hint"]`).innerText(),
      /松手接入 · @参考1/,
    );
    assert.equal(
      await page.locator('[data-testid="connection-preview-line"]').getAttribute('data-connection-status'),
      'valid',
    );
  });
  await page.waitForFunction(
    (id) => document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-reference]`).length === 1,
    generationId,
  );
  assert.equal(await page.locator('.react-flow__edge').count(), 1, '整卡命中应只提交一条正式连线');

  const edgeCount = await page.locator('.react-flow__edge').count();
  await dragFromHandleToPoint(page, materialId, 'source', generationCardPoint, async () => {
    await page.waitForSelector(
      `.react-flow__node[data-id="${generationId}"] [data-connect-status="invalid"]`,
      { timeout: 5000 },
    );
    assert.match(await page.locator('[data-testid="connect-reject-hint"]').innerText(), /已经连接/);
    assert.equal(await page.locator('[data-testid="connection-menu"]').count(), 0);
  });
  assert.equal(await page.locator('.react-flow__edge').count(), edgeCount, '重复连接不得落边');
  assert.equal(await page.locator('[data-testid="connection-menu"]').count(), 0, '无效节点落点不得弹空白菜单');
  await page.waitForFunction(() => document.querySelector('[data-testid="status-message"]')?.textContent?.includes('无法接入'));

  const promptCardPoint = await cardPoint(page, promptId, 0.54, 0.42);
  await dragFromHandleToPoint(page, generationId, 'target', promptCardPoint, async () => {
    await page.waitForSelector(
      `.react-flow__node[data-id="${promptId}"] [data-connect-status="valid"]`,
      { timeout: 5000 },
    );
    assert.equal(
      await page.locator(`.react-flow__node[data-id="${promptId}"] [data-testid="connect-target-hint"]`).innerText(),
      '松手关联提示词',
    );
  });
  await page.waitForFunction(
    (id) => (
      document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-reference]`).length === 1
      && document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-testid^="attached-prompt-ref-"]`).length === 1
    ),
    generationId,
  );
  assert.equal(await page.locator('.react-flow__edge').count(), 2, '反向拉线必须归一为来源 → 生成节点');

  const invalidEdgeCount = await page.locator('.react-flow__edge').count();
  const materialCardPoint = await cardPoint(page, materialId, 0.5, 0.42);
  await dragFromHandleToPoint(page, promptId, 'source', materialCardPoint, async () => {
    await page.waitForSelector(
      `.react-flow__node[data-id="${materialId}"] [data-connect-status="invalid"]`,
      { timeout: 5000 },
    );
    assert.match(await page.locator('[data-testid="connect-reject-hint"]').innerText(), /只有生成节点接受输入/);
  });
  assert.equal(await page.locator('.react-flow__edge').count(), invalidEdgeCount, '非生成目标不得落边');
  assert.equal(await page.locator('[data-testid="connection-menu"]').count(), 0);

  const generationSource = page.locator(
    `.react-flow__node[data-id="${generationId}"] [data-testid="connection-handle-source"]`,
  );
  await generationSource.click();
  await page.waitForSelector('[data-testid="connection-menu"]');
  await page.waitForTimeout(250);
  assert.equal(await page.locator('[data-testid="connection-menu"]').count(), 1, '单击 + 后菜单不得被合成点击误关');
  await page.waitForSelector('[data-testid="connection-pending-line"]');
  assert.deepEqual(
    await page.locator('[data-testid="connection-menu"] [data-testid^="menu-"]').evaluateAll(
      (elements) => elements.map((element) => element.getAttribute('data-testid')),
    ),
    ['menu-image-generation', 'menu-video-generation'],
    '下游新建菜单必须按来源端口过滤',
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="connection-menu"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="connection-pending-line"]', { state: 'detached' });

  await generationSource.click();
  await page.waitForSelector('[data-testid="connection-menu"]');
  await page.mouse.click(surface.x + surface.width / 2, surface.y + surface.height - 30);
  await page.waitForSelector('[data-testid="connection-menu"]', { state: 'detached' });
  await page.waitForSelector('[data-testid="connection-pending-line"]', { state: 'detached' });

  await generationSource.click();
  await page.waitForSelector('[data-testid="connection-menu"]');
  const before = await nodeIds(page, 'video-generation');
  const nodesBefore = await page.locator('.react-flow__node').count();
  const edgesBefore = await page.locator('.react-flow__edge').count();
  await page.click('[data-testid="menu-video-generation"]');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count + 1, nodesBefore);
  const createdVideo = (await nodeIds(page, 'video-generation')).find((id) => !before.includes(id));
  assert.ok(createdVideo, '菜单应创建视频生成节点');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__edge').length === count + 1, edgesBefore);
  assert.equal(await page.locator('[data-testid="connection-menu"]').count(), 0);
  assert.equal(await page.locator('[data-testid="connection-pending-line"]').count(), 0);
  assert.equal(await page.locator(`.react-flow__node[data-id="${createdVideo}"] [data-reference]`).count(), 1);
  assert.notEqual(
    await page.locator(`.react-flow__node[data-id="${createdVideo}"] [data-testid="model-select"]`).inputValue(),
    '',
    '新建生成节点必须自动选中默认模型',
  );
  const sourcePosition = (await nodePosition(page, generationId)).split(',').map(Number);
  const createdPosition = (await nodePosition(page, createdVideo)).split(',').map(Number);
  assert.ok(createdPosition[0] > sourcePosition[0], '快捷新建节点必须落在来源右侧的挂线落点');
  const screenshot = path.join(repoRoot, 'outputs', 'canvas-validation', 'connection-drop.png');
  await page.screenshot({ path: screenshot });
  return {
    anchors: true,
    wholeCard: true,
    reverse: true,
    rejection: true,
    clickPlus: true,
    pendingPreview: true,
    createdModel: true,
    screenshot,
  };
}

async function executionSuite(page) {
  const resultTimeoutMs = 140_000;
  const pngPath = path.join(fixtureDir, '执行验证.png');
  fs.writeFileSync(pngPath, await sharp({ create: { width: 40, height: 40, channels: 3, background: '#2f6f4f' } }).png().toBuffer());

  await createCanvas(page, '执行验证画布');
  runPosts.length = 0;

  const materialId = await addMaterialWithImage(page, pngPath);

  const imageId = await addNode(page, 'image-generation');
  await selectModel(page, imageId, 'fixture-image-edit');
  await fillPrompt(page, imageId, '改场景');
  await connect(page, materialId, imageId);

  const videoId = await addNode(page, 'video-generation');
  await selectModel(page, videoId, 'fixture-video');
  await fillPrompt(page, videoId, '慢慢推进镜头');

  await applyLayout(page, {
    [materialId]: { x: 0, y: 0 },
    [imageId]: { x: 420, y: 0 },
    [videoId]: { x: 420, y: 480 },
  });
  await connect(page, materialId, imageId);
  await connect(page, materialId, videoId);

  await waitSaved(page);

  // 同时启动图片与视频任务
  await page.click(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  assert.notEqual(
    await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
    'run-node',
    '点击生成后按钮必须失焦，防止空格重复触发',
  );
  await page.click(`.react-flow__node[data-id="${videoId}"] [data-testid="run-node"]`);
  await page.waitForFunction(
    ({ image, video }) => Boolean(
      document.querySelector(`.react-flow__node[data-id="${image}"] [data-canvas-status]`)
      && document.querySelector(`.react-flow__node[data-id="${video}"] [data-canvas-status]`),
    ),
    { image: imageId, video: videoId },
    { timeout: 15_000 },
  );

  // 任务运行时画布继续可编辑，且轮询不夺输入
  const promptSelector = `.react-flow__node[data-id="${imageId}"] [data-testid="generation-prompt"]`;
  await page.click(promptSelector);
  await page.keyboard.press('End');
  await page.keyboard.type('（运行中继续编辑）');
  const typedText = await page.inputValue(promptSelector);
  assert.ok(typedText.includes('运行中继续编辑'));
  await page.waitForTimeout(3_500);
  assert.equal(await page.inputValue(promptSelector), typedText, '任务轮询不得覆盖正在编辑的草稿');

  // 两个任务都要出结果
  await waitForResult(page, imageId, 'image', resultTimeoutMs);
  await waitForResult(page, videoId, 'video', resultTimeoutMs);
  const firstResult = await nodeAttribute(page, imageId, 'data-canvas-result');
  assert.ok(firstResult);
  assert.equal(runPosts.length, 2, `同时启动图片与视频应各产生一次运行请求：${runPosts.join(',')}`);

  // 复制时固定当前画面：粘贴前原节点再生成新结果，副本不受影响
  await selectNode(page, imageId);
  await page.keyboard.press('Meta+c');
  await page.click(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  await page.waitForFunction(
    ({ id, previous }) => {
      const value = document.querySelector(`.react-flow__node[data-id="${id}"] [data-canvas-result]`)?.getAttribute('data-canvas-result');
      return Boolean(value) && value !== previous;
    },
    { id: imageId, previous: firstResult },
    { timeout: resultTimeoutMs },
  );
  const secondResult = await nodeAttribute(page, imageId, 'data-canvas-result');

  const nodesBeforePaste = await page.locator('.react-flow__node').count();
  await page.keyboard.press('Meta+v');
  await page.waitForFunction((count) => document.querySelectorAll('.react-flow__node').length === count + 1, nodesBeforePaste);
  const pasted = (await nodeIds(page, 'image-generation')).find((id) => id !== imageId);
  assert.ok(pasted);
  assert.equal(await nodeAttribute(page, pasted, 'data-canvas-result'), firstResult);
  assert.notEqual(firstResult, secondResult);
  // 副本不复制运行中的任务
  await page.waitForSelector(`.react-flow__node[data-id="${pasted}"] [data-canvas-status]`, { state: 'detached' });

  // 刷新后结果与编辑都在
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await waitForResult(page, imageId, 'image', resultTimeoutMs);
  assert.equal(await nodeAttribute(page, imageId, 'data-canvas-result'), secondResult);

  // v2 并发多变体：×4 提交、运行中连击追加、候选列表与本地预览切换
  // 运行中节点随轮询持续重渲染，Playwright click 会等不到稳定，统一用 DOM 事件点击
  const domClick = async (selector) => {
    await page.evaluate((sel) => {
      document.querySelector(sel)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }, selector);
  };
  const variantSpec = await openSpecPanel(page, imageId);
  await variantSpec.locator('[data-testid="variant-count"] button[aria-label="生成 4 个变体"]')
    .evaluate((button) => button.click());
  await closeSpecPanel(page);
  await domClick(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  // 4 个变体并行运行：按钮变「追加变体」，徽章行显示 4 个变体
  await page.waitForFunction(
    (id) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="run-node"]`)?.textContent?.includes('追加变体'),
    imageId,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    (id) => document.querySelectorAll(`.react-flow__node[data-id="${id}"] [data-testid="variant-status-row"] span`).length === 4,
    imageId,
    { timeout: 15_000 },
  );
  // 运行中连击 run-node：v1 语义会报 node_busy，v2 应追加成功（不报错）
  runPosts.length = 0;
  await domClick(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  await page.waitForFunction(
    (id) => !document.querySelector(`.react-flow__node[data-id="${id}"] [data-canvas-status]`),
    imageId,
    { timeout: resultTimeoutMs },
  );
  assert.equal(runPosts.length, 1, `运行中连击应成功追加一次运行请求：${runPosts.join(',')}`);

  // 多变体全部物化：图片历史 2 次（首次 + 再生成）+ 本次 4 + 追加 4 = 10 个产物，
  // 另有视频节点的 1 个产物也会飞出，共 11 个物化素材节点 + 1 个手动上传 = 12 个
  await page.waitForFunction(
    () => document.querySelectorAll('.react-flow__node:has([data-node-kind="material"])').length === 12,
    null,
    { timeout: resultTimeoutMs },
  );
  const mainBefore = await nodeAttribute(page, imageId, 'data-canvas-result');
  assert.ok(mainBefore);

  // 刷新后物化节点与主结果都在
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await waitForResult(page, imageId, 'image', resultTimeoutMs);
  assert.equal(await nodeAttribute(page, imageId, 'data-canvas-result'), mainBefore);
  await page.waitForFunction(
    () => document.querySelectorAll('.react-flow__node:has([data-node-kind="material"])').length === 12,
    null,
    { timeout: 15_000 },
  );

  // 三态主题：切到深色与浅色后画布都仍然可用
  async function chooseTheme(label) {
    await page.click('button[aria-label="外观设置"]');
    await page.click(`[role="menuitemradio"]:has-text("${label}")`);
    await page.waitForTimeout(300);
  }
  const initialTheme = await page.getAttribute('html', 'data-theme');
  await chooseTheme('深色');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
  assert.ok(await page.locator('.react-flow__node').count() > 0, '深色下画布仍应渲染节点');
  await chooseTheme('浅色');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  assert.ok(await page.locator('.react-flow__node').count() > 0, '浅色下画布仍应渲染节点');
  await chooseTheme('跟随系统');
  assert.notEqual(await page.getAttribute('html', 'data-theme'), null);
  // API 返回附属尾帧后，无需点击按钮即自动物化；轮询与重载不重复添加。
  const canvasId = new URL(page.url()).pathname.split('/').pop();
  // 尾帧必须使用未被现有素材节点占用的资产身份，才能覆盖真正的自动物化路径。
  const tailAssetId = 'execution-tail-frame';
  const tailImageBytes = fs.readFileSync(pngPath);
  await page.route('**/api/canvas/assets/execution-tail-frame*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: tailImageBytes });
  });
  const canvasUrl = new RegExp(`/api/canvas/${canvasId}(?:\\?|$)`);
  await page.route(canvasUrl, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const value = await response.json();
    value.canvas.nodeCandidates = value.canvas.nodeCandidates.map((candidate) => candidate.nodeId === videoId ? { ...candidate, tailAssetId } : candidate);
    await route.fulfill({ response, json: value });
  });
  const tailNodes = page.locator('.react-flow__node:has([data-node-kind="material"])').filter({ has: page.locator('[data-testid="node-title"]', { hasText: '尾帧' }) });
  await tailNodes.first().waitFor({ timeout: 15_000 });
  assert.equal(await tailNodes.count(), 1);
  await waitSaved(page);
  await page.waitForTimeout(3_200);
  assert.equal(await tailNodes.count(), 1, '持续轮询不重复展开尾帧');
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await tailNodes.first().waitFor({ timeout: 15_000 });
  assert.equal(await tailNodes.count(), 1, '重载后保留尾帧，不重复展开');
  await page.waitForFunction((assetId) => {
    const image = document.querySelector(`img[src*="${assetId}"]`);
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
  }, tailAssetId, { timeout: 15_000 });
  await page.unroute(canvasUrl);
  // Keep the synthetic tail asset route alive for the page lifetime: React Flow may
  // re-request its thumbnail during later suites, and unregistering it produces a
  // cross-suite 404 that the global browser-error guard correctly rejects.
  return { canvasId, initialTheme, automaticTail: true };
}

/**
 * T5 recovery：用「首次下载失败」的 fixture 制造真实故障，
 * 在浏览器里走补下载路径，验证不重新生成、结果最终落到原节点。
 */
async function recoverySuite(page) {
  const pngPath = path.join(fixtureDir, '恢复验证.png');
  fs.writeFileSync(pngPath, await sharp({ create: { width: 36, height: 36, channels: 3, background: '#6b5b95' } }).png().toBuffer());

  await createCanvas(page, '恢复验证画布');
  runPosts.length = 0;

  const materialId = await addMaterialWithImage(page, pngPath);
  const imageId = await addNode(page, 'image-generation');
  await selectModel(page, imageId, 'fixture-image-edit');
  await fillPrompt(page, imageId, '改场景');
  await applyLayout(page, {
    [materialId]: { x: 0, y: 0 },
    [imageId]: { x: 420, y: 0 },
  });
  await connect(page, materialId, imageId);
  await waitSaved(page);

  await page.click(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  // 首次下载失败：节点显示「下载失败」并给出补下载入口
  await page.waitForSelector(`.react-flow__node[data-id="${imageId}"] [data-canvas-status="download_failed"]`, { timeout: 140_000 });
  assert.equal(
    await page.locator(`.react-flow__node[data-id="${imageId}"] [data-testid="retry-download"]`).count(),
    1,
    '下载失败必须提供补下载入口',
  );
  assert.equal(await page.locator(`.react-flow__node[data-id="${imageId}"] [data-canvas-result]`).count(), 0);
  assert.equal(runPosts.length, 1, '失败与重试都不应新增生成请求');

  await page.click(`.react-flow__node[data-id="${imageId}"] [data-testid="retry-download"]`);
  await waitForResult(page, imageId, 'image', 140_000);
  // 补下载走原任务：没有新的运行请求
  assert.equal(runPosts.length, 1, '补下载不得新增生成调用');

  // 刷新后结果仍在（本地产物已保存）
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await waitForResult(page, imageId, 'image', 20_000);
  const canvasId = new URL(page.url()).pathname.split('/').pop();
  const logsResponse = await fetch(`${baseUrl}/api/canvas/${canvasId}/logs`);
  assert.equal(logsResponse.headers.get('cache-control'), 'no-store');
  const logs = await logsResponse.json();
  for (const text of ['进入队列', '准备素材', '向供应商提交', '查询生成进度', '产物下载失败', '生成完成']) {
    assert.ok(logs.some((log) => log.message.includes(text)), `缺少阶段日志：${text}`);
  }
  const taskId = logs.find((log) => log.level === 'error').jobId;
  await page.keyboard.press('ControlOrMeta+a');
  assert.ok(await page.locator('.react-flow__node.selected').count() > 0);
  const nodesBeforeLogReview = await page.locator('.react-flow__node').count();
  await page.click('[data-testid="toggle-logs"]');
  const drawer = page.getByRole('dialog', { name: '运行日志' });
  await drawer.getByText('生成完成', { exact: false }).waitFor();
  await page.keyboard.press('Delete');
  assert.equal(await page.locator('.react-flow__node').count(), nodesBeforeLogReview, '日志查看时不响应画布删除快捷键');
  assert.ok(await drawer.getByText('产物下载失败', { exact: false }).count() > 0, '恢复后仍能查看原失败');
  await drawer.getByRole('button', { name: /^ERROR/ }).click();
  assert.equal(await drawer.getByText('生成完成', { exact: false }).count(), 0);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await drawer.getByTitle('复制错误日志', { exact: true }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /产物下载失败/);
  assert.ok(!copied.includes('生成完成'));
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await page.click('[data-testid="toggle-tasks"]');
  await page.click(`[data-testid="task-logs-${taskId}"]`);
  await drawer.getByText('生成完成', { exact: false }).waitFor();
  await page.screenshot({ path: '/tmp/canvas-task-logs.png' });
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  const otherCanvasId = await createCanvas(page, '日志隔离验证');
  const scoped = await (await fetch(`${baseUrl}/api/canvas/${otherCanvasId}/logs?jobId=${taskId}`)).json();
  assert.deepEqual(scoped, [], '单任务查询保持画布隔离');
  return { canvasId, taskId, logCount: logs.length, logCopy: true, scopeIsolation: true };
}

/**
 * T6 export：单文件下载、图片放大、框选打包 ZIP。
 * 断言的是真实下载到的 ZIP 内容，不是界面文案。
 */
async function exportSuite(page) {
  const pngPath = path.join(fixtureDir, '导出验证.png');
  fs.writeFileSync(pngPath, await sharp({ create: { width: 44, height: 44, channels: 3, background: '#2f7f6f' } }).png().toBuffer());

  await createCanvas(page, '导出验证画布');
  const materialId = await addMaterialWithImage(page, pngPath);
  const imageId = await addNode(page, 'image-generation');
  await selectModel(page, imageId, 'fixture-image-edit');
  await fillPrompt(page, imageId, '改场景');
  await applyLayout(page, { [materialId]: { x: 0, y: 0 }, [imageId]: { x: 420, y: 0 } });
  await connect(page, materialId, imageId);
  await waitSaved(page);

  await page.click(`.react-flow__node[data-id="${imageId}"] [data-testid="run-node"]`);
  // 此夹具在第 3 次查询返回结果，生产调度每 30 秒查询一次。
  await waitForResult(page, imageId, 'image', 120_000);

  // 单个成品下载：物化素材节点上的链接指向 ?download=1，响应带 attachment 与真实成品字节
  const resultAssetId = await nodeAttribute(page, imageId, 'data-canvas-result');
  const downloadHref = await page.getAttribute(
    `[data-testid="download-material"][href*="${resultAssetId}"]`,
    'href',
  );
  assert.ok(downloadHref?.includes('?download=1'), `下载链接应指向成品：${downloadHref}`);
  const single = await page.evaluate(async (href) => {
    const response = await fetch(href);
    const buffer = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      contentDisposition: response.headers.get('content-disposition'),
      contentType: response.headers.get('content-type'),
      head: [...buffer.subarray(0, 4)],
      size: buffer.byteLength,
    };
  }, downloadHref);
  assert.equal(single.status, 200);
  assert.match(String(single.contentDisposition), /attachment/);
  assert.equal(single.contentType, 'image/png');
  assert.deepEqual(single.head, [0x89, 0x50, 0x4e, 0x47], '下载的应是真实 PNG 成品');
  assert.ok(single.size > 0);

  const notice = page.getByRole('region', { name: '已完成任务' });
  await notice.getByText('1 项任务').waitFor();
  await notice.getByText(/图片 · 耗时 \d+S/).waitFor();
  await page.getByRole('button', { name: '关闭生成成功提醒' }).click();

  // React Flow 的节点包含 transform；预览必须占满窗口，并隔离画布快捷键。
  const resultNode = page.locator(`.react-flow__node:has(img[src*="${resultAssetId}"])`);
  const thumbnail = resultNode.getByTestId('material-image');
  const lightbox = page.getByRole('dialog', { name: '图片全屏预览' });
  await page.click('[data-testid="fit-view"]');
  await page.waitForTimeout(250);
  const viewportBefore = await readViewportTransform(page);
  await thumbnail.evaluate((element) => element.click());
  await lightbox.waitFor();
  assert.deepEqual(await lightbox.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
  assert.equal(await lightbox.locator('img').getAttribute('src'), await thumbnail.getAttribute('src'));
  const selectedBefore = await resultNode.evaluate(node => node.classList.contains('selected'));
  await page.keyboard.press('Delete');
  await page.keyboard.press('Escape');
  await lightbox.waitFor({ state: 'detached' });
  assert.equal(await resultNode.evaluate(node => node.classList.contains('selected')), selectedBefore);
  assertViewportClose(await readViewportTransform(page), viewportBefore, '退出预览回到原画布视口');
  await thumbnail.click();
  await lightbox.getByRole('button', { name: '关闭全屏预览' }).click();
  await lightbox.waitFor({ state: 'detached' });
  await thumbnail.click();
  await lightbox.click({ position: { x: 4, y: 4 } });
  await lightbox.waitFor({ state: 'detached' });

  // 框选打包：选中节点 → 打包选中 → 拿到 ZIP
  await selectNode(page, imageId);
  const [zip] = await Promise.all([
    page.waitForEvent('download'),
    page.click('[data-testid="export-selection"]'),
  ]);
  const zipPath = await zip.path();
  const zipBytes = fs.readFileSync(zipPath);
  assert.deepEqual([...zipBytes.subarray(0, 2)].map((byte) => String.fromCharCode(byte)).join(''), 'PK', '导出应是 ZIP');
  const names = [];
  let offset = 0;
  while (offset < zipBytes.length - 4) {
    if (zipBytes.readUInt32LE(offset) === 0x04034b50) {
      const nameLength = zipBytes.readUInt16LE(offset + 26);
      const extraLength = zipBytes.readUInt16LE(offset + 28);
      names.push(zipBytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8'));
      offset += 30 + nameLength + extraLength + zipBytes.readUInt32LE(offset + 18);
      continue;
    }
    offset += 1;
  }
  assert.ok(names.includes('manifest.json'), `ZIP 应包含 manifest.json：${names.join(',')}`);
  assert.equal(names.some((name) => name.endsWith('.png')), true, 'ZIP 应包含选中的成品');

  // 任务抽屉：说明失败原因与跨画布入口（这里只验证抽屉可用与节点定位）
  await page.click('[data-testid="toggle-tasks"]');
  await page.waitForSelector('[data-testid="task-drawer"]');
  assert.ok(await page.locator('[data-testid^="task-"]').count() > 0, '任务抽屉应列出任务');

  return { canvasId: new URL(page.url()).pathname.split('/').pop(), zipEntries: names.length };
}

/**
 * review 回归：覆盖保存期间编辑、跨页面 revision、视口持久化，以及过期运行请求。
 * 这些用例都走真实 standalone 服务与 Playwright 页面，不以源码匹配代替行为证据。
 */
async function regressionSuite(page) {
  const pngPath = path.join(fixtureDir, '回归素材.png');
  fs.writeFileSync(pngPath, await sharp({ create: { width: 40, height: 40, channels: 3, background: '#536d8a' } }).png().toBuffer());

  // 1. 首次 PATCH 延迟超过 debounce，期间的新编辑必须触发补保存。
  const delayedCanvasId = await createCanvas(page, '保存延迟回归');
  const delayedPromptId = await addNode(page, 'prompt');
  let delayedPatchSeen = false;
  let releaseDelayedPatch;
  const delayedPatch = new Promise((resolve) => { releaseDelayedPatch = resolve; });
  const delayedRoute = new RegExp(`/api/canvas/${delayedCanvasId}$`);
  await page.route(delayedRoute, async (route) => {
    const request = route.request();
    if (!delayedPatchSeen && request.method() === 'PATCH') {
      let body = {};
      try { body = JSON.parse(request.postData() ?? '{}'); } catch { body = {}; }
      if (body.graph) {
        delayedPatchSeen = true;
        await delayedPatch;
      }
    }
    await route.continue();
  });
  await fillTextPrompt(page, delayedPromptId, '第一版内容');
  for (let attempt = 0; attempt < 30 && !delayedPatchSeen; attempt += 1) await page.waitForTimeout(100);
  assert.equal(delayedPatchSeen, true, '应捕获到被延迟的首个图 PATCH');
  await fillTextPrompt(page, delayedPromptId, '延迟期间的新内容');
  releaseDelayedPatch();
  await waitSaved(page);
  await page.unroute(delayedRoute);
  const delayedSaved = await page.evaluate(async ({ id, nodeId }) => {
    const payload = await (await fetch(`/api/canvas/${id}`)).json();
    return payload.canvas.graph.nodes.find((node) => node.id === nodeId)?.data?.text ?? null;
  }, { id: delayedCanvasId, nodeId: delayedPromptId });
  assert.equal(delayedSaved, '延迟期间的新内容', '延迟 PATCH 放行后服务端应保存最新内容');
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction(({ id, text }) => (
    document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="prompt-text"]`)?.value === text
  ), { id: delayedPromptId, text: '延迟期间的新内容' });

  // 1.5. 分支预览后修改图定义，第一次确认只更新指纹与预览，不直接扩大任务范围。
  const branchCanvasId = await createCanvas(page, '分支预览重验回归');
  const branchMaterialId = await addMaterialWithImage(page, pngPath);
  const branchImageId = await addNode(page, 'image-generation');
  await selectModel(page, branchImageId, 'fixture-image-edit');
  await fillPrompt(page, branchImageId, '分支预览样本');
  await connect(page, branchMaterialId, branchImageId);
  await waitSaved(page);
  await page.click(`.react-flow__node[data-id="${branchImageId}"]`, { button: 'right' });
  await page.click('[data-testid="context-run-branch"]');
  await page.waitForSelector('[data-testid="branch-preview"]');
  const branchTasksBefore = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas.tasks.length, branchCanvasId);
  await page.click('[data-testid="add-prompt"]');
  await waitSaved(page);
  await page.click('[data-testid="confirm-branch"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="status-message"]')?.textContent?.includes('再次确认启动'),
    null,
    { timeout: 15_000 },
  );
  const branchTasksAfter = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas.tasks.length, branchCanvasId);
  assert.equal(branchTasksAfter, branchTasksBefore, '分支预览变更后首次确认不得直接创建任务');

  // 2. B 页面提交后，A 只收到运行投影轮询；A 的旧基准保存必须 409 且保留本地内容。
  const concurrentCanvasId = await createCanvas(page, '跨页面 revision 回归');
  const concurrentPromptId = await addNode(page, 'prompt');
  await fillTextPrompt(page, concurrentPromptId, 'A 初始内容');
  await waitSaved(page);
  const pageB = await page.context().newPage();
  try {
    await pageB.goto(`${baseUrl}/canvas/${concurrentCanvasId}`);
    await pageB.waitForSelector('[data-testid="canvas-editor"]');
    await pageB.waitForFunction((id) => document.querySelector(`.react-flow__node[data-id="${id}"]`), concurrentPromptId);
    await fillTextPrompt(pageB, concurrentPromptId, 'B 已提交内容');
    await waitSaved(pageB);
    await page.waitForTimeout(2_000);
    const concurrentConflictExpectation = expectHttpError(
      `${baseUrl}/api/canvas/${concurrentCanvasId}`,
      'PATCH',
    );
    await fillTextPrompt(page, concurrentPromptId, 'A 本地草稿');
    await page.waitForFunction(() => document.querySelector('[data-testid="save-state"]')?.textContent?.includes('保存冲突'), null, { timeout: 15_000 });
    await assertExpectedHttpError(concurrentConflictExpectation, '跨页面过期保存');
    assert.equal(
      await page.inputValue(`.react-flow__node[data-id="${concurrentPromptId}"] [data-testid="prompt-text"]`),
      'A 本地草稿',
      '409 后 A 页面必须保留本地草稿',
    );
    const concurrentServer = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas, concurrentCanvasId);
    assert.equal(
      concurrentServer.graph.nodes.find((node) => node.id === concurrentPromptId)?.data?.text,
      'B 已提交内容',
      'A 的过期图不得覆盖 B 的服务端内容',
    );
    await page.click('[data-testid="reload-canvas"]');
    await page.waitForFunction(
      ({ id, text }) => document.querySelector(`.react-flow__node[data-id="${id}"] [data-testid="prompt-text"]`)?.value === text,
      { id: concurrentPromptId, text: 'B 已提交内容' },
    );
    await fillTextPrompt(page, concurrentPromptId, 'A 重新加载后内容');
    await waitSaved(page);
    const reloadedServer = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas, concurrentCanvasId);
    assert.equal(
      reloadedServer.graph.nodes.find((node) => node.id === concurrentPromptId)?.data?.text,
      'A 重新加载后内容',
      '重新加载清除冲突后，新编辑应能再次保存',
    );
  } finally {
    await pageB.close();
  }

  // 3. 缩放和平移后的实际 React Flow transform 要保存，并在刷新后恢复。
  const viewportCanvasId = await createCanvas(page, '视口持久化回归');
  await addNode(page, 'prompt');
  await waitSaved(page);
  const surface = await surfaceBox(page);
  const center = { x: surface.x + surface.width / 2, y: surface.y + surface.height / 2 };
  const viewportBefore = await readViewportTransform(page);
  await page.mouse.move(surface.x + 20, surface.y + 20);
  await page.keyboard.down('Control');
  try {
    await page.mouse.wheel(0, 60);
  } finally {
    await page.keyboard.up('Control');
  }
  await page.waitForTimeout(250);
  assert.ok((await readViewportTransform(page)).zoom < viewportBefore.zoom, '捏合应实际改变缩放比例');
  await page.mouse.wheel(80, 120);
  await page.waitForTimeout(250);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(center.x + 120, center.y + 80, { steps: 8 });
  await page.mouse.up({ button: 'middle' });
  await page.waitForTimeout(1_000);
  const viewportAfter = await readViewportTransform(page);
  assert.notDeepEqual(viewportAfter, viewportBefore, '缩放／平移后 transform 应发生变化');
  const viewportServer = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas.viewport, viewportCanvasId);
  assertViewportClose(viewportServer, viewportAfter, '服务端视口应与页面最终 transform 一致');
  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  await page.waitForFunction(({ x, y, zoom }) => {
    const style = document.querySelector('.react-flow__viewport')?.getAttribute('style') ?? '';
    const match = style.match(/translate\(([-+\d.]+)px,\s*([-+\d.]+)px\)\s*scale\(([-+\d.]+)\)/);
    return Boolean(match)
      && Math.abs(Number(match[1]) - x) < 1
      && Math.abs(Number(match[2]) - y) < 1
      && Math.abs(Number(match[3]) - zoom) < 0.01;
  }, viewportServer, { timeout: 15_000 });

  // 小地图点击定位保留缩放，右键隐藏不弹出画布菜单，并可再次打开。
  const minimap = page.locator('.react-flow__minimap-svg');
  const destination = await minimap.evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    const point = svg.createSVGPoint();
    point.x = box.left + box.width * 0.8;
    point.y = box.top + box.height * 0.2;
    const flow = point.matrixTransform(svg.getScreenCTM().inverse());
    return { clientX: point.x, clientY: point.y, x: flow.x, y: flow.y };
  });
  const miniZoomBefore = (await readViewportTransform(page)).zoom;
  await page.mouse.click(destination.clientX, destination.clientY);
  await page.waitForTimeout(400);
  const located = await readViewportTransform(page);
  const flowBox = await page.locator('.react-flow').boundingBox();
  assert.ok(Math.abs((flowBox.width / 2 - located.x) / located.zoom - destination.x) < 2, '小地图点击应定位到对应横坐标');
  assert.ok(Math.abs((flowBox.height / 2 - located.y) / located.zoom - destination.y) < 2, '小地图点击应定位到对应纵坐标');
  assert.equal(located.zoom, miniZoomBefore, '点击小地图保持当前缩放');
  await page.waitForTimeout(750);
  const miniSaved = (await (await page.request.get(`${baseUrl}/api/canvas/${viewportCanvasId}`)).json()).canvas.viewport;
  assertViewportClose(miniSaved, located, '小地图跳转后的视口应保存');
  await minimap.click({ button: 'right' });
  assert.equal(await minimap.count(), 0, '右键隐藏小地图');
  assert.equal(await page.locator('[data-testid="context-menu"]').count(), 0, '小地图右键不应弹出画布菜单');
  await page.click('[data-testid="show-minimap"]');
  assert.equal(await minimap.count(), 1, '隐藏后可重新显示小地图');
  assertViewportClose(await readViewportTransform(page), located, '隐藏和显示不得改变视口');

  // 4. 过期 graph revision 启动必须 409，且事务不能创建任何任务。
  const staleCanvasId = await createCanvas(page, '过期运行回归');
  const staleMaterialId = await addMaterialWithImage(page, pngPath);
  const staleImageId = await addNode(page, 'image-generation');
  await selectModel(page, staleImageId, 'fixture-image-edit');
  await fillPrompt(page, staleImageId, '过期修订样本');
  await connect(page, staleMaterialId, staleImageId);
  await waitSaved(page);
  const staleState = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas, staleCanvasId);
  const staleRunExpectation = expectHttpError(
    `${baseUrl}/api/canvas/${staleCanvasId}/runs`,
    'POST',
  );
  const staleRun = await page.evaluate(async ({ id, targetNodeId, expectedGraphRevision }) => {
    const response = await fetch(`/api/canvas/${id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'single',
        targetNodeId,
        requestKey: `stale-${Date.now()}`,
        expectedGraphRevision,
      }),
    });
    return { status: response.status, body: await response.json() };
  }, {
    id: staleCanvasId,
    targetNodeId: staleImageId,
    expectedGraphRevision: Math.max(0, staleState.graphRevision - 1),
  });
  assert.equal(staleRun.status, 409, `过期运行应返回 409：${JSON.stringify(staleRun.body)}`);
  await assertExpectedHttpError(staleRunExpectation, '过期运行启动');
  const staleAfter = await page.evaluate(async (id) => (await (await fetch(`/api/canvas/${id}`)).json()).canvas, staleCanvasId);
  assert.equal(staleAfter.tasks.length, staleState.tasks.length, '过期运行不得增加任务数');

  const taskDrawer = await canvasTaskDrawerRegression(page);
  const taskInteractions = await canvasTaskInteractionRegression(page);

  return {
    delayedSave: delayedSaved,
    concurrentConflict: true,
    viewport: viewportServer,
    staleRunStatus: staleRun.status,
    taskDrawer,
    taskInteractions,
  };
}

/**
 * T6 performance：50 个节点（≥20 个媒体节点）+ 全局 10 个 fixture 任务下，
 * 连续拖动、缩放、输入、保存与切换，记录机器／浏览器／素材信息与观察结果。
 */
async function performanceSuite(page) {
  const perfSeconds = Number(process.env.CANVAS_PERF_SECONDS ?? '300');
  const pngPath = path.join(fixtureDir, '性能素材.png');
  fs.writeFileSync(pngPath, await sharp({ create: { width: 32, height: 32, channels: 3, background: '#7f6f2f' } }).png().toBuffer());

  await createCanvas(page, '性能验证画布');
  const canvasId = new URL(page.url()).pathname.split('/').pop();
  const materialId = await addMaterialWithImage(page, pngPath);
  // 先把客户端草稿落盘，再按服务端图铺开性能样本
  await waitSaved(page);

  // 用真实 PATCH 接口铺开 50 个节点（25 个媒体节点 + 25 个生成节点），避免逐个人工点击
  const built = await page.evaluate(async ({ id, materialNodeId }) => {
    const current = await (await fetch(`/api/canvas/${id}`)).json();
    const graph = current.canvas.graph;
    const material = graph.nodes.find((node) => node.id === materialNodeId);
    const nodes = [...graph.nodes];
    const edges = [...graph.edges];
    for (let index = 1; index < 25; index += 1) {
      const materialId = `perf-m-${index}`;
      nodes.push({ ...material, id: materialId, position: { x: (index % 5) * 260, y: Math.floor(index / 5) * 220 }, data: { ...material.data, title: `素材${index}` } });
    }
    for (let index = 0; index < 25; index += 1) {
      const nodeId = `perf-g-${index}`;
      nodes.push({
        id: nodeId,
        kind: 'image-generation',
        position: { x: 1500 + (index % 5) * 340, y: Math.floor(index / 5) * 260 },
        data: {
          title: `生成${index}`,
          modelKey: 'fixture-image-edit',
          generationMode: 'image-to-image',
          prompt: '性能样本',
          parameters: {},
          references: [],
          referenceLabelCounter: 0,
        },
      });
      edges.push({ id: `perf-e-${index}`, source: index === 0 ? materialNodeId : `perf-m-${index % 25}`, target: nodeId });
    }
    const response = await fetch(`/api/canvas/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedGraphRevision: current.canvas.graphRevision, graph: { ...graph, nodes, edges } }),
    });
    const payload = await response.json();
    return { status: response.status, nodeCount: payload.canvas?.graph?.nodes?.length ?? 0, message: payload.message };
  }, { id: canvasId, materialNodeId: materialId });
  assert.equal(built.status, 200, `性能样本铺设失败：${built.message}`);
  assert.equal(built.nodeCount, 50, `应有 50 个节点，实际 ${built.nodeCount}`);

  // 启动 10 个 fixture 任务（v2 多变体压测：前 5 个节点 ×4、后 5 个 ×1 = 25 个任务，
  // 让长跑交互期间持续存在候选投影轮询与候选缩略图渲染开销）
  const started = await page.evaluate(async ({ id }) => {
    const current = await (await fetch(`/api/canvas/${id}`)).json();
    const expectedGraphRevision = current.canvas.graphRevision;
    let count = 0;
    for (let index = 0; index < 10; index += 1) {
      const response = await fetch(`/api/canvas/${id}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'single',
          targetNodeId: `perf-g-${index}`,
          ...(index < 5 ? { variantCount: 4 } : {}),
          requestKey: `perf-${index}-${Date.now()}`,
          expectedGraphRevision,
        }),
      });
      if (response.ok) count += 1;
    }
    return count;
  }, { id: canvasId });
  assert.equal(started, 10, '应能启动 10 个运行请求');

  await page.reload();
  await page.waitForSelector('[data-testid="canvas-editor"]');
  // 结果自动物化会在任务完成后追加素材节点：节点数只会从 50 往上涨
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length >= 50, null, { timeout: 30_000 });

  const specs = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    mediaNodes: document.querySelectorAll('[data-node-kind="material"] img, [data-node-kind="material"] video').length,
  }));

  // 长时间交互：拖动、缩放、持续输入、保存、切换
  const deadline = Date.now() + perfSeconds * 1000;
  const textarea = `.react-flow__node[data-id="perf-g-0"] [data-testid="generation-prompt"]`;
  await page.click(textarea);
  await page.keyboard.press('End');
  let typed = 0;
  let longTasks = 0;
  await page.evaluate(() => {
    window.__canvasLongTasks = 0;
    try {
      const observer = new PerformanceObserver((list) => {
        window.__canvasLongTasks += list.getEntries().length;
      });
      observer.observe({ entryTypes: ['longtask'] });
      window.__canvasLongTaskObserver = observer;
    } catch {
      window.__canvasLongTaskObserver = null;
    }
  });

  // 心跳：每 5 秒做一次页面往返，用来区分「渲染器主线程阻塞」与「CDP／浏览器进程卡住」。
  // 页面自己的 performance.now() 与 Node 侧往返耗时一起记下来。
  const heartbeats = [];
  let heartbeatStopped = false;
  let lastBeatAt = Date.now();
  const heartbeat = (async () => {
    while (!heartbeatStopped) {
      const now = Date.now();
      const gapMs = now - lastBeatAt;
      lastBeatAt = now;
      if (gapMs > 10_000 && heartbeats.length > 0) {
        console.log(`[perf] heartbeat gap ${gapMs}ms（进程或页面被挂起的迹象）`);
      }
      heartbeats.push({ gapMs, rttMs: 0, pageNow: null, heap: null, error: null });
      heartbeats.pop();
      const startedAt = Date.now();
      try {
        const pageNow = await Promise.race([
          page.evaluate(() => ({
            now: performance.now(),
            heap: performance.memory ? performance.memory.usedJSHeapSize : null,
          })),
          new Promise((_, reject) => setTimeout(() => reject(new Error('heartbeat timeout')), 10_000)),
        ]);
        heartbeats.push({ gapMs, rttMs: Date.now() - startedAt, pageNow: pageNow.now, heap: pageNow.heap, error: null });
      } catch (error) {
        heartbeats.push({ gapMs, rttMs: Date.now() - startedAt, pageNow: null, heap: null, error: String(error) });
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  })();

  const rounds = [];
  const stepTimings = {};
  /** 逐步计时：长时间停顿必须能定位到具体是哪个操作。 */
  const timed = async (label, action) => {
    const startedAt = Date.now();
    const value = await action();
    const elapsed = Date.now() - startedAt;
    stepTimings[label] = Math.max(stepTimings[label] ?? 0, elapsed);
    if (elapsed > 2_000) console.log(`[perf] slow step ${label}: ${elapsed}ms (round ${rounds.length})`);
    return value;
  };
  const loopStartedAt = Date.now();
  while (Date.now() < deadline) {
    const roundStart = Date.now();
    const roundStartMono = Number(process.hrtime.bigint() / 1_000_000n);
    if (rounds.length > 0 && rounds.length % 50 === 0) {
      console.log(`[perf] round=${rounds.length} elapsed=${Math.round((roundStart - loopStartedAt) / 1000)}s typed=${typed}`);
    }
    // 每轮先把焦点放回输入框（拖动别的节点会把焦点带走，这是正常交互）；
    // 用 JS 聚焦而不是点击，避免缩放后节点在视口外导致的定位失败。
    await timed('focus', () => page.$eval(textarea, (element) => {
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    }));
    // 持续输入（任务轮询期间不得丢字）
    await timed('type', async () => { await page.keyboard.type(`第${typed}段`); });
    typed += 1;
    // 拖动一个节点（先把视图适配回来，模拟用户真实的缩放／拖动混合操作）。
    // 用 DOM click 而不是 Playwright click：高负载下工具栏持续重渲染，
    // 可操作性检查会把每一轮拖成几十秒，观察窗口被吃光。
    await timed('fit-view', () => page.evaluate(() => {
      document.querySelector('[data-testid="fit-view"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    }));
    const handle = await timed('handle-box', () => page
      .locator('.react-flow__node[data-id="perf-g-1"] [data-testid="node-drag-handle"]')
      .first()
      .boundingBox());
    if (handle) {
      await timed('drag', async () => {
        await page.mouse.move(handle.x + 4, handle.y + 4);
        await page.mouse.down();
        await page.mouse.move(handle.x + 24, handle.y + 18, { steps: 6 });
        await page.mouse.up();
      });
    }
    // 缩放（真实用户不会每轮都缩放，按每 5 轮一次取样）
    if (rounds.length % 5 === 0) {
      await timed('zoom', async () => {
        await page.mouse.move(700, 500);
        await page.mouse.wheel(0, -120);
        await page.mouse.wheel(0, 120);
      });
    }
    // 人类节奏的停顿：观察窗口要覆盖 5 分钟的真实操作，而不是压测。
    // 注意用 Node 侧 sleep：page.waitForTimeout 是页面内定时器，headless 下会被浏览器
    // 节流（心跳显示页面一直有响应，循环却卡住 200 秒，就是这里被节流造成的）。
    await new Promise((resolve) => setTimeout(resolve, 400));

    // 用单调时钟计算真实耗时：Date.now() 会把系统挂起的时间算进去
    const roundMs = Number(process.hrtime.bigint() / 1_000_000n) - roundStartMono;
    void roundStart;
    if (roundMs > 20_000) console.log(`[perf] slow round ${rounds.length}: ${roundMs}ms`);
    rounds.push(roundMs);
  }
  console.log(`[perf] loop done: rounds=${rounds.length} elapsed=${Math.round((Date.now() - loopStartedAt) / 1000)}s`);
  console.log(`[perf] step max: ${JSON.stringify(stepTimings)}`);
  heartbeatStopped = true;
  await heartbeat;
  const stalledHeartbeats = heartbeats.filter((entry) => entry.error !== null || entry.rttMs > 5_000);
  const maxHeartbeatRtt = heartbeats.reduce((max, entry) => Math.max(max, entry.rttMs), 0);
  const maxHeartbeatGap = heartbeats.reduce((max, entry) => Math.max(max, entry.gapMs ?? 0), 0);
  console.log(`[perf] 心跳间隔最长 ${maxHeartbeatGap}ms（正常应约 5000ms）`);
  if (stalledHeartbeats.length > 0) {
    console.log(`[perf] 心跳异常 ${stalledHeartbeats.length} 次（最长往返 ${maxHeartbeatRtt}ms）：${JSON.stringify(stalledHeartbeats.slice(0, 5))}`);
  } else {
    console.log(`[perf] 心跳正常：${heartbeats.length} 次，最长往返 ${maxHeartbeatRtt}ms`);
  }

  const typedValue = await page.inputValue(textarea);
  const missing = [];
  for (let index = 0; index < typed; index += 1) {
    if (!typedValue.includes(`第${index}段`)) missing.push(index);
  }
  assert.deepEqual(missing, [], `持续输入丢失了这些段落：${missing.join(',')}`);
  longTasks = await page.evaluate(() => window.__canvasLongTasks ?? 0);

  // 保存与切换
  await page.locator(textarea).blur();
  await waitSaved(page);
  // 自动物化会在初始 50 个节点之外新增素材；重载必须保留每个已保存节点。
  const savedNodeIds = await page.$$eval('.react-flow__node', (nodes) => nodes.map((node) => node.getAttribute('data-id')));
  assert.ok(savedNodeIds.length >= 50);
  await page.goto(`${baseUrl}/canvas`);
  await page.waitForSelector('[data-testid="canvas-list"]');
  await page.goto(`${baseUrl}/canvas/${canvasId}`);
  await page.waitForFunction((ids) => {
    const restored = new Set([...document.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('data-id')));
    return ids.every((id) => restored.has(id));
  }, savedNodeIds, { timeout: 30_000 });
  await page.waitForFunction(
    (text) => document.querySelector('[data-testid="generation-prompt"]')?.value?.includes(text) ?? false,
    `第${Math.max(0, typed - 1)}段`,
    { timeout: 20_000 },
  );

  // v2 多变体：25 个任务全部完成（前 5 节点各 4 候选 + 后 5 节点各 1，约 3 批慢任务）。
  // 注意在 Node 侧轮询 API：waitForFunction 的 raf 轮询里发 fetch 会形成请求风暴，
  // 把浏览器连接池打满、页面自己的 1.5s 轮询饿死，UI 就跟不上了。
  let candidatesReady = false;
  const candidatesDeadline = Date.now() + 300_000;
  let lastProgressLog = 0;
  while (Date.now() < candidatesDeadline) {
    try {
      const current = await (await fetch(`${baseUrl}/api/canvas/${canvasId}`)).json();
      const count = (current.canvas?.nodeCandidates ?? []).length;
      if (count >= 25) {
        candidatesReady = true;
        break;
      }
      if (Date.now() - lastProgressLog > 30_000) {
        lastProgressLog = Date.now();
        const phases = {};
        for (const task of current.canvas?.tasks ?? []) phases[task.phase] = (phases[task.phase] ?? 0) + 1;
        console.log(`[perf] 候选进度 ${count}/25，任务阶段 ${JSON.stringify(phases)}`);
      }
    } catch (error) {
      console.log(`[perf] 候选轮询失败：${String(error).slice(0, 160)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.equal(candidatesReady, true, '25 个任务未在时限内产出候选投影');
  // 产物物化：25 个初始素材节点之外，至少 5 个结果已飞出素材节点
  await page.waitForFunction(
    () => document.querySelectorAll('.react-flow__node:has([data-node-kind="material"])').length >= 30,
    null,
    { timeout: 20_000 },
  );

  const sortedRounds = [...rounds].sort((left, right) => left - right);
  const maxRoundMs = sortedRounds[sortedRounds.length - 1] ?? 0;
  // 长时间停顿必须让套件失败：否则「跑完了」会被误读成「性能没问题」。
  assert.ok(
    maxRoundMs < 60_000,
    `出现长时间停顿：单轮最长 ${Math.round(maxRoundMs / 1000)} 秒（轮次 ${rounds.length}）`,
  );
  return {
    canvasId,
    perfSeconds,
    specs,
    variantTasks: 25,
    rounds: rounds.length,
    medianRoundMs: sortedRounds[Math.floor(sortedRounds.length / 2)],
    maxRoundMs,
    longTasks,
    typedSegments: typed,
    stepMaxMs: stepTimings,
    heartbeat: {
      samples: heartbeats.length,
      maxRttMs: maxHeartbeatRtt,
      maxGapMs: maxHeartbeatGap,
      stalled: stalledHeartbeats.length,
      peakHeapMb: Math.round(
        heartbeats.reduce((max, entry) => Math.max(max, entry.heap ?? 0), 0) / 1024 / 1024,
      ),
    },
  };
}

/**
 * 旧工作台冒烟（验收清单 §3 末条）：受影响的页面入口、供应商设置与新建项目在
 * 画布改动之后仍然可用。只加载隔离数据根下的页面，不提交任何真实生成任务。
 */
async function legacySuite(page) {
  const visited = [];
  // 本套件自己收集页面错误：外层数组只在主流程里可见
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (/ERR_INCOMPLETE_CHUNKED_ENCODING|net::ERR_ABORTED/.test(text)) return;
    pageErrors.push(`console: ${text}`);
  });
  for (const [pathname, anchor] of [
    ['/', 'h1'],
    ['/settings', 'h1'],
    ['/projects/new', 'h1'],
  ]) {
    const errorsBefore = pageErrors.length;
    await page.goto(`${baseUrl}${pathname}`);
    await page.waitForSelector(anchor, { timeout: 20_000 });
    // 等一次网络空闲，确保页面数据请求没有把页面打成错误态
    await page.waitForLoadState('networkidle').catch(() => undefined);
    const heading = (await page.locator(anchor).first().innerText()).trim().slice(0, 40);
    assert.ok(heading.length > 0, `${pathname} 的标题为空`);
    assert.equal(
      pageErrors.length,
      errorsBefore,
      `${pathname} 加载期间出现未捕获错误：${pageErrors.slice(errorsBefore).join(' | ')}`,
    );
    visited.push({ pathname, heading });
  }
  return { visited };
}

// --- 执行 -------------------------------------------------------------------

let browser;
let page;
let failure = null;
let pageDump = null;
const browserErrors = [];

async function openTestPage(context) {
  if (page) {
    await page.close().catch(() => undefined);
    page = null;
  }
  // Each suite gets a clean document and error ledger. A previous canvas may
  // still have a slow thumbnail request in flight when the next suite begins;
  // closing its page prevents that response from being attributed to the next suite.
  browserErrors.length = 0;
  expectedHttpErrors.length = 0;
  page = await context.newPage();
  const ownedPage = page;
  trackRunRequests(ownedPage);
  ownedPage.on('response', (response) => {
    if (page !== ownedPage) return;
    const request = response.request();
    const expectation = expectedHttpErrors.find((candidate) => (
      candidate.url === response.url()
      && candidate.method === request.method()
      && candidate.status === response.status()
    ));
    if (!expectation) return;
    expectation.matches += 1;
    expectation.consoleAllowance += 1;
    void response.json().then((payload) => {
      if (payload && typeof payload === 'object' && payload.error === expectation.errorCode) {
        expectation.bodyMatches += 1;
      }
    }).catch(() => undefined);
  });
  ownedPage.on('pageerror', (error) => {
    if (page !== ownedPage) return;
    browserErrors.push(String(error));
  });
  ownedPage.on('console', (message) => {
    if (page !== ownedPage) return;
    if (message.type() !== 'error') return;
    const text = message.text();
    // 触发下载（window.location.href → 附件响应）会中止在途请求，
    // 浏览器把这类中止记为资源错误，属于下载流程的正常噪声。
    if (/ERR_INCOMPLETE_CHUNKED_ENCODING|net::ERR_ABORTED/.test(text)) return;
    const location = message.location();
    const statusMatch = /status of (\d{3})/.exec(text);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      const expectation = expectedHttpErrors.find((candidate) => (
        candidate.url === location.url
        && candidate.status === status
        && candidate.consoleAllowance > 0
      ));
      if (expectation) {
        expectation.consoleAllowance -= 1;
        return;
      }
    }
    if (/\b409\b|Conflict/i.test(text)) {
      const expectation = expectedHttpErrors.find((candidate) => candidate.consoleAllowance > 0);
      if (expectation) {
        expectation.consoleAllowance -= 1;
        return;
      }
    }
    browserErrors.push(`console: ${text}${location.url ? ` @ ${location.url}` : ''}`);
  });
}

try {
  await startServer();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const syntheticThumbnail = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pNwUYQAAAAASUVORK5CYII=',
    'base64',
  );
  // Synthetic assets only exist to exercise malformed source/draft metadata.
  // Keep their thumbnail endpoint valid at the context level so a slow request
  // cannot escape a suite-local page route and poison the next suite's error guard.
  await context.route('**/api/canvas/assets/missing-draft-asset**', async (route) => {
    if (!new URL(route.request().url()).searchParams.has('thumbnail')) return route.continue();
    await route.fulfill({ status: 200, contentType: 'image/png', body: syntheticThumbnail });
  });
  await context.route('**/api/canvas/assets/execution-tail-frame**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: syntheticThumbnail });
  });

  const evidence = {};
  for (const name of requested) {
    await openTestPage(context);
    runPosts.length = 0;
    if (name === 'assets') evidence.assets = await assetsSuite(page);
    if (name === 'interaction') evidence.interaction = await interactionSuite(page);
    if (name === 'seedance') evidence.seedance = await seedanceSuite(page);
    if (name === 'editor') evidence.editor = await editorSuite(page);
    if (name === 'mentions') evidence.mentions = await mentionsSuite(page);
    if (name === 'resilience') evidence.resilience = await resilienceSuite(page);
    if (name === 'execution') evidence.execution = await executionSuite(page);
    if (name === 'recovery') {
      // 这一套件需要「首次下载失败」的故障注入，单独用一份服务实例
      await startServer({ CREATIVE_STUDIO_CANVAS_FIXTURE_DOWNLOAD_FAIL_ONCE: '1' });
      evidence.recovery = await recoverySuite(page);
    }
    if (name === 'export') {
      await startServer();
      evidence.export = await exportSuite(page);
    }
    if (name === 'legacy') {
      await startServer();
      evidence.legacy = await legacySuite(page);
    }
    if (name === 'regression') {
      await startServer();
      evidence.regression = await regressionSuite(page);
    }
    if (name === 'performance') {
      // 性能观察需要任务长时间在跑：把 fixture 放慢
      await startServer({
        CREATIVE_STUDIO_CANVAS_FIXTURE_DELAY_MS: '2000',
        // The scheduler polls every 30s. Three fixture polls keep 25 tasks active
        // across roughly three 90s concurrency waves, matching the 5-minute UI window.
        CREATIVE_STUDIO_CANVAS_FIXTURE_POLLS: '3',
      });
      evidence.performance = await performanceSuite(page);
    }
    assert.deepEqual(browserErrors, [], `页面出现未捕获错误：${browserErrors.join('\n')}`);
    console.log(`suite ${name}：通过`);
  }
  console.log(JSON.stringify({ dataRoot, port, evidence }, null, 2));
} catch (error) {
  failure = error;
  if (page) {
    try {
      pageDump = await page.evaluate(async () => {
        const canvasId = location.pathname.split('/').pop();
        let serverGraph = null;
        try {
          const payload = await (await fetch(`/api/canvas/${canvasId}`)).json();
          serverGraph = {
            revision: payload.canvas.graphRevision,
            nodes: payload.canvas.graph.nodes.length,
            edges: payload.canvas.graph.edges.length,
            rawEdges: payload.canvas.graph.edges,
            nodeStates: payload.canvas.nodeStates,
            tasks: payload.canvas.tasks,
          };
        } catch (error) {
          serverGraph = { error: String(error) };
        }
        return {
        url: location.pathname,
        statusMessage: document.querySelector('[data-testid="status-message"]')?.textContent ?? null,
        saveState: document.querySelector('[data-testid="save-state"]')?.textContent ?? null,
        edges: document.querySelectorAll('.react-flow__edge').length,
        references: [...document.querySelectorAll('[data-reference]')].map((element) => ({
          label: element.getAttribute('data-reference'),
          detached: element.getAttribute('data-detached'),
          source: element.querySelector('[data-testid^="detach-ref-"]')?.getAttribute('data-testid') ?? null,
        })),
        serverGraph,
        nodes: [...document.querySelectorAll('.react-flow__node')].map((element) => ({
          id: element.getAttribute('data-id'),
          kind: element.querySelector('[data-node-kind]')?.getAttribute('data-node-kind') ?? null,
          result: element.querySelector('[data-canvas-result]')?.getAttribute('data-canvas-result') ?? null,
          status: element.querySelector('[data-canvas-status]')?.getAttribute('data-canvas-status') ?? null,
        })),
      };
      });
      pageDump.browserErrors = [...browserErrors];
    } catch (dumpError) {
      pageDump = { error: String(dumpError) };
    }
  }
} finally {
  if (browser) {
    // 浏览器关闭同样要有界：Playwright 在负载高时可能延迟返回
    await Promise.race([
      browser.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
  }
  await stopServer();
  clearTimeout(watchdog);
  fs.rmSync(dataRoot, { recursive: true, force: true });
  fs.rmSync(fixtureDir, { recursive: true, force: true });
}

if (failure) {
  console.error('创作画布浏览器验收失败：');
  console.error(failure);
  if (pageDump) {
    console.error('--- 页面诊断 ---');
    console.error(JSON.stringify(pageDump, null, 2));
  }
  console.error('--- 服务输出（尾部）---');
  console.error(serverOutput.join('').split('\n').slice(-40).join('\n'));
  process.exit(1);
}
console.log('creative-canvas.playwright.test.mjs 通过');
