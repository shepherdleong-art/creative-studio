import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { runFfmpeg, probeDurationSec } from '../lib/ffmpeg.ts';
import { renderFinalEditSnapshot, type FinalEditRenderSnapshot } from '../lib/final-edit/renderer.ts';
import { preparePreviewCacheKey, warmPreparePreview } from '../lib/final-edit/prepare-preview.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-final-render-'));
const storage = path.join(root, 'storage');
fs.mkdirSync(path.join(storage, 'videos'), { recursive: true });
fs.mkdirSync(path.join(storage, 'audio'), { recursive: true });
fs.mkdirSync(path.join(storage, 'bgm'), { recursive: true });
fs.mkdirSync(path.join(storage, 'overlays'), { recursive: true });
const source = path.join(storage, 'videos', 'source.mp4');
const narration = path.join(storage, 'audio', 'narration.wav');
const bgm = path.join(storage, 'bgm', '轻快 音乐(1).wav');
const cover = path.join(storage, 'cover.png');
await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', source]);
await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=880:duration=2', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', '-y', narration]);
await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=0.7', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', '-y', bgm]);
await sharp({ create: { width: 320, height: 240, channels: 3, background: '#446688' } }).png().toFile(cover);
await sharp({ create: { width: 1080, height: 1440, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toFile(path.join(storage, 'overlays', 'title.png'));
await sharp({ create: { width: 1080, height: 1440, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: { create: { width: 32, height: 32, channels: 3, background: '#ff00ff' } }, left: 0, top: 0 }])
  .png().toFile(path.join(storage, 'overlays', 'subtitle-cue-1.png'));
const fingerprint = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const bgmFingerprint = crypto.createHash('sha256').update(fs.readFileSync(bgm)).digest('hex');

const snapshot: FinalEditRenderSnapshot = {
  groupRevision: 1,
  variantRevision: 0,
  group: { narrationDurationUs: 2_000_000, narrationPlaybackRate: 1, narrationGainDb: 0, subtitleCues: [{ id: 'cue-1', segmentId: 'seg-1', text: '测试字幕', startUs: 0, endUs: 2_000_000, textSource: 'script', timingSource: 'aligned' }] },
  variant: {
    id: 'variant-1', indexNum: 1, outputPreset: '3x4', revision: 0, lastRenderedRevision: null, renderStatus: null, maxOverlap: 0, issues: [],
    timeline: { fps: 24, introFrames: 20, bodyFrames: 48, clips: [{ id: 'clip-1', videoJobId: 'video-1', sourceFingerprint: fingerprint, sourceInFrame: 0, sourceOutFrame: 48, timelineInFrame: 0, timelineOutFrame: 48, boundSegmentId: 'seg-1', framing: { scale: 1.15, offsetX: 0.25, offsetY: -0.25 }, manualUseOverride: false }] },
    bgm: { trackId: 'bgm-1', gainDb: -16, loop: true, fadeInSec: 0, fadeOutSec: 0.8 }, cover: { coverKey: 'image:cover', kind: 'storyboard_image', sourceKey: null, frameTimeUs: 0, sourceUrl: null, framing: { scale: 1.1, offsetX: 0.2, offsetY: -0.1 } },
  },
  sources: [{ videoJobId: 'video-1', relativePath: 'videos/source.mp4', fingerprint }],
  coverRelativePath: 'cover.png', narrationRelativePath: 'audio/narration.wav',
  bgm: { id: 'bgm-1', relativePath: 'bgm/轻快 音乐(1).wav', fileFingerprint: bgmFingerprint, gainDb: -16, loop: true, fadeInSec: 0.2, fadeOutSec: 0.8 },
  overlayBundle: { id: 'bundle-1', relativeDir: 'overlays', manifest: {} },
};

const previewCacheInput = { timeline: snapshot.variant.timeline, sources: [{ videoJobId: 'video-1', fingerprint }], narration: { fingerprint: 'narration-fingerprint', durationUs: snapshot.group.narrationDurationUs }, outputPreset: snapshot.variant.outputPreset };
const previewCacheKey = preparePreviewCacheKey(previewCacheInput);
assert.notEqual(preparePreviewCacheKey({ ...previewCacheInput, sources: [{ videoJobId: 'video-1', fingerprint: `${fingerprint}-changed` }] }), previewCacheKey, '源 fingerprint 改变必须使预览缓存失效');
assert.notEqual(preparePreviewCacheKey({ ...previewCacheInput, narration: { ...previewCacheInput.narration, fingerprint: 'narration-changed' } }), previewCacheKey, '口播音频变化必须使预览缓存失效');
const relocatedNarrationInput = { ...previewCacheInput, narration: { ...previewCacheInput.narration, relativePath: 'another/job/narration.wav' } };
assert.equal(preparePreviewCacheKey(relocatedNarrationInput), previewCacheKey, '缓存身份不得绑定每次生成的音频路径');
assert.notEqual(preparePreviewCacheKey({ ...previewCacheInput, timeline: { ...previewCacheInput.timeline, bodyFrames: previewCacheInput.timeline.bodyFrames + 1 } }), previewCacheKey, '时间轴计划改变必须使预览缓存失效');

const preparedPreview = await warmPreparePreview({
  storageRoot: storage,
  relativePath: 'final-edits/previews/prepare/job-1/variant-1.mp4',
  variant: snapshot.variant,
  sources: [{ videoJobId: 'video-1', absolutePath: source }],
  narrationAbsolutePath: narration,
});
const preparedPreviewPath = path.join(storage, preparedPreview.relativePath);
assert.ok(fs.statSync(preparedPreviewPath).size > 0, 'previewing 必须产出真实低清视频');
const preparedPreviewMtime = fs.statSync(preparedPreviewPath).mtimeMs;
await warmPreparePreview({ storageRoot: storage, relativePath: preparedPreview.relativePath, variant: snapshot.variant, sources: [{ videoJobId: 'video-1', absolutePath: source }], narrationAbsolutePath: narration });
assert.equal(fs.statSync(preparedPreviewPath).mtimeMs, preparedPreviewMtime, '恢复任务必须复用已原子完成的预览缓存');

const result = await renderFinalEditSnapshot({ jobId: 'job-1', storageRoot: storage, snapshot });
assert.ok(fs.existsSync(path.join(storage, result.videoRelativePath)));
assert.ok(fs.existsSync(path.join(storage, result.coverRelativePath)));
assert.ok(Math.abs(await probeDurationSec(path.join(storage, result.videoRelativePath)) - (2 + 20 / 24)) < 1 / 24 + 0.02);
const metadata = await sharp(path.join(storage, result.coverRelativePath)).metadata();
assert.equal(metadata.width, 1080);
assert.equal(metadata.height, 1440);

const fastResult = await renderFinalEditSnapshot({
  jobId: 'job-fast-narration',
  storageRoot: storage,
  snapshot: { ...snapshot, group: { ...snapshot.group, narrationPlaybackRate: 2 }, bgm: null },
});
assert.ok(Math.abs(fastResult.durationSec - (1 + 20 / 24)) < 1 / 24 + 0.02, '2.0x 成片总时长必须按当前音轨的有效时长缩短');
const decodeMonoPcm = async (videoPath: string, pcmPath: string): Promise<Int16Array> => {
  // 直接检查 AAC 解码样本，按时间戳补静音会掩盖封面期间提前起声的问题。
  await runFfmpeg(['-i', videoPath, '-map', '0:a:0', '-f', 's16le', '-ac', '1', '-ar', '8000', '-y', pcmPath]);
  const pcmBytes = fs.readFileSync(pcmPath);
  return new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, Math.floor(pcmBytes.byteLength / 2));
};
const pcmRms = (samples: Int16Array, startSec: number, endSec: number): number => {
  const start = Math.floor(startSec * 8000);
  const end = Math.min(samples.length, Math.floor(endSec * 8000));
  let sum = 0;
  for (let index = start; index < end; index += 1) sum += samples[index] ** 2;
  return Math.sqrt(sum / Math.max(1, end - start));
};
const fastPcm = path.join(root, 'fast-narration.pcm');
const samples = await decodeMonoPcm(path.join(storage, fastResult.videoRelativePath), fastPcm);
const intro = snapshot.variant.timeline.introFrames / snapshot.variant.timeline.fps;
const subtitlePixels = path.join(root, 'subtitle-boundary.rgb');
await runFfmpeg(['-i', path.join(storage, result.videoRelativePath), '-vf',
  `select='between(n,${snapshot.variant.timeline.introFrames - 1},${snapshot.variant.timeline.introFrames})',crop=8:8:8:8,scale=1:1`,
  '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-y', subtitlePixels]);
const pixels = fs.readFileSync(subtitlePixels);
assert.equal(pixels.length, 6);
assert.ok(pixels[1] > 50, '封面最后一帧应显示底图');
assert.ok(pixels[3] > 230 && pixels[4] < 25 && pixels[5] > 230, '正文第一帧应显示首条字幕图层');
for (const audio of [
  samples,
  await decodeMonoPcm(path.join(storage, result.videoRelativePath), path.join(root, 'mixed.pcm')),
]) {
  assert.ok(pcmRms(audio, 0, intro - 0.01) < 30, '20 帧封面必须包含真实静音采样');
  assert.ok(pcmRms(audio, intro + 0.01, intro + 1 / 24) > 500, '第一句字幕出现时必须已有配音');
}
const earlyNarrationRms = pcmRms(samples, 1.1, 1.5);
assert.ok(earlyNarrationRms > 500, '2.0x 成片的前半段必须保留可听口播');
assert.ok(Math.abs(samples.length / 8000 - (intro + 1)) < 0.025, '2.0x 成片解码出的音轨应包含完整片头和一秒口播');

const quietFastResult = await renderFinalEditSnapshot({
  jobId: 'job-quiet-narration',
  storageRoot: storage,
  snapshot: { ...snapshot, group: { ...snapshot.group, narrationPlaybackRate: 2, narrationGainDb: -40 }, bgm: null },
});
const quietSamples = await decodeMonoPcm(path.join(storage, quietFastResult.videoRelativePath), path.join(root, 'quiet-narration.pcm'));
const quietNarrationRms = pcmRms(quietSamples, 1.1, 1.5);
assert.ok(quietNarrationRms < earlyNarrationRms * 0.03, `-40dB 口播渲染必须显著低于 0dB: loud=${earlyNarrationRms}, quiet=${quietNarrationRms}`);

const slowResult = await renderFinalEditSnapshot({
  jobId: 'job-slow-narration',
  storageRoot: storage,
  snapshot: { ...snapshot, group: { ...snapshot.group, narrationPlaybackRate: 0.5 } },
});
assert.ok(Math.abs(slowResult.durationSec - (4 + 20 / 24)) < 1 / 24 + 0.02, '0.5x 成片总时长必须按当前音轨的有效时长延长，不能截断慢速口播');


// Real pixels/audio must keep leading, internal and trailing gaps after 2x speed.
const colorSource = path.join(storage, 'videos', 'color-source.mp4');
await runFfmpeg(['-f', 'lavfi', '-i', 'color=red:s=320x240:r=24:d=1', '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=24:d=1', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', colorSource]);
const colorFingerprint = crypto.createHash('sha256').update(fs.readFileSync(colorSource)).digest('hex');
const edited = structuredClone(snapshot);
edited.sources = [{ videoJobId: 'video-1', relativePath: 'videos/color-source.mp4', fingerprint: colorFingerprint }];
edited.variant.timeline.allowGaps = true;
edited.variant.timeline.clips = [{ ...edited.variant.timeline.clips[0], sourceFingerprint: colorFingerprint, playbackRate: 2, timelineInFrame: 12, timelineOutFrame: 36, framing: { scale: 0.5, offsetX: 0.5, offsetY: 0 } }];
edited.variant.timeline.audio = { narration: [{ id: 'voice', startUs: 500_000, endUs: 1_500_000 }], bgm: [{ id: 'music', startUs: 500_000, endUs: 1_500_000 }] };
const cutResult = await renderFinalEditSnapshot({ jobId: 'job-cut-speed', storageRoot: storage, snapshot: edited });
const cutVideo = path.join(storage, cutResult.videoRelativePath);
const cutSamples = await decodeMonoPcm(cutVideo, path.join(root, 'cut.pcm'));
assert.ok(pcmRms(cutSamples, intro + 0.1, intro + 0.35) < 30, '被裁掉的开头音频应静音');
assert.ok(pcmRms(cutSamples, intro + 0.7, intro + 1.3) > 500, '保留音频可听');
assert.ok(pcmRms(cutSamples, intro + 1.65, intro + 1.9) < 30, '被裁掉的末尾音频应静音');
const frameAt = async (bodySec: number) => {
  const file = path.join(root, `frame-${bodySec}.png`);
  await runFfmpeg(['-ss', String(intro + bodySec), '-i', cutVideo, '-frames:v', '1', '-y', file]);
  return sharp(file).raw().toBuffer({ resolveWithObject: true });
};
for (const time of [0.25, 1.75]) {
  const frame = await frameAt(time);
  assert.ok(frame.data.reduce((sum, value) => sum + value, 0) / frame.data.length < 3, '空位必须输出黑场，不能把后片段顶上来');
}
for (const [time, channel] of [[0.7, 0], [1.2, 2]]) {
  const { data, info } = await frameAt(time);
  const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width * 0.75)) * info.channels;
  assert.ok(data[center + channel] > 220, '2x 后的源画面时间与位移必须正确');
  assert.ok(data[(Math.floor(info.height / 2) * info.width + 10) * info.channels] < 5, '缩小并右移后左边应留黑');
}

fs.rmSync(root, { recursive: true, force: true });
console.log('final-edit real render test passed');
