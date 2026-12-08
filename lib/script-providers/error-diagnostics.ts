export const PROVIDER_CONTENT_FILTER_HINT = '上游内容审核拒绝';
export const PROVIDER_PROMPT_CONTENT_FILTER_HINT = `${PROVIDER_CONTENT_FILTER_HINT}（请求图片）`;
export const PROVIDER_RESPONSE_CONTENT_FILTER_HINT = `${PROVIDER_CONTENT_FILTER_HINT}（响应内容）`;
export const PROVIDER_REGIONAL_ENDPOINT_HINT = '上游账号要求使用区域端点或配置自定义域名';
export const LLM_REGIONAL_ENDPOINT_REQUIRED = 'llm_regional_endpoint_required';

function contentFilterDirection(message: string): 'prompt' | 'response' | 'unknown' {
  if (/prompt.{0,50}filtered|input image|InputImageSensitiveContentDetected|SensitiveContent|content\[\d+\]|image.{0,80}(?:real person|sensitive)/i
    .test(message)) return 'prompt';
  if (/prompt.{0,120}(?:triggering|triggered).{0,120}content management policy/i.test(message)) return 'prompt';
  if (/response.{0,50}filtered|output.{0,50}filtered|completion.{0,50}filtered/i.test(message)) return 'response';
  return 'unknown';
}

export interface ProviderErrorDiagnostic {
  code: string;
  category: 'content_policy' | 'sensitive_input' | 'unknown';
  direction: 'prompt' | 'response' | 'unknown';
}

/** 只返回固定安全分类，不保存上游正文、提示词、密钥或 URL。 */
export function providerErrorDiagnostic(error: unknown): ProviderErrorDiagnostic {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const isContentRejection = message.includes(PROVIDER_CONTENT_FILTER_HINT)
    || /content[_ ]filter|content[_ ]policy|content management policy|(?:prompt|response|output).{0,40}filtered|敏感内容|内容审核/i
      .test(message);
  if (!isContentRejection) {
    return { code: 'provider_error', category: 'unknown', direction: 'unknown' };
  }
  const direction = contentFilterDirection(message);
  const category = /InputImageSensitiveContentDetected|SensitiveContent|input image|real person|请求图片/i.test(message)
    ? 'sensitive_input' : 'content_policy';
  return {
    code: `provider_${direction}_${category}`,
    category,
    direction,
  };
}

/**
 * Provider errors are persisted by callers. Only return locally defined labels;
 * upstream messages, arbitrary codes, URLs and echoed prompts must never escape.
 * A label describes what the upstream reports, not an independently proven cause.
 */
export function safeProviderErrorHint(body: string): string {
  let message = '';
  let code = '';
  let param = '';
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const root = parsed as Record<string, unknown>;
      const error = root.error && typeof root.error === 'object' && !Array.isArray(root.error)
        ? root.error as Record<string, unknown>
        : root;
      message = typeof error.message === 'string' ? error.message : '';
      code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
      param = typeof error.param === 'string' ? error.param : '';
    }
  } catch {
    // Some compatible gateways return plain text instead of a JSON error.
    // HTML is deliberately excluded to avoid classifying proxy page content.
    if (!/^\s*</.test(body)) message = body;
  }

  if (/\buse the regional endpoint or create a custom domain for the account\b/i.test(message)) {
    return PROVIDER_REGIONAL_ENDPOINT_HINT;
  }
  if (code === 'context_length_exceeded' || /maximum context length|context[_ ](?:length|window).*(?:exceed|too long)|too many tokens/i.test(message)) {
    return '上下文长度超限';
  }
  if (['invalid_image_url', 'image_parse_error', 'invalid_image', 'image_too_large'].includes(code)
    || /(?:error|failed|unable|timeout|timed out).{0,80}(?:download|fetch|read|access).{0,40}image|(?:download|fetch).{0,40}image.{0,40}(?:failed|timeout|timed out)|invalid image(?: url)?|image.{0,30}(?:too large|unsupported format)/i.test(message)) {
    return '图片读取失败或图片格式、大小不受支持';
  }
  if (code === 'insufficient_quota' || /insufficient[_ ]quota|quota.{0,30}exceeded|insufficient balance/i.test(message)) {
    return '上游额度不足';
  }
  if (code === 'rate_limit_exceeded' || /rate[_ ]limit|too many requests|concurrency.{0,30}(?:limit|exceed)/i.test(message)) {
    return '上游限流或并发超限';
  }
  if (['content_policy_violation', 'content_filter', 'content_filter_error'].includes(code)
    || /content[_ ]policy[_ ]violation|content.{0,30}(?:blocked|rejected).{0,30}(?:safety|policy)|safety system/i.test(message)
    || /\b(?:response|prompt) was filtered due to [^\r\n]{1,120}\bcontent management policy\b/i.test(message)) {
    const direction = contentFilterDirection(message);
    return direction === 'prompt'
      ? PROVIDER_PROMPT_CONTENT_FILTER_HINT
      : direction === 'response'
        ? PROVIDER_RESPONSE_CONTENT_FILTER_HINT
        : PROVIDER_CONTENT_FILTER_HINT;
  }
  if (/\binvalid model name passed in model\s*=/i.test(message)) {
    return '请核对代理已加载的模型名称，模型列表中找不到所选模型';
  }
  if (code === 'model_not_found' || /model.{0,60}(?:does not exist|not found)|no available (?:channel|deployment)/i.test(message)) {
    return '模型不存在或上游没有可用通道';
  }
  if (['unsupported_parameter', 'unsupported_value', 'invalid_parameter'].includes(code)
    || /unsupported (?:parameter|value)|does not support|not supported|invalid parameter/i.test(message)) {
    // Never echo a free-form upstream param, even if it resembles an identifier.
    const known = ['temperature', 'max_tokens', 'max_completion_tokens', 'response_format', 'stream_options', 'stream', 'top_p'];
    const field = known.find((name) => param === name)
      ?? known.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(message));
    return field ? `不支持的参数：${field}，或该参数的值无效` : '请求参数或参数值不受支持';
  }
  if (code === 'invalid_api_key' || /invalid api key|incorrect api key|authentication failed/i.test(message)) {
    return '上游鉴权失败';
  }
  if (/timeout|timed out/i.test(message)) return '上游请求超时';
  return '上游未提供可安全识别的原因';
}
