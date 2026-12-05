import { readQiniuKling4JobUsage, videoJobUsageMeasurement } from './usage-video-measurement.ts';
import { QINIU_KLING_4_MODEL } from './company-qiniu-kling-4.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import {
  BILLING_MODEL_PRICES,
  createCoreUsageSnapshot,
  calculateComponentCostMicros,
  calculateUsageCostMicros,
  CORE_USAGE_PRICING,
  CORE_USAGE_PRICING_VERSION,
  resolveCoreUsagePlan,
  type CoreUsageCategory,
  type CoreUsagePriceComponentV1,
  type CoreUsageQuantities,
  type CoreUsageSnapshotV1,
} from './usage-pricing.ts';
import { getUsageSchemaReadiness } from './usage-schema.ts';
import { optionalAccessContext } from './media-core/access-context.ts';
import { currentExecutionAttemptId } from './media-core/execution/context.ts';
import { parseUsageSnapshot, type ParsedSnapshot } from './usage-snapshot.ts';

const OWNER_KEY = Symbol.for('creative-studio.usage-owner');
const scope = globalThis as typeof globalThis & {
  [OWNER_KEY]?: { local: string; exclusive?: string };
};
const usageOwner = scope[OWNER_KEY] ??= { local: `usage-${randomUUID()}` };
export const USAGE_INSTANCE_ID = usageOwner.local;

/** The composition root binds its exclusive owner before recovering production. */
export function bindUsageInstanceOwner(instanceId?: string) {
  usageOwner.exclusive = instanceId;
}

export type UsageCallStatus = 'started' | 'billable' | 'recorded' | 'uncertain';

export interface UsageMeasurement {
  /** The native quantity, or one quantity per price component. */
  quantity?: CoreUsageQuantities;
  /** Alias accepted for callers that prefer the plural spelling. */
  quantities?: CoreUsageQuantities;
  callCount?: number;
  category?: CoreUsageCategory;
  detail?: Record<string, unknown>;
  detailJson?: string | Record<string, unknown>;
}

export type UsageInput = UsageMeasurement | CoreUsageQuantities;

export interface UsageRecordInput {
  eventKey: string;
  snapshot: unknown;
  usage?: UsageInput;
  quantity?: CoreUsageQuantities;
  callCount?: number;
  category?: CoreUsageCategory;
  detail?: Record<string, unknown>;
  projectId?: string | null;
  refType?: string;
  refId?: string;
  createdAt?: string;
  actorUserId?: string;
  executionAttemptId?: string | null;
}

export interface UsageOperationResult {
  ok: boolean;
  inserted?: boolean;
  changed?: boolean;
  status?: UsageCallStatus | null;
  reason?: 'schema_unavailable' | 'invalid_snapshot' | 'invalid_usage' | 'not_found' | 'write_failed';
  error?: string;
}

export interface UsageDrainResult {
  ok: boolean;
  recorded: number;
  uncertain: number;
  failed: number;
  reason?: 'schema_unavailable' | 'write_failed';
}

export interface UsageRecoveryResult {
  ok: boolean;
  uncertain: number;
  reason?: 'schema_unavailable' | 'write_failed';
}

export interface UsageReconcileResult {
  ok: boolean;
  /** Number of started calls recovered from another process. */
  recovered: number;
  /** Number of billable call events drained in this pass. */
  drained: number;
  /** Total newly inserted ledger rows from draining, task replay and backfill. */
  recorded: number;
  /** Number of successful task rows whose snapshots could not be trusted. */
  invalidSnapshots: number;
  /** Number of call-event/task writes that failed and remain retryable. */
  failed: number;
  /** Number of legacy rows considered by the one-time image backfill. */
  backfillCandidates: number;
  /** Number of legacy rows inserted during this pass. */
  backfilled: number;
  /** Whether the legacy backfill marker was already present after this pass. */
  backfillMarkerPresent: boolean;
  /** Whether this pass inserted the legacy backfill marker. */
  backfillMarkerWritten: boolean;
  /** Uncertain call events after recovery and drain. */
  uncertain: number;
  reason?: 'schema_unavailable' | 'write_failed';
}

interface NormalizedMeasurement {
  quantity: CoreUsageQuantities;
  callCount: number;
  category?: CoreUsageCategory;
  detail: Record<string, unknown>;
}

interface UsageCallRow {
  eventKey: string;
  status: UsageCallStatus;
  snapshotJson: string;
  usageJson: string;
  projectId: string | null;
  refType: string;
  refId: string;
  actorUserId: string;
  executionAttemptId: string | null;
}

interface ReconcileImageJobRow {
  id: string;
  projectId: string | null;
  attempt: number | null;
  finishedAt: string | null;
  startedAt: string | null;
  usageSnapshotJson: string | null;
}

interface ReconcileVideoJobRow {
  id: string;
  projectId: string | null;
  durationSec: number | null;
  finishedAt: string | null;
  startedAt: string | null;
  usageSnapshotJson: string | null;
}

interface LegacyImageBackfillRow {
  id: string;
  projectId: string | null;
  attempt: number | null;
  estimatedCost: number;
  providerName: string;
  model: string;
  finishedAt: string | null;
  startedAt: string | null;
}

interface LegacyVideoBackfillRow {
  id: string;
  projectId: string | null;
  durationSec: number | null;
  providerId: string;
  providerName: string;
  model: string;
  finishedAt: string | null;
  startedAt: string | null;
}

const COMPONENT_QUANTITY_NAMES: Readonly<Record<string, readonly string[]>> = {
  image: ['image', 'images'],
  request: ['request', 'requests'],
  second: ['second', 'seconds', 'durationSec', 'durationSeconds'],
  input_second: ['input_second', 'inputVideoDurationSec'],
  output_second: ['output_second', 'outputVideoDurationSec'],
  input_token: ['input_token', 'inputTokens', 'uncachedInputTokens'],
  output_token: ['output_token', 'outputTokens', 'completionTokens'],
  cached_input_token: ['cached_input_token', 'cachedInputTokens', 'cachedReadTokens', 'cachedTokens'],
  character: ['character', 'characters', 'unicodeCharacters'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asSafeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function asCallCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 1;
}

function safeJson(value: unknown): string | null {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : serialized;
  } catch {
    return null;
  }
}

function safeJsonObject(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function schemaAvailable(db: Database.Database): boolean {
  try {
    const readiness = getUsageSchemaReadiness(db);
    if (!readiness.available) {
      console.error('[usage-ledger] unavailable; usage accounting skipped');
      return false;
    }
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('usage_ledger', 'usage_call_events')
    `).all() as Array<{ name: string }>;
    const names = new Set(tables.map((row) => row.name));
    if (!names.has('usage_ledger') || !names.has('usage_call_events')) {
      console.error('[usage-ledger] tables missing; usage accounting skipped');
      return false;
    }
    return true;
  } catch {
    console.error('[usage-ledger] unavailable; usage accounting skipped');
    return false;
  }
}

function isMeasurement(value: unknown): value is UsageMeasurement {
  return isRecord(value)
    && ('quantity' in value || 'quantities' in value || 'callCount' in value || 'category' in value || 'detail' in value || 'detailJson' in value);
}

function normalizeMeasurement(input: UsageInput | undefined, fallback: Pick<UsageRecordInput, 'quantity' | 'callCount' | 'category' | 'detail'> = {}): NormalizedMeasurement {
  const measurement = isMeasurement(input) ? input : undefined;
  const quantity = measurement?.quantity ?? measurement?.quantities ?? (!measurement && input !== undefined ? input : undefined) ?? fallback.quantity ?? 0;
  let detail: Record<string, unknown> = fallback.detail ?? {};
  if (measurement?.detail) detail = measurement.detail;
  else if (measurement?.detailJson) detail = safeJsonObject(measurement.detailJson);
  return {
    quantity: quantity as CoreUsageQuantities,
    callCount: asCallCount(measurement?.callCount ?? fallback.callCount),
    category: measurement?.category ?? fallback.category,
    detail,
  };
}

function quantityForComponent(quantity: CoreUsageQuantities, component: CoreUsagePriceComponentV1, index: number): number {
  if (typeof quantity === 'number') return index === 0 ? asSafeNumber(quantity) : 0;
  if (Array.isArray(quantity)) return asSafeNumber(quantity[index]);
  if (!isRecord(quantity)) return 0;
  for (const name of COMPONENT_QUANTITY_NAMES[component.key] ?? []) {
    if (name in quantity) return asSafeNumber(quantity[name]);
  }
  return 0;
}

function usageLedgerFields(
  eventKey: string,
  parsed: ParsedSnapshot,
  measurement: NormalizedMeasurement,
  input: Pick<UsageRecordInput, 'projectId' | 'refType' | 'refId' | 'createdAt' | 'actorUserId' | 'executionAttemptId'>,
): {
  id: string;
  eventKey: string;
  coreModelKey: string;
  category: CoreUsageCategory;
  providerId: string;
  providerName: string;
  model: string;
  pricingVersion: string;
  callCount: number;
  quantity: number;
  unit: string;
  priceScale: number;
  unitPriceMicros: number;
  costMicros: number;
  detailJson: string;
  projectId: string | null;
  refType: string;
  refId: string;
  createdAt: string;
  actorUserId: string;
  executionAttemptId: string | null;
} {
  const { snapshot: usageSnapshot, category: snapshotCategory } = parsed;
  const components = usageSnapshot.priceComponents;
  const componentDetails = components.map((component, index) => {
    const quantity = component.key === 'request' ? measurement.callCount : quantityForComponent(measurement.quantity, component, index);
    const componentCost = calculateUsageCostMicros([component], quantity);
    return {
      key: component.key,
      unit: component.unit,
      quantity,
      unitPriceMicros: component.unitPriceMicros,
      priceScale: component.priceScale,
      componentCostMicros: componentCost,
    };
  });
  const quantity = componentDetails.reduce((sum, component) => sum + component.quantity, 0);
  const costMicros = componentDetails.reduce((sum, component) => sum + component.componentCostMicros, 0);
  const hasMultipleComponents = components.length > 1;
  const detailJson = JSON.stringify({
    ...measurement.detail,
    priceComponents: componentDetails,
  });
  return {
    id: randomUUID(),
    eventKey,
    coreModelKey: usageSnapshot.coreModelKey,
    category: measurement.category ?? snapshotCategory,
    providerId: usageSnapshot.provider.providerId,
    providerName: usageSnapshot.provider.providerName,
    model: usageSnapshot.provider.requestModel,
    pricingVersion: usageSnapshot.pricingVersion,
    callCount: measurement.callCount,
    quantity,
    unit: components[0].unit,
    priceScale: hasMultipleComponents ? 1 : components[0].priceScale,
    unitPriceMicros: hasMultipleComponents ? 0 : components[0].unitPriceMicros,
    costMicros,
    detailJson,
    projectId: input.projectId ?? usageSnapshot.projectId ?? null,
    refType: input.refType ?? usageSnapshot.refType,
    refId: input.refId ?? usageSnapshot.refId,
    createdAt: input.createdAt ?? new Date().toISOString(),
    actorUserId: input.actorUserId ?? optionalAccessContext()?.actor.userId ?? '',
    executionAttemptId: input.executionAttemptId ?? (input.actorUserId === undefined ? currentExecutionAttemptId() : null),
  };
}

function insertLedgerRow(db: Database.Database, fields: ReturnType<typeof usageLedgerFields>): boolean {
  const result = db.prepare(`
    INSERT OR IGNORE INTO usage_ledger
      (id, eventKey, coreModelKey, category, providerId, providerName, model, pricingVersion,
       callCount, quantity, unit, priceScale, unitPriceMicros, costMicros, detailJson,
       projectId, refType, refId, createdAt, actorUserId, executionAttemptId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    fields.id,
    fields.eventKey,
    fields.coreModelKey,
    fields.category,
    fields.providerId,
    fields.providerName,
    fields.model,
    fields.pricingVersion,
    fields.callCount,
    fields.quantity,
    fields.unit,
    fields.priceScale,
    fields.unitPriceMicros,
    fields.costMicros,
    fields.detailJson,
    fields.projectId,
    fields.refType,
    fields.refId,
    fields.createdAt,
    fields.actorUserId,
    fields.executionAttemptId,
  );
  return result.changes === 1;
}

function snapshotFailureResult(error: string): UsageOperationResult {
  return { ok: false, reason: 'invalid_snapshot', error };
}

/** Write one immutable billable row. Repeating an eventKey is a no-op. */
export function recordUsage(db: Database.Database, input: UsageRecordInput): UsageOperationResult {
  if (!schemaAvailable(db)) return { ok: false, reason: 'schema_unavailable' };
  const parsed = parseUsageSnapshot(input.snapshot);
  if (!parsed.ok) return snapshotFailureResult(parsed.error);
  const measurement = normalizeMeasurement(input.usage, input);
  const fields = usageLedgerFields(input.eventKey, parsed.parsed, measurement, input);
  try {
    const inserted = insertLedgerRow(db, fields);
    return { ok: true, inserted };
  } catch {
    console.error('[usage-ledger] write failed; usage accounting skipped');
    return { ok: false, reason: 'write_failed' };
  }
}

function snapshotField(value: unknown, field: string): string {
  return isRecord(value) && typeof value[field] === 'string' ? value[field] as string : '';
}

export interface BeginUsageCallInput {
  eventKey: string;
  snapshot: unknown;
  projectId?: string | null;
  refType?: string;
  refId?: string;
  ownerInstanceId?: string;
  executionAttemptId?: string | null;
}

/** Persist the price snapshot before a real upstream call starts. */
export function beginUsageCall(db: Database.Database, input: BeginUsageCallInput): UsageOperationResult {
  if (!schemaAvailable(db)) return { ok: false, reason: 'schema_unavailable' };
  const snapshotJson = safeJson(input.snapshot) ?? '';
  const projectId = input.projectId ?? (snapshotField(input.snapshot, 'projectId') || null);
  const refType = input.refType ?? snapshotField(input.snapshot, 'refType');
  const refId = input.refId ?? snapshotField(input.snapshot, 'refId');
  const now = new Date().toISOString();
  try {
    const result = db.prepare(`
      INSERT OR IGNORE INTO usage_call_events
        (eventKey, status, ownerInstanceId, snapshotJson, usageJson, projectId, refType, refId, createdAt, updatedAt, actorUserId, executionAttemptId)
      VALUES (?, 'started', ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.eventKey,
      input.ownerInstanceId || usageOwner.exclusive || USAGE_INSTANCE_ID,
      snapshotJson,
      projectId,
      refType,
      refId,
      now,
      now,
      optionalAccessContext()?.actor.userId ?? '',
      input.executionAttemptId ?? currentExecutionAttemptId(),
    );
    const existing = db.prepare(`SELECT status FROM usage_call_events WHERE eventKey = ?`).get(input.eventKey) as { status?: UsageCallStatus } | undefined;
    return {
      ok: true,
      inserted: result.changes === 1,
      status: existing?.status ?? null,
    };
  } catch {
    console.error('[usage-ledger] write failed; usage accounting skipped');
    return { ok: false, reason: 'write_failed' };
  }
}

/** Mark a started event billable after a successful upstream response. */
export function markUsageCallBillable(db: Database.Database, eventKey: string, usage: UsageInput): UsageOperationResult {
  if (!schemaAvailable(db)) return { ok: false, reason: 'schema_unavailable' };
  try {
    const row = db.prepare(`SELECT status FROM usage_call_events WHERE eventKey = ?`).get(eventKey) as { status?: UsageCallStatus } | undefined;
    if (!row) return { ok: false, reason: 'not_found', status: null };
    if (row.status !== 'started') return { ok: true, changed: false, status: row.status };
    const measurement = normalizeMeasurement(usage);
    const usageJson = safeJson({
      quantity: measurement.quantity,
      callCount: measurement.callCount,
      ...(measurement.category === undefined ? {} : { category: measurement.category }),
      detail: measurement.detail,
    });
    if (usageJson === null) {
      db.prepare(`UPDATE usage_call_events SET status='uncertain', errorMessage=?, updatedAt=? WHERE eventKey=? AND status='started'`)
        .run('usage quantity is not serializable', new Date().toISOString(), eventKey);
      return { ok: false, reason: 'invalid_usage', status: 'uncertain' };
    }
    const result = db.prepare(`
      UPDATE usage_call_events
      SET status = 'billable', usageJson = ?, errorMessage = NULL, updatedAt = ?
      WHERE eventKey = ? AND status = 'started'
    `).run(usageJson, new Date().toISOString(), eventKey);
    return { ok: true, changed: result.changes === 1, status: result.changes === 1 ? 'billable' : row.status };
  } catch {
    console.error('[usage-ledger] write failed; usage accounting skipped');
    return { ok: false, reason: 'write_failed' };
  }
}

export function markUsageCallUncertain(db: Database.Database, eventKey: string, error: string, expectedStatus: 'started' | 'billable'): void {
  db.prepare(`
    UPDATE usage_call_events
    SET status = 'uncertain', errorMessage = ?, updatedAt = ?
    WHERE eventKey = ? AND status = ?
  `).run(error.slice(0, 240), new Date().toISOString(), eventKey, expectedStatus);
}

function parseUsageJson(value: string): UsageMeasurement | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return null;
    return parsed as UsageMeasurement;
  } catch {
    return null;
  }
}

const CALL_EVIDENCE_COLUMNS = 'eventKey, status, snapshotJson, usageJson, projectId, refType, refId, actorUserId, executionAttemptId';

/** The personal workbench drains all available evidence. Team return paths supply one event key. */
export function drainBillableUsageCalls(db: Database.Database, eventKey?: string): UsageDrainResult {
  if (!schemaAvailable(db)) return { ok: false, recorded: 0, uncertain: 0, failed: 0, reason: 'schema_unavailable' };
  try {
    const rows = eventKey === undefined
      ? db.prepare(`
        SELECT ${CALL_EVIDENCE_COLUMNS} FROM usage_call_events
        WHERE status = 'billable' ORDER BY updatedAt, eventKey
      `).all() as UsageCallRow[]
      : db.prepare(`
        SELECT ${CALL_EVIDENCE_COLUMNS} FROM usage_call_events
        WHERE eventKey = ? AND status = 'billable'
      `).all(eventKey) as UsageCallRow[];
    return drainUsageRows(db, rows);
  } catch {
    console.error('[usage-ledger] read failed; usage accounting skipped');
    return { ok: false, recorded: 0, uncertain: 0, failed: 1, reason: 'write_failed' };
  }
}

function drainUsageRows(db: Database.Database, rows: UsageCallRow[]): UsageDrainResult {
  let recorded = 0;
  let uncertain = 0;
  let failed = 0;
  for (const row of rows) {
    const parsed = parseUsageSnapshot(row.snapshotJson);
    const usage = parseUsageJson(row.usageJson);
    if (!parsed.ok || !usage) {
      try {
        markUsageCallUncertain(db, row.eventKey, parsed.ok ? 'usage evidence is invalid' : parsed.error, 'billable');
        uncertain += 1;
      } catch {
        failed += 1;
      }
      continue;
    }
    try {
      const measurement = normalizeMeasurement(usage);
      const fields = { ...usageLedgerFields(row.eventKey, parsed.parsed, measurement, {
        projectId: row.projectId,
        refType: row.refType,
        refId: row.refId,
      }), actorUserId: row.actorUserId, executionAttemptId: row.executionAttemptId };
      db.transaction(() => {
        insertLedgerRow(db, fields);
        db.prepare(`
          UPDATE usage_call_events
          SET status = 'recorded', errorMessage = NULL, updatedAt = ?
          WHERE eventKey = ? AND status = 'billable'
        `).run(new Date().toISOString(), row.eventKey);
      })();
      recorded += 1;
    } catch {
      // Keep the evidence billable so a later reconciliation can retry a transient DB failure.
      failed += 1;
      console.error('[usage-ledger] write failed; usage accounting skipped');
    }
  }
  return { ok: failed === 0, recorded, uncertain, failed, ...(failed > 0 ? { reason: 'write_failed' as const } : {}) };
}

/** Mark calls left by another process uncertain; uncertain evidence is never charged. */
export function recoverInterruptedUsageCalls(db: Database.Database, currentOwner = USAGE_INSTANCE_ID): UsageRecoveryResult {
  if (!schemaAvailable(db)) return { ok: false, uncertain: 0, reason: 'schema_unavailable' };
  try {
    const result = db.prepare(`
      UPDATE usage_call_events
      SET status = 'uncertain', errorMessage = ?, updatedAt = ?
      WHERE status = 'started' AND ownerInstanceId <> ?
    `).run('usage call interrupted by another instance', new Date().toISOString(), currentOwner);
    return { ok: true, uncertain: result.changes };
  } catch {
    console.error('[usage-ledger] write failed; usage accounting skipped');
    return { ok: false, uncertain: 0, reason: 'write_failed' };
  }
}

function tableExists(db: Database.Database, table: string): boolean {
  try {
    return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
  } catch {
    return false;
  }
}

function requiredColumnsExist(db: Database.Database, table: string, columns: readonly string[]): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    const names = new Set(rows.map((row) => row.name));
    return columns.every((column) => names.has(column));
  } catch {
    return false;
  }
}

/** Convert SQLite's UTC datetime text to the ISO form used by new ledger rows. */
function normalizeLedgerTimestamp(value: unknown): string | null {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(raw);
  const candidate = sqliteUtc
    ? new Date(`${sqliteUtc[1]}T${sqliteUtc[2]}Z`)
    : new Date(raw);
  return Number.isNaN(candidate.valueOf()) ? null : candidate.toISOString();
}

function preferredLedgerTimestamp(finishedAt: unknown, createdAt: unknown): string {
  return normalizeLedgerTimestamp(finishedAt)
    ?? normalizeLedgerTimestamp(createdAt)
    ?? new Date().toISOString();
}

function positiveAttempt(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? Math.max(1, Math.floor(numeric)) : 1;
}

function queryReconcileImageJobs(db: Database.Database): { rows: ReconcileImageJobRow[]; failed: boolean } {
  if (!tableExists(db, 'jobs') || !requiredColumnsExist(db, 'jobs', [
    'id', 'projectId', 'attempt', 'finishedAt', 'startedAt', 'usageSnapshotJson',
  ])) {
    return { rows: [], failed: false };
  }
  try {
    const rows = db.prepare(`
      SELECT j.id, j.projectId, j.attempt, j.finishedAt, j.startedAt, j.usageSnapshotJson
      FROM jobs j
      LEFT JOIN usage_ledger l
        ON l.eventKey = 'image-job:' || j.id || ':succeeded'
      WHERE j.status = 'succeeded'
        AND j.usageSnapshotJson IS NOT NULL
        AND TRIM(j.usageSnapshotJson) <> ''
        AND l.eventKey IS NULL
      ORDER BY j.id
    `).all() as ReconcileImageJobRow[];
    return { rows, failed: false };
  } catch {
    console.error('[usage-ledger] image reconciliation scan failed; usage accounting skipped');
    return { rows: [], failed: true };
  }
}

function queryReconcileVideoJobs(db: Database.Database): { rows: ReconcileVideoJobRow[]; failed: boolean } {
  if (!tableExists(db, 'video_jobs') || !requiredColumnsExist(db, 'video_jobs', [
    'id', 'projectId', 'durationSec', 'finishedAt', 'startedAt', 'usageSnapshotJson',
  ])) {
    return { rows: [], failed: false };
  }
  try {
    const rows = db.prepare(`
      SELECT j.id, j.projectId, j.durationSec, j.finishedAt, j.startedAt, j.usageSnapshotJson
      FROM video_jobs j
      LEFT JOIN usage_ledger l
        ON l.eventKey = 'video-job:' || j.id || ':succeeded'
      WHERE j.status = 'succeeded'
        AND j.usageSnapshotJson IS NOT NULL
        AND TRIM(j.usageSnapshotJson) <> ''
        AND l.eventKey IS NULL
      ORDER BY j.id
    `).all() as ReconcileVideoJobRow[];
    return { rows, failed: false };
  } catch {
    console.error('[usage-ledger] video reconciliation scan failed; usage accounting skipped');
    return { rows: [], failed: true };
  }
}

function replayImageJob(db: Database.Database, row: ReconcileImageJobRow, teamActor?: string):
  { inserted: boolean; invalidSnapshot: boolean; failed: boolean } {
  const eventKey = `image-job:${row.id}:succeeded`;
  const parsed = parseUsageSnapshot(row.usageSnapshotJson ?? '');
  if (!parsed.ok) {
    console.warn(`[usage-ledger] image job ${row.id} usage snapshot ignored: ${parsed.error}`);
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  if (teamActor !== undefined && parsed.parsed.category !== 'image') {
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  // A successful unified channel attempt is billed as one image on the live path.
  const quantity = teamActor !== undefined && parsed.parsed.snapshot.refType === 'channel_attempt'
    ? 1
    : positiveAttempt(row.attempt);
  const result = recordUsage(db, {
    eventKey,
    snapshot: parsed.parsed.snapshot,
    usage: { quantity, callCount: quantity, detail: { source: 'reconcile', taskType: 'image-job' } },
    projectId: row.projectId,
    refType: 'job',
    refId: row.id,
    createdAt: preferredLedgerTimestamp(row.finishedAt, row.startedAt),
    ...(teamActor === undefined ? {} : { actorUserId: teamActor }),
  });
  if (!result.ok && result.reason === 'invalid_snapshot') {
    console.warn(`[usage-ledger] image job ${row.id} usage snapshot ignored: ${result.error ?? 'invalid snapshot'}`);
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  return { inserted: result.ok && result.inserted === true, invalidSnapshot: false, failed: !result.ok };
}

function replayVideoJob(db: Database.Database, row: ReconcileVideoJobRow, teamActor?: string):
  { inserted: boolean; invalidSnapshot: boolean; failed: boolean } {
  const eventKey = `video-job:${row.id}:succeeded`;
  const parsed = parseUsageSnapshot(row.usageSnapshotJson ?? '');
  if (!parsed.ok) {
    console.warn(`[usage-ledger] video job ${row.id} usage snapshot ignored: ${parsed.error}`);
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  if (teamActor !== undefined && parsed.parsed.category !== 'video') {
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  const measurement = videoJobUsageMeasurement(parsed.parsed.snapshot, row.durationSec);
  if (!measurement) return { inserted: false, invalidSnapshot: true, failed: false };
  const result = recordUsage(db, {
    eventKey,
    snapshot: parsed.parsed.snapshot,
    usage: { quantity: measurement.quantity, callCount: 1, detail: { source: 'reconcile', taskType: 'video-job', ...measurement.detail } },
    projectId: row.projectId,
    refType: 'video-job',
    refId: row.id,
    createdAt: preferredLedgerTimestamp(row.finishedAt, row.startedAt),
    ...(teamActor === undefined ? {} : { actorUserId: teamActor }),
  });
  if (!result.ok && result.reason === 'invalid_snapshot') {
    console.warn(`[usage-ledger] video job ${row.id} usage snapshot ignored: ${result.error ?? 'invalid snapshot'}`);
    return { inserted: false, invalidSnapshot: true, failed: false };
  }
  return { inserted: result.ok && result.inserted === true, invalidSnapshot: false, failed: !result.ok };
}

function queryLegacyImageBackfill(db: Database.Database): { rows: LegacyImageBackfillRow[]; failed: boolean } {
  if (
    !tableExists(db, 'providers')
    || !tableExists(db, 'jobs')
    || !requiredColumnsExist(db, 'providers', ['id', 'name', 'type', 'model'])
    || !requiredColumnsExist(db, 'jobs', ['id', 'projectId', 'providerId', 'model', 'status', 'attempt', 'estimatedCost', 'finishedAt', 'startedAt', 'usageSnapshotJson'])
  ) {
    return { rows: [], failed: false };
  }
  try {
    const rows = db.prepare(`
      SELECT j.id, j.projectId, j.attempt, j.estimatedCost, p.name AS providerName,
             j.model, j.finishedAt, j.startedAt
      FROM jobs j
      JOIN providers p ON p.id = j.providerId
      LEFT JOIN usage_ledger l
        ON l.eventKey = 'image-job:' || j.id || ':succeeded'
      WHERE p.id = 'company-gateway-image2-medium'
        AND p.type = 'gateway-task-image'
        AND p.model = 'image2-medium'
        AND j.model = 'image2-medium'
        AND j.status = 'succeeded'
        AND j.estimatedCost IS NOT NULL
        AND (j.usageSnapshotJson IS NULL OR TRIM(j.usageSnapshotJson) = '')
        AND l.eventKey IS NULL
      ORDER BY j.id
    `).all() as LegacyImageBackfillRow[];
    return { rows, failed: false };
  } catch {
    console.error('[usage-ledger] legacy image backfill scan failed; usage accounting skipped');
    return { rows: [], failed: true };
  }
}

function legacyImageLedgerFields(row: LegacyImageBackfillRow): ReturnType<typeof usageLedgerFields> {
  const callCount = positiveAttempt(row.attempt);
  return {
    id: randomUUID(),
    eventKey: `image-job:${row.id}:succeeded`,
    coreModelKey: 'company-image2-medium',
    category: 'image',
    providerId: 'company-gateway-image2-medium',
    providerName: row.providerName,
    model: row.model,
    pricingVersion: 'legacy-image-estimated-cost-v1',
    callCount,
    quantity: callCount,
    unit: 'image',
    priceScale: 1,
    unitPriceMicros: 0,
    costMicros: Math.round(row.estimatedCost * 1_000_000),
    detailJson: JSON.stringify({
      source: 'image-backfill-v1',
      estimatedCost: row.estimatedCost,
      attempt: callCount,
    }),
    projectId: row.projectId,
    refType: 'job',
    refId: row.id,
    createdAt: preferredLedgerTimestamp(row.finishedAt, row.startedAt),
    actorUserId: '',
    executionAttemptId: null,
  };
}

interface LegacyBackfillResult {
  ok: boolean;
  candidates: number;
  inserted: number;
  markerPresent: boolean;
  markerWritten: boolean;
}

function runLegacyImageBackfill(db: Database.Database): LegacyBackfillResult {
  const empty: LegacyBackfillResult = {
    ok: true, candidates: 0, inserted: 0, markerPresent: false, markerWritten: false,
  };
  if (!tableExists(db, 'usage_backfill_state')) return { ...empty, ok: false };
  try {
    const marker = db.prepare(`SELECT 1 AS present FROM usage_backfill_state WHERE marker = ?`).get('image-backfill-v1') as { present?: number } | undefined;
    if (marker?.present === 1) return { ...empty, markerPresent: true };
  } catch {
    console.error('[usage-ledger] legacy image backfill marker read failed; usage accounting skipped');
    return { ...empty, ok: false };
  }

  const query = queryLegacyImageBackfill(db);
  if (query.failed) return { ...empty, ok: false };
  const candidates = query.rows.length;
  try {
    let inserted = 0;
    db.transaction(() => {
      for (const row of query.rows) {
        if (!Number.isFinite(row.estimatedCost)) {
          throw new Error(`legacy image job ${row.id} has an invalid estimated cost`);
        }
        if (insertLedgerRow(db, legacyImageLedgerFields(row))) inserted += 1;
      }
      db.prepare(`
        INSERT OR IGNORE INTO usage_backfill_state (marker, completedAt)
        VALUES (?, ?)
      `).run('image-backfill-v1', new Date().toISOString());
    })();
    return { ok: true, candidates, inserted, markerPresent: true, markerWritten: true };
  } catch {
    console.error('[usage-ledger] legacy image backfill failed; usage accounting skipped');
    return { ok: false, candidates, inserted: 0, markerPresent: false, markerWritten: false };
  }
}

const LEGACY_VIDEO_BACKFILL_MODELS = {
  'kling-3.0': { coreModelKey: 'company-kling-3-0', pricing: CORE_USAGE_PRICING.kling },
  'qiniuyun/kling-3.0': { coreModelKey: 'company-qiniuyun-kling-3-0', pricing: CORE_USAGE_PRICING.qiniuyunKling },
  'doubao-seedance-2-0-fast-260128': { coreModelKey: 'company-seedance-fast', pricing: CORE_USAGE_PRICING.seedance },
  'doubao-seedance-2-5-260628': { coreModelKey: 'company-seedance-2-5', pricing: CORE_USAGE_PRICING.seedance25 },
} as const;

/**
 * 一次性视频回填：身份门禁放宽前，走公司网关但 providerId 非 canonical 的
 * 存量成功任务没有冻结快照；2026-09-10 接入的七牛可灵 qiniuyun/kling-3.0 当时
 * 未注册计价计划，同样没有快照（回填范围因此从 v1 升到 v2 重扫，已入账任务靠
 * eventKey 去重，幂等）。video_jobs 没有 estimatedCost 列，金额按固定价
 * durationSec ÷ 5 × 单价 线性折算，与实时记账的计价规则一致。
 */
function queryLegacyVideoBackfill(db: Database.Database): { rows: LegacyVideoBackfillRow[]; failed: boolean } {
  if (
    !tableExists(db, 'video_providers')
    || !tableExists(db, 'video_jobs')
    || !requiredColumnsExist(db, 'video_providers', ['id', 'name', 'type', 'defaultModel', 'baseUrl'])
    || !requiredColumnsExist(db, 'video_jobs', ['id', 'projectId', 'providerId', 'model', 'status', 'durationSec', 'finishedAt', 'startedAt', 'usageSnapshotJson'])
  ) {
    return { rows: [], failed: false };
  }
  try {
    const rows = db.prepare(`
      SELECT j.id, j.projectId, j.durationSec, p.id AS providerId, p.name AS providerName,
             j.model, j.finishedAt, j.startedAt
      FROM video_jobs j
      JOIN video_providers p ON p.id = j.providerId
      LEFT JOIN usage_ledger l
        ON l.eventKey = 'video-job:' || j.id || ':succeeded'
      WHERE p.type = 'openai-video'
        AND p.defaultModel = j.model
        AND j.model IN ('kling-3.0', 'qiniuyun/kling-3.0', 'doubao-seedance-2-0-fast-260128', 'doubao-seedance-2-5-260628')
        AND (
          p.id IN ('company-kling-3-0', 'company-qiniuyun-kling-3-0', 'company-seedance-2-0-fast', 'company-seedance-2-5')
          OR p.baseUrl LIKE 'http://127.0.0.1%'
          OR p.baseUrl LIKE 'https://127.0.0.1%'
          OR p.baseUrl LIKE 'http://localhost%'
          OR p.baseUrl LIKE 'https://localhost%'
          OR p.baseUrl LIKE 'http://[::1]%'
          OR p.baseUrl LIKE 'https://[::1]%'
        )
        AND j.status = 'succeeded'
        AND j.durationSec IS NOT NULL
        AND (j.usageSnapshotJson IS NULL OR TRIM(j.usageSnapshotJson) = '')
        AND l.eventKey IS NULL
      ORDER BY j.id
    `).all() as LegacyVideoBackfillRow[];
    return { rows, failed: false };
  } catch {
    console.error('[usage-ledger] legacy video backfill scan failed; usage accounting skipped');
    return { rows: [], failed: true };
  }
}

function legacyVideoLedgerFields(row: LegacyVideoBackfillRow): ReturnType<typeof usageLedgerFields> | null {
  const model = asNonEmptyString(row.model);
  const config = model
    ? LEGACY_VIDEO_BACKFILL_MODELS[model as keyof typeof LEGACY_VIDEO_BACKFILL_MODELS]
    : undefined;
  if (!config) return null;
  const durationSec = typeof row.durationSec === 'number' && Number.isFinite(row.durationSec)
    ? Math.max(0, row.durationSec)
    : 0;
  const component: CoreUsagePriceComponentV1 = {
    key: 'second',
    unit: 'second',
    unitPriceMicros: config.pricing.unitPriceMicros,
    priceScale: config.pricing.priceScale,
  };
  return {
    id: randomUUID(),
    eventKey: `video-job:${row.id}:succeeded`,
    coreModelKey: config.coreModelKey,
    category: 'video',
    providerId: row.providerId,
    providerName: row.providerName,
    model: row.model,
    pricingVersion: CORE_USAGE_PRICING_VERSION,
    callCount: 1,
    quantity: durationSec,
    unit: 'second',
    priceScale: config.pricing.priceScale,
    unitPriceMicros: config.pricing.unitPriceMicros,
    costMicros: calculateComponentCostMicros(durationSec, component),
    detailJson: JSON.stringify({ source: 'video-backfill-v2', durationSec }),
    projectId: row.projectId,
    refType: 'video-job',
    refId: row.id,
    createdAt: preferredLedgerTimestamp(row.finishedAt, row.startedAt),
    actorUserId: '',
    executionAttemptId: null,
  };
}

function runLegacyVideoBackfill(db: Database.Database): LegacyBackfillResult {
  const empty: LegacyBackfillResult = {
    ok: true, candidates: 0, inserted: 0, markerPresent: false, markerWritten: false,
  };
  if (!tableExists(db, 'usage_backfill_state')) return { ...empty, ok: false };
  try {
    const marker = db.prepare(`SELECT 1 AS present FROM usage_backfill_state WHERE marker = ?`).get('video-backfill-v2') as { present?: number } | undefined;
    if (marker?.present === 1) return { ...empty, markerPresent: true };
  } catch {
    console.error('[usage-ledger] legacy video backfill marker read failed; usage accounting skipped');
    return { ...empty, ok: false };
  }

  const query = queryLegacyVideoBackfill(db);
  if (query.failed) return { ...empty, ok: false };
  const candidates = query.rows.length;
  try {
    let inserted = 0;
    db.transaction(() => {
      for (const row of query.rows) {
        const fields = legacyVideoLedgerFields(row);
        if (fields && insertLedgerRow(db, fields)) inserted += 1;
      }
      db.prepare(`
        INSERT OR IGNORE INTO usage_backfill_state (marker, completedAt)
        VALUES (?, ?)
      `).run('video-backfill-v2', new Date().toISOString());
    })();
    return { ok: true, candidates, inserted, markerPresent: true, markerWritten: true };
  } catch {
    console.error('[usage-ledger] legacy video backfill failed; usage accounting skipped');
    return { ok: false, candidates, inserted: 0, markerPresent: false, markerWritten: false };
  }
}

/** Missing successful tasks are estimated with the newly supplied prices.
 * Never overwrite a frozen snapshot or a ledger row; event keys make repeats safe.
 * Scan on reconciliation so tasks still running during the upgrade are included later.
 */
function backfillNewBillingModels(db: Database.Database): { ok: boolean; inserted: number } {
  let inserted = 0;
  try {
    db.transaction(() => {
      for (const kind of ['image', 'video'] as const) {
        const table = kind === 'image' ? 'jobs' : 'video_jobs';
        const providerTable = kind === 'image' ? 'providers' : 'video_providers';
        const modelColumn = kind === 'image' ? 'model' : 'defaultModel';
        const quantityColumn = kind === 'image' ? 'attempt' : 'durationSec';
        if (!tableExists(db, table) || !tableExists(db, providerTable)
          || !requiredColumnsExist(db, table, ['usageSnapshotJson', quantityColumn])
          || !requiredColumnsExist(db, providerTable, [modelColumn])) continue;
        const entries = BILLING_MODEL_PRICES.filter((entry) => entry.category === kind);
        const baseUrl = requiredColumnsExist(db, providerTable, ['baseUrl']) ? 'p.baseUrl' : "''";
        const rows = db.prepare(`
          SELECT j.id, j.projectId, j.model, j.${quantityColumn} AS quantity,
                 j.finishedAt, j.startedAt, p.id AS providerId, p.name AS providerName,
                 p.type AS providerType, p.${modelColumn} AS configuredModel, ${baseUrl} AS baseUrl
          FROM ${table} j JOIN ${providerTable} p ON p.id = j.providerId
          LEFT JOIN usage_ledger l ON l.eventKey = ? || j.id || ':succeeded'
          WHERE j.status = 'succeeded' AND j.model IN (${entries.map(() => '?').join(',')})
            AND (j.usageSnapshotJson IS NULL OR TRIM(j.usageSnapshotJson) = '')
            AND l.eventKey IS NULL
        `).all(`${kind}-job:`, ...entries.map((entry) => entry.model)) as Array<{
          id: string; projectId: string | null; model: string; quantity: number | null;
          finishedAt: string | null; startedAt: string | null; providerId: string;
          providerName: string; providerType: string; configuredModel: string; baseUrl: string;
        }>;
        for (const row of rows) {
          const provider: CoreUsageSnapshotV1['provider'] = { providerTable, providerId: row.providerId, providerName: row.providerName,
            providerType: row.providerType, configuredModel: row.configuredModel,
            requestModel: row.model, baseUrl: row.baseUrl };
          const qiniuUsage = kind === 'video' && row.model === QINIU_KLING_4_MODEL
            ? readQiniuKling4JobUsage(db, row.id) : undefined;
          if (qiniuUsage === null) continue;
          const plan = resolveCoreUsagePlan(provider, qiniuUsage);
          if (!plan) continue;
          if (kind === 'video' && (!Number.isFinite(row.quantity) || Number(row.quantity) <= 0)) continue;
          const quantity = qiniuUsage?.estimatedBillingSeconds
            ?? (kind === 'image' ? positiveAttempt(row.quantity) : Number(row.quantity));
          const createdAt = preferredLedgerTimestamp(row.finishedAt, row.startedAt);
          const snapshot = createCoreUsageSnapshot(provider, plan, { startedAt: createdAt,
            estimatedBillingSeconds: qiniuUsage?.estimatedBillingSeconds,
            projectId: row.projectId ?? undefined, refType: kind === 'image' ? 'job' : 'video-job', refId: row.id });
          const result = recordUsage(db, { eventKey: `${kind}-job:${row.id}:succeeded`, snapshot,
            usage: { quantity, callCount: kind === 'image' ? quantity : 1,
              detail: { source: 'billing-model-backfill-2026-09-30', estimated: true } }, createdAt });
          if (!result.ok) throw new Error('billing backfill write failed');
          if (result.inserted) inserted += 1;
        }
      }
    })();
    return { ok: true, inserted };
  } catch {
    console.error('[usage-ledger] billing model backfill failed; retry on reconciliation');
    return { ok: false, inserted: 0 };
  }
}

/** Preserve estimates for legacy tasks with neither a frozen snapshot nor an entry. */
export function backfillLegacyUsage(db: Database.Database) {
  if (!schemaAvailable(db)) return { ok: false, reason: 'schema_unavailable' as const };
  const image = runLegacyImageBackfill(db);
  const video = runLegacyVideoBackfill(db);
  const billing = backfillNewBillingModels(db);
  return image.ok && video.ok && billing.ok ? { ok: true } : { ok: false, reason: 'write_failed' as const };
}

/**
 * Recover abandoned call evidence, drain billable calls, replay successful
 * async jobs from their frozen snapshots, and perform the one-time legacy
 * image and video migrations. Every step is best-effort and never throws
 * into startup.
 */
export function reconcileUsageLedger(db: Database.Database, currentOwner = USAGE_INSTANCE_ID): UsageReconcileResult {
  const empty: UsageReconcileResult = {
    ok: false,
    recovered: 0,
    drained: 0,
    recorded: 0,
    invalidSnapshots: 0,
    failed: 0,
    backfillCandidates: 0,
    backfilled: 0,
    backfillMarkerPresent: false,
    backfillMarkerWritten: false,
    uncertain: 0,
  };
  if (!schemaAvailable(db)) return { ...empty, reason: 'schema_unavailable' };

  let failed = 0;
  const recoveredResult = recoverInterruptedUsageCalls(db, currentOwner);
  if (!recoveredResult.ok) failed += 1;

  const drainedResult = drainBillableUsageCalls(db);
  if (!drainedResult.ok) failed += 1;

  let recorded = drainedResult.recorded;
  let invalidSnapshots = 0;
  const imageScan = queryReconcileImageJobs(db);
  if (imageScan.failed) failed += 1;
  for (const row of imageScan.rows) {
    const replay = replayImageJob(db, row);
    if (replay.inserted) recorded += 1;
    if (replay.invalidSnapshot) invalidSnapshots += 1;
    if (replay.failed) failed += 1;
  }

  const videoScan = queryReconcileVideoJobs(db);
  if (videoScan.failed) failed += 1;
  for (const row of videoScan.rows) {
    const replay = replayVideoJob(db, row);
    if (replay.inserted) recorded += 1;
    if (replay.invalidSnapshot) invalidSnapshots += 1;
    if (replay.failed) failed += 1;
  }

  const backfill = runLegacyImageBackfill(db);
  if (!backfill.ok) failed += 1;
  recorded += backfill.inserted;

  const videoBackfill = runLegacyVideoBackfill(db);
  if (!videoBackfill.ok) failed += 1;
  recorded += videoBackfill.inserted;
  const billingBackfill = backfillNewBillingModels(db);
  recorded += billingBackfill.inserted;
  if (!billingBackfill.ok) failed += 1;
  const uncertain = recoveredResult.uncertain + drainedResult.uncertain;
  return {
    ok: failed === 0,
    recovered: recoveredResult.uncertain,
    drained: drainedResult.recorded,
    recorded,
    invalidSnapshots,
    failed,
    backfillCandidates: backfill.candidates,
    backfilled: backfill.inserted,
    backfillMarkerPresent: backfill.markerPresent,
    backfillMarkerWritten: backfill.markerWritten,
    uncertain,
    ...(failed > 0 ? { reason: 'write_failed' as const } : {}),
  };
}

// Bound the raw primary-key traversal as well as the work on eligible rows.
// In particular, a sparse backlog must not force a single filtered scan over all history.
const TEAM_SCAN_BATCH = 32;
// Allow admitted reads and filesystem stream callbacks to complete between write batches.
const TEAM_SCAN_PAUSE_MS = 15;

async function visitUsageWindows<Row extends { scanRowId: number }>(
  db: Database.Database,
  table: 'usage_call_events' | 'jobs' | 'video_jobs',
  columns: string,
  signal: AbortSignal,
  visit: (rows: Row[]) => void,
): Promise<void> {
  const lastRowId = db.prepare(`SELECT MAX(rowid) FROM ${table}`).pluck().get() as number | null;
  if (lastRowId === null) return;
  const scan = db.prepare(`
    SELECT rowid AS scanRowId, ${columns}
    FROM ${table} NOT INDEXED
    WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
  `);
  let cursor = 0;
  while (!signal.aborted && cursor < lastRowId) {
    try {
      await wait(TEAM_SCAN_PAUSE_MS, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    const rows = scan.all(cursor, lastRowId, TEAM_SCAN_BATCH) as Row[];
    if (rows.length === 0) return;
    visit(rows);
    cursor = rows[rows.length - 1].scanRowId;
  }
}

/**
 * While team production is live, only replay persisted billing evidence.
 * Started calls are owned by production and are never changed by a sweep.
 */
export async function replayTeamUsageEvidence(db: Database.Database, signal: AbortSignal): Promise<UsageDrainResult> {
  const counts = { recorded: 0, uncertain: 0, failed: 0 };
  if (!schemaAvailable(db)) return { ok: false, ...counts, reason: 'schema_unavailable' };
  try {
    await visitUsageWindows<UsageCallRow & { scanRowId: number }>(db, 'usage_call_events', `
      eventKey, status, projectId, refType, refId, actorUserId, executionAttemptId,
      CASE WHEN status = 'billable' THEN snapshotJson END AS snapshotJson,
      CASE WHEN status = 'billable' THEN usageJson END AS usageJson
    `, signal, (rows) => {
      const billable = rows.filter((row) => row.status === 'billable');
      if (billable.length === 0) return;
      const batch = db.transaction(() => drainUsageRows(db, billable))();
      counts.recorded += batch.recorded;
      counts.uncertain += batch.uncertain;
      counts.failed += batch.failed;
    });

    if (!signal.aborted) {
      const taskActor = db.prepare('SELECT actorUserId FROM team_task_principals WHERE module = ? AND taskId = ?').pluck();
      for (const kind of ['image', 'video'] as const) {
        if (signal.aborted) break;
        const table = kind === 'image' ? 'jobs' : 'video_jobs';
        const quantityColumn = kind === 'image' ? 'attempt' : 'durationSec';
        const outputColumn = kind === 'image' ? 'outputImageId' : 'localVideoPath';
        const lateSuccess = requiredColumnsExist(db, table, ['unifiedModel', 'cancelRequestedAt', 'providerStatus', outputColumn])
          ? `(status = 'canceled' AND unifiedModel IS NOT NULL AND cancelRequestedAt IS NOT NULL
              AND providerStatus = 'succeeded' AND finishedAt IS NOT NULL AND COALESCE(${outputColumn}, '') <> '')`
          : '0';
        type JobRow = ReconcileImageJobRow & ReconcileVideoJobRow & { scanRowId: number };
        await visitUsageWindows<JobRow>(db, table, `
          id, projectId, ${quantityColumn}, finishedAt, startedAt,
          CASE WHEN (status = 'succeeded' OR ${lateSuccess}) AND NOT EXISTS (
            SELECT 1 FROM usage_ledger WHERE eventKey = '${kind}-job:' || ${table}.id || ':succeeded'
          ) THEN usageSnapshotJson END AS usageSnapshotJson
        `, signal, (rows) => {
          const candidates = rows.filter((row) => row.usageSnapshotJson?.trim());
          if (candidates.length === 0) return;
          db.transaction(() => {
            for (const row of candidates) {
              // Without an accepted principal, usage queries fall back to the project scope.
              const actor = taskActor.get(kind, row.id) as string | undefined ?? '';
              const replay = kind === 'image' ? replayImageJob(db, row, actor) : replayVideoJob(db, row, actor);
              if (replay.inserted) counts.recorded += 1;
              if (replay.failed) counts.failed += 1;
            }
          })();
        });
      }
    }
  } catch {
    counts.failed += 1;
    console.error('[usage-ledger] team evidence replay failed; retry on the next sweep');
  }
  return { ok: counts.failed === 0, ...counts, ...(counts.failed > 0 ? { reason: 'write_failed' as const } : {}) };
}
