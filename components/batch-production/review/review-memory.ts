import type { BatchOutputClipEditView } from '@/lib/batch-production/output-arrangement';
import type { BatchWorkspaceView } from '@/lib/batch-production/batch-workspace';
import type { InspectorTab, SelectionTarget, TimelineTool } from './types';

/** One currently selected batch, memory only. No DOM, media, blobs or history. */
interface ReviewSnapshot {
    key: string;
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
  constructor(readonly batchId: string) {}
  read(key: string) { return this.snapshot?.key === key ? this.snapshot : null; }
  write(snapshot: ReviewSnapshot | null) { this.snapshot = snapshot; }
  clear() { this.snapshot = null; }
}

export function batchReviewRevision(workspace: BatchWorkspaceView): string {
  return JSON.stringify([
    workspace.batch.currentVersionId, workspace.batch.controlState, workspace.exclusions,
    workspace.cards.map(card => [card.planId, card.versionId, card.arrangementRevision,
      card.narrationTask?.id, card.narrationTask?.status, card.sourceWarnings, card.sourceConflictAssetIds, card.sourceConflictGroups]),
  ]);
}
