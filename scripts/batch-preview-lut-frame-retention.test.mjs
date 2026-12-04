// Lightweight authorized paint-closure seam: execute current production source,
// with canvas/media boundary doubles. This verifies control flow, not pixels.
// Run: node scripts/batch-preview-lut-frame-retention.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const file = new URL('../components/batch-production/BatchTimelinePreview.tsx', import.meta.url);
const source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('    const restoreLastGoodFrame = () => {');
const end = source.indexOf('    const loop = () => {', start);
assert.ok(start >= 0 && end > start, 'execute the real restore and paint closures, without copying their logic');
const closure = source.slice(start, end);

for (const lut of [true, false]) for (const fault of ['not-ready', 'seeking']) for (const resize of ['css-resize', 'dpr-change']) {
  let restores = 0, rendererDraws = 0, decodedPaints = 0, presented = 'last-good';
  let width = 270, height = 360;
  const canvas = {
    get width() { return width; }, set width(value) { width = value; presented = 'cleared'; },
    get height() { return height; }, set height(value) { height = value; presented = 'cleared'; },
  };
  const snapshot = { width: 270, height: 360 };
  const video = { readyState: fault === 'not-ready' ? 1 : 2, seeking: fault === 'seeking' };
  const context = {
    drawImage(image, x, y, w, h) {
      assert.equal(image, snapshot, 'restore the retained complete frame');
      assert.deepEqual([x, y, w, h], [0, 0, width, height], 'restore to the new full backing size');
      restores++; presented = 'last-good';
    },
    fillRect() { assert.fail('a retained frame must not become a black fill'); },
    restore() { assert.fail('unready media should not start a partial composition'); },
  };
  const bindings = {
    canvas, context, activeSlot: 0, activeClip: { framing: null }, outputPreset: '3x4',
    videoARef: { current: video }, videoBRef: { current: null },
    slotRendererARef: { current: lut ? { drawFrame() { rendererDraws++; } } : null },
    slotRendererBRef: { current: null }, slotGlCanvasARef: { current: lut ? {} : null }, slotGlCanvasBRef: { current: null },
    lastGoodCanvasRef: { current: snapshot }, performance: { now: () => 10 },
    lastPaintAt: 0, slowFrames: 0, setLutFpsHint() {},
    toPaintableSource(value) { return value; },
    paintDecodedVideoFrame() { decodedPaints++; return false; },
    document: { createElement() { assert.fail('an unready source cannot replace the retained snapshot'); } },
  };
  const paint = vm.runInNewContext(`${closure}\npaint;`, bindings, { filename: file.pathname });
  // A canvas backing resize clears its bitmap, independently of the paint code.
  canvas.width = resize === 'css-resize' ? 300 : 540;
  canvas.height = resize === 'css-resize' ? 400 : 720;
  assert.equal(presented, 'cleared');
  paint();
  assert.equal(restores, 1, `${lut ? 'LUT' : 'direct'} ${fault} ${resize}: restore before presenting the resized canvas`);
  assert.equal(presented, 'last-good');
  assert.equal(rendererDraws, 0, 'do not upload an unready video frame');
  assert.equal(decodedPaints, lut ? 0 : 1, 'exercise the LUT readiness branch and retain the non-LUT fallback');
  console.log(`PASS exact-source ${lut ? 'LUT' : 'direct'} ${fault} ${resize}: snapshot restored once at ${width}x${height}`);
}
