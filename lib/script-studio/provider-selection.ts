import type { ProviderMeta } from '../script-providers/types.ts';
import { ScriptStudioError } from './errors.ts';
import { COMPANY_DEEPSEEK_SCRIPT_MODEL } from '../script-providers/company-deepseek.ts';

export { COMPANY_DEEPSEEK_SCRIPT_LIMITS, COMPANY_DEEPSEEK_SCRIPT_MODEL } from '../script-providers/company-deepseek.ts';

type ScriptStudioProviderOption = Pick<ProviderMeta, 'configured' | 'executionScope' | 'name' | 'model' | 'supportsVision'>;

export function preferredScriptStudioCompanyProvider<T extends ScriptStudioProviderOption>(providers: readonly T[]): T | undefined {
  const candidates = providers.filter((provider) => (
    provider.configured && provider.executionScope === 'company' && provider.supportsVision
  ));
  return candidates.find((provider) => provider.model === COMPANY_DEEPSEEK_SCRIPT_MODEL)
    ?? candidates.find((provider) => /luna/i.test(`${provider.name} ${provider.model}`))
    ?? candidates[0];
}

export interface ScriptStudioRuntimeProvider {
  id: string;
  model: string;
}

export function selectScriptStudioRuntimeProviders(
  providers: readonly ProviderMeta[],
  requestedProviderId?: string | null,
): {
  vision: ScriptStudioRuntimeProvider;
  text: ScriptStudioRuntimeProvider;
} {
  const requestedId = requestedProviderId?.trim();
  if (requestedId) {
    const requested = providers.find((provider) => provider.id === requestedId);
    if (!requested || !requested.configured) {
      throw new ScriptStudioError(
        'provider_unavailable',
        '所选脚本模型不存在、未配置或已停用，请重新选择',
      );
    }
    if (!requested.supportsVision) {
      throw new ScriptStudioError(
        'provider_unavailable',
        '所选脚本模型不支持图片读取，无法用于详情页智能脚本',
      );
    }
    const selected = { id: requested.id, model: requested.model };
    return { vision: selected, text: selected };
  }

  const companyProvider = preferredScriptStudioCompanyProvider(providers);
  if (!companyProvider) {
    throw new ScriptStudioError(
      'provider_unavailable',
      '详情页智能脚本生产链路只使用公司 API；未找到已配置、已启用且支持视觉的公司供应商',
    );
  }
  const selected = { id: companyProvider.id, model: companyProvider.model };
  return {
    vision: selected,
    text: selected,
  };
}

/**
 * 任务快照固定的模型不得随供应商配置漂移：创建任务时保存 providerId + providerModel，
 * 执行时必须原样使用，任务显示模型才是实际调用模型。历史任务没有快照时沿用解析结果。
 */
export function pinRuntimeProviderModel(
  providers: { vision: ScriptStudioRuntimeProvider; text: ScriptStudioRuntimeProvider },
  snapshotModel: unknown,
): { vision: ScriptStudioRuntimeProvider; text: ScriptStudioRuntimeProvider } {
  const model = typeof snapshotModel === 'string' ? snapshotModel.trim() : '';
  if (!model) return providers;
  return {
    vision: { ...providers.vision, model },
    text: { ...providers.text, model },
  };
}
