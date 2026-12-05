export const QINIU_KLING_4_MODEL = 'qiniuyun/kling-4.0';
export const QINIU_KLING_4_PROVIDER_ID = 'company-qiniuyun-kling-4-0';
export const QINIU_KLING_4_PROVIDER_NAME = '公司七牛可灵 4.0';
export const QINIU_KLING_4_RESOLUTIONS = ['720p', '1080p'] as const;
export const QINIU_KLING_4_DEFAULT_RESOLUTION = QINIU_KLING_4_RESOLUTIONS[0];
export const QINIU_KLING_4_PROJECT_RESOLUTION = '1080p';
export const QINIU_KLING_4_PORTRAIT = { width: 1242, height: 1656, resolution: QINIU_KLING_4_PROJECT_RESOLUTION } as const;
export const QINIU_KLING_4_MAX_MIDDLE_FRAMES = 8;
export const QINIU_KLING_4_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'] as const;
export const QINIU_KLING_4_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const QINIU_KLING_4_ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;
export const QINIU_KLING_4_CANVAS_ASPECT_RATIOS = [...QINIU_KLING_4_ASPECT_RATIOS, '4:3', '3:4', '21:9', 'adaptive'] as const;

export function supportsQiniuKling4Modes(providerType: string, model: string): boolean {
  return providerType === 'openai-video' && model === QINIU_KLING_4_MODEL;
}

export function kling4CanvasAspectRatio(mode: string, parameters: Readonly<Record<string, unknown>>) {
  if (mode === 'text-to-video') return parameters.textAspectRatio;
  return mode === 'reference-to-video' ? parameters.aspectRatio : parameters.frameAspectRatio;
}

/**
 * 七牛可灵 4.0 的 3:4 画幅统一锁定 1080p。
 * 界面能力只带 key，规划侧完整能力还带 modelAlias；两处共用这一条身份判定。
 */
export function qiniuKling4PortraitResolution(
  identity: { key?: string | null; modelAlias?: string | null },
  mode: string,
  parameters: Readonly<Record<string, unknown>>,
): string | null {
  const key = typeof identity.key === 'string' ? identity.key : '';
  const isQiniuKling4 = key === QINIU_KLING_4_PROVIDER_ID
    || key.startsWith(`${QINIU_KLING_4_PROVIDER_ID}:provider:`)
    || identity.modelAlias === QINIU_KLING_4_MODEL;
  return isQiniuKling4 && kling4CanvasAspectRatio(mode, parameters) === '3:4'
    ? QINIU_KLING_4_PORTRAIT.resolution
    : null;
}

/** Keep the creative prompt intact, including confirmed narration and prompts copied from the successful sample. */
export function qiniuKling4VideoPrompt(prompt: string, aspectRatio: unknown, resolution?: unknown): string {
  if (aspectRatio !== '3:4') return prompt;
  const composition = '【3:4 竖屏】按参考图的竖幅构图生成，全程保持 3:4 画幅。';
  const { width, height } = QINIU_KLING_4_PORTRAIT;
  const target = `目标画幅：${width}×${height} 像素，3:4 竖屏。`;
  const lines = prompt.split(/\r?\n/, 2);
  const content = lines[0] === composition ? prompt.slice(composition.length).replace(/^\r?\n/, '') : prompt;
  const prefix = [composition];
  if (resolution === QINIU_KLING_4_PORTRAIT.resolution && content.split(/\r?\n/, 1)[0] !== target) prefix.push(target);
  return [...prefix, content].join('\n');
}

export function validateQiniuKling4MiddleFrames(frames: readonly {
  id: string; kind: string; mimeType: string; byteSize: number;
}[]): string | null {
  if (frames.length < 1 || frames.length > QINIU_KLING_4_MAX_MIDDLE_FRAMES) {
    return `请添加 1–${QINIU_KLING_4_MAX_MIDDLE_FRAMES} 张中间帧`;
  }
  if (new Set(frames.map(frame => frame.id)).size !== frames.length) return '中间帧素材不能重复';
  if (frames.some(frame => frame.kind !== 'image'
    || !QINIU_KLING_4_IMAGE_MIME_TYPES.some(mime => mime === frame.mimeType)
    || !Number.isFinite(frame.byteSize) || frame.byteSize <= 0 || frame.byteSize > QINIU_KLING_4_IMAGE_MAX_BYTES)) {
    return '中间帧须为 10 MiB 以内的 PNG 或 JPEG 图片';
  }
  return null;
}

function qiniuKling4OutputFields(durationSec: number, requestedResolution?: string | null) {
  const resolution = QINIU_KLING_4_RESOLUTIONS.find(tier => tier === (requestedResolution ?? QINIU_KLING_4_DEFAULT_RESOLUTION));
  if (!resolution) throw new Error(`输出清晰度 ${requestedResolution} 不受支持`);
  return { seconds: String(durationSec), duration: durationSec, resolution };
}

export function qiniuKling4TextFields(durationSec: number, aspectRatio: string, resolution?: string) {
  return { ...qiniuKling4OutputFields(durationSec, resolution), aspect_ratio: aspectRatio };
}

export function qiniuKling4ReferenceFields(
  references: readonly { kind: 'image' | 'video' | 'audio'; url: string }[],
  durationSec: number,
  aspectRatio: string,
  resolution?: string | null,
) {
  const imageUrls = references.filter(reference => reference.kind === 'image').map(reference => reference.url);
  const videoUrls = references.filter(reference => reference.kind === 'video').map(reference => reference.url);
  return {
    ...qiniuKling4OutputFields(durationSec, resolution),
    // 网关从 3:4 参考图推断画幅，显式传 3:4 会被拒绝。
    aspect_ratio: aspectRatio === '3:4' ? 'adaptive' : aspectRatio,
    ...(imageUrls.length ? { image_urls: imageUrls } : {}),
    ...(videoUrls.length ? { video_urls: videoUrls } : {}),
  };
}

/** 七牛关键帧画幅随首帧。网关的 size 会触发显式比例校验，关键帧请求只携带 resolution。 */
export function qiniuKling4FirstFrameFields(
  firstFrameUrl: string,
  durationSec: number,
  middleFrameUrls: readonly string[] = [],
  resolution?: string | null,
) {
  return {
    ...qiniuKling4OutputFields(durationSec, resolution),
    images: [firstFrameUrl],
    start_image_url: firstFrameUrl,
    ...(middleFrameUrls.length ? { middle_image_urls: middleFrameUrls } : {}),
  };
}
