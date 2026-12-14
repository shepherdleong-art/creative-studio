/** 新纯文本请求由模型决定输出长度。旧任务和图文请求保留原有协议。 */
export interface GenerationOptions {
  maxTokens?: number;
  thinking?: 'disabled';
  legacyDefaults?: boolean;
  images?: readonly unknown[];
}

export function generationDefaults(options: GenerationOptions, providerTokens: number) {
  const text = !options.images?.length && !options.legacyDefaults;
  return {
    maxTokens: options.maxTokens ?? (text ? undefined : providerTokens),
    reasoning: text && options.thinking !== 'disabled',
  };
}

// 公司 DeepSeek 沿用实测 B 组的原生推理。只有支持 effort 的模型才传该参数。
export function supportsHighEffort(model: string): boolean {
  return /^(?:gpt-5(?:[.-]|$)|o[34](?:-|$))/i.test(model) && !/-chat/i.test(model);
}
