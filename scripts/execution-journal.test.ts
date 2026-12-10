import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-execution-journal-'));
const previousRoot = process.env.CREATIVE_STUDIO_DATA_ROOT;
process.env.CREATIVE_STUDIO_DATA_ROOT = fixtureRoot;
const { createExecutionJournal } = await import('../lib/media-core/execution/journal.ts');

const identity = {
  operationId: 'operation-1', attemptId: 'attempt-1', permitId: 'permit-1', actorId: 'user-a',
  module: 'images', step: 'submit', inputHash: 'hash-a', transportSeq: 1,
  requiredPools: ['provider-a:remote'], policyVersion: 3, accountingPeriod: '2026-11', currency: 'CNY' as const, reservedMinor: 125,
};

try {
  const journal = createExecutionJournal({ deploymentId: 'deployment-journal', maxSegmentBytes: 420 });
  assert.equal(journal.directory, path.join(fixtureRoot, 'storage', 'execution-journal', 'deployment-journal'));
  const first = journal.appendIntent({
    ...identity,
    requestBody: 'must not be persisted',
    authorization: 'secret',
    signedUrl: 'https://example.test/signed',
  });
  assert.equal(first.seq, 1);
  assert.equal(first.prevHash, null);
  const second = journal.appendReceipt({
    ...identity,
    remoteId: 'remote-1', resultRef: 'asset-1', terminalState: 'succeeded',
    actualCost: { currency: 'CNY', minor: 130 }, costState: 'settled',
  });
  assert.equal(second.seq, 2);
  assert.equal(second.prevHash, first.hash);
  const third = journal.appendIntent({ ...identity, attemptId: 'attempt-2', transportSeq: 1 });
  assert.equal(third.seq, 3);
  assert.equal(third.prevHash, second.hash);
  assert.ok(fs.readdirSync(journal.directory).filter((name) => name.endsWith('.jsonl')).length >= 2, '按大小轮转 segment');
  assert.deepEqual(journal.scan().map((record) => record.seq), [1, 2, 3]);
  assert.equal(journal.verify().valid, true);
  const raw = fs.readdirSync(journal.directory).filter((name) => name.endsWith('.jsonl'))
    .map((name) => fs.readFileSync(path.join(journal.directory, name), 'utf8')).join('');
  assert.equal(raw.includes('must not be persisted'), false);
  assert.equal(raw.includes('authorization'), false);
  assert.equal(raw.includes('signedUrl'), false);

  const segments = fs.readdirSync(journal.directory).filter((name) => name.endsWith('.jsonl')).sort();
  const active = path.join(journal.directory, segments.at(-1)!);
  assert.equal(journal.verify().valid, true);
  fs.appendFileSync(active, '{"schemaVersion":1', 'utf8');
  assert.equal(journal.verify().valid, false, '尾部损坏必须使已验证缓存失效');
  const repaired = journal.verify({ repairTail: true });
  assert.equal(repaired.valid, true);
  assert.deepEqual(repaired.records.map((record) => record.seq), [1, 2, 3]);
  const quarantine = fs.readdirSync(journal.directory).filter((name) => name.includes('.tail-'));
  assert.equal(quarantine.length, 1, '中断尾部必须隔离并保留诊断副本');
  assert.ok(fs.readFileSync(path.join(journal.directory, quarantine[0]), 'utf8').includes('{"schemaVersion":1'));
  const fourth = journal.appendReceipt({ ...identity, attemptId: 'attempt-2', terminalState: 'unknown' });
  assert.equal(fourth.seq, 4);
  assert.equal(fourth.prevHash, third.hash);
  assert.equal(journal.verify().valid, true);

  const originalReadFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    reads += 1;
    return originalReadFileSync(...args);
  }) as typeof fs.readFileSync;
  try {
    const cached = createExecutionJournal({ deploymentId: 'deployment-journal', maxSegmentBytes: 420 });
    assert.equal(cached.verify().valid, true);
    assert.ok(reads > 0, '首次校验必须读取历史');
    reads = 0;
    const warm = cached.verify();
    assert.equal(warm.valid, true);
    assert.deepEqual(warm.records.map((record) => record.seq), [1, 2, 3, 4]);
    assert.equal(reads, 0, '历史未变化时必须复用已验证前缀');
    assert.equal(cached.scan().length, 4);
    assert.equal(reads, 0, 'scan 也必须复用已验证前缀');

    const concurrent = createExecutionJournal({ deploymentId: 'deployment-journal', maxSegmentBytes: 420 });
    const fifth = concurrent.appendReceipt({ ...identity, attemptId: 'attempt-2', terminalState: 'unknown' });
    assert.equal(fifth.seq, 5);
    reads = 0;
    const afterConcurrentAppend = cached.verify();
    assert.equal(afterConcurrentAppend.valid, true);
    assert.deepEqual(afterConcurrentAppend.records.map((record) => record.seq), [1, 2, 3, 4, 5]);
    assert.equal(reads, 1, '并发追加只重读发生变化的 active segment');

    const restarted = createExecutionJournal({ deploymentId: 'deployment-journal', maxSegmentBytes: 420 });
    reads = 0;
    assert.equal(restarted.verify().valid, true);
    assert.ok(reads > 0, '重启恢复必须重新完整校验');
  } finally {
    fs.readFileSync = originalReadFileSync;
  }

  const beforeCorrupt = fs.readFileSync(active, 'utf8');
  fs.writeFileSync(active, beforeCorrupt.replace('"attemptId":"attempt-2"', '"attemptId":"tampered"'), 'utf8');
  assert.equal(journal.verify().valid, false, 'hash 链篡改必须阻断新付费');
  assert.throws(() => journal.appendIntent({ ...identity, attemptId: 'attempt-3' }), /journal/);

  const replacement = createExecutionJournal({ deploymentId: 'deployment-replace' });
  replacement.appendIntent(identity);
  replacement.appendReceipt({ ...identity, terminalState: 'succeeded' });
  assert.equal(replacement.verify().valid, true);
  const replacementName = fs.readdirSync(replacement.directory).filter((name) => name.endsWith('.jsonl')).sort().at(-1)!;
  const replacementPath = path.join(replacement.directory, replacementName);
  const replacementCopy = path.join(replacement.directory, 'replacement.tmp');
  fs.writeFileSync(replacementCopy,
    fs.readFileSync(replacementPath, 'utf8').replace('"attemptId":"attempt-1"', '"attemptId":"tampered"'), 'utf8');
  fs.renameSync(replacementCopy, replacementPath);
  assert.equal(replacement.verify().valid, false, '文件替换后不得复用旧缓存');
  assert.throws(() => replacement.appendIntent({ ...identity, attemptId: 'attempt-2' }), /journal/);

  const scaleDirectory = path.join(fixtureRoot, 'scale-journal');
  fs.mkdirSync(scaleDirectory, { recursive: true });
  const scaleDeployment = 'deployment-scale';
  const scaleIdentity = {
    operationId: 'operation-scale', attemptId: 'attempt-scale', permitId: 'permit-scale', actorId: 'user-a',
    module: 'images', step: 'submit', inputHash: 'hash-scale', transportSeq: 1,
    requiredPools: ['provider-a:remote'], policyVersion: 3, accountingPeriod: '2026-11', currency: 'CNY' as const,
    reservedMinor: 125,
  };
  const scaleLines: string[] = [];
  let previousHash: string | null = null;
  for (let seq = 1; seq <= 21_671; seq += 1) {
    const eventType = seq % 2 === 1 ? 'submit_intent' : 'receipt';
    const unsigned: Record<string, unknown> = {
      schemaVersion: 1,
      deploymentId: scaleDeployment,
      seq,
      prevHash: previousHash,
      eventType,
      at: new Date(1_700_000_000_000 + seq).toISOString(),
      ...scaleIdentity,
      costState: eventType === 'receipt' ? 'settled' : 'reserved',
      ...(eventType === 'receipt' ? {
        remoteId: `remote-${seq}`,
        resultRef: `asset-${seq}`,
        terminalState: 'succeeded',
        actualCost: { currency: 'CNY', minor: 1 },
      } : {}),
    };
    const hash = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
    scaleLines.push(JSON.stringify({ ...unsigned, hash }));
    previousHash = hash;
  }
  fs.writeFileSync(path.join(scaleDirectory, '000001.jsonl'), `${scaleLines.slice(0, 10_000).join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(scaleDirectory, '000002.jsonl'), `${scaleLines.slice(10_000).join('\n')}\n`, 'utf8');
  const scale = createExecutionJournal({ deploymentId: scaleDeployment, directory: scaleDirectory });
  const coldStarted = performance.now();
  const cold = scale.verify();
  const coldMs = performance.now() - coldStarted;
  assert.equal(cold.valid, true);
  assert.equal(cold.records.length, 21_671);
  let scaleReads = 0;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    scaleReads += 1;
    return originalReadFileSync(...args);
  }) as typeof fs.readFileSync;
  try {
    const warmStarted = performance.now();
    const warm = scale.verify();
    const warmMs = performance.now() - warmStarted;
    assert.equal(warm.valid, true);
    assert.equal(warm.records.length, 21_671);
    assert.equal(scaleReads, 0, '生产规模未变化时不得重新读取完整历史');
    console.log(`execution journal scale verify: ${coldMs.toFixed(1)}ms -> ${warmMs.toFixed(1)}ms`);
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
  const firstScaleSegment = path.join(scaleDirectory, '000001.jsonl');
  fs.writeFileSync(firstScaleSegment,
    fs.readFileSync(firstScaleSegment, 'utf8').replace('"attemptId":"attempt-scale"', '"attemptId":"tampered"'), 'utf8');
  assert.equal(scale.verify().valid, false, '替换或篡改较早 segment 必须使缓存整体失效');

  const lockDirectory = path.join(fixtureRoot, 'lock-journal');
  const lockJournal = createExecutionJournal({
    deploymentId: 'deployment-lock', directory: lockDirectory, lockTimeoutMs: 40, lockStaleMs: 1_000,
  });
  fs.mkdirSync(lockDirectory, { recursive: true });
  const lockPath = path.join(lockDirectory, '.append.lock');
  fs.writeFileSync(lockPath, 'stale', 'utf8');
  const staleAt = new Date(Date.now() - 5_000);
  fs.utimesSync(lockPath, staleAt, staleAt);
  assert.equal(lockJournal.appendIntent(identity).seq, 1, '崩溃遗留的过期锁必须可恢复');
  assert.equal(fs.existsSync(lockPath), false, '追加完成后必须释放锁');
  fs.writeFileSync(lockPath, 'held', 'utf8');
  assert.throws(() => lockJournal.appendIntent({ ...identity, attemptId: 'attempt-lock' }),
    /写入等待超时/, '另一个进程持锁时必须等待超时而不是破坏哈希链');
  fs.unlinkSync(lockPath);
  assert.equal(lockJournal.appendIntent({ ...identity, attemptId: 'attempt-lock' }).seq, 2,
    '释放锁后必须基于最新尾记录追加');

  const failing = createExecutionJournal({
    deploymentId: 'deployment-fsync', fsync: () => { throw new Error('injected fsync failure'); },
  });
  assert.throws(() => failing.appendIntent(identity), /fsync/);

  console.log('execution journal tests passed');
} finally {
  if (previousRoot === undefined) delete process.env.CREATIVE_STUDIO_DATA_ROOT;
  else process.env.CREATIVE_STUDIO_DATA_ROOT = previousRoot;
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
