import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { canonicalJson } from '../../canonical-json.ts';
import { ExecutionError } from './context.ts';

export const EXECUTION_PAYLOAD_REF_KEY = '$executionPayloadSha256';

export interface ExecutionPayload {
  contentSha256: string;
  payloadText: string;
  byteLength: number;
}

export interface ExtractedExecutionSnapshot {
  snapshot: unknown;
  payloads: ExecutionPayload[];
}

function integrityFailure(): ExecutionError {
  return new ExecutionError('snapshot_integrity_failed', '执行快照与内容哈希不一致，已拒绝继续。');
}

export function normalizeJsonSnapshot(snapshot: unknown): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(snapshot);
  } catch {
    throw new ExecutionError('invalid_input', '执行快照必须可序列化。');
  }
  if (serialized === undefined) {
    throw new ExecutionError('invalid_input', '执行快照必须可序列化。');
  }
  return JSON.parse(serialized) as unknown;
}

export function hashExecutionPayload(payloadText: string): string {
  return createHash('sha256').update(payloadText, 'utf8').digest('hex');
}

export function snapshotSha256(snapshot: unknown): string {
  try {
    return createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex');
  } catch {
    throw new ExecutionError('invalid_input', '执行快照必须可序列化。');
  }
}

function isDataUrlPayload(value: string): boolean {
  if (!value.slice(0, 5).toLowerCase().startsWith('data:')) return false;
  const comma = value.indexOf(',');
  return comma > 5 && value.slice(0, comma).toLowerCase().includes(';base64');
}

function isBase64Field(key: string, value: unknown, parent: Record<string, unknown>): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/Base64$/.test(key) || key === 'base64') return true;
  return key === 'data' && (
    (typeof parent.mimeType === 'string' && parent.mimeType.includes('/'))
    || (typeof parent.media_type === 'string' && parent.media_type.includes('/'))
    || parent.type === 'base64'
  );
}

function payloadReference(contentSha256: string): Record<string, string> {
  return { [EXECUTION_PAYLOAD_REF_KEY]: contentSha256 };
}

export function extractExecutionPayloads(snapshot: unknown): ExtractedExecutionSnapshot {
  const payloads = new Map<string, ExecutionPayload>();
  const visit = (value: unknown, parent?: Record<string, unknown>, key = ''): unknown => {
    if (typeof value === 'string') {
      if (!isDataUrlPayload(value) && !(parent && isBase64Field(key, value, parent))) return value;
      const contentSha256 = hashExecutionPayload(value);
      if (!payloads.has(contentSha256)) {
        payloads.set(contentSha256, {
          contentSha256,
          payloadText: value,
          byteLength: Buffer.byteLength(value, 'utf8'),
        });
      }
      return payloadReference(contentSha256);
    }
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(record)) {
      next[childKey] = visit(child, record, childKey);
    }
    return next;
  };
  return { snapshot: visit(snapshot), payloads: [...payloads.values()] };
}

export function writeExecutionPayloads(
  db: Database.Database,
  payloads: readonly ExecutionPayload[],
  createdAt: string,
): { inserted: number; reused: number } {
  const insert = db.prepare(`
    INSERT INTO execution_operation_payloads (
      contentSha256, payloadText, byteLength, createdAt
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(contentSha256) DO NOTHING
  `);
  const read = db.prepare(
    'SELECT payloadText FROM execution_operation_payloads WHERE contentSha256 = ?',
  );
  let inserted = 0;
  let reused = 0;
  for (const payload of payloads) {
    if (hashExecutionPayload(payload.payloadText) !== payload.contentSha256
      || Buffer.byteLength(payload.payloadText, 'utf8') !== payload.byteLength) {
      throw integrityFailure();
    }
    const result = insert.run(
      payload.contentSha256,
      payload.payloadText,
      payload.byteLength,
      createdAt,
    );
    if (result.changes === 1) {
      inserted += 1;
      continue;
    }
    const existing = read.get(payload.contentSha256) as { payloadText: string } | undefined;
    if (!existing || existing.payloadText !== payload.payloadText) throw integrityFailure();
    reused += 1;
  }
  return { inserted, reused };
}

function referencedPayloadHashes(snapshot: unknown): string[] {
  const hashes = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === EXECUTION_PAYLOAD_REF_KEY
      && typeof record[EXECUTION_PAYLOAD_REF_KEY] === 'string') {
      hashes.add(record[EXECUTION_PAYLOAD_REF_KEY] as string);
      return;
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(snapshot);
  return [...hashes];
}

function readPayloadTexts(
  db: Database.Database,
  hashes: readonly string[],
): Map<string, string> {
  const payloads = new Map<string, string>();
  for (let offset = 0; offset < hashes.length; offset += 500) {
    const chunk = hashes.slice(offset, offset + 500);
    const rows = db.prepare(`
      SELECT contentSha256, payloadText
      FROM execution_operation_payloads
      WHERE contentSha256 IN (${chunk.map(() => '?').join(',')})
    `).all(...chunk) as Array<{ contentSha256: string; payloadText: string }>;
    for (const row of rows) payloads.set(row.contentSha256, row.payloadText);
  }
  return payloads;
}

export function restoreStoredSnapshot(
  db: Database.Database,
  storedSnapshot: unknown,
  expectedSnapshotSha256: string | null | undefined,
): unknown {
  const hashes = referencedPayloadHashes(storedSnapshot);
  if (hashes.length === 0) {
    if (expectedSnapshotSha256 !== null && expectedSnapshotSha256 !== undefined
      && snapshotSha256(storedSnapshot) !== expectedSnapshotSha256) {
      throw integrityFailure();
    }
    return storedSnapshot;
  }
  if (!expectedSnapshotSha256 || !/^[0-9a-f]{64}$/.test(expectedSnapshotSha256)) {
    throw integrityFailure();
  }
  const payloads = readPayloadTexts(db, hashes);
  if (payloads.size !== hashes.length) throw integrityFailure();
  for (const [hash, payloadText] of payloads) {
    if (hashExecutionPayload(payloadText) !== hash) throw integrityFailure();
  }
  const restore = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(restore);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === EXECUTION_PAYLOAD_REF_KEY) {
      const hash = record[EXECUTION_PAYLOAD_REF_KEY];
      const payloadText = typeof hash === 'string' ? payloads.get(hash) : undefined;
      if (typeof payloadText !== 'string') throw integrityFailure();
      return payloadText;
    }
    for (const [key, child] of Object.entries(record)) record[key] = restore(child);
    return record;
  };
  const restored = restore(storedSnapshot);
  if (snapshotSha256(restored) !== expectedSnapshotSha256) throw integrityFailure();
  return restored;
}
