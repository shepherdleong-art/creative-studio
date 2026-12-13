import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';

module.register('./typescript-extension-loader.mjs', import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'local';
const video = path.join(root, 'video.mp4'), image = path.join(root, 'image.png');
assert.equal(childProcess.spawnSync(ffmpeg!, ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', video], { windowsHide: true }).status, 0);
await sharp({ create: { width: 800, height: 600, channels: 3, background: '#49687f' } }).png().toFile(image);
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shared = await import('../lib/media-core/video-preview-cache.ts');
const thumbnails = await import('../lib/media-core/image-thumbnail.ts');

function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('real preview lifecycle stalled')), 8000);
  })]).finally(() => clearTimeout(timer));
}
function reader() {
  const controller = new AbortController(), joined = Promise.withResolvers<void>();
  const add = controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args: Parameters<typeof add>) => {
    if (args[0] === 'abort') joined.resolve();
    return add(...args);
  };
  return { controller, joined: bounded(joined.promise) };
}

try {
  for (const kind of ['frame', 'strip'] as const) {
    const storageRoot = path.join(root, 'async-remove-' + kind);
    const sourceFingerprint = digest(video);
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const originalRm = fs.promises.rm;
    fs.promises.rm = (async (...args: Parameters<typeof originalRm>) => {
      const file = String(args[0]);
      if (file.endsWith('.tmp.jpg')) {
        entered.resolve(file);
        await release.promise;
      }
      return originalRm(...args);
    }) as typeof originalRm;
    module.syncBuiltinESMExports();
    const options = { storageRoot, sourcePath: video, sourceFingerprint };
    const work = kind === 'strip'
      ? shared.materializeVideoScrubStrip({ ...options, durationUs: 2_000_000 })
      : shared.materializePreviewVideoFrame({ ...options, frameBucket: 2, maxEdge: 480 });
    try {
      const temporary = await bounded(Promise.race([entered.promise, work.then(() => '')]));
      assert.ok(temporary, kind + ' 临时图片应异步移除');
      assert.ok(fs.existsSync(temporary));
      let drained = false;
      const stopping = shared.stopVideoPreviewJobs().then(() => { drained = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(drained, false, '关闭必须等待临时文件确实移除');
      release.resolve();
      await bounded(stopping);
      assert.equal(fs.existsSync(temporary), false);
    } finally {
      release.resolve();
      await Promise.allSettled([work]);
      fs.promises.rm = originalRm;
      module.syncBuiltinESMExports();
    }
  }

  for (const kind of ['video', 'image', 'strip'] as const) {
    for (const stage of ['read', 'encode', 'write'] as const) {
      const storageRoot = path.join(root, `${kind}-${stage}`);
      const source = path.join(root, `${kind}-${stage}.${kind === 'image' ? 'png' : 'mp4'}`);
      fs.copyFileSync(kind === 'image' ? image : video, source);
      const fingerprint = digest(source);
      const call = (signal?: AbortSignal) => kind === 'image'
        ? thumbnails.materializeImageThumbnail({ storageRoot, absolutePath: source, fingerprint }, signal)
        : kind === 'video' ? shared.materializePreviewVideoFrame({ storageRoot, sourcePath: source,
          sourceFingerprint: fingerprint, frameBucket: 4, maxEdge: 480, signal })
          : shared.materializeVideoScrubStrip({ storageRoot, sourcePath: source, sourceFingerprint: fingerprint, durationUs: 2_000_000, signal });
      // Preserve a real verified source witness, then force the next job to read
      // its own source fd rather than use bytes retained from first verification.
      if (kind === 'image') { await call(); thumbnails.removePreviewThumbnails(storageRoot, fingerprint); }
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let held = false, opened = 0, closed = 0;
      const hold = async () => { held = true; entered.resolve(); await release.promise; };
      const readFile = fs.promises.readFile, writeFile = fs.promises.writeFile, open = fs.promises.open;
      fs.promises.readFile = (async (...args: Parameters<typeof readFile>) => {
        const value = await Reflect.apply(readFile, fs.promises, args);
        if (stage === 'read' && !held && String(args[0]).endsWith('.tmp.jpg')) await hold();
        return value;
      }) as typeof readFile;
      fs.promises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
        const value = await Reflect.apply(writeFile, fs.promises, args);
        if (stage === 'write' && !held && String(args[0]).endsWith('.tmp')) await hold();
        return value;
      }) as typeof writeFile;
      fs.promises.open = (async (...args: Parameters<typeof open>) => {
        const handle = await Reflect.apply(open, fs.promises, args);
        if (String(args[0]) !== source) return handle;
        opened++;
        const read = handle.readFile, close = handle.close;
        handle.readFile = (async function (this: FileHandle, ...args: Parameters<typeof read>) {
          const value = await Reflect.apply(read, this, args);
          if (stage === 'read' && !held) await hold();
          return value;
        }) as typeof read;
        handle.close = async function () { await close.call(this); closed++; };
        return handle;
      }) as typeof open;
      const prototype = Object.getPrototypeOf(sharp()) as { toBuffer(this: sharp.Sharp): Promise<Buffer> };
      const encode = prototype.toBuffer;
      prototype.toBuffer = async function () {
        const bytes = await encode.call(this);
        if (stage === 'encode' && !held) await hold();
        return bytes;
      };
      module.syncBuiltinESMExports();
      const aOwner = new AbortController(), bOwner = reader(), next = reader();
      const a = call(aOwner.signal); void a.catch(() => undefined);
      let b: typeof a | undefined, c: typeof a | undefined;
      try {
        await bounded(entered.promise);
        b = call(bOwner.controller.signal); void b.catch(() => undefined);
        await bOwner.joined;
        aOwner.abort();
        await bounded(assert.rejects(a, { name: 'AbortError' }));
        assert.equal(held, true);
        let settled = false;
        void b.finally(() => { settled = true; }).catch(() => undefined);
        bOwner.controller.abort();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, `last reader drains real ${kind} ${stage}`);
        c = call(next.controller.signal); void c.catch(() => undefined);
        await next.joined;
        // A global stop must fence a caller already waiting for the cancelled
        // job. It must not restart after that job drains or after stop returns.
        const stop = kind === 'image' ? thumbnails.stopPreviewThumbnailWarmup() : shared.stopVideoScrubStripJobs();
        let stopped = false;
        void stop.then(() => { stopped = true; });
        await assert.rejects(call(), { name: 'AbortError' });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(stopped, false, 'stop drains old readers and real I/O');
        release.resolve();
        await bounded(stop);
        await assert.rejects(b, { name: 'AbortError' });
        await assert.rejects(c, { name: 'AbortError' });
        const cache = path.join(storageRoot, '.preview-thumbnails',
          kind === 'image' ? path.join('v2', '480') : kind === 'video' ? 'video-frames' : 'video-strips');
        assert.deepEqual(fs.readdirSync(cache), [], 'no cancelled publication or staging survives stop');
        assert.equal(closed, opened, 'all real source fds are closed when stop returns');
        const fresh = await call();
        assert.equal((await sharp(await fs.promises.readFile(fresh.absolutePath)).metadata()).format, 'webp');
        console.log(`PASS ${kind} A+B cancellation drains ${stage}; reentry fenced by stop generation; foreground restart`);
      } finally {
        release.resolve(); aOwner.abort(); bOwner.controller.abort(); next.controller.abort();
        await Promise.allSettled([a, b, c]);
        fs.promises.readFile = readFile; fs.promises.writeFile = writeFile; fs.promises.open = open;
        prototype.toBuffer = encode; module.syncBuiltinESMExports();
      }
    }
  }

  // A stop also owns work before it has entered a shared job: cache access
  // publication for video/strip, and original-source verification for images.
  for (const kind of ['video', 'image', 'strip'] as const) {
    const storageRoot = path.join(root, `prejoin-${kind}`);
    const source = path.join(root, `prejoin-${kind}.${kind === 'image' ? 'png' : 'mp4'}`);
    fs.copyFileSync(kind === 'image' ? image : video, source);
    const fingerprint = digest(source);
    const call = () => kind === 'image'
      ? thumbnails.materializeImageThumbnail({ storageRoot, absolutePath: source, fingerprint })
      : kind === 'video' ? shared.materializePreviewVideoFrame({ storageRoot, sourcePath: source, sourceFingerprint: fingerprint, frameBucket: 4, maxEdge: 480 })
        : shared.materializeVideoScrubStrip({ storageRoot, sourcePath: source, sourceFingerprint: fingerprint, durationUs: 2_000_000 });
    if (kind !== 'image') await call();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const write = fs.promises.writeFile, open = fs.promises.open;
    let held = false, closed = false;
    const hold = async () => { held = true; entered.resolve(); await release.promise; };
    fs.promises.writeFile = (async (...args: Parameters<typeof write>) => {
      const result = await Reflect.apply(write, fs.promises, args);
      if (!held && String(args[0]).startsWith(storageRoot) && String(args[0]).endsWith('.access')) await hold();
      return result;
    }) as typeof write;
    fs.promises.open = (async (...args: Parameters<typeof open>) => {
      const handle = await Reflect.apply(open, fs.promises, args);
      if (String(args[0]) === source) {
        const read = handle.readFile, close = handle.close;
        handle.readFile = (async function (this: FileHandle, ...args: Parameters<typeof read>) {
          const bytes = await Reflect.apply(read, this, args);
          if (!held) await hold();
          return bytes;
        }) as typeof read;
        handle.close = async function () { await close.call(this); closed = true; };
      }
      return handle;
    }) as typeof open;
    module.syncBuiltinESMExports();
    const pending = call(); void pending.catch(() => undefined);
    let stop: Promise<void> | undefined;
    try {
      await bounded(entered.promise);
      stop = kind === 'image' ? thumbnails.stopPreviewThumbnailWarmup() : shared.stopVideoPreviewJobs();
      let stopped = false;
      void stop.then(() => { stopped = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(stopped, false, 'pre-join source/cache I/O must drain before stop returns');
      release.resolve(); await bounded(stop);
      await assert.rejects(pending, { name: 'AbortError' });
      if (kind === 'image') assert.equal(closed, true, 'pre-join original fd closes before stop returns');
      await call();
      console.log(`PASS ${kind} pre-join real source/cache I/O drains; stopped caller cannot restart`);
    } finally {
      release.resolve(); await Promise.allSettled([pending, stop]);
      fs.promises.writeFile = write; fs.promises.open = open; module.syncBuiltinESMExports();
    }
  }

  for (const cancelLast of [false, true]) {
    const spawn = childProcess.spawn, started = Promise.withResolvers<void>();
    let closed = false, decodes = 0;
    childProcess.spawn = function (command: string, args: string[], options: object) {
      const child = spawn.call(childProcess, command, ['-readrate', '0.5', ...args], options);
      decodes++;
      child.stderr?.on('data', chunk => { if (String(chunk).includes('Stream mapping:')) started.resolve(); });
      child.once('close', () => { closed = true; });
      return child;
    } as typeof childProcess.spawn;
    module.syncBuiltinESMExports();
    const owner = new AbortController(), live = reader();
    const input = { storageRoot: path.join(root, `real-child-${cancelLast}`), sourcePath: video,
      sourceFingerprint: digest(video), frameBucket: 24, maxEdge: 480 as const };
    const a = shared.materializePreviewVideoFrame({ ...input, signal: owner.signal });
    void a.catch(() => undefined);
    let b: typeof a | undefined;
    try {
      await bounded(started.promise);
      b = shared.materializePreviewVideoFrame({ ...input, signal: live.controller.signal });
      void b.catch(() => undefined);
      await live.joined;
      assert.equal(closed, false, 'A+B overlap a real running FFmpeg');
      owner.abort();
      await bounded(assert.rejects(a, { name: 'AbortError' }));
      assert.equal(closed, false, 'A leaves while B still holds the real decode');
      if (cancelLast) {
        live.controller.abort();
        await bounded(assert.rejects(b, { name: 'AbortError' }));
        assert.equal(closed, true, 'last B waits for actual FFmpeg close');
        assert.deepEqual(fs.readdirSync(path.join(input.storageRoot, '.preview-thumbnails/video-frames')), []);
      } else {
        assert.ok(fs.existsSync((await bounded(b)).absolutePath));
      }
      assert.equal(decodes, 1);
      console.log(`PASS real running FFmpeg A+B: ${cancelLast ? 'last B cancellation drains child close and staging' : 'A cancellation preserves live B decode'}`);
    } finally {
      owner.abort(); live.controller.abort(); await Promise.allSettled([a, b]);
      childProcess.spawn = spawn; module.syncBuiltinESMExports();
    }
  }

  // Occupy all real extraction slots. A+B of a fourth frame share queued work;
  // their last cancellation removes it, and reentry starts only after a slot drains.
  const spawn = childProcess.spawn;
  let spawned = 0, closed = 0;
  const slotsStarted = Promise.withResolvers<void>();
  childProcess.spawn = function (command: string, args: string[], options: object) {
    const isFrame = args.includes(video) && args.includes('-frames:v');
    const slow = isFrame && spawned < 3;
    const child = spawn.call(childProcess, command, slow ? ['-readrate', '0.02', ...args] : args, options);
    if (isFrame) {
      spawned++;
      if (spawned === 3) slotsStarted.resolve();
      child.once('close', () => { closed++; });
    }
    return child;
  } as typeof childProcess.spawn;
  module.syncBuiltinESMExports();
  const slotOwners = Array.from({ length: 3 }, () => new AbortController());
  const input = { storageRoot: path.join(root, 'slots'), sourcePath: video, sourceFingerprint: digest(video), frameBucket: 24, maxEdge: 480 as const };
  const slots = slotOwners.map((controller, index) => shared.materializePreviewVideoFrame({ ...input, cacheTag: `slot-${index}`, signal: controller.signal }));
  for (const promise of slots) void promise.catch(() => undefined);
  let queued: Promise<unknown>[] = [];
  try {
    await bounded(slotsStarted.promise);
    const aOwner = reader(), bOwner = reader();
    const a = shared.materializePreviewVideoFrame({ ...input, signal: aOwner.controller.signal });
    const b = shared.materializePreviewVideoFrame({ ...input, signal: bOwner.controller.signal });
    queued = [a, b]; for (const promise of queued) void promise.catch(() => undefined);
    await Promise.all([aOwner.joined, bOwner.joined]);
    assert.equal(spawned, 3);
    aOwner.controller.abort(); await assert.rejects(a, { name: 'AbortError' });
    bOwner.controller.abort(); await assert.rejects(b, { name: 'AbortError' });
    assert.equal(spawned, 3, 'last queued cancellation must not spawn another child');
    const retry = shared.materializePreviewVideoFrame(input); queued.push(retry);
    for (const controller of slotOwners) controller.abort();
    for (const promise of slots) await assert.rejects(promise, { name: 'AbortError' });
    assert.ok(closed >= 3, 'cancellation waits for actual child close before returning');
    assert.ok(fs.existsSync((await bounded(retry)).absolutePath));
    assert.equal(spawned, 4, 'only the fresh reader starts a fourth decode');
    console.log('PASS real FFmpeg close, 3-slot queue, A+B last cancel and fresh reentry');
  } finally {
    for (const controller of slotOwners) controller.abort();
    await Promise.allSettled([...slots, ...queued]);
    childProcess.spawn = spawn; module.syncBuiltinESMExports();
  }
} finally {
  await shared.stopVideoPreviewJobs();
  await thumbnails.stopPreviewThumbnailWarmup();
  fs.rmSync(root, { recursive: true, force: true });
}
