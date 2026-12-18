import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { mock } from 'node:test';
import type { ResourceAccessContext } from '../lib/media-core/access-context.ts';

register('./typescript-extension-loader.mjs', import.meta.url);

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-script-provider-execution-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = dataRoot;
delete process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE;

const { getDb, closeDb } = await import('../lib/db.ts');
const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { createExecutionFacade } = await import('../lib/media-core/execution/operations.ts');
const { createExecutionJournal } = await import('../lib/media-core/execution/journal.ts');
const { registerExecutionInstance } = await import('../lib/media-core/execution/schema.ts');
const { updateActorPolicy, upsertExecutionPool } = await import('../lib/media-core/execution/pools.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const {
  clearExecutionModuleRuntime,
  setExecutionModuleRuntime,
} = await import('../lib/media-core/execution/module-runtime.ts');
const {
  completeJson,
  getAvailableProviders,
  LlmExecutionDeferredError,
} = await import('../lib/script-providers/index.ts');

const db = getDb();
getAvailableProviders();
const readiness = await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(dataRoot) });
assert.equal(readiness.available, true);
const identity = { instanceId: 'script-provider-test', fence: 1 };
registerExecutionInstance(db, { ...identity, deploymentId: 'script-provider-test' });
upsertExecutionPool(db, {
  poolKey: 'llm:remote', kind: 'remote', capacity: 1, enabled: true,
  mappingSnapshot: { providerId: 'qwen' }, expectedVersion: 0,
});
updateActorPolicy(db, {
  actorId: 'user-a', monthlyLimitMinor: null, personalConcurrency: 1, paused: false, expectedVersion: 0,
});
updateActorPolicy(db, {
  actorId: 'user-b', monthlyLimitMinor: null, personalConcurrency: 1, paused: false, expectedVersion: 0,
});
const execution = createExecutionFacade({
  db,
  deploymentId: 'script-provider-test',
  journal: createExecutionJournal({
    deploymentId: 'script-provider-test',
    directory: path.join(dataRoot, 'storage', 'execution-journal', 'script-provider-test'),
  }),
  actorAllowed: () => true,
  scopeAllowed: () => true,
  maintenance: () => false,
});
await execution.lifecycle.start({ ...identity, deploymentId: 'script-provider-test', signal: new AbortController().signal });
setExecutionModuleRuntime({ facade: execution.facade, ...identity });

function access(userId: string): ResourceAccessContext {
  return {
    kind: 'team', actor: { userId, role: 'admin' },
    assertAccess() {}, resolveOwner() { return userId; }, registerRootScope() {},
    registerInheritedScope() {}, registerTaskPrincipal() {},
  };
}

function call(userId: string, taskId: string, input: Partial<Parameters<typeof completeJson>[0]> = {}) {
  return runWithAccessContext(access(userId), () => completeJson({
    providerId: 'qwen', systemPrompt: 'system', userPrompt: 'user',
    usageContext: { projectId: `${userId}-project`, refType: 'test', refId: taskId },
    executionContext: {
      taskId, step: 'complete:1', scope: { resourceType: 'project', resourceId: `${userId}-project` },
    },
    ...input,
  } as Parameters<typeof completeJson>[0]));
}

function configureProvider(apiStyle: string, model = 'model-x') {
  db.prepare(`
    UPDATE script_providers SET type=?, apiStyle=?, baseUrl=?, apiKey=?, model=?, enabled=1,
      supportsVision=1, executionScope='external' WHERE id='qwen'
  `).run(apiStyle, apiStyle, 'https://provider.test/v1', 'secret', model);
}

const originalFetch = globalThis.fetch;
const encoder = new TextEncoder();
function sse(chunks: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

try {
  await assert.rejects(
    runWithAccessContext(access('user-a'), () => completeJson({ providerId: 'qwen', systemPrompt: 's', userPrompt: 'u' })),
    /执行上下文|execution context/i,
  );

  configureProvider('openai-compatible');
  // 媒体任务先排队，轮转游标正好指向它。文本请求只能领取 LLM 操作，
  // 不能替视频、图片或画布占住一个没有对应执行器的 not_sent 名额。
  upsertExecutionPool(db, {
    poolKey: 'video:remote', kind: 'remote', capacity: 1, enabled: true,
    mappingSnapshot: { providerId: 'video-test' }, expectedVersion: 0,
  });
  const waitingVideo = execution.facade.enqueue({
    actor: { userId: 'user-a' }, scope: { resourceType: 'project', resourceId: 'user-a-project' },
    operationKey: 'video/older-video/submit/r0', module: 'video', taskId: 'older-video',
    step: 'submit', inputRevision: 'r0', businessAttempt: { id: 'older-video:r0', number: 1 },
    inputSnapshot: {}, inputHash: 'older-video', continuationKey: 'legacy-video.submit',
    providerSnapshot: { providerId: 'video-test' }, requiredPools: ['video:remote'], quote: { kind: 'unpriced' },
  }).operation;
  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  assert.deepEqual(await call('user-b', 'parallel-text'), { ok: true });
  assert.deepEqual(db.prepare(`
    SELECT status, currentAttemptId, currentPermitId FROM execution_operations WHERE id=?
  `).get(waitingVideo.id), { status: 'pending', currentAttemptId: null, currentPermitId: null },
  '文本请求不能截领媒体任务、占用名额');
  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_attempts WHERE operationId=?').pluck().get(waitingVideo.id), 0);
  const videoGrant = execution.facade.admit({ ...identity, operationId: waitingVideo.id });
  assert.equal(videoGrant.kind, 'admitted');
  await execution.facade.settle({
    attemptId: videoGrant.grant.attempt.id, outcome: 'failed', actualCost: null, remoteTerminal: true,
  });

  let fallbackPosts = 0;
  globalThis.fetch = async () => {
    fallbackPosts += 1;
    if (fallbackPosts === 1) return new Response('Unsupported value: temperature is not supported', { status: 400 });
    return Response.json({ choices: [{ message: { content: '{"fallback":true}' } }] });
  };
  assert.deepEqual(await call('user-a', 'fallback', { temperature: 0.2 }), { fallback: true });
  assert.equal(fallbackPosts, 2);
  const fallbackAttempts = db.prepare(`
    SELECT a.transportSeq, a.submissionState, a.terminalState, a.costState
    FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId = 'fallback' ORDER BY a.transportSeq
  `).all() as Array<Record<string, unknown>>;
  assert.equal(fallbackAttempts.length, 2, '内部温度回退必须新增 transport attempt');
  assert.deepEqual(fallbackAttempts.map((attempt) => attempt.transportSeq), [1, 2]);
  assert.equal(fallbackAttempts[0].terminalState, 'failed');
  assert.equal(fallbackAttempts[1].terminalState, 'succeeded');
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM execution_reservations r JOIN execution_operations o ON o.id = r.operationId
    WHERE o.taskId = 'fallback' AND r.kind = 'cost'
  `).pluck().get(), 2, '每次真实传输都必须重新计价');
  db.prepare("UPDATE execution_operations SET resultJson=NULL WHERE taskId='fallback'").run();
  configureProvider('openai-compatible', 'changed-after-accept');
  assert.deepEqual(await call('user-a', 'fallback', { temperature: 0.2 }), { fallback: true });
  assert.equal(fallbackPosts, 2, '回执已落盘但业务 result 尚未结算时，也必须从持久检查点恢复且不重新 POST');

  let regionalPosts = 0;
  configureProvider('openai-compatible', 'GPT-5-6-Luna-Standard');
  globalThis.fetch = async () => {
    regionalPosts += 1;
    if (regionalPosts === 1) return new Response('Bad Request', { status: 400 });
    if (regionalPosts === 2) {
      return Response.json({ error: { message: 'Please use the regional endpoint or create a custom domain for the account.' } },
        { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: '{"retry":true}' } }] });
  };
  await assert.rejects(call('user-a', 'regional-endpoint'), /HTTP 400/);
  await assert.rejects(call('user-a', 'regional-endpoint'), /执行台账/);
  assert.equal(regionalPosts, 1);
  const userRetry = { retryAfterBadRequest: true };
  await assert.rejects(call('user-a', 'regional-endpoint', userRetry), /区域端点/);
  assert.equal(regionalPosts, 2, '一次点击最多提交一次明确被网关拒绝的原请求');
  assert.deepEqual(await call('user-a', 'regional-endpoint', userRetry), { retry: true });
  assert.deepEqual(await call('user-a', 'regional-endpoint', userRetry), { retry: true });
  assert.equal(regionalPosts, 3, '重试成功后沿用检查点');
  assert.deepEqual(db.prepare(`
    SELECT o.businessAttemptNo, o.status, a.errorCode FROM execution_operations o
    JOIN execution_attempts a ON a.id=o.currentAttemptId
    WHERE o.taskId='regional-endpoint' ORDER BY o.businessAttemptNo
  `).all(), [
    { businessAttemptNo: 1, status: 'failed', errorCode: 'http_400' },
    { businessAttemptNo: 2, status: 'failed', errorCode: 'llm_regional_endpoint_required' },
    { businessAttemptNo: 3, status: 'succeeded', errorCode: null },
  ]);

  db.prepare("UPDATE script_providers SET maxTokens=8192 WHERE id='qwen'").run();
  const jsonRetryLimits: Array<number | undefined> = [];
  globalThis.fetch = async (_url, init) => {
    jsonRetryLimits.push(JSON.parse(String(init?.body)).max_tokens);
    const content = jsonRetryLimits.length < 3 ? '{"draft":"unfinished' : '{"draft":"complete"}';
    return Response.json({ choices: [{ message: { content } }] });
  };
  await assert.rejects(call('user-a', 'truncated-script', { maxTokens: 3600 }), /返回了无效 JSON/);
  db.prepare("UPDATE execution_operations SET resultJson=NULL WHERE taskId='truncated-script'").run();
  await assert.rejects(call('user-a', 'truncated-script'), /返回了无效 JSON/);
  const retryInvalid = { retryAfterInvalidJson: true };
  await assert.rejects(call('user-a', 'truncated-script', { ...retryInvalid, userPrompt: 'changed' }), { code: 'idempotency_conflict' });
  assert.deepEqual(jsonRetryLimits, [3600], '未请求重试或输入发生变化时不能重提已有任务');
  await assert.rejects(call('user-a', 'truncated-script', retryInvalid), /返回了无效 JSON/);
  assert.deepEqual(jsonRetryLimits, [3600, undefined], '一次显式重试只提交一轮，新请求未指定上限时交给模型');
  assert.deepEqual(await call('user-a', 'truncated-script', retryInvalid), { draft: 'complete' });
  assert.deepEqual(await call('user-a', 'truncated-script', retryInvalid), { draft: 'complete' });
  assert.deepEqual(jsonRetryLimits, [3600, undefined, undefined], '有效回复复用，避免重复提交');

  configureProvider('openai-responses');
  globalThis.fetch = async () => sse([
    'data: {"type":"response.output_text.delta","delta":"{\\"protocol\\":\\"responses\\"}"}\n\n',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
  ]);
  assert.deepEqual(await call('user-a', 'responses'), { protocol: 'responses' });

  configureProvider('anthropic-messages', 'claude-sonnet-4-6');
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.max_tokens, 8192, 'Messages 协议的必填参数不可省略');
    assert.deepEqual(body.thinking, { type: 'adaptive' });
    assert.equal(body.temperature, undefined);
    return Response.json({
      content: [{ type: 'text', text: '{"protocol":"anthropic"}' }], usage: { input_tokens: 2, output_tokens: 1 },
    });
  };
  assert.deepEqual(await call('user-a', 'anthropic'), { protocol: 'anthropic' });

  configureProvider('native-gemini', 'gemini-3.5-flash');
  globalThis.fetch = async (_url, init) => {
    const generation = JSON.parse(String(init?.body)).generationConfig;
    assert.equal(Object.hasOwn(generation, 'maxOutputTokens'), false);
    assert.equal(generation.thinkingConfig.thinkingLevel, 'HIGH');
    return Response.json({
      candidates: [{ content: { parts: [{ text: '{"protocol":"gemini"}' }] } }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
    });
  };
  assert.deepEqual(await call('user-a', 'gemini'), { protocol: 'gemini' });
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId IN ('responses', 'anthropic', 'gemini')
  `).pluck().get(), 3, '所有协议的真实 POST 都必须经过 06 transmit');

  configureProvider('openai-compatible');
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  let holdStarted!: () => void;
  const started = new Promise<void>((resolve) => { holdStarted = resolve; });
  globalThis.fetch = async () => {
    holdStarted();
    await hold;
    return Response.json({ choices: [{ message: { content: '{"held":true}' } }] });
  };
  const holding = call('user-a', 'holding');
  await started;
  let deferred: unknown;
  const second = call('user-b', 'waiting', { maxTokens: 4000 }).catch((error) => { deferred = error; });
  await second;
  assert.ok(deferred instanceof LlmExecutionDeferredError);
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId = 'waiting'
  `).pluck().get(), 0, 'deferred 不得消耗提交预算或创建 transport');
  assert.equal(db.prepare("SELECT status FROM execution_operations WHERE taskId = 'waiting'").pluck().get(), 'deferred');
  // 模拟升级前未显式指定 maxTokens 的任务，原来由适配器填入供应商上限。
  await assert.rejects(call('user-b', 'legacy-default'), LlmExecutionDeferredError);
  const { snapshotSha256 } = await import('../lib/media-core/execution/payloads.ts');
  const legacy = JSON.parse(db.prepare("SELECT inputSnapshotJson FROM execution_operations WHERE taskId='legacy-default'").pluck().get() as string);
  delete legacy.textDefaults;
  legacy.provider.maxTokens = 5300;
  db.prepare("UPDATE execution_operations SET inputSnapshotJson=?, inputSnapshotSha256=? WHERE taskId='legacy-default'")
    .run(JSON.stringify(legacy), snapshotSha256(legacy));
  releaseHold();
  assert.deepEqual(await holding, { held: true });

  db.prepare("UPDATE script_providers SET maxTokens=8192 WHERE id='qwen'").run();
  const sentTokenLimits: Array<number | undefined> = [];
  globalThis.fetch = async (_url, init) => {
    sentTokenLimits.push(JSON.parse(String(init?.body)).max_tokens);
    return Response.json({ choices: [{ message: { content: '{"resumed":true}' } }] });
  };
  assert.deepEqual(await call('user-b', 'waiting'), { resumed: true });
  assert.deepEqual(await call('user-b', 'legacy-default'), { resumed: true });
  assert.deepEqual(await call('user-b', 'new-configured-limit'), { resumed: true });
  assert.deepEqual(sentTokenLimits, [4000, 5300, undefined], '续跑保留已冻结的显式或隐式上限，新文本任务不透传供应商预估值');
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId = 'waiting'
  `).pluck().get(), 1);

  upsertExecutionPool(db, {
    poolKey: 'llm:remote', kind: 'remote', capacity: 4, enabled: true,
    mappingSnapshot: { providerId: 'qwen' }, expectedVersion: 1,
  });
  let interruptedPosts = 0;
  globalThis.fetch = async () => {
    interruptedPosts += 1;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{\\"partial\\":"}]}\n\n'));
        controller.error(new Error('socket reset'));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  await assert.rejects(
    call('user-a', 'stream-interrupted', { onTextDelta: () => undefined }),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error
      && (error as { code?: string }).code === 'llm_execution_unknown'),
  );
  assert.equal(interruptedPosts, 1, '流中断不得盲目回退或重试');
  assert.equal(db.prepare("SELECT status FROM execution_operations WHERE taskId = 'stream-interrupted'").pluck().get(), 'unknown');
  assert.equal(db.prepare(`
    SELECT submissionState FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId = 'stream-interrupted'
  `).pluck().get(), 'maybe_sent', '流中断不能按免费未提交结算');

  let unknownPosts = 0;
  globalThis.fetch = async () => {
    unknownPosts += 1;
    throw new Error('network unknown: temperature unsupported value');
  };
  await assert.rejects(
    call('user-b', 'network-unknown', { temperature: 0.2 }),
    (error: unknown) => Boolean(error && typeof error === 'object' && 'code' in error
      && (error as { code?: string }).code === 'llm_execution_unknown'),
  );
  assert.equal(unknownPosts, 1, '只有明确 HTTP 温度拒绝才允许内部回退');
  assert.equal(db.prepare("SELECT status FROM execution_operations WHERE taskId = 'network-unknown'").pluck().get(), 'unknown');

  // 模拟单条混剪再次创作：同一素材的稳定调用身份继续碰到旧 unknown，不能再次 POST。
  const unknownOperationId = db.prepare("SELECT id FROM execution_operations WHERE taskId = 'network-unknown'").pluck().get();
  for (let repeat = 0; repeat < 2; repeat += 1) {
    await assert.rejects(
      call('user-b', 'network-unknown', { temperature: 0.2, retryAfterBadRequest: true, retryAfterInvalidJson: true }),
      (error: unknown) => error instanceof Error && error.message === 'LLM 调用结果尚未核清，未自动重提',
    );
  }
  assert.equal(unknownPosts, 1, '重新进入同一任务不能重提结果未知的调用');
  assert.equal(db.prepare("SELECT id FROM execution_operations WHERE taskId = 'network-unknown'").pluck().get(), unknownOperationId);
  assert.equal(db.prepare('SELECT COUNT(*) FROM execution_attempts WHERE operationId = ?').pluck().get(unknownOperationId), 1);

  // 经授权的补跑使用独立修订；旧 unknown 与费用预留不被新结果覆盖。
  const oldAttempt = db.prepare('SELECT * FROM execution_attempts WHERE operationId=?').get(unknownOperationId);
  const oldReservations = db.prepare('SELECT * FROM execution_reservations WHERE operationId=? ORDER BY id').all(unknownOperationId);
  let recoveryPosts = 0;
  globalThis.fetch = async () => {
    recoveryPosts += 1;
    return Response.json({ choices: [{ message: { content: '{"recovered":true}' } }] });
  };
  const recoveryInput = {
    temperature: 0.2,
    executionContext: {
      taskId: 'network-unknown', step: 'complete:1',
      scope: { resourceType: 'project', resourceId: 'user-b-project' },
      inputRevision: 'operator-recovery-1',
      businessAttempt: { id: 'operator-recovery-1', number: 2 },
    },
  };
  await assert.rejects(call('user-b', 'network-unknown', recoveryInput), LlmExecutionDeferredError);
  assert.equal(recoveryPosts, 0, '独立修订不能绕过仍占用的成员名额');
  updateActorPolicy(db, {
    actorId: 'user-b', monthlyLimitMinor: null, personalConcurrency: 2, paused: false, expectedVersion: 1,
  });
  assert.deepEqual(await call('user-b', 'network-unknown', recoveryInput), { recovered: true });
  assert.deepEqual(await call('user-b', 'network-unknown', recoveryInput), { recovered: true });
  assert.equal(recoveryPosts, 1, '补跑脚本重入必须复用成功检查点');
  assert.equal(db.prepare('SELECT status FROM execution_operations WHERE id=?').pluck().get(unknownOperationId), 'unknown');
  assert.deepEqual(db.prepare('SELECT * FROM execution_attempts WHERE operationId=?').get(unknownOperationId), oldAttempt);
  assert.deepEqual(db.prepare('SELECT * FROM execution_reservations WHERE operationId=? ORDER BY id').all(unknownOperationId), oldReservations);

  // DeepSeek 的团队费用按冻结费率和实际 token 回执结算。
  fs.mkdirSync(path.join(dataRoot, 'storage', 'run'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'config.yaml'), 'model_list: []\n');
  fs.writeFileSync(path.join(dataRoot, 'storage', 'run', 'stack.json'), JSON.stringify({ litellmPid: process.pid, proxyPort: 4000 }));
  const deepSeekAttempt = db.prepare(`
    SELECT a.id, a.costState, a.actualMinor, a.pricingSnapshotJson
    FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
    WHERE o.taskId = ?
  `);
  for (const [model, apiStyle] of [
    ['DeepSeek-V4-1-Flash-OpenAi', 'openai-compatible'],
    ['DeepSeek-V4-1-Flash', 'openai-compatible'],
    ['DeepSeek-V4-1-Flash', 'anthropic-messages'],
  ] as const) {
    configureProvider(apiStyle, model);
    db.prepare("UPDATE script_providers SET executionScope='company', baseUrl='http://127.0.0.1:4000/v1' WHERE id='qwen'").run();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/health/liveliness')) return new Response('ok');
      if (apiStyle === 'anthropic-messages') {
        assert.equal(String(url), 'http://127.0.0.1:4000/v1/messages');
        return sse([
          { type: 'message_start', message: { usage: { input_tokens: 150_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 40_000, output_tokens: 1 } } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"ok":true}' } },
          { type: 'message_delta', usage: { output_tokens: 100_000 } },
        ].map((event) => `data: ${JSON.stringify(event)}\n\n`));
      }
      assert.equal(String(url), 'http://127.0.0.1:4000/v1/chat/completions');
      return Response.json({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 200_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 40_000 } },
      });
    };
    const taskId = `deepseek-pricing-${model}-${apiStyle}`;
    assert.deepEqual(await call('user-b', taskId, apiStyle === 'anthropic-messages' ? { onTextDelta: () => {} } : {}), { ok: true });
    const attempt = deepSeekAttempt.get(taskId) as { id: string; costState: string; actualMinor: number; pricingSnapshotJson: string };
    assert.equal(attempt.costState, 'settled');
    assert.equal(attempt.actualMinor, 49, '¥0.490 按人民币分入团队账本');
    assert.deepEqual(JSON.parse(attempt.pricingSnapshotJson).priceComponents.map((item: { unitPriceMicros: number }) => item.unitPriceMicros), [840_000, 3_220_000]);
    assert.equal(db.prepare('SELECT costMicros FROM usage_ledger WHERE executionAttemptId = ?').pluck().get(attempt.id), 490_000);
  }
  configureProvider('openai-compatible', 'DeepSeek-V4-1-Flash-OpenAi');
  db.prepare("UPDATE script_providers SET executionScope='company', baseUrl='http://127.0.0.1:4000/v1' WHERE id='qwen'").run();
  const { extractSellingPointsWithLLM } = await import('../lib/media-core/packaging-extraction.ts');
  // 批量语义评分走真实快照、准入和兼容协议，只模拟网络响应。
  const { scoreBatchSemanticMatrix } = await import('../lib/batch-production/semantic-match.ts');
  const scoringBodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    scoringBodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      choices: [{ message: { content: '{"score_matrix":[[0.8]],"hook_scores":[0.7]}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 8240, completion_tokens_details: { reasoning_tokens: 8100 } },
    });
  };
  const score = (taskId: string, model = 'DeepSeek-V4-1-Flash-OpenAi') => runWithAccessContext(access('user-b'), () => scoreBatchSemanticMatrix({
    providerId: 'qwen', model, sentences: [{ id: 's', text: '产品', keywords: [] }],
    scenes: [{ assetKey: 'a', assetFingerprint: 'fp', sceneIndex: 0, startUs: 0, endUs: 1e6, description: '产品', labels: [], quality: 1 }],
    execution: { taskId, scope: { resourceType: 'project', resourceId: 'user-b-project' } },
  }));
  assert.equal((await score('semantic-default')).fallback, false);
  assert.equal(Object.hasOwn(scoringBodies[0], 'max_tokens'), false, '公司 DeepSeek 推理不能被 8000 截断');
  const storedScoring = JSON.parse(db.prepare("SELECT inputSnapshotJson FROM execution_operations WHERE taskId='semantic-default'").pluck().get() as string);
  assert.equal(storedScoring.request.maxTokens, undefined);
  const legacyId = 'semantic-legacy';
  await call('user-b', legacyId, {
    ...storedScoring.request, maxTokens: 8000,
    usageContext: { ...storedScoring.request.usageContext, refId: legacyId },
    executionContext: { ...storedScoring.request.executionContext, taskId: legacyId, preserveRequestLimits: undefined },
  });
  assert.equal((await score(legacyId)).fallback, false);
  assert.equal(scoringBodies.length, 2, '重入沿用旧快照，不能重新提交');
  assert.equal(scoringBodies[1].max_tokens, 8000);
  await score('semantic-other', 'model-x');
  assert.equal(scoringBodies[2].max_tokens, 8000);
  configureProvider('openai-compatible', 'DeepSeek-V4-1-Flash-OpenAi');
  await score('semantic-external');
  assert.equal(scoringBodies[3].max_tokens, 8000, '同名外部模型不变');
  db.prepare("UPDATE script_providers SET executionScope='company', baseUrl='http://127.0.0.1:4000/v1' WHERE id='qwen'").run();
  let chunkPosts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    const rows = ++chunkPosts === 1 ? 4 : 1;
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ score_matrix: Array(rows).fill([0.8]), hook_scores: [0.7] }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 80 },
    });
  };
  const resumeScore = (pause?: AbortController) => runWithAccessContext(access('user-b'), () => scoreBatchSemanticMatrix({
    providerId: 'qwen', model: 'DeepSeek-V4-1-Flash-OpenAi',
    sentences: Array.from({ length: 5 }, (_, i) => ({ id: 's' + i, text: '产品' + i, keywords: [] })),
    scenes: [{ assetKey: 'a', assetFingerprint: 'fp', sceneIndex: 0, startUs: 0, endUs: 1e6, description: '产品', labels: [], quality: 1 }],
    execution: { taskId: 'semantic-resume', scope: { resourceType: 'project', resourceId: 'user-b-project' },
      businessAttempt: { id: 'intent', number: 1 }, inputRevision: 'intent' },
    signal: pause?.signal, beforeRequest: () => { if (chunkPosts === 1) pause?.abort(); },
  }));
  await assert.rejects(resumeScore(new AbortController()), { name: 'AbortError' });
  assert.equal(chunkPosts, 1);
  assert.equal((await resumeScore()).fallback, false);
  assert.equal(chunkPosts, 2, '两块各发送一次，继续时不重新发送已结算的分块');
  // 即使供应商仍配置旧的 1,200，纯文本卖点也应能收到超过这个长度的完整结果。
  db.prepare("UPDATE script_providers SET maxTokens=1200 WHERE id='qwen'").run();
  const packagingBodies: Record<string, unknown>[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    const body = JSON.parse(String(init?.body));
    packagingBodies.push(body);
    const outputTokens = body.max_tokens === 1200 ? 940 : 1845;
    return Response.json({
      choices: [{ message: { content: '{"points":["坐深有65厘米"]}' } }],
      usage: { prompt_tokens: 250, completion_tokens: outputTokens, completion_tokens_details: { reasoning_tokens: outputTokens - 41 } },
    });
  };
  const extract = (taskId = 'packaging-default') => runWithAccessContext(access('user-b'), () => extractSellingPointsWithLLM(
    '这款沙发坐深有65厘米', 'qwen', undefined, { taskId, scope: { resourceType: 'project', resourceId: 'user-b-project' } },
  ));
  assert.deepEqual(await extract(), ['坐深有65厘米']);
  assert.deepEqual(await extract(), ['坐深有65厘米']);
  assert.equal(packagingBodies.length, 1);
  assert.equal(Object.hasOwn(packagingBodies[0], 'max_tokens'), false);
  assert.equal(packagingBodies[0].timeout, undefined, '包装卖点沿用代理默认时限');
  assert.equal(packagingBodies[0].extra_body, undefined, '卖点提取保留模型默认推理');
  assert.equal((deepSeekAttempt.get('packaging-default') as {costState: string}).costState, 'settled');
  const storedPackaging = JSON.parse(db.prepare(
    "SELECT inputSnapshotJson FROM execution_operations WHERE taskId='packaging-default'",
  ).pluck().get() as string);
  assert.equal(storedPackaging.textDefaults, 'model');
  assert.equal(storedPackaging.request.timeoutMs, 30_000);
  assert.equal(storedPackaging.request.maxTokens, undefined);
  const oldTask = 'packaging-legacy';
  await call('user-b', oldTask, {
    ...storedPackaging.request, maxTokens: 1200,
    usageContext: { ...storedPackaging.request.usageContext, refId: oldTask },
    executionContext: { ...storedPackaging.request.executionContext, taskId: oldTask },
  });
  assert.equal(packagingBodies[1].max_tokens, 1200);
  assert.deepEqual(await extract(oldTask), ['坐深有65厘米']);
  assert.equal(packagingBodies.length, 2, '已有旧额度回执的任务只复用结果，不再计费');
  db.prepare("UPDATE script_providers SET maxTokens=8192 WHERE id='qwen'").run();
  globalThis.fetch = async (url) => String(url).endsWith('/health/liveliness')
    ? new Response('ok') : Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  assert.deepEqual(await call('user-b', 'deepseek-missing-usage'), { ok: true });
  const missing = deepSeekAttempt.get('deepseek-missing-usage') as { id: string; costState: string; actualMinor: null };
  assert.equal(missing.costState, 'unknown');
  assert.equal(missing.actualMinor, null);
  assert.equal(db.prepare('SELECT status FROM usage_call_events WHERE executionAttemptId = ?').pluck().get(missing.id), 'uncertain');
  assert.equal(db.prepare('SELECT COUNT(*) FROM usage_ledger WHERE executionAttemptId = ?').pluck().get(missing.id), 0);

  // v31 首稿先排队；升级后按冻结参数发出一次，再次进入时使用同一回执。
  const replayActor = 'user-c';
  const replayPolicy = { actorId: replayActor, monthlyLimitMinor: null, personalConcurrency: 1 };
  const paused = updateActorPolicy(db, { ...replayPolicy, paused: true, expectedVersion: 0 });
  const legacyTask = 'deepseek-v31-draft';
  const getSnapshot = db.prepare<[string], { inputSnapshotJson: string; inputHash: string }>(
    'SELECT inputSnapshotJson, inputHash FROM execution_operations WHERE taskId = ?',
  );
  const studioUsage = (refId: string) => ({
    refId, refType: 'script-studio-generate', projectId: replayActor + '-project',
  });
  const replayBodies: Array<{ model: string; max_tokens: number; extra_body?: unknown; timeout?: number }> = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    replayBodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: '{"draft":"saved"}' } }] });
  };
  await assert.rejects(call(replayActor, legacyTask, { maxTokens: 8192, thinking: 'disabled', usageContext: studioUsage(legacyTask) }), LlmExecutionDeferredError);
  const legacySnapshot = getSnapshot.get(legacyTask)!;
  const legacyRequest = JSON.parse(legacySnapshot.inputSnapshotJson).request;
  assert.equal(Object.hasOwn(legacyRequest.executionContext, 'preserveRequestLimits'), false);
  assert.equal(Object.hasOwn(legacyRequest, 'timeoutMs'), false);
  assert.equal(replayBodies.length, 0);
  updateActorPolicy(db, { ...replayPolicy, paused: false, expectedVersion: paused.version });
  const currentLimits = { maxTokens: 16_384, timeoutMs: 240_000 };
  const upgradedInput = (taskId: string) => ({
    ...currentLimits,
    usageContext: studioUsage(taskId),
    executionContext: {
      taskId, step: 'complete:1', scope: { resourceType: 'project', resourceId: replayActor + '-project' },
      preserveRequestLimits: true,
    },
  });
  const timer = mock.method(globalThis, 'setTimeout');
  try {
    assert.deepEqual(await call(replayActor, legacyTask, upgradedInput(legacyTask)), { draft: 'saved' });
    const timeouts = timer.mock.calls.map((call) => call.arguments[1]);
    assert.ok(timeouts.includes(120_000), '旧首稿沿用适配器默认 120 秒超时');
    assert.ok(!timeouts.includes(240_000));
  } finally {
    timer.mock.restore();
  }
  assert.deepEqual(replayBodies[0].extra_body, { thinking: { type: 'disabled' } });
  assert.equal(replayBodies[0].max_tokens, 8192);
  assert.equal(replayBodies[0].timeout, undefined, '冻结旧首稿沿用代理默认时限');
  assert.deepEqual(await call(replayActor, legacyTask, upgradedInput(legacyTask)), { draft: 'saved' });
  await assert.rejects(call(replayActor, legacyTask, { ...upgradedInput(legacyTask), userPrompt: 'changed' }),
    { code: 'idempotency_conflict' });
  assert.deepEqual(getSnapshot.get(legacyTask), legacySnapshot);
  assert.equal(replayBodies.length, 1);

  // 已部署 v32 的快照带标记；相同请求即使省略标记也能读取原回执。
  const currentTask = 'deepseek-v32-draft';
  assert.deepEqual(await call(replayActor, currentTask, upgradedInput(currentTask)), { draft: 'saved' });
  const currentSnapshot = getSnapshot.get(currentTask)!;
  assert.equal(JSON.parse(currentSnapshot.inputSnapshotJson).request.executionContext.preserveRequestLimits, true);
  assert.equal(replayBodies[1].max_tokens, 16_384);
  assert.equal(replayBodies[1].extra_body, undefined);
  assert.equal(replayBodies[1].model, 'DeepSeek-V4-1-Flash-OpenAi');
  assert.equal(replayBodies[1].timeout, 230, '详情页长请求须比冻结的 240 秒应用上限早 10 秒返回');
  assert.deepEqual(await call(replayActor, currentTask, { ...currentLimits, usageContext: studioUsage(currentTask) }), { draft: 'saved' });
  assert.deepEqual(getSnapshot.get(currentTask), currentSnapshot);
  assert.equal(replayBodies.length, 2);

  // 单条混剪的公司 DeepSeek 请求关闭推理。完整空回执结算一次，不能反复占用名额。
  const { singleVideoAnalysisOptions } = await import('../lib/final-edit/adapters/video-analysis.ts');
  const model = { executionScope: 'company', apiStyle: 'openai-compatible', model: 'DeepSeek-V4-1-Flash-OpenAi' } as const;
  const options = singleVideoAnalysisOptions(db, model, 'shots', 'clip', false);
  assert.equal(options.thinking, 'disabled');
  assert.equal(singleVideoAnalysisOptions(db, model, 'shots', 'clip', true).localSceneReason, undefined);
  assert.deepEqual(singleVideoAnalysisOptions(db, { ...model, executionScope: 'external' }, 'shots', 'clip', false), {});
  assert.deepEqual(singleVideoAnalysisOptions(db, { ...model, model: 'other' }, 'shots', 'clip', false), {});
  const analyze = (id: string, legacy = false) => call(replayActor, id, {
    thinking: legacy ? undefined : options.thinking,
    usageContext: { refType: 'video-analysis', refId: id },
    executionContext: { taskId: `video-analysis:${id}`, step: 'analyze:1', scope: { resourceType: 'shot_set', resourceId: 'shots' } },
  });
  const usage = { prompt_tokens: 3330, completion_tokens: 357, completion_tokens_details: { reasoning_tokens: 357 } };
  for (const reason of ['stop', 'length']) {
    let posts = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/health/liveliness')) return new Response('ok');
      posts++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.timeout, undefined, '单条素材分析沿用代理默认时限');
      assert.deepEqual(body.extra_body, { thinking: { type: 'disabled' } });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      return Response.json({ choices: [{ finish_reason: reason, message: { content: '', reasoning_content: 'private' } }], usage });
    };
    const code = `llm_analysis_empty_${reason}`;
    for (let i = 0; i < 2; i++) {
      await assert.rejects(analyze(reason), (error: unknown) => options.localSceneReason?.(error) === code);
    }
    assert.equal(posts, 1);
    assert.deepEqual(db.prepare(`SELECT a.errorCode, a.costState, a.terminalState, o.status,
      (SELECT COUNT(*) FROM llm_execution_checkpoints WHERE operationId=o.id) checkpoints
      FROM execution_attempts a JOIN execution_operations o ON o.id=a.operationId WHERE o.taskId=?`).get(`video-analysis:${reason}`),
    { errorCode: code, costState: 'settled', terminalState: 'failed', status: 'failed', checkpoints: 0 });
  }

  let deepSeekEmptyPosts = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.response_format, { type: 'json_object' });
    if (body.extra_body) {
      assert.deepEqual(body.extra_body, { thinking: { type: 'disabled' } });
      assert.equal(body.max_tokens, 8192);
      return Response.json({ choices: [{ message: { content: '{"script":"有正文的首稿"}' } }] });
    }
    deepSeekEmptyPosts += 1;
    return Response.json({ choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] });
  };
  assert.deepEqual(await call('user-b', 'deepseek-first-draft', { thinking: 'disabled', maxTokens: 8192 }), { script: '有正文的首稿' });
  assert.equal(db.prepare("SELECT json_extract(inputSnapshotJson, '$.request.thinking') FROM execution_operations WHERE taskId = 'deepseek-first-draft'").pluck().get(), 'disabled');
  for (const thinking of [undefined, 'disabled'] as const) {
    await assert.rejects(call('user-b', 'deepseek-empty-json', { thinking }), {
      code: 'llm_execution_unknown',
      message: 'LLM 调用结果尚未核清，未自动重提（模型服务返回了空内容）',
    });
  }
  assert.equal(deepSeekEmptyPosts, 1);

  // 旧版本用了 357 个推理 token、没有正文且丢了异常分类。禁止重发和改写旧账。
  let legacyPosts = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health/liveliness')) return new Response('ok');
    legacyPosts++;
    assert.equal(JSON.parse(String(init?.body)).extra_body, undefined);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '' } }], usage });
  };
  await assert.rejects(analyze('clip', true), { code: 'llm_execution_unknown' });
  const oldId = (deepSeekAttempt.get('video-analysis:clip') as { id: string }).id;
  // 夹具不上传图片。把这条已结算用量标成视觉调用，复原旧服务丢失分类的记录。
  db.prepare("UPDATE usage_ledger SET category='llm_vision' WHERE executionAttemptId=?").run(oldId);
  db.prepare("UPDATE execution_attempts SET errorCode='transport_unknown' WHERE id=?").run(oldId);
  const oldState = () => db.prepare('SELECT * FROM execution_attempts WHERE id=?').get(oldId);
  const beforeRecovery = oldState();
  await assert.rejects(analyze('clip'), (error: unknown) => {
    assert.equal(options.localSceneReason?.(error), 'llm_response_empty');
    assert.equal(singleVideoAnalysisOptions(db, model, 'other', 'clip', false).localSceneReason?.(error), undefined);
    assert.equal(singleVideoAnalysisOptions(db, model, 'shots', 'other', false).localSceneReason?.(error), undefined);
    return true;
  });
  assert.deepEqual(oldState(), beforeRecovery);
  db.prepare("UPDATE usage_ledger SET detailJson=json_set(detailJson,'$.rawUsage.completion_tokens_details.reasoning_tokens',356) WHERE executionAttemptId=?").run(oldId);
  await assert.rejects(analyze('clip'), (error: unknown) => {
    assert.equal((error as { code: string }).code, 'llm_execution_unknown');
    assert.equal(options.localSceneReason?.(error), undefined, '不能把普通提交未知当成空正文');
    return true;
  });
  assert.equal(legacyPosts, 1);

  console.log('script provider execution tests passed');
} finally {
  clearExecutionModuleRuntime();
  globalThis.fetch = originalFetch;
  closeDb();
  fs.rmSync(dataRoot, { recursive: true, force: true });
}
