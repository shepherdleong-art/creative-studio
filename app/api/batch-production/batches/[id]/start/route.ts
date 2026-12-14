import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { startOrResumePhaseE } from '@/lib/batch-production/phase-e';
import { waitForBatchPoints } from '@/lib/batch-production/packaging-preparation';
import { ensureBatchSchedulerStarted } from '@/lib/batch-production/bootstrap';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import { prepareBatchSemanticScoreBeforeStart } from '@/lib/batch-production/semantic-match';
import { reactivateBatchForStart } from '@/lib/batch-production/scheduler';
import {
  BATCH_NO_STORE_HEADERS,
  batchProjectIdFromRequest,
  batchRouteErrorResponse,
} from '../../response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 冻结输入、执行幂等的全批联合分配，并把每条候选接入同一持久调度器。 */
async function __teamRoutePUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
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
    const db = getDb();
    // 显式开跑 = 用户明确要批次运行:已停止/已暂停的批次在此重新激活。
    // 必须放在语义门禁之前——否则已停止批次里新排队的打分任务永远不会被领取。
    reactivateBatchForStart(db, projectId, id);
    // 开跑前的语义匹配保证:草稿版本先幂等排队打分,仍有未完成的打分时不冻结,
    // 返回 semantic_scoring 由前端在打分完成后自动续跑;打分失败/不可用不阻塞开跑。
    const lineage = db.prepare(`
      SELECT b.currentVersionId AS versionId, v.inputState
      FROM batch_productions b
      LEFT JOIN batch_production_versions v ON v.id = b.currentVersionId
      WHERE b.id = ? AND b.projectId = ? AND b.deletedAt IS NULL
    `).get(id, projectId) as { versionId: string | null; inputState: string | null } | undefined;
    if (lineage?.inputState === 'draft' && lineage.versionId) {
      const prep = await prepareBatchSemanticScoreBeforeStart(db, projectId, id, lineage.versionId);
      if (prep.pending > 0) {
        ensureBatchSchedulerStarted();
        return NextResponse.json({
          batchId: id,
          status: 'semantic_scoring',
          semanticScorePending: prep.pending,
        }, { headers: BATCH_NO_STORE_HEADERS });
      }
    }
    if (lineage?.inputState === 'frozen' && lineage.versionId) {
      await waitForBatchPoints(db, lineage.versionId);
      const stillRunning = db.prepare(`
        SELECT 1 FROM batch_productions WHERE id=? AND projectId=? AND currentVersionId=?
          AND deletedAt IS NULL AND controlState='running'
      `).get(id, projectId, lineage.versionId);
      if (!stillRunning) return NextResponse.json({ error: 'conflict', message: '批次已更改或暂停，请刷新后重试' },
        { status: 409, headers: BATCH_NO_STORE_HEADERS });
    }
    const result = startOrResumePhaseE(db, projectId, id);
    ensureBatchSchedulerStarted();
    if (result.status === 'narration_pending') {
      // 口播未齐:批次已冻结、口播任务已排队,前端在任务终态后自动续跑。
      return NextResponse.json({
        batchId: id,
        status: 'narration_pending',
        narrationPending: result.narrationPending,
      }, { headers: BATCH_NO_STORE_HEADERS });
    }
    return NextResponse.json({
      batchId: id,
      status: 'running',
      batchVersionId: result.batchVersionId,
      allocationRunId: result.allocationRunId,
      allocationStatus: result.allocationStatus,
      outputCount: Object.keys(result.outputVersionIds).length,
      taskCount: Object.keys(result.taskIds).length,
    }, { headers: BATCH_NO_STORE_HEADERS });
  } catch (error) {
    return batchRouteErrorResponse(error, 'batch_start_failed', '批次启动失败');
  }
}
export const PUT = withTeamRoute('/api/batch-production/batches/[id]/start', 'PUT', __teamRoutePUT);
