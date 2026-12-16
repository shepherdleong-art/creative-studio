import { transportFailureCode } from '../media-core/execution/transport-failure.ts';

export const VISION_TIMEOUT = 'vision_timeout';
export const VISION_TIMEOUT_MESSAGE = '识图请求超时，未取得候选卖点';
export const VISION_FAILURE_MESSAGE = '识图未完成，未取得候选卖点';

// 老任务没有独立分类。仅识别适配器固定格式里的状态或超时提示，不复用原文。
export function isStoredVisionTimeoutMessage(message: string | null | undefined): boolean {
  return typeof message === 'string' && (/^[^\r\n：:]+ \((?:openai-compatible|openai-responses|anthropic-messages|native)\) 请求(?:失败（HTTP (?:408|504)）：|超时（\d+ms）$)/.test(message)
    || message === 'LLM 调用结果尚未核清，未自动重提（等待模型响应超时）');
}

export function isVisionRequestTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return transportFailureCode(error) === 'transport_timeout'
    || error.cause === 'http_408' || error.cause === 'http_504'
    || ('failureCode' in error && error.failureCode === 'transport_timeout')
    || isStoredVisionTimeoutMessage(error.message);
}

export type ScriptStudioErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  | 'unavailable'
  | 'provider_unavailable'
  | 'resource_limit'
  | 'evidence_failed'
  | 'evidence_insufficient'
  | 'request_budget_exhausted';

export class ScriptStudioError extends Error {
  readonly code: ScriptStudioErrorCode;

  constructor(code: ScriptStudioErrorCode, message: string) {
    super(message);
    this.name = 'ScriptStudioError';
    this.code = code;
  }
}

export class ScriptStudioApiUnavailableError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScriptStudioApiUnavailableError';
    this.code = code;
  }
}
