import Database from 'better-sqlite3';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { dataRoot } from '../data-root.ts';
import { assertReportActor, executeReport, type ReportInput, type ReportKind } from './report-queries.ts';
import type { TeamViewer } from './diagnostics.ts';

const port = parentPort;
const file = path.resolve(dataRoot(), 'data', 'workbench.db');
if (isMainThread || !port || file !== workerData.file || process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE !== 'server') {
  throw new Error('只读查询线程启动参数错误');
}

// 不调用 getDb()，不运行迁移、补种、调度或恢复。只打开主程序已经验证过的库。
const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
db.pragma('query_only = ON');
db.pragma('cache_size = -49152');
db.pragma('temp_store = MEMORY');
port.once('close', () => db.close());

type Job = { id: number; actor: TeamViewer; kind: ReportKind; input: ReportInput<ReportKind> };
port.on('message', async ({ id, actor, kind, input }: Job) => {
  try {
    assertReportActor(db, actor);
    const value = await executeReport(db, actor, kind, input);
    port.postMessage({ id, value });
  } catch (error) {
    const detail = error as { status?: number; code?: string; message?: string };
    const safe = detail?.status && [400, 403, 404, 409].includes(detail.status);
    port.postMessage({ id, error: safe
      ? { status: detail.status, code: detail.code, message: detail.message }
      : { status: 503, code: 'report_unavailable', message: '统计暂不可用，请稍后重试。' } });
  }
});
