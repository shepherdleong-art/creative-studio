import path from 'node:path';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { dataRoot } from '@/lib/data-root';
import { buildGenericZipStream, type ZipImageEntry } from '@/lib/zip-download';
import { ensurePackagedArtifactRegistered } from '@/lib/final-edit/project-artifacts';
import { assertNoStorageSymlink } from '@/lib/final-edit/storage-path';
import { getCurrentExportIdentity, listExportIdentities } from '@/lib/project-export-identity';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';

interface RenderJobOutput {
  videoRelativePath?: string;
  coverRelativePath?: string;
  publishedVideoRelativePath?: string;
  publishedCoverRelativePath?: string;
  packagingDeferred?: boolean;
  packagingJobId?: string;
}

interface PackagingJobOutput {
  publishedVideoRelativePath?: string;
  publishedCoverRelativePath?: string;
  sourceRenderJobId?: string;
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
    const variants = db.prepare(`SELECT id, indexNum FROM final_edit_variants WHERE groupId=? ORDER BY indexNum`).all(id) as Array<{ id: string; indexNum: number }>;
    const entries: ZipImageEntry[] = [];
    let hasPendingPackaging = false;
    // 成片组 ZIP 使用该组产物实际所在导出身份的基础名：切换到新身份后，
    // 旧成片组仍在旧身份目录里，不得用当前身份改名重命名（历史产物可读性）。
    let baseName = '';
    const identities = listExportIdentities(db, group.projectId);
    const storageRoot = path.join(dataRoot(), 'storage');
    for (const variant of variants) {
      const renderRows = db.prepare(`
        SELECT id, outputJson FROM final_edit_jobs
        WHERE variantId=? AND kind='render' AND status='succeeded' AND outputJson IS NOT NULL
        ORDER BY finishedAt DESC, rowid DESC
      `).all(variant.id) as Array<{ id: string; outputJson: string }>;
      if (!renderRows.length) continue;

      const packagingRows = db.prepare(`
        SELECT id, outputJson FROM final_edit_jobs
        WHERE variantId=? AND kind='packaging' AND status='succeeded' AND outputJson IS NOT NULL
        ORDER BY finishedAt DESC, rowid DESC
      `).all(variant.id) as Array<{ id: string; outputJson: string }>;
      const parsedPackaging = packagingRows.flatMap((row) => {
        try { return [{ id: row.id, output: JSON.parse(row.outputJson) as PackagingJobOutput }]; }
        catch { return []; }
      });

      let resolvedVideoRelativePath: string | undefined;
      let resolvedCoverRelativePath: string | undefined;
      for (const renderRow of renderRows) {
        let output: RenderJobOutput;
        try { output = JSON.parse(renderRow.outputJson) as RenderJobOutput; }
        catch { continue; }
        const matchedPackaging = parsedPackaging.find((pkg) => (
          (output.packagingJobId && pkg.id === output.packagingJobId)
          || pkg.output.sourceRenderJobId === renderRow.id
        ));
        if (matchedPackaging?.output.publishedVideoRelativePath) {
          ensurePackagedArtifactRegistered(db, {
            projectId: group.projectId,
            sourceJobId: matchedPackaging.id,
            relativePath: matchedPackaging.output.publishedVideoRelativePath,
          });
          resolvedVideoRelativePath = matchedPackaging.output.publishedVideoRelativePath;
          resolvedCoverRelativePath = matchedPackaging.output.publishedCoverRelativePath
            || output.publishedCoverRelativePath
            || output.coverRelativePath;
          break;
        }
        if (output.publishedVideoRelativePath) {
          resolvedVideoRelativePath = output.publishedVideoRelativePath;
          resolvedCoverRelativePath = output.publishedCoverRelativePath || output.coverRelativePath;
          break;
        }
        if (output.packagingDeferred) {
          hasPendingPackaging = true;
          continue;
        }
        if (output.videoRelativePath) {
          resolvedVideoRelativePath = output.videoRelativePath;
          resolvedCoverRelativePath = output.publishedCoverRelativePath || output.coverRelativePath;
          break;
        }
      }
      if (!resolvedVideoRelativePath) continue;

      const videoRelativePath = resolvedVideoRelativePath;
      if (!baseName) {
        // 按「先身份目录、后当前身份、再文件名回退」的顺序决定基础名，避免历史组漂移。
        const matched = identities
          .filter((identity) => videoRelativePath.startsWith(`projects/${identity.exportDirName}/`))
          .sort((a, b) => a.revisionNumber - b.revisionNumber)[0];
        baseName = matched?.baseName
          ?? getCurrentExportIdentity(db, group.projectId)?.baseName
          ?? path.basename(videoRelativePath).replace(/\.mp4$/i, '');
      }
      const prefix = `${baseName}-${String(variant.indexNum).padStart(2, '0')}`;
      entries.push({ filePath: assertNoStorageSymlink(storageRoot, videoRelativePath), filename: `${prefix}/${prefix}.mp4` });
      if (resolvedCoverRelativePath) {
        entries.push({ filePath: assertNoStorageSymlink(storageRoot, resolvedCoverRelativePath), filename: `${prefix}/${prefix}-封面.jpg` });
      }
    }
    if (!entries.length) {
      return jsonError({
        error: 'no_rendered_variants',
        message: hasPendingPackaging
          ? '当前成片仍在等待包装发布，请等包装完成或选择发布原片后再打包下载'
          : '当前成片组没有成功导出的产物',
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
