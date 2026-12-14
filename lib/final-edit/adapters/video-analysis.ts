import type Database from 'better-sqlite3';
import type { ProviderMeta } from '../../script-providers/types.ts';
import { transportFailureCode } from '../../media-core/execution/transport-failure.ts';

export * from '../../media-core/adapters/video-analysis.ts';

/** 旧版可能丢失空正文分类。只认同一次调用的实际用量，不能凭 unknown 或耗时推测。 */
function hasReasoningOnlyReceipt(db: Database.Database, attemptId: string, shotSetId: string, videoJobId: string) {
  return Boolean(db.prepare(`
    SELECT 1 FROM execution_attempts a
    JOIN execution_operations o ON o.id=a.operationId AND o.currentAttemptId=a.id
    JOIN usage_ledger u ON u.executionAttemptId=a.id AND u.actorUserId=o.actorId
    WHERE a.id=? AND o.scopeType='shot_set' AND o.scopeId=? AND o.taskId='video-analysis:' || ?
      AND o.module='llm' AND o.step='analyze:1' AND o.status='unknown' AND o.resultJson IS NULL
      AND json_extract(o.inputSnapshotJson, '$.request.thinking') IS NULL
      AND json_extract(o.providerSnapshotJson, '$.executionScope')='company'
      AND a.errorCode IN ('transport_unknown', 'llm_response_empty')
      AND NOT EXISTS (SELECT 1 FROM llm_execution_checkpoints c WHERE c.operationId=o.id)
      AND u.category='llm_vision' AND u.refType='video-analysis' AND u.refId=?
      AND u.model='DeepSeek-V4-1-Flash-OpenAi' AND json_valid(u.detailJson)
      AND json_type(u.detailJson, '$.estimated')='false'
      AND json_type(u.detailJson, '$.rawUsage.completion_tokens')='integer'
      AND json_type(u.detailJson, '$.rawUsage.completion_tokens_details.reasoning_tokens')='integer'
      AND json_extract(u.detailJson, '$.rawUsage.completion_tokens') > 0
      AND json_extract(u.detailJson, '$.rawUsage.completion_tokens') =
          json_extract(u.detailJson, '$.rawUsage.completion_tokens_details.reasoning_tokens')
  `).get(attemptId, shotSetId, videoJobId, videoJobId));
}

export function singleVideoAnalysisOptions(
  db: Database.Database,
  provider: Pick<ProviderMeta, 'executionScope' | 'model' | 'apiStyle'>,
  shotSetId: string, videoJobId: string, refresh: boolean,
) {
  if (provider.executionScope !== 'company' || provider.apiStyle !== 'openai-compatible'
    || provider.model !== 'DeepSeek-V4-1-Flash-OpenAi') return {};
  return {
    thinking: 'disabled' as const,
    // 主动重新分析必须得到新的 AI 结果。仅准备阶段可使用本机已探测的镜头。
    localSceneReason: refresh ? undefined : (error: unknown) => {
      const code = transportFailureCode(error);
      if (code === 'llm_analysis_empty_stop' || code === 'llm_analysis_empty_length') return code;
      const failure = error as { code?: string; attemptId?: string } | null;
      if (failure?.code === 'llm_execution_unknown' && failure.attemptId
        && hasReasoningOnlyReceipt(db, failure.attemptId, shotSetId, videoJobId)) return 'llm_response_empty';
      return undefined;
    },
  };
}
