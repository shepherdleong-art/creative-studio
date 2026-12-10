import type { AuthPrincipal } from './auth/types.ts';
import { readRuntimeConfig } from './config.ts';
import { getDb } from '../db.ts';
import { seedProviders } from '../seed.ts';
import { isPlaceholderValue } from '../video-auth.ts';
import { isVisibleImageProvider } from '../provider-list-visibility.ts';
import { isVisibleVideoProvider } from '../provider-list-visibility.ts';
import { describeVideoProvider } from '../video-model-capabilities.ts';
import { listScriptProviderAdminMeta } from '../script-providers/store.ts';
import { inspectCompanyProviderRuntimeForManage } from '../company-provider-runtime.ts';
import type { CompanyProviderRuntimeStatus } from '../company-provider-runtime.ts';

/**
 * 供应商配置页的服务端首屏数据（05 号票）。
 *
 * 复用与 `/api/providers*` 三条 GET 完全一致的投影函数（可见性过滤、脱敏、描述器），
 * 所以首屏数据和客户端首轮请求逐字段相同：**绝不**回显明文密钥（`apiKey`/`accessKey`/
 * `secretKey` 一律置空，只保留 `hasApiKey`/`configured`）。
 */
export interface ProvidersAdminSeed {
  imageProviders: unknown[];
  scriptProviders: unknown[];
  videoProviders: unknown[];
}

function isRealKey(value: string | undefined | null): boolean {
  const trimmed = (value || '').trim();
  return Boolean(trimmed) && !isPlaceholderValue(trimmed);
}

function readImageProviders(): unknown[] {
  const providers = getDb().prepare('SELECT * FROM providers ORDER BY name').all();
  return (providers as Array<Record<string, unknown> & { id: string; name: string; type: string; baseUrl: string }>)
    .filter(isVisibleImageProvider)
    .map((provider) => ({
      ...provider,
      category: 'image',
      configured: isRealKey(provider.apiKey as string),
      missing: isRealKey(provider.apiKey as string) ? [] : ['API Key'],
      apiKeyEnv: undefined,
      apiKey: undefined,
      hasApiKey: isRealKey(provider.apiKey as string),
    }));
}

function readVideoProviders(): unknown[] {
  const providers = getDb().prepare('SELECT * FROM video_providers ORDER BY name').all() as Array<{
    id: string; enabled: number;
  } & Record<string, unknown>>;
  return providers.filter(isVisibleVideoProvider).map((provider) => describeVideoProvider(provider as never));
}

/** 团队模式管理员才补首屏；个人本地版继续走原有客户端路径（零回归）。 */
export async function readProvidersAdminSeed(principal: AuthPrincipal | null): Promise<{
  providers?: ProvidersAdminSeed;
  companyStatus?: CompanyProviderRuntimeStatus;
}> {
  if (readRuntimeConfig().mode !== 'server' || principal?.role !== 'admin') return {};
  try {
    seedProviders();
    const providers: ProvidersAdminSeed = {
      imageProviders: readImageProviders(),
      scriptProviders: listScriptProviderAdminMeta() as unknown[],
      videoProviders: readVideoProviders(),
    };
    let companyStatus: CompanyProviderRuntimeStatus | undefined;
    try {
      companyStatus = await inspectCompanyProviderRuntimeForManage({ root: process.cwd() });
    } catch {
      // 探测失败不阻塞供应商列表：卡片按降级状态展示。
    }
    return { providers, companyStatus };
  } catch {
    return {};
  }
}
