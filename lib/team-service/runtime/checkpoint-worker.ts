import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { dataRoot } from '../../data-root.ts';

type Checkpoint = { busy: number; log: number; checkpointed: number };
const file = path.resolve(dataRoot(), 'data', 'workbench.db');
const port = parentPort;
if (!port || isMainThread || process.env.CREATIVE_STUDIO_DEPLOYMENT_MODE !== 'server' || workerData.file !== file) {
  throw new Error('团队数据库路径不符');
}
function verifyFile() {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== workerData.dev || stat.ino !== workerData.ino) {
    throw new Error('数据库文件身份变化');
  }
}

verifyFile();
const db = new Database(file, { fileMustExist: true, timeout: 0 });
verifyFile();
db.pragma('query_only = ON');
db.pragma('synchronous = NORMAL');
const [major, minor] = (db.prepare('SELECT sqlite_version()').pluck().get() as string).split('.').map(Number);
// 正式团队包为 3.53.1。旧版不启用多连接写回，也不依赖无法识别 NOOP 的实现。
if (major !== 3 || minor < 53 || db.pragma('journal_mode', { simple: true }) !== 'wal'
  || db.pragma('query_only', { simple: true }) !== 1) throw new Error('不支持后台写回');

// 已写回但仍被读者固定的帧会继续占用 WAL 文件。按待写回页数决定工作量，
// 不做 RESTART/TRUNCATE，不等待业务读者或写者释放锁。
let lastCheckpoint = 0;
let lastNotice = 0;
let healthy = false;
function notify(ok: boolean) {
  const at = Date.now();
  if (ok !== healthy || at - lastNotice >= 1000) {
    port!.postMessage({ at, healthy: ok });
    healthy = ok;
    lastNotice = at;
  }
}

function tick() {
  try {
    const [stats] = db.pragma('wal_checkpoint(NOOP)') as Checkpoint[];
    if (stats.busy) return;
    const dirty = stats.log - stats.checkpointed;
    if (dirty >= 256 || (dirty > 0 && performance.now() - lastCheckpoint >= 2000)) {
      const [result] = db.pragma('wal_checkpoint(PASSIVE)') as Checkpoint[];
      if (result.busy) return;
      lastCheckpoint = performance.now();
      notify(result.log - result.checkpointed < 1000);
    } else {
      notify(true);
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'SQLITE_BUSY') return;
    notify(false);
    throw error;
  }
}

const timer = setInterval(tick, 100);
port.once('message', () => {
  clearInterval(timer);
  db.close();
  port.close();
});
tick();
