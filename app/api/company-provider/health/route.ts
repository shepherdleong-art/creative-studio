import { NextResponse } from 'next/server';
import { inspectCompanyProviderRuntimeForManage } from '@/lib/company-provider-runtime';
import { dataRoot } from '@/lib/data-root';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


const FALLBACK_STATUS = {
  status: 'unavailable' as const,
  reason: '公司供应商状态暂时不可用',
  proxyAvailable: false,
  cosConfigured: false,
  startedAt: null,
};

/**
 * 只读的本机运行状态；它永不启动进程、也不调用任何模型。
 *
 * 05 号票：默认走管理侧短时正向缓存与并发合并（总预算 1,500 ms），`?fresh=1` 才发起
 * 一次新的实时探测并取代旧结果。生产执行门禁有自己的探测通道，两者互不影响。
 */
async function __teamRouteGET(request: Request) {
  try {
    const fresh = new URL(request.url).searchParams.get('fresh') === '1';
    const status = await inspectCompanyProviderRuntimeForManage({ root: dataRoot(), fresh });
    return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    // Do not surface filesystem or parser diagnostics that could contain paths.
    return NextResponse.json(FALLBACK_STATUS, { headers: { 'Cache-Control': 'no-store' } });
  }
}
export const GET = withTeamRoute('/api/company-provider/health', 'GET', __teamRouteGET);
