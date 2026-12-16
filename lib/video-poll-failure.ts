export const VIDEO_PROVIDER_FAILED = 'provider_failed';
export const VIDEO_PROVIDER_MEDIA_METADATA_FAILED = 'provider_failed_media_metadata';
export const VIDEO_MEDIA_METADATA_FAILURE_MARKER = 'get meta data failed';

export function videoPollFailureCode(message: string): string {
  return message.toLowerCase().includes(VIDEO_MEDIA_METADATA_FAILURE_MARKER)
    ? VIDEO_PROVIDER_MEDIA_METADATA_FAILED
    : VIDEO_PROVIDER_FAILED;
}

export function videoPollFailureMessage(code: string): string {
  return code === VIDEO_PROVIDER_MEDIA_METADATA_FAILED
    ? '上游已判定视频生成失败。上游报告媒体元数据读取失败。'
    : '上游已判定视频生成失败。';
}
