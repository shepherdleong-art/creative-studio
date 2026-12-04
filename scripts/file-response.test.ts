import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileResponse } from '../lib/media-core/file-response.ts';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-stream-'));
const file = path.join(root, 'video.mp4');
const bytes = Buffer.alloc(256 * 1024, 7);
fs.writeFileSync(file, bytes);
for (const [range, status, size] of [['bytes=0-1023', 206, 1024], ['bytes=-500', 206, 500], ['bytes=262000-999999', 206, 144], ['bytes=999999-', 416, 0], ['bytes=100-1', 416, 0], ['bytes=-0', 416, 0], ['bytes=abc', 416, 0]] as const) {
  const result = fileResponse(new Request('http://localhost/video', { headers: { range } }), file, 'video/mp4');
  assert.equal(result.status, status, range);
  assert.equal((await result.arrayBuffer()).byteLength, size, range);
}
const full = fileResponse(new Request('http://localhost/video'), file, 'video/mp4');
assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
const previewEtag = full.headers.get('ETag')!;
const originalSource = fileResponse(new Request('http://localhost/video'), file, 'video/mp4', {
  etagParts: ['original-bytes'],
});
const h264Source = fileResponse(new Request('http://localhost/video', {
  headers: { Range: 'bytes=0-15', 'If-Range': originalSource.headers.get('ETag')! },
}), file, 'video/mp4', { etagParts: ['h264-preview'] });
assert.equal(h264Source.status, 200, 'a new source kind must invalidate old If-Range even for identical file stats');
assert.notEqual(originalSource.headers.get('ETag'), h264Source.headers.get('ETag'));
await originalSource.arrayBuffer();
await h264Source.arrayBuffer();
for (const options of [{ downloadName: '原片.mp4' }, { cacheControl: 'private, no-store' }]) {
  const download = fileResponse(new Request('http://localhost/video', {
    headers: { 'If-None-Match': previewEtag },
  }), file, 'video/mp4', options);
  assert.equal(download.status, 200, 'downloads and explicit no-store reads must never return 304');
  assert.match(download.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(download.headers.get('ETag'), null);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
}
console.log('PASS: streamed full file, seeks, suffix range, clipped end, invalid ranges.');
