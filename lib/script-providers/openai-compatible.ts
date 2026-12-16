import { ExecutionTransportFailure } from '../media-core/execution/transport-failure.ts';
import { generationDefaults, supportsHighEffort } from './text-defaults.ts';
/**
 * Generic OpenAI-compatible chat completions adapter.
 *
 * Used by Qwen, Kimi, GPT, and optionally Gemini (when GEMINI_API_STYLE=openai-compatible).
 * All providers that speak /v1/chat/completions share this code path.
 */

import type { ProviderConfig, AnalysisInput } from './types';
import type { ScriptProviderRuntimeConfig } from './config';
import { createScriptProviderRequestControl } from './request-control.ts';
import {
  beginLlmUsageCall,
  finishLlmUsageCall,
  llmTransportActualCost,
  type LlmUsageContext,
} from '../usage-llm.ts';
import { readSseStream } from './sse.ts';
import {
  LLM_REGIONAL_ENDPOINT_REQUIRED,
  PROVIDER_REGIONAL_ENDPOINT_HINT,
  safeProviderErrorHint,
} from './error-diagnostics.ts';
import { runLlmTransport, type LlmExecutionTransport } from './transport-execution.ts';
import { isLoopbackLiteLlmUrl } from '../provider-execution-gate.ts';
import {
  COMPANY_DEEPSEEK_SCRIPT_LIMITS,
  COMPANY_DEEPSEEK_SCRIPT_MODEL,
  COMPANY_DEEPSEEK_SCRIPT_PROXY_TIMEOUT_SECONDS,
} from './company-deepseek.ts';

const DEFAULT_CHAT_TIMEOUT_MS = 120_000;

/**
 * 只接受默认 temperature 的模型：公司网关推理模型 GPT-5-6-Luna-Standard 显式传其他值
 * 会被上游 400 拒绝，固定 temperature=1 功能才正常。已知模型名直接强制；
 * 其他模型首次命中 400 特征错误后记入进程内名单（`${baseUrl}|${model}`），
 * 之后调用同样固定 temperature=1，避免每次都先挨一次 400。
 */
const defaultTemperatureOnlyModels = new Set<string>();

/** 已知只接受默认 temperature 的模型名（前缀匹配，覆盖 GPT-5-6-Luna 各变体）。 */
function isDefaultTemperatureOnlyModel(model: string): boolean {
  return /^GPT-5-6-Luna/i.test(model);
}

// ── Low-level chat completion ──

export interface ChatImagePart {
  mimeType: string;
  /** 直连供应商：base64 内联。与 imageUrl 至少提供一个。 */
  imageBase64?: string;
  /** 公司供应商：受控媒体传输产出的预签名 URL（见 lib/cos-media.ts）。 */
  imageUrl?: string;
}

/** 公司供应商走 URL 传输；直连供应商内联 base64 data URL。 */
export function resolveImageUrl(image: ChatImagePart): string {
  if (image.imageUrl) return image.imageUrl;
  if (image.imageBase64) return `data:${image.mimeType};base64,${image.imageBase64}`;
  throw new Error('图片输入缺少可用内容（imageBase64 / imageUrl 均为空）');
}

export interface ChatOptions {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  thinking?: 'disabled';
  legacyDefaults?: boolean;
  responseFormat?: 'json_object' | 'text';
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 显式启用 SSE 流式；未设置时若提供 delta 回调也会自动启用。 */
  stream?: boolean;
  /** 回调累积正文全文，不是增量。 */
  onTextDelta?: (accumulated: string) => void;
  /** 回调累积推理全文，不是增量。 */
  onReasoningDelta?: (accumulated: string) => void;
  /** 非空时，user message 变成多模态 content 数组（文本在前、图片在后）。 */
  images?: ChatImagePart[];
  /** 脚本注册入口启用公司模型用量记账。 */
  usageContext?: LlmUsageContext;
  /** server 统一执行传输；local 不注入，保留原适配器行为。 */
  executionTransport?: LlmExecutionTransport;
}

/** Normalizes a (trailing-slash-stripped) base URL to the /chat/completions endpoint. */
function buildChatCompletionsUrl(baseUrl: string): string {
  return baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : baseUrl.endsWith('/v1')
      ? `${baseUrl}/chat/completions`
      : `${baseUrl}/v1/chat/completions`;
}

export async function chatCompletion(
  config: ProviderConfig,
  options: ChatOptions,
  runtime?: ScriptProviderRuntimeConfig
): Promise<string> {
  const baseUrl = (runtime?.baseUrl || config.defaultBaseUrl).replace(/\/$/, '');
  const apiKey = runtime?.apiKey;
  const model = runtime?.model || config.defaultModel;

  if (!apiKey) {
    throw new Error(`${config.name} API Key 未配置。请在供应商配置页填写。`);
  }

  const chatUrl = buildChatCompletionsUrl(baseUrl);

  const userContent = options.images?.length
    ? [
        { type: 'text', text: options.userPrompt },
        ...options.images.map((image) => ({
          type: 'image_url',
          image_url: { url: resolveImageUrl(image) },
        })),
      ]
    : options.userPrompt;

  const modelKey = `${baseUrl}|${model}`;
  const refType = options.usageContext?.refType;
  const defaults = generationDefaults(options, runtime?.maxTokens ?? config.maxTokens);
  // 新选帧请求省略输出上限，不从图文默认值补回；旧快照显式保存的额度仍然生效。
  const maxTokens = refType === 'one-click-film-auto-cover'
    && runtime?.executionScope === 'company' && model === COMPANY_DEEPSEEK_SCRIPT_MODEL
    ? options.maxTokens : defaults.maxTokens;
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: options.systemPrompt },
      { role: 'user', content: userContent },
    ],
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
  // 按实际执行的超时选择代理预算。旧快照会在调用适配器之前恢复自己的预算。
  if ((refType === 'script-studio-vision' || refType === 'script-studio-generate')
    && runtime?.executionScope === 'company' && model === COMPANY_DEEPSEEK_SCRIPT_MODEL
    && options.timeoutMs === COMPANY_DEEPSEEK_SCRIPT_LIMITS.timeoutMs && isLoopbackLiteLlmUrl(baseUrl)) {
    body.timeout = COMPANY_DEEPSEEK_SCRIPT_PROXY_TIMEOUT_SECONDS;
  }
  if (defaults.reasoning && supportsHighEffort(model)) body.reasoning_effort = 'high';
  if (isDefaultTemperatureOnlyModel(model) || defaultTemperatureOnlyModels.has(modelKey)) {
    body.temperature = 1;
  } else if (!body.reasoning_effort) {
    body.temperature = options.temperature ?? 0.7;
  }

  if (options.responseFormat === 'json_object') {
    body.response_format = { type: 'json_object' };
  }
  if (options.thinking === 'disabled' && runtime?.executionScope === 'company') {
    body.extra_body = { thinking: { type: 'disabled' } };
  }
  const streaming = Boolean(options.stream || options.onTextDelta || options.onReasoningDelta);
  if (streaming) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }

  const requestControl = createScriptProviderRequestControl({
    externalSignal: options.signal,
    timeoutMs: options.timeoutMs,
    defaultTimeoutMs: DEFAULT_CHAT_TIMEOUT_MS,
    timeoutMessage: (timeoutMs) => `${config.name} (openai-compatible) 请求超时（${timeoutMs}ms）`,
  });
  try {
    // 部分公司网关模型（如推理型 GPT-5-6-Luna-Standard）只接受默认 temperature=1，
    // 显式传其他值会被上游 400 拒绝。命中该特征错误时改传 temperature=1 重试一次，
    // 并记入进程内名单，后续调用直接固定 temperature=1。
    const serializedPrompt = JSON.stringify(body.messages);
    const perform = async (requestBody: Record<string, unknown>, attemptId?: string) => {
      const context = options.usageContext;
      const usageAttempt = runtime
        ? beginLlmUsageCall(runtime, String(requestBody.model || model),
          context && attemptId ? { ...context, executionAttemptId: attemptId } : context, options.executionTransport?.quote)
        : null;
      const response = await fetch(chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: requestControl.signal,
      });
      if (!response.ok) return { response, errText: await response.text(), rawText: '', usage: undefined };
      if (streaming) {
        if (!response.body) throw new ExecutionTransportFailure('llm_response_empty');
        const streamed = await readStreamingChatResponse(response.body, requestControl.signal, {
          onTextDelta: options.onTextDelta,
          onReasoningDelta: options.onReasoningDelta,
        });
        finishLlmUsageCall(usageAttempt, {
          usage: streamed.usage,
          serializedPrompt,
          rawOutput: streamed.text,
          hasImages: Boolean(options.images?.length),
        });
        if (!streamed.text.trim()) throw new ExecutionTransportFailure('llm_response_empty');
        return { response, errText: '', rawText: streamed.text, usage: streamed.usage };
      }
      const rawResponse = await response.text();
      let data: {
        choices?: Array<{ finish_reason?: string; message?: { content?: unknown; refusal?: unknown; tool_calls?: unknown } }>;
        usage?: unknown;
      };
      try {
        const parsed: unknown = JSON.parse(rawResponse);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('response body is not an object');
        data = parsed as typeof data;
      } catch {
        finishLlmUsageCall(usageAttempt, {
          usage: undefined,
          serializedPrompt,
          rawOutput: rawResponse,
          hasImages: Boolean(options.images?.length),
        });
        throw new ExecutionTransportFailure('llm_response_invalid_json');
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      const rawText = typeof content === 'string' ? content : '';
      finishLlmUsageCall(usageAttempt, {
        usage: data.usage,
        serializedPrompt,
        rawOutput: rawText,
        hasImages: Boolean(options.images?.length),
      });
      if (!rawText.trim()) {
        // 只有完整、明确结束的分析响应才可结算。拒答、工具调用和响应中断仍走原保护。
        if (options.thinking === 'disabled' && options.usageContext?.refType === 'video-analysis'
          && runtime?.executionScope === 'company' && model === COMPANY_DEEPSEEK_SCRIPT_MODEL
          && choice?.message && typeof choice.message === 'object' && !Array.isArray(choice.message)
          && !choice.message.refusal && !choice.message.tool_calls
          && (content == null || typeof content === 'string')
          && (choice.finish_reason === 'stop' || choice.finish_reason === 'length')) {
          const emptyAnalysis = `llm_analysis_empty_${choice.finish_reason}` as const;
          return { response, errText: '', rawText: '', usage: data.usage, emptyAnalysis };
        }
        throw new ExecutionTransportFailure('llm_response_empty');
      }
      return { response, errText: '', rawText, usage: data.usage };
    };
    const temperatureRejected = (requestBody: Record<string, unknown>, status: number, errText: string) => status === 400
      && 'temperature' in requestBody
      && /temperature/i.test(errText)
      && /does not support|unsupported value|not supported/i.test(errText);
    const send = async (requestBody: Record<string, unknown>, retryKind: 'initial' | 'protocol_fallback' = 'initial') => {
      const transport = options.executionTransport;
      if (!transport) return perform(requestBody);
      return runLlmTransport(transport, {
        requestSnapshot: requestBody,
        signal: requestControl.signal,
        retryKind,
        send: async (attemptId) => {
          const performed = await perform(requestBody, attemptId);
          const rejected = !performed.response.ok
            && temperatureRejected(requestBody, performed.response.status, performed.errText);
          let errorCode: string | undefined = performed.emptyAnalysis;
          if (!performed.response.ok) {
            errorCode = `http_${performed.response.status}`;
            if (rejected) {
              errorCode = 'temperature_rejected';
            } else if (performed.response.status === 400 && safeProviderErrorHint(performed.errText) === PROVIDER_REGIONAL_ENDPOINT_HINT) {
              errorCode = LLM_REGIONAL_ENDPOINT_REQUIRED;
            }
          }
          return {
            value: performed,
            terminalState: performed.response.ok && !performed.emptyAnalysis ? 'succeeded' : 'failed',
            result: performed.response.ok && !performed.emptyAnalysis ? performed.rawText : undefined,
            actualCost: performed.response.ok
              ? runtime ? llmTransportActualCost(runtime, String(requestBody.model || model), performed.usage, transport.quote) : null
              : rejected ? { currency: 'CNY', minor: 0 } : null,
            remoteTerminal: performed.response.ok || !rejected,
            errorCode,
          };
        },
      });
    };

    let performed = await send(body);
    if (!performed.response.ok) {
      const rejected = temperatureRejected(body, performed.response.status, performed.errText);
      if (rejected) {
        defaultTemperatureOnlyModels.add(modelKey);
        performed = await send({ ...body, temperature: 1 }, 'protocol_fallback');
      }
      if (!performed.response.ok) {
        throw new Error(`${config.name} (openai-compatible) 请求失败（HTTP ${performed.response.status}）：${safeProviderErrorHint(performed.errText)}`);
      }
    }
    if (performed.emptyAnalysis) throw new ExecutionTransportFailure(performed.emptyAnalysis);
    return performed.rawText;
  } catch (error) {
    return requestControl.rethrow(error);
  } finally {
    requestControl.dispose();
  }
}

async function readStreamingChatResponse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  callbacks: {
    onTextDelta?: (accumulated: string) => void;
    onReasoningDelta?: (accumulated: string) => void;
  },
): Promise<{ text: string; usage: unknown }> {
  let text = '';
  let reasoning = '';
  let usage: unknown;
  await readSseStream(body, signal, {
    onLine(payload) {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        throw new Error(`OpenAI Compatible 返回了无效 SSE JSON: ${payload.slice(0, 300)}`);
      }
      const choices = Array.isArray(event.choices) ? event.choices : [];
      const delta = choices[0] && typeof choices[0] === 'object'
        ? (choices[0] as { delta?: Record<string, unknown> }).delta
        : undefined;
      const content = typeof delta?.content === 'string' ? delta.content : '';
      const reasoningContent = typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '';
      if (content) {
        text += content;
        callbacks.onTextDelta?.(text);
      }
      if (reasoningContent) {
        reasoning += reasoningContent;
        callbacks.onReasoningDelta?.(reasoning);
      }
      if (event.usage && typeof event.usage === 'object') usage = event.usage;
    },
  });
  return { text, usage };
}

// ── JSON extraction ──

export function extractJson(rawText: string): string {
  let text = rawText.trim();
  // Strip markdown code fences
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  return text;
}

export function parseJsonResponse<T>(rawText: string, providerName: string): T {
  const jsonText = extractJson(rawText);
  try {
    return JSON.parse(jsonText) as T;
  } catch {
    // 带上原始回复片段，否则线上失败只剩一句「无效 JSON」无法定位。
    throw new Error(`${providerName} 返回了无效 JSON。原始回复: ${jsonText.slice(0, 200)}`);
  }
}

export async function completeOpenAiCompatibleJson<T>(
  config: ProviderConfig,
  options: Omit<ChatOptions, 'responseFormat'>,
  runtime?: ScriptProviderRuntimeConfig
): Promise<T> {
  const rawText = await chatCompletion(
    config,
    {
      ...options,
      responseFormat: 'json_object',
      stream: Boolean(options.stream || options.onTextDelta || options.onReasoningDelta),
    },
    runtime,
  );
  return parseJsonResponse<T>(rawText, config.name);
}

// ── Prompt builders (shared across all providers) ──

export function buildAnalysisPrompt(input: AnalysisInput): string {
  const sellingPointsText = input.sellingPoints
    .filter(Boolean)
    .map((s, i) => `${i + 1}. ${s}`)
    .join('\n');

  return `你是一个专业的电商内容策略师。请分析以下产品卖点，根据目标人群和平台特性，为每个卖点排出优先级，并推荐最适合的脚本模版。

## 目标人群
${input.targetAudience || '未指定'}

## 平台
${input.platform || '通用'}

## 卖点列表
${sellingPointsText || '无'}

## 可用脚本模版
- pain_point：直击痛点 —— "你是不是也…" → 放大痛点 → 产品拯救
- scene_seeding：场景种草 —— 打造生活场景 → 产品自然出现 → 向往感拉满
- feature_showcase：功能展示 —— 参数/细节逐一亮相 → 每个镜头讲一个功能
- emotional：情感共鸣 —— 情绪故事先行 → 产品作为陪伴/解决方案出场
- comparison：对比测评 —— 使用前 vs 使用后 / A vs B → 差异可视化
- unboxing：开箱体验 —— 拆包 → 安装 → 第一印象 → 使用感受
- problem_solving：问题解决 —— 抛出具体问题 → 产品如何解决 → 效果验证

## 输出要求
请返回严格 JSON 格式（不要 markdown 代码块），结构如下：

{
  "rankings": [
    {
      "rank": 1,
      "title": "卖点原文",
      "priority": "highest",
      "reason": "为什么这个卖点对这个人群最重要，50字以内",
      "recommendedTemplateId": "pain_point",
      "recommendedTemplateName": "直击痛点",
      "targetHook": "一句话描述这个卖点如何打动目标人群"
    }
  ],
  "audienceInsight": "目标人群的核心决策链分析，50字以内",
  "platformAdvice": "针对该平台的脚本策略建议，50字以内"
}

## 注意事项
- priority 必须是 "highest"、"high"、"medium"、"low" 之一。
- recommendedTemplateId 必须是上面列出的 7 个模版 ID 之一。
- 排名必须覆盖所有输入的卖点。
- 分析要具体，不要泛泛而谈。
- 只返回 JSON，不要有其他内容。`;
}
