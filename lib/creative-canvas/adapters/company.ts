import { providerErrorMessage } from '../../provider-error-message.ts';
import { videoDurationError } from '../../video-duration.ts';
/**
 * 公司执行器的画布适配器（技术约定 C6）。
 *
 * 与旧工作台共用同一批已验证原语（尺寸吸附、尾帧交付门禁、结果 URL 归一化、
 * 带鉴权下载），但按画布的统一请求重新表达：
 * - prepare 只做素材交付与输入校验，任何失败都在生成 POST 之前结束；
 * - submit 是可以精确计数的单次 POST，接收外部 AbortSignal；
 * - 公司自由创作按节点里显式写下的角色与提示词提交，**不自动叠加**旧场景工作流的
 *   「图1是底图、图2-N 是参考图」参考前缀（referenceGuidanceMode 恒为 none）。
 */

import sharp from 'sharp';
import type Database from 'better-sqlite3';
import { snapCompanyImageSize, companyImageCapsForModel, companyImageCellExecutable, companyVideoCapsForModel, snapCompanyVideoSize, snapCompanyVideoAspectRatio } from '../../company-gateway-size.ts';
import { QINIU_IMAGE_26_MODELS } from '../../company-qiniu-image-models.ts';
import {
  QINIU_KLING_4_IMAGE_MAX_BYTES, QINIU_KLING_4_IMAGE_MIME_TYPES, QINIU_KLING_4_MODEL,
  kling4CanvasAspectRatio, qiniuKling4FirstFrameFields, qiniuKling4ReferenceFields, qiniuKling4TextFields,
  qiniuKling4VideoPrompt, QINIU_KLING_4_PORTRAIT,
} from '../../company-qiniu-kling-4.ts';
import { assertCompanyTailFrameTransport } from '../../company-gateway-tail-frame.ts';
import { validateVideoReferenceRequest } from '../../video-reference-contract.ts';
import { companyNativeVideoModel } from '../../company-gateway-video-models.ts';
import { isLoopbackLiteLlmUrl } from '../../provider-execution-gate.ts';
import { downloadGatewayMedia, normalizeGatewayResultUrl } from '../../gateway-media-url.ts';
import { isAmbiguousSubmissionHttpStatus } from '../../media-core/submission-evidence.ts';
import { KLING3_TEXT_ASPECT_RATIOS } from '../../media-core/unified-media/video-requests.ts';
import { resolveGptImage2Size } from '../../gpt-image-2-size-presets.ts';
import { shouldInjectCompanyKlingMultiShot } from '../../video-multi-shot.ts';
import { findCanvasCapability, validateCapabilityInputs, type CanvasModelCapability } from '../capabilities.ts';
import {
  COMPANY_CANVAS_SEEDANCE_2_5_CAPABILITY,
  COMPANY_CANVAS_KLING_3_0_CAPABILITY,
  COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY,
  companyCanvasModelRequiresCos,
  companyCanvasSupportsTailFrame,
  companySeedanceResolutionOptions,
} from './company-capabilities.ts';
import { resolveCompanyCanvasRoute, type CanvasProviderRoute } from './company-providers.ts';
import { companyCanvasImageOutput } from './company-image-output.ts';
import { cropCanvasVideoToThreeFour } from './company-video-output.ts';
import { prepareCanvasDeliveryMedia, type CanvasMediaDeliverer } from './media-delivery.ts';
import {
  CanvasAdapterError,
  type CanvasDownloadOutcome,
  type CanvasPollOutcome,
  type CanvasResolvedInput,
  type CanvasSubmitOutcome,
  type CanvasTaskAdapter,
  type CanvasTaskContext,
} from './types.ts';

const SUBMIT_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 30_000;

interface GatewayVideoResponse {
  id?: string;
  status?: string;
  progress?: number;
  metadata?: { url?: string };
  output?: { url?: string };
  video?: { url?: string };
  result?: { video_url?: string; url?: string };
  video_url?: string;
  url?: string;
  error?: { code?: string; message?: string } | string;
}

function extractMediaUrl(data: GatewayVideoResponse): string | undefined {
  return data.metadata?.url
    ?? data.output?.url
    ?? data.video?.url
    ?? data.result?.video_url
    ?? data.result?.url
    ?? data.video_url
    ?? data.url
    ?? undefined;
}

function normalizeStatus(raw: string | undefined): CanvasPollOutcome['status'] {
  if (!raw) return 'pending';
  switch (raw.toLowerCase()) {
    case 'queued':
    case 'initializing':
    case 'pending':
      return 'pending';
    case 'in_progress':
    case 'downloading':
    case 'uploading':
    case 'processing':
    case 'running':
      return 'running';
    case 'completed':
    case 'succeeded':
    case 'success':
      return 'succeeded';
    case 'failed':
    case 'expired':
    case 'cancelled':
      return 'failed';
    default:
      return 'pending';
  }
}

async function probeImageDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const metadata = await sharp(filePath).metadata();
    return metadata.width && metadata.height ? { width: metadata.width, height: metadata.height } : null;
  } catch {
    return null;
  }
}

/** 没有底图时用请求比例构造吸附输入，避免文生视频被迫伪造首帧。 */
export function ratioToSnapDims(ratio: string | undefined): { width: number; height: number } | null {
  const match = /^(\d+):(\d+)$/.exec((ratio ?? '').trim());
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

export interface CompanyCanvasAdapterOptions {
  db: Database.Database;
  deliverer: CanvasMediaDeliverer;
  fetchImpl?: typeof fetch;
  submitTimeoutMs?: number;
  pollTimeoutMs?: number;
}

/**
 * 网关类执行器同时服务公司路由与外部（自建/第三方）OpenAI 风格网关：
 * 两者的提交协议一致，区别只在素材交付与公司专属参数（尺寸吸附、尾帧协议、渠道开关）。
 */
function findGatewayCapability(key: string): CanvasModelCapability {
  const capability = findCanvasCapability(key);
  if (!capability) {
    throw new CanvasAdapterError('prepare', `画布能力表里没有模型 ${key}，任务未提交。`, {
      code: 'capability_unavailable',
    });
  }
  if (capability.providerKind !== 'company') {
    // 外部供应商必须走 external 适配器；这里显式失败，避免用公司协议去发外部请求
    throw new CanvasAdapterError('prepare', `模型 ${key} 不是公司能力，应由外部适配器处理。`, {
      code: 'provider_kind_mismatch',
    });
  }
  return capability;
}

function isCompanyCapability(capability: CanvasModelCapability): boolean {
  return capability.providerKind === 'company';
}

function inputRuleFor(capability: CanvasModelCapability, input: CanvasResolvedInput, mode: CanvasTaskContext['generationMode']) {
  const kind = input.kind === 'text' ? 'text' : input.kind;
  const candidates = capability.inputs.filter((rule) => rule.kind === kind && (!rule.modes || rule.modes.includes(mode)));
  return candidates.find((rule) => rule.roles.includes(input.role)) ?? null;
}

function isFrameRole(role: string): boolean {
  return role === 'first-frame' || role === 'last-frame' || role === 'middle-frame';
}

function isKling3CanvasTextToVideo(capability: CanvasModelCapability, context: CanvasTaskContext): boolean {
  return context.generationMode === 'text-to-video'
    && (capability.modelAlias === COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY.modelAlias
      || capability.modelAlias === COMPANY_CANVAS_KLING_3_0_CAPABILITY.modelAlias);
}

/** Recheck frozen inputs before delivery and POST. */
function validateKlingCanvasInputs(capability: CanvasModelCapability, context: CanvasTaskContext): void {
  const parameters = { ...context.parameters };
  if (context.generationMode === 'text-to-video') {
    if (!context.prompt.trim()) {
      throw new CanvasAdapterError('prepare', '文生视频需要填写提示词。', { code: 'missing_prompt' });
    }
    // 读取旧腾讯任务冻结的 aspectRatio，新任务使用 textAspectRatio。
    if (capability.modelAlias === COMPANY_CANVAS_KLING_3_0_CAPABILITY.modelAlias && parameters.textAspectRatio === undefined) {
      delete parameters.aspectRatio;
    }
  }
  const problems = validateCapabilityInputs({
    capability, mode: context.generationMode, refs: context.inputs, parameters,
  }).map(problem => problem.message);
  if (context.generationMode === 'reference-to-video') {
    const references = context.inputs.flatMap(input => input.kind === 'text' ? [] : [{
      id: input.refId, kind: input.kind, mimeType: input.mimeType ?? '',
      byteSize: input.byteSize, durationSec: input.durationSec,
    }]);
    // 画布的 aspectRatio 已按能力表校验；共享校验复用主工作台的素材、时长及清晰度规则。
    problems.push(...validateVideoReferenceRequest({
      providerType: 'openai-video', model: QINIU_KLING_4_MODEL, references,
      durationSec: Number(context.parameters.durationSec ?? 5),
      resolution: typeof context.parameters.resolution === 'string' ? context.parameters.resolution : undefined,
    }, { deferImageByteLimit: true }));
  }
  if (problems.length) throw new CanvasAdapterError('prepare', problems.join('；'), { code: 'input_not_supported' });
}

async function nativeVideoOutputConfig(capability: CanvasModelCapability, context: CanvasTaskContext, route: CanvasProviderRoute) {
  const contract = companyNativeVideoModel(capability.modelAlias);
  if (!contract) return null;
  if (!isLoopbackLiteLlmUrl(route.baseUrl)) {
    throw new CanvasAdapterError('prepare', '公司供应商必须通过本机 LiteLLM 地址访问', { code: 'provider_route_invalid' });
  }
  const problems = validateCapabilityInputs({
    capability, mode: context.generationMode, refs: context.inputs,
    parameters: context.parameters,
  });
  if (problems.length) {
    throw new CanvasAdapterError('prepare', problems.map((problem) => problem.message).join('；'), { code: 'invalid_native_video_input' });
  }
  const output: Record<string, string | number> = {
    Duration: Number(context.parameters.durationSec ?? 5), Resolution: String(context.parameters.resolution ?? contract.resolution),
  };
  for (const kind of ['video', 'audio'] as const) {
    const refs = context.inputs.filter((input) => input.kind === kind);
    if (refs.some((input) => input.durationSec === null || !Number.isFinite(input.durationSec)
      || input.durationSec < contract.referenceMinDurationSec || input.durationSec > 15)) {
      throw new CanvasAdapterError('prepare', `参考${kind === 'video' ? '视频' : '音频'}每段需为 ${contract.referenceMinDurationSec}–15 秒。`, { code: 'invalid_reference_duration' });
    }
    const total = refs.reduce((sum, input) => sum + (input.durationSec ?? 0), 0);
    if (total > 15 || (capability.modelAlias === 'wan-3.0' && kind === 'video' && total + Number(output.Duration) > 30)) {
      throw new CanvasAdapterError('prepare', '参考音视频各自总长不能超过 15 秒；Wan 输入视频加输出不能超过 30 秒。', { code: 'invalid_reference_duration' });
    }
  }
  if (context.generationMode !== 'image-to-video') {
    output.AspectRatio = String(context.parameters.aspectRatio ?? '16:9');
  } else if (contract.explicitAspectRatios) {
    const first = context.inputs.find((input) => input.kind === 'image' && input.role === 'first-frame');
    const dims = first?.absolutePath ? await probeImageDimensions(first.absolutePath) : null;
    if (!dims) throw new CanvasAdapterError('prepare', '无法读取首帧尺寸，任务未提交。', { code: 'missing_output_ratio' });
    const ratio = snapCompanyVideoAspectRatio(dims.width, dims.height, { tiers: [], ratios: [...contract.explicitAspectRatios] });
    if (!ratio) throw new CanvasAdapterError('prepare', '无法确定首帧比例，任务未提交。', { code: 'missing_output_ratio' });
    output.AspectRatio = ratio;
  }
  return output;
}

export function createCompanyCanvasAdapter(options: CompanyCanvasAdapterOptions): CanvasTaskAdapter {
  const { db, deliverer } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const submitTimeoutMs = options.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS;
  const pollTimeoutMs = options.pollTimeoutMs ?? POLL_TIMEOUT_MS;

  const routeFor = (context: CanvasTaskContext): CanvasProviderRoute => resolveCompanyCanvasRoute(db, {
    providerIdentity: context.providerIdentity,
    modelAlias: context.modelAlias,
    mediaKind: context.mediaKind,
    expectedType: context.mediaKind === 'image' ? 'gateway-task-image' : 'openai-video',
    exactModel: true,
  });

  /** 组合外部停机信号与本地超时；任一触发都会中止请求。 */
  function composeSignal(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    // 已经中止的信号不会触发 abort 事件，必须显式判断，否则停机后仍会发出请求
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return {
      signal: controller.signal,
      dispose: () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      },
    };
  }

  return {
    kind: 'company',

    async prepare(context, signal) {
      const capability = findGatewayCapability(context.capabilityKey);
      const route = routeFor(context);
      const isKling4 = capability.modelAlias === QINIU_KLING_4_MODEL;
      if (isKling4 || isKling3CanvasTextToVideo(capability, context)) {
        validateKlingCanvasInputs(capability, context);
      }
      if (isKling4 && context.inputs.some(input => input.role === 'last-frame')) {
        await assertCompanyTailFrameTransport(route.baseUrl);
      }
      await nativeVideoOutputConfig(capability, context, route);
      if (capability.mediaKind === 'image' && companyImageCapsForModel(capability.modelAlias)) {
        const resolution = String(context.parameters.resolution ?? '2K');
        const ratio = String(context.parameters.aspectRatio ?? '1:1');
        if (!companyImageCellExecutable(capability.modelAlias, resolution, ratio)) {
          throw new CanvasAdapterError('prepare', `该图片通道不支持 ${resolution} + ${ratio}，任务未提交。`, {
            code: 'unsupported_image_combination',
          });
        }
      }

      const mediaInputs = context.inputs.filter((input) => input.kind !== 'text');
      // COS 强交付是公司渠道的红线；外部网关按自己的可达地址交付
      const requiresCos = isCompanyCapability(capability)
        && companyCanvasModelRequiresCos(capability.modelAlias);
      const preferCosOrigin = QINIU_IMAGE_26_MODELS.some(({ model }) => model === capability.modelAlias);
      const hasTailRole = mediaInputs.some((input) => input.role === 'last-frame');
      const isReferenceMode = context.generationMode === 'reference-to-video';
      const imageRatio = kling4CanvasAspectRatio(context.generationMode, context.parameters);
      const cropImages = isKling4 && typeof imageRatio === 'string' && imageRatio !== 'adaptive'
        && (!isReferenceMode || imageRatio === '3:4');

      for (const input of mediaInputs) {
        const rule = inputRuleFor(capability, input, context.generationMode);
        if (!rule) {
          throw new CanvasAdapterError(
            'prepare',
            `输入 @${input.refId} 的类型或用途不被 ${capability.displayName} 接受，任务未提交。`,
            { code: 'input_not_supported' },
          );
        }
        if (!input.absolutePath || !input.mimeType || input.byteSize === null) {
          throw new CanvasAdapterError(
            'prepare',
            `输入 @${input.refId} 的本地文件不可用，任务未提交。`,
            { code: 'input_file_missing' },
          );
        }
        // 尾帧必须走 COS（公司尾帧红线）；七牛渠道的所有素材都走 COS。
        const requireCos = requiresCos || (hasTailRole && isFrameRole(input.role));
        try {
          const prepared = await prepareCanvasDeliveryMedia({
            kind: input.kind as 'image' | 'video' | 'audio',
            absolutePath: input.absolutePath,
            mimeType: input.mimeType,
            byteSize: input.byteSize,
            durationSec: input.durationSec,
            role: input.role,
            requireCos,
            preferCosOrigin: preferCosOrigin && input.kind === 'image',
            isFrameImage: input.kind === 'image' && isFrameRole(input.role),
          }, {
            modelAlias: capability.modelAlias,
            ...(rule.mimeTypes ? { mimeTypes: rule.mimeTypes } : {}),
            ...(rule.maxBytes !== undefined ? { maxBytes: rule.maxBytes } : {}),
            ...(rule.maxDurationSec !== undefined ? { maxDurationSec: rule.maxDurationSec } : {}),
            ...(cropImages && input.kind === 'image' ? { cropToAspectRatio: imageRatio, maxBytes: QINIU_KLING_4_IMAGE_MAX_BYTES,
              outputImageMimeTypes: QINIU_KLING_4_IMAGE_MIME_TYPES } : {}),
          }, signal);
          try {
            input.deliveryRef = await deliverer.deliver(prepared.request, signal);
          } finally {
            await prepared.dispose();
          }
        } catch (error) {
          if (error instanceof CanvasAdapterError && error.stage === 'prepare') {
            throw new CanvasAdapterError('prepare', '输入 @' + input.refId + ' ' + error.message, {
              code: error.code,
            });
          }
          throw error;
        }
      }

      // 尾帧声明必须落在已核验的精确别名内，否则不许提交（公司渠道专属约束）
      if (isCompanyCapability(capability) && hasTailRole && !companyCanvasSupportsTailFrame(capability.modelAlias)) {
        throw new CanvasAdapterError(
          'prepare',
          `模型 ${capability.modelAlias} 未核验尾帧协议，请移除尾帧参考或更换模型，任务未提交。`,
          { code: 'tail_frame_unsupported' },
        );
      }
    },

    async submit(context, signal) {
      const capability = findGatewayCapability(context.capabilityKey);
      const route = routeFor(context);
      const nativeOutput = await nativeVideoOutputConfig(capability, context, route);
      const mediaInputs = context.inputs.filter((input) => input.kind !== 'text');
      const imageInputs = mediaInputs.filter((input) => input.kind === 'image');
      const imageRefs = imageInputs.map((input) => input.deliveryRef ?? '');
      const isQiniuKling4 = capability.modelAlias === QINIU_KLING_4_MODEL;
      const isKling3Text = isKling3CanvasTextToVideo(capability, context);
      if (isQiniuKling4 || isKling3Text) validateKlingCanvasInputs(capability, context);
      if ((nativeOutput || isQiniuKling4 ? mediaInputs : imageInputs).some((input) => !input.deliveryRef)) {
        throw new CanvasAdapterError('submit', '素材交付地址缺失，任务未提交。', { code: 'delivery_ref_missing' });
      }
      const lastFrameInput = imageInputs.find((input) => input.role === 'last-frame') ?? null;
      const lastFrameRef = lastFrameInput?.deliveryRef ?? null;
      // 可灵渠道尾帧走专用字段：尾帧不能同时留在 images 里（会被下游当参考图且比例落回默认值）
      const dedicatedTailField = lastFrameRef !== null
        && (lastFrameInput?.deliveryRef !== null)
        && (capability.modelAlias.startsWith('qiniuyun/kling') || capability.modelAlias === 'kling-3.0' || capability.modelAlias === 'kling-2.5');
      const bodyImageInputs = dedicatedTailField
        ? imageInputs.filter((input) => input !== lastFrameInput)
        : imageInputs;
      const bodyImageRefs = bodyImageInputs.map((input) => input.deliveryRef ?? '');

      const body: Record<string, unknown> = {
        model: capability.modelAlias,
        prompt: context.prompt || '保持产品主体，自然运镜',
      };

      const companyModel = true;
      if (capability.mediaKind === 'image') {
        const companyCaps = companyModel ? companyImageCapsForModel(capability.modelAlias) : null;
        const requestedResolution = String(context.parameters.resolution ?? '2K');
        const requestedRatio = String(context.parameters.aspectRatio ?? '1:1');
        const presetSize = resolveGptImage2Size(requestedRatio, requestedResolution.toLowerCase()) ;
        body.size = companyCaps ? snapCompanyImageSize(presetSize === 'auto' ? null : presetSize, companyCaps) : presetSize;
        // response_format 是公司渠道的约定（七牛 png / 其余 jpeg）；外部网关不替它决定
        if (companyModel) {
          body.response_format = capability.modelAlias.startsWith('qiniuyun/') ? 'png' : 'jpeg';
        }
        if (capability.modelAlias === 'nano-banana-3.0' || capability.modelAlias === 'nano-banana-3.1') {
          body.OutputConfig = { Resolution: requestedResolution, AspectRatio: requestedRatio };
        }
        // 无图输入时不发送 images：文生图不伪造占位底图
        if (bodyImageRefs.length > 0) body.images = bodyImageRefs;
      } else if (isQiniuKling4) {
        if (lastFrameInput) await assertCompanyTailFrameTransport(route.baseUrl);
        const durationSec = Number(context.parameters.durationSec ?? 5);
        const resolution = typeof context.parameters.resolution === 'string' ? context.parameters.resolution : undefined;
        body.prompt = qiniuKling4VideoPrompt(String(body.prompt), kling4CanvasAspectRatio(context.generationMode, context.parameters), resolution);
        if (context.generationMode === 'text-to-video') {
          Object.assign(body, qiniuKling4TextFields(durationSec, String(context.parameters.textAspectRatio ?? '16:9'), resolution));
        } else if (context.generationMode === 'reference-to-video') {
          const aspectRatio = String(context.parameters.aspectRatio ?? '16:9');
          Object.assign(body, qiniuKling4ReferenceFields(mediaInputs.flatMap(input => input.kind === 'text' ? [] : [{
            kind: input.kind, url: input.deliveryRef!,
          }]), durationSec, aspectRatio, resolution));
        } else {
          const firstFrame = imageInputs.find(input => input.role === 'first-frame')!;
          if (!firstFrame.absolutePath || !await probeImageDimensions(firstFrame.absolutePath)) {
            throw new CanvasAdapterError('prepare', '无法读取七牛可灵 4.0 首帧图片', { code: 'invalid_first_frame' });
          }
          const middleFrames = imageInputs.filter(input => input.role === 'middle-frame').map(input => input.deliveryRef!);
          Object.assign(body, qiniuKling4FirstFrameFields(firstFrame.deliveryRef!, durationSec, middleFrames, resolution));
          if (lastFrameRef) body.end_image_url = lastFrameRef;
        }
      } else {
        if (bodyImageRefs.length > 0) body.images = bodyImageRefs;
        body.seconds = String(context.parameters.durationSec ?? 5);
        if (nativeOutput) {
          delete body.images;
          const frames = ['first-frame', 'last-frame'].flatMap((role) => {
            const input = imageInputs.find((entry) => entry.role === role);
            return input ? [{ Type: 'Url', Category: 'Image', Url: input.deliveryRef,
              Usage: role === 'first-frame' ? 'FirstFrame' : 'LastFrame' }] : [];
          });
          if (context.generationMode === 'image-to-video') body.FileInfos = frames;
          else if (context.generationMode === 'reference-to-video') {
            body.FileInfos = mediaInputs.map((input) => ({ Type: 'Url',
              Category: input.kind === 'image' ? 'Image' : input.kind === 'video' ? 'Video' : 'Audio',
              Url: input.deliveryRef, Usage: 'Reference' }));
          }
          body.OutputConfig = nativeOutput;
        }

        const isQiniuKling = companyModel
          && capability.modelAlias === COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY.modelAlias;
        const isSeedance = companyModel && capability.modelAlias.startsWith('doubao-seedance');
        const companyCaps = companyModel ? companyVideoCapsForModel(capability.modelAlias) : null;
        const durationSec = Number(context.parameters.durationSec ?? 5);
        const durationProblem = videoDurationError('openai-video', capability.modelAlias, durationSec);
        if (durationProblem) throw new CanvasAdapterError('prepare', durationProblem, { code: 'invalid_duration' });
        const firstFrame = imageInputs[0];
        if (isSeedance) {
          const problem = videoDurationError('openai-video', capability.modelAlias, durationSec);
          if (problem) throw new CanvasAdapterError('prepare', problem, { code: 'invalid_duration' });
          const resolutions = companySeedanceResolutionOptions(capability.modelAlias);
          const legacyFastDefault = capability.modelAlias === 'doubao-seedance-2-0-fast-260128' && context.parameters.resolution === 'gateway-default';
          if (!legacyFastDefault && context.parameters.resolution !== undefined && !resolutions.includes(String(context.parameters.resolution))) throw new CanvasAdapterError('prepare', '公司渠道尚未验证该分辨率', { code: 'invalid_resolution' });
        }

        if (!Number.isInteger(durationSec)) {
          throw new CanvasAdapterError('submit', '视频时长必须是整数秒，任务未提交。', { code: 'invalid_duration' });
        }
        if (isQiniuKling && (durationSec < 3 || durationSec > 15)) {
          throw new CanvasAdapterError('submit', '七牛可灵 3.0 时长必须为 3–15 秒，任务未提交。', { code: 'invalid_duration' });
        }

        const sourceDims = firstFrame?.absolutePath
          ? await probeImageDimensions(firstFrame.absolutePath)
          : ratioToSnapDims(context.parameters.aspectRatio ? String(context.parameters.aspectRatio) : undefined);
        if (isQiniuKling && !sourceDims && !isKling3Text) {
          throw new CanvasAdapterError(
            'submit',
            '无法确定七牛可灵输出比例（既没有首帧尺寸，也没有显式比例），任务未提交。',
            { code: 'missing_output_ratio' },
          );
        }

        // 尾帧协议按精确别名分派（与 company-gateway-tail-frame 的 allowlist 一致）
        if (lastFrameRef) {
          if (isQiniuKling) {
            body.end_image_url = lastFrameRef;
          } else if (capability.modelAlias === 'kling-3.0' || capability.modelAlias === 'kling-2.5') {
            body.LastFrameUrl = lastFrameRef;
          } else if (isSeedance && capability.modelAlias !== COMPANY_CANVAS_SEEDANCE_2_5_CAPABILITY.modelAlias) {
            body.images = [imageRefs[0], lastFrameRef];
          }
          // Seedance 2.5：双图按参考图模式提交，不声明严格首尾帧锚定
        }

        if (isQiniuKling) {
          body.mode = 'pro';
          body.generate_audio = true;
          const multiShot = context.parameters.multiShot === true;
          body.multi_shot = multiShot;
          if (multiShot) body.shot_type = 'intelligence';
        } else if (capability.modelAlias === 'kling-3.0' || capability.modelAlias === 'kling-2.5') {
          body.response_format = 'mp4';
          if (context.parameters.multiShot === true && shouldInjectCompanyKlingMultiShot(
            capability.modelAlias,
            context.parameters.multiShot,
          )) {
            body.multi_shot = true;
            body.shot_type = 'intelligence';
          }
        }
        if (context.parameters.withAudio !== undefined) {
          body.generate_audio = context.parameters.withAudio === true;
        }

        if (isKling3Text) {
          const legacyRatio = String(context.parameters.aspectRatio ?? '');
          const aspectRatio = String(context.parameters.textAspectRatio
            ?? (KLING3_TEXT_ASPECT_RATIOS.includes(legacyRatio) ? legacyRatio : '16:9'));
          if (isQiniuKling) {
            body.aspect_ratio = aspectRatio;
            body.duration = body.seconds;
          } else {
            body.OutputConfig = {
              Duration: durationSec, AspectRatio: aspectRatio,
              Resolution: context.parameters.resolution === '4K' ? '4K' : '1080P',
            };
          }
        } else if (companyModel && companyCaps) {
          if ((lastFrameRef && capability.modelAlias === 'kling-3.0') || capability.modelAlias === 'kling-2.5') {
            // 腾讯可灵尾帧分支：网关忽略 size，比例与时长走 OutputConfig
            const outputConfig: Record<string, unknown> = { Duration: durationSec, Resolution: '1080P' };
            const snappedAspect = sourceDims && companyCaps
              ? snapCompanyVideoSize(
                  sourceDims.width,
                  sourceDims.height,
                  companyCaps,
                  typeof context.parameters.resolution === 'string'
                    ? context.parameters.resolution
                    : null,
                )
              : null;
            if (snappedAspect) outputConfig.Resolution = '1080P';
            if (context.parameters.aspectRatio) outputConfig.AspectRatio = String(context.parameters.aspectRatio);
            body.OutputConfig = outputConfig;
          } else if (sourceDims) {
            const snappedSize = snapCompanyVideoSize(
              sourceDims.width,
              sourceDims.height,
              companyCaps,
              typeof context.parameters.resolution === 'string'
                ? context.parameters.resolution
                : null,
            );
            if (snappedSize) body.size = snappedSize;
          }
        }
      }

      const composed = composeSignal(signal, submitTimeoutMs);
      try {
        const response = await fetchImpl(`${route.baseUrl}/v1/videos`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${route.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: composed.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          throw new CanvasAdapterError(
            'submit',
            `公司网关提交失败 ${response.status}：${providerErrorMessage(text, route.apiKey) ?? '供应商未提供具体原因'}`,
            {
              uncertain: isAmbiguousSubmissionHttpStatus(response.status),
              code: isAmbiguousSubmissionHttpStatus(response.status)
                ? 'gateway_submit_uncertain'
                : 'gateway_submit_rejected',
              httpStatus: response.status,
            },
          );
        }
        let parsed: GatewayVideoResponse;
        try {
          parsed = JSON.parse(text) as GatewayVideoResponse;
        } catch {
          throw new CanvasAdapterError('submit', '公司网关返回了非 JSON 响应，提交结果不明。', {
            uncertain: true,
            code: 'gateway_response_unparsable',
          });
        }
        const providerTaskId = parsed.id;
        if (!providerTaskId) {
          throw new CanvasAdapterError('submit', '公司网关没有返回任务 ID，提交结果不明。', {
            uncertain: true,
            code: 'gateway_task_id_missing',
          });
        }
        return { providerTaskId, raw: undefined } satisfies CanvasSubmitOutcome;
      } catch (error) {
        if (error instanceof CanvasAdapterError) throw error;
        // 网络中断／超时：请求可能已经送达，按待核查处理（保守保留名额、不自动重发）
        throw new CanvasAdapterError(
          'submit',
          `公司网关提交中断：${error instanceof Error ? error.message : String(error)}`,
          { uncertain: true, code: 'gateway_submit_uncertain' },
        );
      } finally {
        composed.dispose();
      }
    },

    async poll(context, signal) {
      const route = routeFor(context);
      const composed = composeSignal(signal, pollTimeoutMs);
      try {
        const response = await fetchImpl(`${route.baseUrl}/v1/videos/${context.providerTaskId}`, {
          headers: { Authorization: `Bearer ${route.apiKey}` },
          signal: composed.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          // 4xx 视为确定性失败（任务不存在／被拒）；5xx 与网络错误交给下一轮重试
          if (response.status >= 400 && response.status < 500
            && !isAmbiguousSubmissionHttpStatus(response.status)) {
            return {
              status: 'failed',
              code: 'gateway_task_query_rejected',
              message: `查询公司任务被拒绝（${response.status}）`,
            } satisfies CanvasPollOutcome;
          }
          throw new CanvasAdapterError('poll', `查询公司任务失败（${response.status}）`, {
            code: 'gateway_poll_failed',
            httpStatus: response.status,
          });
        }
        const parsed = JSON.parse(text) as GatewayVideoResponse;
        const status = normalizeStatus(parsed.status);
        if (status === 'failed') {
          return { status, code: 'gateway_task_failed', message: providerErrorMessage(parsed, route.apiKey) ?? '视频生成失败' };
        }
        return { status };
      } catch (error) {
        // 查询失败不改写远端身份：交给下一轮轮询重试
        throw new CanvasAdapterError(
          'poll',
          `查询公司任务失败：${error instanceof Error ? error.message : String(error)}`,
          { code: 'gateway_poll_failed' },
        );
      } finally {
        composed.dispose();
      }
    },

    async download(context, signal) {
      const route = routeFor(context);
      const query = await fetchImpl(`${route.baseUrl}/v1/videos/${context.providerTaskId}`, {
        headers: { Authorization: `Bearer ${route.apiKey}` },
      });
      const queryText = await query.text();
      let mediaUrl: string | undefined;
      if (query.ok) {
        const parsed = JSON.parse(queryText) as GatewayVideoResponse;
        mediaUrl = extractMediaUrl(parsed);
      }
      // 完成态常不带产物 URL：回退用提交时保存的原始任务 ID 拼 /content
      const resolved = normalizeGatewayResultUrl(
        mediaUrl ?? `${route.baseUrl}/v1/videos/${context.providerTaskId}/content`,
        route.baseUrl,
      );
      if (!resolved) {
        throw new CanvasAdapterError('download', '公司网关没有返回可下载的产物地址。', {
          code: 'gateway_result_url_missing',
        });
      }
      const downloaded = await downloadGatewayMedia(resolved, route.baseUrl, route.apiKey);
      if (!downloaded.ok) {
        throw new CanvasAdapterError(
          'download',
          `下载公司产物失败${downloaded.status ? `（${downloaded.status}）` : ''}：${downloaded.errorMessage}`,
          { code: 'gateway_download_failed' },
        );
      }
      if (context.mediaKind === 'image') return companyCanvasImageOutput(downloaded.buffer, context.modelAlias, context.parameters);
      const enforceThreeFour = context.modelAlias === QINIU_KLING_4_MODEL
        && kling4CanvasAspectRatio(context.generationMode, context.parameters) === '3:4';
      const target = context.parameters.resolution === QINIU_KLING_4_PORTRAIT.resolution ? QINIU_KLING_4_PORTRAIT : undefined;
      const cropMode = context.generationMode !== 'reference-to-video' || context.inputs.some(input => input.kind === 'image') ? 'rounding-only' : 'center-crop';
      return {
        bytes: enforceThreeFour && (target || context.generationMode === 'reference-to-video')
          ? await cropCanvasVideoToThreeFour(downloaded.buffer, context.task.id, signal, cropMode, target)
          : downloaded.buffer,
        mimeType: 'video/mp4',
      } satisfies CanvasDownloadOutcome;
    },
  };
}
