import { NextRequest, NextResponse } from 'next/server';
import { POST as generateFilm } from '@/app/api/one-click-film/[projectId]/generation/route';
import { filmRetryReplacement } from '@/lib/one-click-film/reference-images';
import { decideVideoJobRetry, type VideoRetrySource } from '@/lib/legacy-media-submission';
import { synchronizeUnifiedKlingExecution } from '@/lib/media-core/unified-media/video-execution';
import { getDb } from '@/lib/db';
import { writeLog } from '@/lib/logger';
import { getVideoQueueStatus, runVideoQueue, DEFAULT_VIDEO_TIMEOUT_MS } from '@/lib/video-queue';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { productionParamsFor } from '@/lib/team-service/production-defaults';


async function __teamRoutePOST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const db = getDb();
    const result = db.transaction(() => {
      const job = db.prepare(`SELECT * FROM video_jobs WHERE id = ?`).get(id) as
        (VideoRetrySource & { projectId: string; sourceImageId: string; attempt: number }) | undefined;
      if (!job) return { error: 'Video job not found', status: 404 } as const;
      if (!['failed', 'canceled'].includes(job.status)) {
        return { error: 'Only failed or canceled video jobs can be retried', status: 400 } as const;
      }

      const decision = decideVideoJobRetry(db, job);
      if (decision.kind === 'check') return { error: decision.message, status: 409 } as const;
      if (decision.kind === 'resubmit') {
        const replacement = filmRetryReplacement(db, job);
        if (replacement) return { replacement, projectId: job.projectId } as const;
        db.prepare(`UPDATE video_jobs SET status = 'pending', errorMessage = NULL,
          providerTaskId = NULL, providerStatus = NULL, providerRawResponse = NULL,
          lastPolledAt = NULL, pollCount = 0, startedAt = NULL, finishedAt = NULL,
          attempt = 0, usageSnapshotJson = NULL, executionRevision = COALESCE(executionRevision, 0) + 1,
          unifiedTaskId = CASE WHEN unifiedModel IS NULL THEN unifiedTaskId ELSE NULL END,
          unifiedGenerationId = CASE WHEN unifiedModel IS NULL THEN unifiedGenerationId ELSE NULL END,
          cancelRequestedAt = NULL
        WHERE id = ?`).run(id);
      } else {
        db.prepare(`UPDATE video_jobs SET status = 'needs_check', errorMessage = NULL,
          providerTaskId = ?, remoteVideoUrl = ?, providerStatus = ?,
          cancelRequestedAt = CASE WHEN status = 'canceled' THEN COALESCE(cancelRequestedAt, finishedAt, datetime('now'))
                                   ELSE cancelRequestedAt END
          WHERE id = ?`).run(decision.remoteId, decision.resultUrl, decision.resultUrl ? 'download_failed' : 'submitted', id);
        // A cancellation may already have projected the original channel as terminal.
        // Restore its polling state before the worker opens that same channel.
        synchronizeUnifiedKlingExecution(db, id);
      }
      // Frozen model, multiShot, prompt and input assets survive every retry.
      return { job, resubmit: decision.kind === 'resubmit' };
    }).immediate();
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
    if (result.replacement) {
      const { projectId } = result;
      const url = new URL(`/api/one-click-film/${encodeURIComponent(projectId)}/generation`, request.url);
      const headers = new Headers(request.headers);
      headers.set('Content-Type', 'application/json');
      headers.delete('Content-Length');
      const response = await generateFilm(new NextRequest(url, {
        method: 'POST', headers, body: JSON.stringify(result.replacement),
      }), { params: Promise.resolve({ projectId }) });
      return response.ok ? NextResponse.json({ success: true }) : response;
    }
    const { job, resubmit } = result;
    if (resubmit) {
      writeLog({ jobId: id, projectId: job.projectId, level: 'info', attempt: job.attempt,
        message: `Manual retry of confirmed provider failure; previous task_id=${job.providerTaskId}; submitting a new task`,
      });
    }

    // Auto-start video queue if idle so the retried job gets picked up
    const qStatus = getVideoQueueStatus(job.projectId);
    if (qStatus === 'idle') {
      const projectRow = db.prepare(`SELECT videoConcurrency FROM projects WHERE id = ?`).get(job.projectId) as { videoConcurrency?: number } | undefined;
      // server 模式取服务器默认值；本地版沿用项目里的值。
      const concurrency = productionParamsFor(readRuntimeConfig(), {
        videoConcurrency: projectRow?.videoConcurrency,
      }).videoConcurrency;
      runVideoQueue({
        projectId: job.projectId,
        concurrency,
        timeoutMs: DEFAULT_VIDEO_TIMEOUT_MS,
      }).catch((err) => {
        console.error(`[VideoQueue] Auto-restart on retry failed:`, err);
      });
    }

    return NextResponse.json(resubmit ? { success: true } : { success: true, resumeRequired: true });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const POST = withTeamRoute('/api/video-jobs/[id]/retry', 'POST', __teamRoutePOST);
