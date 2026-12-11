export const TEAM_READ_CACHE_DOMAINS = {
  usageModelOptions: 'usage-model-options',
  historicalModelOptions: 'historical-model-options',
  attemptAggregates: 'usage-attempt-aggregates',
} as const;

export type TeamReadCacheDomain =
  (typeof TEAM_READ_CACHE_DOMAINS)[keyof typeof TEAM_READ_CACHE_DOMAINS];

export interface TeamReadCacheSource {
  readonly table: string;
  /**
   * Result-affecting columns for `AFTER UPDATE OF`. Tables updated on every
   * heartbeat-like write use this to avoid invalidating on lease noise.
   */
  readonly updateColumns?: readonly string[];
}

export interface TeamReadCacheDefinition {
  readonly name: string;
  readonly domains: readonly TeamReadCacheDomain[];
  /** Every table (including joins) read by this cache's loader. */
  readonly sources: readonly TeamReadCacheSource[];
  readonly maxEntries: number;
}

const USAGE_MODEL_SOURCES = [
  {
    table: 'execution_attempts',
    updateColumns: [
      'id', 'actorId', 'operationId', 'costState', 'actualMinor', 'terminalState',
      'reservedMinor', 'providerSnapshotJson', 'pricingSnapshotJson', 'createdAt',
    ],
  },
  {
    table: 'execution_operations',
    updateColumns: [
      'id', 'actorId', 'mediaTaskId', 'scopeType', 'scopeId', 'module', 'taskId',
      'quoteJson', 'providerSnapshotJson',
    ],
  },
  {
    table: 'execution_media_tasks',
    updateColumns: ['id', 'actorId', 'unifiedModel'],
  },
  {
    table: 'team_users',
    updateColumns: ['id'],
  },
  {
    table: 'jobs',
    updateColumns: ['id', 'unifiedModel'],
  },
  {
    table: 'video_jobs',
    updateColumns: ['id', 'unifiedModel'],
  },
  {
    table: 'projects',
    updateColumns: ['id', 'workflowType'],
  },
] as const satisfies readonly TeamReadCacheSource[];

export const TEAM_READ_CACHE_DEFINITIONS = {
  usageModelOptions: {
    name: 'usage-model-options',
    domains: [TEAM_READ_CACHE_DOMAINS.usageModelOptions],
    sources: USAGE_MODEL_SOURCES,
    maxEntries: 32,
  },
  historicalModelOptions: {
    name: 'historical-model-options',
    domains: [TEAM_READ_CACHE_DOMAINS.historicalModelOptions],
    sources: [
      {
        table: 'execution_operations',
        updateColumns: ['id', 'providerSnapshotJson'],
      },
    ],
    maxEntries: 8,
  },
  attemptAggregates: {
    name: 'usage-attempt-aggregates',
    domains: [TEAM_READ_CACHE_DOMAINS.attemptAggregates],
    sources: USAGE_MODEL_SOURCES,
    maxEntries: 12,
  },
  productionTaskSelection: {
    name: 'usage-production-task-selection',
    // The selection reads the same result-affecting tables as the attempt
    // aggregate, so it deliberately shares the existing trigger domain.
    domains: [TEAM_READ_CACHE_DOMAINS.attemptAggregates],
    sources: USAGE_MODEL_SOURCES,
    maxEntries: 8,
  },
} as const satisfies Record<string, TeamReadCacheDefinition>;

export type TeamReadCacheTriggerEvent = 'insert' | 'update' | 'delete';

export function teamReadCacheTriggerName(
  domain: TeamReadCacheDomain,
  table: string,
  event: TeamReadCacheTriggerEvent,
): string {
  return `trg_team_cache_${domain.replaceAll('-', '_')}_${table}_${event}`;
}

export function teamReadCacheTriggerNames(definition: TeamReadCacheDefinition): string[] {
  const names = new Set<string>();
  for (const domain of definition.domains) {
    for (const source of definition.sources) {
      for (const event of ['insert', 'update', 'delete'] as const) {
        names.add(teamReadCacheTriggerName(domain, source.table, event));
      }
    }
  }
  return [...names];
}
