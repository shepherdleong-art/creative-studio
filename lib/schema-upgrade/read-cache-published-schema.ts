import type Database from 'better-sqlite3';

/**
 * Published team read-cache schema.
 *
 * Migrations must only consume these literals. Changing the live cache
 * definitions may require a new migration, but must never rewrite already
 * published migration semantics.
 */
export const TEAM_READ_CACHE_VERSION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS team_cache_versions (
    domain TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0)
  );
  INSERT OR IGNORE INTO team_cache_versions (domain, version) VALUES
    ('usage-model-options', 0),
    ('historical-model-options', 0),
    ('usage-attempt-aggregates', 0);
`;

const TEAM_USERS_TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_team_users_insert
  AFTER INSERT ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_team_users_update
  AFTER UPDATE OF "id" ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_team_users_delete
  AFTER DELETE ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_team_users_insert
  AFTER INSERT ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_team_users_update
  AFTER UPDATE OF "id" ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_team_users_delete
  AFTER DELETE ON "team_users"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
`;

export const TEAM_READ_CACHE_TEAM_SCHEMA_SQL = `${TEAM_READ_CACHE_VERSION_SCHEMA_SQL}
${TEAM_USERS_TRIGGERS_SQL}`;

const TEAM_CORE_TRIGGER_SQL = {
  jobs: `
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_jobs_insert
    AFTER INSERT ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_jobs_update
    AFTER UPDATE OF "id", "unifiedModel" ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_jobs_delete
    AFTER DELETE ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_jobs_insert
    AFTER INSERT ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_jobs_update
    AFTER UPDATE OF "id", "unifiedModel" ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_jobs_delete
    AFTER DELETE ON "jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
  `,
  video_jobs: `
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_video_jobs_insert
    AFTER INSERT ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_video_jobs_update
    AFTER UPDATE OF "id", "unifiedModel" ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_video_jobs_delete
    AFTER DELETE ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_video_jobs_insert
    AFTER INSERT ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_video_jobs_update
    AFTER UPDATE OF "id", "unifiedModel" ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_video_jobs_delete
    AFTER DELETE ON "video_jobs"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
  `,
  projects: `
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_projects_insert
    AFTER INSERT ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_projects_update
    AFTER UPDATE OF "id", "workflowType" ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_projects_delete
    AFTER DELETE ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_projects_insert
    AFTER INSERT ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_projects_update
    AFTER UPDATE OF "id", "workflowType" ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_projects_delete
    AFTER DELETE ON "projects"
    BEGIN
      INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
      ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
    END;
  `,
} as const;

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

/**
 * Core tables are owned by the core migration stream and may not exist when
 * the team schema is applied in isolation. Install their frozen triggers only
 * when present; no live cache definition participates in this decision.
 */
export function installPublishedTeamReadCacheTriggers(db: Database.Database): void {
  db.exec(TEAM_READ_CACHE_TEAM_SCHEMA_SQL);
  for (const [table, sql] of Object.entries(TEAM_CORE_TRIGGER_SQL)) {
    if (tableExists(db, table)) db.exec(sql);
  }
}

export const EXECUTION_READ_CACHE_SCHEMA_SQL = `${TEAM_READ_CACHE_VERSION_SCHEMA_SQL}
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_operations_insert
  AFTER INSERT ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_operations_update
  AFTER UPDATE OF "id", "actorId", "mediaTaskId", "scopeType", "scopeId", "module", "taskId", "quoteJson", "providerSnapshotJson" ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_operations_delete
  AFTER DELETE ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_operations_insert
  AFTER INSERT ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_operations_update
  AFTER UPDATE OF "id", "actorId", "mediaTaskId", "scopeType", "scopeId", "module", "taskId", "quoteJson", "providerSnapshotJson" ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_operations_delete
  AFTER DELETE ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_historical_model_options_execution_operations_insert
  AFTER INSERT ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('historical-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_historical_model_options_execution_operations_update
  AFTER UPDATE OF "id", "providerSnapshotJson" ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('historical-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_historical_model_options_execution_operations_delete
  AFTER DELETE ON "execution_operations"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('historical-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_attempts_insert
  AFTER INSERT ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_attempts_update
  AFTER UPDATE OF "id", "actorId", "operationId", "costState", "actualMinor", "terminalState", "reservedMinor", "providerSnapshotJson", "pricingSnapshotJson", "createdAt" ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_attempts_delete
  AFTER DELETE ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_attempts_insert
  AFTER INSERT ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_attempts_update
  AFTER UPDATE OF "id", "actorId", "operationId", "costState", "actualMinor", "terminalState", "reservedMinor", "providerSnapshotJson", "pricingSnapshotJson", "createdAt" ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_attempts_delete
  AFTER DELETE ON "execution_attempts"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_media_tasks_insert
  AFTER INSERT ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_media_tasks_update
  AFTER UPDATE OF "id", "actorId", "unifiedModel" ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_model_options_execution_media_tasks_delete
  AFTER DELETE ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-model-options', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_media_tasks_insert
  AFTER INSERT ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_media_tasks_update
  AFTER UPDATE OF "id", "actorId", "unifiedModel" ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_team_cache_usage_attempt_aggregates_execution_media_tasks_delete
  AFTER DELETE ON "execution_media_tasks"
  BEGIN
    INSERT INTO team_cache_versions (domain, version) VALUES ('usage-attempt-aggregates', 1)
    ON CONFLICT(domain) DO UPDATE SET version = team_cache_versions.version + 1;
  END;
`;
