// Requires a standalone build and Playwright Chromium.
// TEAM_ACCEPTANCE_STANDALONE_DIR can point at the exact release under test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createCoreUsageSnapshot, resolveCoreUsagePlan } from '../lib/usage-pricing.ts';
import { activateFixtureAdministrator, withLocalService } from './team-server/page-speed-fixtures.mjs';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const recordsPath = '/api/usage/records';
const overviewPath = '/api/team/console/overview';
const proxyState = overview => overview.setup.items.find(row => row.key === 'company-proxy').state;
const interruptedKey = 'llm-call:fixture-interrupted';
const returns = [{
  eventKey: 'llm-call:fixture-completed',
  category: 'llm_text',
  quantity: { request: 1 },
  costMicros: 20_000,
  provider: {
    providerTable: 'script_providers', providerId: 'gpt', providerName: '隔离脚本供应商',
    providerType: 'openai-compatible', apiStyle: 'openai-compatible', executionScope: 'company',
    configuredModel: 'GPT-5-6-Luna-Standard', requestModel: 'GPT-5-6-Luna-Standard',
  },
}, {
  eventKey: 'tts-call:fixture-completed',
  category: 'tts',
  quantity: { character: 3 },
  costMicros: 840,
  provider: {
    providerTable: 'final_edit_tts_providers', providerId: 'doubao-seed-tts-2', providerName: '隔离配音供应商',
    providerType: 'doubao-http-chunked', configuredModel: 'seed-tts-2.0', requestModel: 'seed-tts-2.0',
  },
}];

async function prepareAdministrator(service) {
  const api = createUiAcceptanceApi(service.origin);
  const admin = { id: 'fixture-admin', password: randomUUID() + 'Aa!9' };
  const adminSession = await activateFixtureAdministrator(service, api, admin);
  return { admin, adminSession, api };
}

test('独占启动恢复遗留调用，并用同一份账本重复启动而不重复扣费', async () => {
  await withLocalService(async ({ instanceId, restart, openDb, buildId, ...service }) => {
    const { adminSession, api } = await prepareAdministrator(service);
    const { user } = await api.json(adminSession, '/api/team/auth/session');
    const db = openDb();
    try {
      const at = new Date().toISOString();
      const insert = db.prepare(`INSERT INTO usage_call_events
        (eventKey, status, ownerInstanceId, snapshotJson, refType, refId, createdAt, updatedAt, actorUserId)
        VALUES (?, 'started', ?, ?, ?, ?, ?, ?, ?)`);
      for (const { eventKey, provider } of [...returns, { ...returns[0], eventKey: interruptedKey }]) {
        const refType = eventKey.split(':')[0].replace('-call', '');
        const plan = resolveCoreUsagePlan(provider);
        assert.ok(plan, '夹具供应商须可按生产定价结算');
        const snapshot = createCoreUsageSnapshot(provider, plan, { startedAt: at, refType, refId: eventKey });
        insert.run(eventKey, instanceId, JSON.stringify(snapshot), refType, eventKey, at, at, user.id);
      }
      // The uncertain state has no public API projection, so read the durable state at the restart boundary.
      const status = db.prepare('SELECT status FROM usage_call_events WHERE eventKey = ?').pluck();
      await api.json(adminSession, '/api/usage');
      assert.equal((await api.json(adminSession, recordsPath)).total, 0);
      for (const eventKey of [...returns.map(row => row.eventKey), interruptedKey]) {
        assert.equal(status.get(eventKey), 'started', '当前实例的请求在用量查询后仍可结算');
      }

      // Persist the two successful provider replies at the crash boundary, before the ledger is written.
      const billable = db.prepare("UPDATE usage_call_events SET status = 'billable', usageJson = ? WHERE eventKey = ?");
      db.transaction(() => {
        for (const { eventKey, quantity, category } of returns) {
          billable.run(JSON.stringify({ quantity, category, callCount: 1 }), eventKey);
        }
      })();

      const firstRestart = await restart();
      assert.notEqual(firstRestart, instanceId);
      assert.equal(status.get(interruptedKey), 'uncertain', '重启就绪时已识别上次实例遗留的在途调用');
      await expect.poll(() => returns.map(row => status.get(row.eventKey)), { timeout: 5_000 })
        .toEqual(['recorded', 'recorded']);
      const readCharges = async () => {
        const { items, total } = await api.json(adminSession, recordsPath);
        assert.equal(total, 2);
        return items.map(({ id, eventKey, category, costMicros }) => ({ id, eventKey, category, costMicros }))
          .sort((left, right) => left.eventKey.localeCompare(right.eventKey));
      };
      const charged = await readCharges();
      assert.deepEqual(charged.map(({ eventKey, category, costMicros }) => ({ eventKey, category, costMicros })),
        returns.map(({ eventKey, category, costMicros }) => ({ eventKey, category, costMicros })));

      const secondRestart = await restart();
      assert.notEqual(secondRestart, firstRestart);
      assert.equal(status.get(interruptedKey), 'uncertain');
      assert.deepEqual(await readCharges(), charged);
      console.log(JSON.stringify({ buildId, restartCount: 2, interruptedStatus: status.get(interruptedKey),
        charges: charged.map(({ category, costMicros }) => ({ category, costMicros })) }));
    } finally {
      db.close();
    }
  }, { restartable: true });
});

test('总览手动刷新等待新的探针结果，30 秒自动刷新读取快照', async () => {
  let holdNext = false;
  let heldResponse;
  let healthStatus = 503;
  const proxy = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/health/liveliness') {
      response.writeHead(404).end();
      return;
    }
    if (holdNext) {
      heldResponse = response;
      holdNext = false;
      return;
    }
    response.writeHead(healthStatus).end();
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    await withLocalService(async (service) => {
      const { admin, adminSession, api } = await prepareAdministrator(service);
      await expect.poll(async () => proxyState(await api.json(adminSession, overviewPath))).toBe('action');
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext();
        await context.route('**/*', route => new URL(route.request().url()).origin === service.origin
          ? route.continue() : route.abort('blockedbyclient'));
        const page = await context.newPage();
        await page.clock.install();
        const isOverview = url => new URL(url).pathname === overviewPath;
        await page.goto(service.origin + '/team/login');
        await page.locator('input[autocomplete="username"]').fill(admin.id);
        await page.locator('input[autocomplete="current-password"]').fill(admin.password);
        await page.getByRole('button', { name: '登录', exact: true }).click();
        await page.waitForURL(url => url.pathname === '/');
        const status = page.getByTestId('setup-company-proxy');
        await expect(status).toContainText('未连接');
        const requests = [];
        const responses = [];
        page.on('request', request => {
          if (isOverview(request.url())) requests.push(request.method() + new URL(request.url()).search);
        });
        page.on('response', response => {
          if (isOverview(response.url())) responses.push(response);
        });

        holdNext = true;
        const button = page.getByRole('button', { name: /^刷新(?:状态)?$/ });
        await button.click();
        await expect.poll(() => requests.length).toBe(1);
        assert.deepEqual(requests, ['GET?refresh=1']);
        await expect.poll(() => Boolean(heldResponse)).toBe(true);

        const [cached, streamedPage] = await Promise.all([
          api.raw(adminSession, overviewPath, { signal: AbortSignal.timeout(3_000) }),
          api.raw(adminSession, '/', { headers: { RSC: '1' }, signal: AbortSignal.timeout(3_000) }),
        ]);
        assert.equal(cached.status, 200);
        assert.equal(proxyState(await cached.json()), 'action');
        assert.equal(streamedPage.status, 200);
        assert.match(streamedPage.headers.get('content-type') ?? '', /text\/x-component/);
        const flight = await streamedPage.text();
        assert.match(flight, /公司模型代理/);
        assert.match(flight, /未连接/);
        assert.equal(heldResponse.closed, false, '普通 GET 和 RSC 在探针放行之前即可返回上次状态');
        healthStatus = 200;
        heldResponse.writeHead(healthStatus).end();
        await expect.poll(() => responses.length).toBe(1);
        const [refreshed] = responses;
        assert.equal(refreshed.status(), 200);
        assert.equal(proxyState(await refreshed.json()), 'ok');
        await expect(status).toContainText('已就绪');
        await expect(button).toBeEnabled();

        await page.clock.runFor(30_000);
        await expect.poll(() => responses.length).toBe(2);
        const automatic = responses[1];
        assert.equal(automatic.status(), 200);
        assert.equal(proxyState(await automatic.json()), 'ok');
        assert.deepEqual(requests, ['GET?refresh=1', 'GET']);
        console.log(JSON.stringify({ buildId: service.buildId, requests,
          browserClockAdvanceMs: 30_000, plainWhileProbePending: 'action', rscWhileProbePending: 'action',
          refreshed: 'ok', automatic: 'ok' }));
      } finally {
        await browser.close();
      }
    }, {
      configure({ root, env }) {
        const serviceRoot = path.join(root, 'service');
        fs.mkdirSync(serviceRoot);
        fs.writeFileSync(path.join(serviceRoot, 'resolved-services.json'), JSON.stringify({
          schemaVersion: 1, deploymentId: env.CREATIVE_STUDIO_DEPLOYMENT_ID, serviceRoot,
          liteLLMPort: proxy.address().port, services: [{ role: 'litellm' }],
        }));
        env.CREATIVE_STUDIO_SERVICE_ROOT = serviceRoot;
      },
    });
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
});
