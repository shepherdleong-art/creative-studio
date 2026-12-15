/**
 * Script Provider Registry
 *
 * Unified entry point for script generation LLM providers.
 * Provider credentials are resolved from local SQLite settings.
 */

import type {
  ProviderConfig,
  ProviderMeta,
  AnalysisInput,
  AnalysisResult,
} from './types';
import {
  buildAnalysisPrompt,
  completeOpenAiCompatibleJson,
  parseJsonResponse,
  type ChatImagePart,
} from './openai-compatible';
import {
  completeOpenAiResponsesJson,
  usesOpenAiResponses,
} from './openai-responses';
import {
  completeAnthropicMessagesJson,
  usesAnthropicMessages,
} from './anthropic-messages';
import { geminiCompleteJson } from './gemini';
import { LLM_REGIONAL_ENDPOINT_REQUIRED, PROVIDER_REGIONAL_ENDPOINT_HINT } from './error-diagnostics.ts';
import { toScriptProviderMeta } from './config';
import { isCosMediaConfigured, tryUploadBufferToCosAndSign } from '../cos-media.ts';
import type { LlmUsageContext, LlmUsageContextInput } from '../usage-llm.ts';
import { llmExecutionQuote } from '../usage-llm.ts';
import { createHash } from 'node:crypto';
import { requireAccessContext } from '../media-core/access-context.ts';
import { getExecutionModuleRuntime } from '../media-core/execution/module-runtime.ts';
import { executeExecutionContinuation, registerExecutionContinuation } from '../media-core/execution/module-adapters.ts';
import { ExecutionTransportFailure, transportFailureHint } from '../media-core/execution/transport-failure.ts';
import { restoreStoredSnapshot } from '../media-core/execution/payloads.ts';
import type { ExecutionGrant, OperationRecord } from '../media-core/execution/context.ts';
import type { LlmExecutionTransport } from './transport-execution.ts';
import { readLlmExecutionCheckpoint, writeLlmExecutionCheckpoint } from './execution-checkpoints.ts';
import { getDb } from '../db.ts';
import {
  ProviderExecutionGateError,
  assertProviderExecutionAvailable,
  evaluateProviderExecutionGate,
} from '../provider-execution-gate';
import {
  listScriptProviderMeta,
  resolveStoredScriptProvider,
  getScriptProviderDefaults,
} from './store';

export type {
  ProviderConfig,
  ProviderMeta,
  AnalysisInput,
  AnalysisResult,
  ScriptOutput,
  ScriptSegment,
  DroppedShot,
  SellingPointMapEntry,
  SelectedSellingPoint,
  SellingPointRanking,
  ScriptStrategyAnalysisV3,
  ScriptOutputV3,
  ScriptSegmentV3,
  StoredScriptOutput,
} from './types';

export function getAvailableProviders(): ProviderMeta[] {
  return listScriptProviderMeta();
}

export function getProviderMeta(providerId: string): ProviderMeta | undefined {
  return getAvailableProviders().find((p) => p.id === providerId);
}

export function estimateVisionAnalysisCost(providerId: string, requestCount: number): number {
  const runtime = resolveStoredScriptProvider(providerId);
  return Number((Math.max(0, Math.trunc(requestCount)) * runtime.visionCostPerRequest).toFixed(6));
}

function resolveConfig(providerId: string): ProviderConfig {
  return getScriptProviderDefaults(providerId);
}

function checkConfigured(providerId: string): void {
  const runtime = resolveStoredScriptProvider(providerId);
  const meta = toScriptProviderMeta(runtime);
  if (!meta.configured) {
    throw new Error(`${runtime.name} 未配置完整：${runtime.missing.join(', ')}`);
  }
}

export async function assertStoredScriptProviderExecutionAvailable(
  providerId: string,
  options: {
    capability: 'model' | 'media';
    mediaTransportAvailable?: boolean;
  },
): Promise<void> {
  checkConfigured(providerId);
  const runtime = resolveStoredScriptProvider(providerId);
  await assertProviderExecutionAvailable(runtime, options);
}

function assertExternalProviderExecutionAvailable(
  runtime: ReturnType<typeof resolveStoredScriptProvider>,
  capability: 'model' | 'media',
): void {
  const result = evaluateProviderExecutionGate({ provider: runtime, capability });
  if (!result.allowed) {
    throw new ProviderExecutionGateError(result.code, result.message, result.executionScope);
  }
}

export interface LlmExecutionRequestBudget {
  kind: 'script-studio-text' | 'script-studio-phase';
  taskId: string;
  requestedCount: number;
  planIndex: number;
  purpose: string;
}

export interface LlmExecutionContext {
  taskId: string;
  step: string;
  inputRevision?: string;
  scope: { resourceType: string; resourceId: string };
  requiredPools?: readonly string[];
  businessAttempt?: { id: string; number: number };
  requestBudget?: LlmExecutionRequestBudget;
  /** 已冻结的请求保留原有输出额度与请求超时。 */
  preserveRequestLimits?: boolean;
}

type LlmRequestBudgetReserver = (db: ReturnType<typeof getDb>, budget: LlmExecutionRequestBudget) => void;
let llmRequestBudgetReserver: LlmRequestBudgetReserver | null = null;

/** 模块在运行时注册自己的持久预算；公共传输层只在真正获准后调用。 */
export function registerLlmExecutionRequestBudgetReserver(reserver: LlmRequestBudgetReserver): void {
  llmRequestBudgetReserver = reserver;
}

export interface CompleteJsonInput {
  providerId: string;
  /** 任务快照固定的模型；提供时覆盖当前供应商配置，避免排队期间配置漂移改变实际调用。 */
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  /** Opt-in for company OpenAI-compatible routes verified to accept disabled thinking. */
  thinking?: 'disabled';
  timeoutMs?: number;
  signal?: AbortSignal;
  images?: Array<{ mimeType: string; imageBase64: string }>;
  preserveImageBytes?: boolean;
  usageContext?: LlmUsageContextInput;
  executionContext?: LlmExecutionContext;
  /** A new user action may retry an earlier, definitive HTTP 400 for the same input. */
  retryAfterBadRequest?: boolean;
  /** A new user action may retry a saved response that could not be parsed as JSON. */
  retryAfterInvalidJson?: boolean;
  onTextDelta?: (accumulated: string) => void;
  onReasoningDelta?: (accumulated: string) => void;
}

export class LlmExecutionUnknownError extends Error {
  readonly code = 'llm_execution_unknown';
  readonly failureCode?: string | null;
  readonly attemptId?: string | null;

  constructor(failureCode?: string | null, attemptId?: string | null) {
    const hint = transportFailureHint(failureCode);
    super(`LLM 调用结果尚未核清，未自动重提${hint ? `（${hint}）` : ''}`);
    this.name = 'LlmExecutionUnknownError';
    this.failureCode = failureCode;
    this.attemptId = attemptId;
  }
}

function llmOperationFailureCode(operation: OperationRecord): string | null {
  return operation.currentAttemptId
    ? getDb().prepare('SELECT errorCode FROM execution_attempts WHERE id = ?')
      .pluck().get(operation.currentAttemptId) as string | null
    : null;
}

function unknownLlmOperation(operation: OperationRecord): LlmExecutionUnknownError {
  return new LlmExecutionUnknownError(llmOperationFailureCode(operation), operation.currentAttemptId);
}

export class LlmExecutionDeferredError extends Error {
  readonly code = 'llm_execution_deferred';
  readonly operationId: string;
  readonly waitReason: string | null;

  constructor(operationId: string, waitReason: string | null) {
    super('LLM 调用正在等待统一执行名额');
    this.name = 'LlmExecutionDeferredError';
    this.operationId = operationId;
    this.waitReason = waitReason;
  }
}

async function completeJsonDirect<T>(
  input: CompleteJsonInput,
  executionTransport?: LlmExecutionTransport,
  frozenRuntime?: Partial<ReturnType<typeof resolveStoredScriptProvider>>,
  legacyDefaults = false,
): Promise<T> {
  checkConfigured(input.providerId);
  const storedRuntime = resolveStoredScriptProvider(input.providerId);
  const configuredRuntime = { ...storedRuntime, ...(frozenRuntime ?? {}), apiKey: storedRuntime.apiKey };
  const runtime = input.model?.trim() ? { ...configuredRuntime, model: input.model.trim() } : configuredRuntime;
  const capability = input.images?.length ? 'media' : 'model';
  let images: ChatImagePart[] | undefined = input.images;
  if (runtime.executionScope === 'company') {
    // 公司视觉调用的图片必须经受控媒体传输（COS 上传 + 预签名 URL），不内联 base64；
    // COS 未配置时门禁失败关闭。
    await assertProviderExecutionAvailable(runtime, {
      capability,
      mediaTransportAvailable: isCosMediaConfigured(),
    });
    if (input.images?.length) {
      images = await Promise.all(input.images.map(async (image) => {
        const imageUrl = await tryUploadBufferToCosAndSign(Buffer.from(image.imageBase64, 'base64'), image.mimeType,
          { ...(input.preserveImageBytes ? { compress: false } : {}), signal: input.signal });
        if (!imageUrl) {
          throw new Error('公司供应商的视觉媒体传输未配置：请在 .env.local 配置 CREATIVE_STUDIO_COS_SECRET_ID / CREATIVE_STUDIO_COS_SECRET_KEY / CREATIVE_STUDIO_COS_DOMAIN 后重启');
        }
        return { mimeType: image.mimeType, imageUrl };
      }));
    }
  } else {
    // 保持直连路径同步：创建请求后立即 abort 时，供应商 Adapter 必须已经接管 signal。
    assertExternalProviderExecutionAvailable(runtime, capability);
  }
  const defaultOptions = {
    usageContext: { enabled: true } satisfies LlmUsageContext,
  };
  const options = {
    ...defaultOptions,
    legacyDefaults,
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    thinking: input.thinking,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    images,
    onTextDelta: input.onTextDelta,
    onReasoningDelta: input.onReasoningDelta,
    executionTransport,
    usageContext: {
      ...defaultOptions.usageContext,
      ...(input.usageContext ?? {}),
      enabled: true,
    } satisfies LlmUsageContext,
  };

  if (runtime.apiStyle === 'native-gemini') {
    return geminiCompleteJson<T>(options, runtime);
  }

  if (usesOpenAiResponses(runtime.apiStyle)) {
    return completeOpenAiResponsesJson<T>(resolveConfig(input.providerId), options, runtime);
  }

  if (usesAnthropicMessages(runtime.apiStyle)) {
    return completeAnthropicMessagesJson<T>(resolveConfig(input.providerId), options, runtime);
  }

  return completeOpenAiCompatibleJson<T>(resolveConfig(input.providerId), options, runtime);
}

type LlmOperationSnapshot = {
  request: CompleteJsonInput;
  provider: ReturnType<typeof providerExecutionSnapshot>;
  /** 旧快照没有此字段，未指定上限时仍使用冻结的供应商值。 */
  textDefaults?: 'model';
};

function providerExecutionSnapshot(runtime: ReturnType<typeof resolveStoredScriptProvider>) {
  return {
    id: runtime.id,
    name: runtime.name,
    type: runtime.type,
    apiStyle: runtime.apiStyle,
    model: runtime.model,
    baseUrl: runtime.baseUrl,
    maxTokens: runtime.maxTokens,
    executionScope: runtime.executionScope,
    supportsVision: runtime.supportsVision,
  };
}

function persistentRequest(input: CompleteJsonInput): CompleteJsonInput {
  return {
    providerId: input.providerId,
    model: input.model,
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    thinking: input.thinking,
    timeoutMs: input.timeoutMs,
    images: input.images,
    preserveImageBytes: input.preserveImageBytes,
    usageContext: input.usageContext,
    executionContext: input.executionContext,
  };
}

async function executeLlmGrant(
  grant: ExecutionGrant,
  facade: LlmExecutionTransport['facade'],
  liveInput?: CompleteJsonInput,
): Promise<void> {
  const snapshot = grant.inputSnapshot as LlmOperationSnapshot;
  const transport: LlmExecutionTransport = {
    facade,
    grant,
    quote: grant.operation.quote,
    persistCheckpoint: (attemptId, rawText) => writeLlmExecutionCheckpoint(grant.operation.id, attemptId, rawText),
  };
  const input = liveInput
    ? {
      ...liveInput,
      maxTokens: snapshot.request.maxTokens,
      thinking: snapshot.request.thinking,
      timeoutMs: snapshot.request.timeoutMs,
    }
    : snapshot.request;
  try {
    const requestBudget = input.executionContext?.requestBudget;
    if (requestBudget && grant.attempt.submitRound === 1) {
      if (!llmRequestBudgetReserver) throw new Error('server LLM 请求预算尚未注册，拒绝继续执行');
      llmRequestBudgetReserver(getDb(), requestBudget);
    }
    await completeJsonDirect(input, transport, snapshot.provider, snapshot.textDefaults !== 'model');
  } catch (error) {
    if (!transport.submittingStarted) {
      await facade.settle({
        attemptId: grant.attempt.id,
        outcome: 'not_created',
        actualCost: null,
        remoteTerminal: true,
        errorCode: 'preflight_failed',
      });
    }
    throw error;
  }
}

const LLM_CONTINUATION_KEY = 'script-providers.completeJson.v1';

registerExecutionContinuation(LLM_CONTINUATION_KEY, async (grant, facade) => {
  await executeLlmGrant(grant, facade);
});

function llmResponseText(operationId: string, result: unknown): string | null {
  return typeof result === 'string' ? result : readLlmExecutionCheckpoint(operationId);
}

export async function completeJson<T>(input: CompleteJsonInput): Promise<T> {
  const moduleRuntime = getExecutionModuleRuntime();
  if (!moduleRuntime) return completeJsonDirect<T>(input);
  const context = input.executionContext;
  if (!context?.taskId.trim() || !context.step.trim() || !context.scope.resourceId.trim()) {
    throw new Error('server LLM 调用缺少稳定执行上下文');
  }
  if (input.signal?.aborted) throw new DOMException('脚本生成已取消', 'AbortError');
  const access = requireAccessContext();
  if (access.kind !== 'team') throw new Error('server LLM 调用缺少团队发起人上下文');
  checkConfigured(input.providerId);
  const stored = resolveStoredScriptProvider(input.providerId);
  const runtime = input.model?.trim() ? { ...stored, model: input.model.trim() } : stored;
  const capability = input.images?.length ? 'media' : 'model';
  if (runtime.executionScope === 'company') {
    await assertProviderExecutionAvailable(runtime, {
      capability,
      mediaTransportAvailable: isCosMediaConfigured(),
    });
  } else {
    assertExternalProviderExecutionAvailable(runtime, capability);
  }
  input.signal?.throwIfAborted();
  const provider = providerExecutionSnapshot(runtime);
  let snapshot: LlmOperationSnapshot = {
    request: persistentRequest(input), provider,
    ...(!input.images?.length ? { textDefaults: 'model' as const } : {}),
  };
  const revision = context.inputRevision ?? 'r1';
  let inputRevision = revision;
  let operationKey = `llm/${context.taskId}/${context.step}/${inputRevision}`;
  const requiredPools = context.requiredPools ?? ['llm:remote'];
  // 准入预估与实际请求分开，结算仍按供应商回执。
  const quote = llmExecutionQuote(runtime, runtime.model, {
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
    maxTokens: input.maxTokens ?? runtime.maxTokens,
  });
  let inputHash = createHash('sha256').update(JSON.stringify({ snapshot, context })).digest('hex');
  const findOperation = getDb().prepare<[string, string], {
    id: string;
    inputSnapshotJson: string;
    inputSnapshotSha256: string | null;
    inputHash: string;
    resultJson: string | null;
    status: OperationRecord['status'];
    terminalState: string | null;
    errorCode: string | null;
  }>(`
    SELECT o.id, o.inputSnapshotJson, o.inputSnapshotSha256, o.inputHash, o.resultJson, o.status, a.terminalState, a.errorCode
    FROM execution_operations o LEFT JOIN execution_attempts a ON a.id = o.currentAttemptId
    WHERE o.actorId = ? AND o.operationKey = ?
  `);
  let existing = findOperation.get(access.actor.userId, operationKey);
  let retry = 0;
  // preserveRequestLimits controls replay. v31 snapshots omit it and deployed v32 snapshots can include it.
  const comparable = (request: CompleteJsonInput) => JSON.stringify({
    ...persistentRequest(request),
    model: undefined,
    executionContext: request.executionContext && { ...request.executionContext, preserveRequestLimits: undefined },
  });
  while (existing) {
    const persisted = restoreStoredSnapshot(
      getDb(),
      JSON.parse(existing.inputSnapshotJson) as unknown,
      existing.inputSnapshotSha256,
    ) as LlmOperationSnapshot;
    // Replaying the same Script Studio step after an upgrade keeps its original request limits.
    const resumed = {
      ...input,
      maxTokens: context.preserveRequestLimits ? persisted.request.maxTokens : input.maxTokens ?? persisted.request.maxTokens,
      thinking: persisted.request.thinking,
      timeoutMs: context.preserveRequestLimits ? persisted.request.timeoutMs : input.timeoutMs,
    };
    const sameRequest = comparable(resumed) === comparable(persisted.request);

    let retryable = input.retryAfterBadRequest && existing.status === 'failed' && existing.terminalState === 'failed'
      && (existing.errorCode === 'http_400' || existing.errorCode === LLM_REGIONAL_ENDPOINT_REQUIRED);
    if (sameRequest && input.retryAfterInvalidJson && existing.status === 'succeeded') {
      const result: unknown = existing.resultJson === null ? null : JSON.parse(existing.resultJson);
      const rawText = llmResponseText(existing.id, result);
      if (rawText !== null) {
        try { parseJsonResponse(rawText, runtime.name); }
        catch { retryable = true; }
      }
    }
    if (!retryable) {
      if (sameRequest) {
        snapshot = persisted;
        inputHash = existing.inputHash;
      }
      break;
    }
    retry += 1;
    inputRevision = `${revision}:retry-${retry}`;
    operationKey = `llm/${context.taskId}/${context.step}/${inputRevision}`;
    existing = findOperation.get(access.actor.userId, operationKey);
  }
  const businessAttempt = context.businessAttempt ?? {
    id: retry === 0 ? `${context.taskId}:${context.step}` : operationKey,
    number: retry + 1,
  };
  const enqueue = () => moduleRuntime.facade.enqueue({
    operationKey,
    actor: { userId: access.actor.userId },
    scope: context.scope,
    module: 'llm',
    taskId: context.taskId,
    step: context.step,
    inputRevision,
    businessAttempt,
    inputSnapshot: snapshot,
    inputHash,
    continuationKey: LLM_CONTINUATION_KEY,
    providerSnapshot: provider,
    configVersion: `${runtime.apiStyle}:${runtime.model}:${runtime.baseUrl}`,
    requiredPools,
    quote,
  });
  let operation = enqueue().operation;
  for (;;) {
    input.signal?.throwIfAborted();
    if (operation.status === 'succeeded') {
      const rawText = llmResponseText(operation.id, operation.result);
      if (rawText === null) throw new Error('LLM 执行检查点缺少原始正文');
      return parseJsonResponse<T>(rawText, runtime.name);
    }
    if (operation.status === 'failed') {
      const cause = llmOperationFailureCode(operation);
      if (cause === 'llm_analysis_empty_stop' || cause === 'llm_analysis_empty_length') {
        throw new ExecutionTransportFailure(cause);
      }
      const message = cause === LLM_REGIONAL_ENDPOINT_REQUIRED
        ? PROVIDER_REGIONAL_ENDPOINT_HINT : 'LLM 调用失败，请查看执行台账';
      throw new Error(message, { cause });
    }
    if (operation.status === 'unknown' || operation.status === 'reconciling') {
      throw unknownLlmOperation(operation);
    }
    // 保留文本任务之间的成员轮转。其他模块有自己的 worker，不能代领后留下未发送的许可。
    const admitted = moduleRuntime.facade.admit({
      instanceId: moduleRuntime.instanceId,
      fence: moduleRuntime.fence,
      module: 'llm',
    });
    if (admitted.kind !== 'admitted') {
      throw new LlmExecutionDeferredError(operation.id, operation.waitReason);
    }
    const own = admitted.grant.operation.id === operation.id;
    try {
      if (admitted.grant.continuationKey === LLM_CONTINUATION_KEY) {
        await executeLlmGrant(admitted.grant, moduleRuntime.facade, own ? input : undefined);
      } else {
        await executeExecutionContinuation(admitted.grant, moduleRuntime.facade);
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      if (own) {
        operation = enqueue().operation;
        if (operation.status === 'unknown' || operation.status === 'reconciling') {
          throw unknownLlmOperation(operation);
        }
        throw error;
      }
    }
    input.signal?.throwIfAborted();
    operation = enqueue().operation;
  }
}

export async function analyzeSellingPoints(
  input: AnalysisInput,
  providerId: string,
  usageContext?: LlmUsageContextInput,
  executionContext?: LlmExecutionContext,
): Promise<AnalysisResult> {
  const defaultCompletionOptions = {
    usageContext: { enabled: true } satisfies LlmUsageContext,
  };
  return completeJson<AnalysisResult>({
    providerId,
    systemPrompt: 'You are a professional e-commerce content strategist. Always respond with valid JSON only, no markdown fences.',
    userPrompt: buildAnalysisPrompt(input),
    temperature: 0.7,
    usageContext: { ...defaultCompletionOptions.usageContext, ...(usageContext ?? {}) },
    executionContext,
  });
}
