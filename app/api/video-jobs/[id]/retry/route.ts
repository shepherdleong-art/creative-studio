import { NextRequest, NextResponse } from 'next/server';
import { POST as generateFilm } from '@/app/api/one-click-film/[projectId]/generation/route';
import { filmRetryReplacement, videoRetryNeedsSubmission } from '@/lib/one-click-film/reference-images';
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
      const job = db.prepare(`SELECT * FROM video_jobs WHERE id = ?`).get(id) as {
        id: string; status: string; projectId: string; providerStatus: string | null;
        providerTaskId: string | null; remoteVideoUrl: string | null; localVideoPath: string | null;
        sourceImageId: string; attempt: number;
      } | undefined;
      if (!job) return { error: 'Video job not found', status: 404 } as const;
      if (!['failed', 'canceled'].includes(job.status)) {
        return { error: 'Only failed or canceled video jobs can be retried', status: 400 } as const;
      }

      // A terminal submit failure without a remote identity also needs a new operation.
      // Unknown/canceled/download failures with a remote identity retain it for recovery.
      const resubmit = videoRetryNeedsSubmission(job);
      const replacement = resubmit ? filmRetryReplacement(db, job) : null;
      if (replacement) return { replacement, projectId: job.projectId } as const;
      if (resubmit) {
        db.prepare(`UPDATE video_jobs SET status = 'pending', errorMessage = NULL,
          providerTaskId = NULL, providerStatus = NULL, providerRawResponse = NULL,
          lastPolledAt = NULL, pollCount = 0, startedAt = NULL, finishedAt = NULL,
          attempt = 0, usageSnapshotJson = NULL, executionRevision = COALESCE(executionRevision, 0) + 1,
          unifiedTaskId = CASE WHEN unifiedModel IS NULL THEN unifiedTaskId ELSE NULL END,
          unifiedGenerationId = CASE WHEN unifiedModel IS NULL THEN unifiedGenerationId ELSE NULL END,
          cancelRequestedAt = CASE WHEN unifiedModel IS NULL THEN cancelRequestedAt ELSE NULL END
        WHERE id = ?`).run(id);
      } else {
        db.prepare(`UPDATE video_jobs SET status = 'pending', errorMessage = NULL WHERE id = ?`).run(id);
      }
      // Frozen model, multiShot, prompt and input assets survive every retry.
      return { job, resubmit };
    })();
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

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const POST = withTeamRoute('/api/video-jobs/[id]/retry', 'POST', __teamRoutePOST);
