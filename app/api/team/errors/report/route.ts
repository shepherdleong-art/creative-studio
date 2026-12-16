import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { reportClientError, TEAM_ERROR_STAGES, type TeamErrorStage } from '@/lib/team-service/diagnostics';
import { teamServiceError } from '@/lib/team-service/http-error';

async function __teamRoutePOST(request: Request): Promise<Response> {
  try {
    const access = requireAccessContext();
    // Cookie 可能已被另一个标签页切换。队列账号只用于拒绝错投，不能替代会话授权。
    const queueOwner = request.headers.get('x-creative-studio-diagnostic-owner');
    if (queueOwner !== null && queueOwner !== access.actor.userId) {
      return Response.json({ error: 'diagnostic_account_changed' }, {
        status: 403, headers: { 'Cache-Control': 'no-store' },
      });
    }
    const body = await request.json() as Record<string, unknown>;
    if (typeof body.stage !== 'string' || !(TEAM_ERROR_STAGES as readonly string[]).includes(body.stage)
      || typeof body.code !== 'string' || !body.code.trim()) {
      return Response.json({ error: 'invalid_error_report', message: '错误阶段和错误码必填。' }, {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const result = reportClientError(getDb(), {
      userId: access.actor.userId,
      role: access.actor.role,
    }, {
      clientEventId: typeof body.clientEventId === 'string' ? body.clientEventId : undefined,
      taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
      stage: body.stage as TeamErrorStage,
      code: body.code,
      statusCode: typeof body.statusCode === 'number' ? body.statusCode : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
      actorUserId: typeof body.actorUserId === 'string' ? body.actorUserId : undefined,
      operationId: typeof body.operationId === 'string' ? body.operationId : undefined,
      attemptId: typeof body.attemptId === 'string' ? body.attemptId : undefined,
      transferId: typeof body.transferId === 'string' ? body.transferId : undefined,
      phase: typeof body.phase === 'string' ? body.phase : undefined,
      resourceType: typeof body.resourceType === 'string' ? body.resourceType : undefined,
      resourceId: typeof body.resourceId === 'string' ? body.resourceId : undefined,
      clientEntry: body.clientEntry,
      capturedAt: body.capturedAt,
      route: body.route,
      operation: body.operation,
      exceptionType: body.exceptionType,
      summaryCode: body.summaryCode,
      messageFingerprint: body.messageFingerprint,
      fingerprintVersion: body.fingerprintVersion,
      sourceFile: body.sourceFile,
      sourceLine: body.sourceLine,
      sourceColumn: body.sourceColumn,
    }, {
      // 兼容闸门检查当前发送器版本。离线报告另存异常发生时的版本，旧队列可能未采集。
      clientVersion: body.stage === 'client_ui' && Object.hasOwn(body, 'capturedClientVersion')
        ? typeof body.capturedClientVersion === 'string' && /^\d+\.\d+\.\d+$/.test(body.capturedClientVersion)
          ? body.capturedClientVersion : undefined
        : request.headers.get('x-creative-studio-client-version') || undefined,
      serverReleaseId: process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID?.trim() || 'unknown',
    });
    return Response.json(result, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return teamServiceError(error, '客户端错误上报失败。');
  }
}

export const POST = withTeamRoute('/api/team/errors/report', 'POST', __teamRoutePOST);
