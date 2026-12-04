// Task 01: production-only, isolated, offline batch review benchmark.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { register, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const scenarioIds = ['pool-open', 'pool-scrub', 'replay-replace', 'review-return', 'managed-repeat'];
export function benchmarkOptions(args) {
  const { values } = parseArgs({ args, options: {
    mode: { type: 'string' }, out: { type: 'string' },
    'delay-ms': { type: 'string', default: '0,200' }, samples: { type: 'string', default: '20' },
    'fixture-media': { type: 'string' },
  } });
  assert.ok(['before', 'after'].includes(values.mode), '--mode before|after 必填');
  assert.ok(values.out, '--out 必填');
  assert.ok(values['delay-ms'].split(',').every(n => /^\d+$/.test(n)), '延迟无效');
  const delayMs = values['delay-ms'].split(',').map(Number);
  assert.ok(delayMs.length && delayMs.every(n => Number.isInteger(n) && n >= 0 && n <= 5000), '延迟无效');
  const samples = Number(values.samples);
  assert.ok(Number.isInteger(samples) && samples >= 20, '每场景至少 20 样本');
  return { mode: values.mode, out: path.resolve(values.out), delayMs: [...new Set(delayMs)], samples,
    ...(values['fixture-media'] ? { fixtureMedia: path.resolve(values['fixture-media']) } : {}) };
}
export function hasCompleteCoverage(report, options) {
  return [0, 200].every(delay => options.delayMs.includes(delay) && scenarioIds.every(id => {
    const rows = report.scenarios[id]?.delays[String(delay)]?.samples;
    return rows && rows.filter(isCountableSample).length >= Math.max(20, options.samples);
  }));
}
export function isCountableSample(row) {
  return row.status === 'measured' && Number.isFinite(row.durationMs) && row.durationMs >= 0
    && !row.blankFrame && !row.brokenMedia && !row.responseErrors;
}
const percentile = (values, ratio) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * ratio) - 1] : null;
export function summarizeSamples(rows, minimum = 20) {
  const valid = rows.filter(isCountableSample);
  const summary = { count: valid.length, invalid: rows.length - valid.length, complete: valid.length >= minimum,
    p50Ms: percentile(valid.map(r => r.durationMs), 0.5), p95Ms: percentile(valid.map(r => r.durationMs), 0.95), maxMs: percentile(valid.map(r => r.durationMs), 1) };
  for (const key of ['bodyBytes', 'requests', 'status200', 'status206', 'status304', 'ffmpegCalls', 'fullHashReads', 'fullHashBytes',
    'thumbnailBytes', 'videoBytes', 'videoRequests', 'stripRequests', 'stripBytes', 'repeatedVideoBytes', 'cardVideoRequests', 'cardVideoElements', 'canceledRequests', 'poolRequests', 'arrangementRequests']) {
    summary[`total${key[0].toUpperCase()}${key.slice(1)}`] = valid.reduce((n, r) => n + (r[key] ?? 0), 0);
  }
  summary.pointerP95Ms = percentile(valid.flatMap(r => r.moves ?? []).map(r => r.durationMs), 0.95);
  return summary;
}

export async function createDelayProxy(origin, delayMs) {
  const upstream = new URL(origin);
  assert.equal(upstream.hostname, '127.0.0.1', '只允许回环服务');
  assert.ok(Number.isInteger(delayMs) && delayMs >= 0);
  const entries = [];
  const sockets = new Set();
  const server = createServer((incoming, outgoing) => {
    if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) return outgoing.writeHead(400).end();
    try { assertOfflineRequest(incoming.method, incoming.url); }
    catch { return outgoing.writeHead(403, { 'Cache-Control': 'no-store' }).end(); }
    const entry = { url: incoming.url, method: incoming.method, startedAt: Date.now(), bodyBytes: 0,
      range: incoming.headers.range ?? null, ifRange: incoming.headers['if-range'] ?? null,
      ifNoneMatch: incoming.headers['if-none-match'] ?? null, destination: incoming.headers['sec-fetch-dest'] ?? '', completed: false };
    entries.push(entry);
    const headers = { ...incoming.headers, host: upstream.host };
    if (headers.origin === `http://127.0.0.1:${server.address().port}`) headers.origin = origin;
    const target = request(new URL(incoming.url, upstream), { method: incoming.method, headers }, response => {
      entry.upstreamAt = Date.now(); entry.status = response.statusCode;
      entry.cacheControl = response.headers['cache-control'] ?? null;
      entry.etag = response.headers.etag ?? null; entry.previewKind = response.headers['x-preview-kind'] ?? null;
      entry.contentRange = response.headers['content-range'] ?? null;
      response.pause();
      const timer = setTimeout(() => {
        if (outgoing.destroyed) return response.destroy();
        entry.headersAt = Date.now();
        outgoing.writeHead(response.statusCode, response.headers);
        response.on('data', chunk => { entry.bodyBytes += chunk.length; });
        response.on('end', () => { entry.completed = true; entry.finishedAt = Date.now(); });
        response.on('error', () => outgoing.destroy());
        response.pipe(outgoing);
      }, delayMs);
      outgoing.once('close', () => { clearTimeout(timer); response.destroy(); });
    });
    target.on('error', error => {
      if (entry.clientCanceled) entry.cancelReason = error.code;
      else entry.error = error.code;
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    outgoing.once('close', () => {
      entry.clientCanceled = !outgoing.writableFinished;
      entry.finishedAt ??= Date.now();
      target.destroy();
    });
    incoming.pipe(target);
  }).listen(0, '127.0.0.1');
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${server.address().port}`, entries,
    close: () => new Promise(resolve => { server.close(resolve); for (const s of sockets) s.destroy(); }) };
}

export function writeReportOnce(out, report) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
export async function withTemporaryIsolation(action) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-'));
  try { return await action(root); }
  finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
}
export function assertOfflineRequest(method, url) {
  const parsed = new URL(url, 'http://127.0.0.1');
  assert.ok(parsed.hostname === '127.0.0.1', '仅允许回环网络');
  if (!['GET', 'HEAD'].includes(method)) {
    assert.ok(/^\/api\/(team\/(auth\/|users$)|providers$|projects$)/.test(parsed.pathname)
      || /^\/api\/batch-production\/batches\/[^/]+\/outputs\/[^/]+\/clips$/.test(parsed.pathname)
      || parsed.pathname === '/api/font-favorites', '禁止付费或生产任务提交：' + parsed.pathname);
  }
  return true;
}

// Test-only preload: observe real full-file SHA-256 reads and FFmpeg launches.
// It neither patches application functions nor changes their return values.
/* eslint-disable @typescript-eslint/no-require-imports -- this function is emitted verbatim as a CJS NODE_OPTIONS preload */
function serverProbe(config) {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const cp = require('node:child_process');
  const net = require('node:net');
  const path = require('node:path');
  const { syncBuiltinESMExports } = require('node:module');
  const buffers = new WeakMap();
  const log = row => fs.appendFileSync(config.log, JSON.stringify({ at: Date.now(), ...row }) + '\n');
  const mark = (buffer, file, position, length = buffer.length, offset = 0) => buffers.set(buffer.buffer,
    { file, position, length, memoryOffset: buffer.byteOffset + offset });
  const originalStream = fs.createReadStream;
  fs.createReadStream = function (file, options) {
    const stream = originalStream.call(this, file, options);
    if (String(file).includes('source-videos')) {
      let position = options?.start ?? 0;
      stream.on('data', chunk => { mark(chunk, String(file), position); position += chunk.length; });
    }
    return stream;
  };
  const originalOpen = fs.promises.open;
  fs.promises.open = async function (...args) {
    const handle = await originalOpen.apply(this, args);
    if (!String(args[0]).includes('source-videos')) return handle;
    const file = String(args[0]);
    const read = handle.read;
    const readFile = handle.readFile;
    let cursor = 0;
    handle.read = async function (...args) {
      const options = Buffer.isBuffer(args[0]) || ArrayBuffer.isView(args[0])
        ? { offset: args[1] ?? 0, position: args[3] } : args[0] ?? {};
      const position = options.position ?? cursor;
      const result = await read.apply(this, args);
      mark(result.buffer, file, position, result.bytesRead, options.offset ?? 0);
      cursor = position + result.bytesRead;
      return result;
    };
    handle.readFile = async function (...args) {
      const buffer = await readFile.apply(this, args);
      if (Buffer.isBuffer(buffer)) { mark(buffer, file, cursor); cursor += buffer.length; }
      return buffer;
    };
    return handle;
  };
  const originalHash = crypto.createHash;
  crypto.createHash = function (algorithm, options) {
    const hash = originalHash.call(this, algorithm, options);
    if (algorithm !== 'sha256') return hash;
    const update = hash.update;
    const digest = hash.digest;
    let file, bytes = 0, sequential = true;
    hash.update = function (data, ...args) {
      const source = ArrayBuffer.isView(data) ? buffers.get(data.buffer) : null;
      if (source) {
        const offset = data.byteOffset - source.memoryOffset;
        if ((file && file !== source.file) || offset < 0 || offset + data.byteLength > source.length || source.position + offset !== bytes) sequential = false;
        file = source.file; bytes += data.byteLength;
      } else sequential = false;
      return update.call(this, data, ...args);
    };
    hash.digest = function (...args) {
      if (sequential && file && bytes === fs.statSync(file).size) log({ event: 'full-sha256', bytes, file: path.basename(file) });
      return digest.apply(this, args);
    };
    return hash;
  };
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const original = cp[name];
    cp[name] = function (command, args, ...rest) {
      const tool = path.basename(String(command)).toLowerCase().replace(/\.exe$/, '');
      if (['ffmpeg', 'ffprobe'].includes(tool) && !args?.includes('-version')) log({ event: tool });
      return original.call(this, command, args, ...rest);
    };
  }
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    let options = args[0];
    if (Array.isArray(options)) options = options[0];
    if (!options || typeof options !== 'object') [options] = net._normalizeArgs(args);
    const host = String(options.host || 'localhost').replace(/^\[|\]$/g, '');
    if (!options.path && !['localhost', '127.0.0.1', '::1'].includes(host)) {
      log({ event: 'blocked-network' });
      throw new Error('benchmark 禁止外网连接');
    }
    return originalConnect.apply(this, args);
  };
  syncBuiltinESMExports();
}
/* eslint-enable @typescript-eslint/no-require-imports */

export function writeServerProbe(root) {
  const log = path.join(root, 'server-metrics.jsonl');
  const preload = path.join(root, 'batch-benchmark-probe.cjs');
  fs.writeFileSync(log, '');
  fs.writeFileSync(preload, `(${serverProbe.toString()})(${JSON.stringify({ log })});\n`);
  return { log, preload };
}
function readEvents(log) {
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const importSource = file => import(pathToFileURL(path.resolve(file)).href);
function encode(ffmpeg, args) {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true, encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, `FFmpeg 编码失败 ${result.error?.code ?? ''} ${result.stderr}`);
}

export async function prepareBatchFixtures(service, { mediaDirectory } = {}) {
  const { createUiAcceptanceApi } = await importSource('scripts/team-server/ui-acceptance-fixtures.mjs');
  const { activateFixtureAdministrator } = await importSource('scripts/team-server/page-speed-fixtures.mjs');
  const api = createUiAcceptanceApi(service.origin);
  const adminSession = await activateFixtureAdministrator(service, api, { id: 'batch-bench-admin', password: randomUUID() + 'Aa!9' });
  const employeeSessions = [];
  for (const id of ['batch-bench-a', 'batch-bench-b']) {
    const created = await api.createEmployee(adminSession, { employeeId: id, displayName: id });
    employeeSessions.push(await api.activate(id, created.credential, randomUUID() + 'Aa!9'));
  }
  const provider = await api.createProvider(adminSession, { name: '隔离离线供应商', apiKey: 'offline-fixture-only' });
  const project = await api.createProject(employeeSessions[0], { providerId: provider.id, productCode: 'BATCH-BENCH', editorName: '测速员工' });
  process.env.CREATIVE_STUDIO_DATA_ROOT = service.root;
  process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
  register(pathToFileURL(path.resolve('scripts/typescript-extension-loader.mjs')).href, import.meta.url);
  const versions = await importSource('lib/batch-production/versions.ts');
  const assetsModule = await importSource('lib/batch-production/assets.ts');
  const scriptsModule = await importSource('lib/batch-production/scripts.ts');
  const plansModule = await importSource('lib/batch-production/plans.ts');
  const { createTeamAccessContext } = await importSource('lib/team-service/resource-scopes.ts');
  const { setResourceAccessContext } = await importSource('lib/media-core/access-context.ts');
  const { resolveCoverContractHash } = await importSource('lib/batch-production/cover-contract.ts');
  const ffmpeg = (await import('ffmpeg-static')).default;
  const ffprobe = (await import('ffprobe-static')).default.path;
  const db = service.openDb();
  const owner = db.prepare("SELECT ownerUserId FROM team_resource_scopes WHERE resourceType='project' AND resourceId=?").get(project.id).ownerUserId;
  const access = createTeamAccessContext({ db, principal: { userId: owner, role: 'employee' } });
  setResourceAccessContext(access);
  try {
    const batchId = versions.createBatchProduction(db, project.id, '批量预览冻结夹具');
    const draftId = versions.createBatchProduction(db, project.id, '代理优先级草稿夹具');
    const batchVersionId = versions.createBatchProductionVersion(db, batchId, { copyCount: 4,
      defaultsJson: { outputPreset: '3:4', preset: '3:4', fps: 24, targetDurationSec: 10 } });
    const draftVersionId = versions.createBatchProductionVersion(db, draftId, { copyCount: 1 });
    const assets = [];
    const archived = mediaDirectory && fs.existsSync(path.join(mediaDirectory, 'manifest.json'))
      ? JSON.parse(fs.readFileSync(path.join(mediaDirectory, 'manifest.json'), 'utf8')) : null;
    if (archived) assert.equal(archived.length, 14, '冻结夹具清单必须有12视频与音频、封面，缺项拒绝复测');
    const restoreMedia = (relative, target) => {
      const entry = archived?.find(row => row.file === relative);
      if (archived) assert.ok(entry, `冻结夹具缺少 ${relative}`);
      if (!entry) return false;
      const source = path.join(mediaDirectory, relative);
      assert.equal(sha256(fs.readFileSync(source)), entry.sha256, '冻结媒体原件指纹不符，拒绝复测');
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      return true;
    };
    const videoRoot = path.join(service.root, 'storage', 'source-videos');
    fs.mkdirSync(videoRoot, { recursive: true });
    for (let index = 0; index < 12; index++) {
      const light = index >= 10;
      const file = path.join(videoRoot, `seed-20261203-${index}.mp4`);
      if (!restoreMedia(`source-videos/seed-20261203-${index}.mp4`, file)) encode(ffmpeg, ['-f', 'lavfi', '-i', `testsrc2=s=${light ? '640x360' : '1920x1080'}:r=24:d=6`,
        '-vf', `hue=h=${index * 23}`, '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast',
        ...(light ? ['-crf', '28'] : ['-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '16M']),
        '-pix_fmt', 'yuv420p', '-g', '24', '-movflags', '+faststart', file]);
      const probe = spawnSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
      assert.equal(probe.status, 0, '真实视频可探测');
      const metadata = JSON.parse(probe.stdout); const video = metadata.streams.find(s => s.codec_type === 'video');
      assert.ok(Number(metadata.format.duration) >= 5.9 && video.codec_name === 'h264');
      encode(ffmpeg, ['-i', file, '-frames:v', '1', '-f', 'null', '-']);
      const contentFingerprint = 'sha256:' + sha256(fs.readFileSync(file));
      const relativePath = path.relative(service.root, file).replaceAll('\\', '/');
      const locationJson = { kind: 'managed', relativePath };
      const assetId = assetsModule.createAsset(db, { projectId: project.id, sourceKind: 'managed', locationJson,
        contentFingerprint, mediaKind: 'video', mediaJson: { displayName: `测速素材${index + 1}`, role: index < 4 ? 'opening' : 'body',
          durationSec: 6, durationUs: 6_000_000, width: video.width, height: video.height } });
      db.prepare("INSERT INTO batch_asset_sources (id,assetId,sourceKind,locationJson,health,createdAt) VALUES (?,?,'managed',?,'healthy',?)")
        .run(randomUUID(), assetId, JSON.stringify(locationJson), new Date().toISOString());
      access.registerFile({ absolutePath: file, mimeType: 'video/mp4', references: [{ resourceType: 'batch_asset', resourceId: assetId, role: 'input' }] });
      const analysisId = assetsModule.createAnalysisVersionAndSetCurrent(db, { projectId: project.id, assetId,
        analyzerVersion: 'batch-preview-benchmark-v1', providerId: 'offline', model: 'fixed-seed',
        analysisJson: { usable: true, durationUs: 6_000_000,
          scenes: [{ startUs: 0, endUs: 6_000_000, qualityScore: 1, labels: ['产品'] }], coverFrameTimesUs: [500_000] } });
      versions.addAssetToPool(db, batchVersionId, { assetId, analysisId });
      versions.addAssetToPool(db, draftVersionId, { assetId, analysisId });
      assets.push({ assetId, contentFingerprint, bytes: fs.statSync(file).size, width: video.width, height: video.height,
        codec: video.codec_name, durationSec: Number(metadata.format.duration), light });
      console.log(`[夹具] ${index + 1}/12 ${video.width}x${video.height} ${fs.statSync(file).size} bytes 可解码`);
    }
    assert.ok(assets.filter(a => a.bytes >= 3 * 1024 * 1024 && a.width === 1920).length >= 10);
    const narrationRelative = 'batch-media/benchmark-narration.wav';
    const coverRelative = 'batch-media/benchmark-cover.jpg';
    fs.mkdirSync(path.join(service.root, 'storage/batch-media'), { recursive: true });
    if (!restoreMedia('benchmark-narration.wav', path.join(service.root, 'storage', narrationRelative)))
      encode(ffmpeg, ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10', '-c:a', 'pcm_s16le', path.join(service.root, 'storage', narrationRelative)]);
    if (!restoreMedia('benchmark-cover.jpg', path.join(service.root, 'storage', coverRelative)))
      encode(ffmpeg, ['-i', path.join(videoRoot, 'seed-20261203-0.mp4'), '-frames:v', '1', path.join(service.root, 'storage', coverRelative)]);
    const scriptId = scriptsModule.createProjectScript(db, project.id, { sourceKind: 'script_draft', sourceId: 'benchmark-script',
      title: '真实批量成片测速', bodyText: '第一段产品展示。第二段细节展示。第三段使用展示。第四段结构展示。第五段完成展示。', sourceVersion: '1',
      metadata: { targetDurationSec: 10, coverTitleJson: { primary: '真实批量成片', secondary: '固定夹具' }, contentRevision: 'seed-20261203' } });
    const snapshotId = scriptsModule.snapshotScriptIntoBatch(db, batchVersionId, { scriptId, copyCount: 4 });
    const planIds = plansModule.createOutputPlansForSnapshot(db, batchVersionId, snapshotId);
    const plans = [];
    for (const [planIndex, planId] of planIds.entries()) {
      const clips = Array.from({ length: 5 }, (_, index) => ({ clipId: `clip-${planIndex}-${index}`, segmentId: `segment-${index}`,
        sourceSegmentId: `segment-${index}`, assetId: assets[(planIndex + index) % 10].assetId,
        contentFingerprint: assets[(planIndex + index) % 10].contentFingerprint,
        sourceStartUs: 0, sourceEndUs: 2_000_000, timelineStartUs: index * 2_000_000, timelineEndUs: (index + 1) * 2_000_000,
        locked: false, playbackRate: 1 }));
      const segments = clips.map((clip, index) => ({ id: clip.segmentId, sourceSegmentId: clip.segmentId, text: `第${index + 1}段产品展示`, startUs: index * 2_000_000, endUs: (index + 1) * 2_000_000, timingSource: 'aligned' }));
      const outputVersionId = plansModule.createOutputVersion(db, planId, { arrangementJson: {
        schemaVersion: 'batch-allocation-v1', preset: '3:4', fps: 24, targetDurationUs: 10_000_000, productionReady: true, editRevision: 1,
        review: { decision: 'approved', decidedAt: '2026-12-03T00:00:00.000Z' }, clips, cover: { assetId: clips[0].assetId, timeUs: 500_000 },
        narration: { schemaVersion: 'batch-narration-v2', mode: 'local_ready', productionReady: true, audioRelativePath: narrationRelative, durationUs: 10_000_000, gainDb: 0, segments },
        subtitle: { cues: segments }, preserveGaps: true, music: { trackId: null, gainDb: -18, fadeInSec: 1, fadeOutSec: 1 }, warnings: [], blockers: [],
      } });
      const taskId = randomUUID(); const attemptId = randomUUID(); const now = new Date().toISOString();
      db.prepare("INSERT INTO batch_tasks (id,projectId,batchId,workType,targetKind,targetId,status,requestKey,expectedState,progressJson,attemptCount,createdAt,updatedAt) VALUES (?,?,?,'render','output_version_cover',?,'succeeded',?,'running','{}',1,?,?)")
        .run(taskId, project.id, batchId, outputVersionId, `cover:${outputVersionId}:${resolveCoverContractHash(db, outputVersionId)}`, now, now);
      db.prepare("INSERT INTO batch_task_attempts (id,taskId,attemptNumber,status,progressJson,resultJson,startedAt,finishedAt,createdAt) VALUES (?,?,1,'succeeded','{}',?,?,?,?)")
        .run(attemptId, taskId, JSON.stringify({ projectId: project.id, batchId, batchVersionId, planId, outputVersionId, coverRelativePath: coverRelative, productionReady: true }), now, now, now);
      for (const [relativePath, mimeType] of [[coverRelative, 'image/jpeg'], [narrationRelative, 'audio/wav']]) {
        access.registerFile({ absolutePath: path.join(service.root, 'storage', relativePath), mimeType, references: [{ resourceType: 'batch_plan', resourceId: planId, role: 'output' }] });
      }
      plans.push({ planId, outputVersionId, clips: clips.length, coverAttemptId: attemptId });
    }
    assert.equal(plans.length, 4);
    versions.updateBatchProductionStatus(db, project.id, batchId, 'running');
    if (mediaDirectory && !archived) {
      fs.mkdirSync(mediaDirectory, { recursive: true });
      const files = assets.map((_, i) => [`source-videos/seed-20261203-${i}.mp4`, path.join(videoRoot, `seed-20261203-${i}.mp4`)]);
      files.push(['benchmark-narration.wav', path.join(service.root, 'storage', narrationRelative)], ['benchmark-cover.jpg', path.join(service.root, 'storage', coverRelative)]);
      const manifest = [];
      for (const [file, source] of files) {
        fs.mkdirSync(path.dirname(path.join(mediaDirectory, file)), { recursive: true });
        fs.copyFileSync(source, path.join(mediaDirectory, file), fs.constants.COPYFILE_EXCL);
        manifest.push({ file, bytes: fs.statSync(source).size, sha256: sha256(fs.readFileSync(source)) });
      }
      writeReportOnce(path.join(mediaDirectory, 'manifest.json'), manifest);
    }
    return { projectId: project.id, batchId, batchVersionId, draftId, draftVersionId, assets, plans,
      mediaDirectory, mediaManifestSha256: mediaDirectory ? sha256(fs.readFileSync(path.join(mediaDirectory, 'manifest.json'))) : null,
      session: employeeSessions[0], sessionB: employeeSessions[1], seed: '20261203', realPaidProviderCalls: 0 };
  } finally { setResourceAccessContext(null); db.close(); }
}

export function networkEvidence(entries, sources = { cards: [], player: [] }) {
  const rows = entries.map(row => ({ ...row }));
  const video = row => /\/preview\/|\/assets\/[^/]+\/preview(?:\?|$)/.test(row.url) && !row.url.includes('previewInfo=1');
  const thumb = row => row.url.includes('/thumbnail?');
  const strip = row => row.url.includes('/scrub-strip?');
  const bytes = filter => rows.filter(filter).reduce((total, row) => total + row.bodyBytes, 0);
  const seen = new Set();
  let repeatedVideoBytes = 0;
  for (const row of rows.filter(video)) {
    const key = row.url + ':' + (row.contentRange ?? 'full');
    if (seen.has(key)) repeatedVideoBytes += row.bodyBytes;
    seen.add(key);
  }
  return { requests: rows.length, bodyBytes: bytes(() => true),
    status200: rows.filter(r => r.status === 200).length, status206: rows.filter(r => r.status === 206).length,
    status304: rows.filter(r => r.status === 304).length,
    responseErrors: rows.filter(r => r.status >= 400 || (r.error && !r.clientCanceled)).length,
    canceledRequests: rows.filter(r => r.clientCanceled).length,
    videoRequests: rows.filter(video).length, videoBytes: bytes(video), repeatedVideoBytes,
    thumbnailRequests: rows.filter(thumb).length, thumbnailBytes: bytes(thumb),
    stripRequests: rows.filter(strip).length, stripBytes: bytes(strip),
    cardVideoRequests: rows.filter(r => video(r) && sources.cards.includes(r.url) && !sources.player.includes(r.url)).length,
    ambiguousCardOrPlayerVideoRequests: rows.filter(r => video(r) && sources.cards.includes(r.url) && sources.player.includes(r.url)).length,
    poolRequests: rows.filter(r => /\/batch-production\/(prepare|batches\/[^/]+\?)/.test(r.url)).length,
    arrangementRequests: rows.filter(r => r.url.includes('/arrangement?')).length, network: rows };
}

export async function installBrowserProbe(context) {
  await context.addInitScript(() => {
    window.__batchDraws = [];
    window.__batchPointerFrames = [];
    document.addEventListener('pointermove', event => {
      const card = event.target.closest?.('section[aria-label="素材池"] article');
      if (!card || !window.__batchPointerToken) return;
      const token = window.__batchPointerToken;
      const at = performance.now();
      requestAnimationFrame(() => {
        const video = card.querySelector('video');
        window.__batchPointerFrames.push({ token, durationMs: performance.now() - at,
          videoTime: video?.currentTime ?? null, readyState: video?.readyState ?? null, seeking: video?.seeking ?? null,
          progress: card.innerText.match(/\d+:\d+\.\d/)?.[0] ?? null });
      });
    }, true);
    const original = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      const result = original.apply(this, args);
      const source = args[0];
      if (source instanceof HTMLVideoElement && source.readyState >= 2 && !source.seeking
          && this.canvas.closest('[aria-label="成片实时预览"]')) {
        window.__batchDraws.push({ at: performance.now(), src: source.currentSrc, time: source.currentTime });
        if (window.__batchDraws.length > 2000) window.__batchDraws.shift();
      }
      return result;
    };
  });
}
const reviewButton = page => page.getByRole('button', { name: /检查成片/ }).first();
const pool = page => page.locator('section[aria-label="素材池"]');
const preview = page => page.locator('div[aria-label="成片实时预览"]');

async function openBatch(page, fixture, origin) {
  const response = await page.goto(`${origin}/projects/${fixture.projectId}?tab=final-edit`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  assert.equal(response.status(), 200);
  await page.getByRole('tab', { name: '批量生产', exact: true }).click();
  await page.getByRole('button', { name: /批量预览冻结夹具/ }).click();
  await reviewButton(page).waitFor({ state: 'visible' });
}
async function waitThumbnails(page) {
  const result = await page.waitForFunction(() => {
    const section = document.querySelector('section[aria-label="素材池"]');
    if (!section) return false;
    const images = [...section.querySelectorAll('article img')].filter(img => {
      const rect = img.getBoundingClientRect();
      return rect.width > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
    });
    if (images.length < 3 || !images.every(img => img.complete && img.naturalWidth > 0)) return false;
    return { count: images.length, videos: section.querySelectorAll('article video').length };
  }, null, { timeout: 60_000 });
  return result.jsonValue();
}
async function seekTo(page, seconds) {
  await preview(page).getByRole('slider', { name: '播放位置' }).evaluate((element, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, String(value));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, seconds);
}
async function paintedFrame(page, assetId, since) {
  const handle = await page.waitForFunction(({ assetId, since }) => {
    const draw = window.__batchDraws?.find(d => d.at >= since && d.src.includes(assetId));
    if (!draw) return false;
    const canvas = document.querySelector('[aria-label="成片实时预览"] canvas');
    if (!canvas) return false;
    const pixels = canvas.getContext('2d').getImageData(Math.floor(canvas.width / 4), Math.floor(canvas.height / 4), 8, 8).data;
    return pixels.some((v, i) => i % 4 !== 3 && v > 20) ? draw : false;
  }, { assetId, since }, { timeout: 60_000 });
  return handle.jsonValue();
}
async function playFrame(page, assetId) {
  const since = await page.evaluate(() => performance.now());
  await seekTo(page, 3.4); // second body clip, beyond the 20-frame intro
  const play = preview(page).getByRole('button', { name: '播放', exact: true });
  if (await play.count()) await play.click();
  const draw = await paintedFrame(page, assetId, since);
  const pause = preview(page).getByRole('button', { name: '暂停', exact: true });
  if (await pause.count()) await pause.click();
  return { durationMs: draw.at - since, src: new URL(draw.src).pathname, sourceTimeSec: draw.time };
}

export async function sampleScenario(id, browser, proxy, fixture, processLog, sampleIndex) {
  const context = await browser.newContext({ viewport: { width: 1536, height: 864 }, locale: 'zh-CN', serviceWorkers: 'block' });
  await context.addCookies(fixture.session.cookies.map(cookie => {
    const at = cookie.indexOf('='); return { url: proxy.origin, name: cookie.slice(0, at), value: cookie.slice(at + 1) };
  }));
  await installBrowserProbe(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let startIndex = proxy.entries.length;
  let eventIndex = readEvents(processLog).length;
  let started = performance.now();
  let detail = {};
  try {
    if (id !== 'managed-repeat') {
      await openBatch(page, fixture, proxy.origin);
      startIndex = proxy.entries.length; eventIndex = readEvents(processLog).length; started = performance.now();
      await reviewButton(page).click();
      const thumbnails = await waitThumbnails(page);
      if (id === 'pool-open') {
        detail = { visibleThumbnails: thumbnails.count, cardVideos: thumbnails.videos };
      } else {
        await page.waitForTimeout(500); // settle initial metadata; excluded from the measured interval
        startIndex = proxy.entries.length; eventIndex = readEvents(processLog).length; started = performance.now();
        if (id === 'pool-scrub') {
          const moves = [];
          const cards = pool(page).locator('article');
          for (let card = 0; card < 3; card++) {
            const poster = cards.nth(card).locator('div').first();
            await poster.scrollIntoViewIfNeeded();
            const box = await poster.boundingBox();
            for (let pass = 0; pass < 2; pass++) {
              for (let position = 0; position < 10; position++) {
                const token = `${card}-${pass}-${position}`;
                await page.evaluate(token => { window.__batchPointerToken = token; }, token);
                await page.mouse.move(box.x + 2 + (box.width - 4) * position / 9, box.y + box.height / 2);
                const handle = await page.waitForFunction(token => window.__batchPointerFrames.find(row => row.token === token), token, { timeout: 5000 });
                moves.push({ card, pass, position, ...await handle.jsonValue() });
              }
              await page.mouse.move(box.x - 3, box.y - 3);
            }
          }
          detail = { moves };
        } else if (id === 'replay-replace') {
          // Replace clip 2 through the real UI drop handler so the cover stays stable.
          const firstAsset = fixture.assets[1].assetId;
          const frames = [await playFrame(page, firstAsset)];
          const planId = fixture.plans[0].planId;
          const base = `/api/batch-production/batches/${fixture.batchId}/outputs/${planId}`;
          for (const assetId of [fixture.assets[3].assetId, firstAsset]) {
            const target = page.locator('section[aria-label="统一时间轴"] div[class*="clipBlock"]').nth(1);
            await target.scrollIntoViewIfNeeded();
            const box = await target.boundingBox();
            const dataTransfer = await page.evaluateHandle(assetId => {
              const data = new DataTransfer(); data.setData('application/json', JSON.stringify({ assetId })); return data;
            }, assetId);
            const changed = page.waitForResponse(r => r.url().includes(`${base}/clips?`) && r.request().method() === 'POST');
            const event = { dataTransfer, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
            await target.dispatchEvent('dragover', event);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
            await target.dispatchEvent('drop', event);
            const response = await changed;
            assert.equal(response.status(), 200, (await response.text()).slice(0, 300));
            frames.push(await playFrame(page, assetId));
            await dataTransfer.dispose();
          }
          detail = { frames, firstFrameMs: frames.map(f => f.durationMs) };
        } else if (id === 'review-return') {
          await playFrame(page, fixture.assets[1].assetId);
          await page.getByRole('button', { name: /导出成片/ }).first().click();
          startIndex = proxy.entries.length; eventIndex = readEvents(processLog).length; started = performance.now();
          await reviewButton(page).click();
          await preview(page).waitFor({ state: 'visible' });
          detail = { frame: await playFrame(page, fixture.assets[1].assetId) };
        }
      }
    } else {
      // This scenario measures only managed media reuse. A same-origin JSON
      // document avoids unrelated project-list navigation/prefetch traffic.
      await page.goto(proxy.origin + '/api/team/health/ready', { waitUntil: 'domcontentloaded' });
      const thumbnailUrls = fixture.assets.slice(0, 4).map(asset => `/api/batch-production/assets/${asset.assetId}/thumbnail?projectId=${fixture.projectId}&v=${asset.contentFingerprint.replace('sha256:', '')}`);
      const videoUrl = `/api/batch-production/preview/${fixture.assets[0].assetId}?projectId=${fixture.projectId}&batchId=${fixture.batchId}&batchVersionId=${fixture.batchVersionId}`;
      startIndex = proxy.entries.length; eventIndex = readEvents(processLog).length; started = performance.now();
      const passes = [];
      for (let pass = 0; pass < 2; pass++) {
        const index = proxy.entries.length;
        const media = await page.evaluate(async urls => {
          const results = [];
          for (const url of urls) {
            const response = await fetch(url);
            results.push({ status: response.status, bytes: (await response.arrayBuffer()).byteLength });
          }
          return results;
        }, [...thumbnailUrls, videoUrl]);
        assert.ok(media.every(r => r.status === 200 || r.status === 206));
        passes.push({ pass, ...networkEvidence(proxy.entries.slice(index)) });
      }
      detail = { passes };
    }
    const durationMs = performance.now() - started;
    // Drain streams initiated by the action before assigning bytes to a sample.
    await page.waitForTimeout(300);
    const events = readEvents(processLog).slice(eventIndex);
    const sources = await page.evaluate(() => {
      const urls = selector => [...document.querySelectorAll(selector)].map(v => {
        const url = new URL(v.currentSrc || v.src, location.href); return url.pathname + url.search;
      });
      return { cards: urls('section[aria-label="素材池"] article video'), player: urls('[aria-label="成片实时预览"] video') };
    });
    const network = networkEvidence(proxy.entries.slice(startIndex), sources);
    const valid = network.responseErrors === 0 && errors.length === 0;
    return { status: valid ? 'measured' : 'invalid', sampleIndex, durationMs: valid ? durationMs : null,
      ...(valid ? {} : { reason: 'HTTP 或页面运行错误', observedDurationMs: durationMs }), ...network, ...detail,
      cardVideoElements: sources.cards.length,
      ffmpegCalls: events.filter(e => e.event === 'ffmpeg').length,
      fullHashReads: events.filter(e => e.event === 'full-sha256').length,
      fullHashBytes: events.filter(e => e.event === 'full-sha256').reduce((sum, e) => sum + e.bytes, 0), pageErrors: errors };
  } catch (error) {
    return { status: 'invalid', sampleIndex, durationMs: null, reason: String(error.stack ?? error).slice(0, 3000),
      ...networkEvidence(proxy.entries.slice(startIndex)), pageErrors: errors,
      pageState: await page.locator('body').innerText().catch(() => ''),
      mediaState: await page.locator('video').evaluateAll(videos => videos.map(v => ({ src: v.currentSrc, readyState: v.readyState, time: v.currentTime, error: v.error?.message }))).catch(() => []) };
  } finally { await context.close(); }
}

export async function runBenchmark(options, report) {
  const { withLocalService } = await importSource('scripts/team-server/page-speed-fixtures.mjs');
  const { chromium } = await import('@playwright/test');
  let isolatedRoot;
  await withLocalService(async service => {
    isolatedRoot = service.root;
    report.buildId = service.buildId;
    const mediaDirectory = options.fixtureMedia ?? path.join(path.dirname(options.out), 'fixture-media-v1');
    if (options.mode === 'after') assert.ok(fs.existsSync(path.join(mediaDirectory, 'manifest.json')), 'after 必须通过 --fixture-media 复用冻结原件');
    const fixture = await prepareBatchFixtures(service, { mediaDirectory });
    report.fixture = { ...fixture, session: undefined, sessionB: undefined };
    console.log('[夹具] 12视频/4成片/双员工/草稿批次就绪，开始真实浏览器采样');
    const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-features=Translate', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    try {
      for (const delay of options.delayMs) {
        const proxy = await createDelayProxy(service.origin, delay);
        try {
          for (const id of scenarioIds) {
            report.scenarios[id] ??= { delays: {} };
            const rows = [];
            report.scenarios[id].delays[String(delay)] = { samples: rows };
            for (let index = 0; index < options.samples; index++) {
              const row = await sampleScenario(id, browser, proxy, fixture, path.join(service.root, 'server-metrics.jsonl'), index);
              rows.push(row);
              console.log(`[采样] ${delay}ms ${id} ${index + 1}/${options.samples} ${row.status} ${row.durationMs?.toFixed(1) ?? row.reason.slice(0, 250)}`);
              if (!isCountableSample(row)) throw new Error(`${delay}ms ${id} 无效样本，保留诊断后停止，禁止冒充达标`);
            }
            const summary = summarizeSamples(rows, options.samples);
            report.scenarios[id].delays[String(delay)].summary = summary;
            console.log(`[场景完成] ${delay}ms ${id} p50=${summary.p50Ms.toFixed(1)} p95=${summary.p95Ms.toFixed(1)} max=${summary.maxMs.toFixed(1)}`);
          }
        } finally { await proxy.close(); }
      }
    } finally {
      await browser.close();
      report.serverEvents = readEvents(path.join(service.root, 'server-metrics.jsonl'));
    }
  }, { configure: ({ root, env }) => {
    isolatedRoot = root;
    const probe = writeServerProbe(root);
    env.NODE_OPTIONS += ' --require=' + JSON.stringify(probe.preload);
    report.isolation = { dataRoot: root, loopback: true, noExternalNetwork: true };
  } }).finally(() => { report.cleanup = { rootRemoved: !fs.existsSync(isolatedRoot) }; });
}

async function main() {
  let options;
  const report = { schemaVersion: 1, kind: 'batch-preview-speed-baseline', startedAt: new Date().toISOString(), scenarios: {}, status: 'incomplete' };
  try {
    options = benchmarkOptions(process.argv.slice(2));
    assert.ok(!fs.existsSync(options.out), '报告已存在，拒绝覆盖');
    const git = args => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
    report.source = { commit: git(['rev-parse', 'HEAD']), collectorSha256: sha256(fs.readFileSync(fileURLToPath(import.meta.url))),
      productionDiff: git(['diff', 'HEAD', '--', 'app', 'components', 'lib', 'runtime', 'public', 'next.config.ts', 'package.json', 'package-lock.json', 'instrumentation.ts']) };
    assert.equal(report.source.productionDiff, '', '生产源码必须与记录 commit 一致');
    report.options = options; report.mode = options.mode;
    report.platform = { node: process.version, os: os.platform(), release: os.release() };
    report.method = { transport: 'loopback-http', browserHttpCache: true, rttMs: 'one delay before response headers; no per-chunk delay',
      bodyBytes: 'actual proxy response chunks; excludes HTTP headers; 304 bodies zero', freshContextPerSample: true,
      sourceHash: 'stream or fd contiguous SHA-256 coverage 0..fileSize; bounded witnesses excluded',
      replacement: 'real timeline dragover/drop UI; saved by public clips endpoint; decoded nonblank A/B/A frames',
      pointerResponse: 'page pointermove capture timestamp to next rAF, excluding CDP transport; video seeking/readyState recorded separately',
      hiddenVideo: 'cardVideoElements is authoritative; cardVideoRequests counts card-only source URLs; URLs shared with player are ambiguousCardOrPlayerVideoRequests',
      repeatHost: 'same-origin /api/team/health/ready document; repeat media requests use unmodified browser fetch default cache',
      scheduler: 'fixture draft reserved for ticket05; no paid/main-production jobs executed',
      mediaState: 'server thumbnails cold only on first open; subsequent samples warm; Chromium context cold per independent sample' };
    // Apply the same guard to fixture helpers in this process as the service.
    await importSource('scripts/team-server/no-external-network.cjs'); syncBuiltinESMExports();
    await runBenchmark(options, report);
    assert.ok(report.cleanup.rootRemoved);
    assert.ok(!report.serverEvents.some(e => e.event === 'blocked-network'));
    assert.ok(hasCompleteCoverage(report, options), '未齐五场景0/200ms各至少20有效样本，拒绝冻结');
    report.status = 'complete';
  } catch (error) {
    report.error = String(error.stack ?? error).slice(0, 6000);
    console.error(error.message); process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  if (!options || fs.existsSync(options.out)) return;
  const out = report.status === 'complete' ? options.out : options.out.replace(/\.json$/i, '') + `.incomplete-${Date.now()}.json`;
  writeReportOnce(out, report);
  console.log(`[报告] ${report.status} ${out} SHA-256 ${sha256(fs.readFileSync(out))}`);
  if (report.status === 'complete' && options.mode === 'before') fs.chmodSync(out, 0o444);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
