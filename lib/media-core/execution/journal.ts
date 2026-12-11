import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataRoot } from '../../data-root.ts';
import { ExecutionError, type ExecutionJournal, type ExecutionJournalRecord } from './context.ts';

type JournalInput = Parameters<ExecutionJournal['appendIntent']>[0];
type ReceiptInput = Parameters<ExecutionJournal['appendReceipt']>[0];
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

export interface FileExecutionJournal extends ExecutionJournal { readonly directory: string }

function hashRecord(record: Omit<ExecutionJournalRecord, 'hash'>): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function identity(input: JournalInput | ReceiptInput) {
  return {
    operationId: input.operationId,
    attemptId: input.attemptId,
    permitId: input.permitId,
    actorId: input.actorId,
    module: input.module,
    step: input.step,
    inputHash: input.inputHash,
    requestHash: input.requestHash as string | undefined,
    transportSeq: input.transportSeq,
    requiredPools: [...input.requiredPools],
    policyVersion: input.policyVersion,
    accountingPeriod: input.accountingPeriod,
    currency: input.currency,
    reservedMinor: input.reservedMinor,
  };
}

function segmentNames(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => /^\d{6}\.jsonl$/.test(name)).sort();
}

interface CachedSegment {
  name: string;
  fingerprint: string;
  startSeq: number;
  startPrevHash: string | null;
  endSeq: number;
  endHash: string | null;
  records: ExecutionJournalRecord[];
}

interface JournalCache {
  valid: boolean;
  segments: CachedSegment[];
  records: ExecutionJournalRecord[];
}

function invalidate(cache: JournalCache): void {
  cache.valid = false;
  cache.segments = [];
  cache.records = [];
}

function fingerprint(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs, stat.mode].join(':');
  } catch {
    return null;
  }
}

function readSegment(
  filePath: string,
  name: string,
  deploymentId: string,
  expectedSeq: number,
  previousHash: string | null,
  repairTail: boolean,
): CachedSegment | null {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = fingerprint(filePath);
    if (!before) return null;
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    let expected = before;
    if (!text.endsWith('\n')) {
      if (!repairTail) return null;
      const copy = path.join(path.dirname(filePath), `${name}.tail-${randomUUID()}`);
      try {
        fs.copyFileSync(filePath, copy);
        const newline = text.lastIndexOf('\n');
        const prefixLength = newline < 0 ? 0 : Buffer.byteLength(text.slice(0, newline + 1), 'utf8');
        const fd = fs.openSync(filePath, 'r+', 0o600);
        try {
          fs.ftruncateSync(fd, prefixLength);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        text = fs.readFileSync(filePath, 'utf8');
        expected = fingerprint(filePath) ?? '';
      } catch {
        return null;
      }
    }
    const after = fingerprint(filePath);
    if (!after || after !== expected) continue;
    const lines = text.length === 0 ? [] : text.slice(0, -1).split('\n');
    const records: ExecutionJournalRecord[] = [];
    let seq = expectedSeq;
    let hash = previousHash;
    for (const line of lines) {
      try {
        const record = JSON.parse(line) as ExecutionJournalRecord;
        const { hash: recordHash, ...unsigned } = record;
        if (record.schemaVersion !== 1 || record.deploymentId !== deploymentId
          || record.seq !== seq || record.prevHash !== hash
          || !recordHash || hashRecord(unsigned) !== recordHash
          || !['submit_intent', 'receipt'].includes(record.eventType)) {
          return null;
        }
        records.push(record);
        seq += 1;
        hash = recordHash;
      } catch {
        return null;
      }
    }
    return {
      name,
      fingerprint: after,
      startSeq: expectedSeq,
      startPrevHash: previousHash,
      endSeq: seq - 1,
      endHash: hash,
      records,
    };
  }
  return null;
}

function read(directory: string, deploymentId: string, repairTail: boolean, cache: JournalCache): {
  valid: boolean;
  records: ExecutionJournalRecord[];
} {
  let names: string[];
  try {
    names = segmentNames(directory);
  } catch {
    invalidate(cache);
    return { valid: false, records: [] };
  }
  const cached = new Map(cache.valid ? cache.segments.map((segment) => [segment.name, segment]) : []);
  const segments: CachedSegment[] = [];
  let expectedSeq = 1;
  let previousHash: string | null = null;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const filePath = path.join(directory, name);
    const currentFingerprint = fingerprint(filePath);
    if (!currentFingerprint) {
      invalidate(cache);
      return { valid: false, records: [] };
    }
    const segment = cached.get(name);
    if (segment && segment.fingerprint === currentFingerprint
      && segment.startSeq === expectedSeq && segment.startPrevHash === previousHash) {
      segments.push(segment);
      expectedSeq = segment.endSeq + 1;
      previousHash = segment.endHash;
      continue;
    }
    const parsed = readSegment(filePath, name, deploymentId, expectedSeq, previousHash, repairTail && index === names.length - 1);
    if (!parsed) {
      invalidate(cache);
      return { valid: false, records: [] };
    }
    segments.push(parsed);
    expectedSeq = parsed.endSeq + 1;
    previousHash = parsed.endHash;
  }
  const records = segments.flatMap((segment) => segment.records);
  cache.valid = true;
  cache.segments = segments;
  cache.records = records;
  return { valid: true, records: records.slice() };
}

function syncDirectory(directory: string, fsync: (fd: number) => void): void {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fsync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // Windows 不支持目录 fsync；文件本身的 fsync 仍是强制屏障。
  }
}

/**
 * 追加是「读尾 → 算 seq/hash → 写一行」的复合操作。进程内同步执行
 * 仍不足以阻止两个进程同时读到同一尾记录，因此用目录级独占锁把整段
 * 临界区串行化；崩溃遗留的锁按 mtime 判定过期。
 */
function acquireAppendLock(directory: string, timeoutMs: number, staleMs: number): () => void {
  const lockPath = path.join(directory, '.append.lock');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { fs.unlinkSync(lockPath); } catch { /* 已被清理 */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new ExecutionError('execution_journal_unavailable', 'execution journal 写入锁不可用。');
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          try { fs.unlinkSync(lockPath); } catch { /* 其他进程已清理 */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new ExecutionError('execution_journal_unavailable', 'execution journal 写入等待超时。');
      }
      Atomics.wait(LOCK_WAIT, 0, 0, 5);
    }
  }
}

export function createExecutionJournal(options: {
  deploymentId: string;
  directory?: string;
  maxSegmentBytes?: number;
  now?: () => Date;
  fsync?: (fd: number) => void;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
}): FileExecutionJournal {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(options.deploymentId) || options.deploymentId.includes('..')) {
    throw new ExecutionError('invalid_journal_deployment', 'execution journal deploymentId 无效。');
  }
  const directory = options.directory ?? path.join(dataRoot(), 'storage', 'execution-journal', options.deploymentId);
  const maxSegmentBytes = options.maxSegmentBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 256) {
    throw new ExecutionError('invalid_journal_configuration', 'journal segment 大小无效。');
  }
  const now = options.now ?? (() => new Date());
  const fsync = options.fsync ?? fs.fsyncSync;
  const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
  const lockStaleMs = options.lockStaleMs ?? 30_000;
  const cache: JournalCache = { valid: false, segments: [], records: [] };

  function append(eventType: 'submit_intent' | 'receipt', input: JournalInput | ReceiptInput): ExecutionJournalRecord {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const release = acquireAppendLock(directory, lockTimeoutMs, lockStaleMs);
    try {
      const state = read(directory, options.deploymentId, true, cache);
      if (!state.valid) throw new ExecutionError('execution_journal_unavailable', 'execution journal 校验失败，拒绝追加。');
      const previous = state.records.at(-1);
      const receipt = eventType === 'receipt' ? input as ReceiptInput : null;
      const unsigned: Omit<ExecutionJournalRecord, 'hash'> = {
        schemaVersion: 1,
        deploymentId: options.deploymentId,
        seq: (previous?.seq ?? 0) + 1,
        prevHash: previous?.hash ?? null,
        eventType,
        at: input.at ?? now().toISOString(),
        ...identity(input),
        costState: input.costState as ExecutionJournalRecord['costState'],
        ...(receipt ? {
          remoteId: receipt.remoteId,
          resultRef: receipt.resultRef,
          terminalState: receipt.terminalState,
          actualCost: receipt.actualCost,
          costState: receipt.costState,
          errorCode: receipt.errorCode,
          reconciliationSource: receipt.reconciliationSource,
        } : {}),
      };
      const record: ExecutionJournalRecord = { ...unsigned, hash: hashRecord(unsigned) };
      const line = `${JSON.stringify(record)}\n`;
      const names = segmentNames(directory);
      let name = names.at(-1);
      if (!name) name = '000001.jsonl';
      let filePath = path.join(directory, name);
      const size = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
      let newSegment = !fs.existsSync(filePath);
      const lineBytes = Buffer.byteLength(line);
      if (size > 0 && size + lineBytes > maxSegmentBytes) {
        name = `${String(Number(name.slice(0, 6)) + 1).padStart(6, '0')}.jsonl`;
        filePath = path.join(directory, name);
        newSegment = true;
      }
      const fd = fs.openSync(filePath, 'a', 0o600);
      const before = fs.fstatSync(fd, { bigint: true });
      try {
        fs.writeFileSync(fd, line, { encoding: 'utf8' });
        fsync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (newSegment) syncDirectory(directory, fsync);
      let after: fs.BigIntStats;
      try {
        after = fs.statSync(filePath, { bigint: true });
      } catch {
        invalidate(cache);
        return record;
      }
      if ((!newSegment && before.size !== BigInt(size))
        || (newSegment && before.size !== BigInt(0))
        || after.dev !== before.dev || after.ino !== before.ino
        || after.size !== before.size + BigInt(lineBytes)) {
        invalidate(cache);
        return record;
      }
      const afterFingerprint = fingerprint(filePath);
      if (!afterFingerprint) {
        invalidate(cache);
        return record;
      }
      if (newSegment) {
        cache.segments.push({
          name,
          fingerprint: afterFingerprint,
          startSeq: record.seq,
          startPrevHash: record.prevHash,
          endSeq: record.seq,
          endHash: record.hash,
          records: [record],
        });
      } else {
        const last = cache.segments.at(-1);
        if (!last || last.name !== name || last.endSeq !== record.seq - 1 || last.endHash !== record.prevHash) {
          invalidate(cache);
          return record;
        }
        last.records.push(record);
        last.endSeq = record.seq;
        last.endHash = record.hash;
        last.fingerprint = afterFingerprint;
      }
      cache.records.push(record);
      cache.valid = true;
      return record;
    } finally {
      release();
    }
  }

  return {
    directory,
    appendIntent(input) { return append('submit_intent', input); },
    appendReceipt(input) { return append('receipt', input); },
    verify(verifyOptions) { return read(directory, options.deploymentId, verifyOptions?.repairTail ?? false, cache); },
    scan() {
      const result = read(directory, options.deploymentId, true, cache);
      if (!result.valid) throw new ExecutionError('execution_journal_unavailable', 'execution journal 校验失败。');
      return result.records;
    },
  };
}
