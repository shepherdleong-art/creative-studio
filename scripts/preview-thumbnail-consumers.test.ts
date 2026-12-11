import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const source = path.join(root, 'source.mp4');
const made = spawnSync(ffmpeg!, ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source], { windowsHide: true, encoding: 'utf8' });
assert.equal(made.status, 0, made.stderr);
const fingerprint = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const { materializePreviewVideoFrame } = await import('../lib/media-core/video-preview-cache.ts');
const { materializeImageThumbnail } = await import('../lib/media-core/image-thumbnail.ts');

function bounded<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('public preview operation stalled')), 5000).unref();
  })]);
}

// Hold a real filesystem publication. No media-core collaborator is replaced:
// FFmpeg decodes, Sharp encodes, and the actual staging write still executes.
function holdPublication(directory: string) {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = fs.promises.writeFile;
  let held = false;
  fs.promises.writeFile = (async (...args: Parameters<typeof original>) => {
    const result = await Reflect.apply(original, fs.promises, args);
    if (!held && String(args[0]).includes(directory) && String(args[0]).endsWith('.tmp')) {
      held = true;
      started.resolve();
      await release.promise;
    }
    return result;
  }) as typeof original;
  module.syncBuiltinESMExports();
  return { started: bounded(started.promise), release: () => release.resolve(), restore: () => {
    release.resolve(); fs.promises.writeFile = original; module.syncBuiltinESMExports();
  } };
}

function joiningReader() {
  const controller = new AbortController(), joined = Promise.withResolvers<void>();
  const add = controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args: Parameters<typeof add>) => {
    if (args[0] === 'abort') joined.resolve();
    return add(...args);
  };
  return { controller, joined: bounded(joined.promise) };
}

try {
  const gate = holdPublication('video-frames');
  const owner = new AbortController(), reader = joiningReader();
  const input = { storageRoot: path.join(root, 'video'), sourcePath: source,
    sourceFingerprint: fingerprint, frameBucket: 4, maxEdge: 480 as const };
  const a = materializePreviewVideoFrame({ ...input, signal: owner.signal });
  void a.catch(() => undefined);
  let b: ReturnType<typeof materializePreviewVideoFrame> | undefined;
  try {
    await gate.started;
    b = materializePreviewVideoFrame({ ...input, signal: reader.controller.signal });
    void b.catch(() => undefined);
    await reader.joined;
    owner.abort();
    gate.release();
    const rows = await bounded(Promise.allSettled([a, b]));
    console.log('video A+B outcomes', rows.map(row => row.status === 'rejected'
      ? { status: row.status, error: row.reason.name } : { status: row.status }));
    assert.equal(rows[0].status, 'rejected');
    assert.equal(rows[1].status, 'fulfilled', 'cancelling A must leave live B able to read the shared preview');
    const result = await b;
    assert.equal((await sharp(await fs.promises.readFile(result.absolutePath)).metadata()).format, 'webp');
    console.log('PASS video public A cancellation preserves live B through actual staging publication');
  } finally {
    gate.restore();
    await Promise.allSettled([a, b]);
  }

  for (const changeSource of [false, true]) {
    const retrySource = path.join(root, `retry-${changeSource}.mp4`);
    fs.copyFileSync(source, retrySource);
    const retryRoot = path.join(root, `retry-${changeSource}`);
    const retryInput = { ...input, storageRoot: retryRoot, sourcePath: retrySource };
    const gate = holdPublication('video-frames');
    const owner = new AbortController(), last = joiningReader(), next = joiningReader();
    const a = materializePreviewVideoFrame({ ...retryInput, signal: owner.signal });
    void a.catch(() => undefined);
    let b: typeof a | undefined, c: typeof a | undefined;
    try {
      await gate.started;
      b = materializePreviewVideoFrame({ ...retryInput, signal: last.controller.signal });
      void b.catch(() => undefined);
      await last.joined;
      owner.abort();
      await bounded(assert.rejects(a, { name: 'AbortError' }));
      let lastSettled = false;
      void b.finally(() => { lastSettled = true; }).catch(() => undefined);
      last.controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(lastSettled, false, 'last B must drain actual staging I/O before rejecting');
      c = materializePreviewVideoFrame({ ...retryInput, signal: next.controller.signal });
      void c.catch(() => undefined);
      await next.joined;
      if (changeSource) fs.appendFileSync(retrySource, 'changed-during-drain');
      gate.release();
      await bounded(assert.rejects(b, { name: 'AbortError' }));
      if (changeSource) {
        await assert.rejects(c, /视频素材文件已经变化/);
        assert.deepEqual(fs.readdirSync(path.join(retryRoot, '.preview-thumbnails/video-frames')), []);
      } else {
        const result = await bounded(c);
        assert.ok(fs.existsSync(result.absolutePath), 'reentry starts fresh after cancelled job drains');
      }
      assert.ok(!fs.readdirSync(path.join(retryRoot, '.preview-thumbnails/video-frames')).some(name => name.includes('.tmp')));
      console.log(`PASS video last A+B cancellation drains staging; reentry ${changeSource ? 'fails closed on changed source' : 'publishes fresh preview'}`);
    } finally {
      gate.restore(); owner.abort(); last.controller.abort(); next.controller.abort();
      await Promise.allSettled([a, b, c]);
    }
  }
  const imageSource = path.join(root, 'image.png');
  await sharp({ create: { width: 800, height: 600, channels: 3, background: '#49687f' } }).png().toFile(imageSource);
  const imageInput = { storageRoot: path.join(root, 'image'), absolutePath: imageSource,
    fingerprint: createHash('sha256').update(fs.readFileSync(imageSource)).digest('hex') };
  const imageGate = holdPublication(path.join('.preview-thumbnails', 'v2', '480'));
  const imageOwner = new AbortController();
  const imageReader = joiningReader();
  const imageA = materializeImageThumbnail(imageInput, imageOwner.signal);
  void imageA.catch(() => undefined);
  let imageB: typeof imageA | undefined;
  try {
    await imageGate.started;
    imageB = materializeImageThumbnail(imageInput, imageReader.controller.signal);
    void imageB.catch(() => undefined);
    await imageReader.joined;
    imageOwner.abort(); imageGate.release();
    const rows = await bounded(Promise.allSettled([imageA, imageB]));
    console.log('image A+B outcomes', rows.map(row => row.status === 'rejected'
      ? { status: row.status, error: row.reason.name } : { status: row.status }));
    assert.equal(rows[0].status, 'rejected');
    assert.equal(rows[1].status, 'fulfilled', 'cancelling A must leave live B able to read the shared image thumbnail');
    const result = await imageB;
    assert.equal((await sharp(await fs.promises.readFile(result.absolutePath)).metadata()).format, 'webp');
  } finally {
    imageGate.restore();
    await Promise.allSettled([imageA, imageB]);
  }
  const changedImage = path.join(root, 'changed-image.png');
  fs.copyFileSync(imageSource, changedImage);
  const changedInput = { ...imageInput, storageRoot: path.join(root, 'changed-image'), absolutePath: changedImage };
  const changedGate = holdPublication(path.join('.preview-thumbnails', 'v2', '480'));
  const changedOwner = new AbortController(), changedLast = joiningReader(), changedNext = joiningReader();
  const changedA = materializeImageThumbnail(changedInput, changedOwner.signal);
  void changedA.catch(() => undefined);
  let changedB: typeof changedA | undefined, changedC: typeof changedA | undefined;
  try {
    await changedGate.started;
    changedB = materializeImageThumbnail(changedInput, changedLast.controller.signal);
    void changedB.catch(() => undefined);
    await changedLast.joined;
    changedOwner.abort(); await bounded(assert.rejects(changedA, { name: 'AbortError' }));
    changedLast.controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    changedC = materializeImageThumbnail(changedInput, changedNext.controller.signal);
    void changedC.catch(() => undefined);
    await changedNext.joined;
    fs.appendFileSync(changedImage, 'changed-during-drain');
    changedGate.release();
    await assert.rejects(changedB, { name: 'AbortError' });
    await assert.rejects(changedC, /图片文件不可用/);
    assert.deepEqual(fs.readdirSync(path.join(changedInput.storageRoot, '.preview-thumbnails/v2/480')), []);
    console.log('PASS image A+B last cancellation and changed-source reentry fail closed without cache pollution');
  } finally {
    changedGate.restore(); changedOwner.abort(); changedLast.controller.abort(); changedNext.controller.abort();
    await Promise.allSettled([changedA, changedB, changedC]);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
