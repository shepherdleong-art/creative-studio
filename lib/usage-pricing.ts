/**
 * The small, dependency-free pricing boundary for the core usage dashboard.
 *
 * The dashboard deliberately does not read a provider's editable cost fields.
 * A provider is eligible only when its complete runtime identity matches one
 * of the entries below, and every amount is kept in integer micros.
 */

import {
  SEEDANCE_25_STAGE_PRICING_VERSION,
  SEEDANCE_25_STAGE_TOKEN_PRICES,
  type Seedance25StagePricing,
} from './seedance-2-5-pricing.ts';

import {
  MINIMAX_H3_PRICING_VERSION, MINIMAX_H3_SECOND_PRICES, minimaxH3Resolution,
  type MiniMaxH3Pricing, type MiniMaxH3VideoUsage,
} from './minimax-h3-pricing.ts';
import { QINIU_IMAGE_26_MODELS } from './company-qiniu-image-models.ts';
import { QINIU_KLING_4_MODEL, QINIU_KLING_4_PROJECT_RESOLUTION, QINIU_KLING_4_PROVIDER_ID } from './company-qiniu-kling-4.ts';
import {
  QINIU_KLING_4_LEGACY_FIVE_SECOND_PRICE, QINIU_KLING_4_PRICING_VERSION, QINIU_KLING_4_SECOND_PRICES,
  type QiniuKling4Pricing,
} from './qiniu-kling-4-pricing.ts';
import { COMPANY_SEEDREAM_55 } from './company-seedream-image.ts';

export const CORE_USAGE_PRICING_VERSION = 'core-usage-pricing-2026-09-30';
export const PRICING_VERSION = CORE_USAGE_PRICING_VERSION;
export const DEEPSEEK_FLASH_USAGE_MODEL_KEY = 'company-deepseek-v4-1-flash';
const DEEPSEEK_FLASH_PRICING_VERSION = 'deepseek-v4-1-flash-2026-12-05';

export type CoreUsageProviderTable =
  | 'providers'
  | 'video_providers'
  | 'script_providers'
  | 'final_edit_tts_providers';

export type CoreUsageCategory = 'image' | 'video' | 'llm_text' | 'llm_vision' | 'tts';

export type CoreUsageModelKey =
  | 'company-image2-medium'
  | 'company-qiniuyun-gpt-image-2-medium'
  | (typeof QINIU_IMAGE_26_MODELS)[number]['key']
  | typeof COMPANY_SEEDREAM_55.id
  | 'company-kling-3-0'
  | typeof QINIU_KLING_4_PROVIDER_ID
  | 'company-qiniuyun-kling-3-0'
  | 'company-seedance-fast'
  | 'company-seedance-2-5'
  | 'company-minimax-h3'
  | 'company-wan-3-0'
  | typeof DEEPSEEK_FLASH_USAGE_MODEL_KEY
  | 'company-gpt-5-6-luna'
  | 'company-seedream-5-0-pro'
  | 'company-nano-banana-3-0'
  | 'company-nano-banana-3-1'
  | 'company-kling-2-5'
  | 'company-seedance-2-0'
  | 'doubao-seed-tts-2';

export type CoreUsagePriceComponentKey =
  | 'image'
  | 'request'
  | 'second'
  | 'input_second'
  | 'output_second'
  | 'input_token'
  | 'output_token'
  | 'cached_input_token'
  | 'character';

export type CoreUsageUnit = 'image' | 'request' | 'second' | 'token' | 'character';

export interface CoreUsageProviderSnapshot {
  providerTable: CoreUsageProviderTable;
  providerId: string;
  providerName: string;
  providerType: string;
  executionScope?: 'company' | 'external';
  apiStyle?: string;
  configuredModel: string;
  requestModel: string;
  /**
   * 公司网关判定依据（回环地址）。视频快照需要持久化它：reconcile 回放时会
   * 用快照里的身份重新过一遍 resolveCoreUsagePlan 门禁，缺了 baseUrl 的
   * 非 canonical 网关行将无法通过复核。
   */
  baseUrl?: string;
}

export interface CoreUsagePriceComponentV1 {
  key: CoreUsagePriceComponentKey;
  unit: CoreUsageUnit;
  unitPriceMicros: number;
  priceScale: number;
}

export interface CoreUsagePlan {
  coreModelKey: CoreUsageModelKey;
  category: CoreUsageCategory;
  displayModel: string;
  pricingVersion: string;
  priceComponents: readonly CoreUsagePriceComponentV1[];
  /** A single-component convenience value. */
  unit: CoreUsageUnit;
  unitPriceMicros: number;
  priceScale: number;
}

export interface CoreUsageSnapshotV1 {
  schemaVersion: 1;
  provider: CoreUsageProviderSnapshot;
  coreModelKey: string;
  pricingVersion: string;
  priceComponents: CoreUsagePriceComponentV1[];
  startedAt: string;
  /** Frozen H3 input/output measurement, independent of later job/provider edits. */
  videoUsage?: MiniMaxH3VideoUsage;
  estimatedBillingSeconds?: number;
  projectId?: string;
  refType: string;
  refId: string;
}

export interface CoreUsageSnapshotOptions {
  videoUsage?: MiniMaxH3VideoUsage;
  estimatedBillingSeconds?: number;
  startedAt?: string;
  projectId?: string;
  refType: string;
  refId: string;
}

export interface GptTokenUsageInput {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  cachedReadTokens?: number;
}

export interface NormalizedGptTokenUsage {
  uncachedInputTokens: number;
  cachedReadTokens: number;
  outputTokens: number;
}

const IMAGE_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'image',
  unit: 'image',
  unitPriceMicros: 1_580_000,
  priceScale: 1,
};
// 2026-09-29 账单均价，用户于 2026-09-30 提供；视频确认均为 5 秒。
const QINIUYUN_IMAGE_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'image',
  unit: 'image',
  unitPriceMicros: 250_000,
  priceScale: 1,
};
const KLING_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'second',
  unit: 'second',
  unitPriceMicros: 2_990_000,
  priceScale: 5,
};
// qiniuyun/kling-3.0：账单均价 ¥3.00/5 秒。
const QINIUYUN_KLING_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'second',
  unit: 'second',
  unitPriceMicros: 3_000_000,
  priceScale: 5,
};
const SEEDANCE_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'second',
  unit: 'second',
  unitPriceMicros: 11_730_000,
  priceScale: 5,
};
// doubao-seedance-2-5-260628：账单均价 ¥9.45/5 秒。
const SEEDANCE_2_5_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'second',
  unit: 'second',
  unitPriceMicros: 9_450_000,
  priceScale: 5,
};
// 保留旧 token 计价工具的兼容口径；新调用的 plan 按账单均价计次。
const GPT_COMPONENTS: readonly CoreUsagePriceComponentV1[] = [
  { key: 'input_token', unit: 'token', unitPriceMicros: 2_887_800, priceScale: 1_000_000 },
  { key: 'output_token', unit: 'token', unitPriceMicros: 12_995_200, priceScale: 1_000_000 },
  { key: 'cached_input_token', unit: 'token', unitPriceMicros: 288_780, priceScale: 1_000_000 },
];
const DEEPSEEK_FLASH_COMPONENTS: readonly CoreUsagePriceComponentV1[] = [
  { key: 'input_token', unit: 'token', unitPriceMicros: 840_000, priceScale: 1_000_000 },
  { key: 'output_token', unit: 'token', unitPriceMicros: 3_220_000, priceScale: 1_000_000 },
];
const DEEPSEEK_FLASH_CHANNELS = [
  { id: DEEPSEEK_FLASH_USAGE_MODEL_KEY, model: 'DeepSeek-V4-1-Flash', apiStyle: 'openai-compatible' },
  { id: DEEPSEEK_FLASH_USAGE_MODEL_KEY, model: 'DeepSeek-V4-1-Flash', apiStyle: 'anthropic-messages' },
  { id: 'company-deepseek-v4-1-flash-openai', model: 'DeepSeek-V4-1-Flash-OpenAi', apiStyle: 'openai-compatible' },
] as const;
const TTS_COMPONENT: CoreUsagePriceComponentV1 = {
  key: 'character',
  unit: 'character',
  unitPriceMicros: 280_000,
  priceScale: 1_000,
};

function cloneComponents(components: readonly CoreUsagePriceComponentV1[]): readonly CoreUsagePriceComponentV1[] {
  return Object.freeze(components.map((component) => Object.freeze({ ...component })));
}

/** 普通模型与历史快照的账单均价；H3 新任务带输出档位时使用腾讯分项价。 */
export const BILLING_MODEL_PRICES = [
  { key: QINIU_KLING_4_PROVIDER_ID, id: QINIU_KLING_4_PROVIDER_ID, model: QINIU_KLING_4_MODEL, category: 'video', micros: QINIU_KLING_4_LEGACY_FIVE_SECOND_PRICE },
  // 七牛 2.6 实际按 token 结算；每张估算取 2K 方图样本退款后的净额（¥0.486864）。
  ...QINIU_IMAGE_26_MODELS.map(({ id, key, model }) => ({ id, key, model, category: 'image' as const, micros: 490_000 })),
  // 公司网关 2026-11-19 默认分组按次定价：0.01857143 × 7 CNY，四舍五入为 ¥0.13/张。
  { key: COMPANY_SEEDREAM_55.id, id: COMPANY_SEEDREAM_55.id, model: COMPANY_SEEDREAM_55.model, category: 'image', micros: 130_000 },
  // 用户于 2026-11-10 提供并确认按 5 秒折算的账单均价。
  { key: 'company-minimax-h3', id: 'company-minimax-h3', model: 'minimax-h3', category: 'video', micros: 4_000_000 },
  { key: 'company-wan-3-0', id: 'company-wan-3-0', model: 'wan-3.0', category: 'video', micros: 6_000_000 },
  { key: 'company-seedream-5-0-pro', id: 'company-gateway-seedream-5-0-pro', model: 'doubao-seedream-5-0-pro-image', category: 'image', micros: 610_000 },
  { key: 'company-nano-banana-3-0', id: 'company-gateway-nano-banana-pro', model: 'nano-banana-3.0', category: 'image', micros: 1_270_000 },
  { key: 'company-nano-banana-3-1', id: 'company-gateway-nano-banana-2', model: 'nano-banana-3.1', category: 'image', micros: 820_000 },
  { key: 'company-kling-2-5', id: 'company-kling-2-5', model: 'kling-2.5', category: 'video', micros: 1_510_000 },
  { key: 'company-seedance-2-0', id: 'company-seedance-2-0', model: 'doubao-seedance-2-0-260128', category: 'video', micros: 2_520_000 },
  { key: 'company-gpt-5-6-luna', id: 'gpt', model: 'GPT-5-6-Luna-Standard', category: 'llm_text', micros: 20_000 },
] as const;

function createPlan(
  coreModelKey: CoreUsageModelKey,
  category: CoreUsageCategory,
  displayModel: string,
  components: readonly CoreUsagePriceComponentV1[],
  topLevel?: { unitPriceMicros: number; priceScale: number },
): CoreUsagePlan {
  const priceComponents = cloneComponents(components);
  return Object.freeze({
    coreModelKey,
    category,
    displayModel,
    pricingVersion: CORE_USAGE_PRICING_VERSION,
    priceComponents,
    unit: priceComponents[0].unit,
    unitPriceMicros: topLevel?.unitPriceMicros ?? priceComponents[0].unitPriceMicros,
    priceScale: topLevel?.priceScale ?? priceComponents[0].priceScale,
  });
}

/** The fixed registry is exported for read-only consumers and tests. */
export const CORE_USAGE_PRICING = Object.freeze({
  image: Object.freeze({ unitPriceMicros: IMAGE_COMPONENT.unitPriceMicros, priceScale: IMAGE_COMPONENT.priceScale }),
  qiniuyunImage: Object.freeze({ unitPriceMicros: QINIUYUN_IMAGE_COMPONENT.unitPriceMicros, priceScale: QINIUYUN_IMAGE_COMPONENT.priceScale }),
  kling: Object.freeze({ unitPriceMicros: KLING_COMPONENT.unitPriceMicros, priceScale: KLING_COMPONENT.priceScale }),
  qiniuyunKling: Object.freeze({ unitPriceMicros: QINIUYUN_KLING_COMPONENT.unitPriceMicros, priceScale: QINIUYUN_KLING_COMPONENT.priceScale }),
  seedance: Object.freeze({ unitPriceMicros: SEEDANCE_COMPONENT.unitPriceMicros, priceScale: SEEDANCE_COMPONENT.priceScale }),
  seedance25: Object.freeze({ unitPriceMicros: SEEDANCE_2_5_COMPONENT.unitPriceMicros, priceScale: SEEDANCE_2_5_COMPONENT.priceScale }),
  gptInput: Object.freeze({ unitPriceMicros: GPT_COMPONENTS[0].unitPriceMicros, priceScale: GPT_COMPONENTS[0].priceScale }),
  gptOutput: Object.freeze({ unitPriceMicros: GPT_COMPONENTS[1].unitPriceMicros, priceScale: GPT_COMPONENTS[1].priceScale }),
  gptCachedInput: Object.freeze({ unitPriceMicros: GPT_COMPONENTS[2].unitPriceMicros, priceScale: GPT_COMPONENTS[2].priceScale }),
  tts: Object.freeze({ unitPriceMicros: TTS_COMPONENT.unitPriceMicros, priceScale: TTS_COMPONENT.priceScale }),
});

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function matchesIdentity(
  provider: Partial<CoreUsageProviderSnapshot>,
  expected: {
    providerTable: CoreUsageProviderTable;
    providerId: string;
    providerType: string;
    configuredModel: string;
    requestModel: string;
    executionScope?: string;
    apiStyle?: string;
  },
): boolean {
  if (
    trimmed(provider.providerTable) !== expected.providerTable
    || trimmed(provider.providerId) !== expected.providerId
    || trimmed(provider.providerType) !== expected.providerType
    || trimmed(provider.configuredModel) !== expected.configuredModel
    || trimmed(provider.requestModel) !== expected.requestModel
  ) {
    return false;
  }
  if (expected.executionScope !== undefined && trimmed(provider.executionScope) !== expected.executionScope) {
    return false;
  }
  if (expected.apiStyle !== undefined && trimmed(provider.apiStyle) !== expected.apiStyle) {
    return false;
  }
  return true;
}

/**
 * 公司视频网关只跑在本机回环地址（LiteLLM 代理）。baseUrl 指向回环即视为
 * 公司网关路由；公网域名（直连可灵/即梦、测试供应商）一律不通过。
 */
function isLoopbackHttpBaseUrl(value: unknown): boolean {
  const raw = trimmed(value);
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const hostname = url.hostname.toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * 视频供应商的身份匹配：表、类型、配置模型与请求模型仍精确相等；
 * providerId 放宽为「canonical 行 id，或 baseUrl 指向本机公司网关」——
 * 用户在设置页手工配置的网关行（id 不是 canonical）同样是公司消耗。
 */
function matchesVideoIdentity(
  provider: Partial<CoreUsageProviderSnapshot>,
  expected: {
    canonicalProviderId: string;
    providerType: string;
    configuredModel: string;
    requestModel: string;
  },
): boolean {
  if (
    trimmed(provider.providerTable) !== 'video_providers'
    || trimmed(provider.providerType) !== expected.providerType
    || trimmed(provider.configuredModel) !== expected.configuredModel
    || trimmed(provider.requestModel) !== expected.requestModel
  ) {
    return false;
  }
  if (trimmed(provider.providerId) === expected.canonicalProviderId) return true;
  return isLoopbackHttpBaseUrl(provider.baseUrl);
}

/**
 * 脚本供应商的身份匹配：providerId 允许 canonical gpt 或本机公司网关行。
 * 用户手工配置的非种子公司行同样计入公司 GPT 消耗，避免调用成功但指标为空。
 */
function matchesScriptIdentity(
  provider: Partial<CoreUsageProviderSnapshot>,
  expected: {
    canonicalProviderId: string;
    providerType: string;
    configuredModel: string;
    requestModel: string;
    executionScope: string;
    apiStyle: string;
  },
): boolean {
  if (
    trimmed(provider.providerTable) !== 'script_providers'
    || trimmed(provider.providerType) !== expected.providerType
    || trimmed(provider.configuredModel) !== expected.configuredModel
    || trimmed(provider.requestModel) !== expected.requestModel
    || trimmed(provider.executionScope) !== expected.executionScope
    || trimmed(provider.apiStyle) !== expected.apiStyle
  ) {
    return false;
  }
  if (trimmed(provider.providerId) === expected.canonicalProviderId) return true;
  return isLoopbackHttpBaseUrl(provider.baseUrl);
}

/**
 * Resolve the fixed plan for a complete provider identity.
 *
 * Every comparison is exact after trimming the individual input field. No
 * display name, alias, case folding, or regular expression is consulted.
 */
export function resolveCoreUsagePlan(
  providerSnapshot: CoreUsageProviderSnapshot | null | undefined,
  pricing?: Seedance25StagePricing | MiniMaxH3Pricing | QiniuKling4Pricing,
): CoreUsagePlan | null {
  if (!providerSnapshot || typeof providerSnapshot !== 'object') return null;
  const provider = providerSnapshot as Partial<CoreUsageProviderSnapshot>;

  for (const channel of DEEPSEEK_FLASH_CHANNELS) {
    if (!matchesScriptIdentity(provider, {
      canonicalProviderId: channel.id, configuredModel: channel.model, requestModel: channel.model,
      executionScope: 'company', providerType: channel.apiStyle, apiStyle: channel.apiStyle,
    })) continue;
    return Object.freeze({
      ...createPlan(DEEPSEEK_FLASH_USAGE_MODEL_KEY, 'llm_text', channel.model, DEEPSEEK_FLASH_COMPONENTS),
      pricingVersion: DEEPSEEK_FLASH_PRICING_VERSION,
    });
  }

  for (const entry of BILLING_MODEL_PRICES) {
    const identity = { configuredModel: entry.model, requestModel: entry.model };
    const matches = entry.category === 'image'
      ? matchesIdentity(provider, { ...identity, providerTable: 'providers', providerId: entry.id, providerType: 'gateway-task-image' })
      : entry.category === 'video'
        ? matchesVideoIdentity(provider, { ...identity, canonicalProviderId: entry.id, providerType: 'openai-video' })
        : matchesScriptIdentity(provider, { ...identity, canonicalProviderId: entry.id, providerType: 'openai-compatible', executionScope: 'company', apiStyle: 'openai-compatible' });
    if (matches) {
      if (entry.model === QINIU_KLING_4_MODEL) {
        const { resolution, hasInputVideo } = pricing && 'hasInputVideo' in pricing && 'resolution' in pricing
          ? pricing : { resolution: QINIU_KLING_4_PROJECT_RESOLUTION, hasInputVideo: false };
        if (resolution !== '720p' && resolution !== '1080p') return null;
        const rates = QINIU_KLING_4_SECOND_PRICES[resolution];
        return Object.freeze({
          ...createPlan(entry.key, 'video', entry.model, [
            { key: 'second', unit: 'second', unitPriceMicros: hasInputVideo ? rates.withVideo : rates.withoutVideo, priceScale: 1 },
          ]),
          pricingVersion: QINIU_KLING_4_PRICING_VERSION,
        });
      }
      if (entry.model === 'minimax-h3' && pricing && 'resolution' in pricing) {
        const resolution = minimaxH3Resolution(pricing.resolution);
        if (!resolution) return null;
        const prices = MINIMAX_H3_SECOND_PRICES[resolution];
        return Object.freeze({
          ...createPlan(entry.key, 'video', entry.model, [
            { key: 'input_second', unit: 'second', unitPriceMicros: prices.input, priceScale: 1 },
            { key: 'output_second', unit: 'second', unitPriceMicros: prices.output, priceScale: 1 },
          ], { unitPriceMicros: 0, priceScale: 1 }),
          pricingVersion: MINIMAX_H3_PRICING_VERSION,
        });
      }
      const unit = entry.category === 'image' ? 'image' : entry.category === 'video' ? 'second' : 'request';
      return createPlan(entry.key, entry.category, entry.model, [{ key: unit, unit, unitPriceMicros: entry.micros, priceScale: unit === 'second' ? 5 : 1 }]);
    }
  }

  if (matchesIdentity(provider, {
    providerTable: 'providers',
    providerId: 'company-gateway-image2-medium',
    providerType: 'gateway-task-image',
    configuredModel: 'image2-medium',
    requestModel: 'image2-medium',
  })) {
    return createPlan('company-image2-medium', 'image', 'image2-medium', [IMAGE_COMPONENT]);
  }

  if (matchesIdentity(provider, {
    providerTable: 'providers',
    providerId: 'company-gateway-qiniuyun-gpt-image-2-medium',
    providerType: 'gateway-task-image',
    configuredModel: 'qiniuyun/gpt-image-2-medium',
    requestModel: 'qiniuyun/gpt-image-2-medium',
  })) {
    return createPlan(
      'company-qiniuyun-gpt-image-2-medium',
      'image',
      'qiniuyun/gpt-image-2-medium',
      [QINIUYUN_IMAGE_COMPONENT],
    );
  }

  if (matchesVideoIdentity(provider, {
    canonicalProviderId: 'company-kling-3-0',
    providerType: 'openai-video',
    configuredModel: 'kling-3.0',
    requestModel: 'kling-3.0',
  })) {
    return createPlan('company-kling-3-0', 'video', 'kling-3.0', [KLING_COMPONENT]);
  }

  if (matchesVideoIdentity(provider, {
    canonicalProviderId: 'company-qiniuyun-kling-3-0',
    providerType: 'openai-video',
    configuredModel: 'qiniuyun/kling-3.0',
    requestModel: 'qiniuyun/kling-3.0',
  })) {
    return createPlan(
      'company-qiniuyun-kling-3-0',
      'video',
      'qiniuyun/kling-3.0',
      [QINIUYUN_KLING_COMPONENT],
    );
  }

  if (matchesVideoIdentity(provider, {
    canonicalProviderId: 'company-seedance-2-0-fast',
    providerType: 'openai-video',
    configuredModel: 'doubao-seedance-2-0-fast-260128',
    requestModel: 'doubao-seedance-2-0-fast-260128',
  })) {
    return createPlan(
      'company-seedance-fast',
      'video',
      'doubao-seedance-2-0-fast-260128',
      [SEEDANCE_COMPONENT],
    );
  }

  if (matchesVideoIdentity(provider, {
    canonicalProviderId: 'company-seedance-2-5',
    providerType: 'openai-video',
    configuredModel: 'doubao-seedance-2-5-260628',
    requestModel: 'doubao-seedance-2-5-260628',
  })) {
    if (pricing && 'generationStage' in pricing) {
      const seedance25Stage = pricing;
      const prices = SEEDANCE_25_STAGE_TOKEN_PRICES[seedance25Stage.generationStage];
      return Object.freeze({
        ...createPlan('company-seedance-2-5', 'video', 'doubao-seedance-2-5-260628', [{
          key: 'output_token', unit: 'token', priceScale: 1_000_000,
          unitPriceMicros: seedance25Stage.hasInputVideo ? prices.withVideo : prices.withoutVideo,
        }]),
        pricingVersion: SEEDANCE_25_STAGE_PRICING_VERSION,
      });
    }
    return createPlan(
      'company-seedance-2-5',
      'video',
      'doubao-seedance-2-5-260628',
      [SEEDANCE_2_5_COMPONENT],
    );
  }

  if (matchesIdentity(provider, {
    providerTable: 'final_edit_tts_providers',
    providerId: 'doubao-seed-tts-2',
    providerType: 'doubao-http-chunked',
    configuredModel: 'seed-tts-2.0',
    requestModel: 'seed-tts-2.0',
  })) {
    return createPlan('doubao-seed-tts-2', 'tts', 'seed-tts-2.0', [TTS_COMPONENT]);
  }

  return null;
}

function asNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Calculate one component using integer micros and the specified rounding rule. */
export function calculateComponentCostMicros(
  quantity: number,
  component: CoreUsagePriceComponentV1,
): number {
  const safeQuantity = asNonNegativeNumber(quantity);
  if (!Number.isFinite(component.unitPriceMicros) || component.priceScale <= 0) return 0;
  return Math.round(safeQuantity * component.unitPriceMicros / component.priceScale);
}

export type CoreUsageQuantities =
  | number
  | readonly number[]
  | Readonly<Record<string, number>>
  | NormalizedGptTokenUsage;

function quantityForComponent(
  quantity: CoreUsageQuantities,
  component: CoreUsagePriceComponentV1,
  index: number,
): number {
  if (typeof quantity === 'number') return index === 0 ? quantity : 0;
  if (Array.isArray(quantity)) return quantity[index] ?? 0;

  const quantityRecord = quantity as Readonly<Record<string, number>>;
  const keysByComponent: Record<CoreUsagePriceComponentKey, readonly string[]> = {
    image: ['image', 'images'],
    request: ['request', 'requests'],
    second: ['second', 'seconds', 'durationSec', 'durationSeconds'],
    input_second: ['input_second', 'inputVideoDurationSec'],
    output_second: ['output_second', 'outputVideoDurationSec'],
    input_token: ['input_token', 'inputTokens', 'uncachedInputTokens'],
    output_token: ['output_token', 'outputTokens', 'completionTokens'],
    cached_input_token: ['cached_input_token', 'cachedInputTokens', 'cachedReadTokens', 'cachedTokens'],
    character: ['character', 'characters', 'unicodeCharacters'],
  };
  for (const key of keysByComponent[component.key]) {
    const value = quantityRecord[key];
    if (value !== undefined) return value;
  }
  return 0;
}

/**
 * Calculate a plan (or a raw component list) by rounding each component first
 * and summing only the resulting integer micros.
 */
export function calculateUsageCostMicros(
  planOrComponents: Pick<CoreUsagePlan, 'priceComponents'> | readonly CoreUsagePriceComponentV1[],
  quantity: CoreUsageQuantities,
): number {
  const components: readonly CoreUsagePriceComponentV1[] = Array.isArray(planOrComponents)
    ? planOrComponents as readonly CoreUsagePriceComponentV1[]
    : (planOrComponents as Pick<CoreUsagePlan, 'priceComponents'>).priceComponents;
  return components.reduce(
    (sum, component, index) => sum + calculateComponentCostMicros(quantityForComponent(quantity, component, index), component),
    0,
  );
}

export const calculateCoreUsageCostMicros = calculateUsageCostMicros;

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** Split prompt usage so cached input is never charged again at the uncached rate. */
export function normalizeGptTokenUsage(input: GptTokenUsageInput): NormalizedGptTokenUsage {
  const promptTokens = nonNegativeInteger(input.promptTokens);
  const cachedReadTokens = nonNegativeInteger(input.cachedReadTokens ?? input.cachedTokens);
  return {
    uncachedInputTokens: Math.max(promptTokens - cachedReadTokens, 0),
    cachedReadTokens,
    outputTokens: nonNegativeInteger(input.completionTokens),
  };
}

export const normalizeGptUsage = normalizeGptTokenUsage;

export function calculateGptUsageCostMicros(input: GptTokenUsageInput): number {
  return calculateUsageCostMicros(GPT_COMPONENTS, normalizeGptTokenUsage(input));
}

export const calculateGptTokenCostMicros = calculateGptUsageCostMicros;

function snapshotProvider(provider: CoreUsageProviderSnapshot): CoreUsageProviderSnapshot {
  const normalized: CoreUsageProviderSnapshot = {
    ...provider,
    providerTable: trimmed(provider.providerTable) as CoreUsageProviderTable,
    providerId: trimmed(provider.providerId),
    providerName: trimmed(provider.providerName),
    providerType: trimmed(provider.providerType),
    configuredModel: trimmed(provider.configuredModel),
    requestModel: trimmed(provider.requestModel),
  };
  if (provider.executionScope !== undefined) normalized.executionScope = trimmed(provider.executionScope) as 'company' | 'external';
  if (provider.apiStyle !== undefined) normalized.apiStyle = trimmed(provider.apiStyle);
  if (provider.baseUrl !== undefined) normalized.baseUrl = trimmed(provider.baseUrl);
  return normalized;
}

export function createCoreUsageSnapshot(
  provider: CoreUsageProviderSnapshot,
  plan: Pick<CoreUsagePlan, 'coreModelKey' | 'pricingVersion' | 'priceComponents'>,
  options: CoreUsageSnapshotOptions,
): CoreUsageSnapshotV1 {
  return {
    schemaVersion: 1,
    ...(options.videoUsage ? { videoUsage: { ...options.videoUsage } } : {}),
    ...(options.estimatedBillingSeconds === undefined ? {} : { estimatedBillingSeconds: options.estimatedBillingSeconds }),
    provider: snapshotProvider(provider),
    coreModelKey: plan.coreModelKey,
    pricingVersion: plan.pricingVersion,
    priceComponents: plan.priceComponents.map((component) => ({ ...component })),
    startedAt: options.startedAt ?? new Date().toISOString(),
    ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
    refType: options.refType,
    refId: options.refId,
  };
}

export const makeCoreUsageSnapshot = createCoreUsageSnapshot;
export const createUsageSnapshot = createCoreUsageSnapshot;
