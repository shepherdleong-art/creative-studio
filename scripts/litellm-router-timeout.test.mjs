import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = process.env.CREATIVE_STUDIO_TEST_LITELLM_PYTHON
  ?? path.join(projectRoot, '.venv-litellm', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function waitUntilReady(url, child, stderr) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`LiteLLM 提前退出：${stderr().slice(-1200)}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`LiteLLM 90 秒内未就绪：${stderr().slice(-1200)}`);
}

async function waitForUpstream(observed, waitMs, message) {
  const deadline = performance.now() + waitMs;
  while (!observed() && performance.now() < deadline) await delay(10);
  assert.ok(observed(), message);
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, resolve));
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    delay(5_000, undefined, { ref: false }),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-litellm-timeout-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = tempRoot;
const childEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|SYSTEMDRIVE|COMSPEC|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(key))),
  TEMP: tempRoot,
  TMP: tempRoot,
  TMPDIR: tempRoot,
  NO_PROXY: '127.0.0.1,localhost',
  DO_NOT_TRACK: '1',
  LITELLM_LOCAL_MODEL_COST_MAP: 'True',
  PYTHONUTF8: '1',
};
const requests = [];
const model = 'DeepSeek-V4-1-Flash-OpenAi';
const upstream = http.createServer(async (request, response) => {
  const attempt = { startedAt: performance.now(), closedEarly: false, closedAt: 0 };
  requests.push(attempt);
  const timer = new AbortController();
  response.on('close', () => {
    attempt.closedAt = performance.now();
    attempt.closedEarly = !response.writableEnded;
    timer.abort();
  });
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    attempt.body = body;
    if (request.url === '/v1/images/generations') {
      await delay(1_700, undefined, { signal: timer.signal });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ created: 1234567890, data: [{ url: 'http://127.0.0.1/fixture.png' }] }));
      return;
    }
    const content = body.messages.at(-1).content;
    const prompt = typeof content === 'string' ? content : content[0].text;
    if (prompt !== 'warmup') {
      await delay(prompt === 'slow' ? 5_000 : 1_700, undefined, { signal: timer.signal });
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      id: 'local-test-completion', object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  } catch (error) {
    if (!timer.signal.aborted) response.destroy(error);
  }
});

let child;
try {
  register('./typescript-extension-loader.mjs', import.meta.url);
  const { chatCompletion } = await import('../lib/script-providers/openai-compatible.ts');
  const { COMPANY_DEEPSEEK_SCRIPT_LIMITS } = await import('../lib/script-studio/provider-selection.ts');
  assert.equal(COMPANY_DEEPSEEK_SCRIPT_LIMITS.timeoutMs, 240_000);
  const example = fs.readFileSync(path.join(projectRoot, 'litellm-config.example.yaml'), 'utf8');
  const routerBlock = example.replaceAll('\r', '').match(/^router_settings:\n((?:^[ \t]+.*\n?)*)/m)?.[1] ?? '';
  assert.match(routerBlock, /^  timeout: 110$/m);
  assert.match(routerBlock, /^  num_retries: 0$/m);
  const synchronousImages = ['doubao-seedream-5-0-pro-image', 'doubao-seedream-5-5-261028'];
  for (const name of synchronousImages) {
    const block = example.replaceAll('\r', '').split('  - model_name: ' + name + '\n')[1]?.split('\n  - model_name:')[0] ?? '';
    assert.match(block, /^      timeout: 600$/m, name + ' 同步生成不应继承 110 秒时限');
  }
  const version = execFileSync(python, ['-B', '-c', "from importlib.metadata import version; print(version('litellm'))"], {
    cwd: tempRoot, env: childEnv, encoding: 'utf8', windowsHide: true,
  }).trim();

  const upstreamPort = await listen(upstream);
  const portProbe = net.createServer();
  const proxyPort = await listen(portProbe);
  await new Promise(resolve => portProbe.close(resolve));

  const configPath = path.join(tempRoot, 'config.yaml');
  fs.writeFileSync(configPath, `model_list:
  - model_name: ${model}
    litellm_params:
      model: openai/${model}
      api_base: http://127.0.0.1:${upstreamPort}/v1
      api_key: sk-local-fake-upstream

${synchronousImages.map(name => `  - model_name: ${name}
    litellm_params:
      model: openai/${name}
      api_base: http://127.0.0.1:${upstreamPort}/v1
      api_key: fixture-image
      timeout: 4`).join('\n')}

router_settings:
  routing_strategy: simple-shuffle
  num_retries: 0
  timeout: 1

litellm_settings:
  drop_params: true
  telemetry: false
`);
  let startupLog = '';
  child = spawn(python, [
    '-B', '-u', path.join(projectRoot, 'scripts', 'start-litellm-proxy.py'),
    '--config', configPath, '--host', '127.0.0.1', '--port', String(proxyPort),
  ], { cwd: tempRoot, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('error', (error) => { startupLog += String(error); });
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding('utf8');
    output.on('data', chunk => { startupLog = (startupLog + chunk).slice(-4_000); });
  }

  const baseUrl = `http://127.0.0.1:${proxyPort}`;
  await waitUntilReady(`${baseUrl}/health/liveliness`, child, () => startupLog);
  const ask = async (content, timeout, signal = AbortSignal.timeout(15_000)) => {
    const startedAt = performance.now();
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-local-fake-proxy', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], timeout }),
      signal,
    });
    await response.text();
    return { status: response.status, elapsedMs: Math.round(performance.now() - startedAt) };
  };

  const warmup = await ask('warmup');
  assert.equal(warmup.status, 200, '假上游预热须成功');
  assert.equal(requests.length, 1, '一次预热只允许一次上游调用');
  requests.length = 0;

  const ordinary = await ask('middle');
  assert.equal(ordinary.status, 408, '同一模型的普通请求应在默认时限失败，复现原场景');
  assert.ok(ordinary.elapsedMs >= 800 && ordinary.elapsedMs < 2_500, JSON.stringify(ordinary));

  const scaledLong = await ask('middle', 3);
  assert.equal(scaledLong.status, 200, '请求级 timeout 应放行超过默认时限的请求');
  assert.ok(scaledLong.elapsedMs >= 1_600 && scaledLong.elapsedMs < 3_000, JSON.stringify(scaledLong));

  const expired = await ask('slow', 3);
  assert.equal(expired.status, 408, '超过长时限时代理应先返回超时');
  assert.ok(expired.elapsedMs >= 2_800 && expired.elapsedMs < 4_500, JSON.stringify(expired));

  for (const index of [0, 2]) {
    const request = requests[index];
    await waitForUpstream(() => request.closedAt, 500, '超时后还未观察到上游关闭');
    assert.equal(request.closedEarly, true, '代理超时应关闭未响应的上游连接');
    assert.ok(request.closedAt - request.startedAt < (index === 0 ? 1_600 : 4_200));
  }
  assert.deepEqual(requests.map(request => request.closedEarly), [true, false, true], '三次代理请求只产生三次上游请求');
  console.log(`LiteLLM ${version}，默认失败 ${ordinary.elapsedMs}ms，覆盖后成功 ${scaledLong.elapsedMs}ms，覆盖后超时 ${expired.elapsedMs}ms`);

  const realLong = await chatCompletion({ name: '回环假代理' }, {
    systemPrompt: '隔离测试',
    userPrompt: 'middle',
    images: [{ mimeType: 'image/png', imageUrl: `http://127.0.0.1:${upstreamPort}/unused-image.png` }],
    ...COMPANY_DEEPSEEK_SCRIPT_LIMITS,
    usageContext: { refType: 'script-studio-vision', enabled: false },
  }, {
    baseUrl, apiKey: 'sk-local-fake-proxy', model, executionScope: 'company',
  });
  assert.deepEqual(JSON.parse(realLong), { ok: true });
  assert.equal(requests.length, 4, '每个代理请求只到假上游一次');
  const stop = new AbortController();
  const cancelled = assert.rejects(ask('slow', 3, stop.signal), { name: 'AbortError' });
  await waitForUpstream(() => requests[4]?.body, 2_000, '主动取消在请求到达后触发');
  stop.abort();
  await cancelled;
  const cancelledUpstream = requests[4];
  await waitForUpstream(() => cancelledUpstream.closedAt, 4_200, '取消后的上游应在代理预算内关闭');
  assert.equal(cancelledUpstream.closedEarly, true);
  assert.equal(requests.length, 5);
  const cancelMs = Math.round(cancelledUpstream.closedAt - cancelledUpstream.startedAt);
  console.log(`主动取消后上游连接关闭（从到达上游计 ${cancelMs}ms）`);

  for (const request of requests) {
    assert.equal(request.body.model, model);
    assert.equal(Object.hasOwn(request.body, 'timeout'), false, 'timeout 由代理消费，无需透传给上游');
  }
  for (const name of synchronousImages) {
    const prior = requests.length;
    const image = await fetch(`${baseUrl}/v1/images/generations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, prompt: 'fixture' }), signal: AbortSignal.timeout(12_000),
    });
    await image.text();
    assert.equal(image.status, 200, name);
    assert.equal(requests.length, prior + 1, name + ' 超过聊天默认时限后仍只生成一次');
  }
  console.log('litellm-router-timeout.test.mjs: ok (5 chat + 2 image requests, excluding warmup)');
} finally {
  await stopChild(child);
  if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
  assert.equal(path.dirname(path.resolve(tempRoot)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(tempRoot).startsWith('creative-studio-litellm-timeout-') && !fs.lstatSync(tempRoot).isSymbolicLink());
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
