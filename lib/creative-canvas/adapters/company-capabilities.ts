/**
 * 公司模型能力表（技术约定 C6）。
 *
 * 键是「供应商类型 + 路由身份 + 精确别名」；每一项都写明模式、输入组合、输出参数、
 * 取消能力与证据层级。**证据层级不能靠测试提升**：
 * - verified：完整画布真实公司链路样例支持；尺寸探测只证明对应参数组合；
 * - mapped：请求映射已完成并有本地请求捕获测试，画布真实验收待 P7；
 * - candidate：只有平台文档，公司转发未核对，界面不开放。
 *
 * 首版必需模型：七牛可灵 3.0（qiniuyun/kling-3.0）与公司 Seedance 2.5
 * （doubao-seedance-2-5-260628）。两者的字段合同来自既有真实案例，
 * 画布侧只做输入语义与请求映射，不重写已验证字段。
 */

import { companyImageCapsForModel, companyVideoCapsForModel } from '../../company-gateway-size.ts';
import { companyGatewayTailFrameCapability } from '../../company-gateway-tail-frame.ts';
import { videoDurationOptions } from '../../video-duration.ts';
import { companyNativeVideoModel } from '../../company-gateway-video-models.ts';
import {
  UNIFIED_IMAGE_ANCHOR_ID,
  UNIFIED_IMAGE_MODEL_KEY,
  UNIFIED_KLING3_ANCHOR_ID,
  UNIFIED_KLING3_DISPLAY_NAME,
  UNIFIED_KLING3_MODEL_KEY,
  UNIFIED_MEDIA_RULE_VERSION,
  unifiedImageAspectRatios,
} from '../../media-core/unified-media/catalog.ts';
import { KLING3_TEXT_ASPECT_RATIOS } from '../../media-core/unified-media/video-requests.ts';
import { UNIFIED_CANVAS_IMAGE2_CAPABILITY_KEY } from '../unified-image-key.ts';
import type { CanvasCapabilityParameter, CanvasModelCapability } from '../capabilities.ts';

/**
 * 图片模型（默认开放）：公司网关 image2-medium。
 *
 * 供应商是否可选由运行时配置决定；预置键保留给旧图和恢复。
 * 2026-11-12 参数实测只扩展精确 Medium 别名，不扩展其他 Image 2 质量档。
 */
export const COMPANY_CANVAS_IMAGE2_CAPABILITY: CanvasModelCapability = {
  key: 'company-image2-medium',
  displayName: '公司 image2-medium',
  providerKind: 'company',
  providerIdentity: 'company-gateway-image2-medium',
  modelAlias: 'image2-medium',
  mediaKind: 'image',
  modes: ['text-to-image', 'image-to-image'],
  inputs: [
    { kind: 'image', roles: ['subject', 'product', 'style', 'scene', 'reference'], min: 0, max: 6 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'aspectRatio', label: '比例', type: 'enum', options: companyImageCapsForModel('image2-medium')!.ratios, default: '1:1' },
    { key: 'resolution', label: '清晰度', type: 'enum', options: ['1K', '2K', '4K'], default: '2K' },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote:
    '尺寸组合按 2026-11-12 真实公司通道样例复验；9:16 三档、5:4/4:5 三档及长条比例 1K/2K 已出图。'
    + '三个长条比例的 4K 实返 2K，提交前拒绝；多图语义与完整画布链路仍按 mapped 验收。',
};

export { UNIFIED_CANVAS_IMAGE2_CAPABILITY_KEY } from '../unified-image-key.ts';

/**
 * 员工侧唯一 Image 2 选项。真实七牛/腾讯通道仍保留各自的精确能力键，
 * 由统一路由在提交前选择；这个能力只冻结完整业务合同。
 */
export const COMPANY_CANVAS_UNIFIED_IMAGE2_CAPABILITY: CanvasModelCapability = {
  key: UNIFIED_CANVAS_IMAGE2_CAPABILITY_KEY,
  displayName: 'Image 2',
  providerKind: 'company',
  providerIdentity: UNIFIED_IMAGE_ANCHOR_ID,
  modelAlias: UNIFIED_IMAGE_MODEL_KEY,
  mediaKind: 'image',
  modes: ['text-to-image', 'image-to-image'],
  inputs: [
    { kind: 'image', roles: ['subject', 'product', 'style', 'scene', 'reference'], min: 0, max: 6 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    {
      key: 'aspectRatio', label: '比例', type: 'enum',
      options: unifiedImageAspectRatios(), default: '1:1',
    },
    {
      key: 'resolution', label: '清晰度', type: 'enum',
      options: ['1K', '2K', '4K'], default: '2K',
    },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote:
    `统一 Image 2 只按完整参数组合选择精确七牛/腾讯通道；规则版本 ${UNIFIED_MEDIA_RULE_VERSION}。`
    + '尺寸与原生裁切沿用公司网关既有证据；真实双通道切换和失败计费仍需上游样本验证。',
};

export const UNIFIED_CANVAS_KLING3_CAPABILITY_KEY = 'unified-kling-3';

const kling3TextAspectRatio: CanvasCapabilityParameter = {
  key: 'textAspectRatio', label: '比例', type: 'enum',
  options: KLING3_TEXT_ASPECT_RATIOS, default: '16:9', modes: ['text-to-video'],
};

/** 员工侧唯一的可灵 3.0 选项，两个精确通道继续留在注册表供旧画布恢复。 */
export const COMPANY_CANVAS_UNIFIED_KLING3_CAPABILITY: CanvasModelCapability = {
  key: UNIFIED_CANVAS_KLING3_CAPABILITY_KEY,
  displayName: UNIFIED_KLING3_DISPLAY_NAME,
  providerKind: 'company',
  providerIdentity: UNIFIED_KLING3_ANCHOR_ID,
  modelAlias: UNIFIED_KLING3_MODEL_KEY,
  mediaKind: 'video',
  modes: ['image-to-video', 'text-to-video'],
  inputs: [
    { kind: 'image', roles: ['first-frame'], min: 1, max: 1, modes: ['image-to-video'] },
    { kind: 'image', roles: ['last-frame'], min: 0, max: 1, modes: ['image-to-video'] },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'durationSec', label: '时长（秒）', type: 'integer', min: 3, max: 15, default: 5 },
    {
      key: 'aspectRatio', label: '比例', type: 'enum',
      options: ['3:4', '4:3', '16:9', '9:16'], default: '3:4', modes: ['image-to-video'],
    },
    kling3TextAspectRatio,
    {
      key: 'resolution', label: '清晰度', type: 'enum',
      options: ['1K', '4K'], default: '1K',
    },
    { key: 'multiShot', label: '智能分镜', type: 'boolean', default: false },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote:
    `统一可灵 3.0 按生成模式和完整参数选择精确七牛/腾讯通道；规则版本 ${UNIFIED_MEDIA_RULE_VERSION}。`
    + '首尾帧、时长与智能分镜沿用已验证公司协议，真实双通道切换和失败计费仍需上游样本验证。',
};

/**
 * 七牛图片模型的预置身份；按运行时已启用、有地址和 Key 的供应商行注册。
 * 文生图尺寸样例与完整画布验收分开记录，不能据参数测试提升全部模式的证据层级。
 */
export const COMPANY_CANVAS_QINIUYUN_IMAGE_CAPABILITY: CanvasModelCapability = {
  key: 'company-qiniuyun-image-2',
  displayName: '公司七牛 GPT-Image-2 Medium',
  providerKind: 'company',
  providerIdentity: 'company-gateway-qiniuyun-gpt-image-2-medium',
  modelAlias: 'qiniuyun/gpt-image-2-medium',
  mediaKind: 'image',
  modes: ['text-to-image', 'image-to-image'],
  inputs: [
    // min=0：文生图不伪造占位底图；多参考按顺序进入 images。
    { kind: 'image', roles: ['subject', 'product', 'style', 'scene', 'reference'], min: 0, max: 6 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'aspectRatio', label: '比例', type: 'enum', options: ['1:1', '3:4', '4:3', '16:9', '9:16'], default: '1:1' },
    { key: 'resolution', label: '清晰度', type: 'enum', options: ['2K', '4K'], default: '2K' },
  ],
  cancellation: false,
  evidence: 'candidate',
  evidenceNote:
    '2026-11-12 复验七牛 4K 3:4 已直出 2160x2880；1K、3K 与额外比例仍失败或被拒绝。'
    + '按实际供应商配置注册；完整画布模式验收仍单列。',
};

/** 七牛可灵 3.0：首帧 images[0] + 尾帧 end_image_url；Pro 默认、音频开启、1K 名义尺寸。 */
export const COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY: CanvasModelCapability = {
  key: 'company-qiniuyun-kling-3-0',
  displayName: '公司七牛可灵 3.0',
  providerKind: 'company',
  providerIdentity: 'company-qiniuyun-kling-3-0',
  modelAlias: 'qiniuyun/kling-3.0',
  mediaKind: 'video',
  modes: ['text-to-video', 'image-to-video'],
  inputs: [
    { kind: 'image', roles: ['first-frame', 'last-frame', 'reference', 'subject'], min: 0, max: 2, modes: ['image-to-video'] },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'durationSec', label: '时长（秒）', type: 'integer', min: 3, max: 15, default: 5 },
    kling3TextAspectRatio,
    { key: 'multiShot', label: '智能分镜', type: 'boolean', default: false },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote:
    '首帧 images[0] + 尾帧 end_image_url、Pro 与 1K 名义 size、multi_shot 显式 false 来自 '
    + '2026-09-10 七牛 Kling v3 公司通道首尾帧验证；画布侧映射本轮由请求捕获验证，R05 待 P7。',
};

/** 公司 Seedance 2.5：双图按参考图模式，固定 1080p，不声明严格首尾帧锚定。 */
export const COMPANY_CANVAS_SEEDANCE_2_5_CAPABILITY: CanvasModelCapability = {
  key: 'company-seedance-2-5',
  displayName: '公司即梦 Seedance 2.5',
  providerKind: 'company',
  providerIdentity: 'company-seedance-2-5',
  modelAlias: 'doubao-seedance-2-5-260628',
  mediaKind: 'video',
  modes: ['text-to-video', 'image-to-video'],
  inputs: [
    // 双图是「参考图」，不是严格首尾帧：角色允许首/尾帧的意图表达，但不做像素锚定承诺。
    { kind: 'image', roles: ['first-frame', 'last-frame', 'reference', 'subject'], min: 0, max: 2 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'resolution', label: '分辨率（公司已验证档位）', type: 'enum', options: companySeedanceResolutionOptions('doubao-seedance-2-5-260628'), default: companySeedanceResolutionOptions('doubao-seedance-2-5-260628')[0] },
    { key: 'durationSec', label: '时长（秒）', type: 'integer', min: Math.min(...videoDurationOptions('openai-video', 'doubao-seedance-2-5-260628')), max: Math.max(...videoDurationOptions('openai-video', 'doubao-seedance-2-5-260628')), default: 5 },
    // 纯文本模式没有首帧可吸附，必须显式给比例才能确定输出像素
    { key: 'aspectRatio', label: '比例', type: 'enum', options: companyVideoCapsForModel('doubao-seedance-2-5-260628')!.ratios, default: '16:9' },
    { key: 'withAudio', label: '生成声音', type: 'boolean', default: false },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote:
    '1080p 像素表与「双图按参考图处理、首帧会重构」来自 2026-09-08 两条真实任务；'
    + '不声明严格首尾帧锚定。画布侧映射本轮由请求捕获验证，R06 待 P7。',
};

/** 公司 Seedance 2.0 Fast：保留既有合同（双图进真首尾帧、固定 720p、显式送 size）。 */
export const COMPANY_CANVAS_SEEDANCE_2_0_FAST_CAPABILITY: CanvasModelCapability = {
  key: 'company-seedance-2-0-fast',
  displayName: '公司即梦 Seedance 2.0 Fast',
  providerKind: 'company',
  providerIdentity: 'company-seedance-2-0-fast',
  modelAlias: 'doubao-seedance-2-0-fast-260128',
  mediaKind: 'video',
  modes: ['text-to-video', 'image-to-video'],
  inputs: [
    { kind: 'image', roles: ['first-frame', 'last-frame', 'reference', 'subject'], min: 0, max: 2 },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'resolution', label: '分辨率（公司已验证档位）', type: 'enum', options: companySeedanceResolutionOptions('doubao-seedance-2-0-fast-260128'), default: companySeedanceResolutionOptions('doubao-seedance-2-0-fast-260128')[0] },
    { key: 'durationSec', label: '时长（秒）', type: 'integer', min: Math.min(...videoDurationOptions('openai-video', 'doubao-seedance-2-0-fast-260128')), max: Math.max(...videoDurationOptions('openai-video', 'doubao-seedance-2-0-fast-260128')), default: 5 },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote: '沿用公司首尾帧合同；720p 像素表来自主项目 2026-09-21 单图实测，其他比例和双图由请求回归覆盖，画布链路仍待真实样本。',
};

/** 腾讯可灵 3.0：首帧 images[0] + 尾帧 LastFrameUrl，比例与时长走 OutputConfig。 */
export const COMPANY_CANVAS_KLING_3_0_CAPABILITY: CanvasModelCapability = {
  key: 'company-kling-3-0',
  displayName: '公司可灵 3.0（腾讯）',
  providerKind: 'company',
  providerIdentity: 'company-kling-3-0',
  modelAlias: 'kling-3.0',
  mediaKind: 'video',
  modes: ['text-to-video', 'image-to-video'],
  inputs: [
    { kind: 'image', roles: ['first-frame', 'last-frame', 'reference', 'subject'], min: 0, max: 2, modes: ['image-to-video'] },
    { kind: 'text', roles: ['reference'], min: 0, max: 1 },
  ],
  parameters: [
    { key: 'durationSec', label: '时长（秒）', type: 'integer', min: 3, max: 15, default: 5 },
    { key: 'aspectRatio', label: '比例', type: 'enum', options: ['3:4', '4:3', '16:9', '9:16'], default: '3:4', modes: ['image-to-video'] },
    kling3TextAspectRatio,
    { key: 'multiShot', label: '智能分镜', type: 'boolean', default: false },
  ],
  cancellation: false,
  evidence: 'mapped',
  evidenceNote: 'LastFrameUrl + OutputConfig 合同来自 2026-08-17／18 真实任务；画布侧映射本轮由请求捕获验证。',
};

/** Main workbench paid samples establish the wire contract; Canvas execution stays mapped. */
export const COMPANY_CANVAS_NATIVE_VIDEO_CAPABILITIES: ReadonlyArray<CanvasModelCapability> = (
  ['minimax-h3', 'wan-3.0'] as const
).map<CanvasModelCapability>((modelAlias) => {
  const contract = companyNativeVideoModel(modelAlias)!;
  const providerIdentity = modelAlias === 'minimax-h3' ? 'company-minimax-h3' : 'company-wan-3-0';
  return {
    key: `${providerIdentity}:tencent-file-infos-v1`,
    displayName: modelAlias === 'minimax-h3' ? '公司 MiniMax H3 · 2K' : '公司万相 Wan 3.0 · 1080p',
    providerKind: 'company', providerIdentity, modelAlias, mediaKind: 'video',
    modes: ['text-to-video', 'image-to-video', 'reference-to-video'],
    inputs: [
      { kind: 'image', roles: ['first-frame'], min: 1, max: 1, modes: ['image-to-video'] },
      { kind: 'image', roles: ['last-frame'], min: 0, max: 1, modes: ['image-to-video'] },
      { kind: 'image', roles: ['reference', 'subject', 'product', 'style', 'scene'], min: 0, max: contract.referenceImageCount,
        modes: ['reference-to-video'], mimeTypes: ['image/png', 'image/jpeg'], maxBytes: 10 * 1024 * 1024 },
      { kind: 'video', roles: ['reference', 'camera'], min: 0, max: contract.referenceMediaCount,
        modes: ['reference-to-video'], mimeTypes: ['video/mp4', 'video/quicktime'], maxBytes: contract.referenceVideoMaxBytes, maxDurationSec: 15 },
      { kind: 'audio', roles: ['audio'], min: 0, max: contract.referenceMediaCount,
        modes: ['reference-to-video'], mimeTypes: ['audio/mpeg', 'audio/wav', 'audio/x-wav'], maxBytes: 15 * 1024 * 1024, maxDurationSec: 15 },
      { kind: 'text', roles: ['reference'], min: 0, max: 1 },
    ],
    mediaInputMinimums: [{ modes: ['reference-to-video'], min: 1 }],
    parameters: [
      { key: 'durationSec', label: '时长（秒）', type: 'integer', min: contract.minDurationSec, max: contract.maxDurationSec, default: 5 },
      { key: 'resolution', label: '分辨率', type: 'enum', options: contract.resolutions, default: contract.resolution },
      { key: 'aspectRatio', label: '比例', type: 'enum', options: contract.aspectRatios, default: '16:9', modes: ['text-to-video', 'reference-to-video'] },
    ],
    modeLabels: { 'image-to-video': '图生视频（首尾帧）', 'reference-to-video': '参考生视频' },
    modeHints: {
      'text-to-video': '只填写提示词，并选择输出比例。',
      'image-to-video': '第一张图为首帧，第二张为可选尾帧；按参考列表排序，输出比例跟随首帧。',
      'reference-to-video': `最多 ${contract.referenceImageCount} 张图片、${contract.referenceMediaCount} 段视频、${contract.referenceMediaCount} 段音频；视频和音频各自总长不超过 15 秒。参考素材不锁定首尾帧。`,
    },
    cancellation: false, evidence: 'mapped',
    evidenceNote: '首尾帧合同已有 2026-10-28 公司通道付费样例；文生、参考生与清晰度选项按原厂及腾讯 FileInfos / OutputConfig 文档映射，未实测组合不作效果保证。',
  };
});

export const COMPANY_CANVAS_CAPABILITIES: ReadonlyArray<CanvasModelCapability> = [
  COMPANY_CANVAS_IMAGE2_CAPABILITY,
  COMPANY_CANVAS_UNIFIED_KLING3_CAPABILITY,
  COMPANY_CANVAS_QINIUYUN_KLING_CAPABILITY,
  COMPANY_CANVAS_SEEDANCE_2_5_CAPABILITY,
  COMPANY_CANVAS_SEEDANCE_2_0_FAST_CAPABILITY,
  COMPANY_CANVAS_KLING_3_0_CAPABILITY,
  ...COMPANY_CANVAS_NATIVE_VIDEO_CAPABILITIES,
];

/** Existing company route and billing evidence do not prove the Canvas creation contract. Not registered. */
export const COMPANY_CANVAS_SEEDANCE_2_0_CANDIDATE: CanvasModelCapability = {
  ...COMPANY_CANVAS_SEEDANCE_2_0_FAST_CAPABILITY,
  key: 'company-seedance-2-0', displayName: '公司即梦 Seedance 2.0（待验证）',
  providerIdentity: 'company-seedance-2-0', modelAlias: 'doubao-seedance-2-0-260128',
  evidence: 'candidate', evidenceNote: '公司路由和历史账单已存在；画布字段与输出档位待受控探测，尚未注册。',
};

/** 必须走 COS 预签名交付的公司模型（缺 COS 时 fail closed，不回退本机 URL）。 */
export function companyCanvasModelRequiresCos(modelAlias: string): boolean {
  return modelAlias.startsWith('qiniuyun/') || modelAlias === 'nano-banana-3.0' || modelAlias === 'nano-banana-3.1'
    || companyNativeVideoModel(modelAlias) !== null;
}

/** 公司尾帧协议按精确别名判定（与 company-gateway-tail-frame 的 allowlist 保持一致）。 */
export function companyCanvasSupportsTailFrame(modelAlias: string): boolean {
  return companyGatewayTailFrameCapability(modelAlias).supported;
}

/** A missing size contract remains visibly unknown, never a claimed 720p request. */
export function companySeedanceResolutionOptions(modelAlias: string): string[] {
  return companyVideoCapsForModel(modelAlias)?.tiers.map((tier) => tier.toLowerCase()) ?? ['gateway-default'];
}
