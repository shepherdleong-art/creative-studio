import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getBatchWorkspace } from '@/lib/batch-production/batch-workspace';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import { ensureBatchSchedulerStarted } from '@/lib/batch-production/bootstrap';
import { enqueueAutoProxiesForBatchPool } from '@/lib/batch-production/auto-proxy';
import { scheduleBatchPoolThumbnailWarmup } from '@/lib/batch-production/thumbnail-warmup';
import {
  BATCH_NO_STORE_HEADERS,
  batchProjectIdFromRequest,
  batchRouteErrorResponse,
} from '../../response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 面向批量工作区的稳定聚合视图；卡片状态由服务端领域事实推导。 */
async function __teamRouteGET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const projectId = batchProjectIdFromRequest(request);
  if (!projectId) {
    return NextResponse.json({ error: 'missing_project_id', message: '缺少 projectId 参数' }, {
      status: 400,
      headers: BATCH_NO_STORE_HEADERS,
    });
  }
  try {
    await assertBatchApiReady();
    // 轮询本身不唤醒执行位；只有下面真正新增自动代理时才温和唤醒。
    ensureBatchSchedulerStarted(undefined, { wake: false });
    const db = getDb();
    const workspace = getBatchWorkspace(db, projectId, id);
    scheduleBatchPoolThumbnailWarmup(db, projectId, id);
    enqueueAutoProxiesForBatchPool(db, projectId, id);
    return NextResponse.json(workspace, {
      headers: BATCH_NO_STORE_HEADERS,
    });
  } catch (error) {
    return batchRouteErrorResponse(error, 'batch_workspace_failed', '批次工作区读取失败');
  }
}
export const GET = withTeamRoute('/api/batch-production/batches/[id]/workspace', 'GET', __teamRouteGET);
