// Production-build browser benchmark for the project workflow and mixcut
// packaging path. All fixtures live under a fresh temporary data root; this
// script never uses the repository's data/, storage/, or real provider keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { register } from 'node:module';
import net from 'node:net';
import { createServer, request as requestUpstream } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const minimumSamples = 20;
export const defaultRouteDelayMs = 200;
export const scenarioDefinitions = [
  { id: 'first-step-switch', name: '首次依次切换步骤（停留 1.5 秒）' },
  { id: 'cold-step-switch', name: '纯冷切步骤（首屏后立即点击）' },
  { id: 'mixcut-cover-track', name: '混剪封面底图与视频轨道就绪' },
  { id: 'packaging-ready', name: '封面包装 f1 / f2 首次与跨项目二次' },
  { id: 'mixcut-substep-return', name: '混剪内子步骤切回预览' },
  { id: 'managed-media-repeat', name: '重复查看同批受管媒体' },
];
export const workflowSteps = [
  { id: 'storyboard', label: '分镜' },
  { id: 'script', label: '脚本' },
  { id: 'video', label: '视频' },
  { id: 'final-edit', label: '混剪' },
];
export const fixtureHttpPlan = [
  ['GET', '/api/team/auth/csrf'],
  ['POST', '/api/team/auth/login'],
  ['POST', '/api/team/auth/change-password'],
  ['POST', '/api/team/users'],
  ['POST', '/api/providers'],
  ['POST', '/api/projects'],
  ['POST', '/api/team/uploads'],
  ['PUT', '/api/team/uploads/upload-id/parts/1'],
  ['POST', '/api/team/uploads/upload-id/complete'],
  ['GET', '/api/projects/project-id'],
  ['GET', '/api/shot-sets/shot-set-id/video-jobs'],
];

const modes = new Set(['before', 'after']);

function processProbeSource(logPath) {
  return `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const target = ${JSON.stringify(logPath)};
function toolName(command) {
  const name = path.basename(String(command || '')).toLowerCase().replace(/\\.exe$/, '');
  return name === 'ffmpeg' || name === 'ffprobe' ? name : '';
}
function record(command, args, phase = 'start', extra = {}) {
  const tool = toolName(command);
  if (!tool) return;
  const list = Array.isArray(args) ? args.map(String) : [];
  if (list.includes('-version')) return;
  fs.appendFileSync(target, JSON.stringify({ at: Date.now(), tool, phase, args: list.slice(0, 10), ...extra }) + '\\n');
}
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = childProcess[name];
  if (typeof original !== 'function') continue;
  childProcess[name] = function benchmarkProcessProbe(command, args, ...rest) {
    record(command, args);
    const result = original.call(this, command, args, ...rest);
    if (name === 'spawn' && result && typeof result.on === 'function') {
      let stderrTail = '';
      result.stderr?.on?.('data', (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-1500);
      });
      result.on('close', (code, signal) => record(command, args, 'exit', { code, signal, stderrTail }));
    } else if (name === 'spawnSync' && result) {
      record(command, args, 'exit', { code: result.status, signal: result.signal });
    }
    return result;
  };
}
`;
}

export function appendNodeOption(current, file) {
  return [String(current || '').trim(), `--require=${file}`].filter(Boolean).join(' ');
}

export function routeDelayValues(value = `0,${defaultRouteDelayMs}`) {
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new Error('--delay-ms 至少需要一个延迟值');
  const delays = [...new Set(parts.map((part) => {
    if (!/^\d+$/.test(part)) throw new Error('--delay-ms 只接受逗号分隔的非负整数延迟');
    return Number(part);
  }))].sort((left, right) => left - right);
  if (delays.some((delay) => delay > 5_000)) throw new Error('--delay-ms 不能超过 5000 毫秒');
  return delays;
}

export function benchmarkOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      mode: { type: 'string' },
      out: { type: 'string' },
      'delay-ms': { type: 'string' },
      samples: { type: 'string' },
      scenario: { type: 'string' },
      'packaging-cache': { type: 'boolean' },
      'build-commit': { type: 'string' },
    },
  });
  if (!modes.has(values.mode)) throw new Error('显式指定 --mode=before 或 --mode=after');
  if (!values.out) throw new Error('指定 --out <独立报告路径>');
  const samples = values.samples === undefined ? minimumSamples : Number(values.samples);
  if (!Number.isSafeInteger(samples) || samples < minimumSamples) throw new Error(`--samples 至少 20`);
  if (values.scenario && !scenarioDefinitions.some(({ id }) => id === values.scenario)) throw new Error('未知的测速场景');
  if (values['packaging-cache'] && values.scenario !== 'packaging-ready') {
    throw new Error('--packaging-cache 需要 --scenario packaging-ready');
  }
  if (values['build-commit'] && !/^[a-f0-9]{40}$/.test(values['build-commit'])) throw new Error('--build-commit 需要完整提交 SHA');
  return {
    mode: values.mode,
    out: path.resolve(values.out),
    samples,
    delayMs: routeDelayValues(values['delay-ms']),
    ...(values.scenario ? { scenario: values.scenario } : {}),
    ...(values['packaging-cache'] ? { packagingCache: true } : {}),
    ...(values['build-commit'] ? { buildCommit: values['build-commit'] } : {}),
  };
}

export function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
}

function numericValues(samples, key) {
  return samples.map((sample) => sample[key]).filter(Number.isFinite);
}

function sumValues(samples, key) {
  return samples.reduce((total, sample) => total + (Number.isFinite(sample[key]) ? sample[key] : 0), 0);
}

export function isCountableSample(sample) {
  return Boolean(sample
    && sample.status === 'measured'
    && Number.isFinite(sample.durationMs)
    && sample.durationMs >= 0
    && !sample.blankPage
    && !sample.blankCover
    && !(Number(sample.brokenMedia) > 0)
    && !(Number(sample.responseErrors) > 0)
    && !(Array.isArray(sample.missingMarkers) && sample.missingMarkers.length > 0)
    && !sample.error);
}

const substepReturnLimitMs = 50;

export function mixcutReturnFailure(step) {
  if (!isCountableSample(step)) return step?.reason ?? '切回预览采样无效';
  if (step.requestCount !== 0) return `切回预览发起 ${step.requestCount} 个请求`;
  if (step.blankFrames || step.spinnerFrames) return '切回预览出现白屏或转圈';
  if (step.durationMs > substepReturnLimitMs) return `切回预览超过 ${substepReturnLimitMs} ms`;
  return null;
}

export function shouldDelayRoute({ delayMs, url, kind, prefetch = false }) {
  if (!(delayMs > 0) || prefetch) return false;
  const parsed = new URL(url, 'http://benchmark.invalid');
  if (parsed.pathname.startsWith('/_next/static/')) return false;
  if (kind === 'document' || kind === 'rsc' || kind === 'nextjs') return true;
  return parsed.pathname.startsWith('/api/');
}

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function assertIsolatedService({ origin, root, env }) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new Error('测速服务必须绑定回环 HTTP origin');
  }
  const allowedBases = [
    path.resolve(os.tmpdir()),
    ...(env?.CREATIVE_STUDIO_BENCHMARK_TEMP_ROOT ? [path.resolve(env.CREATIVE_STUDIO_BENCHMARK_TEMP_ROOT)] : []),
  ];
  if (!allowedBases.some((base) => isInside(base, root))) {
    throw new Error('测速数据根必须是临时目录下的独立目录');
  }
  if (path.resolve(env?.CREATIVE_STUDIO_DATA_ROOT ?? '') !== path.resolve(root)) {
    throw new Error('隔离服务的 CREATIVE_STUDIO_DATA_ROOT 与实际数据根不一致');
  }
  if (!String(env?.NODE_OPTIONS ?? '').includes('no-external-network.cjs')) {
    throw new Error('隔离服务缺少禁止外网连接的运行时护栏');
  }
  return true;
}

export async function withTemporaryIsolation(action, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-workflow-speed-isolation-'));
  try {
    await prepare?.(root);
    return await action(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
}

const paidProviderPath = /^\/api\/(?:jobs|video-jobs|final-edit-jobs|script-studio\/tasks|batch-production\/[^/]+\/run)(?:\/|$)/;

export function assertNoPaidProviderCalls(plan) {
  for (const [method, pathname] of plan) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase())) continue;
    if (paidProviderPath.test(new URL(pathname, 'http://benchmark.invalid').pathname)) {
      throw new Error(`冻结夹具禁止调用付费供应商接口：${method} ${pathname}`);
    }
  }
  return true;
}

export function validateFixtureSummary(fixture) {
  const checks = [
    [fixture?.projects >= 2, '至少需要 Project A / Project B 两个项目'],
    [fixture?.shotSetsPerProject >= 2, '每个项目至少需要 2 个分镜组'],
    [fixture?.shotsPerSet >= 6, '每个分镜组至少需要 6 个分镜'],
    [fixture?.videosPerProject >= 6, '每个项目至少需要 6 条真实视频'],
    [fixture?.historyGroupsPerProject >= 5, '每个项目至少需要 5 个历史混剪组'],
    [fixture?.timelineClips >= 6, '当前混剪至少需要 6 个时间轴片段'],
    [fixture?.employeeB === true, '必须准备跨员工账号 B'],
    [fixture?.realPaidProviderCalls === 0, '冻结夹具的真实付费调用必须为 0'],
  ];
  const failed = checks.find(([ok]) => !ok);
  if (failed) throw new Error(failed[1]);
  const packaging = fixture.packaging ?? {};
  if (packaging.a?.template !== 'overlay-poster' || packaging.a?.resolved !== true
    || packaging.b?.template !== 'overlay-journal' || packaging.b?.resolved !== true) {
    throw new Error('Project A / Project B 的 f1、f2 包装自动布局必须已 resolved');
  }
  return true;
}

export function reserveReport(out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'wx', 0o600);
  let closed = false;
  return (report) => {
    if (closed) throw new Error('报告已经写入');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(report, null, 2)}\n`);
    } finally {
      fs.closeSync(fd);
      closed = true;
    }
  };
}

export function assertNewOutput(out) {
  if (fs.existsSync(out)) {
    const error = new Error('目标报告已存在；改前基线绝不覆盖');
    error.code = 'EEXIST';
    throw error;
  }
}

export function writeReportOnce(out, report) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

let typescriptSupportInstalled = false;
function installTypeScriptSupport() {
  if (typescriptSupportInstalled) return;
  register('./typescript-extension-loader.mjs', import.meta.url);
  typescriptSupportInstalled = true;
}

function sha256Bytes(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fixtureImage(seed) {
  return import('sharp').then(({ default: sharp }) => {
    const width = 1700;
    const height = 1400;
    const pixels = Buffer.alloc(width * height * 3);
    let state = seed >>> 0;
    for (let index = 0; index < pixels.length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pixels[index] = state >>> 24;
    }
    return sharp(pixels, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer();
  });
}

function insertObject(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${columns.map((column) => `"${column.replaceAll('"', '""')}"`).join(',')})
    VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((column) => row[column]));
}

function addInheritedScope(access, resourceType, resourceId, parentType, parentId) {
  access.registerInheritedScope({ resourceType, resourceId, parent: { resourceType: parentType, resourceId: parentId } });
}

function fixtureNow(offsetSeconds = 0) {
  return new Date(Date.parse('2026-11-20T00:00:00.000Z') + offsetSeconds * 1000).toISOString();
}

function baseProjectScript(input) {
  const narration = input.narrationSegments.join('');
  return {
    productionMode: 'standard',
    version: 4,
    title: input.title,
    coverTitleParts: { primary: input.coverPrimary, secondary: input.coverSecondary, source: 'model' },
    platform: '通用',
    tone: '真实体验',
    templateId: 'benchmark-real',
    template: '基准真实结构',
    templateVersion: 1,
    templateRationale: '固定种子脚本，只用于隔离性能基线。',
    shotSetId: input.shotSetId,
    targetDurationSec: 15,
    targetNarrationDurationSec: 15,
    contentCharacterCount: Array.from(narration).length,
    estimatedNarrationDurationSec: 15,
    durationStatus: 'qualified',
    direction: '真实产品细节展示',
    creativeBrief: '不调用真实模型',
    libraryRevisionId: input.libraryRevisionId,
    sellingPointUsage: input.sellingPointIds.map((id) => ({
      sellingPointId: id, title: '已核验卖点', status: 'used', reason: '隔离夹具固定引用',
    })),
    segments: input.narrationSegments.map((text, index) => ({
      id: `segment-${index + 1}`,
      narration: text,
      subtitle: Array.from(text).slice(0, 14).join(''),
      sellingPointIdRefs: input.sellingPointIds[index % input.sellingPointIds.length] ? [input.sellingPointIds[index % input.sellingPointIds.length]] : [],
      sellingPointRefs: ['已核验卖点'],
      visualIntent: '展示真实产品细节',
      visualKeywords: ['产品', '细节', '真实'],
    })),
    fullScript: input.narrationSegments.join('\n'),
    fullSubtitle: input.narrationSegments.map((text) => Array.from(text).slice(0, 14).join('')).join('\n'),
  };
}

function mixcutScriptDraft(input) {
  return {
    version: 2,
    title: input.title,
    coverTitleParts: { primary: input.coverPrimary, secondary: input.coverSecondary },
    platform: '通用',
    tone: '真实体验',
    targetDurationSec: 15,
    template: '基准真实结构',
    shotSetId: input.shotSetId,
    sellingPointMap: input.shotIds.map((shotId) => ({ shotId, sellingPoint: '真实材质与使用细节' })),
    segments: input.narrationSegments.map((narration, index) => ({
      shotId: input.shotIds[index % input.shotIds.length],
      imageAssetId: input.imageAssetId,
      narration,
      subtitle: Array.from(narration).slice(0, 14).join(''),
      rationale: '验证真实端到端数据交接',
    })),
    droppedShots: [],
    fullScript: input.narrationSegments.join(''),
  };
}

function cloneHistoryGroups({ db, access, groupId, prefix, count = 5 }) {
  const sourceGroup = db.prepare('SELECT * FROM final_edit_groups WHERE id=?').get(groupId);
  if (!sourceGroup) throw new Error('待克隆混剪组不存在');
  const sourceVariant = db.prepare('SELECT * FROM final_edit_variants WHERE groupId=? ORDER BY indexNum LIMIT 1').get(groupId);
  if (!sourceVariant) throw new Error('待克隆混剪成片草稿不存在');
  const sourceUsage = db.prepare('SELECT * FROM final_edit_usage WHERE groupId=?').all(groupId);
  const baseTime = Date.parse(sourceGroup.createdAt || fixtureNow());
  for (let index = 1; index < count; index += 1) {
    const groupCopyId = `${prefix}-history-${index}`;
    const variantCopyId = `${prefix}-history-variant-${index}`;
    const createdAt = new Date(baseTime - index * 60_000).toISOString();
    const group = {
      ...sourceGroup,
      id: groupCopyId,
      narrationHash: `${sourceGroup.narrationHash}-history-${index}`,
      createdAt,
      updatedAt: createdAt,
    };
    const variant = {
      ...sourceVariant,
      id: variantCopyId,
      groupId: groupCopyId,
      createdAt,
      updatedAt: createdAt,
    };
    db.transaction(() => {
      insertObject(db, 'final_edit_groups', group);
      insertObject(db, 'final_edit_variants', variant);
      for (const usage of sourceUsage) {
        insertObject(db, 'final_edit_usage', {
          ...usage,
          scopeId: `${variantCopyId}:0`,
          groupId: groupCopyId,
          variantId: variantCopyId,
          createdAt,
        });
      }
      addInheritedScope(access, 'final_group', groupCopyId, 'shot_set', group.shotSetId);
      addInheritedScope(access, 'final_variant', variantCopyId, 'final_group', groupCopyId);
    })();
  }
}

function requestCategory(pathname) {
  if (/\/cover-frame(?:\/|$)/.test(pathname)) return 'cover';
  if (/\/thumbnail(?:\/|$)/.test(pathname)) return 'thumbnail';
  if (pathname.includes('/packaging-preview')) return 'packaging-html';
  if (pathname.includes('/packaging-layout-resources/')) return 'packaging-resource';
  if (pathname.includes('/narration')) return 'narration';
  if (pathname.includes('/api/videos/')) return 'video';
  if (pathname.startsWith('/api/images/')) return 'image';
  return 'other';
}

function requestKind(raw, resourceType, headers) {
  const url = new URL(raw);
  if (resourceType === 'Document') return 'document';
  if (headers.rsc === '1' || headers['next-router-prefetch'] || url.searchParams.has('_rsc')) return 'rsc';
  return String(resourceType || 'other').toLowerCase();
}

async function installNetworkLog(context, page) {
  const cdp = await context.newCDPSession(page);
  const entries = [];
  const inFlight = new Map();
  cdp.on('Network.requestWillBeSent', (event) => {
    const previous = inFlight.get(event.requestId);
    if (previous && event.redirectResponse) {
      previous.status = event.redirectResponse.status;
      previous.endEpoch = event.wallTime * 1000;
    }
    if (!/^https?:/i.test(event.request.url)) return;
    const url = new URL(event.request.url);
    const headers = Object.fromEntries(Object.entries(event.request.headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
    const entry = {
      requestId: event.requestId,
      path: url.pathname,
      query: Object.fromEntries([...url.searchParams].slice(0, 8)),
      category: requestCategory(url.pathname),
      kind: requestKind(event.request.url, event.type, headers),
      method: event.request.method,
      status: null,
      failed: false,
      failureReason: null,
      fromDiskCache: false,
      startEpoch: event.wallTime * 1000,
      startTimestamp: event.timestamp,
      endEpoch: null,
      responseHeaders: {},
      chunks: [],
      encodedBytes: 0,
    };
    inFlight.set(event.requestId, entry);
    entries.push(entry);
  });
  cdp.on('Network.responseReceived', (event) => {
    const entry = inFlight.get(event.requestId);
    if (!entry) return;
    entry.status = event.response.status;
    entry.fromDiskCache = Boolean(event.response.fromDiskCache);
    entry.responseHeaders = Object.fromEntries(Object.entries(event.response.headers || {})
      .map(([key, value]) => [key.toLowerCase(), String(value)]));
  });
  cdp.on('Network.dataReceived', (event) => {
    const entry = inFlight.get(event.requestId);
    if (!entry) return;
    entry.chunks.push([entry.startEpoch + (event.timestamp - entry.startTimestamp) * 1000, event.dataLength]);
  });
  const finish = (event, failed = false) => {
    const entry = inFlight.get(event.requestId);
    if (!entry) return;
    entry.endEpoch = entry.startEpoch + (event.timestamp - entry.startTimestamp) * 1000;
    entry.failed = failed;
    if (failed) entry.failureReason = event.errorText || (event.canceled ? 'ERR_ABORTED' : null);
    if (!failed) entry.encodedBytes = event.encodedDataLength;
    inFlight.delete(event.requestId);
  };
  cdp.on('Network.loadingFinished', (event) => finish(event));
  cdp.on('Network.loadingFailed', (event) => finish(event, true));
  await cdp.send('Network.enable');
  return entries;
}

function requestEvidence(entries, startEpoch, endEpoch) {
  const requests = entries
    .filter((entry) => entry.startEpoch >= startEpoch - 2 && entry.startEpoch <= endEpoch + 2)
    .map((entry) => {
      const bodyBytes = entry.chunks.reduce((total, [at, bytes]) => total + (at <= endEpoch + 2 ? Math.max(0, bytes) : 0), 0);
      const finished = Number.isFinite(entry.endEpoch) && entry.endEpoch <= endEpoch + 2;
      return {
        path: entry.path,
        query: entry.query,
        category: entry.category,
        kind: entry.kind,
        method: entry.method,
        status: entry.status,
        failed: entry.failed,
        failureReason: entry.failureReason,
        fromDiskCache: entry.fromDiskCache,
        startMs: Math.round((entry.startEpoch - startEpoch) * 10) / 10,
        endMs: finished ? Math.round((entry.endEpoch - startEpoch) * 10) / 10 : null,
        bodyBytes,
        encodedBytes: entry.encodedBytes,
        cacheControl: entry.responseHeaders['cache-control'] ?? null,
      };
    });
  const sum = (predicate, key = 'bodyBytes') => requests
    .filter(predicate)
    .reduce((total, request) => total + (Number.isFinite(request[key]) ? request[key] : 0), 0);
  const responseErrors = requests.filter((request) => {
    if (request.path === '/favicon.ico') return false;
    if (request.status !== null && request.status >= 400) return true;
    if (!request.failed) return false;
    if (request.failureReason === 'net::ERR_ABORTED' || String(request.failureReason || '').includes('ERR_ABORTED')) return false;
    // Browsers abort stale range requests when preview media remounts; those
    // are transport cancellations, not failed business reads.
    return !['media', 'video', 'narration'].includes(request.category)
      && !['media'].includes(request.kind);
  }).length;
  return {
    requests,
    requestCount: requests.length,
    transferBytes: sum(() => true),
    mediaBytes: sum((request) => ['image', 'thumbnail', 'cover', 'video', 'narration', 'font', 'media'].includes(request.category)
      || ['image', 'media', 'font'].includes(request.kind)),
    imageBytes: sum((request) => request.kind === 'image' || ['image', 'thumbnail', 'cover'].includes(request.category)),
    fontBytes: sum((request) => request.kind === 'font' || request.path.includes('/fonts/')),
    scriptBytes: sum((request) => request.kind === 'script' || request.path.endsWith('.js')),
    stickerBytes: sum((request) => request.path.includes('/stickers/')),
    packagingResourceRequests: requests.filter((request) => request.category === 'packaging-resource').length,
    packagingIframeRequests: requests.filter((request) => request.category === 'packaging-html').length,
    mediaRequestCount: requests.filter((request) => ['image', 'thumbnail', 'cover', 'video', 'narration', 'font', 'media'].includes(request.category)
      || ['image', 'media', 'font'].includes(request.kind)).length,
    status200: requests.filter((request) => request.status === 200).length,
    status304: requests.filter((request) => request.status === 304).length,
    responseErrors,
    unfinishedRequests: requests.filter((request) => request.endMs === null).length,
    routeRequests: requests.filter((request) => request.kind === 'document' || request.kind === 'rsc').length,
  };
}

function readProcessEvents(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return event && Number.isFinite(event.at) && (event.tool === 'ffmpeg' || event.tool === 'ffprobe') ? [event] : [];
    } catch {
      return [];
    }
  });
}

function processEvidence(events, startEpoch, endEpoch) {
  const matched = events.filter((event) => event.phase !== 'exit' && event.at >= startEpoch - 5 && event.at <= endEpoch + 100);
  const exits = events.filter((event) => event.phase === 'exit' && event.at >= startEpoch - 5 && event.at <= endEpoch + 1000);
  return {
    ffmpegCalls: matched.filter((event) => event.tool === 'ffmpeg').length,
    ffprobeCalls: matched.filter((event) => event.tool === 'ffprobe').length,
    ffmpegFailures: exits.filter((event) => event.tool === 'ffmpeg' && event.code !== 0).length,
    ffprobeFailures: exits.filter((event) => event.tool === 'ffprobe' && event.code !== 0).length,
    ffmpegErrors: exits.filter((event) => event.tool === 'ffmpeg' && event.code !== 0)
      .map((event) => String(event.stderrTail || '').replace(/\s+/g, ' ').slice(-500)),
    ffmpegArgs: exits.filter((event) => event.tool === 'ffmpeg' && event.code !== 0)
      .map((event) => event.args || []),
  };
}

async function installBrowserProbe(context) {
  await context.addInitScript(() => {
    window.__workflowBenchArmed = false;
    window.__workflowBenchClickEpoch = null;
    window.__workflowIframeMountEpoch = null;
    const rememberIframe = () => {
      if (window.__workflowIframeMountEpoch === null && document.querySelector('iframe[data-packaging-overlay]')) {
        window.__workflowIframeMountEpoch = performance.timeOrigin + performance.now();
      }
    };
    new MutationObserver(rememberIframe).observe(document, { childList: true, subtree: true });
    requestAnimationFrame(rememberIframe);
    if (!window.__workflowBenchClickListener) {
      window.__workflowBenchClickListener = (event) => {
        if (!event.isTrusted || !window.__workflowBenchArmed) return;
        window.__workflowBenchArmed = false;
        window.__workflowBenchClickEpoch = performance.timeOrigin + event.timeStamp;
      };
      window.addEventListener('click', window.__workflowBenchClickListener, true);
    }
  });
}

async function armClick(page) {
  await page.evaluate(() => {
    window.__workflowBenchClickEpoch = null;
    window.__workflowBenchArmed = true;
  });
}

async function waitForTarget(page, config) {
  return page.evaluate(async (settings) => {
    const timeoutMs = Number(settings.timeoutMs || 20_000);
    if (settings.waitForClick) {
      const deadline = performance.now() + timeoutMs;
      while (!Number.isFinite(window.__workflowBenchClickEpoch) && performance.now() < deadline) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }
    const startEpoch = Number.isFinite(settings.startEpoch) ? settings.startEpoch : window.__workflowBenchClickEpoch;
    if (!Number.isFinite(startEpoch)) {
      return { status: 'invalid', durationMs: null, mediaReadyMs: null, reason: '未捕获真实点击起点' };
    }
    const visible = (element) => {
      if (!element || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
        && rect.left < innerWidth && rect.top < innerHeight;
    };
    const valueOf = (element) => {
      if (element instanceof HTMLSelectElement) return element.selectedOptions[0]?.text?.trim() ?? '';
      if ('value' in element && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return element.value?.trim() ?? '';
      return element.innerText?.trim() ?? element.textContent?.trim() ?? '';
    };
    const markerFound = (marker) => [...document.querySelectorAll(marker.selector)].some((element) => {
      if (!visible(element)) return false;
      if (marker.text === undefined) return true;
      const value = valueOf(element);
      if (marker.match === 'contains') return value.includes(marker.text);
      if (marker.match === 'number') return /^\d+$/.test(value);
      return value === marker.text;
    });
    const visibleImages = () => [...document.querySelectorAll('main img')]
      .filter((image) => visible(image) && (image.currentSrc || image.getAttribute('src')));
    // The return test observes already painted media. Verify the same image
    // node and source without requesting a second decode for the observer.
    const decodedImages = settings.reuseDecodedMedia
      ? (window.__workflowDecodedPreviewImages ??= new WeakMap())
      : null;
    const verificationCanvas = settings.reuseDecodedMedia ? new OffscreenCanvas(64, 64) : null;
    const canvasBlank = (canvas) => {
      try {
        if (!canvas?.width || !canvas?.height) return true;
        const sample = verificationCanvas ?? canvas;
        const context = sample.getContext('2d', { willReadFrequently: true });
        if (!context) return true;
        if (verificationCanvas) {
          context.clearRect(0, 0, sample.width, sample.height);
          context.drawImage(canvas, 0, 0, sample.width, sample.height);
        }
        const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
        let minimum = 255;
        let maximum = 0;
        let alpha = 0;
        const stride = Math.max(4, Math.floor(pixels.length / 4096 / 4) * 4);
        for (let index = 0; index < pixels.length; index += stride) {
          minimum = Math.min(minimum, pixels[index], pixels[index + 1], pixels[index + 2]);
          maximum = Math.max(maximum, pixels[index], pixels[index + 1], pixels[index + 2]);
          alpha += pixels[index + 3];
        }
        return maximum - minimum < 4 || alpha === 0;
      } catch {
        return true;
      }
    };
    const packagingReady = () => {
      if (!settings.packaging) return true;
      const frame = document.querySelector('iframe[data-packaging-overlay]');
      const doc = frame?.contentDocument;
      if (!frame || !doc || doc.readyState !== 'complete' || doc.fonts?.status !== 'loaded') return false;
      const bodyText = doc.body?.innerText?.replace(/\s+/g, ' ') ?? '';
      return bodyText.includes(settings.packaging.title)
        && (!settings.packaging.point || bodyText.includes(settings.packaging.point));
    };
    let businessMs = null;
    let blankFrames = 0;
    let spinnerFrames = 0;
    let lastBlankCover = false;
    let lastImageCount = 0;
    while (performance.timeOrigin + performance.now() - startEpoch <= timeoutMs) {
      const now = performance.timeOrigin + performance.now();
      const main = document.querySelector('main');
      if (!main?.innerText?.trim()) blankFrames += 1;
      const spinner = [...document.querySelectorAll('main .animate-spin, main [aria-busy=true], main [role=status]')]
        .some((element) => visible(element) && /(加载|读取|准备中|处理中)/.test(element.innerText ?? ''));
      if (spinner) spinnerFrames += 1;
      const alerts = [...document.querySelectorAll('main [role=alert], main .errorBanner, main [data-tone=error]')]
        .filter(visible)
        .map((element) => element.innerText?.trim())
        .filter((text) => text && /(加载失败|读取失败|保存失败|预览失败|封面.*(?:缺失|失败|空白)|文件丢失|数据异常)/.test(text));
      if (alerts.length) {
        return {
          status: 'invalid', durationMs: null, mediaReadyMs: null, reason: alerts.at(-1),
          startEpoch, endEpoch: now, blankFrames, spinnerFrames, brokenMedia: 0,
          blankPage: !main?.innerText?.trim(), blankCover: false, missingMarkers: [],
        };
      }
      const markers = Array.isArray(settings.markers) ? settings.markers : [];
      const markerReady = markers.length > 0 && markers.every(markerFound);
      if (markerReady && businessMs === null) businessMs = now - startEpoch;
      let brokenMedia = 0;
      let mediaReady = true;
      if (markerReady && settings.waitMedia) {
        const images = visibleImages();
        lastImageCount = images.length;
        brokenMedia = images.filter((image) => image.complete && image.naturalWidth === 0).length;
        if (!brokenMedia && images.every((image) => image.complete)) {
          for (const image of images) {
            const src = image.currentSrc;
            if (decodedImages?.get(image) === src) continue;
            try {
              await image.decode();
              decodedImages?.set(image, src);
            }
            catch { brokenMedia += 1; }
          }
        } else {
          mediaReady = false;
        }
        if (brokenMedia > 0) mediaReady = false;
      }
      if (markerReady && settings.requireTrack) {
        const trackImages = [...document.querySelectorAll('[data-track="video"] img')]
          .filter((image) => visible(image) && (image.currentSrc || image.getAttribute('src')));
        if (!trackImages.length || trackImages.some((image) => !image.complete || image.naturalWidth === 0)) mediaReady = false;
      }
      if (markerReady && settings.requireCover) {
        const cover = document.querySelector(settings.coverSelector || 'canvas[aria-label="封面预览"]');
        if (!visible(cover)) {
          mediaReady = false;
        } else {
          lastBlankCover = canvasBlank(cover);
          if (lastBlankCover) mediaReady = false;
        }
      }
      if (markerReady && settings.packaging && !packagingReady()) mediaReady = false;
      if (markerReady && mediaReady) {
        const endEpoch = performance.timeOrigin + performance.now();
        return {
          status: 'measured',
          durationMs: Math.max(0, endEpoch - startEpoch),
          businessMs: Math.max(0, businessMs),
          mediaReadyMs: Math.max(0, endEpoch - startEpoch),
          startEpoch,
          endEpoch,
          blankFrames,
          spinnerFrames,
          blankPage: false,
          blankCover: Boolean(lastBlankCover),
          brokenMedia,
          imageCount: lastImageCount,
          missingMarkers: [],
        };
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const endEpoch = performance.timeOrigin + performance.now();
    const missingMarkers = (settings.markers || []).filter((marker) => !markerFound(marker));
    return {
      status: 'invalid',
      durationMs: null,
      businessMs: businessMs === null ? null : Math.max(0, businessMs),
      mediaReadyMs: null,
      reason: missingMarkers.length ? '目标业务数据未出现' : lastBlankCover ? '封面画布空白' : '首屏媒体未全部完成',
      startEpoch,
      endEpoch,
      blankFrames,
      spinnerFrames,
      blankPage: !document.querySelector('main')?.innerText?.trim(),
      blankCover: Boolean(lastBlankCover),
      brokenMedia: 0,
      missingMarkers,
      pageText: document.querySelector('main')?.innerText?.slice(0, 1200) ?? '',
    };
  }, config);
}

async function newBenchmarkWindow(browser, origin, storageState, delayMs = 0, preserveHttpCache = false) {
  const context = await browser.newContext({
    viewport: { width: 1536, height: 864 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    colorScheme: 'light',
    serviceWorkers: 'block',
    ...(storageState ? { storageState } : {}),
  });
  await installBrowserProbe(context);
  const delays = [];
  if (!preserveHttpCache) await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      await route.abort('blockedbyclient');
      return;
    }
    const headers = Object.fromEntries(Object.entries(request.headers()).map(([key, value]) => [key.toLowerCase(), value]));
    const kind = requestKind(request.url(), request.resourceType() === 'document' && request.isNavigationRequest() ? 'Document' : request.resourceType(), headers);
    const prefetch = Boolean(headers['next-router-prefetch']) || headers.purpose === 'prefetch';
    if (!shouldDelayRoute({ delayMs, url: request.url(), kind, prefetch })) {
      await route.continue();
      return;
    }
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const delayed = { path: url.pathname, kind, startedAt: Date.now(), deliveredAt: null, settled };
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 30_000 });
      const body = await response.body().catch(() => Buffer.alloc(0));
      await sleep(delayMs);
      delayed.deliveredAt = Date.now();
      await route.fulfill({ response, body });
    } catch {
      await route.abort().catch(() => undefined);
    } finally {
      settle();
    }
    delays.push(delayed);
  });
  if (!preserveHttpCache) await context.routeWebSocket('**/*', (route) => route.close());
  const page = await context.newPage();
  const entries = await installNetworkLog(context, page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error?.message || error)));
  return { context, page, entries, delays, errors };
}

async function login(browser, origin, employee) {
  const window = await newBenchmarkWindow(browser, origin, undefined);
  try {
    await window.page.goto(`${origin}/team/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await window.page.locator('input[autocomplete="username"]').fill(employee.id);
    await window.page.locator('input[autocomplete="current-password"]').fill(employee.password);
    await window.page.getByRole('button', { name: '登录', exact: true }).click();
    await window.page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 });
    return await window.context.storageState();
  } finally {
    await window.context.close();
  }
}

async function pageEpoch(page) {
  return page.evaluate(() => performance.timeOrigin + performance.now());
}

function invalidSample(reason, error) {
  return {
    status: 'invalid',
    durationMs: null,
    mediaReadyMs: null,
    blankFrames: 0,
    brokenMedia: 0,
    blankPage: false,
    blankCover: false,
    responseErrors: 1,
    missingMarkers: [],
    reason: String(reason || error?.message || error || '采样失败').slice(0, 1200),
  };
}

async function measureClick(page, click, config, window, processLogPath) {
  window.errors.length = 0;
  try {
    await armClick(page);
    // Observe paint while the native click is in flight. Waiting for the
    // Playwright call to return misses frames the browser has already shown.
    const [sample] = await Promise.all([
      waitForTarget(page, { timeoutMs: 25_000, waitMedia: true, ...config, waitForClick: true }),
      click.click({ timeout: 20_000 }),
    ]);
    const endEpoch = Number.isFinite(sample.endEpoch) ? sample.endEpoch : await pageEpoch(page);
    const network = Number.isFinite(sample.startEpoch)
      ? requestEvidence(window.entries, sample.startEpoch, endEpoch)
      : { responseErrors: 0, requests: [], requestCount: 0, transferBytes: 0, mediaBytes: 0, status200: 0, status304: 0, ffmpegCalls: 0, ffprobeCalls: 0 };
    const processes = Number.isFinite(sample.startEpoch)
      ? processEvidence(readProcessEvents(processLogPath), sample.startEpoch, endEpoch)
      : { ffmpegCalls: 0, ffprobeCalls: 0 };
    const browserErrors = [...window.errors];
    const result = {
      ...sample,
      ...network,
      ...processes,
      browserErrors,
      responseErrors: network.responseErrors + browserErrors.length,
    };
    if (result.responseErrors > 0 && result.status === 'measured') {
      return {
        ...result,
        status: 'invalid',
        durationMs: null,
        reason: browserErrors.length ? `页面脚本异常：${browserErrors[0]}` : '采样窗口内出现 HTTP 错误响应',
      };
    }
    return result;
  } catch (error) {
    return invalidSample('步骤采样失败', error);
  }
}

async function waitForPackagingIframe(page, expected, timeoutMs = 30_000) {
  await page.locator('iframe[data-packaging-overlay]').first().waitFor({ state: 'attached', timeout: timeoutMs });
  const startEpoch = await page.evaluate(() =>
    Number.isFinite(window.__workflowIframeMountEpoch)
      ? window.__workflowIframeMountEpoch
      : performance.timeOrigin + performance.now());
  const sample = await waitForTarget(page, {
    timeoutMs,
    startEpoch,
    waitMedia: false,
    markers: [{ selector: 'main[aria-label="成片预览"]' }],
    packaging: expected,
  });
  return sample;
}

function aggregateStepSamples(samples, steps) {
  const validSteps = samples.every((sample) => steps.every((step) =>
    isCountableSample(sample.steps?.find((entry) => entry.id === step.id))));
  const sum = (key) => samples.reduce((total, sample) => {
    if (Number.isFinite(sample[key])) return total + sample[key];
    const fromSteps = (sample.steps || []).reduce((stepTotal, step) =>
      stepTotal + (Number.isFinite(step[key]) ? step[key] : 0), 0);
    return total + fromSteps;
  }, 0);
  return {
    status: validSteps ? 'measured' : 'invalid',
    durationMs: validSteps ? sum('durationMs') : null,
    mediaReadyMs: validSteps ? sum('mediaReadyMs') : null,
    businessMs: validSteps ? sum('businessMs') : null,
    blankFrames: sum('blankFrames'),
    spinnerFrames: sum('spinnerFrames'),
    brokenMedia: sum('brokenMedia'),
    blankPage: false,
    blankCover: false,
    responseErrors: sum('responseErrors'),
    requestCount: sum('requestCount'),
    transferBytes: sum('transferBytes'),
    mediaBytes: sum('mediaBytes'),
    status200: sum('status200'),
    status304: sum('status304'),
    ffmpegCalls: sum('ffmpegCalls'),
    ffprobeCalls: sum('ffprobeCalls'),
    reason: validSteps ? undefined : '至少一个步骤样本无效',
  };
}

function summarizeBreakdowns(samples, key, ids) {
  return Object.fromEntries(ids.map((id) => [id, summarizeSamples(samples.map((sample) =>
    sample[key]?.find((entry) => entry.id === id) ?? { status: 'invalid', durationMs: null, reason: `缺少 ${id} 样本` }))]));
}

function stepTargets(fixture) {
  const set = fixture.structures.a.primarySet;
  const scripts = fixture.scripts.a;
  return [
    {
      id: 'storyboard', label: '分镜', waitMedia: true,
      markers: [
        { selector: '[data-testid="workbench-storyboard"][data-empty="false"] figure figcaption', text: '原图', match: 'contains' },
        { selector: '[data-testid="workbench-storyboard"] button, [data-testid="workbench-storyboard"] span', text: set.name, match: 'contains' },
      ],
    },
    {
      id: 'script', label: '脚本', waitMedia: true,
      markers: [
        { selector: 'h1, h2, h3, h4, strong, p, span', text: scripts.scriptTitle, match: 'contains' },
      ],
    },
    {
      id: 'video', label: '视频', waitMedia: true,
      markers: [
        { selector: 'select[aria-label="选择分镜组"]', text: set.name, match: 'contains' },
        { selector: `[data-testid="video-result-card"][data-job-id="${fixture.structures.a.videos[0].id}"]` },
      ],
    },
    {
      id: 'final-edit', label: '混剪', waitMedia: true,
      markers: [
        { selector: `[data-mixcut-shot-set-id="${set.id}"] #mixcut-material-heading` },
        { selector: `[data-mixcut-shot-set-id="${set.id}"] #mixcut-import-help` },
      ],
    },
  ];
}

function finalEditUrl(fixture, prepared, prefix = 'a') {
  const project = fixture[prefix];
  const target = prepared[prefix];
  return `/projects/${encodeURIComponent(project.id)}?tab=final-edit&filmShotSet=${encodeURIComponent(fixture.structures[prefix].primarySet.id)}&filmGroup=${encodeURIComponent(target.groupId)}`;
}

function projectUrl(fixture, prefix = 'a') {
  return `/projects/${encodeURIComponent(fixture[prefix].id)}`;
}

function projectHeadingMarkers(fixture, prefix = 'a') {
  return [
    { selector: '[data-testid="page-toolbar"] h1', text: fixture[prefix].name, match: 'contains' },
    { selector: '[data-testid="workbench-scene"][data-empty="false"]' },
    { selector: 'img[alt="原始场景图"]' },
  ];
}

async function measureStepSequence({ browser, origin, storageState, fixture, delayMs, settleMs, processLogPath }) {
  const window = await newBenchmarkWindow(browser, origin, storageState, delayMs);
  try {
    const initialStart = Date.now();
    const response = await window.page.goto(`${origin}${projectUrl(fixture)}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!response?.ok()) throw new Error(`项目首屏响应失败：${response?.status() ?? 'no-response'}`);
    const initial = await waitForTarget(window.page, {
      startEpoch: initialStart, timeoutMs: 30_000, waitMedia: true,
      markers: projectHeadingMarkers(fixture),
    });
    if (initial.status !== 'measured') return { ...aggregateStepSamples([], workflowSteps), reason: `项目首屏无效：${initial.reason}` };
    if (settleMs > 0) await sleep(settleMs);
    const steps = [];
    for (const target of stepTargets(fixture)) {
      const click = window.page.locator('[aria-label="项目工作台分区"] [role="tab"]').filter({ hasText: target.label }).first();
      const measured = await measureClick(window.page, click, target, window, processLogPath);
      steps.push({ id: target.id, label: target.label, ...measured });
      if (measured.status !== 'measured') break;
    }
    const sample = { steps };
    const aggregate = aggregateStepSamples([sample], workflowSteps.slice(0, steps.length));
    return {
      ...aggregate,
      steps,
      initial,
      invalidSteps: steps.filter((step) => !isCountableSample(step)).map((step) => ({ id: step.id, reason: step.reason })),
    };
  } catch (error) {
    return { ...aggregateStepSamples([], workflowSteps), reason: String(error?.message || error).slice(0, 1200) };
  } finally {
    await window.context.close();
  }
}

async function measureMixcutCoverTrack({ browser, origin, storageState, fixture, prepared, delayMs, processLogPath }) {
  const window = await newBenchmarkWindow(browser, origin, storageState, delayMs);
  try {
    const startEpoch = Date.now();
    const response = await window.page.goto(`${origin}${finalEditUrl(fixture, prepared)}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!response?.ok()) throw new Error(`剪辑页响应失败：${response?.status() ?? 'no-response'}`);
    const sample = await waitForTarget(window.page, {
      startEpoch, timeoutMs: 35_000, waitMedia: true, requireTrack: true, requireCover: true,
      markers: [
        { selector: '[data-mixcut-shot-set-id="' + fixture.structures.a.primarySet.id + '"]' },
        { selector: 'main[aria-label="成片预览"]' },
      ],
    });
    const endEpoch = Number.isFinite(sample.endEpoch) ? sample.endEpoch : await pageEpoch(window.page);
    const network = requestEvidence(window.entries, startEpoch, endEpoch);
    const processes = processEvidence(readProcessEvents(processLogPath), startEpoch, endEpoch);
    return {
      ...sample, ...network, ...processes,
      responseErrors: network.responseErrors + window.errors.length,
      browserErrors: [...window.errors],
      ...(network.responseErrors + window.errors.length > 0 && sample.status === 'measured'
        ? { status: 'invalid', durationMs: null, reason: '剪辑页出现 HTTP 或脚本错误' } : {}),
    };
  } catch (error) {
    return invalidSample('剪辑页封面轨道采样失败', error);
  } finally {
    await window.context.close();
  }
}

async function measurePackagingWindow(window, url, expected, processLogPath) {
  window.errors.length = 0;
  const response = await window.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  if (!response?.ok()) throw new Error(`包装页面响应失败：${response?.status() ?? 'no-response'}`);
  const sample = await waitForPackagingIframe(window.page, expected);
  const endEpoch = Number.isFinite(sample.endEpoch) ? sample.endEpoch : await pageEpoch(window.page);
  const network = requestEvidence(window.entries, sample.startEpoch, endEpoch);
  const processes = processEvidence(readProcessEvents(processLogPath), sample.startEpoch, endEpoch);
  return {
    ...sample, ...network, ...processes,
    responseErrors: network.responseErrors + window.errors.length,
    browserErrors: [...window.errors],
    ...(network.responseErrors + window.errors.length > 0 && sample.status === 'measured'
      ? { status: 'invalid', durationMs: null, reason: '包装资源或脚本出现错误' } : {}),
  };
}

async function createPackagingDelayProxy(origin, delayMs) {
  const upstream = new URL(origin);
  const sharedAssets = [];
  const server = createServer((incoming, outgoing) => {
    if (!incoming.url?.startsWith('/')) {
      outgoing.writeHead(400).end();
      return;
    }
    const target = new URL(incoming.url, upstream);
    if (target.origin !== upstream.origin) {
      outgoing.writeHead(400).end();
      return;
    }
    const isPreviewWrite = incoming.method === 'POST' &&
      (target.pathname === '/api/font-favorites' || /^\/api\/final-edit-groups\/[^/]+\/packaging-layout$/.test(target.pathname));
    if (!isPreviewWrite && !['GET', 'HEAD'].includes(incoming.method)) {
      outgoing.writeHead(405).end();
      return;
    }
    const headers = { ...incoming.headers, host: upstream.host };
    if (isPreviewWrite && headers.origin === `http://127.0.0.1:${server.address().port}`) headers.origin = upstream.origin;
    const destination = headers['sec-fetch-dest'];
    const kind = requestKind(target.href, ['document', 'iframe'].includes(destination) ? 'Document' : destination, headers);
    const prefetch = Boolean(headers['next-router-prefetch']) || headers.purpose === 'prefetch';
    const lag = shouldDelayRoute({ delayMs, url: target.href, kind, prefetch }) ? delayMs : 0;
    const request = requestUpstream(target, { method: incoming.method, headers }, (response) => {
      if (target.pathname.startsWith('/api/packaging/shared-assets/')) {
        const entry = { status: response.statusCode, bytes: 0 };
        sharedAssets.push(entry);
        response.on('data', (chunk) => { entry.bytes += chunk.length; });
      }
      const forward = () => {
        if (outgoing.destroyed) { response.destroy(); return; }
        outgoing.writeHead(response.statusCode, response.headers);
        response.on('error', () => outgoing.destroy());
        response.pipe(outgoing);
      };
      if (lag) {
        response.pause();
        const timer = setTimeout(forward, lag);
        outgoing.once('close', () => clearTimeout(timer));
      } else forward();
    });
    outgoing.once('close', () => request.destroy());
    request.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(request);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    sharedAssets,
    close() {
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

async function measurePackagingReady({ browser, origin, storageState, fixture, prepared, delayMs, processLogPath, preserveHttpCache }) {
  const proxy = preserveHttpCache ? await createPackagingDelayProxy(origin, delayMs) : null;
  const browserOrigin = proxy?.origin ?? origin;
  let window;
  try {
    window = await newBenchmarkWindow(browser, browserOrigin, storageState, delayMs, preserveHttpCache);
    async function measureProject(key) {
      const start = proxy?.sharedAssets.length ?? 0;
      const sample = await measurePackagingWindow(window, `${browserOrigin}${finalEditUrl(fixture, prepared, key)}`,
        { title: prepared[key].coverPrimary, point: prepared[key].pointCue }, processLogPath);
      if (!proxy) return sample;
      const assets = proxy.sharedAssets.slice(start);
      return { ...sample, sharedAssetNetworkRequests: assets.length, sharedAssetNetworkBytes: sumValues(assets, 'bytes') };
    }
    const firstA = await measureProject('a');
    const firstB = await measureProject('b');
    const secondA = await measureProject('a');
    const steps = [
      { id: 'first-a', label: '首次 Project A f1', ...firstA },
      { id: 'first-b', label: '跨项目 Project B f2', ...firstB },
      { id: 'second-a', label: '同会话再次 Project A f1', ...secondA },
    ];
    const aggregate = aggregateStepSamples([{ steps }], steps);
    return {
      ...aggregate,
      steps,
      invalidSteps: steps.filter((step) => !isCountableSample(step)).map((step) => ({ id: step.id, reason: step.reason })),
    };
  } catch (error) {
    return invalidSample('包装就绪采样失败', error);
  } finally {
    await window?.context.close();
    await proxy?.close();
  }
}

async function waitExportStep(page) {
  await page.locator('#mixcut-export-heading').waitFor({ state: 'visible', timeout: 20_000 });
}

async function waitMaterialStep(page) {
  await page.locator('#mixcut-material-heading').waitFor({ state: 'visible', timeout: 20_000 });
}

async function measureMixcutSubstepReturn({ browser, origin, storageState, fixture, prepared, delayMs, processLogPath }) {
  const window = await newBenchmarkWindow(browser, origin, storageState, delayMs);
  try {
    const initialStart = Date.now();
    const initialResponse = await window.page.goto(`${origin}${finalEditUrl(fixture, prepared)}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!initialResponse?.ok()) throw new Error('剪辑页初始响应失败');
    const initial = await waitForTarget(window.page, {
      startEpoch: initialStart, timeoutMs: 35_000, waitMedia: true, requireCover: true, requireTrack: true, reuseDecodedMedia: true,
      markers: [{ selector: 'main[aria-label="成片预览"]' }],
      packaging: { title: prepared.a.coverPrimary, point: prepared.a.pointCue },
    });
    if (initial.status !== 'measured') return { ...invalidSample(`剪辑页初始未就绪：${initial.reason}`) };
    const returned = [];
    for (const [id, via, waitIntermediate] of [
      ['import-return', /导入素材/, waitMaterialStep],
      ['export-return', /导出渲染/, waitExportStep],
    ]) {
      await window.page.getByRole('button', { name: via }).first().click({ timeout: 20_000 });
      await waitIntermediate(window.page);
      const click = window.page.getByRole('button', { name: /预览调整/ }).first();
      const measured = await measureClick(window.page, click, {
        waitMedia: true, requireCover: true, requireTrack: true, reuseDecodedMedia: true,
        markers: [{ selector: 'main[aria-label="成片预览"]' }],
        packaging: { title: prepared.a.coverPrimary, point: prepared.a.pointCue },
      }, window, processLogPath);
      const failure = mixcutReturnFailure(measured);
      returned.push({
        id, label: id === 'import-return' ? '导入素材后切回预览' : '导出渲染后切回预览', ...measured,
        ...(failure && { status: 'invalid', reason: failure }),
      });
    }
    const steps = returned;
    const valid = steps.every(isCountableSample);
    const maxDuration = valid ? Math.max(...steps.map((step) => step.durationMs)) : null;
    return {
      status: valid ? 'measured' : 'invalid',
      durationMs: maxDuration,
      mediaReadyMs: maxDuration,
      blankFrames: steps.reduce((total, step) => total + (step.blankFrames ?? 0), 0),
      spinnerFrames: steps.reduce((total, step) => total + (step.spinnerFrames ?? 0), 0),
      brokenMedia: steps.reduce((total, step) => total + (step.brokenMedia ?? 0), 0),
      responseErrors: steps.reduce((total, step) => total + (step.responseErrors ?? 0), 0),
      requestCount: steps.reduce((total, step) => total + (step.requestCount ?? 0), 0),
      transferBytes: steps.reduce((total, step) => total + (step.transferBytes ?? 0), 0),
      mediaBytes: steps.reduce((total, step) => total + (step.mediaBytes ?? 0), 0),
      status200: steps.reduce((total, step) => total + (step.status200 ?? 0), 0),
      status304: steps.reduce((total, step) => total + (step.status304 ?? 0), 0),
      ffmpegCalls: steps.reduce((total, step) => total + (step.ffmpegCalls ?? 0), 0),
      ffprobeCalls: steps.reduce((total, step) => total + (step.ffprobeCalls ?? 0), 0),
      blankPage: false,
      blankCover: steps.some((step) => step.blankCover),
      steps,
      initial,
      ...(!valid ? { reason: steps.find((step) => !isCountableSample(step))?.reason ?? '子步骤切回无效' } : {}),
    };
  } catch (error) {
    return invalidSample('混剪子步骤切回失败', error);
  } finally {
    await window.context.close();
  }
}

async function measureManagedMediaRepeat({ browser, origin, storageState, fixture, prepared, delayMs }) {
  const window = await newBenchmarkWindow(browser, origin, storageState, delayMs);
  try {
    const initialResponse = await window.page.goto(`${origin}${finalEditUrl(fixture, prepared)}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (!initialResponse?.ok()) throw new Error('重复媒体页初始响应失败');
    await window.page.locator('main[aria-label="成片预览"]').waitFor({ state: 'visible', timeout: 35_000 });
    const urls = [new URL(prepared.a.coverUrl, origin).href, new URL(prepared.a.thumbnailUrl, origin).href];
    const firstStart = Date.now();
    const firstPass = await window.page.evaluate(async (items) => Promise.all(items.map(async (url) => {
      const response = await fetch(url, { cache: 'default' });
      const body = await response.arrayBuffer();
      return { status: response.status, bytes: body.byteLength };
    })), urls);
    const firstEnd = Date.now();
    await sleep(250);
    const secondStart = Date.now();
    const secondPass = await window.page.evaluate(async (items) => Promise.all(items.map(async (url) => {
      const response = await fetch(url, { cache: 'default' });
      const body = await response.arrayBuffer();
      return { status: response.status, bytes: body.byteLength };
    })), urls);
    const secondEnd = Date.now();
    const first = requestEvidence(window.entries, firstStart, firstEnd);
    const second = requestEvidence(window.entries, secondStart, secondEnd);
    const bodiesValid = firstPass.concat(secondPass).every((entry) => entry.status === 200 && entry.bytes > 0);
    const status = bodiesValid && second.responseErrors === 0
      && second.status200 + second.status304 >= urls.length ? 'measured' : 'invalid';
    return {
      status,
      durationMs: status === 'measured' ? secondEnd - secondStart : null,
      mediaReadyMs: status === 'measured' ? secondEnd - secondStart : null,
      blankFrames: 0,
      blankCover: false,
      blankPage: false,
      brokenMedia: bodiesValid ? 0 : 1,
      responseErrors: first.responseErrors + second.responseErrors,
      requestCount: second.requestCount,
      transferBytes: second.transferBytes,
      mediaBytes: second.mediaBytes,
      status200: second.status200,
      status304: second.status304,
      ffmpegCalls: 0,
      ffprobeCalls: 0,
      firstPass,
      secondPass,
      firstEvidence: first,
      secondEvidence: second,
      ...(!bodiesValid || status !== 'measured' ? { reason: '重复媒体读取未返回有效正文或 304' } : {}),
    };
  } catch (error) {
    return invalidSample('重复媒体采样失败', error);
  } finally {
    await window.context.close();
  }
}

function breakdownIdsFor(scenarioId) {
  if (scenarioId === 'first-step-switch' || scenarioId === 'cold-step-switch') return workflowSteps.map((step) => step.id);
  if (scenarioId === 'packaging-ready') return ['first-a', 'first-b', 'second-a'];
  if (scenarioId === 'mixcut-substep-return') return ['import-return', 'export-return'];
  return [];
}

function gitOutput(args) {
  try {
    return execFileSync('git', args, { cwd: process.cwd(), encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return '';
  }
}

async function availablePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function stopServiceProcess(server) {
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((resolve) => server.once('exit', resolve));
  if (process.platform === 'win32') {
    const stopped = spawnSync('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    if (stopped.status !== 0) server.kill();
  } else {
    server.kill('SIGTERM');
  }
  await Promise.race([exited, sleep(5_000, null, { ref: false })]);
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGKILL');
    await exited;
  }
}

async function withIsolatedTeamService(action, { configure } = {}) {
  const standalone = path.resolve(process.env.TEAM_ACCEPTANCE_STANDALONE_DIR ?? '.next/standalone');
  if (!fs.existsSync(path.join(standalone, 'server.js'))) throw new Error('需要现有生产构建。先运行 npm run build');
  const buildId = fs.readFileSync(path.join(standalone, '.next', 'BUILD_ID'), 'utf8').trim();
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const tempBase = path.resolve(process.env.CREATIVE_STUDIO_BENCHMARK_TEMP_ROOT ?? os.tmpdir());
  fs.mkdirSync(tempBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempBase, '.b-'));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: root,
    TMP: root,
    NODE_ENV: 'production',
    NODE_OPTIONS: `--require=${JSON.stringify(path.resolve('scripts/team-server/no-external-network.cjs'))}`,
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    CREATIVE_STUDIO_PORT: String(port),
    CREATIVE_STUDIO_DATA_ROOT: root,
    CREATIVE_STUDIO_BENCHMARK_TEMP_ROOT: tempBase,
    CREATIVE_STUDIO_DEPLOYMENT_MODE: 'server',
    CREATIVE_STUDIO_DEPLOYMENT_ID: `workflow-speed-${randomUUID()}`,
    CREATIVE_STUDIO_TRUSTED_ORIGIN: origin,
    CREATIVE_STUDIO_TEAM_LOCAL_HTTP: '1',
    CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0',
    CREATIVE_STUDIO_PRODUCTION_IMAGE_PREPROCESS_ENABLED: 'false',
  };
  let server;
  async function restart() {
    if (server) await stopServiceProcess(server);
    server = spawn(process.execPath, ['server.js'], {
      cwd: standalone, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let startupError;
    let log = '';
    server.on('error', (error) => { startupError = error; });
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (chunk) => { log = (log + chunk).slice(-10_000); });
    }
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (startupError || server.exitCode !== null) {
        throw new Error(`隔离服务启动失败 ${startupError?.code ?? server.exitCode}\n${log}`);
      }
      const response = await fetch(`${origin}/api/team/health/ready`, {
        redirect: 'error', signal: AbortSignal.timeout(3_000),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      if (Date.now() > deadline) throw new Error(`隔离服务 readiness 超时\n${log}`);
      await sleep(250);
    }
  }
  try {
    await configure?.({ root, env });
    await restart();
    const { default: Database } = await import('better-sqlite3');
    const openDb = () => new Database(path.join(root, 'data', 'workbench.db'), { timeout: 5_000 });
    await action({ origin, root, env, buildId, openDb, restart });
  } finally {
    if (server) await stopServiceProcess(server);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  }
}

async function runLocalBenchmark(options, report, secrets) {
  const standalone = path.resolve(process.env.TEAM_ACCEPTANCE_STANDALONE_DIR ?? '.next/standalone');
  if (!fs.existsSync(path.join(standalone, 'server.js'))) throw new Error('需要现有生产构建。先运行 npm run build');
  const { chromium } = await import('@playwright/test');
  const commonDir = gitOutput(['rev-parse', '--git-common-dir']);
  if (!commonDir) throw new Error('无法解析仓库根，不能建立短路径隔离数据根');
  process.env.CREATIVE_STUDIO_BENCHMARK_TEMP_ROOT = path.dirname(path.resolve(commonDir));
  const packagingRoot = path.resolve(process.env.CREATIVE_STUDIO_BENCHMARK_PACKAGING_ROOT ?? 'packaging');
  let processLogPath = '';
  let currentDelayMs = 0;
  let service;
  let fixture;
  let prepared;
  await withIsolatedTeamService(async (localService) => {
    service = localService;
    process.env.CREATIVE_STUDIO_DATA_ROOT = service.root;
    process.env.CREATIVE_STUDIO_PACKAGING_DIR = packagingRoot;
    process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE = 'server';
    process.env.CREATIVE_STUDIO_TEAM_LOCAL_HTTP = '1';
    process.env.CREATIVE_STUDIO_TRUSTED_ORIGIN = service.origin;
    for (const key of [
      'CREATIVE_STUDIO_PORT',
      'CREATIVE_STUDIO_DEPLOYMENT_ID',
      'CREATIVE_STUDIO_PRODUCTION_IMAGE_PREPROCESS_ENABLED',
    ]) {
      if (service.env[key] !== undefined) process.env[key] = service.env[key];
    }
    assertIsolatedService(service);
    console.log('隔离生产服务已启动，正在写入固定种子数据');
    fixture = await seedWorkflowFixtures(service, secrets);
    prepared = await prepareFinalEditGroups(service, fixture);
    const fixtureSummary = {
      projects: 2,
      shotSetsPerProject: 2,
      shotsPerSet: 6,
      videosPerProject: 6,
      historyGroupsPerProject: 5,
      timelineClips: prepared.a.timelineClips,
      packaging: {
        a: { template: 'overlay-poster', resolved: prepared.a.layoutResolved },
        b: { template: 'overlay-journal', resolved: prepared.b.layoutResolved },
      },
      employeeB: Boolean(fixture.employeeB?.id),
      realPaidProviderCalls: 0,
      imageBytes: Object.values(fixture.structures).flatMap((entry) =>
        [entry.data.scene, entry.data.shotSource, entry.data.generated]).map((image) => image.bytes),
      videos: fixture.videoProbes,
    };
    validateFixtureSummary(fixtureSummary);
    report.fixture = fixtureSummary;
    if (process.env.BENCH_SMOKE === 'fixture') {
      report.smoke = { mode: 'fixture-only', fixtureReady: true, prepared: true };
      return;
    }
    console.log('固定种子数据与 f1/f2 包装已就绪，正在冷启动生产服务');
    fs.writeFileSync(processLogPath, '');
    await service.restart();
    assertIsolatedService(service);
    const browser = await chromium.launch({
      headless: true,
      args: ['--disable-background-networking', '--disable-features=Translate',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    try {
      const employeeStorage = await login(browser, service.origin, fixture.employeeA);
      report.browser = {
        engine: 'chromium',
        version: browser.version(),
        headless: true,
        viewport: { width: 1536, height: 864 },
        deviceScaleFactor: 1,
        colorScheme: 'light',
      };
      report.buildId = service.buildId;
      const runners = {
        'first-step-switch': () => measureStepSequence({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, settleMs: 1_500, processLogPath,
        }),
        'cold-step-switch': () => measureStepSequence({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, settleMs: 0, processLogPath,
        }),
        'mixcut-cover-track': () => measureMixcutCoverTrack({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, processLogPath,
        }),
        'packaging-ready': () => measurePackagingReady({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, processLogPath, preserveHttpCache: options.packagingCache,
        }),
        'mixcut-substep-return': () => measureMixcutSubstepReturn({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, processLogPath,
        }),
        'managed-media-repeat': () => measureManagedMediaRepeat({
          browser, origin: service.origin, storageState: employeeStorage, fixture, prepared,
          delayMs: currentDelayMs, processLogPath,
        }),
      };
      for (const delayMs of options.delayMs) {
        currentDelayMs = delayMs;
        const selectedDefinitions = selectedScenarios(options.scenario ?? process.env.BENCH_SMOKE_SCENARIO);
        for (const definition of selectedDefinitions) {
          const delayKey = String(delayMs);
          const target = (report.scenarios[definition.id] ??= { delays: {} });
          target.delays[delayKey] ??= { samples: [] };
          const series = target.delays[delayKey];
          for (let index = 0; index < options.samples; index += 1) {
            if (definition.id === 'mixcut-cover-track' && index > 0) {
              await service.restart();
              assertIsolatedService(service);
            }
            const sample = await runners[definition.id]().catch((error) => invalidSample('场景运行失败', error));
            series.samples.push(sample);
            const label = definition.id + ' ' + delayKey + 'ms ' + (index + 1) + '/' + options.samples
              + ' ' + (isCountableSample(sample) ? 'measured' : 'invalid');
            console.log(label + (sample.reason ? ' ' + sample.reason : ''));
            if (!isCountableSample(sample) && sample.steps?.length) {
              for (const step of sample.steps.filter((entry) => !isCountableSample(entry))) {
                const failedRequests = step.requests?.filter((request) => request.status >= 400)
                  .map(({ method, path, status }) => `${method} ${path} ${status}`) ?? [];
                console.log(`  ${step.id}: ${step.reason ?? '无有效样本'}${failedRequests.length ? ` (${failedRequests.join(', ')})` : ''}`);
              }
            }
          }
          series.summary = summarizeSamples(series.samples);
          series.breakdown = summarizeBreakdowns(series.samples, 'steps', breakdownIdsFor(definition.id));
          series.complete = series.summary.complete
            && Object.values(series.breakdown).every((entry) => entry.complete);
          const breakdown = Object.entries(series.breakdown).map(([id, summary]) => (
            `${id} p50=${summary.p50Ms?.toFixed(1) ?? '—'} ms, 业务 p50=${summary.p50BusinessMs?.toFixed(1) ?? '—'} ms`
          ));
          console.log(`${definition.id} ${delayKey}ms ${series.summary.count}/${options.samples} 有效样本${breakdown.length ? ` (${breakdown.join(' / ')})` : ''}`);
        }
      }
    } finally {
      await browser.close();
    }
  }, {
    configure: ({ root, env }) => {
      processLogPath = path.join(root, 'benchmark-process-events.jsonl');
      const probePath = path.join(root, 'benchmark-process-probe.cjs');
      fs.writeFileSync(probePath, processProbeSource(processLogPath), 'utf8');
      env.NODE_OPTIONS = appendNodeOption(env.NODE_OPTIONS, probePath);
      env.CREATIVE_STUDIO_PACKAGING_DIR = packagingRoot;
      env.CREATIVE_STUDIO_PACKAGING_NODE = process.execPath;
    },
  });
  report.isolation = {
    temporaryDataRoot: true,
    productionStandaloneBuild: true,
    externalNetworkBlocked: true,
    realPaidProviderCalls: 0,
    temporaryDataRootRemovedAfterRun: true,
  };
  report.cleanup = { isolatedServiceStopped: true, temporaryDataRootRemoved: true };
}

function selectedScenarios(scenario) {
  return scenario ? scenarioDefinitions.filter((definition) => definition.id === scenario) : scenarioDefinitions;
}

function reportIsComplete(report, options) {
  return selectedScenarios(options.scenario).every((definition) => {
    const series = report.scenarios[definition.id];
    return options.delayMs.every((delay) => {
      const entry = series?.delays?.[String(delay)];
      return Boolean(entry
        && entry.samples?.length === options.samples
        && entry.samples.every(isCountableSample)
        && entry.summary?.complete
        && Object.values(entry.breakdown ?? {}).every((breakdown) => breakdown.complete));
    });
  });
}

function finalizeReport(report, options) {
  for (const definition of selectedScenarios(options.scenario)) {
    const target = report.scenarios[definition.id] ?? { delays: {} };
    for (const delay of options.delayMs) {
      const entry = target.delays[String(delay)] ?? { samples: [] };
      entry.summary = summarizeSamples(entry.samples);
      entry.breakdown = summarizeBreakdowns(entry.samples, 'steps', breakdownIdsFor(definition.id));
      entry.complete = entry.summary.complete
        && Object.values(entry.breakdown).every((breakdown) => breakdown.complete);
      target.delays[String(delay)] = entry;
    }
    report.scenarios[definition.id] = target;
  }
  report.status = reportIsComplete(report, options) ? 'complete' : 'incomplete';
  return report;
}

async function seedScriptData({ db, access, project, primaryShotSet, primaryShots, shotSourceImageId, imageAssetId, prefix }) {
  const { createLibraryRevision } = await import('../lib/script-studio/libraries.ts');
  const { createProjectScript } = await import('../lib/script-studio/scripts.ts');
  const sourceSetId = `${prefix}-source-set`;
  const sourceFingerprint = `benchmark-source-${prefix}`;
  db.prepare(`INSERT INTO script_studio_source_sets
    (id, projectId, contentFingerprint, imageAssetIdsJson, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .run(sourceSetId, project.id, sourceFingerprint, JSON.stringify([imageAssetId]), fixtureNow(10));
  addInheritedScope(access, 'script_source_set', sourceSetId, 'project', project.id);
  const libraryRevision = createLibraryRevision(db, {
    projectId: project.id,
    sourceSetId,
    sourceFingerprint,
    productName: project.name,
    category: '产品素材',
    brand: 'Benchmark',
    extractProviderId: 'fixture',
    extractModel: 'fixture-vision',
    origin: 'extraction',
    sellingPoints: [
      { title: '真实材质', factText: '产品使用真实材质制作', pointType: 'material', evidenceQuote: '产品使用真实材质制作', sourcePageIndex: 0, tileRefs: ['1'], modelConfidence: 'high', usable: true },
      { title: '结构清晰', factText: '产品结构清晰便于日常使用', pointType: 'structure', evidenceQuote: '产品结构清晰便于日常使用', sourcePageIndex: 0, tileRefs: ['2'], modelConfidence: 'high', usable: true },
      { title: '生活场景', factText: '产品适合真实生活场景使用', pointType: 'scenario', evidenceQuote: '产品适合真实生活场景使用', sourcePageIndex: 0, tileRefs: ['3'], modelConfidence: 'high', usable: true },
    ],
  }, () => new Date(fixtureNow(11)));
  const pointIds = libraryRevision.sellingPoints.map((point) => point.id);
  const narrationSegments = [
    '第一眼先看产品的整体轮廓和真实材质，清晰的细节让使用方式更容易理解。',
    '靠近后能看到结构衔接和做工处理，每一处都围绕日常使用体验展开。',
    '放在熟悉的生活场景里，尺寸、比例和摆放方式都能直接判断是否合适。',
    '需要操作的位置保持顺手，长时间使用也不增加多余步骤和负担。',
    '换一个角度继续观察细节，真实纹理和边缘处理都没有被滤镜掩盖。',
    '最后回到产品全貌，结合前面看到的细节快速完成购买判断。',
  ];
  const coverPrimary = prefix === 'a' ? '花字种草标题' : '手账拼贴标题';
  const coverSecondary = prefix === 'a' ? '真实素材测速' : '跨项目缓存测速';
  const content = baseProjectScript({
    title: `${project.name} 项目脚本`,
    coverPrimary,
    coverSecondary,
    shotSetId: primaryShotSet,
    narrationSegments,
    libraryRevisionId: libraryRevision.id,
    sellingPointIds: pointIds,
  });
  const script = createProjectScript(db, project.id, {
    shotSetId: primaryShotSet,
    libraryRevisionId: libraryRevision.id,
    templateId: 'benchmark-real',
    templateVersion: 1,
    templateRationale: '固定隔离脚本',
    origin: 'generated',
    contentJson: content,
    targetDurationSec: 15,
    estimatedDurationSec: 15,
    validationJson: { passed: true },
  }, () => new Date(fixtureNow(14)));
  db.prepare('UPDATE projects SET sellingPointsJson=? WHERE id=?').run(JSON.stringify([
    { title: '真实材质', detail: '产品使用真实材质制作' },
    { title: '结构清晰', detail: '产品结构清晰便于日常使用' },
    { title: '生活场景', detail: '产品适合真实生活场景使用' },
  ]), project.id);
  for (let index = 0; index < 6; index += 1) {
    const taskId = `${prefix}-script-task-${index + 1}`;
    const status = index === 0 ? 'failed' : index === 1 ? 'cancelled' : index === 2 ? 'partial' : 'succeeded';
    const createdAt = fixtureNow(20 + index);
    db.prepare(`INSERT INTO script_studio_tasks
      (id, projectId, requestKey, mode, sourceSetId, libraryRevisionId, inputSnapshotJson, requestedCount,
       succeededCount, failedCount, status, currentStage, errorCode, errorMessage, leaseUntil, attemptCount,
       parentTaskId, createdAt, updatedAt)
      VALUES (?, ?, ?, 'reuse', ?, ?, ?, 1, ?, ?, ?, 'complete', ?, ?, NULL, 1, NULL, ?, ?)`)
      .run(taskId, project.id, `${prefix}-task-key-${index + 1}`, sourceSetId, libraryRevision.id,
        JSON.stringify({ providerModel: 'fixture-script', targetDurationSec: 15, requestedCount: 1 }),
        status === 'succeeded' || status === 'partial' ? 1 : 0, status === 'failed' ? 1 : 0, status,
        status === 'failed' ? 'fixture_failure' : null,
        status === 'failed' ? '固定种子历史失败任务，仅用于界面基线展示' : null, createdAt, createdAt);
    addInheritedScope(access, 'script_studio_task', taskId, 'project', project.id);
    db.prepare(`INSERT INTO script_studio_task_stages
      (id, taskId, seq, stage, status, payloadJson, startedAt, finishedAt, errorCode)
      VALUES (?, ?, 1, 'complete', ?, '{}', ?, ?, ?)`)
      .run(`${taskId}-stage`, taskId, status === 'failed' ? 'failed' : 'succeeded', createdAt, createdAt,
        status === 'failed' ? 'fixture_failure' : null);
  }
  const draftId = `${prefix}-mixcut-script-draft`;
  const draft = mixcutScriptDraft({
    title: `${project.name} 混剪口播`,
    coverPrimary,
    coverSecondary,
    shotSetId: primaryShotSet,
    shotIds: primaryShots,
    imageAssetId: shotSourceImageId,
    narrationSegments,
  });
  db.prepare(`INSERT INTO script_drafts
    (id, projectId, provider, model, inputSnapshot, outputJson, createdAt)
    VALUES (?, ?, 'fixture', 'fixture-script', '{}', ?, ?)`)
    .run(draftId, project.id, JSON.stringify(draft), fixtureNow(16));
  addInheritedScope(access, 'script_draft', draftId, 'project', project.id);
  return {
    sourceSetId,
    libraryRevisionId: libraryRevision.id,
    projectScriptId: script.id,
    scriptTitle: content.title,
    draftId,
    coverPrimary,
    coverSecondary,
    narrationSegments,
  };
}

async function seedWorkflowFixtures(service, secrets = []) {
  assertNoPaidProviderCalls(fixtureHttpPlan);
  const { createUiAcceptanceApi } = await import('./team-server/ui-acceptance-fixtures.mjs');
  const { activateFixtureAdministrator } = await import('./team-server/page-speed-fixtures.mjs');
  const api = createUiAcceptanceApi(service.origin);
  const admin = { id: 'workflow-speed-admin', password: `${randomUUID()}Aa!9` };
  const employeeA = { id: 'workflow-speed-employee-a', password: `${randomUUID()}Aa!9`, displayName: '项目测速员工 A' };
  const employeeB = { id: 'workflow-speed-employee-b', password: `${randomUUID()}Aa!9`, displayName: '项目测速员工 B' };
  secrets.push(admin.id, admin.password, employeeA.id, employeeA.password, employeeB.id, employeeB.password, service.root, service.origin);
  const adminSession = await activateFixtureAdministrator(service, api, admin, secrets);
  for (const employee of [employeeA, employeeB]) {
    const created = await api.createEmployee(adminSession, { employeeId: employee.id, displayName: employee.displayName });
    secrets.push(created.credential);
    employee.session = await api.activate(employee.id, created.credential, employee.password);
  }
  const provider = await api.createProvider(adminSession, { name: '项目工作流隔离图片供应商' });
  const projectA = await api.createProject(employeeA.session, {
    providerId: provider.id, productCode: 'WORKFLOW-A', editorName: employeeA.displayName,
  });
  const projectB = await api.createProject(employeeA.session, {
    providerId: provider.id, productCode: 'WORKFLOW-B', editorName: employeeA.displayName,
  });
  const projectC = await api.createProject(employeeB.session, {
    providerId: provider.id, productCode: 'WORKFLOW-C', editorName: employeeB.displayName,
  });

  const db = service.openDb();
  const structures = {};
  const scripts = {};
  const videoProbes = [];
  let sceneC;
  try {
  db.prepare('UPDATE projects SET name=? WHERE id=?').run('Project A', projectA.id);
  db.prepare('UPDATE projects SET name=? WHERE id=?').run('Project B', projectB.id);
  db.prepare('UPDATE projects SET name=? WHERE id=?').run('Project C', projectC.id);
  projectA.name = 'Project A';
  projectB.name = 'Project B';
  projectC.name = 'Project C';
  const ownerA = db.prepare('SELECT id FROM team_users WHERE employeeId=?').pluck().get(employeeA.id);
  const ownerB = db.prepare('SELECT id FROM team_users WHERE employeeId=?').pluck().get(employeeB.id);
  if (!ownerA || !ownerB) throw new Error('隔离员工账号未正确落库');

  async function upload(project, usage, filename, seed, session = employeeA.session) {
    const bytes = await fixtureImage(seed);
    const uploaded = await api.uploadProjectImage(session, project.id, { bytes, name: filename, usage: usage === 'scene_gen' ? 'scene_seed' : usage });
    if (usage === 'scene_gen') db.prepare("UPDATE image_assets SET role='output', usage='scene_gen' WHERE id=?").run(uploaded.id);
    return { id: uploaded.id, filename, usage, bytes: bytes.length };
  }

  const projectData = {};
  for (const [project, prefix, seedBase] of [
    [projectA, 'a', 0x610000], [projectB, 'b', 0x620000],
  ]) {
    const scene = await upload(project, 'scene_seed', `Project ${prefix.toUpperCase()} 场景原图.png`, seedBase + 1);
    const shotSource = await upload(project, 'shot_source', `Project ${prefix.toUpperCase()} 原始分镜图.png`, seedBase + 2);
    const generated = await upload(project, 'scene_gen', `Project ${prefix.toUpperCase()} 分镜生成结果.png`, seedBase + 3);
    projectData[prefix] = { project, scene, shotSource, generated };
  }
  sceneC = await upload(projectC, 'scene_seed', 'Project C 场景原图.png', 0x630001, employeeB.session);

  const { createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  await import('../lib/team-service/accepted-access.ts');
  const { setResourceAccessContext } = await import('../lib/media-core/access-context.ts');
  const access = createTeamAccessContext({ db, principal: { userId: ownerA, role: 'employee' } });
  setResourceAccessContext(access);

  const { runFfmpeg, probeVideoMedia } = await import('../lib/ffmpeg.ts');
  const storageRoot = path.join(service.root, 'storage');
  const videoDir = path.join(storageRoot, 'fixtures', 'project-workflow-speed', 'videos');
  fs.mkdirSync(videoDir, { recursive: true });
  const videoProviderId = 'workflow-speed-video-provider';
  db.prepare(`INSERT INTO video_providers
    (id, name, type, baseUrlEnv, apiKeyEnv, modelEnv, defaultModel, enabled)
    VALUES (?, '项目工作流隔离视频供应商', 'kling', '', '', '', 'fixture-video', 1)`)
    .run(videoProviderId);
  for (const prefix of ['a', 'b']) {
    for (let index = 0; index < 6; index += 1) {
      const videoPath = path.join(videoDir, `${prefix}-${index + 1}.mp4`);
      await runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc2=size=480x640:rate=24:duration=4',
        '-vf', `hue=h=${index * 53}`, '-an', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', videoPath,
      ], { timeoutMs: 60_000 });
    }
  }
  const narrationDir = path.join(storageRoot, 'final-edits', 'narration', 'workflow-benchmark');
  fs.mkdirSync(narrationDir, { recursive: true });
  const narrationPath = path.join(narrationDir, 'narration.wav');
  const bgmAPath = path.join(storageRoot, 'bgm', 'workflow-benchmark-a.wav');
  const bgmBPath = path.join(storageRoot, 'bgm', 'workflow-benchmark-b.wav');
  fs.mkdirSync(path.dirname(bgmAPath), { recursive: true });
  await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=16',
    '-ac', '1', '-c:a', 'pcm_s16le', '-y', narrationPath], { timeoutMs: 60_000 });
  await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=16',
    '-ac', '1', '-c:a', 'pcm_s16le', '-y', bgmAPath], { timeoutMs: 60_000 });
  await runFfmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=16',
    '-ac', '1', '-c:a', 'pcm_s16le', '-y', bgmBPath], { timeoutMs: 60_000 });

  for (const [prefix, project] of [['a', projectA], ['b', projectB]]) {
    const data = projectData[prefix];
    const sceneReferenceId = `${prefix}-scene-reference`;
    db.prepare(`INSERT INTO scene_references
      (id, projectId, imageAssetId, name, productCode, category, status, createdAt)
      VALUES (?, ?, ?, ?, 'WORKFLOW', '产品素材', 'active', ?)`)
      .run(sceneReferenceId, project.id, data.scene.id, `${project.name} 场景参考`, fixtureNow(1));
    addInheritedScope(access, 'scene_reference', sceneReferenceId, 'project', project.id);
    const shotSetIds = [2, 1].map((number) => `${prefix}-shot-set-${number}`);
    const sets = [];
    for (const [setIndex, shotSetId] of shotSetIds.entries()) {
      const primary = setIndex === 0;
      const name = `${project.name} ${primary ? '主分镜组' : '历史分镜组'}`;
      const createdAt = fixtureNow(primary ? 40 : 30);
      db.prepare(`INSERT INTO shot_sets
        (id, projectId, name, productCode, category, sceneReferenceId, status, createdAt)
        VALUES (?, ?, ?, 'WORKFLOW', '产品素材', ?, ?, ?)`)
        .run(shotSetId, project.id, name, sceneReferenceId, primary ? 'video_ready' : 'approved', createdAt);
      addInheritedScope(access, 'shot_set', shotSetId, 'project', project.id);
      const shots = [];
      for (let index = 0; index < 6; index += 1) {
        const shotId = `${prefix}-${primary ? 'primary' : 'history'}-shot-${index + 1}`;
        const jobId = `${prefix}-${primary ? 'primary' : 'history'}-shot-job-${index + 1}`;
        db.prepare(`INSERT INTO shots
          (id, shotSetId, indexNum, sourceImageId, latestGeneratedImageId, createdAt)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(shotId, shotSetId, index + 1, data.shotSource.id, data.generated.id, createdAt);
        db.prepare(`INSERT INTO jobs
          (id, projectId, inputImageId, providerId, model, prompt, size, quality, status, outputImageId, createdAt)
          VALUES (?, ?, ?, ?, 'gpt-image-2', ?, '1024x1024', 'standard', 'succeeded', ?, ?)`)
          .run(jobId, project.id, data.shotSource.id, provider.id, `Project ${prefix.toUpperCase()} 固定分镜`, data.generated.id, createdAt);
        db.prepare(`INSERT INTO shot_result_candidates (id, shotId, jobId, imageAssetId, createdAt)
          VALUES (?, ?, ?, ?, ?)`)
          .run(`${shotId}-candidate`, shotId, jobId, data.generated.id, createdAt);
        db.prepare('UPDATE shots SET latestJobId=? WHERE id=?').run(jobId, shotId);
        addInheritedScope(access, 'shot', shotId, 'shot_set', shotSetId);
        addInheritedScope(access, 'job', jobId, 'project', project.id);
        shots.push({ shotId, jobId, sourceImageId: data.shotSource.id });
      }
      sets.push({ id: shotSetId, name, primary, shots, createdAt });
    }
    const primarySet = sets.find((set) => set.primary);
    const videos = [];
    for (let index = 0; index < 6; index += 1) {
      const videoJobId = `${prefix}-video-${index + 1}`;
      const videoPath = path.join(videoDir, `${prefix}-${index + 1}.mp4`);
      const createdAt = fixtureNow(60 + index);
      db.prepare(`INSERT INTO video_jobs
        (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, prompt, durationSec,
         status, localVideoPath, filename, displayName, startedAt, finishedAt, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, 'fixture-video', '', 4, 'succeeded', ?, ?, ?, ?, ?, ?)`)
        .run(videoJobId, project.id, primarySet.id, primarySet.shots[index].shotId, data.shotSource.id,
          videoProviderId, videoPath, `${prefix}-${index + 1}.mp4`, `Project ${prefix.toUpperCase()} 素材 ${index + 1}`,
          createdAt, createdAt, createdAt);
      addInheritedScope(access, 'video_job', videoJobId, 'project', project.id);
      access.registerFile({
        absolutePath: videoPath,
        mimeType: 'video/mp4',
        references: [{ resourceType: 'video_job', resourceId: videoJobId, role: 'input' }],
      });
      videos.push({ id: videoJobId, path: videoPath, shotId: primarySet.shots[index].shotId });
    }
    structures[prefix] = { sets, primarySet, videos, data };
  }

  for (const [prefix, project] of [['a', projectA], ['b', projectB]]) {
    const structure = structures[prefix];
    scripts[prefix] = await seedScriptData({
      db, access, project,
      primaryShotSet: structure.primarySet.id,
      primaryShots: structure.primarySet.shots.map((shot) => shot.shotId),
      shotSourceImageId: structure.data.shotSource.id,
      imageAssetId: structure.data.shotSource.id,
      prefix,
    });
  }
  for (const structure of Object.values(structures)) {
    for (const video of structure.videos) {
      const probe = await probeVideoMedia(video.path);
      if (!(probe.durationUs > 0 && probe.width > 0 && probe.height > 0)) throw new Error('真实测速视频不可解码');
      videoProbes.push({ id: video.id, durationSec: probe.durationUs / 1e6, width: probe.width, height: probe.height });
    }
  }
  return {
    api, admin, adminSession, employeeA, employeeB, employeeASession: employeeA.session, employeeBSession: employeeB.session,
    provider, a: { ...projectA, name: 'Project A' }, b: { ...projectB, name: 'Project B' },
    c: { ...projectC, name: 'Project C' }, sceneC, structures, scripts,
    ownerA, ownerB, videoProviderId, narrationPath, bgmPaths: { a: bgmAPath, b: bgmBPath }, videoProbes,
    fixtureVersion: 1, fixtureSeed: 0x20261201,
  };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

async function prepareFinalEditGroups(service, fixture) {
  process.env.CREATIVE_STUDIO_DATA_ROOT = service.root;
  process.env.CREATIVE_STUDIO_PACKAGING_DIR = path.resolve(process.env.CREATIVE_STUDIO_BENCHMARK_PACKAGING_ROOT ?? 'packaging');
  installTypeScriptSupport();
  const { getDb, closeDb } = await import('../lib/db.ts');
  const { createFinalEditWorkspace } = await import('../lib/final-edit/workspace.ts');
  const { probeVideoMedia } = await import('../lib/ffmpeg.ts');
  const { FINAL_EDIT_INTRO_DURATION_US, OUTPUT_PRESETS } = await import('../lib/final-edit/types.ts');
  const { buildPackagingVars, loadProjectPackagingData } = await import('../lib/final-edit/packaging-vars.ts');
  const { resolvePackagingAutoLayout } = await import('../lib/media-core/packaging-auto-layout-service.ts');
  const { createTeamAccessContext } = await import('../lib/team-service/resource-scopes.ts');
  await import('../lib/team-service/accepted-access.ts');
  const { setResourceAccessContext } = await import('../lib/media-core/access-context.ts');

  const db = getDb();
  const prepared = {};
  try {
  const access = createTeamAccessContext({ db, principal: { userId: fixture.ownerA, role: 'employee' } });
  setResourceAccessContext(access);
  const storageRoot = path.join(service.root, 'storage');
  const narrationDurationUs = 16_000_000;
  const workspace = createFinalEditWorkspace({
    db,
    storageRoot,
    runJobsInline: true,
    probeVideo: async ({ filePath }) => {
      const media = await probeVideoMedia(filePath);
      return { durationUs: media.durationUs, width: media.width, height: media.height, fps: media.fps };
    },
    analyzeVideo: async ({ videoJobId }) => ({
      summary: `${videoJobId} 固定真实视频`,
      sellingPoints: ['真实材质', '使用细节'],
      semanticTags: ['产品', '真实', '场景'],
      usableRanges: [{ startUs: 0, endUs: 3_000_000, qualityScore: 1 }],
      qualityIssues: [],
      coverFrameTimesUs: [500_000],
      scenes: [{ startUs: 0, endUs: 3_000_000, description: '固定真实素材画面', labels: ['产品', '真实'], qualityScore: 1 }],
    }),
    scoreSemanticMatrix: async () => ({
      score_matrix: Array.from({ length: 6 }, (_, sentenceIndex) =>
        Array.from({ length: 6 }, (_, sceneIndex) => sentenceIndex === sceneIndex ? 0.98 : 0.55)),
      hook_scores: Array.from({ length: 6 }, (_, index) => index === 0 ? 0.92 : 0.3),
    }),
    detectBeatPoints: async () => ({ pointsUs: [], fallback: true }),
    synthesize: async ({ segments, narrationHash, onSegmentComplete }) => {
      const relativePath = path.join('final-edits', 'narration', narrationHash, 'narration.wav');
      const absolutePath = path.join(storageRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.copyFileSync(fixture.narrationPath, absolutePath);
      const segmentTimings = segments.map((segment, index) => ({
        segmentId: segment.segmentId,
        startUs: Math.round(index * narrationDurationUs / segments.length),
        endUs: Math.round((index + 1) * narrationDurationUs / segments.length),
      }));
      onSegmentComplete?.(segments.length, segments.length);
      return {
        relativePath,
        durationUs: narrationDurationUs,
        segmentTimings,
        wordTimings: segments.map((segment, index) => ({
          text: segment.narration,
          startUs: segmentTimings[index].startUs,
          endUs: segmentTimings[index].endUs,
        })),
      };
    },
  });

  for (const [prefix, project] of [['a', fixture.a], ['b', fixture.b]]) {
    const structure = fixture.structures[prefix];
    const script = fixture.scripts[prefix];
    const prepareJob = await workspace.start({
      projectId: project.id,
      scriptDraftId: script.draftId,
      shotSetId: structure.primarySet.id,
      selectedMaterialKeys: structure.videos.map((video) => `module4:${video.id}`),
      count: 1,
      outputPreset: '3x4',
      providerId: 'vapi-qwen3-tts',
      voice: 'Cherry',
      speed: 1,
      analysisProviderId: 'workflow-benchmark-vision',
    });
    if (prepareJob.status !== 'succeeded') throw new Error(`混剪夹具 prepare 未成功：${prefix}`);
    let group = workspace.load(prepareJob.groupId);
    if (group.variants[0]?.timeline.clips.length !== 6) {
      throw new Error(`混剪夹具必须有 6 个时间轴片段，实际 ${group.variants[0]?.timeline.clips.length ?? 0}`);
    }
    const bgmTrackId = `${prefix}-bgm-track`;
    const bgmPath = fixture.bgmPaths[prefix];
    const bgmRelativePath = path.relative(storageRoot, bgmPath).split(path.sep).join('/');
    const bgmBytes = fs.readFileSync(bgmPath);
    db.prepare(`INSERT INTO final_edit_bgm_tracks
      (id, relativePath, fileFingerprint, durationUs, format, loudnessJson, status, errorMessage, scannedAt)
      VALUES (?, ?, ?, 16000000, 'wav', '{}', 'ready', NULL, ?)`)
      .run(bgmTrackId, bgmRelativePath, sha256Bytes(bgmBytes), fixtureNow(70));
    access.registerRootScope({ resourceType: 'bgm', resourceId: bgmTrackId, ownerUserId: fixture.ownerA });
    access.registerFile({
      absolutePath: bgmPath,
      mimeType: 'audio/wav',
      references: [{ resourceType: 'final_group', resourceId: group.id, role: 'output' }],
    });
    group = workspace.load(group.id);
    const variant = group.variants[0];
    workspace.apply({
      scope: 'variant',
      variantId: variant.id,
      expectedRevision: variant.revision,
      type: 'set_bgm',
      trackId: bgmTrackId,
    });
    group = workspace.load(group.id);
    const currentVariant = group.variants[0];
    const template = prefix === 'a' ? 'overlay-poster' : 'overlay-journal';
    const pointCues = [
      { id: `${prefix}-cue-1`, text: prefix === 'a' ? '细节真实' : '手账记录', startSec: 1.1, endSec: 3.1 },
      { id: `${prefix}-cue-2`, text: prefix === 'a' ? '结构清晰' : '拼贴质感', startSec: 4.1, endSec: 6.1 },
      { id: `${prefix}-cue-3`, text: prefix === 'a' ? '日常好用' : '生活场景', startSec: 7.1, endSec: 9.1 },
    ];
    workspace.apply({
      scope: 'group',
      groupId: group.id,
      expectedRevision: group.revision,
      type: 'set_packaging_config',
      variantId: currentVariant.id,
      config: {
        enabled: true,
        template,
        varsOverrides: {},
        stickers: [],
        pointCues,
        pointCuesMode: 'timed',
        pointCuesEdited: true,
        pointCuesLayoutVersion: 2,
        layoutRuntimeBundleVersion: 2,
      },
    });
    group = workspace.load(group.id);
    const output = OUTPUT_PRESETS[group.variants[0].outputPreset];
    const resolution = await resolvePackagingAutoLayout({
      config: group.packaging,
      vars: buildPackagingVars({
        coverTitle: { primary: group.coverTitle.primary.text, secondary: group.coverTitle.secondary.text },
        subtitleCues: group.subtitleCues,
        project: loadProjectPackagingData(db, group.projectId),
        overrides: group.packaging.varsOverrides,
      }),
      totalSec: group.totalDurationUs / 1e6,
      coverSec: FINAL_EDIT_INTRO_DURATION_US / 1e6,
      outputWidth: output.width,
      outputHeight: output.height,
    });
    if (resolution.status !== 'resolved') {
      throw new Error(`包装自动布局未 resolved：${template} ${resolution.message ?? resolution.status}`);
    }
    workspace.apply({
      scope: 'group',
      groupId: group.id,
      expectedRevision: group.revision,
      type: 'set_packaging_config',
      variantId: group.variants[0].id,
      config: {
        ...group.packaging,
        layoutResolution: resolution,
        layoutResolutionOnly: true,
      },
    });
    group = workspace.load(group.id);
    if (group.packaging.layoutResolution?.status !== 'resolved') throw new Error('包装自动布局回写后未 resolved');
    cloneHistoryGroups({ db, access, groupId: group.id, prefix, count: 5 });
    const groupIds = db.prepare('SELECT id FROM final_edit_groups WHERE projectId=? ORDER BY createdAt DESC').all(project.id).map((row) => row.id);
    if (groupIds.length !== 5) throw new Error(`每个项目必须有 5 个混剪历史组，实际 ${groupIds.length}`);
    prepared[prefix] = {
      groupId: group.id,
      variantId: group.variants[0].id,
      groupIds,
      template,
      layoutResolved: true,
      timelineClips: group.variants[0].timeline.clips.length,
      coverUrl: group.variants[0].cover.sourceUrl,
      thumbnailUrl: `/api/final-edit-groups/${encodeURIComponent(group.id)}/assets/${encodeURIComponent(structure.videos[0].id)}/thumbnail`,
      coverPrimary: group.coverTitle.primary.text,
      coverSecondary: group.coverTitle.secondary.text,
      pointCue: pointCues[0].text,
      bgmTrackId,
    };
  }
  } finally {
    closeDb();
  }
  return prepared;
}

export function summarizeSamples(samples, min = minimumSamples) {
  const measured = samples.filter(isCountableSample);
  const requests = numericValues(measured, 'requestCount');
  const bytes = numericValues(measured, 'transferBytes');
  const mediaBytes = numericValues(measured, 'mediaBytes');
  return {
    count: measured.length,
    invalid: samples.length - measured.length,
    complete: measured.length >= min && measured.length === samples.length,
    p50Ms: percentile(numericValues(measured, 'durationMs'), 0.5),
    p95Ms: percentile(numericValues(measured, 'durationMs'), 0.95),
    maxMs: percentile(numericValues(measured, 'durationMs'), 1),
    p50BusinessMs: percentile(numericValues(measured, 'businessMs'), 0.5),
    p95BusinessMs: percentile(numericValues(measured, 'businessMs'), 0.95),
    maxBusinessMs: percentile(numericValues(measured, 'businessMs'), 1),
    p50MediaReadyMs: percentile(numericValues(measured, 'mediaReadyMs'), 0.5),
    p95MediaReadyMs: percentile(numericValues(measured, 'mediaReadyMs'), 0.95),
    maxMediaReadyMs: percentile(numericValues(measured, 'mediaReadyMs'), 1),
    p50RequestCount: percentile(requests, 0.5),
    p95RequestCount: percentile(requests, 0.95),
    maxRequestCount: percentile(requests, 1),
    p50TransferBytes: percentile(bytes, 0.5),
    p95TransferBytes: percentile(bytes, 0.95),
    maxTransferBytes: percentile(bytes, 1),
    totalTransferBytes: sumValues(measured, 'transferBytes'),
    p50MediaBytes: percentile(mediaBytes, 0.5),
    p95MediaBytes: percentile(mediaBytes, 0.95),
    maxMediaBytes: percentile(mediaBytes, 1),
    totalStatus200: sumValues(measured, 'status200'),
    totalStatus304: sumValues(measured, 'status304'),
    totalFfmpegCalls: sumValues(measured, 'ffmpegCalls'),
    totalFfprobeCalls: sumValues(measured, 'ffprobeCalls'),
    invalidReasons: samples.filter((sample) => !isCountableSample(sample))
      .reduce((counts, sample) => {
        const reason = String(sample.reason || '未说明');
        counts[reason] = (counts[reason] ?? 0) + 1;
        return counts;
      }, {}),
  };
}

function redactSecrets(value, secrets) {
  if (typeof value === 'string') {
    return secrets.filter(Boolean).sort((left, right) => right.length - left.length)
      .reduce((current, secret) => current.replaceAll(String(secret), '[redacted]'), value)
      .replace(/(?:__Host-team_(?:session|csrf)|creative_studio_team_(?:session|csrf)_local|x-csrf-token)[=:]\s*[^\s;]+/gi, '[redacted-cookie]');
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactSecrets(entry, secrets)]));
  }
  return value;
}

async function main() {
  let options;
  try {
    options = benchmarkOptions(process.argv.slice(2));
    assertNewOutput(options.out);
  } catch (error) {
    console.error(error.code === 'EEXIST' ? '目标报告已存在；改前基线绝不覆盖' : error.message);
    process.exitCode = 1;
    return;
  }
  const secrets = [];
  const executionOptions = process.env.BENCH_SMOKE
    ? {
        ...options,
        samples: 1,
        delayMs: process.env.BENCH_SMOKE_DELAY ? routeDelayValues(process.env.BENCH_SMOKE_DELAY) : [0],
      }
    : options;
  const report = {
    schemaVersion: 1,
    kind: 'project-workflow-speed-baseline',
    mode: options.mode,
    startedAt: new Date().toISOString(),
    source: {
      commit: gitOutput(['rev-parse', 'HEAD']),
      dirty: Boolean(gitOutput(['status', '--porcelain'])),
      ...(options.buildCommit ? { buildCommit: options.buildCommit } : {}),
    },
    options: {
      samples: options.samples,
      delayMs: options.delayMs,
      ...(options.scenario ? { scenario: options.scenario } : {}),
      ...(options.packagingCache ? { delayTransport: 'loopback-http', browserHttpCache: true } : {}),
    },
    ...(process.env.BENCH_SMOKE ? { smoke: { requested: process.env.BENCH_SMOKE } } : {}),
    criteria: {
      minimumSamples,
      routeDelaysMs: options.delayMs,
      firstSwitchBusinessP50DropRatio: 0.6,
      delayedFirstFrameP95Ms: 120,
      coverTrackTransferDropRatio: 0.7,
      coverTrackP50DropRatio: 0.6,
      packagingP50DropRatio: 0.75,
      substepReturnMaxMs: substepReturnLimitMs,
    },
    scenarioDefinitions,
    platform: {
      os: os.platform(),
      arch: os.arch(),
      release: os.release(),
      node: process.version,
    },
    scenarios: {},
    status: 'incomplete',
  };
  try {
    await runLocalBenchmark(executionOptions, report, secrets);
  } catch (error) {
    report.error = String(error?.stack || error?.message || error).slice(0, 6_000);
  } finally {
    report.finishedAt = new Date().toISOString();
    delete report.currentDelayMs;
    finalizeReport(report, executionOptions);
  }
  const safeReport = redactSecrets(report, secrets);
  if (safeReport.status === 'complete') {
    try {
      writeReportOnce(options.out, safeReport);
      const digest = createHash('sha256').update(fs.readFileSync(options.out)).digest('hex');
      console.log('基线报告已保存：' + options.out);
      console.log('SHA-256 ' + digest);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
    const failureOut = options.out.replace(/\.json$/i, '') + '.incomplete-' + Date.now() + '.json';
    try {
      writeReportOnce(failureOut, safeReport);
      console.error('采样未完成；诊断报告：' + failureOut);
    } catch (error) {
      console.error('采样未完成，诊断报告写入失败：' + error.message);
    }
  }
  console.log('报告状态 ' + safeReport.status);
  if (safeReport.status !== 'complete') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
