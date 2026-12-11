import type { AuthPrincipal } from './auth/types.ts';
import { readRuntimeConfig } from './config.ts';
import { waitForTeamReadTurn } from './read-turn.ts';
import { dataRoot } from '../data-root.ts';
import { getDb } from '../db.ts';
import { seedProviders } from '../seed.ts';
import { listImageProviderAdminMeta } from '../image-provider-admin.ts';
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
  imageProviders: ReturnType<typeof listImageProviderAdminMeta>;
  scriptProviders: unknown[];
  videoProviders: unknown[];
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
  if (readRuntimeConfig().mode !== 'server' || principal?.role !== 'admin' || principal.mustChangePassword) return {};
  try {
    await waitForTeamReadTurn({ category: 'admin', priority: 'heavy' });
    seedProviders();
    const providers: ProvidersAdminSeed = {
      imageProviders: listImageProviderAdminMeta(getDb()),
      scriptProviders: listScriptProviderAdminMeta() as unknown[],
      videoProviders: readVideoProviders(),
    };
    let companyStatus: CompanyProviderRuntimeStatus | undefined;
    try {
      companyStatus = await inspectCompanyProviderRuntimeForManage({ root: dataRoot() });
    } catch {
      // 探测失败不阻塞供应商列表：卡片按降级状态展示。
    }
    return { providers, companyStatus };
  } catch {
    return {};
  }
}
