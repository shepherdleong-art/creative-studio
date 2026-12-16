import type { BatchPackagingStickerSnapshot } from '../../../lib/batch-production/sticker-copy.ts';

export interface EditHistoryEntry {
  kind: 'edit';
  /** 纯截帧/构图回放只改封面，不能用历史包装覆盖稍后完成的首次贴纸。 */
  coverOnly?: { basis: string; revision: number };
  outputVersionId: string;
  currentEditRevision: number;
  planId: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

export interface StickerCopyHistoryEntry {
  kind: 'sticker-copy';
  targets: Array<{
    planId: string;
    outputVersionId: string;
    currentEditRevision: number;
    before: BatchPackagingStickerSnapshot;
    after: BatchPackagingStickerSnapshot;
  }>;
}

export type ReviewHistoryEntry = EditHistoryEntry | StickerCopyHistoryEntry;
export type LocalRevisionChange = {
  planId: string;
  outputVersionId: string;
  beforeEditRevision: number;
  afterEditRevision: number;
};

/** Only advance acknowledged local edits; polling and unmatched revisions never rebase history. */
export function advanceStickerCopyHistory(stack: ReviewHistoryEntry[], changes: readonly LocalRevisionChange[]): ReviewHistoryEntry[] {
  function advance<T extends { planId: string; outputVersionId: string; currentEditRevision: number }>(target: T): T {
    const change = changes.find((item) => item.planId === target.planId
      && item.outputVersionId === target.outputVersionId
      && item.beforeEditRevision === target.currentEditRevision
      && item.afterEditRevision === item.beforeEditRevision + 1);
    return change ? { ...target, currentEditRevision: change.afterEditRevision } : target;
  }
  return stack.map(entry => entry.kind === 'edit'
    ? advance(entry)
    : { ...entry, targets: entry.targets.map(advance) });
}
