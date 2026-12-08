import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { SubmitReferenceVideoRequest } from '../lib/video-providers/types.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-queue-reference-'));
process.env.CREATIVE_STUDIO_DATA_ROOT = root;
for (const key of Object.keys(process.env)) if (key.startsWith('CREATIVE_STUDIO_COS_')) delete process.env[key];

const { getDb, closeDb } = await import('../lib/db.ts');
const queue = await import('../lib/video-queue.ts');
const providers = await import('../lib/video-providers/index.ts');
const tailTransport = await import('../lib/company-gateway-tail-frame.ts');
const cos = await import('../lib/cos-media.ts');
const db = getDb();
db.prepare("INSERT INTO providers (id, name, baseUrl) VALUES ('images', 'images', 'http://local')").run();
const posterPath = path.join(root, 'poster.png');
const referencePath = path.join(root, 'reference.png');
const referenceOtherPath = path.join(root, 'reference-other.png');
await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#111111' } }).png().toFile(posterPath);
await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#336699' } }).png().toFile(referencePath);
await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#993366' } }).png().toFile(referenceOtherPath);

function project(id: string) {
  db.prepare("INSERT INTO projects (id, name, providerId, model, prompt) VALUES (?, ?, 'images', 'model', '')").run(id, id);
  db.prepare(`INSERT INTO image_assets (id, projectId, role, filename, path) VALUES (?, ?, 'input', 'poster.png', ?)`)
    .run(`poster-${id}`, id, posterPath);
}
function provider(id: string, type: string, model: string, baseUrl = 'http://fake.example') {
  db.prepare(`INSERT INTO video_providers
    (id, name, type, defaultModel, baseUrlEnv, apiKeyEnv, modelEnv, baseUrl, apiKey, enabled)
    VALUES (?, ?, ?, ?, '', '', '', ?, 'key', 1)`).run(id, id, type, model, baseUrl);
}
function referenceAsset(id: string, projectId: string, kind: 'image' | 'video' | 'audio', filePath = referencePath) {
  const mimeType = kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/mpeg';
  db.prepare(`INSERT INTO video_reference_assets
    (id, projectId, kind, filename, path, mimeType, byteSize, durationSec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, projectId, kind, `${id}.${kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'mp3'}`, filePath, mimeType, fs.existsSync(filePath) ? fs.statSync(filePath).size : 100, kind === 'image' ? null : 4);
}
function job(input: {
  id: string; projectId: string; providerId: string; model: string; resolution?: string;
  status?: string; providerTaskId?: string;
}) {
  db.prepare(`INSERT INTO video_jobs
    (id, projectId, sourceImageId, providerId, model, prompt, durationSec, generationMode, aspectRatio, resolution, status, maxAttempts)
    VALUES (?, ?, ?, ?, ?, 'reference prompt', 5, 'reference-to-video', '16:9', ?, ?, 1)`)
    .run(input.id, input.projectId, `poster-${input.projectId}`, input.providerId, input.model, input.resolution ?? '1080p', input.status ?? 'pending');
  if (input.providerTaskId) db.prepare('UPDATE video_jobs SET providerTaskId = ? WHERE id = ?').run(input.providerTaskId, input.id);
}
function link(jobId: string, orderIndex: number, assetId: string) {
  db.prepare('INSERT INTO video_job_references (jobId, orderIndex, assetId) VALUES (?, ?, ?)').run(jobId, orderIndex, assetId);
}
const failedAdapter = (onReference: (request: SubmitReferenceVideoRequest) => { providerTaskId: string; rawResponse: unknown }) => ({
  submit: async () => { throw new Error('reference job must not use frame submit'); },
  submitReference: async (request: SubmitReferenceVideoRequest) => onReference(request),
  poll: async () => ({ status: 'failed' as const, errorMessage: 'test complete', rawResponse: null }),
  minimumPollingTimeoutMs: () => 0,
});

const originalFetch = globalThis.fetch;
try {
  project('direct');
  provider('direct-20', 'jimeng', 'doubao-seedance-2-0-260128');
  provider('direct-25', 'jimeng', 'doubao-seedance-2-5-260628');
  referenceAsset('direct-first', 'direct', 'image');
  referenceAsset('direct-second', 'direct', 'image', referenceOtherPath);
  job({ id: 'direct-job-20', projectId: 'direct', providerId: 'direct-20', model: 'doubao-seedance-2-0-260128' });
  link('direct-job-20', 0, 'direct-second');
  link('direct-job-20', 1, 'direct-first');
  job({ id: 'direct-job-25', projectId: 'direct', providerId: 'direct-25', model: 'doubao-seedance-2-5-260628' });
  link('direct-job-25', 0, 'direct-first');
  const directRequests = new Map<string, SubmitReferenceVideoRequest>();
  providers.registerTestVideoAdapter('jimeng', failedAdapter((request) => {
    directRequests.set(request.model, request);
    return { providerTaskId: `remote-${request.model}`, rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'direct', concurrency: 2, timeoutMs: 60_000 });
  const direct20 = directRequests.get('doubao-seedance-2-0-260128')!;
  const direct25 = directRequests.get('doubao-seedance-2-5-260628')!;
  assert.equal(directRequests.size, 2);
  assert.equal(direct20.omniReferenceTaskType, undefined, '2.0 不得发送 omni 字段');
  assert.equal(direct25.omniReferenceTaskType, 'reference', '2.5 必须显式 reference');
  assert.ok(direct20.references[0].url.startsWith('data:image/png;base64,'));
  assert.notEqual(direct20.references[0].url, direct20.references[1].url, '素材顺序不能因相同 MIME 丢失');
  assert.ok(!('sourceImagePath' in direct20) && !('tailImagePath' in direct20), '海报与尾帧不得进入参考请求');
  assert.equal(direct20.aspectRatio, '16:9');
  assert.equal(direct20.resolution, '1080p');
  const decodedFirst = Buffer.from(direct20.references[0].url.split(',')[1], 'base64');
  const decodedSecond = Buffer.from(direct20.references[1].url.split(',')[1], 'base64');
  assert.ok(decodedFirst.equals(fs.readFileSync(referenceOtherPath)), '第一份素材必须保持请求顺序');
  assert.ok(decodedSecond.equals(fs.readFileSync(referencePath)), '第二份素材必须保持请求顺序');
  assert.ok(!decodedFirst.equals(fs.readFileSync(posterPath)), '海报字节不得混入参考素材');

  const widePath = path.join(root, 'wide-reference.png');
  const wideBytes = await sharp({ create: { width: 2048, height: 297, channels: 3, background: '#336699' } }).png().toBuffer();
  fs.writeFileSync(widePath, wideBytes);
  referenceAsset('direct-wide', 'direct', 'image', widePath);
  job({ id: 'direct-rework', projectId: 'direct', providerId: 'direct-25', model: 'doubao-seedance-2-5-260628' });
  link('direct-rework', 0, 'direct-wide');
  link('direct-rework', 1, 'direct-first');
  directRequests.clear();
  await queue.runVideoQueue({ projectId: 'direct', concurrency: 1, timeoutMs: 60_000 });
  const reworkRequest = directRequests.get('doubao-seedance-2-5-260628');
  assert.ok(reworkRequest, 'Seedance 2.5 的超宽显式参考图应规整后提交');
  assert.equal(reworkRequest.references.length, 2);
  const [wide, unchanged] = reworkRequest.references;
  assert.equal(wide.mimeType, 'image/jpeg');
  const { width: wideWidth, height: wideHeight } = await sharp(Buffer.from(wide.url.split(',')[1], 'base64')).metadata();
  assert.deepEqual([wideWidth, wideHeight], [2069, 828]);
  assert.ok(fs.readFileSync(widePath).equals(wideBytes), '交付副本不能覆盖已导入的参考图');
  assert.ok(Buffer.from(unchanged.url.split(',')[1], 'base64').equals(fs.readFileSync(referencePath)));

  project('implicit');
  provider('implicit-20', 'jimeng', 'doubao-seedance-2-0-260128');
  job({ id: 'implicit-job', projectId: 'implicit', providerId: 'implicit-20', model: 'doubao-seedance-2-0-260128' });
  let implicitRequest: SubmitReferenceVideoRequest | undefined;
  providers.registerTestVideoAdapter('jimeng', failedAdapter((request) => {
    implicitRequest = request;
    return { providerTaskId: 'remote-implicit', rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'implicit', concurrency: 1, timeoutMs: 60_000 });
  assert.ok(implicitRequest);
  assert.equal(implicitRequest.references.length, 1);
  assert.ok(Buffer.from(implicitRequest.references[0].url.split(',')[1], 'base64').equals(fs.readFileSync(posterPath)), '默认参考必须直接交付冻结来源图的原始字节');

  project('company');
  provider('company-25', 'openai-video', 'doubao-seedance-2-5-260628', 'http://127.0.0.1:4000');
  const oversizedPath = path.join(root, 'oversized.jpg');
  await sharp({ create: { width: 6287, height: 4192, channels: 3, background: '#ffffff' } }).jpeg().toFile(oversizedPath);
  const original = fs.readFileSync(oversizedPath);
  db.prepare("UPDATE image_assets SET originalPath=? WHERE id='poster-company'").run(oversizedPath);
  job({ id: 'company-job', projectId: 'company', providerId: 'company-25', model: 'doubao-seedance-2-5-260628' });
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'test-id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'test-key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.test';
  cos._resetCosMediaCacheForTest();
  tailTransport._setCompanyTailFrameRuntimeInspectorForTest(async () => ({
    status: 'ready', reason: '', proxyAvailable: true, cosConfigured: true, startedAt: null,
  }));
  let companyRequest: SubmitReferenceVideoRequest | undefined;
  let upload: Buffer | undefined;
  globalThis.fetch = (async (_url, input) => {
    if (input?.method === 'PUT') {
      assert.ok(Buffer.isBuffer(input.body));
      upload = input.body;
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  providers.registerTestVideoAdapter('openai-video', failedAdapter((request) => {
    companyRequest = request;
    return { providerTaskId: 'remote-company', rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'company', concurrency: 1, timeoutMs: 60_000 });
  assert.ok(upload, '超限冻结来源图应规整后经过 COS 交付');
  const delivered = await sharp(upload).metadata();
  assert.ok(delivered.width! <= 6000 && delivered.height! <= 6000);
  assert.ok(Math.abs(delivered.width! / delivered.height! - 6287 / 4192) < 0.001);
  assert.ok(fs.readFileSync(oversizedPath).equals(original), '视频参考副本不应修改原素材');
  assert.ok(companyRequest);
  assert.ok(companyRequest.references.every((reference) => reference.url.startsWith('https://cos.example.test/')));
  assert.ok(companyRequest.references.every((reference) => reference.url.includes('q-sign-algorithm=sha1')));
  assert.equal(companyRequest.omniReferenceTaskType, 'reference');
  assert.ok(!('sourceImagePath' in companyRequest) && !('tailImagePath' in companyRequest));

  project('oversized-company-source');
  const largePng = path.join(root, 'large-source.png');
  const largeBytes = await sharp({ create: { width: 1600, height: 2400, channels: 4, background: '#33669980' } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(largeBytes.length > 10 * 1024 * 1024);
  fs.writeFileSync(largePng, largeBytes);
  db.prepare("UPDATE image_assets SET originalPath=? WHERE id='poster-oversized-company-source'").run(largePng);
  for (const [model, resolution] of [['minimax-h3', '2K'], ['wan-3.0', '1080P'], ['qiniuyun/kling-4.0', '1080p']]) {
    const id = `large-${model}`;
    provider(id, 'openai-video', model, 'http://127.0.0.1:4000');
    job({ id, projectId: 'oversized-company-source', providerId: id, model, resolution });
  }
  cos._resetCosMediaCacheForTest();
  const uploads: Buffer[] = [];
  db.prepare("UPDATE video_jobs SET aspectRatio='3:4' WHERE model='qiniuyun/kling-4.0' AND projectId='oversized-company-source'").run();
  globalThis.fetch = async (_url, input) => {
    if (input?.method === 'PUT') {
      assert.ok(Buffer.isBuffer(input.body));
      uploads.push(input.body);
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
  const oversizedRequests = new Map<string, SubmitReferenceVideoRequest>();
  providers.registerTestVideoAdapter('openai-video', failedAdapter(request => {
    oversizedRequests.set(request.model, request);
    return { providerTaskId: 'remote-' + request.model, rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'oversized-company-source', concurrency: 3, timeoutMs: 60_000 });
  assert.equal(oversizedRequests.size, 3, '大图压缩成功后才提交三种全能参考任务');
  assert.equal(oversizedRequests.get('qiniuyun/kling-4.0')?.resolution, '1080p');
  assert.equal(oversizedRequests.get('qiniuyun/kling-4.0')?.aspectRatio, '3:4');
  for (const { references } of oversizedRequests.values()) {
    assert.equal(references.length, 1);
    assert.equal(references[0].mimeType, 'image/png');
    assert.ok(references[0].url.startsWith('https://cos.example.test/'));
  }
  assert.ok(uploads.length > 0);
  let croppedUploads = 0;
  for (const bytes of uploads) {
    assert.ok(bytes.length <= 10 * 1024 * 1024);
    const { format, hasAlpha, width, height } = await sharp(bytes).metadata();
    if (width! * 4 === height! * 3) croppedUploads++;
    else assert.deepEqual({ width, height }, { width: 1600, height: 2400 });
    assert.deepEqual({ format, hasAlpha }, { format: 'png', hasAlpha: true });
  }
  assert.equal(croppedUploads, 1, '只有可灵 4.0 的参考图上传副本应裁成 3:4');
  assert.ok(fs.readFileSync(largePng).equals(largeBytes));

  project('h3-dimension-limit');
  provider('h3-dimension-limit', 'openai-video', 'minimax-h3', 'http://127.0.0.1:4000');
  const tallPath = path.join(root, 'tall-reference.jpg');
  const tallImage = await sharp({ create: { width: 4342, height: 6513, channels: 3, background: '#336699' } })
    .jpeg().toBuffer();
  assert.ok(tallImage.length < 10 * 1024 * 1024, '图片仅超像素限制，未超文件大小限制');
  fs.writeFileSync(tallPath, tallImage);
  db.prepare("UPDATE image_assets SET originalPath=? WHERE id='poster-h3-dimension-limit'").run(tallPath);
  job({ id: 'h3-tall-source', projectId: 'h3-dimension-limit', providerId: 'h3-dimension-limit', model: 'minimax-h3', resolution: '2K' });
  uploads.length = 0;
  oversizedRequests.clear();
  await queue.runVideoQueue({ projectId: 'h3-dimension-limit', concurrency: 1, timeoutMs: 60_000 });
  assert.ok(oversizedRequests.has('minimax-h3'), 'H3 超边长参考副本规整后应提交');
  assert.equal(uploads.length, 1);
  const { width: h3Width, height: h3Height } = await sharp(uploads[0]).metadata();
  assert.deepEqual([h3Width, h3Height], [3840, 5760], 'H3 交给供应商的图须等比缩到允许边长');
  assert.ok(fs.readFileSync(tallPath).equals(tallImage));

  project('company-delivery-failure');
  provider('company-failure-25', 'openai-video', 'doubao-seedance-2-5-260628', 'http://127.0.0.1:4000');
  referenceAsset('company-failure-image', 'company-delivery-failure', 'image');
  job({
    id: 'company-failure-job', projectId: 'company-delivery-failure', providerId: 'company-failure-25',
    model: 'doubao-seedance-2-5-260628',
  });
  link('company-failure-job', 0, 'company-failure-image');
  cos._resetCosMediaCacheForTest();
  globalThis.fetch = (async () => new Response(null, { status: 500 })) as typeof fetch;
  let companyFailureSubmitCalls = 0;
  providers.registerTestVideoAdapter('openai-video', failedAdapter(() => {
    companyFailureSubmitCalls += 1;
    return { providerTaskId: 'must-not-exist', rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'company-delivery-failure', concurrency: 1, timeoutMs: 60_000 });
  assert.equal(companyFailureSubmitCalls, 0, '公司 COS 交付失败必须零生成 POST');

  project('delivery-failure');
  provider('failure-20', 'jimeng', 'doubao-seedance-2-0-260128');
  referenceAsset('failure-video', 'delivery-failure', 'video');
  job({ id: 'failure-job', projectId: 'delivery-failure', providerId: 'failure-20', model: 'doubao-seedance-2-0-260128' });
  link('failure-job', 0, 'failure-video');
  for (const key of Object.keys(process.env)) if (key.startsWith('CREATIVE_STUDIO_COS_')) delete process.env[key];
  let failureSubmitCalls = 0;
  providers.registerTestVideoAdapter('jimeng', failedAdapter(() => {
    failureSubmitCalls += 1;
    return { providerTaskId: 'must-not-exist', rawResponse: null };
  }));
  globalThis.fetch = (async () => { throw new Error('delivery failure must not reach upstream'); }) as typeof fetch;
  await queue.runVideoQueue({ projectId: 'delivery-failure', concurrency: 1, timeoutMs: 60_000 });
  assert.equal(failureSubmitCalls, 0, '视频无 COS 交付必须在 submitReference 前失败');
  assert.equal((db.prepare('SELECT providerTaskId FROM video_jobs WHERE id = ?').get('failure-job') as { providerTaskId: string | null }).providerTaskId, null);

  project('resume');
  provider('resume-20', 'jimeng', 'doubao-seedance-2-0-260128');
  referenceAsset('resume-image', 'resume', 'image', path.join(root, 'missing-reference.png'));
  job({
    id: 'resume-job', projectId: 'resume', providerId: 'resume-20', model: 'doubao-seedance-2-0-260128',
    status: 'needs_check', providerTaskId: 'already-remote',
  });
  link('resume-job', 0, 'resume-image');
  let resumeSubmitCalls = 0;
  providers.registerTestVideoAdapter('jimeng', failedAdapter(() => {
    resumeSubmitCalls += 1;
    return { providerTaskId: 'must-not-resubmit', rawResponse: null };
  }));
  await queue.runVideoQueue({ projectId: 'resume', concurrency: 1, timeoutMs: 60_000 });
  assert.equal(resumeSubmitCalls, 0, '已有 taskId 不得重新交付素材或重新 submit');
  assert.equal((db.prepare('SELECT providerTaskId FROM video_jobs WHERE id = ?').get('resume-job') as { providerTaskId: string }).providerTaskId, 'already-remote');

  // 回放已受理任务的下载环节，检查最终能进入预览／混剪的 MP4。
  const { runFfmpeg, probeVideoMedia } = await import('../lib/ffmpeg.ts');
  project('kling4-portrait');
  provider('portrait-provider', 'openai-video', 'qiniuyun/kling-4.0', 'http://127.0.0.1:4000');
  for (const [kind, width, height] of [['landscape', 320, 180], ['rounded', 1244, 1660], ['smaller', 120, 160], ['exact', 1242, 1656]] as const) {
    const id = 'portrait-' + kind;
    job({ id, projectId: 'kling4-portrait', providerId: 'portrait-provider', model: 'qiniuyun/kling-4.0',
      status: 'needs_check', providerTaskId: 'accepted-' + id });
    const url = 'http://127.0.0.1:4000/v1/videos/' + id + '/content';
    db.prepare("UPDATE video_jobs SET aspectRatio='3:4', providerStatus='download_failed', remoteVideoUrl=? WHERE id=?").run(url, id);
    const originalFile = path.join(root, id + '.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=24`, '-t', '0.25',
      '-c:v', 'libx264', '-y', originalFile], { timeoutMs: 10_000 });
    const originalBytes = fs.readFileSync(originalFile);
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), url);
      assert.equal(init?.method ?? 'GET', 'GET');
      return new Response(originalBytes, { headers: { 'Content-Type': 'video/mp4' } });
    };
    await queue.resumeVideoJobPolling(id);
    const saved = db.prepare('SELECT status, rejectedAt, rejectReason, localVideoPath FROM video_jobs WHERE id = ?').get(id) as {
      status: string; rejectedAt: string | null; rejectReason: string | null; localVideoPath: string };
    assert.equal(saved.status, 'succeeded', '已付费的原片应保存');
    if (kind === 'landscape') {
      assert.match(saved.rejectReason ?? '', /320×180.*3:4/, '横片应说明实际尺寸并从可用结果剔除');
      assert.ok(saved.rejectedAt);
      assert.ok(fs.readFileSync(saved.localVideoPath).equals(originalBytes));
    } else {
      assert.equal(saved.rejectedAt, null);
      const output = await probeVideoMedia(saved.localVideoPath);
      assert.deepEqual([output.width, output.height], [1242, 1656]);
      if (kind === 'exact') assert.ok(fs.readFileSync(saved.localVideoPath).equals(originalBytes));
    }
  }

  // One-click uses the confirmed script and the same project queue. Replay the gateway with a landscape response.
  const { ensureOneClickFilmSchemaReady } = await import('../lib/one-click-film/schema.ts');
  const { getOrCreateRun, createAnalysisVersion, confirmEntry } = await import('../lib/one-click-film/store.ts');
  const { submitOneClickFilmGeneration, syncGenerationStatus, listVideoJobs } = await import('../lib/one-click-film/generation.ts');
  const { openaiVideoAdapter } = await import('../lib/video-providers/openai-video.ts');
  await ensureOneClickFilmSchemaReady({ db, backupRoot: path.join(root, 'backups') });
  project('film-portrait');
  db.prepare("UPDATE image_assets SET usage='scene_seed' WHERE projectId='film-portrait'").run();
  const run = getOrCreateRun(db, 'film-portrait');
  const analysis = createAnalysisVersion(db, { run, sourceImageIds: ['poster-film-portrait'] });
  db.prepare(`INSERT INTO one_click_film_entries
    (id, runId, projectId, ordinal, code, structure, structureSource, soundMode, status, outline, narration, promptText,
     promptDurationSec, promptAspectRatio, analysisId, createdAt, updatedAt)
    VALUES ('film-entry', ?, 'film-portrait', 1, 'F01', 'scene', 'auto', 'native', 'pending', '沙发特写', '坐下来歇一歇。',
     '镜头缓慢移向沙发。', 8, '3:4', ?, datetime('now'), datetime('now'))`).run(run.id, analysis.id);
  const entry = confirmEntry(db, { run, code: 'F01' });
  const landscape = fs.readFileSync(path.join(root, 'portrait-landscape.mp4'));
  const requests: Record<string, unknown>[] = [];
  process.env.CREATIVE_STUDIO_COS_SECRET_ID = 'test-id';
  process.env.CREATIVE_STUDIO_COS_SECRET_KEY = 'test-key';
  process.env.CREATIVE_STUDIO_COS_DOMAIN = 'cos.example.test';
  cos._resetCosMediaCacheForTest();
  globalThis.fetch = async (url, init) => {
    if (new URL(String(url)).hostname === 'cos.example.test') return new Response(null, { status: init?.method === 'PUT' ? 200 : 404 });
    assert.equal(new URL(String(url)).origin, 'http://127.0.0.1:4000');
    if (init?.method === 'POST') {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({ id: 'film-remote' });
    }
    return String(url).endsWith('/content') ? new Response(landscape) : Response.json({ id: 'film-remote', status: 'completed' });
  };
  providers.registerTestVideoAdapter('openai-video', openaiVideoAdapter);
  const settings = { db, run, providerId: 'portrait-provider', durationSec: 8, aspectRatio: '3:4' };
  const submitted = await submitOneClickFilmGeneration(settings);
  await queue.runningVideoQueues.get(run.projectId)?.done;
  assert.deepEqual(submitted.submitted, ['F01']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].resolution, '1080p');
  assert.equal(requests[0].duration, 8);
  assert.equal(requests[0].aspect_ratio, 'adaptive');
  assert.ok(String(requests[0].prompt).includes('1242×1656') && String(requests[0].prompt).endsWith(entry.promptText));
  assert.ok(entry.promptText.includes('坐下来歇一歇。'));
  const receipt = db.prepare('SELECT resolution,requestKey FROM one_click_film_video_jobs WHERE runId=?').get(run.id) as { resolution: string; requestKey: string };
  assert.equal(receipt.resolution, '1080p');
  await syncGenerationStatus(db, run);
  const [film] = listVideoJobs(db, run);
  assert.equal(film.status, 'failed');
  assert.match(film.errorMessage ?? '', /320×180.*3:4/);
  assert.equal(film.localVideoPath, null);
  assert.equal(film.cuts, null);
  db.prepare('UPDATE one_click_film_video_jobs SET requestKey=? WHERE runId=?')
    .run(receipt.requestKey.replace('"1080p"', '""'), run.id);
  assert.deepEqual((await submitOneClickFilmGeneration({ ...settings, resolution: '1080p' })).reused, ['F01']);
  await queue.runningVideoQueues.get(run.projectId)?.done;
  assert.equal(requests.length, 1);

  console.log('video queue reference tests passed');
} finally {
  globalThis.fetch = originalFetch;
  tailTransport._setCompanyTailFrameRuntimeInspectorForTest(null);
  for (const key of Object.keys(process.env)) if (key.startsWith('CREATIVE_STUDIO_COS_')) delete process.env[key];
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
}
