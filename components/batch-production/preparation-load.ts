export interface PreparationReadiness {
  available: boolean;
  message?: string;
}

export interface PreparationLoadOptions<TPrepare, TBatches, TModel> {
  signal?: AbortSignal;
  loadReadiness(signal?: AbortSignal): Promise<PreparationReadiness>;
  loadPreparation(signal?: AbortSignal): Promise<TPrepare>;
  loadBatches(signal?: AbortSignal): Promise<TBatches>;
  loadScriptModels(signal?: AbortSignal): Promise<TModel[]>;
  loadTtsModels(signal?: AbortSignal): Promise<TModel[]>;
  onReadinessError(error: unknown): void;
  onPreparation(value: TPrepare): void;
  onPreparationError(error: unknown): void;
  onBatches(value: TBatches): void;
  onBatchesError(error: unknown): void;
  onScriptModels(value: TModel[]): void;
  onTtsModels(value: TModel[]): void;
  onModelsError(kind: 'script' | 'tts', error: unknown): void;
}

/**
 * 批量准备区分步就绪：
 * - readiness 是唯一硬门禁；
 * - 通过后四个独立读取同时发起，素材/批次/模型各自到达后立即落地；
 * - 非关键读取失败只回调错误，不阻塞已经可用的准备区；
 * - 所有回调都先检查取消信号，切项目/卸载后的旧响应不会覆盖新视图。
 */
export async function loadPreparationProgressively<TPrepare, TBatches, TModel>(
  options: PreparationLoadOptions<TPrepare, TBatches, TModel>,
): Promise<void> {
  const { signal } = options;
  try {
    const readiness = await options.loadReadiness(signal);
    if (signal?.aborted) return;
    if (!readiness.available) throw new Error(readiness.message || '批量生产暂不可用');
  } catch (error) {
    if (!signal?.aborted) options.onReadinessError(error);
    return;
  }

  const preparation = options.loadPreparation(signal).then(
    (value) => { if (!signal?.aborted) options.onPreparation(value); },
    (error) => { if (!signal?.aborted) options.onPreparationError(error); },
  );
  void options.loadBatches(signal).then(
    (value) => { if (!signal?.aborted) options.onBatches(value); },
    (error) => { if (!signal?.aborted) options.onBatchesError(error); },
  );
  void options.loadScriptModels(signal).then(
    (value) => { if (!signal?.aborted) options.onScriptModels(value); },
    (error) => { if (!signal?.aborted) options.onModelsError('script', error); },
  );
  void options.loadTtsModels(signal).then(
    (value) => { if (!signal?.aborted) options.onTtsModels(value); },
    (error) => { if (!signal?.aborted) options.onModelsError('tts', error); },
  );
  await preparation;
}
