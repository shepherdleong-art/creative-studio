import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { dataRoot } from '../../data-root.ts';

interface Coordinator {
  writers: Set<Database.Database>;
  worker?: Worker;
  done?: Promise<void>;
  assisted: boolean;
}

const key = Symbol.for('creative-studio.team-passive-checkpoint');
const scope = globalThis as typeof globalThis & { [key]?: Coordinator };
const state: Coordinator = scope[key] ??= { writers: new Set(), assisted: false };
const normalPages = 1000;
// 旧读者会使已写回的页继续占用 WAL。后台根据尚未写回的页数提前处理，
// 仅在近期有健康确认时提高连接级兜底值。保留自动写回和原同步级别。
const fallbackPages = 8192;

function supported(db: Database.Database) {
  return isMainThread && process.env.NODE_ENV === 'production'
    && process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE === 'server'
    && db.open && !db.memory && !db.readonly
    && path.resolve(db.name) === path.resolve(dataRoot(), 'data', 'workbench.db');
}

function applyThreshold(db: Database.Database, assisted: boolean) {
  if (!db.open) return;
  try {
    db.pragma('wal_autocheckpoint = ' + (assisted ? fallbackPages : normalPages));
  } catch {
    console.warn('[team-checkpoint] 当前连接无法更新自动写回阈值。');
  }
}

function setAssisted(assisted: boolean) {
  if (state.assisted === assisted) return;
  state.assisted = assisted;
  for (const db of state.writers) {
    if (!db.open) state.writers.delete(db);
    else applyThreshold(db, assisted);
  }
}

// Next 的页面与 instrumentation 可各自持有连接。仅协调同一数据根的默认写连接。
export function trackCheckpointWriter(db: Database.Database) {
  if (!supported(db) || state.writers.has(db)) return;
  if (db.pragma('wal_autocheckpoint', { simple: true }) !== normalPages
    || db.pragma('synchronous', { simple: true }) !== 1
    || db.pragma('journal_mode', { simple: true }) !== 'wal') return;
  state.writers.add(db);
  if (state.assisted) applyThreshold(db, true);
}

export function untrackCheckpointWriter(db: Database.Database) {
  if (state.writers.delete(db) && state.assisted) applyThreshold(db, false);
}

/** 只由团队运行时在取得单实例所有权、恢复结束且允许接单后启动。 */
export function startTeamCheckpoints(db: Database.Database) {
  if (!supported(db) || state.worker || state.done) return;
  trackCheckpointWriter(db);
  if (!state.writers.has(db)) return;
  const entry = path.resolve(/*turbopackIgnore: true*/ process.cwd(), 'lib', 'team-service', 'runtime', 'checkpoint-worker.ts');
  if (!fs.existsSync(entry)) return;
  const file = path.resolve(db.name);
  let worker: Worker;
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.ino === BigInt(0)) return;
    worker = new Worker(entry, { workerData: { file, dev: stat.dev, ino: stat.ino }, execArgv: [] });
  } catch {
    console.warn('[team-checkpoint] 后台写回未启动，继续使用 SQLite 默认策略。');
    return;
  }
  state.worker = worker;
  let last = 0;
  const watchdog = setInterval(() => {
    if (state.worker === worker && Date.now() - last > 4000) setAssisted(false);
  }, 1000);
  watchdog.unref();
  worker.on('message', (message: { at: number; healthy: boolean }) => {
    if (state.worker !== worker) return;
    last = message.at;
    setAssisted(message.healthy && Date.now() - last < 2500);
  });
  worker.once('error', () => {
    if (state.worker !== worker) return;
    setAssisted(false);
    console.warn('[team-checkpoint] 后台写回不可用，已恢复 SQLite 默认策略。');
  });
  state.done = new Promise<void>(resolve => {
    worker.once('exit', () => {
      clearInterval(watchdog);
      if (state.worker === worker) {
        state.worker = undefined;
        setAssisted(false);
      }
      state.done = undefined;
      resolve();
    });
  });
  worker.unref();
}

export async function stopTeamCheckpoints() {
  const worker = state.worker;
  if (worker) {
    state.worker = undefined;
    setAssisted(false);
    worker.ref();
    worker.postMessage('stop');
  }
  await state.done;
}
