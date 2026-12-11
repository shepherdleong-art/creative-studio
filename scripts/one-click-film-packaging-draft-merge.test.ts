import assert from 'node:assert/strict';

import type { PackagingRecord } from '../lib/one-click-film/packaging.ts';
import { mergePackagingDraftChanges } from '../lib/one-click-film/packaging-draft-merge.ts';

const base = {
  id: 'packaging-1',
  entryCode: 'F01',
  status: 'pending',
  template: 'overlay-minimal',
  title: '测试成片',
  subtitleCues: [],
  pointCues: [],
  revision: 3,
  ready: false,
  reason: null,
  errorMessage: null,
  videoUrl: null,
  coverRelativePath: null,
  canExport: true,
  subtitlesPrepared: true,
  soundMode: 'native',
  options: {
    template: 'overlay-minimal',
    cover: true,
    subtitles: true,
    decoration: true,
    bgm: true,
    titleMode: 'auto',
    title: '测试成片',
    bgmVolume: 18,
    assetStickers: [],
  },
} satisfies PackagingRecord;

const pointA = { id: 'point-a', text: 'A', startSec: 1, endSec: 2 };
const pointB = { id: 'point-b', text: 'B', startSec: 3, endSec: 4 };
const pointC = { id: 'point-c', text: 'C', startSec: 5, endSec: 6 };
const stickerA = { id: 'sticker-a' } as NonNullable<PackagingRecord['options']['assetStickers']>[number];
const stickerB = { id: 'sticker-b' } as NonNullable<PackagingRecord['options']['assetStickers']>[number];

const previous: PackagingRecord = {
  ...base,
  pointCues: [pointA, pointB],
  options: { ...base.options, assetStickers: [stickerA, stickerB] },
};

// 连续删除时，第二次 onChange 可能仍以旧草稿为基准；三方合并必须只应用
// 本次删除，不能把第一次已删除的 A 重新带回。
const current: PackagingRecord = {
  ...previous,
  pointCues: [pointB],
  options: { ...previous.options, assetStickers: [stickerB] },
};
const staleNext: PackagingRecord = {
  ...previous,
  pointCues: [pointA],
  options: { ...previous.options, assetStickers: [stickerA] },
};
const merged = mergePackagingDraftChanges(current, previous, staleNext);
assert.deepEqual(merged.pointCues, [], '连续删除花字后不得恢复旧元素');
assert.deepEqual(merged.options.assetStickers, [], '连续删除贴纸后不得恢复旧元素');
assert.equal(merged.revision, staleNext.revision, '保存回包的 revision 必须采用服务端权威值');
assert.equal(merged.status, staleNext.status, '保存回包的状态必须采用服务端权威值');
assert.equal(merged.canExport, staleNext.canExport, '保存回包的导出资格必须采用服务端权威值');

// 新增与删除并发时，保留新增项并应用本次删除。
const withNewPoint: PackagingRecord = {
  ...current,
  pointCues: [pointB, pointC],
};
const mergedWithNew = mergePackagingDraftChanges(withNewPoint, previous, staleNext);
assert.deepEqual(mergedWithNew.pointCues.map((cue) => cue.id), ['point-c'], '新增花字保留，旧删除不复活');

// 同一 id 的文字修改仍以最新编辑为准。
const editedCurrent: PackagingRecord = {
  ...previous,
  pointCues: [{ ...pointA, text: '已编辑' }, pointB],
};
const editedNext: PackagingRecord = {
  ...previous,
  pointCues: [{ ...pointA, text: '最新编辑' }, pointB],
};
const edited = mergePackagingDraftChanges(editedCurrent, previous, editedNext);
assert.equal(edited.pointCues[0]?.text, '最新编辑');

console.log('one-click-film packaging draft merge tests passed');
