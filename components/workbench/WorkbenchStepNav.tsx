'use client';

import { Segmented } from '@/components/ui/Appearance';
import { WORKBENCH_STEPS, type WorkbenchTabId } from '@/lib/project-progress';
import type { WorkbenchProgress } from '@/lib/project-progress-query';

export { WORKBENCH_STEPS };
export type { WorkbenchTabId };

const PROGRESS_KEY: Record<WorkbenchTabId, keyof WorkbenchProgress> = {
  scene: 'sceneRefs',
  storyboard: 'shotSets',
  script: 'scripts',
  video: 'videos',
  'final-edit': 'mixcuts',
};

const STEP_IDS = WORKBENCH_STEPS.map((step) => step.id);

export function parseWorkbenchTab(value: string | null | undefined): WorkbenchTabId {
  return STEP_IDS.includes(value as WorkbenchTabId) ? (value as WorkbenchTabId) : 'scene';
}

/** 步骤名：标签页标题与空状态文案都用它。 */
export function getWorkbenchStepLabel(id: WorkbenchTabId): string {
  return WORKBENCH_STEPS.find((step) => step.id === id)?.label ?? '';
}

/**
 * 工具栏里的五步分段按钮（02 号票的 `Segmented`，semantics="tabs"）。
 *
 * 08/09 不需要自己画切换器：页面把 `onChange` 接到 URL 即可，
 * 步骤内容组件只关心自己是不是 `active`。
 */
export function WorkbenchStepNav({
  active,
  onChange,
  onPrefetchStep,
  onPrepareStep,
  progress,
}: {
  active: WorkbenchTabId;
  onChange: (id: WorkbenchTabId) => void;
  onPrefetchStep?: (id: WorkbenchTabId) => void;
  onPrepareStep?: (id: WorkbenchTabId) => void;
  progress?: Partial<WorkbenchProgress>;
}) {
  return (
    <Segmented<WorkbenchTabId>
      value={active}
      onChange={onChange}
      onOptionPress={onPrepareStep}
      onOptionIntent={onPrefetchStep}
      label="项目工作台分区"
      options={WORKBENCH_STEPS.map((step) => {
        const count = progress?.[PROGRESS_KEY[step.id]] ?? 0;
        if (count <= 0) return { value: step.id, label: step.label };
        return {
          value: step.id,
          description: `当前数量 ${count}`,
          label: (
            <span className="inline-flex items-center gap-1">
              {step.label}
              <span aria-hidden="true" className="tnum rounded-pill bg-surface-hover px-1.5 text-label text-ink-secondary">{count}</span>
            </span>
          ),
        };
      })}
    />
  );
}
