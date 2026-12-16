import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import { getBatchOutputArrangementView } from '@/lib/batch-production/output-arrangement';
import { batchPackagingDefaults } from '@/lib/batch-production/packaging';
import { parsePackagingConfig } from '@/lib/media-core/packaging-vars';
import { packagingPreviewHtml } from '@/lib/media-core/packaging-preview';
import { FINAL_EDIT_INTRO_DURATION_US } from '@/lib/media-core/render-contract';
import { materializeProjectAssetThumbnail } from '@/lib/batch-production/project-asset-media';
import { extractPackagingPalette, resolveTemplateHueMode } from '@/lib/media-core/packaging-palette';
import { resolvePackagingDir, resolvePackagingTemplateDir } from '@/lib/media-core/packaging-runtime';
import { BatchDomainError } from '@/lib/batch-production/errors';
import { batchProjectIdFromRequest, batchRouteErrorResponse, BATCH_NO_STORE_HEADERS } from '../../../../response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function __teamRouteGET(request: NextRequest, context: { params: Promise<{ id: string; planId: string }> }) {
  return preview(request, context, false);
}

/** 草稿预览不写 arrangement、不提取卖点；取消编辑不会留下半份封面配置。 */
async function __teamRoutePOST(request: NextRequest, context: { params: Promise<{ id: string; planId: string }> }) {
  return preview(request, context, true);
}

async function preview(request: NextRequest, context: { params: Promise<{ id: string; planId: string }> }, draft: boolean) {
  try {
    await assertBatchApiReady();
    const { id, planId } = await context.params;
    const projectId = batchProjectIdFromRequest(request);
    if (!projectId) return NextResponse.json({ message: '缺少项目 ID' }, { status: 400 });
    const db = getDb();
    const view = getBatchOutputArrangementView(db, projectId, id, planId);
    const body = draft ? await request.json() : null;
    if (draft && (!body?.config || typeof body.config !== 'object' || Array.isArray(body.config))) throw new BatchDomainError('invalid_input', '包装预览配置无效');
    const config = parsePackagingConfig(draft ? body.config : view.packaging);
    const defaults = batchPackagingDefaults(db, projectId, view);
    const vars = { ...defaults, ...config.varsOverrides };
    const coverSec = FINAL_EDIT_INTRO_DURATION_US / 1e6;
    const totalSec = Math.max(view.visualDurationUs, view.narration.durationUs ?? 0) / 1e6 + coverSec;
    if (!draft && request.nextUrl.searchParams.get('format') !== 'html') return NextResponse.json({ config, defaults, vars, coverSec, totalSec }, { headers: BATCH_NO_STORE_HEADERS });
    let palette = null;
    const coverAssetId = draft ? body.assetId : view.coverAssetId ?? view.clips[0]?.assetId;
    if (draft && coverAssetId != null && (typeof coverAssetId !== 'string' || !view.poolAssets.some(asset => asset.assetId === coverAssetId && !asset.excluded))) throw new BatchDomainError('invalid_input', '封面预览素材不可用');
    if (coverAssetId) {
      try {
        const thumbnail = await materializeProjectAssetThumbnail(db, projectId, coverAssetId);
        palette = await extractPackagingPalette(thumbnail.absolutePath, resolveTemplateHueMode(resolvePackagingTemplateDir(resolvePackagingDir(), config.template)));
      } catch { /* 素材缩略图暂不可用时，模板保留默认配色。正式导出按实际封面取色。 */ }
    }
    if (!draft && config.layoutRuntimeBundleVersion === 2 && config.layoutResolution?.status !== 'resolved') {
      const recovery = view.stickerRecovery;
      const message = recovery?.action === 'revalidate_packaging_layout' ? '请在「包装」中点击「重试布局」更新预览'
        : recovery?.action === 'recover_initial_stickers' ? '请在「包装」中点击「补齐贴纸」更新预览'
          : recovery?.status === 'waiting' && !recovery.reason ? '正在更新自动布局…' : '包装布局尚未完成';
      return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body data-packaging-layout-pending style="margin:0;display:grid;place-items:center;background:transparent;color:#6e6e73;font:13px -apple-system,BlinkMacSystemFont,sans-serif">${message}</body></html>`, { status: 200, headers: { ...BATCH_NO_STORE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
    }
    const previewConfig = draft ? { ...config, layoutRuntimeBundleVersion: undefined, layoutResolution: undefined } : config;
    const html = packagingPreviewHtml({ config: previewConfig, vars, coverSec, totalSec, palette,
      resourceUrl: `/api/batch-production/batches/${encodeURIComponent(id)}/outputs/${encodeURIComponent(planId)}/packaging-layout-resources`,
      edit: draft || request.nextUrl.searchParams.get('edit') === '1' });
    if (draft) return NextResponse.json({ html, vars }, { headers: BATCH_NO_STORE_HEADERS });
    return new Response(html, { headers: { ...BATCH_NO_STORE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
  } catch (error) { return batchRouteErrorResponse(error, 'packaging_preview_failed', '读取包装预览失败'); }
}
export const GET = withTeamRoute('/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview', 'POST', __teamRoutePOST);
