import { getDb } from '@/lib/db';
import { seedScriptProviders } from '@/lib/seed';
import type { ApiStyle, ProviderConfig, ProviderExecutionScope } from './types';
import {
  defaultScriptProviderConfigs,
  resolveScriptProviderRuntimeConfig,
  toScriptProviderMeta,
  type ScriptProviderRuntimeConfig,
} from './config';

export interface ScriptProviderRow {
  id: string;
  name: string;
  type: string;
  apiStyle: ApiStyle;
  baseUrl: string;
  apiKey: string;
  model: string;
  keyEnv: string;
  baseUrlEnv: string;
  modelEnv: string;
  defaultBaseUrl: string;
  defaultModel: string;
  maxTokens: number;
  enabled: number;
  isBuiltin: number;
  supportsVision: number;
  visionCostPerRequest: number;
  executionScope: ProviderExecutionScope;
}

export function getScriptProviderRows(): ScriptProviderRow[] {
  seedScriptProviders();
  return getDb()
    .prepare(`SELECT * FROM script_providers ORDER BY name`)
    .all() as ScriptProviderRow[];
}

export function getScriptProviderDefaults(providerId: string): ProviderConfig {
  const builtin = defaultScriptProviderConfigs.find((config) => config.id === providerId);
  if (builtin) return builtin;

  const row = getDb().prepare(`SELECT * FROM script_providers WHERE id = ?`).get(providerId) as ScriptProviderRow | undefined;
  if (!row) throw new Error(`未知的脚本模型 ${providerId}`);

  return {
    id: row.id,
    name: row.name,
    apiStyle: row.apiStyle,
    keyEnv: row.keyEnv,
    baseUrlEnv: row.baseUrlEnv,
    modelEnv: row.modelEnv,
    defaultModel: row.defaultModel,
    defaultBaseUrl: row.defaultBaseUrl,
    maxTokens: row.maxTokens,
  };
}

export function resolveStoredScriptProvider(providerId: string): ScriptProviderRuntimeConfig {
  seedScriptProviders();
  const row = getDb().prepare(`SELECT * FROM script_providers WHERE id = ?`).get(providerId) as ScriptProviderRow | undefined;
  if (!row) throw new Error(`未知的脚本模型 ${providerId}`);

  return resolveScriptProviderRuntimeConfig(getScriptProviderDefaults(providerId), row);
}

export function listScriptProviderMeta() {
  return getScriptProviderRows().map((row) =>
    toScriptProviderMeta(
      resolveScriptProviderRuntimeConfig(getScriptProviderDefaults(row.id), row)
    )
  );
}

/** 管理员设置页专用：附带解析后的 baseUrl，避免编辑保存时把已有 Base URL 覆盖成空串。 */
export function listScriptProviderAdminMeta() {
  return getScriptProviderRows().map((row) => {
    const runtime = resolveScriptProviderRuntimeConfig(getScriptProviderDefaults(row.id), row);
    return {
      ...toScriptProviderMeta(runtime),
      baseUrl: runtime.baseUrl,
    };
  });
}
