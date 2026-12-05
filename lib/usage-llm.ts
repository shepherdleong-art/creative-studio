import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ScriptProviderRuntimeConfig } from './script-providers/config.ts';
import {
  calculateUsageCostMicros,
  createCoreUsageSnapshot,
  normalizeGptTokenUsage,
  resolveCoreUsagePlan,
  type CoreUsageProviderSnapshot,
  type NormalizedGptTokenUsage,
} from './usage-pricing.ts';
import {
  beginUsageCall,
  drainBillableUsageCalls,
  markUsageCallBillable,
  markUsageCallUncertain,
} from './usage-ledger.ts';
import { parseUsageSnapshot } from './usage-snapshot.ts';
import { getDb } from './db.ts';
import type { CostQuote, Money } from './media-core/execution/context.ts';

export interface LlmUsageContext {
  enabled: true;
  projectId?: string;
  refType?: string;
  refId?: string;
  executionAttemptId?: string | null;
}

/** Public call-site shape; the registry always merges enabled: true. */
export type LlmUsageContextInput = Omit<LlmUsageContext, 'enabled'> & { enabled?: boolean };

export interface LlmUsageAttempt {
  callId: string;
  eventKey: string;
  db: Database.Database;
  tokenPricing: boolean;
  apiStyle: ScriptProviderRuntimeConfig['apiStyle'];
}

type PricingRuntime = Pick<ScriptProviderRuntimeConfig, 'id' | 'name' | 'type' | 'apiStyle' | 'model' | 'executionScope' | 'baseUrl'>;

interface ParsedGptUsage {
  promptTokens: number;
  completionTokens: number;
  cachedReadTokens: number;
  normalized: NormalizedGptTokenUsage;
  rawUsage: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tokenNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function readCachedTokens(usage: Record<string, unknown>): number | null {
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const cachedValue = promptDetails?.cached_tokens ?? inputDetails?.cached_tokens;
  return cachedValue === undefined ? 0 : tokenNumber(cachedValue);
}

function parseTokenUsage(value: unknown, anthropic = false): ParsedGptUsage | null {
  if (!isRecord(value)) return null;
  const input = tokenNumber(value.prompt_tokens ?? value.input_tokens);
  const completionTokens = tokenNumber(value.completion_tokens ?? value.output_tokens);
  const cachedReadTokens = anthropic ? tokenNumber(value.cache_read_input_tokens ?? 0) : readCachedTokens(value);
  const cacheCreation = anthropic ? tokenNumber(value.cache_creation_input_tokens ?? 0) : 0;
  if (input === null || completionTokens === null || cachedReadTokens === null || cacheCreation === null) return null;
  const promptTokens = anthropic ? input + cachedReadTokens + cacheCreation : input;
  if (!Number.isSafeInteger(promptTokens)) return null;
  return {
    promptTokens,
    completionTokens,
    cachedReadTokens,
    normalized: normalizeGptTokenUsage({ promptTokens, completionTokens, cachedReadTokens }),
    rawUsage: value,
  };
}

function createProviderSnapshot(
  runtime: PricingRuntime,
  requestModel: string,
): CoreUsageProviderSnapshot {
  return {
    providerTable: 'script_providers',
    providerId: runtime.id,
    providerName: runtime.name,
    providerType: runtime.type?.trim() || runtime.apiStyle,
    executionScope: runtime.executionScope,
    apiStyle: runtime.apiStyle,
    configuredModel: runtime.model,
    requestModel,
    baseUrl: runtime.baseUrl,
  };
}

function microsToMoney(micros: number): Money {
  return { currency: 'CNY', minor: Math.ceil(micros / 10_000) };
}

export function llmExecutionQuote(
  runtime: PricingRuntime,
  requestModel: string,
  input: { systemPrompt: string; userPrompt: string; maxTokens: number },
): CostQuote {
  const provider = createProviderSnapshot(runtime, requestModel);
  const plan = resolveCoreUsagePlan(provider);
  if (!plan) return { kind: 'unpriced', pricingSnapshot: null };
  const { coreModelKey, pricingVersion, priceComponents } = plan;
  if (plan.unit === 'request') {
    return { kind: 'priced', reserve: microsToMoney(plan.unitPriceMicros), pricingSnapshot: { coreModelKey, pricingVersion, priceComponents } };
  }
  // 用提示词字节数与输出上限预留；图片及推理的用量以供应商回执为准。
  const estimated = calculateUsageCostMicros(plan, {
    inputTokens: Buffer.byteLength(input.systemPrompt) + Buffer.byteLength(input.userPrompt),
    outputTokens: input.maxTokens,
  });
  return {
    kind: 'priced',
    reserve: microsToMoney(estimated),
    pricingSnapshot: createCoreUsageSnapshot(provider, plan, { refType: 'llm_call', refId: '' }),
  };
}

export function llmTransportActualCost(
  runtime: PricingRuntime,
  requestModel: string,
  usage?: unknown,
  quote?: CostQuote,
): Money | null {
  const plan = resolveCoreUsagePlan(createProviderSnapshot(runtime, requestModel));
  if (!plan) return null;
  if (plan.unit === 'request') return microsToMoney(plan.unitPriceMicros);
  const frozen = quote && parseUsageSnapshot(quote.pricingSnapshot);
  const measured = parseTokenUsage(usage, runtime.apiStyle === 'anthropic-messages');
  if (!measured || !frozen?.ok || frozen.parsed.snapshot.coreModelKey !== plan.coreModelKey) return null;
  return microsToMoney(calculateUsageCostMicros(frozen.parsed.snapshot.priceComponents, {
    inputTokens: measured.promptTokens,
    outputTokens: measured.completionTokens,
  }));
}

/** Create durable started evidence for recognized company LLM identities. */
export function beginLlmUsageCall(
  runtime: PricingRuntime,
  requestModel: string,
  context?: LlmUsageContext,
  quote?: CostQuote,
): LlmUsageAttempt | null {
  if (!context?.enabled) return null;

  // 生产 runtime.type 来自 script_providers；直接适配器/测试调用若省略 type，
  // createProviderSnapshot 才按协议值兼容。canonical gpt 的存量空 type 由 seed 修复。
  let db: Database.Database | undefined;
  const provider = createProviderSnapshot(runtime, requestModel);
  const plan = resolveCoreUsagePlan(provider);
  if (!plan) return null;
  const tokenPricing = plan.unit === 'token';
  const frozen = tokenPricing && quote ? parseUsageSnapshot(quote.pricingSnapshot) : null;
  if (frozen && (!frozen.ok || frozen.parsed.snapshot.coreModelKey !== plan.coreModelKey)) return null;

  const callId = randomUUID();
  const eventKey = `llm-call:${callId}`;
  const projectId = context.projectId?.trim() || '';
  const refType = context.refType?.trim() || 'llm_call';
  const refId = context.refId?.trim() || callId;
  const snapshot = frozen?.ok
    ? { ...frozen.parsed.snapshot, startedAt: new Date().toISOString(), projectId, refType, refId }
    : createCoreUsageSnapshot(provider, plan, { projectId, refType, refId });

  try {
    db ??= getDb();
    const started = beginUsageCall(db, {
      eventKey,
      snapshot,
      projectId,
      refType,
      refId,
      executionAttemptId: context.executionAttemptId,
    });
    if (!started.ok) return null;
    return { callId, eventKey, db, tokenPricing, apiStyle: runtime.apiStyle };
  } catch {
    // Usage accounting is explicitly best-effort and must never block the model request.
    return null;
  }
}

function estimateTokenUsage(serializedPrompt: string, rawOutput: string): ParsedGptUsage {
  const promptTokens = Array.from(serializedPrompt).length;
  const completionTokens = Array.from(rawOutput).length;
  return {
    promptTokens,
    completionTokens,
    cachedReadTokens: 0,
    normalized: normalizeGptTokenUsage({ promptTokens, completionTokens, cachedReadTokens: 0 }),
    rawUsage: {},
  };
}

/** Mark a successful HTTP response before business JSON parsing, then drain best-effort. */
export function finishLlmUsageCall(
  attempt: LlmUsageAttempt | null,
  input: {
    usage: unknown;
    serializedPrompt: string;
    rawOutput: string;
    hasImages: boolean;
  },
): void {
  if (!attempt) return;

  try {
    const parsed = parseTokenUsage(input.usage, attempt.tokenPricing && attempt.apiStyle === 'anthropic-messages');
    if (attempt.tokenPricing && !parsed) {
      markUsageCallUncertain(attempt.db, attempt.eventKey, 'LLM token usage unavailable', 'started');
      return;
    }
    const measured = parsed ?? estimateTokenUsage(input.serializedPrompt, input.rawOutput);
    const mark = markUsageCallBillable(attempt.db, attempt.eventKey, {
      quantity: attempt.tokenPricing
        ? { inputTokens: measured.promptTokens, outputTokens: measured.completionTokens }
        : measured.normalized,
      callCount: 1,
      category: input.hasImages ? 'llm_vision' : 'llm_text',
      detail: {
        source: 'openai-compatible',
        estimated: parsed === null,
        promptTokens: measured.promptTokens,
        completionTokens: measured.completionTokens,
        uncachedInputTokens: measured.normalized.uncachedInputTokens,
        cachedReadTokens: measured.normalized.cachedReadTokens,
        outputTokens: measured.normalized.outputTokens,
        rawUsage: parsed?.rawUsage ?? null,
      },
    });
    if (!mark.ok) return;
    try {
      drainBillableUsageCalls(attempt.db, process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server' ? attempt.eventKey : undefined);
    } catch {
      // A later reconciliation can drain the durable billable evidence.
    }
  } catch {
    // Accounting errors must not replace a successful model response.
  }
}
