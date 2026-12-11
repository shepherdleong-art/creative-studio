import type Database from 'better-sqlite3';
import {
  ensureVersionedSchemaReady,
  type VersionedSchemaMigration,
  type VersionedSchemaReadiness,
  type VersionedSchemaFailureCode,
} from '../../schema-upgrade/versioned.ts';
import type { SchemaUpgradeDiskSpaceProbe } from '../../schema-upgrade/backup.ts';
import type { ExecutionInstanceIdentity } from './contracts.ts';
import {
  TEAM_READ_CACHE_VERSION_SCHEMA_SQL,
  installTeamReadCacheTriggers,
} from '../../team-service/read-cache-triggers.ts';

export const EXECUTION_MIGRATIONS: ReadonlyArray<VersionedSchemaMigration> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS execution_instances (
        instanceId TEXT PRIMARY KEY,
        fence INTEGER NOT NULL UNIQUE CHECK(fence > 0),
        deploymentId TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        stoppedAt TEXT
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE execution_operations (
        id TEXT PRIMARY KEY,
        operationKey TEXT NOT NULL,
        actorId TEXT NOT NULL,
        scopeType TEXT NOT NULL,
        scopeId TEXT NOT NULL,
        module TEXT NOT NULL,
        taskId TEXT NOT NULL,
        step TEXT NOT NULL,
        inputRevision TEXT NOT NULL,
        businessAttemptId TEXT NOT NULL,
        businessAttemptNo INTEGER NOT NULL CHECK(businessAttemptNo > 0),
        inputHash TEXT NOT NULL,
        inputSnapshotJson TEXT NOT NULL,
        continuationKey TEXT NOT NULL,
        providerSnapshotJson TEXT NOT NULL,
        configVersion TEXT,
        credentialVersionRef TEXT,
        requiredPoolsJson TEXT NOT NULL,
        quoteJson TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'pending', 'deferred', 'admitted', 'maybe_sent', 'accepted',
          'reconciling', 'succeeded', 'failed', 'unknown'
        )),
        readySeq INTEGER NOT NULL UNIQUE,
        waitReason TEXT,
        waitDetail TEXT,
        currentPermitId TEXT,
        currentAttemptId TEXT,
        resultJson TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(actorId, operationKey)
      );
      CREATE INDEX idx_execution_operations_ready ON execution_operations(status, actorId, readySeq);
      CREATE INDEX idx_execution_operations_task ON execution_operations(module, taskId);

      CREATE TABLE execution_attempts (
        id TEXT PRIMARY KEY,
        operationId TEXT NOT NULL,
        permitId TEXT NOT NULL,
        actorId TEXT NOT NULL,
        businessAttemptNo INTEGER NOT NULL CHECK(businessAttemptNo > 0),
        submitRound INTEGER NOT NULL CHECK(submitRound > 0),
        transportSeq INTEGER NOT NULL CHECK(transportSeq > 0),
        requestHash TEXT,
        providerSnapshotJson TEXT NOT NULL,
        pricingSnapshotJson TEXT,
        submissionState TEXT NOT NULL CHECK(submissionState IN ('not_sent', 'maybe_sent', 'accepted', 'terminal')),
        terminalState TEXT CHECK(terminalState IS NULL OR terminalState IN ('succeeded', 'failed', 'not_created')),
        instanceId TEXT NOT NULL,
        fence INTEGER NOT NULL,
        leaseOwner TEXT NOT NULL,
        leaseUntil TEXT NOT NULL,
        remoteId TEXT,
        receiptJson TEXT,
        intentJournalSeq INTEGER,
        receiptJournalSeq INTEGER,
        errorCode TEXT,
        policyVersion INTEGER NOT NULL,
        accountingPeriod TEXT NOT NULL,
        currency TEXT NOT NULL CHECK(currency = 'CNY'),
        reservedMinor INTEGER NOT NULL CHECK(reservedMinor >= 0),
        actualMinor INTEGER CHECK(actualMinor IS NULL OR actualMinor >= 0),
        costState TEXT NOT NULL CHECK(costState IN ('reserved', 'unknown', 'settled', 'released')),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(operationId, transportSeq),
        UNIQUE(permitId, transportSeq),
        FOREIGN KEY (operationId) REFERENCES execution_operations(id)
      );
      CREATE INDEX idx_execution_attempts_inflight ON execution_attempts(submissionState, operationId);
      CREATE INDEX idx_execution_attempts_permit ON execution_attempts(permitId, submissionState);

      CREATE TABLE execution_pools (
        poolKey TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('upload', 'remote', 'download', 'media')),
        capacity INTEGER NOT NULL CHECK(capacity >= 0),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        mappingSnapshotJson TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version > 0),
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE execution_actor_policies (
        actorId TEXT PRIMARY KEY,
        monthlyLimitMinor INTEGER CHECK(monthlyLimitMinor IS NULL OR monthlyLimitMinor >= 0),
        currency TEXT NOT NULL CHECK(currency = 'CNY'),
        personalConcurrency INTEGER NOT NULL CHECK(personalConcurrency >= 0),
        paused INTEGER NOT NULL CHECK(paused IN (0, 1)),
        timezone TEXT NOT NULL CHECK(timezone = 'Asia/Shanghai'),
        version INTEGER NOT NULL CHECK(version > 0),
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE execution_reservations (
        id TEXT PRIMARY KEY,
        operationId TEXT,
        permitId TEXT NOT NULL,
        attemptId TEXT,
        actorId TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('concurrency', 'cost')),
        poolKey TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('held', 'settled', 'released')),
        accountingPeriod TEXT,
        currency TEXT CHECK(currency IS NULL OR currency = 'CNY'),
        reservedMinor INTEGER CHECK(reservedMinor IS NULL OR reservedMinor >= 0),
        actualMinor INTEGER CHECK(actualMinor IS NULL OR actualMinor >= 0),
        costState TEXT CHECK(costState IS NULL OR costState IN ('reserved', 'unknown', 'settled', 'released')),
        policyVersion INTEGER,
        createdAt TEXT NOT NULL,
        settledAt TEXT,
        releasedAt TEXT,
        releaseReason TEXT
      );
      CREATE UNIQUE INDEX idx_execution_concurrency_permit_pool ON execution_reservations(permitId, poolKey)
        WHERE kind = 'concurrency';
      CREATE UNIQUE INDEX idx_execution_cost_attempt ON execution_reservations(attemptId)
        WHERE kind = 'cost' AND attemptId IS NOT NULL;
      CREATE INDEX idx_execution_reservations_held_pool ON execution_reservations(poolKey, state, kind);
      CREATE INDEX idx_execution_reservations_cost ON execution_reservations(actorId, accountingPeriod, state);

      CREATE TABLE execution_admission_state (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        nextReadySeq INTEGER NOT NULL CHECK(nextReadySeq > 0),
        cursorActorId TEXT
      );
      INSERT INTO execution_admission_state (id, nextReadySeq, cursorActorId)
      VALUES (1, 1, NULL);

      CREATE TABLE execution_reconciliation_orphans (
        attemptId TEXT PRIMARY KEY,
        operationId TEXT NOT NULL,
        permitId TEXT NOT NULL,
        actorId TEXT NOT NULL,
        evidenceJson TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('unknown', 'accepted', 'terminal')),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE execution_operations ADD COLUMN serverReleaseId TEXT;
      ALTER TABLE execution_operations ADD COLUMN clientVersion TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE execution_pool_bindings (
        bindingKey TEXT PRIMARY KEY,
        poolKey TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (poolKey) REFERENCES execution_pools(poolKey)
      );
    `,
  },
  {
    version: 5,
    // null keeps existing accounts unrestricted; [] denies every model.
    sql: `ALTER TABLE execution_actor_policies ADD COLUMN allowedModelsJson TEXT
      CHECK (allowedModelsJson IS NULL OR (json_valid(allowedModelsJson) AND json_type(allowedModelsJson) = 'array'));`,
  },
  {
    version: 6,
    // Manual team defaults do not rewrite existing actor policies. Ticket 04 owns
    // any automatic mode and the one-time migration of legacy fixed values.
    sql: `
      CREATE TABLE execution_team_concurrency_policy (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        mode TEXT NOT NULL CHECK(mode = 'manual'),
        manualDefaultConcurrency INTEGER NOT NULL CHECK(manualDefaultConcurrency >= 0),
        version INTEGER NOT NULL CHECK(version > 0),
        updatedAt TEXT NOT NULL
      );
      ALTER TABLE execution_actor_policies ADD COLUMN concurrencyMode TEXT
        CHECK(concurrencyMode IS NULL OR concurrencyMode IN ('inherit', 'fixed'));
    `,
  },
  {
    version: 7,
    // Ticket 04: extend the policy CHECK without modifying v6, migrate only
    // legacy NULL sources once, and retain the old limit for audit.
    sql: `
      CREATE TABLE execution_team_concurrency_policy_v7 (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        mode TEXT NOT NULL CHECK(mode IN ('manual', 'auto')),
        manualDefaultConcurrency INTEGER NOT NULL CHECK(manualDefaultConcurrency >= 0),
        version INTEGER NOT NULL CHECK(version > 0),
        updatedAt TEXT NOT NULL
      );
      INSERT INTO execution_team_concurrency_policy_v7
        SELECT id, mode, manualDefaultConcurrency, version, updatedAt
        FROM execution_team_concurrency_policy;
      DROP TABLE execution_team_concurrency_policy;
      ALTER TABLE execution_team_concurrency_policy_v7 RENAME TO execution_team_concurrency_policy;
      INSERT INTO execution_team_concurrency_policy (id, mode, manualDefaultConcurrency, version, updatedAt)
        SELECT 1, 'auto', 1, 1, CURRENT_TIMESTAMP
        WHERE NOT EXISTS (SELECT 1 FROM execution_team_concurrency_policy WHERE id = 1)
          AND EXISTS (SELECT 1 FROM execution_actor_policies);
      UPDATE execution_team_concurrency_policy
        SET mode = 'auto', version = version + 1, updatedAt = CURRENT_TIMESTAMP
        WHERE id = 1 AND mode = 'manual'
          AND EXISTS (SELECT 1 FROM execution_actor_policies);

      CREATE TABLE execution_actor_concurrency_migration_audit (
        actorId TEXT PRIMARY KEY,
        previousConcurrency INTEGER NOT NULL CHECK(previousConcurrency >= 0),
        previousPolicyVersion INTEGER NOT NULL CHECK(previousPolicyVersion > 0),
        migrationVersion INTEGER NOT NULL CHECK(migrationVersion = 7),
        migratedAt TEXT NOT NULL
      );
      INSERT INTO execution_actor_concurrency_migration_audit (
        actorId, previousConcurrency, previousPolicyVersion, migrationVersion, migratedAt
      )
        SELECT actorId, personalConcurrency, version, 7, CURRENT_TIMESTAMP
        FROM execution_actor_policies WHERE concurrencyMode IS NULL;
      UPDATE execution_actor_policies
        SET concurrencyMode = 'inherit', version = version + 1, updatedAt = CURRENT_TIMESTAMP
        WHERE concurrencyMode IS NULL;
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE execution_operations ADD COLUMN mediaTaskId TEXT;
      ALTER TABLE execution_operations ADD COLUMN channelKey TEXT;
      CREATE UNIQUE INDEX idx_execution_operations_media_channel
        ON execution_operations(mediaTaskId, channelKey)
        WHERE mediaTaskId IS NOT NULL;

      CREATE TABLE execution_media_tasks (
        id TEXT PRIMARY KEY,
        taskKey TEXT NOT NULL UNIQUE,
        actorId TEXT NOT NULL,
        scopeType TEXT NOT NULL,
        scopeId TEXT NOT NULL,
        module TEXT NOT NULL,
        taskId TEXT NOT NULL,
        unifiedModel TEXT NOT NULL,
        ruleVersion TEXT NOT NULL,
        inputHash TEXT NOT NULL,
        inputSnapshotJson TEXT NOT NULL,
        outputContractJson TEXT NOT NULL,
        sourceType TEXT NOT NULL,
        sourceId TEXT,
        sourceMetaJson TEXT NOT NULL,
        status TEXT NOT NULL,
        cancelRequestedAt TEXT,
        currentChannelKey TEXT,
        nextEligibleAt TEXT,
        waitReason TEXT,
        waitDetailJson TEXT,
        resultJson TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX idx_execution_media_tasks_actor ON execution_media_tasks(actorId, createdAt);
      CREATE INDEX idx_execution_media_tasks_scope ON execution_media_tasks(scopeType, scopeId, createdAt);

      CREATE TABLE execution_media_channels (
        id TEXT PRIMARY KEY,
        mediaTaskId TEXT NOT NULL,
        channelKey TEXT NOT NULL,
        providerTable TEXT NOT NULL,
        providerId TEXT NOT NULL,
        providerModel TEXT NOT NULL,
        priority INTEGER NOT NULL,
        state TEXT NOT NULL,
        executionRevision INTEGER NOT NULL,
        operationId TEXT,
        remoteId TEXT,
        evidenceJson TEXT,
        nextEligibleAt TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(mediaTaskId, channelKey),
        FOREIGN KEY (mediaTaskId) REFERENCES execution_media_tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_execution_media_channels_state ON execution_media_channels(mediaTaskId, state, priority);

      CREATE TABLE execution_media_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        imageCongestionThresholdSec INTEGER NOT NULL DEFAULT 30,
        version INTEGER NOT NULL,
        updatedAt TEXT NOT NULL
      );
      INSERT INTO execution_media_settings (id, imageCongestionThresholdSec, version, updatedAt)
      VALUES (1, 30, 1, CURRENT_TIMESTAMP);
    `,
  },
  {
    version: 9,
    sql: `
      CREATE TABLE execution_media_channel_health (
        healthKey TEXT PRIMARY KEY,
        unifiedModel TEXT NOT NULL,
        channelKey TEXT NOT NULL,
        providerId TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('healthy', 'avoided', 'recovering')),
        consecutiveFailures INTEGER NOT NULL DEFAULT 0 CHECK(consecutiveFailures >= 0),
        reasonCode TEXT,
        lastFailureAt TEXT,
        lastSuccessAt TEXT,
        avoidUntil TEXT,
        version INTEGER NOT NULL CHECK(version > 0),
        updatedAt TEXT NOT NULL,
        UNIQUE(unifiedModel, channelKey)
      );
      CREATE INDEX idx_execution_media_channel_health_state
        ON execution_media_channel_health(state, avoidUntil);

      CREATE TABLE execution_media_channel_health_events (
        id TEXT PRIMARY KEY,
        healthKey TEXT NOT NULL,
        action TEXT NOT NULL,
        actorId TEXT,
        reasonCode TEXT,
        beforeJson TEXT,
        afterJson TEXT,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX idx_execution_media_channel_health_events_key
        ON execution_media_channel_health_events(healthKey, createdAt);
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE execution_media_tasks ADD COLUMN reconcileVersion INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE execution_media_reconcile_actions (
        id TEXT PRIMARY KEY,
        mediaTaskId TEXT NOT NULL,
        channelKey TEXT,
        attemptId TEXT,
        actorUserId TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN (
          'attach_remote_id', 'confirm_not_created', 'confirm_succeeded',
          'confirm_failed', 'still_unknown'
        )),
        idempotencyKey TEXT NOT NULL,
        requestHash TEXT NOT NULL,
        evidenceSummary TEXT NOT NULL,
        beforeJson TEXT NOT NULL,
        afterJson TEXT,
        resultJson TEXT,
        status TEXT NOT NULL CHECK(status IN ('in_progress', 'completed', 'failed')),
        errorCode TEXT,
        createdAt TEXT NOT NULL,
        completedAt TEXT,
        UNIQUE(mediaTaskId, idempotencyKey)
      );
      CREATE INDEX idx_execution_media_reconcile_actions_task
        ON execution_media_reconcile_actions(mediaTaskId, createdAt DESC);
      CREATE INDEX idx_execution_media_reconcile_actions_actor
        ON execution_media_reconcile_actions(actorUserId, createdAt DESC);
    `,
  },
  {
    version: 11,
    sql: `
      ALTER TABLE execution_operations ADD COLUMN admissionPriority INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE execution_operations ADD COLUMN admissionCandidateCount INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE execution_operations ADD COLUMN admissionTraceJson TEXT;
      CREATE INDEX idx_execution_operations_admission_priority
        ON execution_operations(status, admissionPriority, readySeq);
    `,
  },

  {
    version: 12,
    sql: `
      CREATE TABLE execution_unknown_occupancy_releases (
        permitId TEXT PRIMARY KEY,
        operationId TEXT NOT NULL,
        attemptId TEXT NOT NULL,
        actorId TEXT NOT NULL,
        policyVersion TEXT NOT NULL,
        idleMs INTEGER NOT NULL CHECK(idleMs >= 60000),
        lastEvidenceAt TEXT NOT NULL,
        leaseUntil TEXT NOT NULL,
        releasedAt TEXT NOT NULL,
        instanceId TEXT NOT NULL,
        fence INTEGER NOT NULL,
        previousInstanceId TEXT NOT NULL,
        previousFence INTEGER NOT NULL,
        journalSeq INTEGER NOT NULL,
        journalHash TEXT NOT NULL,
        reservationsJson TEXT NOT NULL,
        FOREIGN KEY(operationId) REFERENCES execution_operations(id),
        FOREIGN KEY(attemptId) REFERENCES execution_attempts(id)
      );
      CREATE INDEX idx_execution_unknown_occupancy_actor
        ON execution_unknown_occupancy_releases(actorId,releasedAt);
    `,
  },
  {
    // 任务中心/运行总览的列表与聚合都按 updatedAt 倒序取有界或全量历史：
    // - `updated` 服务管理员「最近任务」的全局倒序；
    // - `activity` 以 actorId 为前缀服务员工范围，并覆盖分组/有效状态统计需要的操作列，
    //   让全历史聚合扫描小索引而不是搬运 execution_operations 里的大输入快照。
    version: 13,
    sql: `
      CREATE INDEX idx_execution_operations_updated
        ON execution_operations(updatedAt DESC, id DESC);
      CREATE INDEX idx_execution_operations_activity
        ON execution_operations(
          actorId, updatedAt DESC, id DESC, status, waitReason, module, taskId,
          step, scopeType, scopeId, readySeq, mediaTaskId
        );
    `,
  },
  {
    // 管理员读路径索引（执行域 v14，只追加不改历史条目）。
    //
    // 五张管理视图（成员与账号、团队用量、模型与名额、供应商配置、公共资源）的日常
    // 读路径此前只能沿 `permitId`/`actorId` 前缀扫全历史：
    // - 团队用量的日期范围 / 今日费用 / 明细分页 → 尝试时间索引；
    // - 员工本人与管理员按成员下钻 → 成员 + 时间复合索引；
    // - 统一制作任务的日期范围与分页 → 媒体任务时间索引；
    // - 成片成本按项目定向聚合 → 操作归属索引；
    // - 按账期批量汇总全部成员费用与模块分布 → 预留表类型 + 账期复合索引；
    // - 名额池占额 / 成员当前并发 / 活跃成员 / 待核账标记 → 三条部分索引，只触达在飞记录。
    version: 14,
    sql: `
      CREATE INDEX idx_execution_attempts_created
        ON execution_attempts(createdAt DESC, id DESC);
      CREATE INDEX idx_execution_attempts_actor_created
        ON execution_attempts(actorId, createdAt DESC, id DESC);
      CREATE INDEX idx_execution_attempts_operation
        ON execution_attempts(operationId, createdAt DESC);
      CREATE INDEX idx_execution_media_tasks_created
        ON execution_media_tasks(createdAt DESC, id DESC);
      CREATE INDEX idx_execution_operations_scope
        ON execution_operations(scopeType, scopeId);
      CREATE INDEX idx_execution_reservations_period
        ON execution_reservations(kind, accountingPeriod, state, actorId);
      -- 成员费用批量汇总的覆盖索引。**必须是部分索引**：加 WHERE kind = 'cost' 之后
      -- 并发预留（kind = 'concurrency'，accountingPeriod 为 NULL）的查询永远不会误用它，
      -- 十万条历史并发预留也不会被拉进这条读路径。
      CREATE INDEX idx_execution_reservations_member_cost
        ON execution_reservations(accountingPeriod, actorId, state, operationId, costState,
          reservedMinor, actualMinor)
        WHERE kind = 'cost';
      CREATE INDEX idx_execution_reservations_active_concurrency
        ON execution_reservations(poolKey, actorId)
        WHERE kind = 'concurrency' AND state = 'held';
      CREATE INDEX idx_execution_reservations_concurrency_operation
        ON execution_reservations(operationId)
        WHERE kind = 'concurrency' AND operationId IS NOT NULL;
      CREATE INDEX idx_execution_reservations_concurrency_attempt
        ON execution_reservations(attemptId)
        WHERE kind = 'concurrency' AND attemptId IS NOT NULL;
      CREATE INDEX idx_execution_reservations_unknown_cost
        ON execution_reservations(actorId)
        WHERE kind = 'cost' AND costState = 'unknown' AND state IN ('held', 'settled');
    `,
  },
  {
    version: 15,
    sql: `
      CREATE INDEX idx_execution_operations_pending_identity
        ON execution_operations(status, id)
        WHERE status IN ('pending', 'deferred');
      CREATE INDEX idx_execution_attempts_inflight_identity
        ON execution_attempts(submissionState, id)
        WHERE submissionState IN ('not_sent', 'maybe_sent', 'accepted');
      CREATE INDEX idx_execution_operations_standalone_scope
        ON execution_operations(scopeType, scopeId)
        WHERE mediaTaskId IS NULL;
    `,
  },
  {
    version: 16,
    sql: `
      CREATE INDEX idx_execution_cost_month_attempt
        ON execution_reservations(accountingPeriod, attemptId, actorId,
          CASE WHEN state = 'held' THEN COALESCE(reservedMinor, 0)
            WHEN state = 'settled' THEN COALESCE(actualMinor,
              CASE WHEN costState = 'unknown' THEN reservedMinor ELSE 0 END, 0)
            ELSE 0 END,
          CASE WHEN state = 'settled' AND costState = 'settled' THEN actualMinor END,
          CASE WHEN state = 'held' THEN reservedMinor END)
        WHERE kind = 'cost';
      CREATE INDEX idx_execution_attempt_id_operation ON execution_attempts(id, operationId);
      CREATE INDEX idx_execution_operation_id_module ON execution_operations(id, module);
      CREATE INDEX idx_execution_member_wait_reason ON execution_operations(actorId, updatedAt DESC, waitReason)
        WHERE status IN ('pending', 'deferred') AND waitReason IS NOT NULL;
    `,
  },
  {
    version: 17,
    // Structure only. Historical snapshots are migrated in maintenance ticket 11.
    sql: `
      CREATE TABLE execution_operation_payloads (
        contentSha256 TEXT PRIMARY KEY,
        payloadText TEXT NOT NULL,
        byteLength INTEGER NOT NULL CHECK(byteLength >= 0),
        createdAt TEXT NOT NULL
      );
      ALTER TABLE execution_operations ADD COLUMN inputSnapshotSha256 TEXT;
    `,
  },
  {
    // 执行域表已就绪后补齐团队读缓存触发器；版本表与域种子保持幂等，
    // 使单独运行执行迁移的测试/工具也不依赖 team-service 先完成迁移。
    version: 18,
    sql: TEAM_READ_CACHE_VERSION_SCHEMA_SQL,
    run: (db) => installTeamReadCacheTriggers(db),
  },
];

/** v14 新增索引的权威清单：启动结构校验与迁移回归测试共用。 */
export const EXECUTION_READ_PATH_INDEXES = [
  'idx_execution_attempts_created',
  'idx_execution_attempts_actor_created',
  'idx_execution_attempts_operation',
  'idx_execution_media_tasks_created',
  'idx_execution_operations_scope',
  'idx_execution_reservations_period',
  'idx_execution_reservations_member_cost',
  'idx_execution_reservations_active_concurrency',
  'idx_execution_reservations_concurrency_operation',
  'idx_execution_reservations_concurrency_attempt',
  'idx_execution_reservations_unknown_cost',
] as const;

export const EXECUTION_ACTIVE_READ_INDEXES = [
  'idx_execution_operations_pending_identity',
  'idx_execution_attempts_inflight_identity',
  'idx_execution_operations_standalone_scope',
] as const;

export const EXECUTION_MEMBER_READ_INDEXES = [
  'idx_execution_cost_month_attempt',
  'idx_execution_attempt_id_operation',
  'idx_execution_operation_id_module',
  'idx_execution_member_wait_reason',
] as const;

export type ExecutionSchemaReadiness = VersionedSchemaReadiness;
export type ExecutionSchemaFailureCode = VersionedSchemaFailureCode;

function validateExecutionSchema(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(execution_instances)').all() as Array<{
    name: string;
    notnull: number;
    pk: number;
  }>;
  const byName = new Map(columns.map((column) => [column.name, column]));
  if (
    byName.get('instanceId')?.pk !== 1
    || byName.get('fence')?.notnull !== 1
    || byName.get('deploymentId')?.notnull !== 1
    || byName.get('startedAt')?.notnull !== 1
  ) {
    throw new Error('execution schema 结构检查未通过');
  }
  const schemaVersion = db.prepare('SELECT MAX(version) AS version FROM execution_schema_migrations').pluck().get() as number;
  if (schemaVersion >= 2) {
    for (const table of [
      'execution_operations', 'execution_attempts', 'execution_pools',
      'execution_actor_policies', 'execution_reservations', 'execution_admission_state',
      'execution_reconciliation_orphans',
    ]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`execution 缺少 ${table} 结构`);
      }
    }
  }
  if (schemaVersion >= 4
    && !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_pool_bindings'").get()) {
    throw new Error('execution 缺少 execution_pool_bindings 结构');
  }
  if (schemaVersion >= 5 && !(db.prepare('PRAGMA table_info(execution_actor_policies)').all() as Array<{ name: string }>).some(column => column.name === 'allowedModelsJson')) {
    throw new Error('execution 缺少模型权限字段');
  }
  if (schemaVersion >= 6) {
    const actorColumns = (db.prepare('PRAGMA table_info(execution_actor_policies)').all() as Array<{ name: string }>).map(column => column.name);
    if (!actorColumns.includes('concurrencyMode')) throw new Error('execution 缺少成员并发来源字段');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_team_concurrency_policy'").get()) {
      throw new Error('execution 缺少团队手动并发策略结构');
    }
  }
  if (schemaVersion >= 7) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_actor_concurrency_migration_audit'").get()) {
      throw new Error('execution 缺少旧个人并发迁移审计');
    }
    const modeSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'execution_team_concurrency_policy'").pluck().get() as string;
    if (!modeSql.includes("'auto'")) throw new Error('execution 缺少团队自动并发模式');
    const unMigrated = db.prepare('SELECT COUNT(*) FROM execution_actor_policies WHERE concurrencyMode IS NULL').pluck().get() as number;
    if (unMigrated > 0) throw new Error('execution 旧个人固定并发尚未一次性迁移');
  }
  if (schemaVersion >= 8) {
    for (const table of ['execution_media_tasks', 'execution_media_channels', 'execution_media_settings']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`execution 缺少 ${table} 结构`);
      }
    }
    const operationColumns = (db.prepare('PRAGMA table_info(execution_operations)').all() as Array<{ name: string }>)
      .map(column => column.name);
    if (!operationColumns.includes('mediaTaskId') || !operationColumns.includes('channelKey')) {
      throw new Error('execution operation 缺少统一媒体任务关联字段');
    }
    if (!db.prepare(`SELECT 1 FROM sqlite_master
      WHERE type = 'index' AND name = 'idx_execution_operations_media_channel'`).get()) {
      throw new Error('execution operation 缺少统一媒体通道唯一索引');
    }
  }
  if (schemaVersion >= 9) {
    for (const table of [
      'execution_media_channel_health',
      'execution_media_channel_health_events',
    ]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`execution 缺少 ${table} 结构`);
      }
    }
    const stateSql = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'execution_media_channel_health'",
    ).pluck().get() as string;
    if (!stateSql.includes("'avoided'") || !stateSql.includes("'recovering'")) {
      throw new Error('execution 通道健康状态机不完整');
    }
  }
  if (schemaVersion >= 10) {
    const taskColumns = (db.prepare('PRAGMA table_info(execution_media_tasks)').all() as Array<{ name: string }>)
      .map(column => column.name);
    if (!taskColumns.includes('reconcileVersion')) {
      throw new Error('execution 统一媒体任务缺少核对版本字段');
    }
    if (!db.prepare(`SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'execution_media_reconcile_actions'`).get()) {
      throw new Error('execution 缺少统一媒体核对审计结构');
    }
  }
  if (schemaVersion >= 11) {
    const operationColumns = (db.prepare('PRAGMA table_info(execution_operations)').all() as Array<{ name: string }>)
      .map(column => column.name);
    for (const column of ['admissionPriority', 'admissionCandidateCount', 'admissionTraceJson']) {
      if (!operationColumns.includes(column)) throw new Error(`execution operation 缺少调度字段 ${column}`);
    }
  }

  if (schemaVersion >= 12) {
    const columns = new Set((db.prepare('PRAGMA table_info(execution_unknown_occupancy_releases)').all() as Array<{name:string}>).map(c=>c.name));
    for (const name of ['permitId','operationId','attemptId','actorId','policyVersion','idleMs','lastEvidenceAt','releasedAt','instanceId','fence','journalHash','reservationsJson']) {
      if (!columns.has(name)) throw new Error(`execution 缺少未知并发释放审计字段 ${name}`);
    }
  }

  if (schemaVersion >= 13) {
    for (const indexName of ['idx_execution_operations_updated', 'idx_execution_operations_activity']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)) {
        throw new Error(`execution 缺少任务查询索引 ${indexName}`);
      }
    }
  }

  if (schemaVersion >= 14) {
    for (const indexName of EXECUTION_READ_PATH_INDEXES) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)) {
        throw new Error(`execution 缺少管理读路径索引 ${indexName}`);
      }
    }
  }
  if (schemaVersion >= 15) {
    for (const indexName of EXECUTION_ACTIVE_READ_INDEXES) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)) {
        throw new Error(`execution 缺少活跃记录读取索引 ${indexName}`);
      }
    }
  }
  if (schemaVersion >= 16) {
    for (const indexName of EXECUTION_MEMBER_READ_INDEXES) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)) {
        throw new Error(`execution 缺少成员汇总索引 ${indexName}`);
      }
    }
  }
  if (schemaVersion >= 17) {
    if (!db.prepare(`SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'execution_operation_payloads'`).get()) {
      throw new Error('execution payload structure is missing');
    }
    const operationColumns = db.prepare('PRAGMA table_info(execution_operations)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const snapshotHash = operationColumns.find(column => column.name === 'inputSnapshotSha256');
    if (!snapshotHash || snapshotHash.notnull !== 0) {
      throw new Error('execution snapshot hash column is missing or not nullable');
    }
  }
}

export function ensureExecutionSchemaReady(options: {
  db: Database.Database;
  backupRoot: string;
  now?: () => Date;
  diskSpaceProbe?: SchemaUpgradeDiskSpaceProbe;
}): Promise<ExecutionSchemaReadiness> {
  return ensureVersionedSchemaReady({
    ...options,
    scope: 'execution',
    migrations: EXECUTION_MIGRATIONS,
    migrationTable: 'execution_schema_migrations',
    validate: validateExecutionSchema,
  });
}

export function registerExecutionInstance(
  db: Database.Database,
  identity: ExecutionInstanceIdentity & { deploymentId: string },
): void {
  db.prepare(`
    INSERT INTO execution_instances (instanceId, fence, deploymentId, startedAt)
    VALUES (?, ?, ?, ?)
  `).run(identity.instanceId, identity.fence, identity.deploymentId, new Date().toISOString());
}
