import { existsSync } from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { dataRoot } from '../data-root.ts';
import type { TeamViewer } from './diagnostics.ts';
import { assertReportActor, executeReport, type ReportKind, type ReportInput, type ReportResult } from './report-queries.ts';
import { TeamUsageError } from './usage-error.ts';

type Reply = { id: number; value?: unknown; error?: { status: number; code: string; message: string } };
type Job = {
  id: number; actor: TeamViewer; kind: ReportKind; input: unknown;
  signal?: AbortSignal; cancel: () => void;
  resolve: (value: unknown) => void; reject: (reason: unknown) => void;
};
type Lane = { worker: Worker; queue: Job[]; current?: Job; file: string; sequence: number };
const key = Symbol.for('creative-studio.team-report-readers');
function readers(): Map<string, Lane> {
  const scope = globalThis as typeof globalThis & { [key]?: Map<string, Lane> };
  return scope[key] ??= new Map();
}

export class TeamReportCanceled extends Error {
  readonly signal: AbortSignal;

  constructor(signal: AbortSignal) {
    super('报表读取已取消。', { cause: signal.reason });
    this.signal = signal;
    this.name = 'AbortError';
  }
}

export function assertTeamReportNotCanceled(signal?: AbortSignal) {
  if (signal?.aborted) throw new TeamReportCanceled(signal);
}

/** 只认本次读取主动抛出的取消。断连同时发生的数据库及权限错误仍按原路径处理。 */
export function canceledTeamReportResponse(error: unknown, signal: AbortSignal): Response | undefined {
  if (error instanceof TeamReportCanceled && error.signal === signal && signal.aborted) {
    return new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
  }
}

function unavailable() {
  return new TeamUsageError(503, 'report_unavailable', '统计暂不可用，请稍后重试。');
}

// 只给工作线程投递一条查询。用户切换页面时，仍在排队的查询可以直接取消。
function pump(lane: Lane) {
  if (lane.current) return;
  const job = lane.queue.shift();
  if (!job) { lane.worker.unref(); return; }
  lane.current = job;
  // 已投递的只读查询自行收尾，成功回包仍会检查取消。
  // 查询故障先于取消检查返回，避免断连掩盖真正的异常。
  job.signal?.removeEventListener('abort', job.cancel);
  lane.worker.ref();
  const { id, actor, kind, input } = job;
  try {
    lane.worker.postMessage({ id, actor, kind, input });
  } catch (error) {
    job.reject(error);
    lane.current = undefined;
    pump(lane);
  }
}

function openLane(name: string, filename: string, file: string): Lane {
  const worker = new Worker(filename, { workerData: { file }, execArgv: [] });
  const lane: Lane = { worker, queue: [], file, sequence: 0 };
  const retire = () => {
    if (readers().get(name) === lane) readers().delete(name);
    if (lane.current) lane.queue.push(lane.current);
    lane.current = undefined;
    for (const job of lane.queue.splice(0)) {
      job.signal?.removeEventListener('abort', job.cancel);
      job.reject(unavailable());
    }
  };
  worker.on('message', ({ id, value, error }: Reply) => {
    const job = lane.current;
    if (!job || job.id !== id) return;
    lane.current = undefined;
    if (error) job.reject(new TeamUsageError(error.status, error.code, error.message));
    else job.resolve(value);
    pump(lane);
  });
  worker.once('error', () => {
    console.error('[team-report] 只读线程意外退出，后续请求将重建连接。');
    retire();
  });
  worker.once('exit', retire);
  worker.unref();
  readers().set(name, lane);
  return lane;
}

function target(kind: ReportKind) {
  if (kind === 'overview') return 'overview';
  if (kind.startsWith('usage')) return 'usage';
  if (kind !== 'tasks') return 'settings';
  const size = (lane?: Lane) => lane ? lane.queue.length + Number(!!lane.current) : 0;
  return size(readers().get('tasks-a')) <= size(readers().get('tasks-b')) ? 'tasks-a' : 'tasks-b';
}

export async function readTeamReport<K extends ReportKind>(
  db: Database.Database, actor: TeamViewer, kind: K, input: ReportInput<K>, signal?: AbortSignal,
): Promise<ReportResult<K>> {
  assertTeamReportNotCanceled(signal);

  // 团队发布包在 app/lib 中附带和服务同版本的运维源码，Node 22 原生加载。
  // 个人版、内存库和调用方已有事务必须使用原连接和同一视图。
  const filename = path.resolve(/*turbopackIgnore: true*/ process.cwd(), 'lib', 'team-service', 'report-worker.ts');
  if (!isMainThread || process.env.NODE_ENV !== 'production'
    || process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE !== 'server'
    || db.memory || db.inTransaction || !existsSync(filename)) {
    const result = await executeReport(db, actor, kind, input);
    assertTeamReportNotCanceled(signal);
    return result;
  }
  const file = path.resolve(db.name);
  if (file !== path.resolve(dataRoot(), 'data', 'workbench.db')) throw unavailable();
  const name = target(kind);
  const lane = readers().get(name) ?? openLane(name, filename, file);
  if (lane.file !== file || lane.queue.length >= 64) throw unavailable();
  const viewer = { userId: actor.userId, role: actor.role };
  const result = await new Promise<unknown>((resolve, reject) => {
    const job: Job = {
      id: ++lane.sequence, actor: viewer, kind, input, signal, resolve, reject,
      cancel: () => {
        const index = lane.queue.indexOf(job);
        if (index >= 0) lane.queue.splice(index, 1);
        if (signal) reject(new TeamReportCanceled(signal));
      },
    };
    lane.queue.push(job);
    signal?.addEventListener('abort', job.cancel, { once: true });
    pump(lane);
  });
  assertReportActor(db, viewer);
  assertTeamReportNotCanceled(signal);
  return result as ReportResult<K>;
}

export async function stopTeamReportWorkers(): Promise<void> {
  const lanes = [...readers().values()];
  readers().clear();
  await Promise.all(lanes.map((lane) => lane.worker.terminate()));
}
