import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { FinalEditError } from './errors.ts';
import { isExecutionControlError } from '../media-core/execution/waiting.ts';
import { fileIdentityJson, inspectFileContent } from '../media-core/file-identity.ts';

export const FINAL_EDIT_ANALYZER_VERSION = '2';

export interface VideoAnalysisResult {
  /** 只含本机检测到的切点，无模型语义。 */
  localSceneReason?: string;
  summary: string;
  sellingPoints: string[];
  semanticTags: string[];
  usableRanges: Array<{ startUs: number; endUs: number; qualityScore: number }>;
  qualityIssues: string[];
  coverFrameTimesUs: number[];
  scenes?: Array<{ startUs: number; endUs: number; description: string; labels: string[]; qualityScore: number }>;
}

interface AssetAnalysisDependencies {
  db: Database.Database;
  probeVideo(input: { filePath: string; videoJobId: string }): Promise<{ durationUs: number; width: number; height: number; fps: number }>;
  analyzeVideo(input: {
    filePath: string;
    videoJobId: string;
    shotSetId: string;
    providerId: string;
    signal?: AbortSignal;
    refreshAttemptId?: string;
  }): Promise<VideoAnalysisResult>;
}

interface AssetAnalysisInput {
  filePath: string;
  videoJobId: string;
  shotSetId: string;
  providerId: string;
  model?: string;
  /** prepare 可复用成功缓存、记录失败并降级；refresh 强制重分析，失败保留旧记录。 */
  mode: 'prepare' | 'refresh';
  signal?: AbortSignal;
  refreshAttemptId?: string;
}

function isVideoAnalysisResult(value: unknown): value is VideoAnalysisResult {
  if (!value || typeof value !== 'object') return false;
  const analysis = value as Partial<VideoAnalysisResult>;
  return typeof analysis.summary === 'string'
    && Array.isArray(analysis.sellingPoints)
    && Array.isArray(analysis.semanticTags)
    && Array.isArray(analysis.usableRanges)
    && analysis.usableRanges.every((range) => Number.isFinite(range?.startUs) && Number.isFinite(range?.endUs) && Number.isFinite(range?.qualityScore) && range.endUs > range.startUs)
    && Array.isArray(analysis.qualityIssues)
    && Array.isArray(analysis.coverFrameTimesUs);
}

function providerModel(db: Database.Database, providerId: string): string {
  try {
    return String((db.prepare(`SELECT COALESCE(NULLIF(model, ''), defaultModel, '') AS model FROM script_providers WHERE id=?`).get(providerId) as { model?: string } | undefined)?.model || '');
  } catch { return ''; } // 保留旧工作区对缺少供应商表的隔离数据集的兼容。
}

/** 调用方先完成素材归属、路径和供应商资格检查；本模块不修改人工标注与剪辑。 */
export async function analyzeFinalEditAsset(deps: AssetAnalysisDependencies, input: AssetAnalysisInput) {
  const { db } = deps;
  const { videoJobId, shotSetId, providerId } = input;
  input.signal?.throwIfAborted();
  const stat = fs.statSync(input.filePath);
  const inspection = inspectFileContent(input.filePath, stat.size, true);
  const fingerprint = inspection.sha256!;
  const sourceIdentityJson = JSON.stringify({
    fingerprint,
    identity: JSON.parse(fileIdentityJson(stat, inspection.witness)),
  });
  // 媒体不可读不是 AI 分析降级：探测失败直接抛出，不调用供应商、不覆盖旧记录。
  const media = await deps.probeVideo({ filePath: input.filePath, videoJobId });
  input.signal?.throwIfAborted();
  const model = input.model ?? providerModel(db, providerId);
  const cached = input.mode === 'prepare'
    ? db.prepare(`SELECT fileFingerprint, providerId, model, analyzerVersion, status, generatedJson FROM final_edit_asset_analysis WHERE videoJobId=?`).get(videoJobId) as {
      fileFingerprint: string; providerId: string; model: string; analyzerVersion: string; status: string; generatedJson: string;
    } | undefined
    : undefined;
  let cachedGenerated: unknown;
  try { cachedGenerated = cached ? JSON.parse(cached.generatedJson) : null; }
  catch { cachedGenerated = null; }
  try {
    const cacheHit = cached?.fileFingerprint === fingerprint
      && cached.providerId === providerId
      && cached.model === model
      && cached.analyzerVersion === FINAL_EDIT_ANALYZER_VERSION
      && cached.status === 'succeeded'
      && isVideoAnalysisResult(cachedGenerated);
    const analysis = cacheHit
      ? cachedGenerated as VideoAnalysisResult
      : await deps.analyzeVideo({
          filePath: input.filePath,
          videoJobId,
          shotSetId,
          providerId,
          signal: input.signal,
          ...(input.mode === 'refresh' && input.refreshAttemptId ? { refreshAttemptId: input.refreshAttemptId } : {}),
        });
    input.signal?.throwIfAborted();
    if (!isVideoAnalysisResult(analysis)) throw new FinalEditError('analysis_failed', '视频分析结果结构无效');
    if (analysis.localSceneReason && input.mode === 'refresh') {
      throw new FinalEditError('analysis_failed', '未获得新的模型分析，已保留原记录');
    }
    const status: 'local' | 'succeeded' = analysis.localSceneReason ? 'local' : 'succeeded';
    const timestamp = new Date().toISOString();
    db.prepare(`
      INSERT INTO final_edit_asset_analysis
        (videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status, mediaJson, generatedJson, sourceIdentityJson, updatedAt, analyzedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(videoJobId) DO UPDATE SET shotSetId=excluded.shotSetId, fileFingerprint=excluded.fileFingerprint,
        providerId=excluded.providerId, model=excluded.model, analyzerVersion=excluded.analyzerVersion, status=excluded.status,
        mediaJson=excluded.mediaJson, generatedJson=excluded.generatedJson, sourceIdentityJson=excluded.sourceIdentityJson,
        errorCode=NULL, errorMessage=NULL, analyzedAt=excluded.analyzedAt, updatedAt=excluded.updatedAt
      WHERE excluded.status != 'local' OR final_edit_asset_analysis.status != 'succeeded'
        OR final_edit_asset_analysis.fileFingerprint != excluded.fileFingerprint
    `).run(videoJobId, shotSetId, fingerprint, providerId, model, FINAL_EDIT_ANALYZER_VERSION, status, JSON.stringify(media), JSON.stringify(analysis), sourceIdentityJson, timestamp, timestamp);
    return { fingerprint, media, analysis, status, cacheHit };
  } catch (error) {
    input.signal?.throwIfAborted();
    if (isExecutionControlError(error) || (error instanceof Error && error.name === 'AbortError')) throw error;
    if (input.mode === 'refresh') throw error;
    db.prepare(`
      INSERT INTO final_edit_asset_analysis
        (videoJobId, shotSetId, fileFingerprint, providerId, model, analyzerVersion, status, mediaJson, generatedJson, sourceIdentityJson, errorCode, errorMessage, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, '{}', ?, 'analysis_failed', ?, ?)
      ON CONFLICT(videoJobId) DO UPDATE SET fileFingerprint=excluded.fileFingerprint, providerId=excluded.providerId,
        model=excluded.model, analyzerVersion=excluded.analyzerVersion, status='failed', mediaJson=excluded.mediaJson,
        generatedJson='{}', sourceIdentityJson=excluded.sourceIdentityJson, errorCode='analysis_failed',
        errorMessage=excluded.errorMessage, updatedAt=excluded.updatedAt
    `).run(videoJobId, shotSetId, fingerprint, providerId, model, FINAL_EDIT_ANALYZER_VERSION, JSON.stringify(media), sourceIdentityJson, error instanceof Error ? error.message : String(error), new Date().toISOString());
    const analysis: VideoAnalysisResult = { summary: '', sellingPoints: [], semanticTags: [], usableRanges: [], qualityIssues: ['analysis_failed'], coverFrameTimesUs: [] };
    return { fingerprint, media, analysis, status: 'failed' as const, cacheHit: false };
  }
}
