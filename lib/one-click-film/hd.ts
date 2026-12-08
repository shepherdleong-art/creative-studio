import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { OneClickFilmError } from './errors.ts';
import type { OneClickFilmRun } from './store.ts';

/**
 * 按采用来源转高清（12）。
 *
 * 红线：只转换当前版本实际采用的样片来源；同一来源用于多个区间只列一次；
 * 未采用的候选不提交。样片过期或绑定不符时定位到具体来源与受影响条目。
 */

export interface HdSource {
  id: string;
  entryCode: string;
  sourceVideoJobId: string;
  providerId: string;
  model: string;
  accountRef: string;
  status: 'pending' | 'ready' | 'failed';
  queueStatus?: 'pending' | 'running' | 'deferred' | 'needs_check' | 'succeeded' | 'failed' | 'canceled' | null;
  providerStatus?: string | null;
  startedAt?: string | null;
  createdAt?: string | null;
  pollCount?: number;
  rangeStartUs: number;
  rangeEndUs: number;
  estimatedCostMicros: number | null;
  needsCheck?: boolean;
  reusable: boolean;
  errorMessage: string | null;
}

export interface HdPlan {
  sources: HdSource[];
  totalEstimatedCostMicros: number;
  conversions: number;
  blocked: Array<{ entryCode: string; reason: string }>;
}

export interface HdStatusSummary {
  active: boolean;
  tone: 'run' | 'warn' | 'fail' | 'ok';
  stage: string;
  detail: string;
  sinceMs: number | null;
  readyCount: number;
  totalCount: number;
}

export function isHdSourcePending(source: HdSource): boolean {
  return source.status === 'pending' && source.id !== source.sourceVideoJobId;
}

function parseHdUtcTimestamp(value?: string | null): number | null {
  if (!value) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatHdElapsed(sinceMs: number | null, nowMs: number): string {
  if (sinceMs === null) return '';
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (seconds < 60) return `已等待 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `已等待 ${minutes} 分 ${rest} 秒` : `已等待 ${minutes} 分钟`;
}

export function describeHdSources(
  sources: readonly HdSource[],
  options: { composing?: boolean; nowMs?: number } = {},
): HdStatusSummary | null {
  if (!sources.length) return null;
  const totalCount = sources.length;
  const readyCount = sources.filter(source => source.status === 'ready').length;
  const countSuffix = totalCount > 1 ? `（${readyCount}/${totalCount}）` : '';

  if (options.composing) {
    return {
      active: true,
      tone: 'run',
      stage: `正在合成 1080P 高清预览${countSuffix}`,
      detail: '高清素材已就绪，正在本地合成高清成片预览，完成后自动切换。',
      sinceMs: null,
      readyCount,
      totalCount,
    };
  }

  const pendingSources = sources.filter(isHdSourcePending);
  if (pendingSources.length > 0) {
    const timestamps = pendingSources
      .map(source => parseHdUtcTimestamp(source.startedAt) ?? parseHdUtcTimestamp(source.createdAt))
      .filter((ts): ts is number => ts !== null);
    const earliest = timestamps.length ? Math.min(...timestamps) : null;
    const elapsed = options.nowMs !== undefined ? formatHdElapsed(earliest, options.nowMs) : '';
    const elapsedPart = elapsed ? ` · ${elapsed}` : '';

    if (pendingSources.some(source => source.needsCheck || source.queueStatus === 'needs_check')) {
      return {
        active: true,
        tone: 'warn',
        stage: `高清任务待核对${countSuffix}`,
        detail: `正在核对供应商高清结果${elapsedPart}，确认后会自动更新。`,
        sinceMs: earliest,
        readyCount,
        totalCount,
      };
    }
    if (pendingSources.some(source => source.queueStatus === 'running' && source.providerStatus === 'succeeded')) {
      return {
        active: true,
        tone: 'run',
        stage: `正在下载高清成片${countSuffix}`,
        detail: `云端高清已生成，正在下载到本地${elapsedPart}。`,
        sinceMs: earliest,
        readyCount,
        totalCount,
      };
    }
    if (pendingSources.some(source => source.queueStatus === 'running' && Boolean(source.providerStatus))) {
      return {
        active: true,
        tone: 'run',
        stage: `云端高清渲染中${countSuffix}`,
        detail: `供应商正在渲染 1080P 高清视频${elapsedPart}，完成后会自动合成预览。`,
        sinceMs: earliest,
        readyCount,
        totalCount,
      };
    }
    if (pendingSources.some(source => source.queueStatus === 'running')) {
      return {
        active: true,
        tone: 'run',
        stage: `正在提交高清任务${countSuffix}`,
        detail: `正在向视频通道提交转高清请求${elapsedPart}。`,
        sinceMs: earliest,
        readyCount,
        totalCount,
      };
    }
    if (pendingSources.some(source => source.queueStatus === 'deferred')) {
      return {
        active: true,
        tone: 'warn',
        stage: `等待高清并发名额${countSuffix}`,
        detail: `当前通道并发已满，空出名额后会自动继续${elapsedPart}。`,
        sinceMs: earliest,
        readyCount,
        totalCount,
      };
    }
    return {
      active: true,
      tone: 'run',
      stage: `高清任务排队中${countSuffix}`,
      detail: `已加入转高清队列，等待开始处理${elapsedPart}。`,
      sinceMs: earliest,
      readyCount,
      totalCount,
    };
  }

  const failedSource = sources.find(source => source.status === 'failed');
  if (failedSource) {
    return {
      active: false,
      tone: 'fail',
      stage: '高清化失败',
      detail: failedSource.errorMessage || '样片转高清失败，请重试。',
      sinceMs: null,
      readyCount,
      totalCount,
    };
  }

  if (readyCount === totalCount) {
    return {
      active: false,
      tone: 'ok',
      stage: '高清已就绪',
      detail: '高清素材已生成，请复核通过后导出。',
      sinceMs: null,
      readyCount,
      totalCount,
    };
  }

  return null;
}

/**
 * 生成高清来源清单：从当前审片版本实际采用的画面出发，
 * 原片与采用补片各算一个来源；同一来源合并成一次转换。
 */
export function planHdSources(db: Database.Database, run: OneClickFilmRun): HdPlan {
  const reviews = db.prepare(`
    SELECT id, entryId, entryCode, durationUs FROM one_click_film_reviews
    WHERE runId = ? AND approvedAt IS NOT NULL ORDER BY entryCode
  `).all(run.id) as Array<{ id: string; entryId: string; entryCode: string; durationUs: number }>;
  if (reviews.length === 0) {
    throw new OneClickFilmError('invalid_input', '还没有审片通过的成片，不能转高清');
  }

  const sources: HdSource[] = [];
  const blocked: Array<{ entryCode: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const review of reviews) {
    const job = db.prepare(`
      SELECT v.videoJobId, v.providerId, v.model, vj.status, vj.providerTaskId
      FROM one_click_film_video_jobs v
      LEFT JOIN video_jobs vj ON vj.id = v.videoJobId
      WHERE v.id = ?
    `).get(review.id) as {
      videoJobId: string | null; providerId: string; model: string;
      status: string | null; providerTaskId: string | null;
    } | undefined;
    if (!job?.videoJobId) {
      blocked.push({ entryCode: review.entryCode, reason: '找不到这条成片的原片任务' });
      continue;
    }
    if (job.status !== 'succeeded') {
      blocked.push({ entryCode: review.entryCode, reason: '原片任务尚未成功' });
      continue;
    }
    if (!job.providerTaskId) {
      blocked.push({ entryCode: review.entryCode, reason: '样片缺少供应商标识，不能转高清' });
      continue;
    }

    const adopted = db.prepare(`
      SELECT id, providerId, model, replaceStartUs, replaceEndUs
      FROM one_click_film_candidates
      WHERE entryId = ? AND adoptedAt IS NOT NULL ORDER BY replaceStartUs
    `).all(review.entryId) as Array<{
      id: string; providerId: string; model: string; replaceStartUs: number; replaceEndUs: number;
    }>;

    // 原片来源：只转换仍被采用的区间；同一来源只列一次。
    const originalKey = `original:${job.videoJobId}`;
    if (!seen.has(originalKey)) {
      seen.add(originalKey);
      sources.push({
        id: uuidv4(),
        entryCode: review.entryCode,
        sourceVideoJobId: job.videoJobId,
        providerId: job.providerId,
        model: job.model,
        accountRef: job.providerTaskId,
        status: 'pending',
        rangeStartUs: 0,
        rangeEndUs: review.durationUs,
        estimatedCostMicros: Math.round(review.durationUs / 1e6 * 800_000),
        reusable: false,
        errorMessage: null,
      });
    }

    for (const candidate of adopted) {
      const key = `candidate:${candidate.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({
        id: uuidv4(),
        entryCode: review.entryCode,
        sourceVideoJobId: candidate.id,
        providerId: candidate.providerId,
        model: candidate.model,
        accountRef: job.providerTaskId,
        status: 'pending',
        rangeStartUs: candidate.replaceStartUs,
        rangeEndUs: candidate.replaceEndUs,
        estimatedCostMicros: Math.round((candidate.replaceEndUs - candidate.replaceStartUs) / 1e6 * 800_000),
        reusable: false,
        errorMessage: null,
      });
    }
  }

  return {
    sources,
    totalEstimatedCostMicros: sources.reduce((sum, source) => sum + (source.estimatedCostMicros ?? 0), 0),
    conversions: sources.length,
    blocked,
  };
}

/** 登记高清转换任务；同一来源已有成功结果时直接复用，不重复提交。 */
export function registerHdSources(db: Database.Database, input: {
  run: OneClickFilmRun;
  sources: HdSource[];
}): void {
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO one_click_film_hd_sources
      (id, runId, entryId, entryCode, sourceVideoJobId, providerId, model, accountRef, status,
       rangeStartUs, rangeEndUs, estimatedCostMicros, createdAt, updatedAt)
    SELECT ?, ?, r.entryId, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?
    FROM one_click_film_reviews r
    WHERE r.runId = ? AND r.entryCode = ?
    ON CONFLICT(entryId, sourceVideoJobId) DO NOTHING
  `);
  db.transaction(() => {
    for (const source of input.sources) {
      insert.run(
        source.id, input.run.id, source.entryCode, source.sourceVideoJobId,
        source.providerId, source.model, source.accountRef,
        source.rangeStartUs, source.rangeEndUs, source.estimatedCostMicros ?? 0, now, now,
        input.run.id, source.entryCode,
      );
    }
  }).immediate();
}

export function markHdReady(db: Database.Database, input: {
  run: OneClickFilmRun;
  sourceId: string;
  localVideoPath: string;
}): void {
  db.prepare(`UPDATE one_click_film_hd_sources SET status = 'ready', localVideoPath = ?, updatedAt = ?
    WHERE id = ? AND runId = ?`)
    .run(input.localVideoPath, new Date().toISOString(), input.sourceId, input.run.id);
}

export function markHdFailed(db: Database.Database, input: {
  run: OneClickFilmRun;
  sourceId: string;
  message: string;
}): void {
  db.prepare(`UPDATE one_click_film_hd_sources SET status = 'failed', errorMessage = ?, updatedAt = ?
    WHERE id = ? AND runId = ?`)
    .run(input.message.slice(0, 500), new Date().toISOString(), input.sourceId, input.run.id);
}
