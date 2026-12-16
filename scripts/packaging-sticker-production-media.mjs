import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

// Decode the downloaded production artifact, then match opaque coloured pixels
// from its catalog original at the saved geometry. A plain unwrapped video must
// fail this check even if the job and HTTP download both reported success.
export async function verifyStickerProductionMedia(filename, packaging, expectedFrames, { solidBody, introReferences } = {}) {
  const production = fs.realpathSync(process.env.STICKER_TEST_STANDALONE);
  const require = createRequire(path.join(production, 'server.js'));
  const ffmpeg = require('ffmpeg-static');
  const ffprobe = require('ffprobe-static').path;
  for (const executable of [ffmpeg, ffprobe]) assert.ok(executable.startsWith(production + path.sep));
  const run = (executable, args, encoding = 'utf8') => {
    const result = spawnSync(executable, args, { windowsHide: true, encoding, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr?.toString());
    return result.stdout;
  };
  const file = path.join(process.env.STICKER_TEST_EVIDENCE_DIR, filename);
  const probe = JSON.parse(run(ffprobe, ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file]));
  const video = probe.streams.find(stream => stream.codec_type === 'video');
  const audio = probe.streams.find(stream => stream.codec_type === 'audio');
  assert.equal(video.r_frame_rate, '24/1');
  assert.equal(Number(video.nb_read_frames), expectedFrames, 'stickers must not add or remove decoded video frames');
  assert.equal(video.codec_name, 'h264');
  assert.equal(audio?.codec_name, 'aac');
  assert.equal(Number(audio.sample_rate), 48000);
  const media = { decodedFrames: Number(video.nb_read_frames), fps: video.r_frame_rate, audio: audio.codec_name,
    width: video.width, height: video.height };
  if (solidBody) {
    // Sample every decoded frame. The fixture's source is a flat colour,
    // with title graphics only in the intro and no cues in the body.
    const framePixels = 48 * 64;
    const raw = run(ffmpeg, ['-v', 'error', '-i', file, '-vf', 'scale=48:64',
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], null);
    assert.equal(raw.length, expectedFrames * framePixels * 3);
    const changedPixels = [];
    for (let frame = 0; frame < expectedFrames; frame += 1) {
      let changed = 0;
      for (let pixel = 0; pixel < framePixels; pixel += 1) {
        const offset = (frame * framePixels + pixel) * 3;
        if (solidBody.some((channel, i) => Math.abs(raw[offset + i] - channel) > 12)) changed += 1;
      }
      changedPixels.push(changed);
    }
    assert.ok(changedPixels[10] > 100, '片头中点必须有实际包装图层');
    const stickers = packaging.stickers ?? [];
    const stickerMidpoints = stickers.map(({ id, startFrame, endFrame }) => {
      const frame = Math.floor((startFrame + endFrame) / 2);
      return { id, frame, changedPixels: changedPixels[frame] };
    });
    assert.ok(stickerMidpoints.every(sample => sample.changedPixels > 20), '每张贴纸都必须在正式正文覆盖实际像素');
    const uncovered = changedPixels.slice(20).filter((_, index) =>
      !stickers.some(sticker => sticker.startFrame <= index + 20 && index + 20 < sticker.endFrame));
    const maxUncoveredBodyChangedPixels = Math.max(0, ...uncovered);
    assert.equal(maxUncoveredBodyChangedPixels, 0, '贴纸时间窗外的正文必须保持纯色');
    const introTitles = [];
    if (introReferences) {
      const frame = run(ffmpeg, ['-v', 'error', '-i', file, '-vf', 'select=eq(n\\,10)',
        '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], null);
      assert.equal(frame.length, video.width * video.height * 3);
      const rgb = png => sharp(png).removeAlpha().raw().toBuffer();
      for (const reference of introReferences) {
        const [correct, swapped] = await Promise.all([rgb(reference.expected), rgb(reference.swapped)]);
        assert.equal(correct.length, frame.length);
        assert.equal(swapped.length, frame.length);
        let samples = 0;
        let correctDistance = 0;
        let swappedDistance = 0;
        for (let offset = 0; offset < frame.length; offset += 3) {
          const distance = (left, right) => Math.abs(left[offset] - right[offset])
            + Math.abs(left[offset + 1] - right[offset + 1]) + Math.abs(left[offset + 2] - right[offset + 2]);
          if (distance(correct, swapped) < 100) continue;
          samples += 1;
          correctDistance += distance(frame, correct);
          swappedDistance += distance(frame, swapped);
        }
        const evidence = { part: reference.part, text: reference.text, swappedText: reference.otherText,
          samples, correctDistance, swappedDistance };
        assert.ok(samples >= 100, JSON.stringify(evidence));
        assert.ok(correctDistance < swappedDistance * 0.85, '成片片头应更接近本片标题而非互换标题 ' + JSON.stringify(evidence));
        introTitles.push(evidence);
      }
    }
    return { ...media, introChangedPixels: changedPixels[10], bodyStartFrame: 20,
      maxUncoveredBodyChangedPixels, stickerMidpoints, ...(introReferences ? { introTitles } : {}) };
  }
  const catalog = JSON.parse(fs.readFileSync(path.join(production, 'packaging/stickers/catalog.json'), 'utf8'));
  const styles = { 'overlay-poster': 'comic', 'overlay-journal': 'journal', 'overlay-minimal': 'editorial', 'overlay-variety': 'show' };
  // The uppermost manual instance remains stable across the editor's auto-layout tests.
  const sticker = packaging.stickers.filter(item => item.origin.kind === 'manual')
    .sort((a, b) => a.trackIndex - b.trackIndex)[0];
  assert.ok(sticker);
  const style = sticker.styleMode === 'fixed' ? sticker.fixedStyle : styles[packaging.template];
  const asset = catalog.assets.find(item => item.id === sticker.assetId && item.style === style);
  assert.ok(asset);
  const original = await sharp(path.join(production, 'packaging/stickers', asset.file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const [left, top, right, bottom] = asset.alpha_gt8_bbox;
  const scale = sticker.visualWidthPct / 100 * video.width / (right - left);
  const radians = sticker.rotationDeg * Math.PI / 180;
  const samples = [];
  const step = Math.max(4, Math.floor(Math.sqrt((right - left) * (bottom - top) / 1200)));
  for (let y = top + step; y < bottom - step; y += step) for (let x = left + step; x < right - step; x += step) {
    const offset = (y * original.info.width + x) * 4;
    const color = [...original.data.subarray(offset, offset + 3)];
    if (original.data[offset + 3] < 250 || Math.max(...color) - Math.min(...color) < 45) continue;
    const dx = (x - (left + right) / 2) * scale;
    const dy = (y - (top + bottom) / 2) * scale;
    const px = Math.round(sticker.centerXPct / 100 * video.width + dx * Math.cos(radians) - dy * Math.sin(radians));
    const py = Math.round(sticker.centerYPct / 100 * video.height + dx * Math.sin(radians) + dy * Math.cos(radians));
    if (px >= 2 && px < video.width - 2 && py >= 2 && py < video.height - 2) samples.push({ x: px, y: py, color });
  }
  assert.ok(samples.length >= 20, 'sticker probe needs enough opaque coloured pixels');
  const frames = { intro: 10, stable: Math.floor((sticker.startFrame + sticker.endFrame) / 2), after: sticker.endFrame };
  const matches = {};
  for (const [label, frame] of Object.entries(frames)) {
    if (frame >= expectedFrames) continue;
    const output = file.replace(/\.mp4$/, `-${label}.png`);
    // 通过管道取回 PNG，再由 Node 保存证据，避免 Windows 原生 image2 对证据路径的写入失败。
    fs.writeFileSync(output, run(ffmpeg, ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${frame})`,
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'], null));
    const decoded = await sharp(output).removeAlpha().raw().toBuffer();
    let matched = 0;
    for (const sample of samples) {
      let distance = Infinity;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const offset = ((sample.y + dy) * video.width + sample.x + dx) * 3;
        distance = Math.min(distance, Math.max(...sample.color.map((value, channel) => Math.abs(value - decoded[offset + channel]))));
      }
      if (distance < 50) matched += 1;
    }
    matches[label] = matched / samples.length;
  }
  assert.ok(matches.stable > 0.60, `production output missing catalog sticker ${asset.file}: ${JSON.stringify(matches)}`);
  assert.ok(matches.stable - matches.intro > 0.30, `sticker must be absent in intro: ${JSON.stringify(matches)}`);
  if (matches.after !== undefined) assert.ok(matches.stable - matches.after > 0.30, `sticker must disappear at exclusive end: ${JSON.stringify(matches)}`);
  return { ...media, sticker, asset: asset.file, samples: samples.length, frames, matches };
}
