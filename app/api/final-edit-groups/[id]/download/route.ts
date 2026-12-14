import path from 'node:path';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { dataRoot } from '@/lib/data-root';
import { buildGenericZipStream, type ZipImageEntry } from '@/lib/zip-download';
import { finalEditDownloadFilename } from '@/lib/final-edit/export-naming';
import { ensurePackagedArtifactRegistered } from '@/lib/final-edit/project-artifacts';
import { assertNoStorageSymlink } from '@/lib/final-edit/storage-path';
import { getCurrentExportIdentity, listExportIdentities } from '@/lib/project-export-identity';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';

interface PublishedJobOutput {
  publishedVideoRelativePath?: string;
  publishedCoverRelativePath?: string;
  videoFilename?: string;
  coverFilename?: string;
}

interface RenderJobOutput extends PublishedJobOutput {
  videoRelativePath?: string;
  coverRelativePath?: string;
  packagingDeferred?: boolean;
  packagingJobId?: string;
}

function jsonError(payload: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(payload, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function __teamRouteGET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const db = getDb();
    const group = db.prepare(`SELECT id, projectId FROM final_edit_groups WHERE id=?`).get(id) as { id: string; projectId: string } | undefined;
    if (!group) return jsonError({ error: 'group_not_found', message: '成片组不存在' }, 404);
    const variants = db.prepare(`SELECT id FROM final_edit_variants WHERE groupId=? ORDER BY indexNum`).all(id) as Array<{ id: string }>;
    const entries: ZipImageEntry[] = [];
    // 成片组 ZIP 使用该组产物实际所在导出身份的基础名：切换到新身份后，
    // 旧成片组仍在旧身份目录里，不得用当前身份改名重命名（历史产物可读性）。
    let baseName = '';
    const identities = listExportIdentities(db, group.projectId);
    const storageRoot = path.join(dataRoot(), 'storage');
    for (const variant of variants) {
      const renderRow = db.prepare(`
        SELECT id, outputJson FROM final_edit_jobs
        WHERE variantId=? AND kind='render' AND status='succeeded' AND json_valid(outputJson)
        ORDER BY finishedAt DESC, rowid DESC LIMIT 1
      `).get(variant.id) as { id: string; outputJson: string } | undefined;
      if (!renderRow) continue;
      const output = JSON.parse(renderRow.outputJson) as RenderJobOutput;
      // 联动包装按任务 ID 取件；旧记录没有该字段时，按包装结果的源渲染匹配。
      const packagingRow = db.prepare(`
        SELECT id, outputJson FROM final_edit_jobs
        WHERE variantId=@variantId AND kind='packaging' AND status='succeeded' AND json_valid(outputJson)
          AND (id=@packagingId OR (@packagingId IS NULL AND json_extract(outputJson, '$.sourceRenderJobId')=@renderId))
        ORDER BY finishedAt DESC, rowid DESC LIMIT 1
      `).get({ variantId: variant.id, packagingId: output.packagingJobId || null, renderId: renderRow.id }) as
        { id: string; outputJson: string } | undefined;
      const packaged = packagingRow ? JSON.parse(packagingRow.outputJson) as PublishedJobOutput : undefined;
      const publishedVideo = packaged?.publishedVideoRelativePath || output.publishedVideoRelativePath;
      if (output.packagingDeferred && !publishedVideo) {
        return jsonError({
          error: 'no_rendered_variants',
          message: '当前成片仍在等待包装发布，请等包装完成或选择发布原片后再打包下载',
        }, 404);
      }
      const videoRelativePath = publishedVideo || output.videoRelativePath;
      if (!videoRelativePath) continue;
      if (packagingRow && packaged?.publishedVideoRelativePath) {
        ensurePackagedArtifactRegistered(db, {
          projectId: group.projectId, sourceJobId: packagingRow.id, relativePath: packaged.publishedVideoRelativePath,
        });
      }
      const resolvedCoverRelativePath = packaged?.publishedCoverRelativePath || output.publishedCoverRelativePath || output.coverRelativePath;
      if (!baseName) {
        // 按「先身份目录、后当前身份、再文件名回退」的顺序决定基础名，避免历史组漂移。
        const matched = identities
          .filter((identity) => videoRelativePath.startsWith(`projects/${identity.exportDirName}/`))
          .sort((a, b) => a.revisionNumber - b.revisionNumber)[0];
        baseName = matched?.baseName
          ?? getCurrentExportIdentity(db, group.projectId)?.baseName
          ?? path.basename(videoRelativePath).replace(/\.mp4$/i, '');
      }
      // 包装版视频从包装任务下载，封面沿用渲染任务上的发布名。组内序号只用于排序。
      const videoName = packagingRow && packaged?.publishedVideoRelativePath
        ? finalEditDownloadFilename('video', packagingRow.id, packaged.videoFilename)
        : finalEditDownloadFilename('video', renderRow.id, output.videoFilename);
      const folder = path.parse(videoName).name;
      entries.push({ filePath: assertNoStorageSymlink(storageRoot, videoRelativePath), filename: `${folder}/${videoName}` });
      if (resolvedCoverRelativePath) {
        const coverName = finalEditDownloadFilename('cover', renderRow.id, output.coverFilename || packaged?.coverFilename);
        entries.push({ filePath: assertNoStorageSymlink(storageRoot, resolvedCoverRelativePath), filename: `${folder}/${coverName}` });
      }
    }
    if (!entries.length) {
      return jsonError({
        error: 'no_rendered_variants',
        message: '当前成片组没有成功导出的产物',
      }, 404);
    }
    return new NextResponse(buildGenericZipStream(entries), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${baseName || '成片组'}-成片组.zip`)}`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return jsonError({ error: 'zip_failed', message: error instanceof Error ? error.message : String(error) }, 500);
  }
}
export const GET = withTeamRoute('/api/final-edit-groups/[id]/download', 'GET', __teamRouteGET);
