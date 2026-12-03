import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COMPANY_PROVIDER_HEALTH_TIMEOUT_MS,
  COMPANY_PROVIDER_HEALTH_URL,
  clearCompanyProviderRuntimeCache,
  inspectCompanyProviderRuntime,
  inspectCompanyProviderRuntimeCached,
  type CompanyProviderRuntimeStatus,
} from '../lib/company-provider-runtime.ts';

const COS_ENV_KEYS = [
  'CREATIVE_STUDIO_COS_SECRET_ID',
  'CREATIVE_STUDIO_COS_SECRET_KEY',
  'CREATIVE_STUDIO_COS_DOMAIN',
];

function clearCosEnv(): void {
  for (const key of COS_ENV_KEYS) delete process.env[key];
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-company-provider-'));
  fs.mkdirSync(path.join(root, 'storage', 'run'), { recursive: true });
  return root;
}

function writeConfiguredRoot(root: string, stack: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, 'config.yaml'), 'model_list: []\n', 'utf8');
  fs.writeFileSync(path.join(root, 'storage', 'run', 'stack.json'), JSON.stringify(stack), 'utf8');
}

function assertSafeStatus(status: CompanyProviderRuntimeStatus): void {
  assert.equal('apiKey' in status, false);
  assert.equal('pid' in status, false);
  assert.equal('tunnelUrl' in status, false);
}

const processIsAlive = () => true;

test('未配置公司运行环境时不探测网络', async () => {
  const root = makeRoot();
  let calls = 0;
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      fetchImpl: async () => {
        calls += 1;
        return new Response('unexpected', { status: 200 });
      },
    });

    assert.equal(status.status, 'not_configured');
    assert.equal(status.proxyAvailable, false);
    assert.equal(calls, 0);
    assertSafeStatus(status);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('已配置但没有 stack 状态时报告 stopped 且不探测网络', async () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, 'config.yaml'), 'model_list: []\n', 'utf8');
  let calls = 0;
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      fetchImpl: async () => {
        calls += 1;
        return new Response('unexpected', { status: 200 });
      },
    });

    assert.equal(status.status, 'stopped');
    assert.equal(status.proxyAvailable, false);
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LiteLLM 健康时报告 ready，只访问本机 loopback 地址', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, {
    startedAt: '2026-08-04T12:00:00',
    litellmPid: 101,
  });
  const requests: Array<{ input: string; signal?: AbortSignal }> = [];
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async (input, init) => {
        requests.push({ input: String(input), signal: init?.signal ?? undefined });
        return new Response('ok', { status: 200 });
      },
    });

    assert.equal(status.status, 'ready');
    assert.equal(status.proxyAvailable, true);
    assert.equal(status.startedAt, '2026-08-04T12:00:00');
    assert.deepEqual(requests.map(({ input }) => input), [COMPANY_PROVIDER_HEALTH_URL]);
    assertSafeStatus(status);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('受控状态指定合法端口时仍只访问对应的本机 LiteLLM 地址', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, {
    proxyPort: 4100,
    litellmPid: 101,
  });
  let requested = '';
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async (input) => {
        requested = String(input);
        return new Response('ok', { status: 200 });
      },
    });

    assert.equal(status.status, 'ready');
    assert.equal(requested, 'http://127.0.0.1:4100/health/liveliness');
    assertSafeStatus(status);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LiteLLM 健康检查失败时报告 unavailable', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, { litellmPid: 101 });
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async () => new Response('secret upstream diagnostic', { status: 503 }),
    });

    assert.equal(status.status, 'unavailable');
    assert.equal(status.proxyAvailable, false);
    assert.doesNotMatch(status.reason, /secret|example\.invalid/);
    assertSafeStatus(status);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LiteLLM liveliness 只有 200 才算健康', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, { litellmPid: 101 });
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });

    assert.equal(status.status, 'unavailable');
    assert.equal(status.proxyAvailable, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('健康检查超时只访问固定 loopback 地址并报告 unavailable', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, { litellmPid: 101 });
  let requested = '';
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      timeoutMs: 5,
      processCheck: processIsAlive,
      fetchImpl: (input, init) => new Promise<Response>((_resolve, reject) => {
        requested = String(input);
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    });

    assert.equal(status.status, 'unavailable');
    assert.equal(status.proxyAvailable, false);
    assert.equal(requested, COMPANY_PROVIDER_HEALTH_URL);
    assert.doesNotMatch(status.reason, /aborted|example\.invalid/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LiteLLM 进程已退出时不会把陈旧 stack 状态误报为 ready', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, { litellmPid: 101 });
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      processCheck: (pid) => pid !== 101,
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });

    assert.equal(status.status, 'unavailable');
    assert.equal(status.proxyAvailable, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('损坏的 stack 状态不泄露原始解析错误', async () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, 'config.yaml'), 'model_list: []\n', 'utf8');
  fs.writeFileSync(path.join(root, 'storage', 'run', 'stack.json'), '{"litellmPid":101\n', 'utf8');
  let calls = 0;
  try {
    const status = await inspectCompanyProviderRuntime({
      root,
      fetchImpl: async () => {
        calls += 1;
        return new Response('unexpected', { status: 200 });
      },
    });

    assert.equal(status.status, 'unavailable');
    assert.equal(status.proxyAvailable, false);
    assert.equal(calls, 0);
    assert.doesNotMatch(status.reason, /SyntaxError|secret/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cosConfigured 反映 CREATIVE_STUDIO_COS_* 是否配置，不影响 ready 判定', async () => {
  const root = makeRoot();
  writeConfiguredRoot(root, { litellmPid: 101 });
  const savedEnv = { ...process.env };
  try {
    clearCosEnv();
    const withoutCos = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(withoutCos.status, 'ready');
    assert.equal(withoutCos.cosConfigured, false);

    process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'id';
    process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'key';
    process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.com';
    const withCos = await inspectCompanyProviderRuntime({
      root,
      processCheck: processIsAlive,
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(withCos.status, 'ready');
    assert.equal(withCos.cosConfigured, true);
  } finally {
    process.env = savedEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WinSW uses the installed loopback port and explicit enablement without source launcher files', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
    CREATIVE_STUDIO_SERVICE_ROOT: path.join(root, 'deployment', 'service'),
    CREATIVE_STUDIO_DEPLOYMENT_ID: 'winsw-test',
  };
  const serviceRoot = env.CREATIVE_STUDIO_SERVICE_ROOT;
  const configuration = { schemaVersion: 1, serviceRoot, deploymentId: 'winsw-test', liteLLMPort: 4319 };
  fs.mkdirSync(serviceRoot, { recursive: true });
  function writeDeployment(enabled: boolean) {
    fs.writeFileSync(path.join(serviceRoot, 'resolved-services.json'), JSON.stringify({
      ...configuration,
      services: [{ role: 'app' }, ...(enabled ? [{ role: 'litellm' }] : [])],
    }));
  }
  writeDeployment(true);
  const requested: Array<{ url: string; redirect?: RequestRedirect }> = [];
  let healthy = true;
  const options = {
    root,
    env,
    fetchImpl: async (url: string, init?: RequestInit) => {
      requested.push({ url, redirect: init?.redirect });
      return new Response(null, { status: healthy ? 200 : 503 });
    },
  };

  assert.equal((await inspectCompanyProviderRuntime(options)).status, 'ready');
  healthy = false;
  assert.equal((await inspectCompanyProviderRuntime(options)).status, 'unavailable');
  writeDeployment(false);
  assert.equal((await inspectCompanyProviderRuntime(options)).status, 'not_configured');
  assert.deepEqual(requested, [
    { url: 'http://127.0.0.1:4319/health/liveliness', redirect: 'error' },
    { url: 'http://127.0.0.1:4319/health/liveliness', redirect: 'error' },
  ]);
});

test('console health publishes shared snapshots every 15 seconds and aborts on shutdown', async (t) => {
  const root = makeRoot();
  const previousFetch = globalThis.fetch;
  const previousEnv = { ...process.env };
  process.env.CREATIVE_STUDIO_DATA_ROOT = root;
  process.env.CREATIVE_STUDIO_DEPLOYMENT_ID = 'console-health-test';
  delete process.env.CREATIVE_STUDIO_SERVICE_ROOT;
  writeConfiguredRoot(root, { litellmPid: process.pid });
  const health = await import('../lib/team-service/runtime/console-health.ts');
  const duplicateModule = await import(new URL('../lib/team-service/runtime/console-health.ts?duplicate', import.meta.url).href) as typeof health;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(async () => {
    await health.stopConsoleRuntimeHealth();
    globalThis.fetch = previousFetch;
    process.env = previousEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  let calls = 0;
  let lastSignal: AbortSignal | undefined;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    if (calls < 3) return new Response(null, { status: calls === 1 ? 200 : 503 });
    lastSignal = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  };

  assert.equal(duplicateModule.readConsoleRuntimeHealth().proxyAvailable, null);
  health.startConsoleRuntimeHealth();
  assert.equal((await duplicateModule.refreshConsoleRuntimeHealth()).proxyAvailable, true);
  assert.equal(calls, 1);
  assert.equal(duplicateModule.readConsoleRuntimeHealth().proxyAvailable, true);

  t.mock.timers.tick(14_999);
  await Promise.resolve();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal((await health.refreshConsoleRuntimeHealth()).proxyAvailable, false);

  t.mock.timers.tick(15_000);
  await Promise.resolve();
  assert.equal(calls, 3);
  assert.ok(lastSignal);
  await duplicateModule.stopConsoleRuntimeHealth();
  assert.equal(lastSignal.aborted, true, '停机应取消，即便运输模拟器没有响应 AbortSignal');
  assert.equal(health.readConsoleRuntimeHealth().proxyAvailable, false);
  t.mock.timers.tick(30_000);
  await health.refreshConsoleRuntimeHealth();
  assert.equal(calls, 3);
});

test('健康检查单次超时会自动重试一次；外部 signal 取消时不重试', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeConfiguredRoot(root, { litellmPid: 101 });
  assert.equal(COMPANY_PROVIDER_HEALTH_TIMEOUT_MS, 5_000);

  let attempts = 0;
  const recovered = await inspectCompanyProviderRuntime({
    root,
    timeoutMs: 15,
    processCheck: processIsAlive,
    fetchImpl: (_input, init) => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout abort')));
        });
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    },
  });
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.proxyAvailable, true);
  assert.equal(attempts, 2);

  let abortedAttempts = 0;
  const external = new AbortController();
  const pending = inspectCompanyProviderRuntime({
    root,
    timeoutMs: 1_000,
    signal: external.signal,
    processCheck: processIsAlive,
    fetchImpl: (_input, init) => {
      abortedAttempts += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('caller abort')));
      });
    },
  });
  external.abort();
  const aborted = await pending;
  assert.equal(aborted.status, 'unavailable');
  assert.equal(abortedAttempts, 1);
});

test('执行门禁缓存合并并发探测、短时复用 ready 且永不缓存失败', async (t) => {
  const root = makeRoot();
  const savedEnv = { ...process.env };
  t.after(() => {
    clearCompanyProviderRuntimeCache();
    process.env = savedEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });
  clearCompanyProviderRuntimeCache();
  clearCosEnv();
  writeConfiguredRoot(root, { litellmPid: 101 });

  let clock = 1_000;
  let calls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const concurrent = Promise.all([
    inspectCompanyProviderRuntimeCached({
      root,
      cacheTtlMs: 10_000,
      now: () => clock,
      processCheck: processIsAlive,
      fetchImpl: async () => {
        calls += 1;
        await firstGate;
        return new Response('ok', { status: 200 });
      },
    }),
    inspectCompanyProviderRuntimeCached({
      root,
      cacheTtlMs: 10_000,
      now: () => clock,
      processCheck: processIsAlive,
      fetchImpl: async () => {
        calls += 1;
        return new Response('ok', { status: 200 });
      },
    }),
    inspectCompanyProviderRuntimeCached({
      root,
      cacheTtlMs: 10_000,
      now: () => clock,
      processCheck: processIsAlive,
      fetchImpl: async () => {
        calls += 1;
        return new Response('ok', { status: 200 });
      },
    }),
  ]);
  releaseFirst();
  const firstBatch = await concurrent;
  assert.equal(calls, 1, '并发检查必须合并为单次本机探测');
  assert.equal(firstBatch.every((item) => item.status === 'ready'), true);

  // TTL 内直接命中正向缓存，且实时反映 COS 环境变化
  clock = 6_000;
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.com';
  const cachedHit = await inspectCompanyProviderRuntimeCached({
    root,
    cacheTtlMs: 10_000,
    now: () => clock,
    processCheck: processIsAlive,
    fetchImpl: async () => {
      calls += 1;
      return new Response('unexpected', { status: 503 });
    },
  });
  assert.equal(cachedHit.status, 'ready');
  assert.equal(cachedHit.cosConfigured, true);
  assert.equal(calls, 1);

  // 超过 TTL 后重新探测；失败结果不得缓存，恢复后立刻生效
  clock = 11_000;
  const failed = await inspectCompanyProviderRuntimeCached({
    root,
    cacheTtlMs: 10_000,
    now: () => clock,
    processCheck: processIsAlive,
    fetchImpl: async () => {
      calls += 1;
      return new Response('down', { status: 503 });
    },
  });
  assert.equal(failed.status, 'unavailable');
  assert.equal(calls, 2);

  const recovered = await inspectCompanyProviderRuntimeCached({
    root,
    cacheTtlMs: 10_000,
    now: () => clock,
    processCheck: processIsAlive,
    fetchImpl: async () => {
      calls += 1;
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(recovered.status, 'ready');
  assert.equal(calls, 3);
});
