import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { runFfmpeg } from '../lib/ffmpeg.ts';
import { materializePreviewVideoFrame } from '../lib/final-edit/video-frame.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'final-edit-video-frame-abort-'));
const storageRoot = path.join(root, 'storage');
const videoPath = path.join(storageRoot, 'videos', 'source.mp4');
fs.mkdirSync(path.dirname(videoPath), { recursive: true });
await runFfmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=640x360:rate=24',
  '-pix_fmt', 'yuv420p', '-y', videoPath,
], { timeoutMs: 20_000 });

const originalSpawn = childProcess.spawn;
let ffmpegSpawns = 0;
Object.defineProperty(childProcess, 'spawn', {
  configurable: true,
  writable: true,
  value: function spawn(command: string, ...args: unknown[]) {
    if (String(command).toLowerCase().includes('ffmpeg')) ffmpegSpawns += 1;
    return originalSpawn.call(childProcess, command, ...args as [string[], object]);
  },
});
module.syncBuiltinESMExports();

try {
  const controller = new AbortController();
  const pending = materializePreviewVideoFrame({
    storageRoot,
    sourcePath: videoPath,
    sourceFingerprint: 'a'.repeat(64),
    frameUs: 1_000_000,
    maxEdge: 480,
    signal: controller.signal,
  });
  for (let attempt = 0; attempt < 500 && ffmpegSpawns === 0; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(ffmpegSpawns, 1, 'preview extraction must start an ffmpeg child');
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
    'aborting prepare must reject the in-flight preview extraction',
  );
  const frameDir = path.join(storageRoot, '.preview-thumbnails', 'video-frames');
  assert.deepEqual(
    fs.existsSync(frameDir) ? fs.readdirSync(frameDir).filter((name) => name.endsWith('.webp')) : [],
    [],
    'aborted extraction must not publish a preview cache entry',
  );
} finally {
  Object.defineProperty(childProcess, 'spawn', {
    configurable: true,
    writable: true,
    value: originalSpawn,
  });
  module.syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

console.log('final-edit video frame abort tests passed');
