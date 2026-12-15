// npm run build 后运行 node scripts/one-click-film-employee.playwright.test.mjs。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import ffmpeg from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';
import JSZip from 'jszip';
import sharp from 'sharp';
import { chromium, expect } from '@playwright/test';
import { createUiAcceptanceApi } from './team-server/ui-acceptance-fixtures.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'one-click-film-employee-'));
const serverRoot = process.env.OCF_ACCEPTANCE_STANDALONE_DIR
  ? path.resolve(process.env.OCF_ACCEPTANCE_STANDALONE_DIR)
  : path.join(repo, '.next', 'standalone');
const useDev = process.env.OCF_ACCEPTANCE_DEV === '1';
const output = process.env.OCF_ACCEPTANCE_OUTPUT && path.resolve(process.env.OCF_ACCEPTANCE_OUTPUT);
const ffmpegPath = process.env.CREATIVE_STUDIO_FFMPEG || ffmpeg;
const ffprobePath = process.env.CREATIVE_STUDIO_FFPROBE || ffprobe.path;
const native = (exe, args) => execFileSync(exe, args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
const submitted = [];
const calls = new Map();
const autoRequests = [];
const imageRequests = [];
const localErrors = [];
const cosOrigin = 'https://cos.fixture.localhost';
const coverChannel = 'company-gateway-qiniuyun-gpt-image-2-6-flare';
const coverModel = 'qiniuyun/gpt-image-2.6-flare';
const coverColors = ['#4c2774', '#317951'];
// A 4:2:0 round trip shifts this warm swatch's dark palette by one RGB level.
const detailColor = '#c87828';
const coverPreference = '窗边柔光，产品居中偏下。';
let app, browser, fixture, page;
let serverLog = '';
let startupLog = '';
let stage = '启动';

async function listen(server) {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    });
    // Windows can allocate 10080, which both Fetch and browsers disallow for HTTP.
    if (port !== 10080) return port;
    await new Promise(resolve => server.close(resolve));
  }
}

function ff(args) { return native(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args]); }
function colors(file, values, durations, frequency, size) {
  const segments = values.flatMap((color, index) => ['-f', 'lavfi', '-i', `color=c=${color}:size=${size}:rate=24:duration=${durations[index]}`]);
  const video = values.map((_, index) => `[${index}:v]`).join('');
  const duration = durations.reduce((sum, value) => sum + value, 0);
  ff([...segments, '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    '-filter_complex', `${video}concat=n=${values.length}:v=1:a=0[v]`, '-map', '[v]', '-map', `${values.length}:a`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]);
}

function fixtureJson(request, response, json) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(json));
}

async function fixtures() {
  const assets = new Map();
  for (const [name, size] of [['draft', '216x288'], ['hd', '270x360']]) {
    const original = path.join(root, `${name}.mp4`);
    const candidate = path.join(root, `${name}-candidate.mp4`);
    colors(original, ['0x102040', '0xf0f0f0', '0x205040'], [6, 3, 6], 330, size);
    colors(candidate, ['0x404040', '0x6040c0', '0x707070'], [1, 3, 1], 990, size);
    assets.set(`${name}.mp4`, original);
    assets.set(`${name}-candidate.mp4`, candidate);
  }
  const redraw = path.join(root, 'redraw.mp4');
  colors(redraw, ['0x904020', '0x40a0c0', '0x202020'], [3, 5, 7], 770, '216x288');
  assets.set('redraw.mp4', redraw);
  const music = path.join(root, 'fixture-bgm.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=18', music]);
  const covers = await Promise.all(coverColors.map(background =>
    sharp({ create: { width: 540, height: 720, channels: 3, background } }).png().toBuffer()));
  return { assets, music, covers };
}

function mockProvider(media) {
  const objects = new Map();
  const imageJobs = new Map();
  const referenceBytes = value => {
    const signed = new URL(value);
    assert.equal(signed.origin, cosOrigin);
    assert.ok(/^[a-f0-9]{40}$/.test(signed.searchParams.get('q-signature') ?? ''), '参考图读取缺少有效签名');
    const uploaded = objects.get(signed.pathname);
    assert.ok(uploaded, '供应商收到已上传的参考图');
    return uploaded;
  };
  const referenceDigest = value => digest(referenceBytes(value));
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health/liveliness') {
        fixtureJson(req, res, { status: 'ok' });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/media/cover-')) {
        const bytes = media.covers[Number(path.basename(url.pathname, '.png').slice(6))];
        assert.ok(bytes, '未知的封面图片样本');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length });
        res.end(bytes);
        return;
      }
      if (url.pathname.startsWith('/media/')) {
        const file = media.assets.get(path.basename(url.pathname));
        if (!file) throw new Error('未知媒体样本');
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(file).size });
        fs.createReadStream(file).pipe(res);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/contents/generations/tasks/')) {
        const id = path.basename(url.pathname);
        const job = calls.get(id);
        assert.ok(job, '轮询必须使用已提交的任务标识');
        fixtureJson(req, res, { id, model: 'doubao-seedance-2-5-260628', status: 'succeeded',
          content: { video_url: `http://127.0.0.1:${fixture.address().port}/media/${job.media}` } });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/videos/')) {
        const job = imageJobs.get(path.basename(url.pathname));
        assert.ok(job, '必须轮询已受理的生图任务');
        job.polls += 1;
        fixtureJson(req, res, job.polls === 1 ? { id: job.id, status: 'processing' } : {
          id: job.id, status: 'completed',
          metadata: { url: `http://127.0.0.1:${fixture.address().port}/media/cover-${job.index}.png` },
        });
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (url.pathname.startsWith('/cos/')) {
        assert.ok(/(?:^|&)q-signature=[a-f0-9]{40}$/.test(req.headers.authorization ?? ''), 'COS 请求缺少有效签名');
        if (req.method === 'GET') {
          assert.equal(req.headers.range, 'bytes=0-0');
          const exists = objects.has(url.pathname.slice(4));
          res.writeHead(exists ? 206 : 404);
          res.end(exists ? objects.get(url.pathname.slice(4)).subarray(0, 1) : undefined);
        } else {
          assert.equal(req.method, 'PUT');
          const { format } = await sharp(bytes).metadata();
          const extension = { png: '.png', jpeg: '.jpg' }[format];
          assert.ok(extension, 'COS 测试素材须为 PNG 或 JPEG');
          assert.equal(req.headers['content-type'], `image/${format}`);
          assert.equal(path.basename(url.pathname), `${digest(bytes)}${extension}`);
          objects.set(url.pathname.slice(4), bytes);
          res.writeHead(200).end();
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/audio/transcriptions') {
        fixtureJson(req, res, { text: '这是原片旁白。', words: [
          { word: '这是', start: 1, end: 1.3 }, { word: '原片旁白。', start: 1.3, end: 2.8 },
        ] });
        return;
      }
      const body = JSON.parse(bytes.toString());
      if (req.method === 'POST' && url.pathname === '/v1/videos') {
        assert.equal(body.model, coverModel);
        assert.equal(body.response_format, 'png');
        assert.equal(body.size, '1440x1920');
        assert.match(body.prompt, /云朵床.*3:4/);
        assert.match(body.prompt, /米白布艺靠背和卧室/);
        assert.match(body.prompt, /窗边卧室/);
        assert.match(body.prompt, /顶部约 30% 留白/);
        assert.match(body.prompt, /不要生成装饰文字/);
        assert.ok(body.prompt.includes(coverPreference));
        assert.equal(body.images.length, 1);
        const referenceDigests = body.images.map(referenceDigest);
        const index = imageRequests.length;
        const id = `cover-fixture-${index + 1}`;
        imageJobs.set(id, { id, index, polls: 0 });
        imageRequests.push({ referenceDigests });
        fixtureJson(req, res, { id, status: 'queued' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/contents/generations/tasks') {
        const id = `film-fixture-${submitted.length + 1}`;
        const prompt = body.content.find((item) => item.type === 'text')?.text;
        const draftId = body.content.find((item) => item.type === 'draft_task')?.draft_task?.id;
        const draft = calls.get(draftId);
        if (draftId) assert.ok(draft, '高清必须引用之前提交的供应商样片标识');
        const isCandidate = draft?.isCandidate ?? (typeof prompt === 'string' && prompt.includes('重新生成正文第'));
        const mediaName = prompt?.includes('整条重抽') ? 'redraw.mp4' : `${draftId ? 'hd' : 'draft'}${isCandidate ? '-candidate' : ''}.mp4`;
        const info = { id, media: mediaName, isCandidate, request: body, prompt, draftId };
        if (isCandidate && !draftId) {
          const images = body.content.filter(item => item.type === 'image_url').map(item => referenceBytes(item.image_url.url));
          info.referenceDigests = images.map(digest);
          info.referenceDimensions = await Promise.all(images.map(async bytes => {
            const { width, height } = await sharp(bytes).metadata();
            return [width, height];
          }));
        }
        calls.set(id, info);
        submitted.push(info);
        fixtureJson(req, res, { id, status: 'queued' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const user = body.messages.find((message) => message.role === 'user')?.content;
        const text = typeof user === 'string' ? user : user.find((item) => item.type === 'text')?.text;
        const task = JSON.parse(text);
        if (task.task === 'select_product_panorama_cover_frame') {
          autoRequests.push(task.entryCode);
          assert.equal(task.productName, '云朵床');
          assert.equal(task.candidates.length, user.filter(item => item.type === 'image_url').length);
          if (task.entryCode === 'F02') {
            res.writeHead(451, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: '451', message: 'response filtered by content management policy' } }));
          } else {
            fixtureJson(req, res, { choices: [{ message: { content: JSON.stringify({ candidate: 2 }) } }] });
          }
          return;
        }
        if (text.includes('analyze_product_material_for_short_video')) {
          const analysis = task;
          assert.equal(user.filter((item) => item.type === 'image_url').length, analysis.tileCount);
          if (analysis.imageCount === 3) {
            res.writeHead(451, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: '451', message: "litellm.APIError: The response was filtered due to the prompt triggering Azure OpenAI's content management policy." } }));
            return;
          }
          if (analysis.imageCount === 1) {
            assert.ok(analysis.requirements.some((rule) => rule.startsWith('详情页可用于支撑具体功能主张')));
          }
          fixtureJson(req, res, { choices: [{ message: { content: JSON.stringify({
            productName: '云朵床',
            appearance: body.model === 'film-vision-alternate' ? '备用模型看到的布艺靠背' : '米白布艺靠背和卧室',
            sceneClues: '窗边卧室',
            points: [{ text: '坐到床边放松', kind: 'usage', sourcePageIndex: 0, tileRefs: ['tile_1'] },
              { text: '软包靠背可倚靠', kind: 'claim', sourcePageIndex: analysis.imageCount - 1, tileRefs: ['tile_1'] }],
          }) } }] });
        } else {
          const script = task;
          assert.equal(script.task, 'write_one_click_film_script');
          const take = script.previous ? '重写稿' : '初稿';
          fixtureJson(req, res, { choices: [{ message: { content: JSON.stringify({
            title: `${script.entry} ${take}`, angle: script.structure,
            outline: `${script.entry} ${take}大纲，坐到云朵床边并倚靠。`,
            narration: script.previous
              ? '忙完想歇会儿，我把脚抬上床，背后刚好有个地方能靠。'
              : script.entry === 'F01'
                ? '回家先在床边坐会儿，背一靠上软包，整个人都松下来了。'
                : '坐久了背后没支撑？往床头挪一挪，软靠背刚好托住。',
            shots: Array.from({ length: 6 }, (_, index) => `中近景｜侧跟｜${take}动作 ${index + 1}，自然倚靠床头。`),
          }) } }] });
        }
        return;
      }
      throw new Error(`未声明的样本请求 ${req.method} ${url.pathname}`);
    } catch (error) {
      localErrors.push(error.message);
      res.writeHead(500);
      res.end('invalid fixture request');
    }
  });
}

async function waitForReady(base) {
  let last = '';
  let errors = 0;
  for (let i = 0; i < 240; i++) {
    if (app.exitCode !== null) throw new Error(`团队服务提前退出 ${app.exitCode}`);
    try {
      const response = await fetch(`${base}/api/team/health/ready`, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) return;
      last = `HTTP ${response.status} ${(await response.text()).slice(0, 500)}`;
      if (response.status === 500) errors += 1;
    } catch { /* 等浏览器服务启动 */ }
    if (errors >= 3) throw new Error(`团队服务启动后无法读取健康检查。${last}`);
    await delay(500);
  }
  throw new Error(`隔离团队服务启动超时。${last}`);
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function responseBytes(url) {
  const response = await page.request.get(url);
  assert.equal(response.status(), 200, url);
  return response.body();
}
function metadata(file) {
  return JSON.parse(native(ffprobePath, ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', file]));
}
function pixelFrames(file) {
  return ff(['-i', file, '-an', '-vf', 'crop=8:8:4:120,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
}
function pixelsNear(left, right, tolerance = 6) {
  return left.length === right.length && [...left].every((value, index) => Math.abs(value - right[index]) <= tolerance);
}
const rgb = hex => Buffer.from(hex.slice(1), 'hex');
const dataImage = url => Buffer.from(url.split(',')[1], 'base64');
async function assertCardThumbnail(url, preview) {
  assert.match(new URL(url, 'http://localhost').pathname, /\/card-covers\/F\d{2}$/);
  const response = await page.request.get(url);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['cache-control'], /private, no-cache/);
  const etag = response.headers().etag;
  assert.ok(etag);
  assert.equal((await page.request.get(url, { headers: { 'If-None-Match': etag } })).status(), 304);
  const bytes = await response.body();
  const { width, height } = await sharp(bytes).metadata();
  assert.ok(Math.max(width, height) <= 240);
  const colors = image => sharp(image).resize(24, 24, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const [thumbnail, original] = await Promise.all([colors(bytes), colors(dataImage(preview))]);
  const difference = thumbnail.reduce((sum, value, index) => sum + Math.abs(value - original[index]), 0) / thumbnail.length;
  assert.ok(difference < 8, '低清封面应保留原取景');
}
async function coverHasColor(bytes, expected) {
  const pixel = await sharp(bytes).removeAlpha().resize(1, 1).raw().toBuffer();
  return pixelsNear(pixel, rgb(expected), 8);
}
async function assertCoverMatchesOpening(videoFile, coverBytes) {
  const frame = ff(['-i', videoFile, '-frames:v', '1', '-vf', 'scale=64:64:flags=area',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  const cover = await sharp(coverBytes).removeAlpha().resize(64, 64, { fit: 'fill' }).raw().toBuffer();
  assert.equal(frame.length, cover.length);
  const difference = [...frame].reduce((sum, value, index) => sum + Math.abs(value - cover[index]), 0) / frame.length;
  assert.ok(difference < 20, `配对封面须与正式片头合成画面一致，平均差 ${difference.toFixed(2)}`);
}
function assertCoveredExport(file, coverColor, bodyFile) {
  const streams = metadata(file).streams;
  const video = streams.find(stream => stream.codec_type === 'video');
  assert.equal(video.avg_frame_rate, '24/1');
  assert.equal(Number(video.nb_read_frames), 380);
  assert.ok(streams.some(stream => stream.codec_type === 'audio'));
  assertContinuousAudio(file, 20 / 24, true);
  const pixels = pixelFrames(file);
  for (let frame = 0; frame < 20; frame += 1) {
    assert.ok(pixelsNear(pixels.subarray(frame * 3, frame * 3 + 3), coverColor, 14), `片头第 ${frame} 帧须呈现选定封面`);
  }
  const framePixels = ff(['-ss', String(10 / 24), '-i', file, '-frames:v', '1', '-an',
    '-vf', 'scale=90:120', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  assert.equal(framePixels.length, 90 * 120 * 3);
  let overlayPixels = 0;
  for (let pixel = 0; pixel < 90 * 60; pixel += 1) {
    if (!pixelsNear(framePixels.subarray(pixel * 3, pixel * 3 + 3), coverColor, 28)) overlayPixels += 1;
  }
  assert.ok(overlayPixels > 30, `片头中点须呈现包装标题，差异像素 ${overlayPixels}`);
  const body = pixelFrames(bodyFile);
  for (const frame of [0, 143, 144, 215, 216, 359]) {
    assert.ok(pixelsNear(pixels.subarray((frame + 20) * 3, (frame + 21) * 3), body.subarray(frame * 3, (frame + 1) * 3), 14),
      `导出第 ${frame + 20} 帧须呈现正文第 ${frame} 帧`);
  }
  return { fps: video.avg_frame_rate, frames: Number(video.nb_read_frames), introOverlayPixels: overlayPixels };
}
function assertLocalEdit(original, edited) {
  const before = pixelFrames(original);
  const after = pixelFrames(edited);
  assert.equal(before.length, 360 * 3);
  assert.equal(after.length, before.length);
  for (let frame = 0; frame < 360; frame += 1) {
    const slice = (bytes) => bytes.subarray(frame * 3, frame * 3 + 3);
    assert.equal(pixelsNear(slice(before), slice(after)), frame < 144 || frame >= 216, `换镜帧 ${frame}`);
  }
}
function tone(file, start, frequency) {
  const samples = ff(['-ss', String(start), '-i', file, '-t', '0.12', '-vn', '-ac', '1', '-ar', '12000', '-f', 's16le', 'pipe:1']);
  let real = 0, imaginary = 0;
  for (let i = 0; i < samples.length / 2; i++) {
    const sample = samples.readInt16LE(i * 2);
    const radians = 2 * Math.PI * frequency * i / 12000;
    real += sample * Math.cos(radians);
    imaginary += sample * Math.sin(radians);
  }
  return Math.hypot(real, imaginary) / (samples.length / 2);
}
function assertContinuousAudio(file, offset, bgm = false) {
  for (const second of [5.6, 5.96, 6.5, 8.96, 9.1, 12.4, 14.72]) {
    const original = tone(file, second + offset, 330);
    assert.ok(original > 250, `原声在 ${second}s 丢失`);
    assert.ok(tone(file, second + offset, 990) < original / 25, `在 ${second}s 听到候选音轨`);
    if (bgm) assert.ok(tone(file, second + offset, 550) > 45, `在 ${second}s 没有配乐`);
  }
  for (const cut of [6, 9]) {
    const samples = ff(['-ss', String(cut + offset - 0.1), '-i', file, '-t', '0.2',
      '-vn', '-ac', '1', '-ar', '12000', '-f', 's16le', 'pipe:1']);
    assert.ok(samples.length >= 4800, `${cut}s 接缝缺少音频样本`);
    for (let start = 0; start < 2400; start += 120) {
      let power = 0;
      for (let sample = start; sample < start + 120; sample += 1) power += samples.readInt16LE(sample * 2) ** 2;
      assert.ok(Math.sqrt(power / 120) > 500, `${cut}s 接缝第 ${start / 12} ms 出现静音`);
    }
  }
}

function assertPackagedVisuals(file, code, firstPoint) {
  const width = 90;
  const height = 120;
  const gray = ff(['-i', file, '-an', '-vf', `scale=${width}:${height}`, '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']);
  assert.equal(gray.length, width * height * 380);
  const changed = (left, right, top, bottom) => {
    let count = 0;
    for (let pixel = top * width; pixel < bottom * width; pixel += 1) {
      if (Math.abs(gray[left * width * height + pixel] - gray[right * width * height + pixel]) > 18) count += 1;
    }
    return count;
  };
  const coverPixels = changed(19, 20, 0, height);
  assert.ok(coverPixels > 250, `${code} 第 19 帧有封面，第 20 帧切回正文，变化像素 ${coverPixels}`);
  const captionPixels = changed(42, 52, 90, 116);
  assert.ok(captionPixels > 12, `${code} 对时后的字幕没有烧进画面，变化像素 ${captionPixels}`);
  assert.ok(firstPoint, `${code} 没有已保存的花字`);
  // 花字时间以正文为起点。导出加了 20 帧封面，极简模板的入场动画为 0.3 秒。
  const beforePointFrame = 20 + Math.max(0, Math.ceil(firstPoint.startSec * 24) - 1);
  const visiblePointSec = Math.max(firstPoint.startSec, 0.15) + 0.45;
  assert.ok(visiblePointSec < firstPoint.endSec, `${code} 的第一条花字区间过短，无法取样`);
  const visiblePointFrame = 20 + Math.round(visiblePointSec * 24);
  const decorationPixels = changed(beforePointFrame, visiblePointFrame, 19, 70);
  if (code === 'F02') {
    assert.ok(changed(20, beforePointFrame, 19, 70) < 10, 'F02 的第一条花字早于保存的入点出现');
  }
  assert.ok(decorationPixels > 25, `${code} 的包装没有花字，变化像素 ${decorationPixels}`);
  return { coverPixels, captionPixels, decorationPixels };
}

async function assertPlayable(video) {
  await expect.poll(() => video.evaluate((element) => element.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  await video.evaluate(async (element) => { element.muted = true; await element.play(); });
  await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeGreaterThan(0.08);
  await video.evaluate((element) => element.pause());
}

async function assertReachable(...buttons) {
  for (const [width, height] of [[1536, 864], [1280, 720], [1024, 720]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
      for (const button of buttons) await button.click({ trial: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, `${width}×${height} ${theme}`);
    }
  }
  await page.setViewportSize({ width: 1536, height: 864 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
}

async function assertPackagingCardsPage() {
  const heading = page.getByText('成片卡片', { exact: true });
  const groupHeading = heading.locator('xpath=..');
  await expect(heading).toBeVisible();
  await expect(page.getByText('包装设置', { exact: true })).toHaveCount(0);
  await expect(page.getByText('应用设置到全部草稿', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '返回成片卡片' })).toHaveCount(0);
  for (const [width, height] of [[1536, 864], [1280, 720], [1024, 720]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
      await expect(heading).toBeVisible();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true,
        `${width}x${height} ${theme} 成片卡片页不得横向溢出`);
      const main = await groupHeading.locator('xpath=..').boundingBox();
      const container = await groupHeading.locator('xpath=../..').boundingBox();
      assert.ok(main && container && main.width / container.width > 0.95,
        `${width}x${height} ${theme} 成片卡片主区须占满包装页宽度`);
    }
  }
  await page.setViewportSize({ width: 1536, height: 864 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
}

async function assertOtherSoundModes(media) {
  const priorRoot = process.env.CREATIVE_STUDIO_DATA_ROOT;
  process.env.CREATIVE_STUDIO_DATA_ROOT = root;
  try {
    register('./typescript-extension-loader.mjs', import.meta.url);
    const { renderFilmBody } = await import('../lib/one-click-film/composition.ts');
    const narrationPath = 'fixture-tts.wav';
    ff(['-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=15', path.join(root, 'storage', narrationPath)]);
    const local = { id: 'local', videoJobId: 'local', file: media.assets.get('draft-candidate.mp4'), start: 144, end: 216, trim: 24, whole: false };
    const whole = { id: 'redraw', videoJobId: 'redraw', file: media.assets.get('redraw.mp4'), start: 0, end: 360, trim: 0, whole: true };
    const { countFilmFrames } = await import('../lib/one-click-film/frames.ts');
    const short = path.join(root, 'two-picture-five-audio.mp4');
    ff(['-f', 'lavfi', '-i', 'color=white:s=64x64:r=24:d=2', '-f', 'lavfi', '-i', 'anullsrc=d=5',
      '-c:v', 'libx264', '-c:a', 'aac', short]);
    assert.equal(await countFilmFrames(short), 48);
    await assert.rejects(renderFilmBody({
      originalVideoJobId: 'original', originalPath: media.assets.get('draft.mp4'), frames: 360, snapshot: {},
      edits: [{ ...local, file: short, trim: 0 }],
    }, path.join(root, 'short-edit.mp4')), /校验失败/);
    for (const [name, snapshot, edits, expected] of [
      ['tts-local', { soundMode: 'tts', narrationPath }, [local], [330, 660]],
      ['tts-redraw', { soundMode: 'tts', narrationPath }, [whole, local], [660, 770]],
      ['no-voice', { soundMode: 'none' }, [whole, local], [770]],
    ]) {
      const file = path.join(root, `${name}.mp4`);
      await renderFilmBody({
        entryId: 'fixture', entryCode: 'F01', jobId: 'fixture', originalVideoJobId: 'original',
        originalPath: media.assets.get('draft.mp4'), frames: 360, draft: false, approved: true,
        hdApproved: false, signature: 'fixture', snapshot, edits,
      }, file);
      for (const second of [0.2, 5.96, 6.5, 8.96, 9.2, 14.72]) {
        for (const hz of [330, 660, 770, 990]) {
          const power = tone(file, second, hz);
          assert.ok(expected.includes(hz) ? power > 500 : power < 80, `${name}: ${second}s / ${hz}Hz / ${power}`);
        }
      }
    }
  } finally {
    if (priorRoot === undefined) delete process.env.CREATIVE_STUDIO_DATA_ROOT;
    else process.env.CREATIVE_STUDIO_DATA_ROOT = priorRoot;
  }
}

try {
  const media = await fixtures();
  fixture = mockProvider(media);
  const fixturePort = await listen(fixture);
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const vendor = `http://127.0.0.1:${fixturePort}`;
  fs.writeFileSync(path.join(root, 'config.yaml'), 'model_list: []\n');
  fs.mkdirSync(path.join(root, 'storage', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, 'storage', 'run', 'stack.json'), JSON.stringify({
    litellmPid: process.pid, proxyPort: fixturePort, startedAt: new Date().toISOString(),
  }));
  // Keep signing and transport in production code. Redirect only the test COS origin to the fixture.
  const cosTransport = path.join(root, 'cos-transport.cjs');
  fs.writeFileSync(cosTransport, `
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== ${JSON.stringify(cosOrigin)}) return fetchOriginal(input, init);
      return fetchOriginal(${JSON.stringify(vendor + '/cos')} + url.pathname + url.search, { ...init, redirect: 'error' });
    };
  `);
  const env = Object.fromEntries(['Path', 'PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE', 'ProgramFiles']
    .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  // Exercise the render-only retry once, then let the real HyperFrames CLI produce the overlay.
  const portFailure = path.join(root, 'renderer-port-failure.cjs');
  const portMarker = path.join(root, 'renderer-port-failed');
  const paletteLog = path.join(root, 'rendered-palettes.jsonl');
  fs.writeFileSync(portFailure, `
    const path = require('node:path');
    if (path.basename(process.argv[1] || '') === 'hyperframes.mjs' && process.argv[2] === 'render') {
      const fs = require('node:fs');
      const html = fs.readFileSync(path.join(process.argv[3], 'index.html'), 'utf8');
      const palette = html.split('window.__palette=')[1]?.split(';</script>')[0];
      if (palette) fs.appendFileSync(${JSON.stringify(paletteLog)}, JSON.stringify(JSON.parse(palette)) + '\\n');
      if (!fs.existsSync(${JSON.stringify(portMarker)})) {
        fs.writeFileSync(${JSON.stringify(portMarker)}, 'once');
        process.stderr.write('net::ERR_UNSAFE_PORT at http://localhost:1719/index.html');
        process.exit(1);
      }
    }
  `);
  Object.assign(env, {
    NODE_OPTIONS: [path.join(repo, 'scripts', 'team-server', 'no-external-network.cjs'), portFailure, cosTransport]
      .map((file) => '--require=' + JSON.stringify(file)).join(' '),
    NEXT_TELEMETRY_DISABLED: '1', HOSTNAME: '127.0.0.1', PORT: String(port),
    CREATIVE_STUDIO_DATA_ROOT: root, CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
    CREATIVE_STUDIO_PORT: String(port), CREATIVE_STUDIO_DEPLOYMENT_ID: 'one-click-film-employee',
    CREATIVE_STUDIO_TRUSTED_ORIGIN: base, CREATIVE_STUDIO_TEAM_LOCAL_HTTP: '1',
    CREATIVE_STUDIO_LITELLM_PORT: String(fixturePort),
    CREATIVE_STUDIO_COS_DOMAIN: new URL(cosOrigin).hostname,
    CREATIVE_STUDIO_COS_SECRET_ID: 'isolated-film-cos-id', CREATIVE_STUDIO_COS_SECRET_KEY: 'isolated-film-cos-key',
    CREATIVE_STUDIO_EXPORT_ENCODER: 'cpu', CREATIVE_STUDIO_FFMPEG: ffmpegPath, CREATIVE_STUDIO_FFPROBE: ffprobePath,
    FINAL_EDIT_ALIGNMENT_BASE_URL: vendor, FINAL_EDIT_ALIGNMENT_API_KEY: 'isolated-film-fixture',
  });
  const initial = spawnSync(process.execPath, ['scripts/team-server/init-admin.mjs', '--employee-id', 'film-admin', '--name', '验收管理员'],
    { cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.equal(initial.status, 0, initial.stderr);
  const credential = /一次性凭据（仅显示本次）：(\S+)/.exec(initial.stdout)?.[1];
  assert.ok(credential);
  const args = useDev ? [fileURLToPath(import.meta.resolve('next/dist/bin/next')), 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(port)]
    : [path.join(serverRoot, 'server.js')];
  app = spawn(process.execPath, args, { cwd: useDev ? repo : serverRoot, env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk) => {
    startupLog = (startupLog + chunk).slice(0, 9000);
    serverLog = (serverLog + chunk).slice(-9000);
  });
  await waitForReady(base);
  const db = new Database(path.join(root, 'data', 'workbench.db'));
  try {
    db.prepare(`INSERT INTO video_providers (id,name,type,baseUrlEnv,apiKeyEnv,modelEnv,defaultModel,baseUrl,apiKey)
      VALUES ('film-video','验收 Seedance 2.5','jimeng','','','','doubao-seedance-2-5-260628',?,'isolated-film-fixture')`).run(vendor);
    db.prepare(`INSERT INTO script_providers (id,name,type,apiStyle,baseUrl,apiKey,model,enabled,supportsVision,isBuiltin)
      VALUES ('film-vision','00 验收识图与脚本','openai-compatible','openai-compatible',?,'isolated-film-fixture','film-vision',1,1,0),
             ('film-vision-alternate','01 验收备用识图','openai-compatible','openai-compatible',?,'isolated-film-fixture','film-vision-alternate',1,1,0)`).run(vendor, vendor);
    db.prepare(`INSERT INTO providers (id,name,type,baseUrl,apiKey,model,enabled)
      VALUES (?, '验收 GPT Image 2.6 Flare', 'gateway-task-image', ?, 'isolated-film-image', ?, 1)
      ON CONFLICT(id) DO UPDATE SET baseUrl=excluded.baseUrl, apiKey=excluded.apiKey, enabled=1`).run(coverChannel, vendor, coverModel);
  } finally { db.close(); }
  const api = createUiAcceptanceApi(base);
  const admin = await api.activate('film-admin', credential, randomUUID());
  const pools = await api.json(admin, '/api/team/pools');
  const changes = ['llm:remote', 'tts:remote'].map((poolKey) => {
    const requirement = pools.requirements.find((item) => item.poolKey === poolKey);
    assert.ok(requirement?.mappingSnapshot, `缺少 ${poolKey} 的验收映射`);
    return { action: 'upsert', poolKey, kind: 'remote', capacity: 4, enabled: true,
      mappingSnapshot: requirement.mappingSnapshot, expectedVersion: requirement.poolVersion ?? 0 };
  });
  changes.push({ action: 'bind-media-upstream', entityType: 'video', entityId: 'film-video',
    poolKey: 'media:one-click-film-fixture', capacity: 4, expectedVersion: 0 });
  changes.push({ action: 'bind-media-upstream', entityType: 'image', entityId: coverChannel,
    poolKey: 'media:one-click-film-cover-fixture', capacity: 4, expectedVersion: 0 });
  await api.json(admin, '/api/team/pools', 'POST', { changes });
  const employee = async (id, displayName) => {
    const created = await api.json(admin, '/api/team/users', 'POST', { employeeId: id, displayName, role: 'employee' }, 201);
    if (id === 'film-employee') {
      // The script and video fixtures have no configured price. Set policy through the admin API.
      const endpoint = `/api/team/members/${created.user.id}/policy`;
      const policy = await api.json(admin, endpoint);
      await api.json(admin, endpoint, 'PATCH', {
        unlimited: true, personalConcurrency: policy.personalConcurrency,
        concurrencyMode: policy.concurrencyMode, paused: false, expectedVersion: policy.version,
      });
    }
    return { ...await api.activate(id, created.credential, randomUUID()), userId: created.user.id };
  };
  const member = await employee('film-employee', '验收剪辑师');
  const stranger = await employee('film-stranger', '无权员工');
  const music = new FormData();
  music.set('files', new File([fs.readFileSync(media.music)], '验收配乐.wav', { type: 'audio/wav' }));
  const bgm = await api.raw(admin, '/api/team/public-resources/bgm', { method: 'POST', body: music });
  assert.ok(bgm.ok, await bgm.text());
  browser = await chromium.launch({ ...(process.env.OCF_ACCEPTANCE_CHROME ? { executablePath: process.env.OCF_ACCEPTANCE_CHROME } : {}) });
  const context = await browser.newContext({ baseURL: base, viewport: { width: 1536, height: 864 }, acceptDownloads: true });
  await context.addCookies(member.cookies.map((pair) => {
    const equal = pair.indexOf('=');
    return { name: pair.slice(0, equal), value: pair.slice(equal + 1), url: base };
  }));
  page = await context.newPage();
  page.setDefaultTimeout(45_000);
  let expectedAnalysisFailure = '';
  page.on('pageerror', error => localErrors.push(error.message));
  page.on('response', (response) => {
    const pathname = new URL(response.url()).pathname;
    if (response.status() === 502 && pathname === expectedAnalysisFailure && response.request().method() === 'POST') {
      expectedAnalysisFailure = '';
      return;
    }
    if (response.status() >= 400 && pathname.startsWith('/api/one-click-film/')) {
      void response.text().then((body) => { localErrors.push(`HTTP ${response.status()} ${pathname} ${body.slice(0, 300)}`); }).catch(() => {});
    }
  });

  stage = '员工首页创建项目和上传';
  await page.goto('/');
  await page.getByRole('link', { name: /一键成片/ }).click();
  await page.getByLabel('店铺').selectOption('B店');
  await page.getByLabel('型号').fill('OCF-16');
  await page.getByLabel('类型').selectOption('AI种草');
  await expect(page.getByRole('textbox', { name: '剪辑师', exact: true })).toHaveValue('验收剪辑师');
  await page.getByRole('button', { name: '创建并准备素材' }).click();
  await page.waitForURL(/\/one-click-film\/(?!new$)[\w-]+$/);
  const projectId = new URL(page.url()).pathname.split('/').at(-1);
  assert.ok([403, 404].includes((await api.raw(stranger, `/api/one-click-film/${projectId}`)).status), '项目读取必须拒绝无权限员工');
  await assertReachable(page.getByRole('button', { name: '拖入或选择场景图' }), page.getByRole('button', { name: '拖入或选择详情页' }));
  if (output) await page.screenshot({ path: path.join(output, 'ui-upload-empty.png'), animations: 'disabled' });
  const image = async (background) => sharp({ create: { width: 540, height: 720, channels: 3, background } }).png().toBuffer();
  const dropImage = async (region, filename, buffer) => {
    const transfer = await page.evaluateHandle(({ filename, bytes }) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], filename, { type: 'image/png' }));
      return data;
    }, { filename, bytes: Array.from(buffer) });
    try {
      await region.dispatchEvent('dragenter', { dataTransfer: transfer });
      await expect(region).toHaveAttribute('data-drag-over', 'true');
      await region.dispatchEvent('dragover', { dataTransfer: transfer });
      await region.dispatchEvent('drop', { dataTransfer: transfer });
      await expect(region.getByRole('img', { name: filename })).toBeVisible();
      await expect(region).toHaveAttribute('data-drag-over', 'false');
    } finally { await transfer.dispose(); }
  };
  const sceneImage = await image('#667788');
  const detailImage = await image(detailColor);
  await dropImage(page.getByRole('region', { name: '场景图', exact: true }), '场景样图.png', sceneImage);
  await dropImage(page.getByRole('region', { name: '详情页', exact: true }), '详情样图.png', detailImage);
  await page.getByLabel('添加详情页').setInputFiles({ name: '待移除.png', mimeType: 'image/png', buffer: await image('#cccccc') });
  await page.getByRole('button', { name: '移除 待移除.png' }).click();
  await expect(page.getByRole('img', { name: '待移除.png' })).toHaveCount(0);
  if (output) await page.screenshot({ path: path.join(output, 'ui-upload.png') });
  const imagePath = await page.getByRole('img', { name: '场景样图.png' }).getAttribute('src');
  assert.ok([403, 404].includes((await api.raw(stranger, imagePath)).status), '素材读取必须拒绝无权限员工');
  const analysisPost = (response) => response.url().endsWith('/analysis') && response.request().method() === 'POST';
  await dropImage(page.getByRole('region', { name: '详情页', exact: true }), '审核样图.png', await image('#aa9999'));
  const sceneChoices = page.getByRole('region', { name: '场景图', exact: true }).getByRole('checkbox');
  const detailChoices = page.getByRole('region', { name: '详情页', exact: true }).getByRole('checkbox');
  await expect(sceneChoices).toHaveCount(1);
  await expect(detailChoices).toHaveCount(2);
  await expect.poll(() => sceneChoices.evaluateAll((items) => items.every((item) => item.checked))).toBe(true);
  await expect.poll(() => detailChoices.evaluateAll((items) => items.every((item) => item.checked))).toBe(true);
  expectedAnalysisFailure = `/api/one-click-film/${projectId}/analysis`;
  const refused = page.waitForResponse(analysisPost);
  await page.getByRole('button', { name: /分析 3 份素材/ }).click();
  const rejection = await refused;
  assert.equal(rejection.status(), 502);
  const refusedAnalysis = (await rejection.json()).analysis;
  assert.match(refusedAnalysis.errorMessage, /上游内容审核拒绝/);
  assert.equal(refusedAnalysis.sourceImageIds.length, 3);
  await expect(page.getByText('上游内容审核拒绝了本次分析', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回到上传素材', exact: true }).click();
  await expect(page.getByRole('button', { name: /分析 3 份素材/ })).toBeEnabled();
  await expect(page.getByRole('img', { name: '审核样图.png' })).toBeVisible();
  await page.getByRole('button', { name: '移除 审核样图.png', exact: true }).click();
  await expect(page.getByRole('img', { name: '审核样图.png' })).toHaveCount(0);
  await page.getByRole('button', { name: '移除 场景样图.png', exact: true }).click();
  await expect(page.getByRole('img', { name: '场景样图.png' })).toHaveCount(0);
  const detailOnly = page.waitForResponse(analysisPost);
  await page.getByRole('button', { name: /分析 1 份素材/ }).click();
  const detailOnlyResponse = await detailOnly;
  assert.equal(detailOnlyResponse.ok(), true);
  const singlePage = (await detailOnlyResponse.json()).analysis;
  assert.equal(singlePage.sourceImageIds.length, 1);
  assert.equal(singlePage.points.find((point) => point.text === '软包靠背可倚靠').kind, 'claim');
  await expect(page.getByText('本次来源', { exact: true })).toBeVisible();
  await expect(page.getByText('详情样图.png', { exact: true })).toBeVisible();
  await expect(page.getByText('场景样图.png', { exact: true })).toHaveCount(0);
  await expect(page.getByText('审核样图.png', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '回到上传素材', exact: true }).click();
  await dropImage(page.getByRole('region', { name: '场景图', exact: true }), '场景样图.png', sceneImage);
  await expect(page.getByRole('button', { name: /分析 2 份素材/ })).toBeEnabled();
  await page.getByRole('button', { name: '查看已有结果' }).click();
  const analyzed = page.waitForResponse(analysisPost);
  await page.getByRole('button', { name: '重新分析', exact: true }).click();
  const analysisResponse = await analyzed;
  const analysisResult = await analysisResponse.json();
  assert.equal(analysisResponse.ok(), true, analysisResult.message);
  assert.equal(analysisResult.analysis.sourceImageIds.length, 2, '重新分析必须使用当前全部素材');
  await expect(page.getByText('分析 v3', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回到上传素材', exact: true }).click();
  const analysisModel = page.getByRole('combobox', { name: '分析模型', exact: true });
  await analysisModel.selectOption('film-vision-alternate');
  const alternate = page.waitForResponse(analysisPost);
  await page.getByRole('button', { name: /分析 2 份素材/ }).click();
  const alternateResponse = await alternate;
  assert.equal(alternateResponse.ok(), true);
  const alternateAnalysis = (await alternateResponse.json()).analysis;
  assert.equal(alternateAnalysis.model, 'film-vision-alternate');
  assert.equal(alternateAnalysis.appearance, '备用模型看到的布艺靠背');
  assert.notEqual(alternateAnalysis.id, analysisResult.analysis.id);
  assert.deepEqual(alternateAnalysis.sourceImageIds, analysisResult.analysis.sourceImageIds);
  await expect(page.getByText('分析 v4', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回到上传素材', exact: true }).click();
  await analysisModel.selectOption('film-vision');
  const originalModel = page.waitForResponse(analysisPost);
  await page.getByRole('button', { name: /分析 2 份素材/ }).click();
  const originalModelResponse = await originalModel;
  assert.equal(originalModelResponse.ok(), true);
  const reusedAnalysis = await originalModelResponse.json();
  assert.equal(reusedAnalysis.reused, true);
  assert.equal(reusedAnalysis.analysis.id, analysisResult.analysis.id);
  await expect(page.getByText('分析 v3', { exact: true })).toBeVisible();
  await expect(page.getByText('坐到床边放松', { exact: true }).or(page.locator('input[value="坐到床边放松"]')).first()).toBeVisible();
  await page.getByTestId('one-click-film-confirm').click();
  console.log('通过：素材默认勾选参与分析；451 显示审核原因并保留原图；重新分析使用当前全部素材，单张详情页支持功能卖点。');

  stage = '脚本手改与单条重做';
  await expect(page.getByRole('heading', { name: '生成脚本', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '继续生成视频' })).toBeDisabled();
  await assertReachable(page.getByRole('button', { name: '应用设置并生成脚本' }));
  await page.getByLabel('视频结构', { exact: true }).selectOption('individual');
  await page.getByLabel('F01 结构').selectOption('scene');
  await page.getByLabel('F02 结构').selectOption('problem');
  await page.getByRole('button', { name: '应用设置并生成脚本' }).click();
  const workspace = () => api.json(member, `/api/one-click-film/${projectId}`);
  await expect.poll(async () => (await workspace()).entries.length, { timeout: 45_000 }).toBe(2);
  const scriptTitle = '靠垫整理后的舒适一角';
  await expect(page.getByLabel('封面主标题')).toHaveValue(/^F01 /);
  await page.getByLabel('封面主标题').fill(scriptTitle);
  await page.locator('textarea').first().fill('F01 手编大纲，坐在床边。');
  await page.locator('textarea').nth(1).fill('F01 手编原生画外音，今天在床边歇一会儿。');
  await page.getByRole('button', { name: /查看与编辑/ }).click();
  const editPrompt = page.locator('textarea').last();
  await editPrompt.fill((await editPrompt.inputValue()) + '\nF01 手编分镜：人物轻轻整理靠垫。');
  await page.getByRole('button', { name: /确认本条|确认脚本/ }).click();
  await expect.poll(async () => (await workspace()).entries[0].status).toBe('confirmed');
  const before = (await workspace()).entries;
  assert.equal(before[0].title, scriptTitle);
  await page.getByRole('button', { name: /^F02/ }).click();
  await page.getByRole('button', { name: '重新生成本条' }).click();
  await expect.poll(async () => (await workspace()).entries[1].scriptRevision).toBe(before[1].scriptRevision + 1);
  const revised = (await workspace()).entries;
  for (const key of ['id', 'title', 'outline', 'narration', 'promptText', 'scriptConfirmedAt']) assert.equal(revised[0][key], before[0][key]);
  for (const key of ['title', 'outline', 'narration', 'promptText']) assert.notEqual(revised[1][key], before[1][key]);
  assert.equal(revised[1].status, 'pending');
  await page.getByRole('button', { name: /确认本条|确认脚本/ }).click();
  await page.getByRole('button', { name: '继续生成视频' }).click();
  console.log('通过：手改 F01，再独立重写 F02，F01 确认稿逐字保留。');

  stage = '样片生成和实际切点';
  await page.getByLabel('视频通道').selectOption('film-video');
  await page.getByLabel('生成模式').selectOption('draft');
  await assertReachable(page.getByRole('button', { name: '核对 F02 提示词' }), page.getByTestId('one-click-film-generate'));
  await page.route('**/one-click-film/*/generation', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const [first, replay] = await Promise.all([route.fetch(), route.fetch()]);
    assert.equal(first.status(), 200);
    assert.equal(replay.status(), 200);
    await route.fulfill({ response: first });
  });
  await page.getByTestId('one-click-film-generate').click();
  await page.getByRole('button', { name: '审片 F02' }).waitFor({ timeout: 120_000 });
  const preview = page.locator('video[aria-label$="编辑预览"]');
  const openPackaging = (code) => page.getByRole('button', { name: `打开 ${code} 预览与编辑` }).click();
  await page.getByRole('button', { name: '审片 F01' }).click();
  await expect(preview).toBeVisible();
  await page.getByRole('button', { name: '返回成片卡片' }).click();
  await assertPackagingCardsPage();
  await page.getByRole('tab', { name: /生成视频/ }).click();
  await page.getByRole('tab', { name: /审片与导出/ }).click();
  await assertPackagingCardsPage();
  await page.getByRole('tab', { name: /生成视频/ }).click();
  if (output) {
    await page.getByRole('heading', { name: '整条生成，自动识别镜头' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'ui-generation.png') });
  }
  assert.equal(submitted.length, 2);
  const scripts = (await workspace()).entries;
  for (const script of scripts) assert.ok(submitted.some((job) => job.request.draft === true && job.prompt === script.promptText));
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: /^F02/ }) })
    .getByRole('button', { name: /^镜头 2/ }).click();
  await expect(preview).toBeVisible();
  await assertPlayable(preview);
  stage = '自动挑选全景与 451 回退';
  const packagingEndpoint = `/api/one-click-film/${projectId}/packaging`;
  const readPackaging = () => api.json(member, packagingEndpoint).then(result => result.packaging);
  const packagingState = async code => (await readPackaging()).find(item => item.entryCode === code);
  const waitForAuto = (code, status) => expect.poll(async () => (await packagingState(code))?.autoCover?.status,
    { timeout: 90_000 }).toBe(status);
  await waitForAuto('F01', 'ready');
  await waitForAuto('F02', 'fallback');
  const initialF01 = (await packagingState('F01')).autoCover;
  const initialF02 = (await packagingState('F02')).autoCover;
  assert.ok(initialF01.media.frame >= 144 && initialF01.media.frame < 216);
  assert.equal(initialF02.reason, 'content_filtered');
  assert.equal(initialF02.media.frame, 0);
  assert.deepEqual(autoRequests.toSorted(), ['F01', 'F02']);
  assert.equal(imageRequests.length, 0, '原片生成不得自动触发生图');
  assert.ok(await coverHasColor(await responseBytes(`${packagingEndpoint}?cover=F01`), '#f0f0f0'), 'F01 自动封面来自第二镜');
  assert.ok(await coverHasColor(await responseBytes(`${packagingEndpoint}?cover=F02`), '#102040'), 'F02 自动封面回退到首帧');
  await page.getByRole('tab', { name: '花字包装', exact: true }).click();
  await expect(page.getByText('默认首帧', { exact: true })).toBeVisible();
  await page.getByRole('region', { name: '封面底图' }).getByRole('button', { name: '更换封面' }).click();
  const retryAuto = page.getByRole('button', { name: '重新自动挑选', exact: true });
  await expect(retryAuto).toBeEnabled();
  await retryAuto.click();
  await expect.poll(async () => (await packagingState('F02')).autoCover.attempt).toBe(initialF02.attempt + 1);
  await waitForAuto('F02', 'fallback');
  await expect(page.getByText('视觉服务内容审核未通过，使用正文首帧。', { exact: true })).toBeVisible();
  assert.deepEqual(autoRequests.toSorted(), ['F01', 'F02', 'F02']);
  const policyEndpoint = `/api/team/members/${member.userId}/policy`;
  const setVisionPolicy = async (allowedModels, monthlyLimitMinor = null) => {
    const policy = await api.json(admin, policyEndpoint);
    await api.json(admin, policyEndpoint, 'PATCH', {
      unlimited: monthlyLimitMinor === null, monthlyLimitMinor, personalConcurrency: policy.personalConcurrency, concurrencyMode: policy.concurrencyMode,
      paused: false, expectedVersion: policy.version, allowedModels,
    });
  };
  await setVisionPolicy([coverModel]);
  await retryAuto.click();
  await expect.poll(async () => (await packagingState('F02')).autoCover.reason, { timeout: 90_000 }).toBe('model_forbidden');
  await expect(page.getByText('当前账号没有视觉模型权限，使用正文首帧。', { exact: true })).toBeVisible();
  await expect(retryAuto).toBeEnabled();
  await setVisionPolicy(null, 0);
  await retryAuto.click();
  // The fixture model has no verified price, so a limited budget blocks it before submission.
  await expect.poll(async () => (await packagingState('F02')).autoCover.reason, { timeout: 90_000 }).toBe('policy_denied');
  await expect(retryAuto).toBeEnabled();
  const ledger = new Database(path.join(root, 'data', 'workbench.db'), { readonly: true });
  try {
    const refusals = ledger.prepare(`SELECT status,waitReason,currentPermitId FROM execution_operations
      WHERE actorId=? AND step='select-cover-frame' AND waitReason IN ('model_forbidden','pricing_required')
      ORDER BY readySeq`).all(member.userId);
    assert.deepEqual(refusals, ['model_forbidden','pricing_required'].map(waitReason => ({
      status: 'failed', waitReason, currentPermitId: null,
    })));
  } finally { ledger.close(); }
  await setVisionPolicy(null);
  assert.equal(autoRequests.length, 3, '已拒绝的挑帧请求不能在权限恢复后自动重发');
  await page.getByRole('tab', { name: '镜头', exact: true }).click();
  console.log('通过：员工自动封面选中第二镜，451 回退正文首帧，显式重挑后仍可进入审片。');
  stage = '真实切点调整';
  const originalUrl = await preview.getAttribute('src');
  const original = path.join(root, 'original-f02.mp4');
  fs.writeFileSync(original, await responseBytes(originalUrl));
  const secondShot = page.getByRole('button', { name: '镜头 02', exact: true });
  await expect(secondShot).toHaveAttribute('aria-current', 'true');
  await expect(page.getByText('6.00–9.00 秒', { exact: true })).toBeVisible();
  const playhead = page.getByRole('slider', { name: '审片时间轴播放头' });
  const split = page.getByRole('button', { name: '在播放头处切分' });
  await secondShot.click();
  await expect(split).toBeDisabled();
  const sliderBox = await playhead.boundingBox();
  const y = sliderBox.y + sliderBox.height / 2;
  const x = (fraction) => sliderBox.x + 8 + (sliderBox.width - 16) * fraction;
  await page.mouse.move(x((6 + 20 / 24) / (15 + 20 / 24)), y);
  await page.mouse.down();
  await page.mouse.move(x((7.5 + 20 / 24) / (15 + 20 / 24)), y, { steps: 12 });
  await page.mouse.up();
  assert.ok(Math.abs(await preview.evaluate((video) => video.currentTime) - 7.5) < 0.12);
  assert.equal(await preview.evaluate((video) => video.paused), true);
  const draggedFrame = Number(await playhead.inputValue());
  await playhead.press('ArrowRight');
  await expect(playhead).toHaveValue(String(draggedFrame + 1));
  const cutUs = Math.round((draggedFrame + 1 - 20) * 1e6 / 24);
  await expect.poll(() => preview.evaluate((video) => video.currentTime)).toBeCloseTo(cutUs / 1e6, 2);
  const timeline = page.getByRole('region', { name: '审片时间轴' });
  const pictureThumbnails = timeline.getByRole('group', { name: '主画面', exact: true }).locator('button img');
  await expect.poll(() => pictureThumbnails.evaluateAll((images) =>
    images.filter((image) => image.naturalWidth > 0).length)).toBe(3);
  const legacyThumbnail = await secondShot.locator('img').getAttribute('src');
  assert.equal(new Set(await pictureThumbnails.evaluateAll((images) => images.map((image) => image.src))).size, 3);
  assert.ok((await secondShot.boundingBox()).height >= 60, '画面轨保留可读高度');
  assert.ok((await timeline.locator('[class*="draftPlayhead"] i').boundingBox()).height >= 90, '播放头跨越画面和声音轨');
  await assertReachable(split);
  const readF02 = async () => {
    const { reviews } = await api.json(member, `/api/one-click-film/${projectId}/review`);
    return reviews.find((review) => review.entryCode === 'F02');
  };
  assert.equal((await readF02()).shots.length, 3, '拖动只改变预览位置');
  if (output) {
    await page.getByRole('tab', { name: '审片与导出' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'ui-review.png'), animations: 'disabled' });
  }
  await split.click();
  await expect(page.getByRole('button', { name: '镜头 04', exact: true })).toBeVisible();
  assert.deepEqual((await readF02()).shots.map((shot) => shot.endUs), [6e6, cutUs, 9e6, 15e6]);
  await expect(preview).toHaveAttribute('src', originalUrl);
  await secondShot.click();
  await page.getByRole('button', { name: '与下一镜合并' }).click();
  await expect(page.getByRole('button', { name: '镜头 04', exact: true })).toHaveCount(0);
  assert.deepEqual((await readF02()).shots.map((shot) => shot.endUs), [6e6, 9e6, 15e6]);
  await page.goto(`/one-click-film/${projectId}?stage=review`);
  await openPackaging('F02');
  await secondShot.click();
  await page.getByRole('button', { name: '撤回合并' }).click();
  await expect(page.getByRole('button', { name: '镜头 04', exact: true })).toBeVisible();
  assert.deepEqual((await readF02()).shots.map((shot) => shot.endUs), [6e6, cutUs, 9e6, 15e6]);
  await secondShot.click();
  await page.getByRole('button', { name: '与下一镜合并' }).click();
  await expect(page.getByRole('button', { name: '镜头 04', exact: true })).toHaveCount(0);
  console.log('通过：两个素材框独立拖放；播放头同步预览和逐帧定位，切分后片源不变，合并恢复原区间。');

  stage = '候选生成、采用、撤销与恢复';
  const inspector = page.getByRole('region', { name: '审片操作' });
  await page.getByText('返工设置', { exact: true }).click();
  await page.getByLabel('返工要求').fill('只换第二镜的人物动作，保留产品外观和整条原声。');
  const reworkReferenceSelect = page.getByLabel('返工参考素材');
  await expect(reworkReferenceSelect.locator('option', { hasText: '详情样图.png' })).toHaveCount(0);
  await reworkReferenceSelect.selectOption({ label: '场景样图.png' });
  await expect.poll(() => inspector.getByRole('img', { name: '场景样图.png', exact: true }).evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  const reworkReferenceName = '宽幅返工参考.jpg';
  const reworkReference = await sharp({ create: { width: 6200, height: 900, channels: 3, background: '#317951' } }).jpeg().toBuffer();
  await page.getByLabel('添加图片或视频参考').setInputFiles({ name: reworkReferenceName, mimeType: 'image/jpeg', buffer: reworkReference });
  const reworkPreview = page.getByRole('img', { name: reworkReferenceName, exact: true });
  await expect(reworkPreview).toBeVisible();
  await expect.poll(() => reworkPreview.evaluate(image => image.naturalWidth)).toBe(2048);
  const reworkPreviewTrigger = page.getByRole('button', { name: `放大预览：${reworkReferenceName}` });
  await expect(reworkPreviewTrigger).toHaveAttribute('data-preview-mode', 'progressive');
  await expect(reworkPreviewTrigger).not.toHaveAttribute('aria-busy');
  const reworkPreviewSrc = await reworkPreview.getAttribute('src');
  await reworkPreviewTrigger.click();
  const reworkDialog = page.getByRole('dialog', { name: reworkReferenceName });
  await expect(reworkDialog.getByRole('img')).toBeVisible();
  await expect(reworkDialog.getByRole('img')).toHaveAttribute('src', reworkPreviewSrc);
  assert.equal(await reworkDialog.getByRole('status').filter({ hasText: '正在读取原图' }).count(), 0,
    '一键成片沿用直接打开原图的默认 progressive 行为');
  await page.keyboard.press('Escape');
  await expect(reworkDialog).toHaveCount(0);
  await page.getByRole('button', { name: '重新生成片段' }).click();
  await page.getByRole('button', { name: /候选 1 · 可预览/ }).waitFor({ timeout: 120_000 });
  assert.equal(submitted.at(-1).referenceDigests[0], digest(sceneImage), '补拍收到字节格式匹配的 PNG 参考');
  assert.deepEqual(submitted.at(-1).referenceDimensions[1], [2069, 828], '宽幅参考须补边至模型允许的比例');
  await page.getByRole('button', { name: '循环预览接缝' }).click();
  await expect(page.getByLabel('接缝预览')).toBeVisible();
  assert.equal(await inspector.evaluate((element) => getComputedStyle(element.closest('aside')).overflowY), 'auto');
  await page.getByRole('button', { name: '调整入点与出点' }).click();
  const trim = page.getByRole('dialog', { name: '调整候选片段' });
  const trimPreview = trim.getByLabel('候选剪裁预览');
  const inPoint = trim.getByRole('slider', { name: '候选入点' });
  const outPoint = trim.getByRole('slider', { name: '候选出点' });
  await expect.poll(() => trimPreview.evaluate((video) => video.readyState)).toBeGreaterThan(1);
  await inPoint.press('ArrowRight');
  await expect(inPoint).toHaveValue('1');
  await expect.poll(() => trimPreview.evaluate((video) => video.currentTime)).toBeCloseTo(1 / 24, 2);
  const rail = await outPoint.boundingBox();
  const candidateFrames = Number(await outPoint.getAttribute('max'));
  const trimX = (frame) => rail.x + 8 + (rail.width - 16) * frame / candidateFrames;
  const trimY = rail.y + rail.height / 2;
  await page.mouse.move(trimX(73), trimY);
  await page.mouse.down();
  await page.mouse.move(trimX(96), trimY, { steps: 8 });
  await page.mouse.up();
  await expect(inPoint).toHaveValue('24');
  await expect(outPoint).toHaveValue('96');
  await expect.poll(() => trimPreview.evaluate((video) => video.currentTime)).toBeCloseTo(95 / 24, 2);
  await trim.getByRole('button', { name: '循环预览选区' }).click();
  await expect.poll(() => trimPreview.evaluate((video) => video.paused)).toBe(false);
  await trim.getByRole('button', { name: '暂停', exact: true }).click();
  if (output) await page.screenshot({ path: path.join(output, 'ui-candidate-trim.png'), animations: 'disabled' });
  let unblockReview;
  const previewBarrier = new Promise((resolve) => { unblockReview = resolve; });
  const reviewEndpoint = '**/api/one-click-film/*/packaging';
  const holdReview = async (route) => {
    if (route.request().postDataJSON()?.action === 'open') await previewBarrier;
    await route.continue();
  };
  await page.route(reviewEndpoint, holdReview, { times: 1 });
  try {
    await trim.getByRole('button', { name: '替换', exact: true }).click();
    await expect(inspector.getByRole('status')).toHaveText('已替换，正在刷新成片预览…');
    await expect(page.getByRole('button', { name: /候选 1 · 已替换/ })).toBeVisible();
    await expect(preview).toHaveAttribute('src', originalUrl);
  } finally {
    unblockReview();
  }
  await expect(preview).not.toHaveAttribute('src', originalUrl, { timeout: 120_000 });
  await expect(secondShot.locator('img')).not.toHaveAttribute('src', legacyThumbnail);
  console.log('通过：两端逐帧预览，替换写入后立即反馈，缩略图随当前成片刷新。');
  const adoptedUrl = await preview.getAttribute('src');
  const adopted = path.join(root, 'adopted-f02.mp4');
  fs.writeFileSync(adopted, await responseBytes(adoptedUrl));
  assertLocalEdit(original, adopted);
  assertContinuousAudio(adopted, 0);
  await expect.poll(async () => (await packagingState('F02')).autoCover.sourceSignature).not.toBe(initialF02.sourceSignature);
  await waitForAuto('F02', 'fallback');
  assert.equal((await packagingState('F02')).autoCover.media.frame, 0);
  assert.ok(await coverHasColor(await responseBytes(`${packagingEndpoint}?cover=F02`), '#102040'), '局部返工不改变 F02 的首帧颜色');
  await page.getByRole('button', { name: '撤销替换' }).click();
  await expect(preview).toHaveAttribute('src', originalUrl);
  await page.getByText('剪辑历史', { exact: true }).click();
  await page.getByLabel('历史版本').selectOption({ label: '第 1 版 · 1 处替换' });
  await page.getByRole('button', { name: '恢复该版本' }).click();
  await expect(preview).toHaveAttribute('src', adoptedUrl);
  console.log('通过：F02 只替换 6–9 秒，原声跨两处接缝；撤销和恢复可重现。');

  stage = '按采用来源转高清';
  for (const code of ['F02', 'F01']) {
    if (code !== 'F02') {
      await page.getByRole('button', { name: '返回成片卡片' }).click();
      await openPackaging(code);
      await page.getByRole('tab', { name: '镜头', exact: true }).click();
    }
    await page.getByRole('button', { name: '标记审片通过', exact: true }).click();
    const reviewActions = page.getByRole('group', { name: '审片工具栏操作' });
    const startHd = reviewActions.getByRole('button', { name: '一键高清', exact: true });
    if (code === 'F02') {
      await page.getByRole('tab', { name: '字幕', exact: true }).click();
      await assertReachable(startHd);
      await expect(reviewActions.getByRole('button', { name: '保存草稿', exact: true })).toHaveCount(0);
      const fixtureDb = new Database(path.join(root, 'data', 'workbench.db'));
      const key = fixtureDb.prepare("SELECT apiKey FROM video_providers WHERE id='film-video'").pluck().get();
      const change = fixtureDb.prepare("UPDATE video_providers SET apiKey=? WHERE id='film-video'");
      try {
        change.run('different-fixture-account');
        const blocked = await api.json(member, `/api/one-click-film/${projectId}/rework`, 'POST',
          { action: 'convert-hd', entryCode: code }, 400);
        assert.match(blocked.message, /账号/);
        assert.equal(submitted.filter((job) => job.draftId).length, 0);
      } finally { change.run(key); fixtureDb.close(); }
    }
    await startHd.click();
    const hdDialog = page.getByRole('dialog', { name: `${code} · 一键高清`, exact: true });
    await expect(hdDialog.getByText('采用的样片来源', { exact: true })).toBeVisible();
    await hdDialog.getByRole('button', { name: '确认转高清' }).click();
    await reviewActions.getByRole('button', { name: '确认高清通过' }).click({ timeout: 180_000 });
    await expect(reviewActions.getByRole('button', { name: '高清已复核' })).toBeVisible({ timeout: 120_000 });
    if (code === 'F02') {
      const hd = path.join(root, 'hd-f02-approved.mp4');
      fs.writeFileSync(hd, await responseBytes(await preview.getAttribute('src')));
      assertLocalEdit(media.assets.get('hd.mp4'), hd);
      assertContinuousAudio(hd, 0);
    } else {
      const unchanged = path.join(root, 'hd-f01-approved.mp4');
      fs.writeFileSync(unchanged, await responseBytes(await preview.getAttribute('src')));
      assert.ok(pixelsNear(pixelFrames(media.assets.get('hd.mp4')), pixelFrames(unchanged)), 'F01 的高清画面仍为原版本');
    }
  }
  const hdRequests = submitted.filter((job) => job.draftId);
  assert.equal(hdRequests.length, 3);
  assert.deepEqual(new Set(hdRequests.map((job) => job.draftId)), new Set(submitted.filter((job) => !job.draftId).map((job) => job.id)));
  console.log('通过：按实际采用的三个样片来源转高清。');

  stage = '真实包装、时间轴编辑和交付';
  await page.getByRole('button', { name: '返回成片卡片' }).click();
  await assertPackagingCardsPage();
  await openPackaging('F01');
  await page.getByRole('tab', { name: '镜头', exact: true }).click();
  await page.getByRole('button', { name: '调整声音', exact: true }).click();
  await expect(page.getByRole('tab', { name: /生成脚本/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: /审片与导出/ }).click();
  await assertPackagingCardsPage();
  const beforePackaging = page.getByRole('button', { name: '打开 F01 预览与编辑' });
  await expect.poll(() => beforePackaging.locator('img').evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
  const portrait = await beforePackaging.boundingBox();
  assert.ok(portrait.height > portrait.width, '未包装的成片也有竖卡封面');
  await expect(page.locator('article').filter({ has: beforePackaging })).toContainText(scriptTitle);
  await expect(page.locator('article video')).toHaveCount(0);
  if (output) await page.screenshot({ path: path.join(output, 'ui-packaging-cards.png'), animations: 'disabled' });
  await expect.poll(async () => (await readPackaging()).length).toBe(2);
  assert.equal((await readPackaging()).find((item) => item.entryCode === 'F01').title, scriptTitle);
  assert.ok((await readPackaging()).every((item) => item.status === 'pending' && !item.videoUrl));

  const subtitleStateDb = new Database(path.join(root, 'data', 'workbench.db'));
  try {
    subtitleStateDb.prepare(`UPDATE one_click_film_packaging SET audioSignature=NULL, subtitleCuesJson=?
      WHERE runId=(SELECT id FROM one_click_film_runs WHERE projectId=?) AND entryCode='F02'`).run(
      JSON.stringify([
        { id: 'draft-a', text: '第一句草稿字幕', startSec: 0, endSec: 2 },
        { id: 'draft-b', text: '第二句草稿字幕', startSec: 2, endSec: 4 },
      ]),
      projectId,
    );
  } finally {
    subtitleStateDb.close();
  }
  await page.route('**/api/one-click-film/*/packaging', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    // 保持 F02 未对时，直至用户手工识别；自动对时现在独立于打开请求。
    if (body.entryCode === 'F02' && body.action === 'recognize-subtitles' && body.prepareIfMissing) {
      return route.fulfill({ status: 202, json: { subtitleWaiting: true } });
    }
    return route.continue();
  });
  await openPackaging('F02');
  await expect(page.getByRole('region', { name: '审片时间轴', exact: true })).toBeVisible();
  const coverPanel = page.getByRole('region', { name: '封面底图' });
  const coverTrack = page.getByRole('group', { name: '花字包装', exact: true });
  const coverLayer = page.getByAltText('片头封面底图');
  const framePicker = page.getByRole('group', { name: '本片画面', exact: true });
  const overlayFrame = page.locator('iframe[title="包装版式编辑"]');
  const getPalette = async () => /window\.__palette=(\{[^}]+\})/.exec(await overlayFrame.getAttribute('srcdoc') ?? '')?.[1];
  await expect(coverLayer).toBeVisible();
  const firstCover = await coverLayer.getAttribute('src');
  const minimalPalette = await getPalette();
  await page.getByRole('radio', { name: /花字种草/ }).click();
  await expect.poll(getPalette).not.toBe(minimalPalette);
  const firstPalette = await getPalette();
  await coverTrack.getByRole('button', { name: '封面', exact: true }).click();
  await expect(framePicker.getByRole('button')).toHaveCount(3);
  await framePicker.getByRole('button', { name: '镜头 02', exact: true }).click();
  const frameSlider = coverPanel.getByRole('slider', { name: '封面帧' });
  const previousFrame = Number(await frameSlider.inputValue());
  await frameSlider.press('ArrowRight');
  await expect(frameSlider).toHaveValue(String(previousFrame + 1));
  await expect(coverLayer).not.toHaveAttribute('src', firstCover);
  await expect.poll(getPalette).not.toBe(firstPalette);
  await coverPanel.getByRole('button', { name: '恢复默认封面' }).click();
  await expect(coverLayer).toHaveAttribute('src', firstCover);
  await framePicker.getByRole('button', { name: '镜头 03', exact: true }).click();
  const exitFrame = Number(await frameSlider.inputValue());
  const returnToCards = page.getByRole('button', { name: '返回成片卡片' });
  await expect(returnToCards).toBeEnabled();
  await returnToCards.click();
  await expect(page.getByText('成片卡片', { exact: true })).toBeVisible({ timeout: 30_000 });
  const exitCover = (await packagingState('F02')).options.coverMedia;
  assert.equal(exitCover.kind, 'video_frame');
  assert.equal(exitCover.frame, exitFrame);
  await openPackaging('F02');
  await coverTrack.getByRole('button', { name: '封面', exact: true }).click();
  await expect(framePicker.getByRole('button', { name: '镜头 03', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await coverPanel.getByRole('button', { name: '恢复默认封面' }).click();
  await page.getByRole('radio', { name: /极简高级/ }).click();
  await page.getByRole('tab', { name: '生成视频', exact: true }).click();
  await expect(page.getByRole('tab', { name: '生成视频', exact: true })).toHaveAttribute('aria-selected', 'true');
  assert.equal((await packagingState('F02')).template, 'overlay-minimal');
  await page.getByRole('tab', { name: '审片与导出', exact: true }).click();
  await openPackaging('F02');
  await expect(coverTrack).toBeVisible();
  assert.deepEqual(await page.locator('[data-packaging-track]').evaluateAll((rows) =>
    rows.map((row) => row.dataset.packagingTrack)), ['subtitle', 'packaging', 'sticker', 'picture', 'voice', 'music']);
  await page.getByRole('button', { name: '安全区', exact: true }).click();
  await expect(page.getByLabel('4% 预览安全区')).toBeVisible();
  await page.getByRole('button', { name: '全屏', exact: true }).click();
  await page.getByRole('button', { name: '退出全屏', exact: true }).click();
  const caption = page.getByRole('button', { name: '移动画面字幕' });
  const subtitleSvg = page.locator('[class*="captionArt"] svg');
  const draftCaptionHint = page.getByText('草稿字幕：时间按稿件估算，导出前需完成口播对时', { exact: true });
  const draftF02 = await packagingState('F02');
  assert.equal(draftF02.soundMode, 'native');
  assert.equal(draftF02.subtitlesPrepared, false);
  assert.ok(draftF02.subtitleCues.length >= 2, '草稿字幕至少要有两句才能验证播放切换');
  const [firstDraftCue, secondDraftCue] = draftF02.subtitleCues;
  const draftCoverFrames = draftF02.options.cover ? 20 : 0;
  await page.getByRole('tab', { name: '花字包装', exact: true }).click();
  await playhead.fill(String(draftCoverFrames + Math.round(firstDraftCue.startSec * 24)));
  await expect(caption).toBeVisible();
  await expect(subtitleSvg.locator('text').last()).toHaveText(firstDraftCue.text);
  await expect(draftCaptionHint).toBeVisible();
  const hintBox = await draftCaptionHint.boundingBox();
  const canvasBox = await page.locator('[class*="draftCanvas"]').first().boundingBox();
  assert.ok(hintBox && canvasBox && hintBox.y >= canvasBox.y + canvasBox.height - 1,
    '草稿字幕提示必须位于画面之外的预览页脚');
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(caption).toBeVisible();
  await expect(draftCaptionHint).toBeVisible();
  await expect.poll(() => page.getByLabel('F02 编辑预览').evaluate((video) => video.currentTime))
    .toBeGreaterThan(firstDraftCue.startSec + 0.05);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(caption).toBeVisible();
  await expect(draftCaptionHint).toBeVisible();
  await playhead.fill(String(draftCoverFrames + Math.round(firstDraftCue.endSec * 24) - 1));
  await expect(subtitleSvg.locator('text').last()).toHaveText(firstDraftCue.text);
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(() => subtitleSvg.locator('text').last().textContent(), { timeout: 5_000 }).toBe(secondDraftCue.text);
  await expect(caption).toBeVisible();
  await expect(draftCaptionHint).toBeVisible();
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByRole('button', { name: '镜头 02', exact: true }).click();
  await expect(page.getByText('6.00–9.00 秒', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '字幕', exact: true }).click();
  await page.getByRole('button', { name: /识别口播字幕|重新识别口播/ }).click();
  await expect(page.getByText('口播字幕已识别。')).toBeVisible();
  const captionTrack = page.getByRole('group', { name: '字幕', exact: true });
  await captionTrack.getByRole('button').first().click();
  const preparedDraft = await packagingState('F02');
  await playhead.fill(String((preparedDraft.options.cover ? 20 : 0)
    + Math.round(preparedDraft.subtitleCues[0].startSec * 24)));
  await expect(caption).toBeVisible();
  const text = page.getByLabel('当前字幕');
  await expect(text).toHaveValue('这是原片旁白');
  await expect(page.getByLabel('字幕样式字体')).toBeVisible();
  await page.getByRole('spinbutton', { name: '字号数值', exact: true }).fill('62');
  await text.fill('这是校对后的旁白。');
  const dragBy = async (locator, dx, dy) => {
    await locator.scrollIntoViewIfNeeded();
    const bounds = await locator.boundingBox();
    assert.ok(bounds);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
  };
  await dragBy(caption, 0, -8);
  await expect(subtitleSvg.locator('text').last()).toHaveText('这是校对后的旁白。');
  assert.equal(await subtitleSvg.locator('tspan').count(), 0);
  await page.getByRole('tab', { name: '镜头', exact: true }).click();
  await expect(caption).toBeVisible();
  // 此处检查同一句在播放和暂停时是否都可见，避免操作延迟跨过这句的出点。
  const coverVideo = page.getByLabel('F02 编辑预览');
  const preparedCue = preparedDraft.subtitleCues[0];
  await coverVideo.evaluate(video => { video.playbackRate = 0.25; });
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(caption).toBeVisible();
  await expect.poll(() => coverVideo.evaluate(video => video.paused ? 0 : video.currentTime))
    .toBeGreaterThan(preparedCue.startSec + 0.1);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  const pausedAt = await coverVideo.evaluate(video => video.currentTime);
  assert.ok(pausedAt >= preparedCue.startSec && pausedAt < preparedCue.endSec,
    '暂停时应仍在识别字幕的有效时间内，实际正文秒数 ' + pausedAt);
  await expect(caption).toBeVisible();
  await expect(draftCaptionHint).toHaveCount(0);
  await playhead.fill('200');
  await expect(playhead).toHaveValue('200');
  await page.getByRole('tab', { name: '花字包装', exact: true }).click();
  await coverPanel.getByRole('button', { name: '更换封面' }).click();
  await expect(playhead).toHaveValue('200');
  await expect(coverPanel.getByRole('button', { name: '取当前播放画面' })).toBeEnabled();
  await expect(coverLayer).toHaveCount(0);
  // 取帧验证要求落在 6–9 秒这段画面。慢速播放给繁忙机器留出真实点击的时间，
  // 捕获阶段记录当下帧，另核对保存值，避免只验证区间却漏掉取错帧。
  const takeFrame = coverPanel.getByRole('button', { name: '取当前播放画面' });
  await takeFrame.evaluate(button => {
    button.addEventListener('click', () => {
      const video = document.querySelector('video[aria-label="F02 编辑预览"]');
      document.documentElement.dataset.capturedFrame = String(Math.floor(video.currentTime * 24 + 1e-6));
    }, { capture: true, once: true });
  });
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect.poll(() => coverVideo.evaluate(video => video.paused ? 0 : video.currentTime)).toBeGreaterThan(7.5);
  await takeFrame.click();
  const clickedFrame = await page.evaluate(() => Number(document.documentElement.dataset.capturedFrame));
  await coverVideo.evaluate(video => { video.playbackRate = 1; });
  assert.ok(clickedFrame >= 144 && clickedFrame < 216, '实际点击时应位于替换镜头，帧号 ' + clickedFrame);
  await expect(coverLayer).toBeVisible();
  await expect(coverLayer).not.toHaveAttribute('src', firstCover);
  const chosenCover = await coverLayer.getAttribute('src');
  const coverTitle = page.frameLocator('iframe[title="包装版式编辑"]').locator('[data-point-id="cover:title"]');
  await expect(page.getByRole('radiogroup', { name: '包装模板' })).toBeVisible();
  const titleFont = page.getByRole('combobox', { name: '主标题字体', exact: true });
  await expect.poll(() => titleFont.locator('option').count()).toBeGreaterThan(1);
  const fontId = await titleFont.locator('option').nth(1).getAttribute('value');
  await titleFont.selectOption(fontId);
  await expect.poll(() => page.locator('iframe[title="包装版式编辑"]').getAttribute('srcdoc')).toContain(fontId);
  await expect(coverTitle).toBeVisible();
  await dragBy(coverTitle, 8, 8);
  const packageLane = page.getByRole('group', { name: '花字包装', exact: true }).locator('[data-track-lane]');
  const laneWidth = await packageLane.evaluate((element) => element.clientWidth);
  await dragBy(page.getByLabel('调整字幕出点'), laneWidth * 0.25 / (15 + 20 / 24), 0);
  const originalPointStart = (await readPackaging()).find((item) => item.entryCode === 'F02').pointCues[0].startSec;
  await dragBy(page.getByLabel('调整花字包装入点').first(), laneWidth * 0.25 / (15 + 20 / 24), 0);
  await page.getByRole('tab', { name: '贴纸', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '搜索贴纸名称' })).toBeVisible();
  await page.getByRole('button', { name: /^添加贴纸 / }).first().click();
  await expect(page.frameLocator('iframe[title="包装版式编辑"]').locator('.packaging-sticker').first()).toBeAttached();
  await expect(page.getByText('已自动保存', { exact: true })).toBeVisible();
  const f02Draft = (await readPackaging()).find((item) => item.entryCode === 'F02');
  assert.equal(f02Draft.options.coverMedia.kind, 'video_frame');
  assert.equal(f02Draft.options.coverMedia.frame, clickedFrame, '保存的封面必须与实际点击帧一致');
  assert.ok(f02Draft.options.coverMedia.frame >= 144 && f02Draft.options.coverMedia.frame < 216);
  await api.json(member, `/api/one-click-film/${projectId}/packaging`, 'POST', {
    action: 'edit', entryCode: 'F02', revision: f02Draft.revision - 1, options: { coverMedia: null },
  }, 409);
  assert.equal(f02Draft.options.subtitleStyle.fontSizePx, 62);
  assert.equal(f02Draft.options.titleFont.file, fontId);
  assert.ok(f02Draft.options.subtitlePosition.y < 82);
  assert.ok(f02Draft.options.layouts['overlay-minimal'].cover.title);
  assert.equal(f02Draft.subtitleCues[0].text, '这是校对后的旁白。');
  assert.ok(f02Draft.subtitleCues[0].endSec > 2.8);
  assert.ok(f02Draft.pointCues[0].startSec > originalPointStart);
  assert.ok(f02Draft.options.assetStickers.some((sticker) => sticker.origin.kind === 'manual'));
  assert.equal(f02Draft.videoUrl, null);
  if (output) await page.screenshot({ path: path.join(output, 'ui-packaging-draft.png'), animations: 'disabled' });
  await assertReachable(page.getByRole('button', { name: '选入导出' }));
  await page.getByRole('button', { name: '选入导出' }).click();
  const savedCover = page.getByRole('button', { name: '打开 F02 预览与编辑' }).locator('img');
  await expect(savedCover).toHaveAttribute('src', /\/card-covers\/F02\?/);
  const savedCoverUrl = await savedCover.getAttribute('src');
  await assertCardThumbnail(savedCoverUrl, chosenCover);
  assert.equal((await api.raw(stranger, savedCoverUrl)).status, 404, '跨员工卡片封面必须隐藏');
  stage = 'GPT Image 2.6 候选生成、采用及入账';
  await openPackaging('F01');
  await expect(coverLayer).toBeVisible();
  await coverTrack.getByRole('button', { name: '封面', exact: true }).click();
  await expect(coverPanel.getByText('自动挑帧', { exact: true })).toBeVisible();
  const aiTab = coverPanel.getByRole('tab', { name: 'AI 生成全景', exact: true });
  await aiTab.click();
  const generator = coverPanel.getByRole('tabpanel', { name: 'AI 生成全景' });
  const generateCover = generator.getByRole('button', { name: '生成全景封面', exact: true });
  const chooseGenerated = number => generator.getByRole('button', { name: `采用 AI 封面 ${number}` });
  await expect(generator.getByRole('combobox', { name: '生成通道' })).toHaveValue(coverChannel);
  await expect(generator.getByRole('checkbox', { name: '场景样图.png' })).toBeChecked();
  await expect(generator.getByRole('checkbox', { name: '详情样图.png' })).toHaveCount(0);
  await expect(generator.getByText(/顶部约 30% 留白/)).toBeVisible();
  await generator.getByRole('textbox', { name: '构图偏好' }).fill(coverPreference);
  await assertReachable(aiTab, generateCover);
  const priorAuto = (await packagingState('F01')).options.coverMedia;
  assert.equal(priorAuto.kind, 'auto_frame');
  assert.equal(imageRequests.length, 0);
  const readCandidates = () => api.json(member, `${packagingEndpoint}?coverCandidates=F01`).then(result => result.coverCandidates);
  const coverStatus = generator.getByRole('group', { name: '全景封面候选' }).getByRole('status');
  for (const number of [1, 2]) {
    await generateCover.click();
    await expect(coverStatus).toContainText(/排队中|生成中/);
    await expect(generator.getByRole('button', { name: /^(排队中|生成中)…$/ })).toBeDisabled();
    await expect.poll(async () => (await readCandidates())[number - 1]?.status ?? '',
      { timeout: 120_000 }).toMatch(/^(ready|failed)$/);
    const candidate = (await readCandidates())[number - 1];
    assert.equal(candidate.status, 'ready', candidate.message);
    await expect(generator.getByText('封面已生成，点击缩略图采用。', { exact: true })).toBeVisible();
    await expect(chooseGenerated(number)).toBeEnabled();
  }
  await assertReachable(chooseGenerated(1), chooseGenerated(2));
  assert.deepEqual(imageRequests.map(item => item.referenceDigests), Array.from({ length: 2 }, () => [digest(sceneImage)]));
  assert.deepEqual((await packagingState('F01')).options.coverMedia, priorAuto, '生成候选不得改写草稿');
  const coverCandidates = await readCandidates();
  assert.equal(coverCandidates.length, 2);
  for (const [index, candidate] of coverCandidates.entries()) {
    await chooseGenerated(index + 1).click();
    await expect(chooseGenerated(index + 1)).toHaveAttribute('aria-pressed', 'true');
    await expect(chooseGenerated(index + 1).getByText('已采用', { exact: true })).toBeVisible();
    await expect.poll(async () => coverHasColor(dataImage(await coverLayer.getAttribute('src')), coverColors[index])).toBe(true);
    assert.equal((await api.raw(stranger, candidate.imageUrl)).status, 403);
  }
  const f01Candidate = coverCandidates[1];
  const generatedPreview = await coverLayer.getAttribute('src');
  const usageModule = 'one-click-film-cover';
  await expect.poll(async () => {
    const { items } = await api.json(member, '/api/usage/records?pageSize=100');
    return items.filter(item => item.refType === usageModule)
      .map(item => [item.refId, item.costMicros, item.quantity, item.projectId]).toSorted();
  }).toEqual(coverCandidates.map(item => [item.id, 490000, 1, projectId]).toSorted());
  const memberUsage = await api.json(member, '/api/team/usage?period=month');
  assert.equal(memberUsage.member.modules.find(item => item.module === usageModule)?.chargedMinor, 98);
  assert.equal(imageRequests.length, 2, '采用历史候选不得重复调用供应商');
  await expect(page.getByText('已自动保存', { exact: true })).toBeVisible();
  const f01Draft = await packagingState('F01');
  assert.deepEqual(f01Draft.options.coverMedia, { kind: 'generated_image', assetId: f01Candidate.id });
  await page.getByRole('button', { name: '选入导出' }).click();
  const generatedCard = beforePackaging.locator('img');
  await expect(generatedCard).toHaveAttribute('src', /\/card-covers\/F01\?/);
  await assertCardThumbnail(await generatedCard.getAttribute('src'), generatedPreview);
  assert.equal((await readPackaging()).find((item) => item.entryCode === 'F01').subtitlesPrepared, true);
  await page.getByRole('button', { name: '全选可导出成片' }).click();
  const confirmExport = async () => {
    await page.getByTestId('one-click-film-export').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认渲染并导出', exact: true }).click();
  };
  const getExports = () => api.json(member, `/api/one-click-film/${projectId}/exports`).then((result) => result.exports);
  const rejectedStatus = async (session, pathname) => {
    let last;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await api.raw(session, pathname);
        await response.body?.cancel().catch(() => {});
        return response.status;
      } catch (error) {
        last = error;
        const code = error?.cause?.code ?? error?.code;
        if (code !== 'ECONNRESET' || attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    throw last;
  };
  assert.equal((await getExports()).length, 0);
  assert.ok((await readPackaging()).every((item) => !item.videoUrl));
  console.log('通过：外层只显示封面，编辑器六轨顺序正确，拖动及保存草稿不渲染。');
  await confirmExport();
  const exportProgress = page.getByRole('progressbar', { name: '导出进度' });
  await expect(exportProgress).toBeVisible();
  await expect.poll(async () => (await getExports()).length, { timeout: 300_000 }).toBe(2);
  await expect(exportProgress).toHaveAttribute('value', '100');
  await expect(page.getByTestId('one-click-film-export-progress')).toContainText('导出完成，共 2 条');
  assert.ok(fs.existsSync(portMarker), '首次本地渲染端口不可用后应自动恢复导出');
  const autoCaption = (await readPackaging()).find((item) => item.entryCode === 'F01');
  assert.equal(autoCaption.subtitlesPrepared, true);
  assert.equal(autoCaption.subtitleCues[0].text, '这是原片旁白');
  const projectState = await api.json(member, `/api/one-click-film/${projectId}`);
  const projectName = projectState.project.name;
  assert.match(projectName, /B店-OCF-16-AI种草-验收剪辑师/);
  const deliveries = await getExports();
  const history = page.locator('[class*="exportCard"]');
  await expect(history).toHaveCount(2);
  for (const video of await history.locator('video').all()) await assertPlayable(video);
  const firstCard = history.first();
  const mp4 = firstCard.getByRole('link', { name: '下载 MP4' });
  await expect(mp4).toHaveAttribute('href', /\/exports\?exportId=[^&]+&asset=video$/);
  const attachment = await api.raw(member, await mp4.getAttribute('href'));
  assert.equal(attachment.status, 200);
  assert.match(attachment.headers.get('Content-Disposition') ?? '', /attachment/i);
  assert.match(decodeURIComponent(attachment.headers.get('Content-Disposition') ?? ''), new RegExp(`${projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-f3`));
  assert.match(attachment.headers.get('Cache-Control') ?? '', /no-store/i);
  await attachment.body?.cancel();
  assert.deepEqual(
    deliveries.map((delivery) => [delivery.entryCode, delivery.filename]).sort(),
    [['F01', `${projectName}-f3.mp4`], ['F02', `${projectName}-f3-02.mp4`]],
  );
  for (const delivery of deliveries) {
    await page.getByLabel(`选择 ${delivery.filename}`).check();
  }
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载所选 2 条为 ZIP' }).click();
  const zipDownload = await download;
  assert.equal(zipDownload.suggestedFilename(), `${projectName}-成片.zip`);
  const archive = path.join(root, '交付.zip');
  await zipDownload.saveAs(archive);
  const zip = await JSZip.loadAsync(fs.readFileSync(archive), { checkCRC32: true });
  assert.equal(Object.keys(zip.files).length, 4);
  const files = [];
  const checked = [];
  for (const delivery of deliveries) {
    assert.equal(await rejectedStatus(stranger, delivery.url), 404);
    const bytes = await zip.file(delivery.filename).async('nodebuffer');
    assert.equal(digest(bytes), delivery.checksum);
    assert.equal(digest(await responseBytes(delivery.url)), delivery.checksum);
    assert.equal(delivery.coverFilename, delivery.filename.replace(/\.mp4$/i, '') + '-封面.jpg');
    assert.match(delivery.coverChecksum, /^[a-f0-9]{64}$/);
    assert.match(delivery.coverUrl, /[?&]asset=cover(?:&|$)/);
    assert.ok([403, 404].includes(await rejectedStatus(stranger, delivery.coverUrl)), '交付封面必须拒绝无权限员工');
    const coverResponse = await page.request.get(delivery.coverUrl);
    assert.equal(coverResponse.status(), 200);
    assert.match(coverResponse.headers()['content-type'], /^image\/jpeg\b/);
    assert.match(coverResponse.headers()['content-disposition'], /^attachment;/);
    const coverBytes = await coverResponse.body();
    assert.equal(digest(coverBytes), delivery.coverChecksum);
    const coverMetadata = await sharp(coverBytes).metadata();
    assert.equal(coverMetadata.format, 'jpeg');
    assert.ok(coverMetadata.width > 0 && coverMetadata.height > 0);
    const zipCover = await zip.file(delivery.coverFilename).async('nodebuffer');
    assert.equal(digest(zipCover), delivery.coverChecksum);
    const coverButton = history.filter({ hasText: delivery.entryCode }).getByRole('link', { name: '下载封面' });
    await expect(coverButton).toBeVisible();
    const coverDownload = page.waitForEvent('download');
    await coverButton.click();
    assert.equal((await coverDownload).suggestedFilename(), delivery.coverFilename);
    const file = path.join(root, `${delivery.entryCode}-final.mp4`);
    fs.writeFileSync(file, bytes);
    const coverFile = path.join(root, `${delivery.entryCode}-final-cover.jpg`);
    fs.writeFileSync(coverFile, coverBytes);
    const expectedPackaging = delivery.entryCode === 'F02' ? f02Draft : autoCaption;
    const expectedCover = delivery.entryCode === 'F02' ? rgb('#6040c0') : rgb(coverColors[1]);
    await assertCoverMatchesOpening(file, coverBytes);
    const bodyFile = path.join(root, `hd-${delivery.entryCode.toLowerCase()}-approved.mp4`);
    const mediaCheck = assertCoveredExport(file, expectedCover, bodyFile);
    assert.deepEqual(delivery.versions.coverMedia, expectedPackaging.options.coverMedia);
    const visual = assertPackagedVisuals(file, delivery.entryCode, expectedPackaging.pointCues[0]);
    checked.push({ entry: delivery.entryCode, filename: path.basename(file), sha256: delivery.checksum, ...mediaCheck, ...visual });
    files.push(file);
    files.push(coverFile);
  }
  const oldF02 = deliveries.find((delivery) => delivery.entryCode === 'F02');
  stage = '项目图片构图、保存及正式导出';
  await openPackaging('F02');
  await expect(coverLayer).toBeVisible();
  await coverTrack.getByRole('button', { name: '封面', exact: true }).click();
  const projectTab = coverPanel.getByRole('tab', { name: '项目图片', exact: true });
  await projectTab.click();
  const selectDetail = coverPanel.getByRole('button', { name: '详情页图 详情样图.png' });
  const framingMode = page.getByRole('button', { name: '调整封面底图', exact: true });
  await assertReachable(coverPanel.getByRole('button', { name: '更换封面' }), projectTab, selectDetail, framingMode);
  const priorProjectPalette = await getPalette();
  await selectDetail.click();
  await expect(selectDetail).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(getPalette).not.toBe(priorProjectPalette);
  await expect.poll(async () => coverHasColor(dataImage(await coverLayer.getAttribute('src')), detailColor)).toBe(true);
  const projectPreview = await coverLayer.getAttribute('src');
  await framingMode.click();
  const framingSurface = page.getByRole('region', { name: '拖动封面底图' });
  const zoom = page.getByRole('slider', { name: '封面缩放' });
  const reset = page.getByRole('button', { name: '重置构图', exact: true });
  const overlayMode = page.getByRole('button', { name: '编辑文字/贴纸', exact: true });
  await expect(framingSurface).toBeVisible();
  await expect(page.getByTitle('包装效果叠加层', { exact: true })).toHaveCSS('pointer-events', 'none');
  await expect(zoom).toHaveValue('1');
  await zoom.fill('1.5');
  await expect(zoom).toHaveValue('1.5');
  await assertReachable(zoom, reset, overlayMode);
  const framedPreview = page.waitForResponse((response) => {
    if (!response.url().endsWith(packagingEndpoint) || response.request().method() !== 'POST') return false;
    const body = response.request().postDataJSON();
    const framing = body.options?.coverMedia?.framing;
    return body.action === 'preview' && framing?.scale === 1.5 && Math.abs(framing.offsetX) > 0;
  });
  await dragBy(framingSurface, 18, -10);
  await overlayMode.click();
  assert.ok((await framedPreview).ok(), '缩放与拖拽构图须同步到包装预览');
  await expect(coverTitle).toBeVisible();
  await framingMode.click();
  await reset.click();
  await expect(zoom).toHaveValue('1');
  await expect(reset).toBeDisabled();
  await overlayMode.click();
  await expect(coverLayer).toHaveAttribute('src', projectPreview);
  const projectPalette = JSON.parse(await getPalette());
  await expect(page.getByText('已自动保存', { exact: true })).toBeVisible();
  const projectDraft = await packagingState('F02');
  assert.equal(projectDraft.options.coverMedia.kind, 'project_image');
  assert.equal(projectDraft.options.coverMedia.framing, undefined);
  const blockedDelete = await api.raw(member, `/api/images/${projectDraft.options.coverMedia.assetId}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);
  const deleteReason = await blockedDelete.json();
  assert.equal(deleteReason.error, 'resource_in_use');
  assert.match(deleteReason.message, /一键成片封面/);
  await page.getByRole('button', { name: '选入导出' }).click();
  await expect(savedCover).toHaveAttribute('src', /\/card-covers\/F02\?/);
  await assertCardThumbnail(await savedCover.getAttribute('src'), projectPreview);
  await confirmExport();
  await expect.poll(async () => (await getExports()).length, { timeout: 180_000 }).toBe(3);
  const projectDelivery = (await getExports()).find(item => item.entryCode === 'F02' && item.id !== oldF02.id);
  assert.equal(projectDelivery.filename, `${projectName}-f3-03.mp4`);
  assert.deepEqual(projectDelivery.versions.coverMedia, projectDraft.options.coverMedia);
  const projectFile = path.join(root, 'F02-project-cover.mp4');
  const projectBytes = await responseBytes(projectDelivery.url);
  assert.equal(digest(projectBytes), projectDelivery.checksum);
  fs.writeFileSync(projectFile, projectBytes);
  const projectMediaCheck = assertCoveredExport(projectFile, rgb(detailColor), path.join(root, 'hd-f02-approved.mp4'));
  assert.deepEqual(JSON.parse(fs.readFileSync(paletteLog, 'utf8').trim().split('\n').at(-1)), projectPalette,
    '正式包装与员工预览必须使用同一组封面颜色');
  files.push(projectFile);
  checked.push({ entry: 'F02', filename: path.basename(projectFile), sha256: projectDelivery.checksum, ...projectMediaCheck });
  console.log('通过：项目图片可缩放拖动和重置，三档双主题控件可达，成片卡片及正式片头使用保存封面。');

  stage = '关闭封面仍保留已保存来源与历史交付';
  await openPackaging('F02');
  await page.getByLabel('F02 标题').fill('F02 第二版交付');
  await page.getByRole('checkbox', { name: '封面', exact: true }).uncheck();
  await expect(coverLayer).toHaveCount(0);
  await expect.poll(async () => {
    const palette = await getPalette();
    return Boolean(palette && palette !== JSON.stringify(projectPalette));
  }).toBe(true);
  const bodyPalette = JSON.parse(await getPalette());
  const missingSource = await api.json(member, packagingEndpoint, 'POST', {
    action: 'preview', entryCode: 'F02', title: projectDraft.title, pointCues: projectDraft.pointCues,
    options: { ...projectDraft.options, cover: false, coverMedia: { kind: 'project_image', assetId: 'removed-before-upgrade' } },
  });
  assert.equal(missingSource.coverImage, '');
  assert.ok(missingSource.html.includes('window.__palette=' + JSON.stringify(bodyPalette)));
  await page.getByRole('tab', { name: '字幕', exact: true }).click();
  await page.getByLabel('显示口播字幕').uncheck();
  await playhead.fill('0');
  await expect(caption).toHaveCount(0);
  await expect(draftCaptionHint).toHaveCount(0);
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(caption).toHaveCount(0);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByRole('button', { name: '选入导出' }).click();
  await confirmExport();
  await expect.poll(async () => (await getExports()).length, { timeout: 180_000 }).toBe(4);
  assert.equal(digest(await responseBytes(oldF02.url)), oldF02.checksum);
  const withoutCover = (await getExports()).find((item) => item.title === 'F02 第二版交付');
  assert.equal(withoutCover.filename, `${projectName}-f3-04.mp4`);
  assert.notEqual(withoutCover.checksum, oldF02.checksum);
  assert.equal(withoutCover.versions.coverEnabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(paletteLog, 'utf8').trim().split('\n').at(-1)), bodyPalette);
  assert.deepEqual(withoutCover.versions.coverMedia, projectDelivery.versions.coverMedia);
  assert.equal(withoutCover.coverFilename, withoutCover.filename.replace(/\.mp4$/i, '') + '-封面.jpg');
  assert.match(withoutCover.coverUrl, /[?&]asset=cover(?:&|$)/);
  const cleanCover = await responseBytes(withoutCover.coverUrl);
  assert.equal(digest(cleanCover), withoutCover.coverChecksum);
  assert.equal((await sharp(cleanCover).metadata()).format, 'jpeg');
  assert.ok(await coverHasColor(cleanCover, detailColor), '关闭片头封面仍保留选定底图的干净裁切封面');
  const cleanCoverButton = history.filter({ hasText: 'F02 第二版交付' }).getByRole('link', { name: '下载封面' });
  await expect(cleanCoverButton).toBeVisible();
  const noCoverFile = path.join(root, 'F02-no-cover.mp4');
  fs.writeFileSync(noCoverFile, await responseBytes(withoutCover.url));
  const cleanCoverFile = path.join(root, 'F02-no-cover-封面.jpg');
  fs.writeFileSync(cleanCoverFile, cleanCover);
  const noCoverStreams = metadata(noCoverFile).streams;
  const noCoverVideo = noCoverStreams.find(stream => stream.codec_type === 'video');
  assert.equal(noCoverVideo.avg_frame_rate, '24/1');
  assert.equal(Number(noCoverVideo.nb_read_frames), 360);
  assert.ok(noCoverStreams.some(stream => stream.codec_type === 'audio'));
  assertContinuousAudio(noCoverFile, 0, true);
  assert.equal(digest(fs.readFileSync(noCoverFile)), withoutCover.checksum);
  files.push(noCoverFile);
  files.push(cleanCoverFile);
  checked.push({ entry: 'F02', filename: path.basename(noCoverFile), sha256: withoutCover.checksum,
    fps: noCoverVideo.avg_frame_rate, frames: Number(noCoverVideo.nb_read_frames), coverEnabled: false });
  const withoutCaptions = (await readPackaging()).find((item) => item.entryCode === 'F02');
  assert.equal(withoutCaptions.options.subtitles, false);
  assert.deepEqual(withoutCaptions.subtitleCues, f02Draft.subtitleCues, '关闭字幕导出仍保留已校对的字幕');
  await expect(history).toHaveCount(4);
  for (const video of await history.filter({ hasText: 'F02' }).locator('video').all()) await assertPlayable(video);
  stage = '整条重抽的真实声音和实际切点';
  await page.getByRole('tab', { name: /审片/ }).click();
  await openPackaging('F01');
  await page.getByRole('tab', { name: '镜头', exact: true }).click();
  const originalF01 = await preview.getAttribute('src');
  const originalPrompt = (await workspace()).entries.find((entry) => entry.code === 'F01').promptText;
  await page.getByRole('button', { name: '整条重抽', exact: true }).click();
  await expect(page.getByText('使用重抽成片的原生画外音和现场声', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '修改提示词' }).click();
  const editRedraw = page.getByLabel('整条重抽提示词全文');
  await expect(editRedraw).toHaveValue(originalPrompt);
  await editRedraw.fill('重抽验收：从产品全景推进到手部特写。');
  await page.getByRole('button', { name: '应用到本次重抽' }).click();
  await expect(page.getByText('已修改提示词')).toBeVisible();
  await page.getByRole('button', { name: '确认整条重抽' }).click();
  await page.getByRole('button', { name: /候选 1 · 可预览/ }).waitFor({ timeout: 120_000 });
  assert.equal(submitted.at(-1).prompt, '重抽验收：从产品全景推进到手部特写。\n整条重抽');
  assert.equal((await workspace()).entries.find((entry) => entry.code === 'F01').promptText, originalPrompt);
  await expect(preview).toHaveAttribute('src', originalF01);
  await page.getByRole('button', { name: '采用整条' }).click();
  await expect(preview).not.toHaveAttribute('src', originalF01, { timeout: 120_000 });
  await page.getByRole('button', { name: '镜头 02', exact: true }).click();
  await expect(page.getByText('3.00–8.00 秒', { exact: true })).toBeVisible();
  const redrawn = path.join(root, 'redrawn-f01.mp4');
  fs.writeFileSync(redrawn, await responseBytes(await preview.getAttribute('src')));
  assert.ok(tone(redrawn, 7.96, 770) > 250 && tone(redrawn, 7.96, 330) < 20, '整条重抽采用新的整条声音');
  await expect.poll(async () => (await packagingState('F01')).autoCover.sourceSignature).not.toBe(initialF01.sourceSignature);
  await expect.poll(async () => (await packagingState('F01')).subtitlesPrepared).toBe(true);
  await waitForAuto('F01', 'ready');
  const redrawnPackaging = await packagingState('F01');
  assert.ok(redrawnPackaging.autoCover.media.frame >= 72 && redrawnPackaging.autoCover.media.frame < 192);
  assert.deepEqual(redrawnPackaging.options.coverMedia, f01Draft.options.coverMedia, '整条重抽后保留手动采用的 AI 封面');
  assert.ok(await coverHasColor(await responseBytes(`${packagingEndpoint}?cover=F01`), coverColors[1]), '重抽后的成片卡片保留生成封面');
  await page.getByRole('button', { name: '撤销替换' }).click();
  await expect(preview).toHaveAttribute('src', originalF01);
  assert.equal(digest(await responseBytes(oldF02.url)), oldF02.checksum);
  stage = 'TTS 和不配音的音轨尾段';
  await assertOtherSoundModes(media);
  stage = '不配音模式的残留字幕';
  const noVoiceDb = new Database(path.join(root, 'data', 'workbench.db'));
  try {
    const runId = noVoiceDb.prepare('SELECT id FROM one_click_film_runs WHERE projectId=?').pluck().get(projectId);
    assert.ok(runId);
    noVoiceDb.prepare(`UPDATE one_click_film_entries SET soundMode='none' WHERE runId=? AND code='F02'`).run(runId);
    noVoiceDb.prepare(`UPDATE one_click_film_video_jobs
      SET scriptSnapshotJson=json_set(scriptSnapshotJson,'$.soundMode','none')
      WHERE runId=? AND entryCode='F02'`).run(runId);
    noVoiceDb.prepare(`UPDATE one_click_film_packaging
      SET soundMode='none', optionsJson=json_set(optionsJson,'$.subtitles',json('true'))
      WHERE runId=? AND entryCode='F02'`).run(runId);
  } finally {
    noVoiceDb.close();
  }
  const noVoiceDraft = await packagingState('F02');
  assert.equal(noVoiceDraft.soundMode, 'none');
  assert.ok(noVoiceDraft.subtitleCues.length > 0, '不配音模式仍需保留旧稿字幕用于编辑');
  await page.goto(`/one-click-film/${projectId}?stage=review`);
  await openPackaging('F02');
  await page.getByRole('tab', { name: '字幕', exact: true }).click();
  await expect(page.getByText('不配音成片不导出口播字幕。', { exact: true })).toBeVisible();
  await expect(draftCaptionHint).toHaveCount(0);
  const noVoiceCoverFrames = noVoiceDraft.options.cover ? 20 : 0;
  await playhead.fill(String(noVoiceCoverFrames + Math.round(noVoiceDraft.subtitleCues[0].startSec * 24)));
  await expect(caption).toBeVisible();
  await page.getByRole('button', { name: '播放', exact: true }).click();
  await expect(caption).toHaveCount(0);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(caption).toBeVisible();
  assert.deepEqual(localErrors, []);
  if (output) {
    fs.mkdirSync(output, { recursive: true });
    for (const file of [...files, archive]) fs.copyFileSync(file, path.join(output, path.basename(file)));
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({
      role: 'employee', firstBodyFrame: 20, changedBodyFrames: [144, 215], originalAudioHz: 330,
      ignoredCandidateAudioHz: 990, bgmHz: 550, hdConversions: hdRequests.length, deliveries: checked,
    }, null, 2));
    fs.rmSync(path.join(output, 'failure.png'), { force: true });
  }
  console.log('员工验收通过：全景挑帧、451 回退、项目图构图、AI 候选采用与计费、返工联动，以及 24 fps / 380 帧正式交付和 ZIP 核验。');
} catch (error) {
  if (page && output) {
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
  }
  if (page) console.error('验收页面', new URL(page.url()).pathname, (await page.locator('body').innerText().catch(() => '')).slice(-1000));
  const databaseFile = path.join(root, 'data', 'workbench.db');
  if (fs.existsSync(databaseFile)) {
    const diagnostics = new Database(databaseFile, { readonly: true });
    try {
      console.error('隔离执行状态', diagnostics.prepare(`
        SELECT module, step, status, waitReason, waitDetail, requiredPoolsJson
        FROM execution_operations ORDER BY readySeq DESC LIMIT 8
      `).all());
    } catch { /* 尚未创建执行账本 */ }
    finally { diagnostics.close(); }
  }
  console.error(`员工验收停止在 ${stage}`, error, localErrors, (startupLog + '\n' + serverLog).replaceAll(root, '[验收数据根]'));
  throw error;
} finally {
  await browser?.close();
  if (app?.pid && app.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(app.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(-app.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  }
  fixture?.closeAllConnections();
  fixture?.close();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { fs.rmSync(root, { recursive: true, force: true }); break; }
    catch (error) { if (attempt === 9) console.warn('隔离目录清理失败', error.message); else await delay(100); }
  }
}
