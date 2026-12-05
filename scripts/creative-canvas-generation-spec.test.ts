import assert from 'node:assert/strict';
import {
  canvasDurationControl,
  canvasDurationSelection,
  canvasGenerationSpecSummary,
  canvasGenerationSubmitParameters,
  canvasSpecPopoverPosition,
} from '../lib/creative-canvas/generation-spec.ts';
import type { CanvasCapabilityParameter } from '../lib/creative-canvas/capabilities.ts';
import type { CanvasModelCapability } from '../lib/creative-canvas/capabilities.ts';
import {
  QINIU_KLING_4_MODEL,
  QINIU_KLING_4_PROVIDER_ID,
  qiniuKling4PortraitResolution,
} from '../lib/company-qiniu-kling-4.ts';

function durationParameter(overrides: Partial<CanvasCapabilityParameter>): CanvasCapabilityParameter {
  return { key: 'durationSec', label: '时长（秒）', type: 'integer', ...overrides };
}

assert.deepEqual(
  canvasDurationControl(durationParameter({ min: 3, max: 15, default: 5 }), 'image-to-video'),
  { kind: 'slider', min: 3, max: 15, valueType: 'integer' },
  '连续整数区间必须使用秒级滑块',
);

assert.deepEqual(
  canvasDurationControl(durationParameter({
    type: 'enum',
    options: Array.from({ length: 28 }, (_, index) => String(index + 3)),
    default: '5',
  }), 'reference-to-video'),
  { kind: 'slider', min: 3, max: 30, valueType: 'string' },
  '连续数字字符串枚举必须使用秒级滑块，写回仍保留字符串类型',
);

assert.deepEqual(
  canvasDurationControl(durationParameter({
    type: 'enum',
    options: ['5', '10'],
    default: '5',
  }), 'image-to-video'),
  {
    kind: 'options',
    options: [{ value: '5', label: '5 秒' }, { value: '10', label: '10 秒' }],
    valueType: 'string',
  },
  '只有 2–3 个离散档位时使用等宽分段按钮',
);

assert.deepEqual(
  canvasDurationControl(durationParameter({ modes: ['image-to-video'], min: 3, max: 15 }), 'video-edit'),
  { kind: 'hidden' },
  'video-edit 必须隐藏时长控件',
);

const integerDuration = durationParameter({ min: 4, max: 15, default: 5, specialValues: [-1] });
assert.deepEqual(canvasDurationControl(integerDuration, 'video-edit'), { kind: 'hidden' },
  '模型通用时长参数也不能在已锁定时长的编辑模式显示');
assert.deepEqual(
  canvasDurationSelection(integerDuration, 'image-to-video', -1),
  {
    control: { kind: 'slider', min: 4, max: 15, valueType: 'integer' },
    value: '5',
    submitValue: 5,
    seconds: 5,
  },
  '历史 -1 必须显示并提交整数模型的默认秒数',
);

const stringDuration = durationParameter({
  type: 'enum',
  options: Array.from({ length: 28 }, (_, index) => String(index + 3)),
  default: '5',
});
assert.deepEqual(
  canvasDurationSelection(stringDuration, 'reference-to-video', -1),
  {
    control: { kind: 'slider', min: 3, max: 30, valueType: 'string' },
    value: '5',
    submitValue: '5',
    seconds: 5,
  },
  '历史 -1 必须显示并提交字符串枚举模型的默认秒数',
);
assert.equal(
  canvasDurationSelection(stringDuration, 'reference-to-video', '12')?.submitValue,
  '12',
  '字符串枚举滑块写回必须保持字符串类型',
);
assert.equal(
  canvasDurationSelection(integerDuration, 'image-to-video', 12)?.submitValue,
  12,
  '整数时长滑块写回必须保持整数类型',
);

const seedanceLike = {
  parameters: [
    { key: 'generationStage', label: '生成阶段', type: 'enum', options: ['direct', 'draft', 'final-from-draft'], default: 'direct' },
    { key: 'resolution', label: '分辨率', type: 'enum', options: ['480p', '720p', '1080p'], default: '1080p' },
    { ...integerDuration, modes: ['image-to-video', 'reference-to-video'] },
    { key: 'aspectRatio', label: '比例', type: 'enum', options: ['16:9', '3:4'], default: '16:9' },
    { key: 'withAudio', label: '生成声音', type: 'boolean', default: true },
  ],
} as Pick<CanvasModelCapability, 'parameters'>;

const fixedDraft = { generationStage: 'final-from-draft', draftAssetId: 'selected-draft' };
assert.equal(canvasGenerationSpecSummary(seedanceLike, 'reference-to-video', fixedDraft, 2), '正式·1080P·×2');
assert.deepEqual(canvasGenerationSubmitParameters(seedanceLike, 'reference-to-video', fixedDraft),
  { ...fixedDraft, resolution: '1080p' }, '转正式时保留样片固有参数，不把模型默认时长写入节点');

assert.deepEqual(
  canvasGenerationSubmitParameters(seedanceLike, 'image-to-video', {
    generationStage: 'draft',
    resolution: '720p',
    durationSec: -1,
    aspectRatio: '3:4',
    withAudio: true,
  }),
  {
    generationStage: 'draft',
    resolution: '480p',
    durationSec: 5,
    aspectRatio: '3:4',
    withAudio: true,
  },
  '提交前必须把历史 -1 换成模型默认时长，样片阶段锁定 480p',
);
assert.deepEqual(
  canvasGenerationSubmitParameters(seedanceLike, 'video-edit', {
    generationStage: 'direct',
    resolution: '720p',
    durationSec: 12,
    aspectRatio: '3:4',
  }).durationSec,
  -1,
  'video-edit 不显示时长，提交时仍保持 -1',
);

assert.equal(
  canvasGenerationSpecSummary(seedanceLike, 'image-to-video', {
    generationStage: 'draft',
    resolution: '720p',
    durationSec: -1,
    aspectRatio: '3:4',
    withAudio: true,
  }, 2),
  '样片·480P·5s·3:4·×2·🔊',
  '汇总胶囊必须完整列出样片、清晰度、默认时长、比例、数量和声音',
);

assert.deepEqual(
  canvasSpecPopoverPosition({
    anchor: { top: 620, left: 900, width: 220, height: 34 },
    panel: { width: 340, height: 420 },
    viewport: { width: 1280, height: 720 },
  }),
  { left: 900, top: 194, maxHeight: 606, placement: 'top' },
  '底部锚点空间不足时必须向上翻转并限制在视口内',
);
assert.deepEqual(
  canvasSpecPopoverPosition({
    anchor: { top: 80, left: 1200, width: 220, height: 34 },
    panel: { width: 340, height: 300 },
    viewport: { width: 1280, height: 720 },
  }),
  { left: 932, top: 120, maxHeight: 592, placement: 'bottom' },
  '右侧与顶部锚点必须水平收进视口并优先向下展开',
);

assert.deepEqual(
  canvasSpecPopoverPosition({
    anchor: { top: 90, left: 100, width: 220, height: 34 },
    panel: { width: 340, height: 300 },
    viewport: { width: 1280, height: 160 },
  }),
  { left: 100, top: 8, maxHeight: 76, placement: 'top' },
  '短视口下 maxHeight 必须使用真实剩余高度，不能固定抬高到 120px',
);

assert.equal(
  qiniuKling4PortraitResolution(
    { key: QINIU_KLING_4_PROVIDER_ID },
    'reference-to-video',
    { aspectRatio: '3:4' },
  ),
  '1080p',
  '七牛可灵 4.0 的全能参考 3:4 必须统一锁定 1080p',
);
assert.equal(
  qiniuKling4PortraitResolution(
    { key: `${QINIU_KLING_4_PROVIDER_ID}:provider:custom` },
    'image-to-video',
    { frameAspectRatio: '3:4' },
  ),
  '1080p',
  '同一七牛可灵 4.0 的不同供应商行也必须命中同一画幅策略',
);
assert.equal(
  qiniuKling4PortraitResolution(
    { key: 'other-provider', modelAlias: QINIU_KLING_4_MODEL },
    'reference-to-video',
    { aspectRatio: '3:4' },
  ),
  '1080p',
  '规划侧按精确模型身份也必须命中同一策略',
);
assert.equal(
  qiniuKling4PortraitResolution(
    { key: QINIU_KLING_4_PROVIDER_ID },
    'reference-to-video',
    { aspectRatio: '16:9' },
  ),
  null,
  '非 3:4 画幅不得被错误锁定清晰度',
);

console.log('PASS: canvas generation duration control contract');
