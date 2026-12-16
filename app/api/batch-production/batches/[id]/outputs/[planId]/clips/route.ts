import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getBatchOutputArrangementView } from '@/lib/batch-production/output-arrangement';
import { batchPackagingLayoutInput, prepareBatchPackagingConfig } from '@/lib/batch-production/packaging';
import { assertStickerContentCanChange } from '@/lib/batch-production/initial-sticker-work';
import { BatchDomainError } from '@/lib/batch-production/errors';
import { PACKAGING_STICKER_AUTO_SLOTS, planPackagingStickerAutoLayout, replaceAutomaticPackagingStickers, type PackagingStickerPlanningAsset } from '@/lib/media-core/packaging-sticker-planner';
import { STICKER_AUTO_MIN_BODY_FRAMES, validatePackagingStickers, type PackagingStickerInstance } from '@/lib/media-core/packaging-stickers';
import { resolvePackagingAutoLayout } from '@/lib/media-core/packaging-auto-layout-service';
import { resolvePackagingDir } from '@/lib/media-core/packaging-runtime';
import { FINAL_EDIT_FPS } from '@/lib/media-core/render-contract';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAccessContext } from '@/lib/media-core/access-context';
import { assertBatchApiReady } from '@/lib/batch-production/runtime-readiness';
import type { BatchOutputClipEdit } from '@/lib/batch-production/output-arrangement';
import type { CoverFraming, TextStyle } from '@/lib/media-core/cover-types';
import { editBatchOutput } from '@/lib/batch-production/output-editing';
import {
  BATCH_NO_STORE_HEADERS,
  batchProjectIdFromRequest,
  batchRouteErrorResponse,
} from '../../../../response';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 片段级编辑（等长 trim/replace、变长修剪、删除、插入、分割、封面、BGM、字幕）：
 * 就地改写当前候选版本 arrangement，画面/音频/字幕变化时递增 editRevision 并
 * 清除审核结论。编辑器优先模型下编辑只保存，不排整片渲染；完整 mp4 在导出阶段
 * 按完整渲染契约生成。
 *
 * 只有影响封面契约的编辑（换封面素材/时间/构图/标题，或替换掉封面引用的第一条
 * 片段）会让封面渲染任务重跑：封面任务 requestKey 是统一的 coverContractHash，
 * 同一契约重复触发幂等命中既有任务。包装编辑可单独接续贴纸布局。
 */
async function __teamRoutePOST(request: NextRequest, context: { params: Promise<{ id: string; planId: string }> }) {
  const { id, planId } = await context.params;
  const projectId = batchProjectIdFromRequest(request);
  if (!projectId) {
    return NextResponse.json({
      error: 'missing_project_id',
      message: '缺少 projectId 参数',
    }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
  }
  try {
    await assertBatchApiReady();
    const body = await request.json().catch(() => ({})) as {
      type?: unknown;
      config?: unknown;
      packaging?: unknown;
      reextract?: unknown;
      expectedOutputVersionId?: unknown;
      expectedCoverEditBasis?: unknown;
      clipId?: unknown;
      sourceStartUs?: unknown;
      sourceEndUs?: unknown;
      assetId?: unknown;
      afterClipId?: unknown;
      durationUs?: unknown;
      offsetUs?: unknown;
      timeUs?: unknown;
      trackId?: unknown;
      gainDb?: unknown;
      fadeInSec?: unknown;
      fadeOutSec?: unknown;
      cueId?: unknown;
      text?: unknown;
      startUs?: unknown;
      endUs?: unknown;
      splitUs?: unknown;
      leftText?: unknown;
      rightText?: unknown;
      framing?: unknown;
      title?: unknown;
      style?: unknown;
      playbackRate?: unknown;
      track?: unknown;
      atUs?: unknown;
      timelineStartUs?: unknown;
      timelineEndUs?: unknown;
      /** restore_arrangement:撤销/重做回放的整包快照与期望修订号。 */
      snapshot?: unknown;
      expectedEditRevision?: unknown;
      candidatePayload?: { autoGroupId: string; stickers: PackagingStickerInstance[] };
    };
    const clipId = typeof body.clipId === 'string' ? body.clipId.trim() : '';

    if (requireAccessContext().kind === 'team'
      && (body.expectedOutputVersionId === undefined || body.expectedEditRevision === undefined)) {
      return NextResponse.json({ error: 'conflict', message: '缺少成片版本或编辑修订，请刷新工作台后重试。' },
        { status: 409, headers: BATCH_NO_STORE_HEADERS });
    }
    let edit: BatchOutputClipEdit;
    let layoutCandidatePayload: { autoGroupId: string; stickers: PackagingStickerInstance[] } | undefined;

    const isInitialRecovery = body.type === 'recover_initial_stickers';
    const placesStickers = isInitialRecovery || body.type === 'auto_layout_stickers';
    if (body.type === 'set_packaging') {
      const view = getBatchOutputArrangementView(getDb(), projectId, id, planId);
      edit = { type: 'set_packaging', config: await prepareBatchPackagingConfig(getDb(), projectId, view, body.config, body.reextract === true), expectedEditRevision: body.expectedEditRevision as number, expectedOutputVersionId: body.expectedOutputVersionId as string };
    } else if (placesStickers || body.type === 'revalidate_packaging_layout' || body.type === 'reextract_points_layout') {
      const db = getDb();
      const view = getBatchOutputArrangementView(db, projectId, id, planId);
      if (!view.editable || !view.outputVersionId) throw new BatchDomainError('conflict', '当前成片不可编辑');
      const current = view.packaging;
      if (!current?.enabled) throw new BatchDomainError('conflict', '开启视频包装后才能更新自动布局');
      if (body.expectedOutputVersionId !== view.outputVersionId || body.expectedEditRevision !== view.editRevision) {
        throw new BatchDomainError('conflict', '成片已被修改，请刷新后再更新布局');
      }
      const row = db.prepare('SELECT arrangementJson FROM batch_output_versions WHERE id = ?')
        .get(view.outputVersionId) as { arrangementJson: string };
      const arrangement = JSON.parse(row.arrangementJson) as Record<string, unknown>;
      if (placesStickers) assertStickerContentCanChange(arrangement, isInitialRecovery);
      if (isInitialRecovery && view.stickerRecovery?.action !== 'recover_initial_stickers') {
        throw new BatchDomainError('conflict', '当前成片无需补齐贴纸，请刷新检查布局状态');
      }
      const input = batchPackagingLayoutInput(arrangement, current);
      const bodyFrames = Math.floor((input.totalSec - input.coverSec) * FINAL_EDIT_FPS + 1e-6);
      let stickers = current.stickers;
      if (placesStickers) {
        layoutCandidatePayload = body.candidatePayload;
        let generated: PackagingStickerInstance[];
        if (layoutCandidatePayload) {
          generated = validatePackagingStickers(layoutCandidatePayload.stickers, bodyFrames);
          if (bodyFrames < STICKER_AUTO_MIN_BODY_FRAMES
            || generated.length !== PACKAGING_STICKER_AUTO_SLOTS[current.template].length
            || !generated.every(sticker => sticker.origin.kind === 'auto' && sticker.origin.layoutVersion === 2
              && sticker.origin.autoGroupId === layoutCandidatePayload?.autoGroupId)) {
            throw new BatchDomainError('invalid_input', '自动布局需要同组的六张有效候选');
          }
        } else {
          const { assets } = JSON.parse(fs.readFileSync(path.join(resolvePackagingDir(), 'stickers', 'catalog.json'), 'utf8')) as { assets: PackagingStickerPlanningAsset[] };
          const autoGroupId = `auto_${randomUUID()}`;
          const planned = planPackagingStickerAutoLayout({
            bodyFrames,
            template: current.template,
            assets,
            animation: current.stickerDefaults?.animation ?? 'follow-template',
            autoGroupId,
            random: Math.random,
            createId: () => `s_${randomUUID()}`,
            outputWidth: view.outputSize.width,
            outputHeight: view.outputSize.height,
          });
          layoutCandidatePayload = { autoGroupId, stickers: planned ?? [] };
          if (!planned) throw new BatchDomainError('conflict', '当前正文或画幅无法生成基础贴纸');
          generated = planned;
        }
        stickers = replaceAutomaticPackagingStickers(stickers ?? [], generated);
      } else if (body.type === 'revalidate_packaging_layout' && current.layoutRuntimeBundleVersion !== 2) {
        edit = { type: 'set_packaging', config: current, expectedEditRevision: body.expectedEditRevision as number, expectedOutputVersionId: body.expectedOutputVersionId as string };
        const unchanged = await editBatchOutput(db, projectId, id, planId, edit);
        return NextResponse.json({ ...unchanged, coverTaskId: null }, { headers: BATCH_NO_STORE_HEADERS });
      }
      const candidateBase = body.type === 'reextract_points_layout'
        ? await prepareBatchPackagingConfig(db, projectId, view, current, true)
        : current;
      const candidateConfig = { ...candidateBase };
      delete candidateConfig.layoutResolution;
      const resolvedInput = { ...candidateConfig, stickers, layoutRuntimeBundleVersion: 2 as const };
      const resolution = await resolvePackagingAutoLayout({
        ...batchPackagingLayoutInput(arrangement, resolvedInput), signal: request.signal,
      });
      request.signal.throwIfAborted();
      if (resolution.status !== 'resolved') {
        return NextResponse.json({
          status: resolution.status,
          message: resolution.status === 'budget_exceeded' ? '自动布局计算未完成，请重试' : '上 40% 空间不足，请移开手动元素后重试',
          conflicts: 'conflicts' in resolution ? resolution.conflicts ?? [] : [],
          candidatePayload: placesStickers ? layoutCandidatePayload ?? null : null,
        }, { headers: BATCH_NO_STORE_HEADERS });
      }
      // resolvedInput 已由当前持久化配置和严格校验的候选组成；求解后不再经过普通保存的失效逻辑。
      const prepared = { ...resolvedInput, layoutResolution: resolution };
      edit = {
        type: 'set_packaging',
        config: prepared,
        ...(body.type === 'revalidate_packaging_layout' ? { layoutResolutionOnly: true } : {}),
        ...(placesStickers ? { stickerPlacement: isInitialRecovery ? 'initial' : 'replace' } : {}),
        expectedEditRevision: body.expectedEditRevision as number,
        expectedOutputVersionId: body.expectedOutputVersionId as string,
      };
    } else if (body.type === 'set_source_range') {
      edit = { type: 'set_source_range', clipId, sourceStartUs: body.sourceStartUs as number, sourceEndUs: body.sourceEndUs as number,
        expectedEditRevision: body.expectedEditRevision as number, expectedOutputVersionId: body.expectedOutputVersionId as string };
    } else if (body.type === 'move_clip') {
      if (!clipId || typeof body.startUs !== 'number' || !Number.isSafeInteger(body.startUs) || body.startUs < 0) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '移动片段需要有效的片段 ID 和时间位置' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: body.type, clipId, startUs: body.startUs };
    } else if (body.type === 'set_clip_playback_rate') {
      if (!clipId || typeof body.playbackRate !== 'number' || !Number.isFinite(body.playbackRate)) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '视频倍速需要片段 ID 和有效倍速' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: body.type, clipId, playbackRate: body.playbackRate };
    } else if (body.type === 'set_clip_framing') {
      if (!clipId || !body.framing || typeof body.framing !== 'object' || Array.isArray(body.framing)) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '画面调整需要片段 ID 和有效画面参数' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: body.type, clipId, framing: body.framing as CoverFraming };
    } else if (body.type === 'split_audio_clip' || body.type === 'delete_audio_clip') {
      if (!clipId || (body.track !== 'narration' && body.track !== 'bgm') || (body.type === 'split_audio_clip' && (typeof body.atUs !== 'number' || !Number.isSafeInteger(body.atUs)))) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '音频裁切需要有效音轨、片段 ID 和裁切位置' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = body.type === 'split_audio_clip'
        ? { type: body.type, track: body.track, clipId, atUs: body.atUs as number }
        : { type: body.type, track: body.track, clipId };
    } else if (body.type === 'trim_audio_clip') {
      if (!clipId || (body.track !== 'narration' && body.track !== 'bgm')
        || typeof body.sourceStartUs !== 'number' || !Number.isSafeInteger(body.sourceStartUs)
        || typeof body.sourceEndUs !== 'number' || !Number.isSafeInteger(body.sourceEndUs)) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '音频修剪需要有效音轨、片段 ID 和安全整数源区间' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = {
        type: 'trim_audio_clip',
        track: body.track,
        clipId,
        sourceStartUs: body.sourceStartUs,
        sourceEndUs: body.sourceEndUs,
        ...(typeof body.timelineStartUs === 'number' && Number.isSafeInteger(body.timelineStartUs) ? { timelineStartUs: body.timelineStartUs } : {}),
        ...(typeof body.timelineEndUs === 'number' && Number.isSafeInteger(body.timelineEndUs) ? { timelineEndUs: body.timelineEndUs } : {}),
      };
    } else if (body.type === 'move_audio_clip') {
      if (!clipId || (body.track !== 'narration' && body.track !== 'bgm')
        || typeof body.timelineStartUs !== 'number' || !Number.isSafeInteger(body.timelineStartUs)) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '音频移动需要有效音轨、片段 ID 和安全整数目标时间' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = {
        type: 'move_audio_clip',
        track: body.track,
        clipId,
        timelineStartUs: body.timelineStartUs,
      };
    } else if (body.type === 'trim' || body.type === 'trim_variable') {
      if (!clipId) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '片段编辑需要 clipId',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (
        typeof body.sourceStartUs !== 'number' || !Number.isSafeInteger(body.sourceStartUs)
        || typeof body.sourceEndUs !== 'number' || !Number.isSafeInteger(body.sourceEndUs)
      ) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '截取区间必须是安全整数(微秒)',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: body.type, clipId, sourceStartUs: body.sourceStartUs, sourceEndUs: body.sourceEndUs };
      if (edit.type === 'trim') {
        edit.expectedEditRevision = body.expectedEditRevision as number | undefined;
        edit.expectedOutputVersionId = body.expectedOutputVersionId as string | undefined;
      }
    } else if (body.type === 'replace') {
      const assetId = typeof body.assetId === 'string' ? body.assetId.trim() : '';
      if (!clipId || !assetId) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '替换编辑需要 clipId 与 assetId',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'replace', clipId, assetId };
    } else if (body.type === 'delete') {
      if (!clipId) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '删除编辑需要 clipId',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'delete', clipId };
    } else if (body.type === 'insert') {
      const assetId = typeof body.assetId === 'string' ? body.assetId.trim() : '';
      const afterClipId = typeof body.afterClipId === 'string'
        ? body.afterClipId.trim()
        : body.afterClipId === null
          ? null
          : undefined;
      if (!assetId || afterClipId === undefined || (afterClipId !== null && !afterClipId)) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '插入编辑需要 assetId 与 afterClipId(null 表示插到最前)',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (
        body.durationUs !== undefined
        && (typeof body.durationUs !== 'number' || !Number.isSafeInteger(body.durationUs) || body.durationUs <= 0)
      ) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '插入时长必须是正整数(微秒)',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'insert', assetId, afterClipId, ...(body.durationUs === undefined ? {} : { durationUs: body.durationUs }) };
    } else if (body.type === 'split') {
      if (!clipId || typeof body.offsetUs !== 'number' || !Number.isSafeInteger(body.offsetUs) || body.offsetUs < 0) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '分割编辑需要 clipId 与非负安全整数 offsetUs(微秒)',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'split', clipId, offsetUs: body.offsetUs };
    } else if (body.type === 'set_cover') {
      const assetId = typeof body.assetId === 'string' ? body.assetId.trim() : '';
      if (!assetId || typeof body.timeUs !== 'number' || !Number.isSafeInteger(body.timeUs) || body.timeUs < 0) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '封面编辑需要 assetId 与非负安全整数 timeUs(微秒)',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (body.framing !== undefined && body.framing !== null && (typeof body.framing !== 'object' || Array.isArray(body.framing))) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '封面构图参数无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (body.title !== undefined && (body.title === null || typeof body.title !== 'object' || Array.isArray(body.title))) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '封面标题参数无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (body.expectedCoverEditBasis !== undefined
        && (typeof body.expectedCoverEditBasis !== 'string' || !/^[0-9a-f]{64}$/u.test(body.expectedCoverEditBasis))) {
        throw new BatchDomainError('invalid_input', '封面编辑快照无效');
      }
      edit = {
        type: 'set_cover',
        assetId,
        timeUs: body.timeUs,
        expectedCoverEditBasis: body.expectedCoverEditBasis as string | undefined,
        ...(body.framing === undefined ? {} : { framing: body.framing as CoverFraming | null }),
        ...(body.title === undefined ? {} : { title: body.title }),
        expectedEditRevision: body.expectedEditRevision as number | undefined,
        expectedOutputVersionId: body.expectedOutputVersionId as string | undefined,
      };
      if (body.packaging !== undefined) {
        if (!body.packaging || typeof body.packaging !== 'object' || Array.isArray(body.packaging)) return NextResponse.json({ error: 'invalid_clip_edit', message: '封面包装配置无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
        const view = getBatchOutputArrangementView(getDb(), projectId, id, planId);
        const config = { ...body.packaging } as Record<string, unknown>;
        // 合并封面只保存草稿，沿用正片卖点；不能在应用封面时触发外部提取或改写时序。
        if (config.pointCues === undefined) config.pointCues = view.packaging?.pointCues ?? [];
        edit.packaging = await prepareBatchPackagingConfig(getDb(), projectId, view, config);
      }
    } else if (body.type === 'set_music_track') {
      const trackId = body.trackId === null
        ? null
        : typeof body.trackId === 'string' && body.trackId.trim()
          ? body.trackId.trim()
          : undefined;
      if (trackId === undefined) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: 'BGM 编辑需要有效 trackId，null 表示关闭音乐',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'set_music_track', trackId };
    } else if (body.type === 'set_music_params') {
      if (![body.gainDb, body.fadeInSec, body.fadeOutSec].every((value) => typeof value === 'number' && Number.isFinite(value))) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: 'BGM 参数必须是有限数字',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      const gainDb = body.gainDb as number;
      const fadeInSec = body.fadeInSec as number;
      const fadeOutSec = body.fadeOutSec as number;
      edit = {
        type: 'set_music_params',
        gainDb,
        fadeInSec,
        fadeOutSec,
      };
    } else if (body.type === 'set_music') {
      const trackId = body.trackId === null
        ? null
        : typeof body.trackId === 'string' && body.trackId.trim()
          ? body.trackId.trim()
          : undefined;
      if (trackId === undefined) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: 'BGM 编辑需要有效 trackId，null 表示关闭音乐',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (![body.gainDb, body.fadeInSec, body.fadeOutSec].every((value) => typeof value === 'number' && Number.isFinite(value))) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: 'BGM 参数必须是有限数字',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = {
        type: 'set_music',
        trackId,
        gainDb: body.gainDb as number,
        fadeInSec: body.fadeInSec as number,
        fadeOutSec: body.fadeOutSec as number,
      };
    } else if (body.type === 'set_narration_gain') {
      if (typeof body.gainDb !== 'number' || !Number.isFinite(body.gainDb)) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '口播音量必须是有限数字',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'set_narration_gain', gainDb: body.gainDb };
    } else if (body.type === 'set_subtitle_style') {
      if (body.style !== null && (typeof body.style !== 'object' || Array.isArray(body.style))) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '字幕样式参数无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'set_subtitle_style', style: body.style === null ? null : body.style as TextStyle };
    } else if (body.type === 'set_subtitle_cue_text') {
      const cueId = typeof body.cueId === 'string' ? body.cueId.trim() : '';
      if (!cueId || typeof body.text !== 'string') {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '字幕文字编辑需要 cueId 与 text',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'set_subtitle_cue_text', cueId, text: body.text };
    } else if (body.type === 'move_subtitle_cue' || body.type === 'trim_subtitle_cue') {
      const cueId = typeof body.cueId === 'string' ? body.cueId.trim() : '';
      if (!cueId || typeof body.startUs !== 'number' || !Number.isSafeInteger(body.startUs)
        || typeof body.endUs !== 'number' || !Number.isSafeInteger(body.endUs)
        || body.startUs < 0 || body.endUs <= body.startUs) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '字幕编辑需要有效 cueId、startUs 与 endUs',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: body.type, cueId, startUs: body.startUs, endUs: body.endUs };
    } else if (body.type === 'split_subtitle_cue') {
      const cueId = typeof body.cueId === 'string' ? body.cueId.trim() : '';
      if (!cueId || typeof body.splitUs !== 'number' || !Number.isSafeInteger(body.splitUs) || body.splitUs < 0) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '字幕分割需要有效 cueId 与 splitUs',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (body.leftText !== undefined && typeof body.leftText !== 'string') {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '字幕左侧文字无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      if (body.rightText !== undefined && typeof body.rightText !== 'string') {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '字幕右侧文字无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = {
        type: 'split_subtitle_cue',
        cueId,
        splitUs: body.splitUs,
        ...(body.leftText === undefined ? {} : { leftText: body.leftText }),
        ...(body.rightText === undefined ? {} : { rightText: body.rightText }),
      };
    } else if (body.type === 'delete_subtitle_cue') {
      const cueId = typeof body.cueId === 'string' ? body.cueId.trim() : '';
      if (!cueId) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '字幕删除需要 cueId' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit = { type: 'delete_subtitle_cue', cueId };
    } else if (body.type === 'restore_automatic_subtitles') {
      edit = { type: 'restore_automatic_subtitles' };
    } else if (body.type === 'restore_arrangement') {
      // 撤销/重做回放:整包恢复编辑前后快照;expectedEditRevision 用于冲突门禁。
      if (!body.snapshot || typeof body.snapshot !== 'object' || Array.isArray(body.snapshot)) {
        return NextResponse.json({
          error: 'invalid_clip_edit',
          message: '恢复快照无效',
        }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      const expectedEditRevision = typeof body.expectedEditRevision === 'number'
        && Number.isSafeInteger(body.expectedEditRevision) && body.expectedEditRevision >= 0
        ? body.expectedEditRevision
        : undefined;
      edit = {
        type: 'restore_arrangement',
        snapshot: body.snapshot,
        ...(expectedEditRevision === undefined ? {} : { expectedEditRevision }),
      };
    } else {
      return NextResponse.json({
        error: 'invalid_clip_edit',
        message: '编辑需要 type(trim/replace/trim_variable/delete/insert/split/set_cover/set_music_track/set_music_params/set_music/set_narration_gain/set_subtitle_style/set_subtitle_cue_text/move_subtitle_cue/trim_subtitle_cue/split_subtitle_cue/delete_subtitle_cue/restore_automatic_subtitles/split_audio_clip/delete_audio_clip/trim_audio_clip/move_audio_clip/move_clip/set_clip_playback_rate/set_clip_framing)',
      }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
    }

    const db = getDb();
    if (body.expectedOutputVersionId !== undefined) {
      if (typeof body.expectedOutputVersionId !== 'string' || !body.expectedOutputVersionId.trim()) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '成片版本无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit.expectedOutputVersionId = body.expectedOutputVersionId;
    }
    if (body.expectedEditRevision !== undefined) {
      if (typeof body.expectedEditRevision !== 'number' || !Number.isSafeInteger(body.expectedEditRevision) || body.expectedEditRevision < 0) {
        return NextResponse.json({ error: 'invalid_clip_edit', message: '成片修订无效' }, { status: 400, headers: BATCH_NO_STORE_HEADERS });
      }
      edit.expectedEditRevision = body.expectedEditRevision;
    }
    const result = await editBatchOutput(db, projectId, id, planId, edit);
    return NextResponse.json({ ...result,
      ...(placesStickers || body.type === 'revalidate_packaging_layout' || body.type === 'reextract_points_layout'
        ? { status: 'resolved', candidatePayload: placesStickers ? layoutCandidatePayload ?? null : null }
        : {}),
    }, { headers: BATCH_NO_STORE_HEADERS });
  } catch (error) {
    return batchRouteErrorResponse(error, 'batch_clip_edit_failed', '编辑成片片段失败');
  }
}
export const POST = withTeamRoute('/api/batch-production/batches/[id]/outputs/[planId]/clips', 'POST', __teamRoutePOST);
