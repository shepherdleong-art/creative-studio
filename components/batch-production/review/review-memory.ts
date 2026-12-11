import type { BatchOutputClipEditView } from '@/lib/batch-production/output-arrangement';
import type { BatchWorkspaceView } from '@/lib/batch-production/batch-workspace';
import type { InspectorTab, SelectionTarget, TimelineTool } from './types';

/** One currently selected batch, memory only. No DOM, media, blobs or history. */
interface ReviewSnapshot {
    key: string;
    revisions: Record<string, string>;
    arrangements: Record<string, BatchOutputClipEditView>;
    playheadSec: number;
    selectedPlanId: string | null;
    selection: SelectionTarget | null;
    eyeMap: Record<string, boolean>;
    inspectorTab: InspectorTab;
    tool: TimelineTool;
    snapEnabled: boolean;
    leftWidth: number | null;
    rightWidth: number | null;
    upperHeightPct: number;
    geometry: { viewportWidth: number; viewportHeight: number; workbenchSize: { width: number; height: number }; minimumTimelineHeight: number };
}

export class BatchReviewMemory {
  private snapshot: ReviewSnapshot | null = null;
  readonly batchId: string;
  constructor(batchId: string) { this.batchId = batchId; }
  read(key: string) { return this.snapshot?.key === key ? this.snapshot : null; }
  write(snapshot: ReviewSnapshot | null) { this.snapshot = snapshot; }
  clear() { this.snapshot = null; }
}

/**
 * 每张成片的详情修订。arrangementRevision 已覆盖安排内容、纯结构编辑和
 * 当前授权可见曲库；任务进度、选择集等不进入详情身份。
 */
export function batchReviewRevisions(workspace: BatchWorkspaceView): Record<string, string> {
  return Object.fromEntries(workspace.cards
    .filter(card => card.versionId)
    .map(card => [card.planId, card.arrangementRevision ?? '']));
}
