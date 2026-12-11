#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CADDY_ADMIN_ADDRESS = '127.0.0.1:2019';
export const DEFAULT_KEEPALIVE_MS = 30_000;
export const DEFAULT_KEEPALIVE_IDLE_CONNS_PER_HOST = 64;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function durationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value >= 1_000_000 ? value / 1_000_000 : value;
  }
  if (typeof value !== 'string') return Number.NaN;
  const match = /^(\d+(?:\.\d+)?)\s*(ns|us|µs|ms|s|m|h)$/i.exec(value.trim());
  if (!match) return Number.NaN;
  const amount = Number(match[1]);
  const multiplier = {
    ns: 1 / 1_000_000,
    us: 1 / 1_000,
    'µs': 1 / 1_000,
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
  }[match[2].toLowerCase()];
  return amount * multiplier;
}

function reverseProxyTransports(config) {
  const transports = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (!Array.isArray(value) && value.handler === 'reverse_proxy' && value.transport && typeof value.transport === 'object') {
      transports.push(value.transport);
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(config);
  return transports;
}

function transportTiming(transport) {
  const keepAlive = transport.keep_alive && typeof transport.keep_alive === 'object'
    ? transport.keep_alive
    : {};
  const idleValue = keepAlive.idle_timeout
    ?? transport.keepalive_idle_timeout
    ?? transport.keepalive;
  const idleConnsPerHost = keepAlive.max_idle_conns_per_host
    ?? transport.keepalive_idle_conns_per_host;
  return {
    protocol: transport.protocol,
    keepaliveMs: durationMs(idleValue),
    idleConnsPerHost: Number.isInteger(idleConnsPerHost) ? idleConnsPerHost : undefined,
  };
}

export function verifyLoadedCaddyTransport(config, {
  expectedKeepaliveMs = DEFAULT_KEEPALIVE_MS,
  expectedIdleConnsPerHost = DEFAULT_KEEPALIVE_IDLE_CONNS_PER_HOST,
} = {}) {
  const transports = reverseProxyTransports(config);
  if (transports.length === 0) {
    throw new Error('Caddy 运行态配置缺少 reverse_proxy transport http');
  }
  const timings = transports.map(transportTiming);
  const invalid = timings.find((timing) => timing.protocol !== 'http'
    || !Number.isFinite(timing.keepaliveMs)
    || Math.abs(timing.keepaliveMs - expectedKeepaliveMs) > 1
    || (expectedIdleConnsPerHost !== undefined && timing.idleConnsPerHost !== expectedIdleConnsPerHost));
  if (invalid) {
    throw new Error(
      `Caddy 运行态 transport keepalive 核验失败：期望 ${expectedKeepaliveMs / 1000}s / `
      + `${expectedIdleConnsPerHost ?? 'default'} idle conns per host，实际 `
      + `${Number.isFinite(invalid.keepaliveMs) ? `${invalid.keepaliveMs / 1000}s` : 'missing'} / `
      + `${invalid.idleConnsPerHost ?? 'missing'}`,
    );
  }
  return {
    keepaliveMs: timings[0].keepaliveMs,
    idleConnsPerHost: timings[0].idleConnsPerHost,
    transportCount: timings.length,
  };
}

async function fetchAdminConfig({
  adminAddress,
  fetchImpl,
  timeoutMs,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`http://${adminAddress}/config/`, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`管理端返回 HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function waitForLoadedConfig(options) {
  const deadline = Date.now() + options.verificationTimeoutMs;
  let lastError;
  for (;;) {
    try {
      const config = await fetchAdminConfig(options);
      return verifyLoadedCaddyTransport(config, {
        expectedKeepaliveMs: options.expectedKeepaliveMs,
        expectedIdleConnsPerHost: options.expectedIdleConnsPerHost,
      });
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await options.sleep(options.verificationPollMs);
  }
  throw new Error(`Caddy 运行态配置核验失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function restartCaddyService(serviceId) {
  if (process.platform !== 'win32') throw new Error('Caddy SCM 重启只可在目标 Windows 主机执行');
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Restart-Service -Name $env:CREATIVE_STUDIO_EXACT_CADDY_SERVICE -ErrorAction Stop',
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, CREATIVE_STUDIO_EXACT_CADDY_SERVICE: serviceId },
  });
  if (result.status !== 0) {
    throw new Error(`Caddy 服务重启失败：${(result.stderr || result.stdout || '').trim().slice(-300)}`);
  }
}

export async function synchronizeCaddyConfiguration({
  caddyfile,
  previousContent,
  stateFile = '',
  caddyExecutable,
  serviceId,
  adminAddress = DEFAULT_CADDY_ADMIN_ADDRESS,
  expectedKeepaliveMs = DEFAULT_KEEPALIVE_MS,
  expectedIdleConnsPerHost = DEFAULT_KEEPALIVE_IDLE_CONNS_PER_HOST,
  reloadTimeoutMs = 30_000,
  verificationTimeoutMs = 30_000,
  verificationPollMs = 500,
  requestTimeoutMs = 5_000,
  spawn = spawnSync,
  fetchImpl = globalThis.fetch,
  restartService = restartCaddyService,
  sleep = delay,
}) {
  const currentContent = fs.readFileSync(caddyfile, 'utf8');
  const currentHash = crypto.createHash('sha256').update(currentContent).digest('hex');
  const appliedHash = stateFile && fs.existsSync(stateFile)
    ? fs.readFileSync(stateFile, 'utf8').trim()
    : null;
  const pendingAppliedState = Boolean(stateFile) && appliedHash !== currentHash;
  if (previousContent === currentContent && !pendingAppliedState) {
    return { changed: false, reloaded: false, restarted: false, verified: false };
  }

  let reloadError;
  let reloaded = false;
  try {
    const result = spawn(caddyExecutable, [
      'reload',
      '--config', caddyfile,
      '--adapter', 'caddyfile',
      '--address', adminAddress,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: reloadTimeoutMs,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error((result.stderr || result.stdout || `exit ${result.status}`).trim().slice(-300));
    }
    reloaded = true;
  } catch (error) {
    reloadError = error;
  }

  let restarted = false;
  if (!reloaded) {
    try {
      await restartService(serviceId);
      restarted = true;
    } catch (error) {
      const reloadMessage = reloadError instanceof Error ? reloadError.message : String(reloadError);
      throw new Error(`Caddy reload 失败且服务重启失败：reload=${reloadMessage}；restart=${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const verified = await waitForLoadedConfig({
    adminAddress,
    fetchImpl,
    timeoutMs: requestTimeoutMs,
    verificationTimeoutMs,
    verificationPollMs,
    expectedKeepaliveMs,
    expectedIdleConnsPerHost,
    sleep,
  });
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const temporary = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${currentHash}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, stateFile);
  }
  return {
    changed: true,
    reloaded,
    restarted,
    verified: true,
    keepaliveMs: verified.keepaliveMs,
    idleConnsPerHost: verified.idleConnsPerHost,
  };
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function required(name) {
  const value = argument(name);
  if (!value) throw new Error(`缺少 ${name}`);
  return value;
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write('caddy-sync ensure --caddyfile <file> --state-file <file> --caddy-exe <exe> --service-id <id> --previous-absent|--previous-content-base64 <data>\n');
    return;
  }
  if (process.argv[2] !== 'ensure') throw new Error('唯一命令为 ensure');
  let previousContent;
  if (process.argv.includes('--previous-absent')) {
    previousContent = null;
  } else {
    const encoded = argument('--previous-content-base64');
    if (encoded === undefined) throw new Error('缺少 --previous-content-base64');
    previousContent = Buffer.from(encoded, 'base64').toString('utf8');
  }
  const result = await synchronizeCaddyConfiguration({
    caddyfile: path.resolve(required('--caddyfile')),
    previousContent,
    stateFile: path.resolve(required('--state-file')),
    caddyExecutable: path.resolve(required('--caddy-exe')),
    serviceId: required('--service-id'),
    adminAddress: argument('--admin-address') ?? DEFAULT_CADDY_ADMIN_ADDRESS,
    verificationTimeoutMs: argument('--verification-timeout-ms')
      ? Number(argument('--verification-timeout-ms'))
      : 30_000,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Caddy 配置同步失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
