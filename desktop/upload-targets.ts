import path from 'node:path';

import type { RemoteUploadTarget, RemoteUploadTargetKind } from './bridge-types';

export const VIDEO_UPLOAD_EXTENSIONS = ['.mp4', '.mov', '.avi', '.webm'] as const;
export const MIXCUT_UPLOAD_EXTENSIONS = [...VIDEO_UPLOAD_EXTENSIONS, '.gif'] as const;
export const REMOTE_UPLOAD_TARGET_KINDS: readonly RemoteUploadTargetKind[] = [
  'project_image', 'batch_asset', 'canvas_asset', 'detail_page_source', 'mixcut_asset',
];

interface UploadTargetConfig {
  title: string;
  extensions: readonly string[] | null;
  filterName?: string;
}

const TARGET_CONFIGS: Record<RemoteUploadTargetKind, UploadTargetConfig> = {
  project_image: {
    title: '选择要上传到项目的图片',
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
    filterName: '图片',
  },
  detail_page_source: {
    title: '选择详情页素材图片',
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
    filterName: '图片',
  },
  batch_asset: {
    title: '选择要导入批量生产的视频',
    extensions: VIDEO_UPLOAD_EXTENSIONS,
    filterName: '视频',
  },
  mixcut_asset: {
    title: '选择要导入分镜组的视频',
    extensions: MIXCUT_UPLOAD_EXTENSIONS,
    filterName: '视频',
  },
  canvas_asset: {
    title: '选择要上传到创作画布的素材',
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a'],
    filterName: '素材',
  },
};

const SCOPE_BY_TARGET_KIND: Record<RemoteUploadTargetKind, string> = {
  project_image: 'project',
  batch_asset: 'project',
  canvas_asset: 'canvas',
  detail_page_source: 'project',
  mixcut_asset: 'shot_set',
};

export function normalizeUploadTarget(target: RemoteUploadTarget): {
  target: RemoteUploadTarget;
  config: UploadTargetConfig;
  kind: RemoteUploadTargetKind;
} {
  if (!target || typeof target.resourceType !== 'string' || !target.resourceType.trim()
    || typeof target.resourceId !== 'string' || !target.resourceId.trim()) {
    throw new Error('上传目标无效');
  }
  const kind = target.targetKind;
  if (typeof kind !== 'string' || !(REMOTE_UPLOAD_TARGET_KINDS as readonly string[]).includes(kind)) {
    throw new Error('上传目标类型无效');
  }
  if (target.resourceType !== SCOPE_BY_TARGET_KIND[kind as RemoteUploadTargetKind]) {
    throw new Error('上传目标范围无效');
  }
  if (target.role !== undefined && kind !== 'batch_asset') {
    throw new Error('只有批量素材可以设置开场或正片角色');
  }
  if (target.role !== undefined && target.role !== 'opening' && target.role !== 'body') {
    throw new Error('批量素材角色无效');
  }
  return {
    kind: kind as RemoteUploadTargetKind,
    config: TARGET_CONFIGS[kind as RemoteUploadTargetKind],
    target: {
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      targetKind: kind,
      ...(target.role ? { role: target.role } : {}),
    },
  };
}

export function uploadDialogOptions(target: RemoteUploadTarget): Electron.OpenDialogOptions {
  const { config } = normalizeUploadTarget(target);
  return {
    title: config.title,
    properties: ['openFile', 'multiSelections'],
    ...(config.extensions && config.filterName ? {
      filters: [{ name: config.filterName, extensions: config.extensions.map((extension) => extension.slice(1)) }],
    } : {}),
  };
}

export function assertUploadFilePath(filePath: string, target: RemoteUploadTarget): string {
  const { config } = normalizeUploadTarget(target);
  if (typeof filePath !== 'string' || !filePath || filePath.length > 32_768 || !path.isAbsolute(filePath)) {
    throw new Error('上传文件路径无效');
  }
  const extension = path.extname(filePath).toLowerCase();
  if (config.extensions && !config.extensions.includes(extension)) {
    throw new Error(`该上传目标不支持 ${extension || '无扩展名'} 文件`);
  }
  return path.resolve(filePath);
}
