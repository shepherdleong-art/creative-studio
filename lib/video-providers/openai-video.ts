import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import {
  isPrivateOrLocalHttpUrl,
  resolvePublicImageUrlWithSource,
} from '../local-image-url.ts';
import {
  getCosVideoCompressOptions,
  isCosMediaConfigured,
  tryUploadBufferToCosAndSign,
  tryUploadToCosAndSign,
} from '../cos-media.ts';
import { normalizeGatewayResultUrl, sanitizeGatewayMediaDiagnostic } from '../gateway-media-url.ts';
import { companyVideoCapsForModel, snapCompanyVideoSize, snapCompanyVideoAspectRatio } from '../company-gateway-size.ts';
import {
  assertCompanyTailFrameTransport,
  companyGatewayTailFrameCapability,
  uploadCompanyTailFrameImages,
} from '../company-gateway-tail-frame.ts';
import { shouldInjectCompanyKlingMultiShot } from '../video-multi-shot.ts';
import { videoDurationError } from '../video-duration.ts';
import { providerHttpError } from '../media-core/submission-evidence.ts';
import { prepareReferenceImageCopy } from '../media-core/image-byte-budget.ts';
import { companyNativeVideoModel } from '../company-gateway-video-models.ts';
import {
  QINIU_KLING_4_IMAGE_MAX_BYTES, QINIU_KLING_4_IMAGE_MIME_TYPES, QINIU_KLING_4_MODEL,
  qiniuKling4FirstFrameFields, qiniuKling4ReferenceFields, qiniuKling4VideoPrompt, validateQiniuKling4MiddleFrames,
} from '../company-qiniu-kling-4.ts';
import { validateVideoReferenceRequest, videoReferenceCapability } from '../video-reference-contract.ts';
import { createCompanySeedanceVideoAdapter } from './company-seedance-video.ts';
import { VideoReferenceMediaError } from './reference-media.ts';
import type { VideoProviderAdapter, SubmitVideoRequest, SubmitVideoResult, PollVideoResult } from './types';

async function uploadQiniuKling4Frame(filePath: string, label: string, aspectRatio?: string, signal?: AbortSignal): Promise<string> {
  try {
    signal?.throwIfAborted();
    const original = await readFile(filePath);
    const { format, hasAlpha } = await sharp(original).metadata();
    const originalMime = `image/${format}`;
    const allowedMime = aspectRatio === '3:4' ? QINIU_KLING_4_IMAGE_MIME_TYPES
      : [format === 'png' || hasAlpha ? 'image/png' : 'image/jpeg'];
    const copy = await prepareReferenceImageCopy(original, originalMime, allowedMime, QINIU_KLING_4_IMAGE_MAX_BYTES,
      aspectRatio === '3:4' ? aspectRatio : undefined, signal);
    signal?.throwIfAborted();
    const url = await tryUploadBufferToCosAndSign(copy?.bytes ?? original, copy?.mimeType ?? originalMime, { compress: false });
    signal?.throwIfAborted();
    if (url) return url;
  } catch {
    signal?.throwIfAborted();
  }
  throw new VideoReferenceMediaError(`可灵 4.0 ${label}准备或上传失败，请检查图片和 COS 配置后重试。`, 'reference_preparation_failed');
}

/**
 * OpenAI-style video API adapter (Sora 2 标准字段），适用于 New API 一类的
 * 统一中转网关：POST /v1/videos 提交、GET /v1/videos/<id> 轮询，
 * 完成后从 metadata.url 取成片地址。可灵、Seedance 等模型经网关转发时都走这个协议。
 */

type GatewayVideoResponse = {
  id: string;
  status?: string; // queued / processing / completed / failed
  progress?: number;
  metadata?: {
    url?: string;
  };
  output?: { url?: string };
  video?: { url?: string };
  result?: { video_url?: string; url?: string };
  video_url?: string;
  url?: string;
  error?: {
    code?: string;
    message?: string;
  };
};

// 产物 URL 的兼容结构（见《小林生影_AIGC模型调用文档》§4.2）：
// metadata.url / output.url / video.url / result.video_url / result.url / video_url / url
function extractVideoUrl(data: GatewayVideoResponse): string | undefined {
  return (
    data.metadata?.url ??
    data.output?.url ??
    data.video?.url ??
    data.result?.video_url ??
    data.result?.url ??
    data.video_url ??
    data.url ??
    undefined
  );
}

function normalizeGatewayStatus(raw: string | undefined): PollVideoResult['status'] {
  if (!raw) return 'unknown';
  switch (raw.toLowerCase()) {
    case 'queued': return 'pending';
    case 'initializing': return 'pending';
    case 'in_progress':
    case 'downloading':
    case 'uploading':
    case 'processing': return 'processing';
    case 'completed': return 'succeeded';
    case 'failed':
    case 'expired':
    case 'cancelled': return 'failed';
    default: return 'unknown';
  }
}

const SUBMIT_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 30_000;

function sanitizeGatewayRawResponse(value: unknown, apiKey: string): unknown {
  const serialized = JSON.stringify(value);
  if (!serialized) return null;
  return parseSanitizedGatewayResponse(serialized, apiKey);
}

function parseSanitizedGatewayResponse(value: string, apiKey: string): unknown {
  const sanitized = sanitizeGatewayMediaDiagnostic(value, apiKey);
  try {
    return JSON.parse(sanitized);
  } catch {
    return sanitized;
  }
}

/** 读首帧图宽高；文件缺失或无法解析时返回 null（调用方省略 size，由网关兜底） */
async function probeImageDimensions(imagePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const metadata = await sharp(imagePath).metadata();
    if (metadata.width && metadata.height) return { width: metadata.width, height: metadata.height };
    return null;
  } catch {
    return null;
  }
}

export const openaiVideoAdapter: VideoProviderAdapter = {
  async submitFinal(request, apiKey, baseUrl, signal) {
    return createCompanySeedanceVideoAdapter().submitFinal!(request, apiKey, baseUrl, signal);
  },
  tailFrameCapability(model) {
    return companyGatewayTailFrameCapability(model);
  },

  async submit(
    request: SubmitVideoRequest,
    apiKey: string,
    baseUrl: string,
    signal?: AbortSignal
  ): Promise<SubmitVideoResult> {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const url = `${cleanBase}/v1/videos`;
    const isQiniuKling = request.model === 'qiniuyun/kling-3.0';
    const isQiniuKling4 = request.model === QINIU_KLING_4_MODEL;
    const isCompanyKling25 = request.model === 'kling-2.5';
    const nativeModel = companyNativeVideoModel(request.model);
    const requiresCos = isQiniuKling || isQiniuKling4 || nativeModel !== null;
    const durationError = videoDurationError('openai-video', request.model, request.durationSec);
    if (durationError) throw new Error(durationError);
    let nativeAspectRatio: string | null = null;
    if (nativeModel?.explicitAspectRatios) {
      const dims = await probeImageDimensions(request.sourceImagePath);
      if (!dims) throw new Error('无法读取公司视频首帧尺寸，不能确定输出比例，任务未提交');
      nativeAspectRatio = snapCompanyVideoAspectRatio(dims.width, dims.height, {
        tiers: [], ratios: [...nativeModel.explicitAspectRatios],
      });
    }

    if (request.middleFrames?.length) {
      if (!isQiniuKling4) throw new Error('当前模型不支持中间帧');
      const issue = validateQiniuKling4MiddleFrames(request.middleFrames);
      if (issue) throw new Error(issue);
    }
    const hasTailImagePath = request.tailImagePath !== undefined;
    const hasTailMimeType = request.tailMimeType !== undefined;
    if (hasTailImagePath !== hasTailMimeType) {
      throw new Error('OpenAI-video tail frame requires tailImagePath and tailMimeType together');
    }
    const tailCapability = hasTailImagePath ? companyGatewayTailFrameCapability(request.model) : null;
    if (tailCapability && !tailCapability.supported) {
      throw new Error(`模型 ${request.model} 不支持首尾帧（不在公司网关尾帧已核验别名内），请移除尾帧图或更换模型`);
    }
    // 新公司渠道只经本机 LiteLLM + COS；单首帧也不得回退外部/本机图片 URL。
    if (requiresCos && !hasTailImagePath) await assertCompanyTailFrameTransport(cleanBase);

    // 网关的 images 字段映射到上游首帧/参考图。上游（腾讯等）只接受可访问的真实 URL。
    // 优先上传腾讯云 COS 返回 24h 预签名 URL（配置 CREATIVE_STUDIO_COS_* 时）；
    // 否则回退本机 HTTP URL——自动探测到的私网地址不可用时，要求用户显式配置公开地址。
    let imageRef: string | null = null;
    let tailImageRef: string | null = null;
    if (isQiniuKling4) {
      await assertCompanyTailFrameTransport(cleanBase);
      imageRef = await uploadQiniuKling4Frame(request.sourceImagePath, '首帧', request.aspectRatio, signal);
      if (request.tailImagePath) tailImageRef = await uploadQiniuKling4Frame(request.tailImagePath, '尾帧', request.aspectRatio, signal);
    } else if (hasTailImagePath) {
      // 公司尾帧（D9 硬门禁）：只允许本机回环 LiteLLM + COS 预签名 URL，
      // 首帧尾帧都走 COS，禁止回退本机/公网 URL；门禁或上传失败时不得发出 POST。
      await assertCompanyTailFrameTransport(cleanBase);
      [imageRef, tailImageRef] = await uploadCompanyTailFrameImages(
        request.sourceImagePath,
        request.tailImagePath!,
        request.tailMimeType,
      );
    } else if (isCosMediaConfigured()) {
      try {
        // 视频首帧默认 >4.8MB 才压缩（质量 95）：腾讯首帧限 10M、尾帧限 5M，
        // 阈值以下原样上传，不动视频生成起点画质。
        imageRef = await tryUploadToCosAndSign(
          request.sourceImagePath,
          undefined,
          getCosVideoCompressOptions(),
        );
      } catch (error) {
        if (requiresCos) throw new Error('公司视频首帧上传 COS 失败，任务未提交');
        console.warn('[cos-media] 首帧图上传 COS 失败，回退本机 URL：', error instanceof Error ? error.message : error);
      }
    }
    if (!imageRef) {
      if (requiresCos) throw new Error('公司视频首帧上传 COS 未返回可用地址，任务未提交');
      const imageResolution = resolvePublicImageUrlWithSource(request.sourceImagePath);
      if (
        !imageResolution
        || (imageResolution.source === 'network' && isPrivateOrLocalHttpUrl(imageResolution.url))
      ) {
        throw new Error(
          '视频首帧图片没有可供上游访问的公网 URL，请设置 CREATIVE_STUDIO_PUBLIC_BASE_URL 为网关可访问的地址，或配置 CREATIVE_STUDIO_COS_* 使用腾讯云 COS 中转后重试。',
        );
      }
      imageRef = imageResolution.url;
    }

    // 公司尾帧合同（2026-08-17 免费字段探测 + 真实任务双重验证）：
    // - 可灵（company-gateway-kling）：images 只放首帧，尾帧走腾讯原生
    //   LastFrameUrl；images[1] 会被下游当参考图且比例落回 16:9 默认值。
    // - 公司 Seedance（company-gateway-seedance）：images[1] 双图。
    //   2.0 fast 双图（2026-08-17 实测）：比例跟随图片、末帧收束正确。
    //   2.5 双图（2026-09-08 两条实测）：未进官网首尾帧模式——无 size
    //   时比例自选（3:4 图出 9:16 片）、落默认 720p；送 1080p size 后
    //   正常接受（无 400）、出 1248x1664 锁 3:4，末帧构图≈尾帧图
    //   （标注文字正确过渡），首帧仍重构——按「双参考图+提示词」处理。
    // seedance 单图行为（2026-09-08 四条真实任务首帧比对，2.0 fast 与
    // 2.5 相同）：上游按参考图模式生成——成片首帧是重构图，不锚定提交图；
    // 真人脸按参考图规则审核（InputImageSensitiveContentDetected）。
    const tailProtocol = tailImageRef ? tailCapability?.protocol : undefined;
    const body: Record<string, unknown> = {
      model: request.model,
      prompt: request.prompt || 'gentle camera movement, stable product detail',
      seconds: String(request.durationSec),
      images: tailProtocol === 'company-gateway-seedance' ? [imageRef, tailImageRef] : [imageRef],
    };
    if (isQiniuKling4) {
      const middleUrls: string[] = [];
      for (const frame of request.middleFrames ?? []) {
        middleUrls.push(await uploadQiniuKling4Frame(frame.path, '中间帧', request.aspectRatio, signal));
      }
      body.prompt = qiniuKling4VideoPrompt(String(body.prompt), request.aspectRatio, request.resolution);
      Object.assign(body, qiniuKling4FirstFrameFields(imageRef, request.durationSec, middleUrls, request.resolution));
    }
    if (nativeModel) {
      // Native roles avoid treating a second image as a reference. Pixel size is
      // deliberately omitted. Wan requires an explicit ratio derived from the frame.
      delete body.images;
      body.FileInfos = [
        { Type: 'Url', Category: 'Image', Url: imageRef, Usage: 'FirstFrame' },
        ...(tailImageRef ? [{ Type: 'Url', Category: 'Image', Url: tailImageRef, Usage: 'LastFrame' }] : []),
      ];
      body.OutputConfig = {
        Duration: request.durationSec, Resolution: nativeModel.resolution,
        ...(nativeAspectRatio ? { AspectRatio: nativeAspectRatio } : {}),
      };
    }
    if (tailProtocol === 'company-gateway-kling') {
      body.LastFrameUrl = tailImageRef;
    }
    if (tailProtocol === 'company-gateway-qiniuyun-kling') {
      body.end_image_url = tailImageRef;
    }
    if (isQiniuKling) {
      body.mode = 'pro';
      body.generate_audio = true;
      // 显式关闭需要保留 false；此渠道不使用与 prompt 互斥的 multi_prompt。
      body.multi_shot = shouldInjectCompanyKlingMultiShot(request.model, request.multiShot);
    }

    // 公司网关可灵 3.0 智能分镜：只接受精确模型名，且显式 false 必须关闭。
    // 网关协议里 multi_shot 是 JSON boolean（原生直连接口是字符串 "true"）。
    if (shouldInjectCompanyKlingMultiShot(request.model, request.multiShot)) {
      body.multi_shot = true;
      body.shot_type = 'intelligence';
    }

    // 公司网关可灵要求 response_format=mp4，size 取文档白名单内的像素组合
    // （按首帧图比例吸附，档位偏好 1K）。首帧尺寸读不出来时省略 size。
    // response_format 只发给可灵：seedance 从未携带过该字段——2.5 的 1080p
    // 真实任务（2026-09-08）未携带即成功，未核验的字段不发送。
    // 例外：可灵首尾帧模式（LastFrameUrl）下网关忽略 size、落回 16:9 默认值，
    // 比例必须改走 OutputConfig.AspectRatio（2026-08-17 实测合同）；
    // 网关透传的字段按腾讯原名 PascalCase，aspect_ratio 等 snake_case 变体
    // 会被 400 UnknownParameter 拒绝，禁止再猜字段。
    const companyCaps = companyVideoCapsForModel(request.model);
    if (companyCaps) {
      if (request.model.toLowerCase().startsWith('kling')) {
        body.response_format = 'mp4';
      }
      const sourceDims = await probeImageDimensions(request.sourceImagePath);
      if (isQiniuKling && !sourceDims) throw new Error('无法读取七牛可灵首帧尺寸，不能确定 1080P 输出比例，任务未提交');
      if (tailProtocol === 'company-gateway-kling') {
        const requestedAspect = request.aspectRatio && companyCaps.ratios.includes(request.aspectRatio)
          ? request.aspectRatio
          : null;
        const aspectRatio = requestedAspect ?? (sourceDims
          ? snapCompanyVideoAspectRatio(sourceDims.width, sourceDims.height, companyCaps)
          : null);
        // Resolution 1080P 已经真实任务验证（2026-08-17）：不加时上游按默认档
        // 出 828x1108，加了出 1244x1660；末帧收束不受影响。
        // Duration 必须走 OutputConfig：网关 LastFrameUrl 分支不透传 seconds
        // （2026-08-18 实测落缺省 5s），而 OutputConfig 字段会原样透传给腾讯
        // （腾讯 Kling Duration 3-15，默认 5）；同日首尾帧真实任务验证
        // Duration=10 产出 10.042s 生效。
        // Kling 2.5 首尾帧要求 1080P；即使尺寸探测失败，也不能落回默认 720P。
        const outputConfig: Record<string, unknown> = { Duration: request.durationSec, Resolution: '1080P' };
        if (aspectRatio) {
          outputConfig.AspectRatio = aspectRatio;
        }
        body.OutputConfig = outputConfig;
      } else {
        const snappedSize = sourceDims
          ? snapCompanyVideoSize(
              sourceDims.width,
              sourceDims.height,
              companyCaps,
              request.resolution ?? null,
            )
          : null;
        if (snappedSize) body.size = snappedSize;
        if (isCompanyKling25) {
          // VOD 默认为 720P，不能只凭 size 假定是 1080P；单首帧也显式送原生参数。
          body.OutputConfig = { Resolution: '1080P', Duration: request.durationSec };
        }
      }
      // Seedance 单双图均按方舟像素表送 size：2.0 标准版 / 2.5 为 1080p，Fast 为 720p。
      // 2.5 双图实测未进官网首尾帧强校验（2026-09-08：不送 size 落 720p
      // 9:16 自选；送 1080p size 正常接受、锁 3:4 出 1248x1664），
      // 按参考图模式对待、与单图一样送 size。
      // 若日后网关补显式 role 使 2.5 触发真首尾帧，ratio 强校验
      // （仅 adaptive）可能让带 size 的任务创建前 400，届时需复查本分支。
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errorText = sanitizeGatewayMediaDiagnostic(await res.text(), apiKey);
        throw providerHttpError(res.status, `Video gateway submit error ${res.status}: ${errorText.slice(0, 500)}`);
      }

      const data = (await res.json()) as GatewayVideoResponse;

      return {
        providerTaskId: data.id,
        rawResponse: sanitizeGatewayRawResponse(data, apiKey),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  },

  async submitReference(request, apiKey, baseUrl, signal): Promise<SubmitVideoResult> {
    const capability = videoReferenceCapability('openai-video', request.model);
    if (!capability.supported) {
      throw new Error(`模型 ${request.model} 不支持全能参考`);
    }
    const problems = validateVideoReferenceRequest({
      providerType: 'openai-video',
      model: request.model,
      references: request.references.map((reference, index) => ({
        id: String(index + 1),
        kind: reference.kind,
        mimeType: reference.mimeType,
        byteSize: null,
        durationSec: reference.durationSec,
      })),
      durationSec: request.durationSec,
      aspectRatio: request.aspectRatio,
      resolution: request.resolution,
    });
    if (problems.length > 0) throw new Error(problems.join('；'));

    const nativeModel = companyNativeVideoModel(request.model);
    if (nativeModel && !request.aspectRatio) {
      throw new Error(`模型 ${request.model} 的全能参考必须显式指定输出比例，任务未提交`);
    }
    const cleanBase = baseUrl.replace(/\/$/, '');
    // URLs are delivered by the caller. The company gate still fails closed before POST;
    // this adapter never uploads reference media or falls back to a local URL.
    await assertCompanyTailFrameTransport(cleanBase);
    const isQiniuKling4 = request.model === QINIU_KLING_4_MODEL;
    if (!nativeModel && !isQiniuKling4) {
      return createCompanySeedanceVideoAdapter().submitReference!(request, apiKey, cleanBase, signal);
    }

    const referencePrompt = request.prompt || 'gentle camera movement, stable product detail';
    const body = {
      model: request.model,
      prompt: isQiniuKling4
        ? qiniuKling4VideoPrompt(referencePrompt, request.aspectRatio, request.resolution)
        : referencePrompt,
      ...(isQiniuKling4 ? qiniuKling4ReferenceFields(request.references, request.durationSec, request.aspectRatio ?? '16:9', request.resolution) : {
      seconds: String(request.durationSec),
      FileInfos: request.references.map((reference) => ({
        Type: 'Url',
        Category: reference.kind === 'image' ? 'Image' : reference.kind === 'video' ? 'Video' : 'Audio',
        Url: reference.url,
        Usage: 'Reference',
      })),
      OutputConfig: {
        Duration: request.durationSec,
        Resolution: request.resolution ?? capability.defaultResolution,
        AspectRatio: request.aspectRatio,
      },
      }),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(`${cleanBase}/v1/videos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errorText = sanitizeGatewayMediaDiagnostic(await res.text(), apiKey);
        throw providerHttpError(res.status, `Video gateway submit error ${res.status}: ${errorText.slice(0, 500)}`);
      }
      const data = (await res.json()) as GatewayVideoResponse;
      return {
        providerTaskId: data.id,
        rawResponse: sanitizeGatewayRawResponse(data, apiKey),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  },

  async poll(
    taskId: string,
    apiKey: string,
    baseUrl: string,
    signal?: AbortSignal
  ): Promise<PollVideoResult> {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const url = `${cleanBase}/v1/videos/${taskId}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });

      if (!res.ok) {
        const errorText = await res.text();
        const sanitizedErrorText = sanitizeGatewayMediaDiagnostic(errorText, apiKey);
        return {
          status: 'unknown',
          errorMessage: `Video gateway poll error ${res.status}: ${sanitizedErrorText.slice(0, 500)}`,
          rawResponse: parseSanitizedGatewayResponse(errorText, apiKey),
        };
      }

      const data = (await res.json()) as GatewayVideoResponse;
      const status = normalizeGatewayStatus(data.status);

      if (status === 'failed') {
        return {
          status,
          errorMessage: sanitizeGatewayMediaDiagnostic(data.error?.message || `Task ${data.status}`, apiKey),
          rawResponse: sanitizeGatewayRawResponse(data, apiKey),
        };
      }

      // 公司网关完成态常常不带产物 URL（文档 §5.3）：回退到 /content 端点下载。
      // 必须用提交时返回的原始任务 id 拼地址——轮询响应里的 id 可能丢失
      // model_id，LiteLLM 代理凭它会路由到错误的默认上游。
      const rawUrl = extractVideoUrl(data)
        ?? (status === 'succeeded' ? `${cleanBase}/v1/videos/${taskId}/content` : undefined);
      const videoUrl = normalizeGatewayResultUrl(rawUrl, cleanBase);
      return {
        status,
        videoUrl: status === 'succeeded' ? videoUrl : undefined,
        rawResponse: sanitizeGatewayRawResponse(data, apiKey),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  },
};
