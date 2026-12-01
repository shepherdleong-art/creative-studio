type ModelStatus = { enabled: number | boolean; hasApiKey: boolean };

export function summarizeImageModels(models: ModelStatus[]) {
  const enabled = models.filter((model) => model.enabled);
  return {
    total: enabled.length,
    configured: enabled.filter((model) => model.hasApiKey).length,
  };
}

export type ImageModelSummary = ReturnType<typeof summarizeImageModels>;
