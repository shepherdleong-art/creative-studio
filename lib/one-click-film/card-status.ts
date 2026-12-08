import type { HdStatusSummary } from './hd.ts';

/**
 * 一键成片「审片与导出」卡片与工具栏的统一状态展示。
 * 纯函数模块，前后端与测试共用，避免卡片和编辑器各写一套判断。
 */

export type FilmStatusTone = 'ok' | 'warn' | 'fail' | 'run' | 'check' | 'idle';

export type FilmCardStage =
  | 'no_video'
  | 'pending_review'
  | 'pending_hd'
  | 'hd_running'
  | 'hd_failed'
  | 'hd_pending_review'
  | 'render_failed'
  | 'selected'
  | 'completed';

export type PackagingReviewStage = 'no_video' | 'pending_review' | 'pending_hd' | 'ready';

export interface FilmStatusBadgeInfo {
  stage: FilmCardStage;
  tone: FilmStatusTone;
  label: string;
  detail: string | null;
  active?: boolean;
}

export interface ResolveFilmCardStatusInput {
  hasPreview: boolean;
  selectedForExport?: boolean;
  exportedCount?: number;
  hdSummary?: HdStatusSummary | null;
  record?: {
    status: 'pending' | 'ready' | 'failed';
    ready: boolean;
    canExport: boolean;
    reason: string | null;
    reviewStage?: PackagingReviewStage;
  };
}

export function resolveFilmCardStatus(input: ResolveFilmCardStatusInput): FilmStatusBadgeInfo {
  const { hasPreview, selectedForExport = false, exportedCount = 0, hdSummary = null, record } = input;
  const stage = record?.reviewStage;

  if ((!hasPreview && !record) || stage === 'no_video' || (!record?.canExport && record?.reason === '还没有生成原片')) {
    return {
      stage: 'no_video',
      tone: 'idle',
      label: '暂无原片',
      detail: null,
    };
  }

  if (record && !record.canExport) {
    if (hdSummary?.active) {
      return {
        stage: 'hd_running',
        tone: hdSummary.tone,
        label: '转高清中',
        detail: hdSummary.detail,
        active: true,
      };
    }
    if (hdSummary?.tone === 'fail') {
      return {
        stage: 'hd_failed',
        tone: 'fail',
        label: '高清失败',
        detail: hdSummary.detail,
      };
    }
    if (hdSummary?.tone === 'ok') {
      return {
        stage: 'hd_pending_review',
        tone: 'check',
        label: '已高清待复核',
        detail: '高清已就绪，请进入复核确认',
      };
    }
    if (stage === 'pending_hd' || record.reason === '样片待转高清并复核') {
      return {
        stage: 'pending_hd',
        tone: 'run',
        label: '待高清化',
        detail: '审片已通过，待转 1080P 高清',
      };
    }
    return {
      stage: 'pending_review',
      tone: 'warn',
      label: '待复核',
      detail: '待审片复核',
    };
  }

  if (record?.status === 'failed') {
    return {
      stage: 'render_failed',
      tone: 'fail',
      label: '渲染失败',
      detail: null,
    };
  }

  if (record?.canExport) {
    if (selectedForExport) {
      return {
        stage: 'selected',
        tone: 'ok',
        label: '已选导出',
        detail: exportedCount > 0 ? `已完成 · 已导出 ${exportedCount} 次` : '已完成 · 已加入本次导出',
      };
    }
    return {
      stage: 'completed',
      tone: 'ok',
      label: '已完成',
      detail: exportedCount > 0
        ? `已导出 ${exportedCount} 次 · 可再次导出`
        : record.ready
          ? '已渲染 · 可选入导出'
          : '审片已完成 · 可选入导出',
    };
  }

  return {
    stage: 'pending_review',
    tone: 'warn',
    label: '待复核',
    detail: '待审片复核',
  };
}

export interface ResolveEditorStatusInput {
  approved: boolean;
  draft: boolean;
  hdApproved: boolean;
  hdVideoUrl: string | null;
  canExport: boolean;
  selectedForExport?: boolean;
  hdStatus?: HdStatusSummary | null;
}

export function resolveEditorFilmStatus(input: ResolveEditorStatusInput): FilmStatusBadgeInfo {
  if (!input.approved) {
    return {
      stage: 'pending_review',
      tone: 'warn',
      label: '待复核',
      detail: '请审看画面后点击「标记审片通过」',
    };
  }
  if (input.draft && !input.hdApproved) {
    if (input.hdStatus?.active) {
      return {
        stage: 'hd_running',
        tone: input.hdStatus.tone,
        label: '转高清中',
        detail: input.hdStatus.detail,
        active: true,
      };
    }
    if (input.hdStatus?.tone === 'fail') {
      return {
        stage: 'hd_failed',
        tone: 'fail',
        label: '高清失败',
        detail: input.hdStatus.detail,
      };
    }
    if (input.hdVideoUrl) {
      return {
        stage: 'hd_pending_review',
        tone: 'check',
        label: '已高清待复核',
        detail: '高清预览已就绪，请点击「确认高清通过」',
      };
    }
    return {
      stage: 'pending_hd',
      tone: 'run',
      label: '待高清化',
      detail: '审片已通过，请点击「一键高清」转 1080P',
    };
  }
  if (input.canExport) {
    if (input.selectedForExport) {
      return {
        stage: 'selected',
        tone: 'ok',
        label: '已选导出',
        detail: '已完成并选入本次导出',
      };
    }
    return {
      stage: 'completed',
      tone: 'ok',
      label: '已完成',
      detail: '审片已完成，可选入导出',
    };
  }
  return {
    stage: 'pending_review',
    tone: 'warn',
    label: '待复核',
    detail: null,
  };
}
