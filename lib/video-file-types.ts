/** Client-safe video extension families shared by pages and server validators. */
export const VIDEO_FILE_EXTENSIONS = ['.mp4', '.mov', '.avi', '.webm'] as const;
export const MIXCUT_VIDEO_FILE_EXTENSIONS = [...VIDEO_FILE_EXTENSIONS, '.gif'] as const;

export const VIDEO_FILE_ACCEPT = [
  ...VIDEO_FILE_EXTENSIONS,
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/webm',
].join(',');

export const MIXCUT_VIDEO_FILE_ACCEPT = [
  ...MIXCUT_VIDEO_FILE_EXTENSIONS,
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/webm',
  'image/gif',
].join(',');
