import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from './db.ts';
import { snapCompanyVideoAspectRatio } from './company-gateway-size.ts';
import { getGptImage2AspectRatio } from './gpt-image-2-size-presets.ts';
import { resolveTemplateOpeningCode } from './media-core/production-code-reader.ts';
import { getVideoProviderConfigState } from './video-auth.ts';
import { parseVideoDuration, videoDurationError } from './video-duration.ts';
import { normalizeVideoMultiShotForStorage } from './video-multi-shot.ts';
import { countVideoJobsForShot, planVideoJobDisplayName } from './video-output-filenames.ts';
import { validateVideoReferenceRequest, videoReferenceCapability, type VideoReferenceKind } from './video-reference-contract.ts';
import { validateVideoTailFrameAsset } from './video-tail-frame.ts';
import { readVideoSourceReference } from './video-source-reference.ts';
import {
  QINIU_KLING_4_ASPECT_RATIOS, QINIU_KLING_4_PROJECT_RESOLUTION,
  supportsQiniuKling4Modes,
} from './company-qiniu-kling-4.ts';
import { requireAccessContext } from './media-core/access-context.ts';
import {
  UNIFIED_KLING3_MODEL_KEY,
  UNIFIED_MEDIA_RULE_VERSION,
  isUnifiedKlingAnchorProvider,
  isUnifiedKlingChannelProvider,
} from './media-core/unified-media/catalog.ts';
import {
  freezeUnifiedKlingVideoRequest,
  unifiedKlingCompatibleChannels,
  UnifiedKlingRequestError,
  type FrozenUnifiedKlingVideoRequest,
} from './media-core/unified-media/video-requests.ts';
import { unifiedKlingProviderAvailability } from './media-core/unified-media/video-execution.ts';

export type VideoJobGenerationMode = 'image-to-video' | 'reference-to-video' | 'frames-to-video';

export interface VideoJobCreationItem {
  prompt: string;
  templateId: string | null;
  providerId: string;
  durationSec: number;
  tailImageId: string | null;
  multiShot: unknown;
  generationMode: VideoJobGenerationMode;
  referenceAssetIds: string[];
  aspectRatio: string | null;
  resolution: string | null;
  filmGenerationStage?: 'direct' | 'draft' | 'final-from-draft';
  filmDraftSourceJobId?: string;
}

export type VideoJobCreationItemParse =
  | { ok: true; item: VideoJobCreationItem }
  | { ok: false; error: string };

export function parseVideoJobCreationItem(value: unknown): VideoJobCreationItemParse {
  const body = (value ?? {}) as Record<string, unknown>;
  const generationMode = body.generationMode ?? 'image-to-video';
  if (generationMode !== 'image-to-video' && generationMode !== 'reference-to-video' && generationMode !== 'frames-to-video') {
    return { ok: false, error: '不支持该视频生成模式' };
  }
  const rawReferenceIds = body.referenceAssetIds ?? [];
  if (!Array.isArray(rawReferenceIds) || rawReferenceIds.some((id) => typeof id !== 'string' || !id.trim())) {
    return { ok: false, error: 'referenceAssetIds 必须是非空字符串数组' };
  }
  return {
    ok: true,
    item: {
      prompt: typeof body.prompt === 'string' ? body.prompt.trim() : '',
      templateId: typeof body.templateId === 'string' && body.templateId ? body.templateId : null,
      providerId: typeof body.providerId === 'string' ? body.providerId : '',
      durationSec: parseVideoDuration(body.durationSec),
      tailImageId: typeof body.tailImageId === 'string' && body.tailImageId.trim() ? body.tailImageId.trim() : null,
      multiShot: body.multiShot,
      generationMode,
      referenceAssetIds: rawReferenceIds.map((id) => id.trim()),
      aspectRatio: optionalString(body.aspectRatio),
      resolution: optionalString(body.resolution),
    },
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

interface VideoProviderRow {
  id: string;
  name: string;
  type: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  defaultModel: string;
  baseUrl: string;
  apiKey: string;
  accessKey: string;
  secretKey: string;
}

interface ReferenceAssetRow {
  id: string;
  kind: VideoReferenceKind;
  path: string;
  mimeType: string;
  byteSize: number;
  durationSec: number | null;
}

export type VideoJobCreationResult =
  | { ok: true; videoJobIds: string[] }
  | { ok: false; status: number; error: string };

export async function createVideoJobsForShot(input: {
  shotSetId: string;
  shotId: string;
  items: VideoJobCreationItem[];
  batch?: boolean;
  /** First frame frozen by a film workflow at confirmation or original submission. */
  frozenSourceImageId?: string;
  /** Checked under the same write lock as queue insertion. */
  replayJobIds?: () => string[] | undefined;
  onJobsCreated?: (ids: string[]) => void;
  db?: Database.Database;
}): Promise<VideoJobCreationResult> {
  const db = input.db ?? getDb();
  const access = requireAccessContext();
  const { shotSetId, shotId, items } = input;
  if (access.kind === 'team') access.assertAccess('shot_set', shotSetId, 'write');
  const itemError = (index: number, error: string) => input.batch ? `第 ${index + 1} 条运镜：${error}` : error;

  const shot = db.prepare(`SELECT id, latestGeneratedImageId, sourceImageId FROM shots WHERE id = ? AND shotSetId = ?`)
    .get(shotId, shotSetId) as { id: string; latestGeneratedImageId: string | null; sourceImageId: string } | undefined;
  if (!shot) return { ok: false, status: 404, error: 'Shot not found in this shot set' };

  const providerCache = new Map<string, VideoProviderRow & { model: string; unified: boolean }>();
  for (const providerId of [...new Set(items.map((item) => item.providerId))]) {
    const provider = db.prepare(`SELECT * FROM video_providers WHERE id = ? AND enabled = 1`).get(providerId) as VideoProviderRow | undefined;
    if (!provider) {
      return { ok: false, status: 400, error: input.batch ? `视频供应商 ${providerId} 未找到或已禁用` : 'Video provider not found or disabled' };
    }
    if ((process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE?.trim() || 'local') === 'server'
      && isUnifiedKlingChannelProvider(provider)) {
      return {
        ok: false,
        status: 400,
        error: '团队版新视频任务请选择统一模型“可灵 3.0”，不能直接指定真实通道。',
      };
    }
    if (isUnifiedKlingAnchorProvider(provider)) {
      if ((process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE?.trim() || 'local') !== 'server') {
        return {
          ok: false,
          status: 400,
          error: '统一可灵 3.0 仅在团队版可用。',
        };
      }
      const available = unifiedKlingProviderAvailability(db)
        .some((channel) => channel.identityValid && channel.configured);
      if (!available) {
        return {
          ok: false,
          status: 400,
          error: '可灵 3.0 当前没有已启用且凭据可用的七牛或腾讯通道。',
        };
      }
      providerCache.set(providerId, { ...provider, model: UNIFIED_KLING3_MODEL_KEY, unified: true });
      continue;
    }
    const config = getVideoProviderConfigState(provider);
    if (!config.configured) {
      return { ok: false, status: 400, error: `视频供应商 ${provider.name} 未配置完整：${config.missing.join(', ')}` };
    }
    providerCache.set(providerId, { ...provider, model: provider.defaultModel.trim(), unified: false });
  }
  for (const [index, item] of items.entries()) {
    const provider = providerCache.get(item.providerId)!;
    if (item.generationMode === 'frames-to-video') {
      return { ok: false, status: 400, error: itemError(index, '所选模型不支持多关键帧') };
    }
    const durationError = videoDurationError(provider.type, provider.model, item.durationSec);
    if (durationError) return { ok: false, status: 400, error: itemError(index, durationError) };
  }

  const shotSet = db.prepare(`
    SELECT ss.projectId, p.size FROM shot_sets ss JOIN projects p ON p.id = ss.projectId WHERE ss.id = ?
  `).get(shotSetId) as { projectId: string; size: string | null } | undefined;
  if (!shotSet) return { ok: false, status: 404, error: 'Shot set not found' };
  const sourceImageId = input.frozenSourceImageId ?? (shot.latestGeneratedImageId || shot.sourceImageId);
  if (input.frozenSourceImageId && !db.prepare('SELECT 1 FROM image_assets WHERE id=? AND projectId=?').get(sourceImageId, shotSet.projectId)) {
    return { ok: false, status: 400, error: '原片绑定的首帧不属于当前项目或已删除' };
  }
  if (access.kind === 'team') {
    access.assertAccess('shot', shotId, 'read');
    access.assertAccess('image', sourceImageId, 'read');
    for (const item of items) {
      if (item.tailImageId) access.assertAccess('image', item.tailImageId, 'read');
      if (item.templateId) access.assertAccess('video_prompt_template', item.templateId, 'read');
      for (const assetId of item.referenceAssetIds) access.assertAccess('video_reference_asset', assetId, 'read');
    }
  }
  let sourceReference: Awaited<ReturnType<typeof readVideoSourceReference>> | null = null;
  if (items.some((item) => item.generationMode === 'reference-to-video' && item.referenceAssetIds.length === 0)) {
    try { sourceReference = await readVideoSourceReference(db, sourceImageId, shotSet.projectId); }
    catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
  }

  let sourceDimensions: { width: number; height: number } | null = null;
  // 只有参考模式在未显式指定比例时才需要按分镜来源图吸附；
  // 读取失败不阻断创建，改用 16:9 或模型比例表首项兜底。
  if (items.some((item) => item.generationMode === 'reference-to-video' && !item.aspectRatio)) {
    const source = db.prepare(`
      SELECT originalWidth, originalHeight, originalPath, processedPath, path FROM image_assets WHERE id = ?
    `).get(sourceImageId) as {
      originalWidth: number | null;
      originalHeight: number | null;
      originalPath: string | null;
      processedPath: string | null;
      path: string;
    } | undefined;
    if (source?.originalWidth && source.originalWidth > 0 && source.originalHeight && source.originalHeight > 0) {
      sourceDimensions = { width: source.originalWidth, height: source.originalHeight };
    } else if (source) {
      try {
        const metadata = await sharp(source.originalPath || source.processedPath || source.path).metadata();
        if (metadata.width && metadata.height) sourceDimensions = { width: metadata.width, height: metadata.height };
      } catch {
        sourceDimensions = null;
      }
    }
  }

  const prepared = items.map((item, index) => {
    const provider = providerCache.get(item.providerId)!;
    if (provider.unified) {
      if (item.generationMode !== 'image-to-video') {
        return { error: itemError(index, '可灵 3.0 统一入口只开放图生视频（首帧＋可选尾帧）') };
      }
      let frozen: FrozenUnifiedKlingVideoRequest;
      try {
        const normalizedMultiShot = item.multiShot === 1 ? true
          : item.multiShot === 0 ? false
            : item.multiShot === null || item.multiShot === undefined ? null
              : item.multiShot;
        frozen = freezeUnifiedKlingVideoRequest({
          sourceImageId,
          tailImageId: item.tailImageId,
          referenceAssetIds: item.referenceAssetIds,
          prompt: item.prompt,
          durationSec: item.durationSec,
          generationMode: item.generationMode,
          multiShot: normalizedMultiShot,
          aspectRatio: item.aspectRatio,
          resolution: item.resolution,
        });
        const availableChannels = new Set(unifiedKlingProviderAvailability(db)
          .filter((channel) => channel.identityValid && channel.configured)
          .map((channel) => channel.channelKey));
        if (!unifiedKlingCompatibleChannels(frozen)
          .some((channel) => availableChannels.has(channel.channelKey))) {
          return {
            error: itemError(index, '当前已配置的可灵 3.0 通道不支持这组清晰度、比例和首尾帧要求'),
          };
        }
      } catch (error) {
        return {
          error: itemError(index, error instanceof UnifiedKlingRequestError
            ? error.message
            : error instanceof Error ? error.message : String(error)),
        };
      }
      const tail = validateVideoTailFrameAsset({
        db,
        tailImageId: frozen.tailImageId,
        projectId: shotSet.projectId,
        providerType: provider.type,
        model: frozen.unifiedModel,
      });
      if (!tail.ok) return { error: itemError(index, tail.error) };
      return {
        item,
        provider,
        aspectRatio: frozen.aspectRatio,
        resolution: frozen.resolution,
        frozen,
      };
    }
    const isKling4 = supportsQiniuKling4Modes(provider.type, provider.model);
    const projectThreeFour = isKling4 && getGptImage2AspectRatio(shotSet.size) === '3:4';
    if (isKling4 && item.resolution && item.resolution !== QINIU_KLING_4_PROJECT_RESOLUTION) {
      return { error: itemError(index, '普通项目的可灵 4.0 固定使用 1080p。') };
    }
    if (item.generationMode !== 'reference-to-video') {
      if (item.referenceAssetIds.length > 0) {
        return { error: itemError(index, '首尾帧模式不得携带全能参考素材') };
      }
      const resolution = isKling4 ? QINIU_KLING_4_PROJECT_RESOLUTION
        : item.filmGenerationStage ? item.resolution : null;
      return { item, provider,
        aspectRatio: item.filmGenerationStage ? item.aspectRatio : projectThreeFour ? '3:4' : null,
        resolution,
        frozen: null };
    }
    if (item.tailImageId) return { error: itemError(index, '全能参考模式不能携带尾帧图') };
    const capability = videoReferenceCapability(provider.type, provider.model);
    if (!capability.supported) return { error: itemError(index, `模型 ${provider.model} 不支持全能参考`) };
    const specificRatios = isKling4 ? QINIU_KLING_4_ASPECT_RATIOS : capability.aspectRatios.filter((ratio) => ratio !== 'adaptive');
    let aspectRatio: string | null = item.aspectRatio;
    if (aspectRatio) {
      if (!capability.aspectRatios.includes(aspectRatio)) {
        return { error: itemError(index, `输出比例 ${aspectRatio} 不受支持`) };
      }
    } else if (projectThreeFour || (isKling4 && sourceDimensions
      && getGptImage2AspectRatio(`${sourceDimensions.width}x${sourceDimensions.height}`) === '3:4')) {
      aspectRatio = '3:4';
    } else if (sourceDimensions) {
      aspectRatio = snapCompanyVideoAspectRatio(sourceDimensions.width, sourceDimensions.height, { tiers: [], ratios: [...specificRatios] });
    } else {
      // 来源图尺寸读不到时按 16:9 兜底（模型不支持则取比例表首项），绝不阻断创建。
      aspectRatio = capability.aspectRatios.includes('16:9') ? '16:9' : (specificRatios[0] ?? null);
    }
    if (!aspectRatio) return { error: itemError(index, '模型没有可用的非自适应输出比例') };
    const resolution = isKling4 ? QINIU_KLING_4_PROJECT_RESOLUTION : item.resolution ?? capability.defaultResolution;
    if (item.resolution && !capability.resolutions.includes(item.resolution)) {
      return { error: itemError(index, `输出清晰度 ${item.resolution} 不受支持`) };
    }
    return { item, provider, aspectRatio, resolution, frozen: null };
  });
  const preparationError = prepared.find((entry) => 'error' in entry);
  if (preparationError && 'error' in preparationError) return { ok: false, status: 400, error: preparationError.error! };

  const videoJobIds: string[] = [];
  const createResult = db.transaction(() => {
    const existing = input.replayJobIds?.();
    if (existing) return { ok: true as const, videoJobIds: existing };
    const referencesByItem: ReferenceAssetRow[][] = [];
    for (const [index, entry] of prepared.entries()) {
      if ('error' in entry) return { ok: false as const, error: entry.error! };
      const { item, provider, aspectRatio, resolution } = entry;
      if (item.generationMode !== 'reference-to-video') {
        const tail = validateVideoTailFrameAsset({
          db,
          tailImageId: item.tailImageId,
          projectId: shotSet.projectId,
          providerType: provider.type,
          model: provider.model,
        });
        if (!tail.ok) return { ok: false as const, error: tail.error };
        referencesByItem.push([]);
        continue;
      }
      if (new Set(item.referenceAssetIds).size !== item.referenceAssetIds.length) {
        return { ok: false as const, error: itemError(index, '素材不能重复') };
      }
      const references = item.referenceAssetIds.map((assetId) => {
        const asset = db.prepare(`
          SELECT id, kind, path, mimeType, byteSize, durationSec
          FROM video_reference_assets WHERE id = ? AND projectId = ?
        `).get(assetId, shotSet.projectId) as ReferenceAssetRow | undefined;
        if (!asset) throw new VideoReferenceCreationError(itemError(index, `参考素材 ${assetId} 不存在或不属于当前项目`));
        return asset;
      });
      const effectiveReferences = references.length ? references : [sourceReference!];
      const problems = validateVideoReferenceRequest({
        providerType: provider.type,
        model: provider.model,
        references: effectiveReferences,
        durationSec: item.durationSec,
        aspectRatio: aspectRatio ?? undefined,
        resolution: resolution ?? undefined,
      }, { deferImageByteLimit: references.length === 0 });
      if (problems.length > 0) return { ok: false as const, error: itemError(index, problems.join('；')) };
      referencesByItem.push(references);
    }

    const versionBase = countVideoJobsForShot(db, shotId);
    const createdAt = new Date().toISOString();
    const insertJob = db.prepare(`
      INSERT INTO video_jobs
        (id, projectId, shotSetId, shotId, sourceImageId, tailImageId, providerId, model, templateId, prompt,
         durationSec, generationMode, aspectRatio, resolution, multiShot, createdAt, displayName, openingCode,
         maxAttempts, unifiedModel, unifiedRuleVersion, unifiedRequestJson, filmGenerationStage, filmDraftSourceJobId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertReference = db.prepare(`INSERT INTO video_job_references (jobId, orderIndex, assetId) VALUES (?, ?, ?)`);
    for (const [index, entry] of prepared.entries()) {
      if ('error' in entry) continue;
      const { item, provider, aspectRatio, resolution, frozen } = entry;
      const videoJobId = uuidv4();
      const displayName = planVideoJobDisplayName(db, {
        shotId,
        sourceImageId,
        templateId: item.templateId,
        versionNumber: versionBase + index + 1,
      });
      // Unified Kling preserves an omitted storyboard flag as NULL. The company
      // adapter defaults that exact model on, while the frozen request must stay
      // byte-for-byte compatible with the business row on recovery.
      const storedMultiShot = provider.unified
        ? frozen?.multiShot === null || frozen?.multiShot === undefined
          ? null
          : frozen.multiShot ? 1 : 0
        : normalizeVideoMultiShotForStorage(provider.type, provider.model, item.multiShot);
      insertJob.run(
        videoJobId, shotSet.projectId, shotSetId, shotId, sourceImageId, item.tailImageId,
        item.providerId, provider.model, item.templateId, item.prompt, item.durationSec,
        item.generationMode, aspectRatio, resolution,
        storedMultiShot,
        createdAt, displayName, resolveTemplateOpeningCode(db, item.templateId),
        provider.unified ? 1 : 2,
        provider.unified ? UNIFIED_KLING3_MODEL_KEY : null,
        provider.unified ? UNIFIED_MEDIA_RULE_VERSION : null,
        provider.unified && frozen ? JSON.stringify(frozen) : null,
        item.filmGenerationStage ?? null,
        item.filmDraftSourceJobId ?? null,
      );
      for (const [orderIndex, asset] of referencesByItem[index].entries()) {
        insertReference.run(videoJobId, orderIndex, asset.id);
      }
      access.registerInheritedScope({
        resourceType: 'video_job', resourceId: videoJobId,
        parent: { resourceType: 'project', resourceId: shotSet.projectId },
      });
      access.registerTaskPrincipal({
        module: 'video', taskId: videoJobId,
        scope: { resourceType: 'project', resourceId: shotSet.projectId },
        creationSnapshot: {
          shotSetId, shotId, sourceImageId, model: provider.model,
          ...(provider.unified ? {
            unifiedModel: UNIFIED_KLING3_MODEL_KEY,
            unifiedRuleVersion: UNIFIED_MEDIA_RULE_VERSION,
            unifiedRequest: frozen,
          } : {}),
        },
      });
      videoJobIds.push(videoJobId);
    }
    input.onJobsCreated?.(videoJobIds);
    return { ok: true as const, videoJobIds };
  });
  try {
    const result = createResult.immediate();
    if (!result.ok) return { ok: false, status: 400, error: result.error };
    return { ok: true, videoJobIds: result.videoJobIds };
  } catch (error) {
    if (error instanceof VideoReferenceCreationError) return { ok: false, status: 400, error: error.message };
    throw error;
  }
}

class VideoReferenceCreationError extends Error {}
