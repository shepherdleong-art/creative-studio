import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { planSubtitleCueSplit as sharedSubtitleSplit } from '../lib/media-core/subtitle-split.ts';
import { planSubtitleCueSplit as legacySubtitleSplit } from '../components/final-edit/subtitle-split.ts';
import { subtitleOverflowIds } from '../lib/media-core/subtitle-overflow.ts';
import {
  addPointCueAt,
  addSubtitleCueAt,
  createDraftHistory,
  deletePointCue,
  deleteSubtitleCue,
  mergeSubtitleWithNext,
  pushDraftHistory,
  redoDraft,
  splitPointCueAt,
  splitSubtitleCueAt,
  undoDraft,
  type PackagingDraftSnapshot,
} from '../lib/one-click-film/packaging-timeline-ops.ts';
import type { PackagingOptions, TextCue } from '../lib/one-click-film/packaging.ts';

const repo = path.resolve(import.meta.dirname, '..');
const fps = 24;

function cue(id: string, text: string, startSec: number, endSec: number): TextCue {
  return { id, text, startSec, endSec };
}

function options(): PackagingOptions {
  return {
    template: 'overlay-minimal',
    cover: true,
    subtitles: true,
    decoration: true,
    bgm: true,
    titleMode: 'auto',
    title: '',
    bgmVolume: 18,
  };
}

function snapshot(title: string): PackagingDraftSnapshot {
  return {
    title,
    template: 'overlay-minimal',
    options: options(),
    subtitleCues: [cue('sub-0', `${title}字幕`, 0, 2)],
    pointCues: [cue('point-0', `${title}花字`, 1, 3)],
    coverFrameClamped: false,
  };
}

// The old path and the new media-core path must stay behavior-identical.
const legacyCue = { id: 'legacy', text: '第一句 第二句', startUs: 0, endUs: 4_000_000 };
assert.deepEqual(
  legacySubtitleSplit({ cue: legacyCue, requestedSplitUs: 2_000_000, fps }),
  sharedSubtitleSplit({ cue: legacyCue, requestedSplitUs: 2_000_000, fps }),
  '旧字幕切分入口必须继续再导出 media-core 的同一行为',
);

const punctuationPlan = sharedSubtitleSplit({
  cue: { ...legacyCue, text: '第一句，第二句' },
  requestedSplitUs: 2_000_000,
  fps,
});
assert.deepEqual(punctuationPlan, {
  splitUs: 2_000_000,
  leftText: '第一句，',
  rightText: '第二句',
}, '没有硬空白时优先在中文标点处切分');

const subtitleSplit = splitSubtitleCueAt(
  [cue('sub-0', '第一句，第二句', 0, 4)],
  'sub-0',
  2,
  fps,
);
assert.equal(subtitleSplit.newId, 'sub-0-b');
assert.deepEqual(subtitleSplit.cues.map(({ id, text, startSec, endSec }) => ({ id, text, startSec, endSec })), [
  { id: 'sub-0', text: '第一句，', startSec: 0, endSec: 2 },
  { id: 'sub-0-b', text: '第二句', startSec: 2, endSec: 4 },
]);
assert.deepEqual(
  splitSubtitleCueAt([cue('sub-0', '甲乙', 0, 1 / fps)], 'sub-0', 0.5 / fps, fps).cues,
  [cue('sub-0', '甲乙', 0, 1 / fps)],
  '每侧不足一帧时不得切分',
);

const merged = mergeSubtitleWithNext([
  cue('sub-0', '第一句', 0, 2),
  cue('sub-1', '第二句', 2, 4),
  cue('sub-2', '第三句', 5, 6),
], 'sub-0');
assert.equal(merged.newId, 'sub-0');
assert.deepEqual(merged.cues, [
  cue('sub-0', '第一句 第二句', 0, 4),
  cue('sub-2', '第三句', 5, 6),
]);

const addedSubtitle = addSubtitleCueAt([
  cue('sub-0', '前一句', 0, 2),
  cue('sub-1', '后一句', 4, 6),
], 2.5, 3);
assert.equal(addedSubtitle.newId, 'sub-2');
assert.deepEqual(addedSubtitle.cues, [
  cue('sub-0', '前一句', 0, 2),
  cue('sub-2', '新字幕', 2.5, 4),
  cue('sub-1', '后一句', 4, 6),
], '新增字幕必须压缩到相邻字幕之前的空档');
assert.deepEqual(addSubtitleCueAt([cue('sub-0', '满档', 0, 6)], 2, 2).cues, [cue('sub-0', '满档', 0, 6)]);
assert.deepEqual(deleteSubtitleCue([
  cue('sub-0', '留下', 0, 2),
  cue('sub-1', '删除', 2, 4),
], 'sub-1'), [cue('sub-0', '留下', 0, 2)]);

assert.deepEqual(splitPointCueAt([cue('point-0', '新', 0, 2)], 'point-0', 1, fps).cues,
  [cue('point-0', '新', 0, 1), cue('point-0-b', '新', 1, 2)]);
const pointSplit = splitPointCueAt([cue('point-0', '稳固，承托', 1, 3)], 'point-0', 2, fps);
assert.equal(pointSplit.newId, 'point-0-b');
assert.deepEqual(pointSplit.cues, [
  cue('point-0', '稳固，', 1, 2),
  cue('point-0-b', '承托', 2, 3),
]);
const addedPoint = addPointCueAt([cue('point-0', '现有卖点', 0, 2)], 3, '新卖点');
assert.equal(addedPoint.newId, 'point-1');
assert.deepEqual(addedPoint.cues, [
  cue('point-0', '现有卖点', 0, 2),
  cue('point-1', '新卖点', 3, 5),
]);
assert.deepEqual(deletePointCue(addedPoint.cues, 'point-0'), [cue('point-1', '新卖点', 3, 5)]);

let history = createDraftHistory(snapshot('起点'), 50);
history = pushDraftHistory(history, snapshot('一步'), { now: 1_000 });
assert.equal(history.present.title, '一步');
history = undoDraft(history);
assert.equal(history.present.title, '起点');
history = redoDraft(history);
assert.equal(history.present.title, '一步');

history = pushDraftHistory(history, snapshot('拖动 A'), { now: 2_000, coalesceKey: 'drag:1' });
history = pushDraftHistory(history, snapshot('拖动 B'), { now: 2_100, coalesceKey: 'drag:1' });
assert.equal(history.past.at(-1)?.title, '一步', '同一拖动手势只保留开始前快照');
assert.equal(history.present.title, '拖动 B');

history = undoDraft(history);
assert.equal(history.present.title, '一步', '撤销拖动应一次回到拖动前');
history = redoDraft(history);
assert.equal(history.present.title, '拖动 B');

let bounded = createDraftHistory(snapshot('0'), 50);
for (let index = 1; index <= 60; index += 1) {
  bounded = pushDraftHistory(bounded, snapshot(String(index)), { now: 10_000 + index });
}
assert.equal(bounded.past.length, 50, '撤销栈最多保留 50 步');
for (let index = 0; index < 50; index += 1) bounded = undoDraft(bounded);
assert.equal(bounded.present.title, '10', '超过上限的最早状态应被丢弃');

assert.deepEqual(subtitleOverflowIds([
  { id: 'a', text: '短句' },
  { id: 'b', text: '超长句' },
], new Map([['a', 100], ['b', 240]]), 200), ['b'], '超长字幕只返回实际超出安全宽度的 cue');

const oneClickFilmDir = path.join(repo, 'lib', 'one-click-film');
const finalEditImports = fs.readdirSync(oneClickFilmDir, { recursive: true })
  .filter((name): name is string => typeof name === 'string' && name.endsWith('.ts'))
  .flatMap((name) => {
    const file = path.join(oneClickFilmDir, name);
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /from\s+['"][^'"]*final-edit/.test(line))
      .map((line) => `${name}: ${line}`);
  });
assert.deepEqual(finalEditImports, [], 'lib/one-click-film 不得导入 lib/final-edit');
const oneClickComponents = path.join(repo, 'components', 'one-click-film');
const finalEditComponentImports = fs.readdirSync(oneClickComponents, { recursive: true })
  .filter((name): name is string => typeof name === 'string' && name.endsWith('.tsx'))
  .flatMap((name) => {
    const file = path.join(oneClickComponents, name);
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)
      .filter((line) => /from\s+['"][^'"]*final-edit/.test(line))
      .map((line) => `${name}: ${line}`);
  });
assert.deepEqual(finalEditComponentImports, [], '一键成片组件不得反向依赖 final-edit');
assert.ok(fs.existsSync(path.join(repo, 'components', 'ui', 'BgmTrackOptions.tsx')), '通用 BGM 选项组应位于 components/ui');
for (const relative of [
  'components/mixcut/BgmCard.tsx',
  'components/batch-production/review/BatchReviewInspectorDock.tsx',
  'components/one-click-film/PackagingDraftEditor.tsx',
]) {
  assert.match(fs.readFileSync(path.join(repo, relative), 'utf8'), /@\/components\/ui\/BgmTrackOptions/, `${relative} 必须使用通用 BGM 控件`);
}

console.log('one-click-film timeline ops tests passed');
