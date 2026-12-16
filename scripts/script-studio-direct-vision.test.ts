import assert from 'node:assert/strict';
import { createDirectVisionExtractor } from '../lib/script-studio/adapters/direct-vision.ts';
import type { VisionExtractInput } from '../lib/script-studio/adapters/vision-extract.ts';
import { runEvidenceGate } from '../lib/script-studio/evidence-gate.ts';
import { COMPANY_DEEPSEEK_SCRIPT_LIMITS, COMPANY_DEEPSEEK_SCRIPT_MODEL } from '../lib/script-studio/provider-selection.ts';

const input = (count: number): VisionExtractInput => ({ pages: Array.from({ length: count }, (_, pageIndex) => ({
  pageIndex, imageAssetId: `asset-${pageIndex}`, filename: `${pageIndex}.jpg`, sourceWidth: 1200, sourceHeight: 800,
  tiles: [{ mimeType: 'image/jpeg', imageBase64: `image-${pageIndex}` }],
})) });
const response = (imageRefs: number[] = [1]) => ({ productName: '测试床', category: '床', brand: '', sellingPoints: [{
  title: '高脚方便清洁', detail: '床脚高度 15cm，便于清洁床下。', factText: '床脚高度 15cm', evidenceQuote: '15cm高脚', imageRefs, pointType: 'spec', importance: 90,
}] });

for (const count of [2, 50, 55, 101]) {
  const sizes: number[] = [];
  let active = 0;
  let maxActive = 0;
  const extractor = createDirectVisionExtractor(async (request) => {
    assert.equal(request.preserveImageBytes, true);
    assert.equal(request.temperature, 1);
    sizes.push(request.images!.length);
    maxActive = Math.max(maxActive, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return response([1, request.images!.length]);
  }, { id: 'luna', model: 'test' });
  const result = await extractor.extract(input(count));
  assert.equal(sizes.length, Math.ceil(count / 50));
  assert.ok(sizes.every((size) => size <= 50));
  assert.ok(maxActive <= 2);
  assert.equal(sizes.reduce((a, b) => a + b, 0), count);
  assert.equal(result.promptContractVersion, 7);
  assert.equal(result.sellingPoints.at(-1)!.evidenceRefs!.at(-1)!.pageIndex, count - 1, '后续批次必须映射回原页码');
  if (count === 55) assert.deepEqual(sizes, [28, 27]);
}
const deepSeekExtractor = createDirectVisionExtractor(async (request) => {
  assert.equal(request.thinking, undefined);
  assert.equal(request.maxTokens, 16_384);
  assert.equal(request.timeoutMs, 240_000);
  return response();
}, { id: 'deepseek', model: COMPANY_DEEPSEEK_SCRIPT_MODEL }, COMPANY_DEEPSEEK_SCRIPT_LIMITS);
assert.equal((await deepSeekExtractor.extract(input(8))).sellingPoints.length, 1);

let attempts = 0;
const retries = createDirectVisionExtractor(async () => { attempts++; return response(attempts === 1 ? [99] : [1]); }, { id: 'luna', model: 'test' });
await retries.extract(input(2));
assert.equal(attempts, 2, '越界引用必须拒绝并有界重试');
const cancelled = AbortSignal.abort();
await assert.rejects(() => retries.extract(input(2), cancelled), { name: 'AbortError' });
assert.equal(attempts, 2, '取消后不得发起请求');
const valid = (await retries.extract(input(2))).sellingPoints[0]!;
const gate = await runEvidenceGate([valid, { ...valid, evidenceQuote: '' }, { ...valid, evidenceRefs: [{ pageIndex: 999, tileRef: 'tile_1' }] }], {
  manualReview: true, pageCount: 2, pageTileCounts: [1, 1],
  reprobe: { kind: 'vision_closed_question', async verify() { throw new Error('不得自动二次核验'); } },
});
assert.equal(gate.reprobeRequestCount, 0);
assert.equal(gate.points[0]!.usable, true);
assert.equal(gate.points[0]!.riskLevel, 'high');
assert.equal(gate.points[0]!.evidenceGate, 'skipped', '单次识图不得标记核验通过');
assert.equal(gate.excludedStructural, 2);

let deferredCalls = 0;
const deferredSteps: Array<string | undefined> = [];
const deferred = createDirectVisionExtractor(async (request) => {
  deferredCalls += 1;
  deferredSteps.push(request.executionStep);
  throw Object.assign(new Error('等待执行名额'), { code: 'llm_execution_deferred', operationId: 'vision-waiting' });
}, { id: 'luna', model: 'test' });
await assert.rejects(
  deferred.extract(input(2)),
  (error: unknown) => (error as { code?: string }).code === 'llm_execution_deferred',
);
assert.equal(deferredCalls, 1, 'deferred 不得触发识图业务重试');
assert.deepEqual(deferredSteps, ['batch:0:request:1'], '识图操作必须绑定稳定批次与请求序号');

for (const succeedsOnRetry of [true, false]) {
  const events: string[] = [];
  const timeout = new Error('请求失败（HTTP 408）');
  const onTimeout = createDirectVisionExtractor(async ({ executionStep }) => {
    events.push(`开始 ${executionStep}`);
    await Promise.resolve();
    events.push(`结束 ${executionStep}`);
    if (succeedsOnRetry && executionStep?.endsWith(':2')) return response();
    throw timeout;
  }, { id: 'deepseek', model: COMPANY_DEEPSEEK_SCRIPT_MODEL }, COMPANY_DEEPSEEK_SCRIPT_LIMITS);
  if (succeedsOnRetry) {
    const result = await onTimeout.extract(input(1));
    assert.equal(result.batchMetrics?.[0]?.attempts, 2);
    assert.equal(result.sellingPoints.length, 1);
  } else {
    await assert.rejects(onTimeout.extract(input(1)), (error) => error === timeout);
  }
  assert.deepEqual(events, [
    '开始 batch:0:request:1', '结束 batch:0:request:1',
    '开始 batch:0:request:2', '结束 batch:0:request:2',
  ], '代理明确返回 408 时每批最多两次顺序请求');
}

let unknownCalls = 0;
const unknown = Object.assign(new Error('结果未知'), { code: 'llm_execution_unknown' });
const unknownExtractor = createDirectVisionExtractor(async () => {
  unknownCalls++;
  throw unknown;
}, { id: 'deepseek', model: COMPANY_DEEPSEEK_SCRIPT_MODEL }, COMPANY_DEEPSEEK_SCRIPT_LIMITS);
await assert.rejects(unknownExtractor.extract(input(1)), (error) => error === unknown);
assert.equal(unknownCalls, 1, '受理不明不能换一个请求序号重发');

const controller = new AbortController();
const started = Promise.withResolvers<void>();
let cancelledCalls = 0;
const activeExtractor = createDirectVisionExtractor(async ({ signal }) => {
  cancelledCalls++;
  started.resolve();
  await new Promise<never>((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
  });
}, { id: 'deepseek', model: COMPANY_DEEPSEEK_SCRIPT_MODEL }, COMPANY_DEEPSEEK_SCRIPT_LIMITS);
const extracting = activeExtractor.extract(input(1), controller.signal);
await started.promise;
controller.abort();
await assert.rejects(extracting, { name: 'AbortError' });
assert.equal(cancelledCalls, 1, '识图进行中取消，不进入下一次请求');
console.log('script-studio-direct-vision.test.ts: ok');
