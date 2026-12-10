import type { PackagingOptions, PackagingRecord } from './packaging.ts';

function sameDraftValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeDraftRows<T extends { id: string }>(current: readonly T[], previous: readonly T[], next: readonly T[]): T[] {
  const previousById = new Map(previous.map((item) => [item.id, item]));
  const nextById = new Map(next.map((item) => [item.id, item]));
  const currentById = new Map(current.map((item) => [item.id, item]));
  const merged: T[] = [];
  for (const item of current) {
    const before = previousById.get(item.id);
    const after = nextById.get(item.id);
    if (!before) {
      // 当前草稿新增的行不能被旧基准的保存回包覆盖。
      merged.push(item);
      continue;
    }
    if (!after) continue;
    merged.push(sameDraftValue(after, before) ? item : after);
  }
  for (const item of next) {
    if (!previousById.has(item.id) && !currentById.has(item.id)) merged.push(item);
  }
  return merged;
}

/**
 * 保存回包的三方合并：current 是编辑器最新草稿，previous 是发起保存时的
 * 基准，next 是服务端/编辑器回包。连续删除时，旧基准里已被删掉的元素不能
 * 因第二次回包再次出现；新增和文字修改仍以最新意图为准。
 *
 * 本模块只能依赖类型，不能依赖 packaging.ts 的运行时导出，否则会把
 * better-sqlite3/fs 等仅服务端模块带进客户端组件包。
 */
export function mergePackagingDraftChanges(
  current: PackagingRecord,
  previous: PackagingRecord,
  next: PackagingRecord,
): PackagingRecord {
  const options = { ...current.options } as Record<string, unknown>;
  const optionKeys = new Set<keyof PackagingOptions>([
    ...Object.keys(previous.options) as Array<keyof PackagingOptions>,
    ...Object.keys(next.options) as Array<keyof PackagingOptions>,
  ]);
  for (const key of optionKeys) {
    const before = previous.options[key];
    const after = next.options[key];
    if (sameDraftValue(before, after)) continue;
    if (key === 'assetStickers' || key === 'stickers') {
      options[key] = mergeDraftRows(
        (current.options[key] ?? []) as Array<{ id: string }>,
        (before ?? []) as Array<{ id: string }>,
        (after ?? []) as Array<{ id: string }>,
      );
    } else {
      options[key] = after;
    }
  }
  return {
    // 服务端回包拥有 revision/status/canExport 等权威字段；本地只覆盖
    // 本次仍在草稿里的编辑，避免保存后继续用旧 revision 触发 409。
    ...next,
    title: next.title !== previous.title ? next.title : current.title,
    template: next.template !== previous.template ? next.template : current.template,
    subtitleCues: mergeDraftRows(current.subtitleCues, previous.subtitleCues, next.subtitleCues),
    pointCues: mergeDraftRows(current.pointCues, previous.pointCues, next.pointCues),
    coverFrameClamped: next.coverFrameClamped !== previous.coverFrameClamped
      ? next.coverFrameClamped
      : current.coverFrameClamped,
    options: options as unknown as PackagingOptions,
  };
}
