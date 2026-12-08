import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { authorizeManagedFileRead, requireAccessContext } from '@/lib/media-core/access-context';
import { fileResponse } from '@/lib/media-core/file-response';
import { getRunForProject } from '@/lib/one-click-film/store';
import { exportEligibility, exportEntries, listExports, readExportCover, readExportVideo } from '@/lib/one-click-film/exports';
import { assertOneClickFilmApiReady, jsonError, readJsonBody } from '@/lib/one-click-film/http';
import { OneClickFilmError } from '@/lib/one-click-film/errors';
import { listPackaging } from '@/lib/one-click-film/packaging';
import { tryFilmRequestLock } from '@/lib/one-click-film/request-lock';
import { readFilmBody } from '@/lib/one-click-film/composition';
import { renderFilmPackaging } from '@/lib/one-click-film/packaging-render';

/** 已导出成片总览与导出提交。 */
async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    await assertOneClickFilmApiReady();
    const { projectId } = await params;
    const db = getDb();
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('project', projectId, 'read');
    const run = getRunForProject(db, projectId);
    const url = new URL(request.url);
    const asset = url.searchParams.get('asset');
    if (asset === 'video' || asset === 'cover') {
      if (!run) throw new OneClickFilmError('not_found', '项目还没有一键成片记录', 404);
      const exportId = url.searchParams.get('exportId');
      if (!exportId) throw new OneClickFilmError('invalid_input', '缺少要下载的交付记录', 400);
      const item = asset === 'video' ? readExportVideo(db, run, exportId) : readExportCover(db, run, exportId);
      const missingMessage = asset === 'video' ? '找不到可下载的成片' : '找不到可下载的封面';
      let grant;
      try {
        grant = authorizeManagedFileRead(item.filePath);
      } catch {
        throw new OneClickFilmError('not_found', missingMessage, 404);
      }
      return fileResponse(request, item.filePath, asset === 'video' ? 'video/mp4' : 'image/jpeg', {
        cacheControl: 'no-store',
        downloadName: item.filename,
        grant: grant ?? undefined,
      });
    }
    return NextResponse.json({
      exports: run ? listExports(db, run) : [],
      eligibility: run ? exportEligibility(db, run) : [],
    });
  } catch (error) {
    return jsonError(error);
  }
}

async function __teamRoutePOST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    await assertOneClickFilmApiReady();
    const { projectId } = await params;
    const db = getDb();
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('project', projectId, 'write');
    const run = getRunForProject(db, projectId);
    if (!run) throw new OneClickFilmError('not_found', '项目还没有一键成片记录', 404);
    const body = await readJsonBody(request);
    const codes = Array.isArray(body.codes) ? body.codes.map(String) : undefined;
    const records = listPackaging(db, run).filter((record) => body.all === true || codes?.includes(record.entryCode));
    if (records.length === 0) throw new OneClickFilmError('invalid_input', '请先选择要导出的成片');
    const revisions = body.revisions && typeof body.revisions === 'object' ? body.revisions as Record<string, unknown> : null;
    if (revisions && records.some((record) => revisions[record.entryCode] !== record.revision)) {
      throw new OneClickFilmError('conflict', '选中的包装草稿已更新，请确认后再导出', 409);
    }
    const renderSelection = async (report?: (percent: number, label: string) => void) => {
      const leases: NonNullable<Awaited<ReturnType<typeof tryFilmRequestLock>>>[] = [];
      const rendered: string[] = [];
      const pinned: typeof records = [];
      const failed: Array<{ entryCode: string; reason: string }> = [];
      try {
        report?.(0, '正在检查所选成片');
        for (const record of records) {
          try {
            if (!record.canExport) throw new Error(record.reason || '成片待复核');
            const film = readFilmBody(db, run, record.entryCode);
            if (!film) throw new Error('还没有生成原片');
            // The chosen automatic frame stays pinned through media rendering and delivery copy.
            const lease = await tryFilmRequestLock('cover-draft', [film.entryId]);
            if (!lease) throw new Error('这条成片正在更新封面或导出，请稍后重试');
            leases.push(lease);
            pinned.push(record);
          } catch (cause) {
            failed.push({ entryCode: record.entryCode, reason: cause instanceof Error ? cause.message : String(cause) });
          }
        }
        for (const record of pinned) {
          const completed = rendered.length + failed.length;
          const progress = (ratio: number, stage: string) => {
            report?.(Math.floor(95 * (completed + ratio) / records.length), `${record.entryCode} · ${stage}`);
          };
          try {
            progress(0, '正在准备渲染');
            await renderFilmPackaging(db, run, record.entryCode, false, record.revision, report ? progress : undefined);
            rendered.push(record.entryCode);
            progress(1, '渲染完成');
          } catch (cause) {
            failed.push({ entryCode: record.entryCode, reason: cause instanceof Error ? cause.message : String(cause) });
            progress(1, '渲染失败');
          }
        }
        const current = new Map(listPackaging(db, run).map((record) => [record.entryCode, record]));
        const unchanged = rendered.filter((code) => {
          if (current.get(code)?.revision === records.find((record) => record.entryCode === code)?.revision) return true;
          failed.push({ entryCode: code, reason: '包装草稿已更新，请确认后再导出' });
          return false;
        });
        if (unchanged.length) report?.(96, '正在写入导出文件');
        const result = unchanged.length ? exportEntries(db, { run, codes: unchanged, all: false }) : { exported: [], failed: [], reused: [] };
        result.failed.push(...failed);
        return { ...result, exports: listExports(db, run) };
      } finally {
        for (const lease of leases) lease.release();
      }
    };
    if (!request.headers.get('accept')?.includes('application/x-ndjson')) {
      return NextResponse.json(await renderSelection());
    }
    const encoder = new TextEncoder();
    let connected = true;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let percentSent = -1;
        let labelSent = '';
        const send = (event: object) => {
          if (!connected) return;
          try { controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')); }
          catch { connected = false; }
        };
        void renderSelection((percent, label) => {
          if (percent < percentSent || (percent === percentSent && label === labelSent)) return;
          percentSent = percent;
          labelSent = label;
          send({ type: 'progress', percent, label });
        }).then(
          (result) => send({ type: 'result', result }),
          (cause: unknown) => send({ type: 'error', message: cause instanceof Error ? cause.message : '导出失败' }),
        ).finally(() => { if (connected) controller.close(); });
      },
      cancel() {
        connected = false;
      },
    });
    return new Response(stream, { headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    } });
  } catch (error) {
    return jsonError(error);
  }
}

export const GET = withTeamRoute('/api/one-click-film/[projectId]/exports', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/one-click-film/[projectId]/exports', 'POST', __teamRoutePOST);
