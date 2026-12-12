import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import type { ResourceAccessContext } from '../lib/media-core/access-context.ts';

register('./typescript-extension-loader.mjs', import.meta.url);
const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'volc-asr-'));
const previousRoot = process.env.CREATIVE_STUDIO_DATA_ROOT;
process.env.CREATIVE_STUDIO_DATA_ROOT = fixtureRoot;
delete process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE;

const { createVolcFlashAsrAdapter, volcAsrCost, volcAsrExecutionQuote } = await import('../lib/media-core/adapters/volc-asr.ts');
const { getDb, closeDb } = await import('../lib/db.ts');
const { runWithAccessContext } = await import('../lib/media-core/access-context.ts');
const { checkExecutionReadiness } = await import('../lib/media-core/execution/readiness.ts');
const { createExecutionFacade } = await import('../lib/media-core/execution/operations.ts');
const { createExecutionJournal } = await import('../lib/media-core/execution/journal.ts');
const { registerExecutionInstance } = await import('../lib/media-core/execution/schema.ts');
const { updateActorPolicy, upsertExecutionPool } = await import('../lib/media-core/execution/pools.ts');
const { schemaUpgradeRuntimePaths } = await import('../lib/schema-upgrade/runtime.ts');
const { clearExecutionModuleRuntime, setExecutionModuleRuntime } = await import('../lib/media-core/execution/module-runtime.ts');

const directory = path.join(fixtureRoot, 'audio');
await fs.mkdir(directory, { recursive: true });
const audioPath = path.join(directory, 'sample.wav');
const audio = Buffer.from('synthetic audio');
await fs.writeFile(audioPath, audio);
const originalFetch = globalThis.fetch;

try {
  const input = { audioPath, durationUs: 1_500_000 };
  const adapter = createVolcFlashAsrAdapter({ DOUBAO_TTS_API_KEY: 'test-voice-key' });
  assert.equal(adapter.configured, true);
  assert.equal(createVolcFlashAsrAdapter({}).configured, false);

  const reply = (status: string, body: unknown = {}, httpStatus = 200) =>
    new Response(JSON.stringify(body), { status: httpStatus, headers: { 'X-Api-Status-Code': status } });
  const recognized = {
    result: { text: '测试。', utterances: [{ text: '测试。', words: [
      { text: '测', start_time: 250, end_time: 530 },
      { text: '试', start_time: 520, end_time: 1520 },
    ] }] },
  };

  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-api-key'), 'test-voice-key');
    assert.equal(headers.get('x-api-resource-id'), 'volc.seedasr.auc');
    assert.equal(headers.get('x-api-sequence'), '-1');
    const request = JSON.parse(String(init?.body));
    assert.equal(request.audio.data, audio.toString('base64'));
    assert.equal(request.request.show_utterances, true);
    return reply('20000000', recognized);
  };
  assert.deepEqual(await adapter.transcribe(input), {
    text: '测试。',
    words: [
      { text: '测', startUs: 250_000, endUs: 530_000 },
      { text: '试。', startUs: 530_000, endUs: 1_500_000 },
    ],
  });

  globalThis.fetch = async (_url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-api-key'), 'test-asr-key');
    assert.equal(headers.get('x-api-resource-id'), 'volc.bigasr.auc_turbo');
    return reply('20000003');
  };
  const dedicated = createVolcFlashAsrAdapter({
    CREATIVE_STUDIO_VOLC_ASR_API_KEY: 'test-asr-key',
    CREATIVE_STUDIO_VOLC_ASR_RESOURCE_ID: 'volc.bigasr.auc_turbo',
    DOUBAO_TTS_API_KEY: 'test-voice-key',
  });
  assert.deepEqual(await dedicated.transcribe(input), { text: '', words: [], noSpeech: { provider: 'volc', statusCode: '20000003' } });

  assert.deepEqual(volcAsrCost('volc.seedasr.auc', 15_000_000)?.money, { currency: 'CNY', minor: 1 });
  assert.deepEqual(volcAsrCost('volc.seedasr.auc', 3_600_000_000)?.money, { currency: 'CNY', minor: 80 });
  assert.deepEqual(volcAsrCost('volc.bigasr.auc_turbo', 1_800_000_000)?.money, { currency: 'CNY', minor: 40 });
  assert.equal(volcAsrCost('custom.asr.resource', 15_000_000), null);
  const pricedQuote = volcAsrExecutionQuote('volc.seedasr.auc', 15_000_000);
  assert.equal(pricedQuote.kind, 'priced');
  assert.deepEqual(pricedQuote.reserve, { currency: 'CNY', minor: 1 });
  assert.equal((pricedQuote.pricingSnapshot as { coreModelKey: string }).coreModelKey, 'volc.seedasr.auc');
  assert.equal(volcAsrExecutionQuote('custom.asr.resource', 15_000_000).kind, 'unpriced');

  globalThis.fetch = async () => reply('45000030', { detail: 'test-voice-key' }, 403);
  await assert.rejects(adapter.transcribe(input), /^Error: 当前豆包语音 Key 未开通 ASR 资源 volc\.seedasr\.auc（45000030）$/);
  globalThis.fetch = async () => reply('20000000', { result: { text: '' } });
  await assert.rejects(adapter.transcribe(input), /没有返回正文和逐字时间/);
  globalThis.fetch = async () => reply('20000000', { result: { ...recognized.result, text: '不一致' } });
  await assert.rejects(adapter.transcribe(input), /正文与逐字时间不一致/);

  const mixed = {
    result: {
      text: '你好，World 2026！',
      utterances: [
        { text: '你好，', words: [
          { text: '你好', start_time: 0, end_time: 400 },
          { text: '', start_time: -1, end_time: -1 },
        ] },
        { text: 'World 2026！', words: [
          { text: 'World', start_time: 400, end_time: 800 },
          { text: '   ', start_time: -1, end_time: -1 },
          { text: '2026', start_time: 800, end_time: 1_200 },
          { text: '', start_time: -1, end_time: -1 },
        ] },
      ],
    },
  };
  globalThis.fetch = async () => reply('20000000', mixed);
  assert.deepEqual(await adapter.transcribe(input), {
    text: '你好，World 2026！',
    words: [
      { text: '你好，', startUs: 0, endUs: 400_000 },
      { text: 'World', startUs: 400_000, endUs: 800_000 },
      { text: '2026！', startUs: 800_000, endUs: 1_200_000 },
    ],
  });

  globalThis.fetch = async () => reply('20000000', {
    result: { text: '实际台词', utterances: [{ text: '实际台词', words: [
      { text: '实际', start_time: -1, end_time: 200 },
      { text: '台词', start_time: 200, end_time: 400 },
    ] }] },
  });
  await assert.rejects(adapter.transcribe(input), /逐字时间格式无效/);

  globalThis.fetch = async () => reply('20000000', {
    result: { text: '实际台词', utterances: [{ text: '实际台词', words: [
      { text: '实际', start_time: 300, end_time: 200 },
      { text: '台词', start_time: 200, end_time: 400 },
    ] }] },
  });
  await assert.rejects(adapter.transcribe(input), /逐字时间格式无效/);

  globalThis.fetch = async () => reply('20000000', {
    result: { text: '超出长度', utterances: [{ text: '超出长度', words: [
      { text: '超出', start_time: 1_500, end_time: 1_600 },
      { text: '长度', start_time: 1_600, end_time: 1_700 },
    ] }] },
  });
  await assert.rejects(adapter.transcribe(input), /逐字时间超出正文长度/);

  const db = getDb();
  const readiness = await checkExecutionReadiness({ db, ...schemaUpgradeRuntimePaths(fixtureRoot) });
  assert.equal(readiness.available, true);
  const identity = { instanceId: 'volc-asr-test', fence: 1 };
  registerExecutionInstance(db, { ...identity, deploymentId: 'volc-asr-test' });
  upsertExecutionPool(db, {
    poolKey: 'tts:remote', kind: 'remote', capacity: 1, enabled: true,
    mappingSnapshot: { providerId: 'volc-asr' }, expectedVersion: 0,
  });
  updateActorPolicy(db, {
    actorId: 'user-a', monthlyLimitMinor: null, personalConcurrency: 1, paused: false, expectedVersion: 0,
  });
  const journal = createExecutionJournal({
    deploymentId: 'volc-asr-test',
    directory: path.join(fixtureRoot, 'storage', 'execution-journal', 'volc-asr-test'),
  });
  const runtime = createExecutionFacade({
    db,
    deploymentId: 'volc-asr-test',
    journal,
    actorAllowed: () => true,
    scopeAllowed: () => true,
    maintenance: () => false,
  });
  await runtime.lifecycle.start({
    ...identity, deploymentId: 'volc-asr-test', signal: new AbortController().signal,
  });
  setExecutionModuleRuntime({ facade: runtime.facade, ...identity });

  const access: ResourceAccessContext = {
    kind: 'team', actor: { userId: 'user-a', role: 'admin' },
    assertAccess() {}, resolveOwner() { return 'user-a'; }, registerRootScope() {},
    registerInheritedScope() {}, registerTaskPrincipal() {},
  };
  const transcribe = (taskId: string, retryFailed = false) => runWithAccessContext(access, () => adapter.transcribe({
    audioPath,
    durationUs: 1_500_000,
    execution: {
      taskId,
      step: 'one-click-film-subtitles',
      inputRevision: 'audio-1',
      scope: { resourceType: 'project', resourceId: 'project-a' },
      retryFailed,
    },
  }));

  let retryPosts = 0;
  globalThis.fetch = async () => {
    retryPosts += 1;
    return retryPosts === 1
      ? reply('20000000', { result: { text: '', words: [] } })
      : reply('20000000', recognized);
  };
  await assert.rejects(transcribe('retry-asr'), /没有返回正文和逐字时间/);
  assert.equal(retryPosts, 1);
  assert.deepEqual(await transcribe('retry-asr', true), {
    text: '测试。',
    words: [
      { text: '测', startUs: 250_000, endUs: 530_000 },
      { text: '试。', startUs: 530_000, endUs: 1_500_000 },
    ],
  });
  assert.equal(retryPosts, 2, '明确重试必须产生一次新的有效尝试');
  assert.deepEqual(await transcribe('retry-asr', true), {
    text: '测试。',
    words: [
      { text: '测', startUs: 250_000, endUs: 530_000 },
      { text: '试。', startUs: 530_000, endUs: 1_500_000 },
    ],
  });
  assert.equal(retryPosts, 2, '已有成功结果必须复用，不得重复付费');
  assert.deepEqual(
    db.prepare(`
      SELECT a.transportSeq, a.terminalState, a.submissionState
      FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
      WHERE o.taskId = 'retry-asr' ORDER BY a.transportSeq
    `).all(),
    [
      { transportSeq: 1, terminalState: 'failed', submissionState: 'terminal' },
      { transportSeq: 2, terminalState: 'succeeded', submissionState: 'terminal' },
    ],
    '重试必须保留失败历史并新增一次成功尝试',
  );
  const journalRecords = journal.scan();
  assert.equal(journalRecords.length, 4);
  assert.equal(journalRecords.filter((record) => record.eventType === 'receipt').length, 2);
  assert.equal(journal.verify().valid, true);

  let concurrentPosts = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = async () => {
    concurrentPosts += 1;
    if (concurrentPosts === 1) return reply('20000000', { result: { text: '', words: [] } });
    await gate;
    return reply('20000000', recognized);
  };
  await assert.rejects(transcribe('retry-concurrent'), /没有返回正文和逐字时间/);
  const firstRetry = transcribe('retry-concurrent', true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const duplicateRetry = transcribe('retry-concurrent', true);
  release();
  const [firstResult, duplicateResult] = await Promise.allSettled([firstRetry, duplicateRetry]);
  assert.equal(firstResult.status, 'fulfilled');
  assert.equal(duplicateResult.status, 'fulfilled');
  assert.deepEqual(duplicateResult.value, firstResult.value);
  assert.equal(concurrentPosts, 2, '重复点击只能产生一次新的远端尝试');
  assert.equal(
    db.prepare(`
      SELECT COUNT(*) FROM execution_attempts a JOIN execution_operations o ON o.id = a.operationId
      WHERE o.taskId = 'retry-concurrent'
    `).pluck().get(),
    2,
  );

  // 一次明确重试只许可创建一次新尝试。失败后被动打开编辑器不能重开操作。
  let failedPosts = 0;
  globalThis.fetch = async () => {
    failedPosts += 1;
    return reply('20000000', { result: { text: '', words: [] } });
  };
  await assert.rejects(transcribe('twice-failed'), /没有返回正文和逐字时间/);
  await assert.rejects(transcribe('twice-failed', true), /没有返回正文和逐字时间/);
  assert.equal(db.prepare("SELECT status FROM execution_operations WHERE taskId = 'twice-failed'").pluck().get(), 'failed');
  await assert.rejects(transcribe('twice-failed'));
  assert.equal(failedPosts, 2, '重开编辑器不得再次付费');
  await assert.rejects(transcribe('twice-failed', true));
  assert.equal(failedPosts, 3, '用户仍可再次明确重试');

  console.log('豆包 ASR 适配器契约通过');
} finally {
  clearExecutionModuleRuntime();
  globalThis.fetch = originalFetch;
  closeDb();
  if (previousRoot === undefined) delete process.env.CREATIVE_STUDIO_DATA_ROOT;
  else process.env.CREATIVE_STUDIO_DATA_ROOT = previousRoot;
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
