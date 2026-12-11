import './accepted-access.ts';
import { createHash } from 'node:crypto';
import type { AuthPrincipal } from './auth/types.ts';
import { TeamAuthError } from './auth/types.ts';
import { teamViewSessionScope } from './auth/view-scope.ts';
import { assertTrustedWriteRequest, requirePrincipal } from './auth/request.ts';
import { readRuntimeConfig } from './config.ts';
import { getDb } from '../db.ts';
import {
  assertSceneReferenceProjectWrite,
  createTeamAccessContext,
  requireResourceAccess,
  scopeDescendsFrom,
  ResourceAccessError,
  type TeamResourceScope,
} from './resource-scopes.ts';
import { runWithAccessContext } from '../media-core/access-context.ts';
import { teamRoutePolicy, SERVER_SOFT_DELETE_TARGETS, type TeamRoutePolicy } from './route-policy.ts';
import { softDeleteResource } from './lifecycle/index.ts';
import { assertCompatibleClientWrite } from './client-capabilities.ts';
import { runWithExecutionRequestVersions } from '../media-core/execution/context.ts';
import { recordTeamError } from './diagnostics.ts';
import { waitForTeamReadTurn } from './read-turn.ts';
import { TEAM_SESSION_CONFIG_HEADER, teamSessionConfigMutation } from '../team-session-config.ts';
import { bumpTeamSessionConfigVersion } from './session-config-version.ts';
import { getTeamRuntimeState, type TeamRuntimeState } from './runtime/state.ts';

const DIAGNOSTIC_TIMEOUT_MS = 250;
export const ROUTE_FAILURE_BUCKET_MS = 15 * 60 * 1000;
const READ_ONLY_BACKGROUND_ROUTES = new Set([
  '/api/team/client-capabilities',
  '/api/team/console/overview',
  '/api/team/dashboard',
  '/api/team/downloads',
  '/api/team/maintenance/backups',
  '/api/team/maintenance/jobs',
  '/api/team/pools',
  '/api/team/production-control',
  '/api/team/tasks',
  '/api/team/tasks/detail',
  '/api/team/workspace-counts',
]);
const TRANSIENT_CONNECTION_CODES = new Set([
  'ABORT_ERR',
  'ECONNABORTED',
  'ECONNCLOSED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const TRANSIENT_CONNECTION_MESSAGES = [
  /socket hang up/i,
  /fetch failed/i,
  /network ?error/i,
  /failed to fetch/i,
  /load failed/i,
  /other side closed/i,
  /connection (?:reset|refused|closed)/i,
  /client network socket disconnected/i,
];

export function teamRouteFailureEventKey(input: {
  route: string;
  method: string;
  actorUserId: string;
  scope: { resourceType: string; resourceId: string } | null;
  taskId: string | null;
  code: string;
  serverReleaseId: string;
  nowMs?: number;
}): string {
  const bucketStart = Math.floor((input.nowMs ?? Date.now()) / ROUTE_FAILURE_BUCKET_MS) * ROUTE_FAILURE_BUCKET_MS;
  const bucket = new Date(bucketStart).toISOString();
  const releaseTag = input.serverReleaseId.replace(/[^a-z0-9_.-]/gi, '_').slice(0, 48) || 'unknown';
  const identity = JSON.stringify([
    input.method,
    input.route,
    input.actorUserId,
    input.scope ? `${input.scope.resourceType}:${input.scope.resourceId}` : 'global',
    input.taskId ?? 'no-task',
    input.code,
    input.serverReleaseId,
    bucket,
  ]);
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `server-api:${bucket}:${releaseTag}:${digest}`;
}

function isReadOnlyBackgroundRoute(route: string, method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method) && READ_ONLY_BACKGROUND_ROUTES.has(route);
}

function transientConnectionFailure(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && TRANSIENT_CONNECTION_CODES.has(candidate.code)) return true;
    if (typeof candidate.message === 'string'
      && TRANSIENT_CONNECTION_MESSAGES.some((pattern) => pattern.test(candidate.message as string))) return true;
    current = candidate.cause;
  }
  return typeof error === 'string'
    && TRANSIENT_CONNECTION_MESSAGES.some((pattern) => pattern.test(error));
}

function shouldSuppressRouteFailure(input: {
  route: string;
  method: string;
  status?: number;
  error?: unknown;
  runtimeState?: TeamRuntimeState;
}): boolean {
  const state = input.runtimeState ?? getTeamRuntimeState();
  if ((state.phase === 'draining' || state.phase === 'stopped')
    && ((input.status !== undefined && [502, 503, 504].includes(input.status))
      || transientConnectionFailure(input.error))) {
    return true;
  }
  if (!isReadOnlyBackgroundRoute(input.route, input.method)) return false;
  return (input.status !== undefined && [502, 503, 504].includes(input.status))
    || transientConnectionFailure(input.error);
}

function safeErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return /^[a-z][a-z0-9_.-]{0,79}$/i.test(code) ? code : 'route_handler_failed';
}

async function captureRouteFailure(input: {
  actorUserId: string;
  route: string;
  method: string;
  scope: { resourceType: string; resourceId: string } | null;
  taskId: string | null;
  error?: unknown;
  code?: string;
}): Promise<string | null> {
  const code = input.code && /^[a-z][a-z0-9_.-]{0,79}$/i.test(input.code) ? input.code : safeErrorCode(input.error);
  const capture = async () => {
    try {
      const serverReleaseId = process.env.CREATIVE_STUDIO_SERVER_RELEASE_ID?.trim() || 'unknown';
      return recordTeamError(getDb(), {
        actorUserId: input.actorUserId,
        module: input.route.split('/')[2] ?? 'unknown',
        taskId: input.taskId,
        scope: input.scope,
        stage: 'server_api',
        origin: 'server_api',
        code,
        statusCode: 500,
        eventKey: teamRouteFailureEventKey({
          route: input.route,
          method: input.method,
          actorUserId: input.actorUserId,
          scope: input.scope,
          taskId: input.taskId,
          code,
          serverReleaseId,
        }),
        serverReleaseId,
      }).errorId;
    } catch {
      return null;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      capture(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), DIAGNOSTIC_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type RouteHandlerContext = {
  params?: Promise<Record<string, string | string[] | undefined>> | Record<string, string | string[] | undefined>;
};

type RequestData = {
  params: Record<string, string | string[] | undefined>;
  query: URLSearchParams;
  body: unknown;
  references: Array<{ resourceType: string; resourceId: string }>;
};

const ID_RESOURCES: Record<string, string> = {
  projectId: 'project', canvasId: 'canvas', sourceCanvasId: 'canvas', shotSetId: 'shot_set', shotId: 'shot',
  imageId: 'image', inputImageId: 'image', sourceImageId: 'image', sceneSeedImageId: 'image',
  tailFrameImageId: 'image', tailImageId: 'image', jobId: 'job', sourceJobId: 'job', videoJobId: 'video_job', batchId: 'batch',
  planId: 'batch_plan', batchVersionId: 'batch_version', ownerBatchVersionId: 'batch_version',
  outputVersionId: 'batch_output_version', currentVersionId: 'batch_output_version', versionId: 'batch_version',
  scriptId: 'project_script', scriptDraftId: 'script_draft', taskId: 'task', assetId: 'asset', imageAssetId: 'image',
  analysisId: 'batch_analysis', sourceSetId: 'script_source_set', libraryRevisionId: 'script_library_revision',
  sceneReferenceId: 'scene_reference', draftGroupId: 'final_group', coverTitlePresetId: 'title_preset', presetId: 'title_preset',
  upstreamTaskId: 'task', sourceTaskId: 'task', draftAssetId: 'asset', resolvedAssetId: 'asset', currentAssetId: 'asset',
  bgmId: 'bgm', bgmTrackId: 'bgm', trackId: 'bgm', lutId: 'lut', templateId: 'video_prompt_template',
  catalogId: 'script_catalog', revisionId: 'script_catalog_revision', entryId: 'viral_template_entry', artifactId: 'project_artifact',
  groupId: 'final_group', variantId: 'final_variant', proposalId: 'final_proposal',
};

const ARRAY_ID_RESOURCES: Record<string, string> = {
  projectIds: 'project', canvasIds: 'canvas', shotSetIds: 'shot_set', shotIds: 'shot',
  imageIds: 'image', shotImageIds: 'image', referenceImageIds: 'image', sourceImageIds: 'image',
  jobIds: 'job', videoJobIds: 'video_job', batchIds: 'batch', planIds: 'batch_plan',
  scriptIds: 'project_script', taskIds: 'task', assetIds: 'asset', bgmIds: 'bgm', lutIds: 'lut',
  referenceAssetIds: 'video_reference_asset', entryIds: 'viral_template_entry', resultAssetIds: 'asset',
};

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function contextualResource(route: string, key: string, inferred: string, fieldPath: string): string {
  if (route.startsWith('/api/one-click-film/') && key === 'analysisId') return 'one_click_film_analysis';
  // 混剪沿用 scriptDraftId 字段名，实际读写的是统一项目脚本库。
  if (route.includes('/final-edit') && key === 'scriptDraftId') return 'project_script';
  if (route.startsWith('/api/canvas')) {
    if (['jobId', 'taskId', 'sourceTaskId', 'upstreamTaskId'].includes(key)) return 'canvas_task';
    if (['assetId', 'draftAssetId', 'resolvedAssetId', 'resultAssetIds'].includes(key)) return 'canvas_asset';
  }
  if (route.startsWith('/api/batch-production')) {
    if (['taskId', 'sourceTaskId', 'upstreamTaskId'].includes(key)) return 'batch_task';
    if (['assetId', 'assetIds', 'draftAssetId', 'resolvedAssetId'].includes(key)) return 'batch_asset';
    if (key === 'artifactId') return 'batch_artifact';
    if (['versionId', 'currentVersionId'].includes(key)) return 'batch_output_version';
    if (key === 'scriptId') return 'batch_script';
  }
  if (route.startsWith('/api/script-studio/viral-templates') && key === 'revisionId') return 'viral_template_revision';
  if (route === '/api/projects/[id]/script-studio/scripts/[scriptId]'
    && fieldPath === 'contentJson.templateRewrite' && key === 'revisionId') return 'viral_template_revision';
  if (route.startsWith('/api/projects/') && route.includes('/script-studio/') && key === 'revisionId') {
    return route.includes('/scripts/') ? 'project_script_revision' : 'script_library_revision';
  }
  if (route.includes('/script-studio/')) {
    if (key === 'taskId') return 'script_studio_task';
    if (key === 'scriptId') return 'project_script';
    if (route.startsWith('/api/script-studio/template-assets') && key === 'assetId') return 'script_template_asset';
  }
  if (route.includes('/final-edit') && key === 'taskId') return 'final_job';
  if (route.includes('/final-edit/shot-sets/') && key === 'assetId') return 'final_external_asset';
  if (route.startsWith('/api/projects/') && key === 'assetId') return 'image';
  return inferred;
}

function addReference(
  references: Array<{ resourceType: string; resourceId: string }>,
  route: string,
  key: string,
  resourceType: string,
  value: unknown,
  fieldPath = '',
) {
  // 这些标识属于一键成片自己的表，由处理函数在当前项目内验证。
  if (route.startsWith('/api/one-click-film/') && ['jobId', 'shotId', 'entryId', 'versionId', 'templateId'].includes(key)) return;
  if (route === '/api/one-click-film/[projectId]/review' && key === 'shotIds') return;
  // 脚本领域的 templateId 是内置文案模板标识，不是视频提示词模板资源。
  if (key === 'templateId' && (route.startsWith('/api/projects/[id]/script') || route.startsWith('/api/script-studio/'))) return;
  const resolved = contextualResource(route, key, resourceType, fieldPath);
  if (typeof value === 'string' && value.trim()) {
    // 混剪时间轴与分析接口复用 videoJobId 字段承载外部素材（external-asset-<id>），
    // 授权时必须映射回 final_external_asset 而不是去 video_jobs 查找。
    if (resolved === 'video_job' && route.includes('/final-edit') && value.startsWith('external-asset-')) {
      const externalAssetId = value.slice('external-asset-'.length);
      if (externalAssetId.trim()) {
        references.push({ resourceType: 'final_external_asset', resourceId: externalAssetId });
        return;
      }
    }
    references.push({ resourceType: resolved, resourceId: value });
  }
  if (Array.isArray(value)) {
    for (const item of value) addReference(references, route, key, resolved, item, fieldPath);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) addReference(references, route, key, resolved, item, fieldPath);
  }
}

// Only these payload locations contain built-in catalog keys. Other assetId
// fields (including media in restored arrangements) remain private resources.
const STICKER_INSTANCE_PATHS: Record<string, readonly string[]> = {
  '/api/one-click-film/[projectId]/packaging': ['options.assetStickers[]'],
  '/api/final-edit-groups/[id]': ['config.stickers[]'],
  '/api/final-edit-groups/[id]/packaging-layout': ['expectedPackaging.stickers[]', 'candidatePayload.stickers[]'],
  '/api/batch-production/batches/[id]/outputs/[planId]/clips': [
    'config.stickers[]', 'packaging.stickers[]', 'snapshot.packaging.stickers[]', 'candidatePayload.stickers[]',
  ],
  // 草稿预览只读取包装配置；内置贴纸的 assetId 是目录键，不是私有素材。
  '/api/batch-production/batches/[id]/outputs/[planId]/packaging-preview': ['config.stickers[]'],
  '/api/batch-production/batches/[id]/outputs/sticker-copy': ['targets[].snapshot.stickers[]'],
};

function scanReferences(route: string, value: unknown, references: Array<{ resourceType: string; resourceId: string }>, fieldPath = ''): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) scanReferences(route, item, references, `${fieldPath}[]`);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'assetId' && typeof item === 'string' && STICKER_INSTANCE_PATHS[route]?.includes(fieldPath)) continue;
    // 一键成片按封面来源查项目图片或本模块候选并校验受管文件。
    if (key === 'assetId' && route === '/api/one-click-film/[projectId]/packaging' && fieldPath === 'options.coverMedia') continue;
    const direct = ID_RESOURCES[key];
    const plural = ARRAY_ID_RESOURCES[key];
    if (direct) addReference(references, route, key, direct, item, fieldPath);
    else if (plural) addReference(references, route, key, plural, item, fieldPath);
    else if (item && typeof item === 'object') scanReferences(route, item, references, fieldPath ? `${fieldPath}.${key}` : key);
  }
}

async function requestData(request: Request, route: string, context?: RouteHandlerContext): Promise<RequestData> {
  let params: RequestData['params'] = {};
  if (context?.params) params = await context.params;
  const query = new URL(request.url).searchParams;
  let body: unknown = null;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    try {
      const contentType = request.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) body = await request.clone().json();
      else if (contentType.includes('multipart/form-data') || contentType.includes('application/x-www-form-urlencoded')) {
        const form = await request.clone().formData();
        const record: Record<string, unknown> = {};
        for (const key of new Set(form.keys())) {
          const values = form.getAll(key).filter((value) => typeof value === 'string');
          record[key] = values.length > 1 ? values : values[0];
        }
        body = record;
      }
    } catch {
      // 原 handler 仍负责输入格式错误；授权只处理能够安全解析的引用。
    }
  }
  const references: Array<{ resourceType: string; resourceId: string }> = [];
  for (const [key, raw] of Object.entries(params)) {
    const value = single(raw);
    if (!value) continue;
    const direct = ID_RESOURCES[key];
    if (direct) addReference(references, route, key, direct, value);
  }
  for (const [key, value] of query.entries()) {
    // 混剪上下文的 shotSetId 是可失效的选择状态，不是额外的授权根。
    // 项目仍由 primaryReference 校验；buildMixcutContext 只在本项目内选择分镜组并负责回退。
    if (route === '/api/projects/[id]/final-edit/context' && key === 'shotSetId') continue;
    scanReferences(route, { [key]: value }, references);
  }
  scanReferences(route, body, references);
  return { params, query, body, references };
}

function primaryReference(policy: TeamRoutePolicy, data: RequestData): { resourceType: string; resourceId: string } | null {
  const resource = policy.resource!;
  if (resource.endsWith('_collection') || resource.endsWith('_create')
    || ['upload', 'usage', 'font_favorites', 'user_font', 'scoped_operation', 'batch_asset_create'].includes(resource)) {
    return null;
  }
  const parameterByResource: Record<string, string> = {
    project: 'id', canvas: 'id', job: 'id', video_job: 'id', shot_set: 'id', scene_reference: 'id',
    video_reference_asset: 'id', image: 'id', batch: 'id', batch_task: 'taskId', batch_script: 'scriptId',
    batch_asset: 'assetId', canvas_task: 'taskId', canvas_asset: 'assetId', canvas_export: 'exportId',
    final_group: 'id', final_job: 'id', final_variant: 'id', final_proposal: 'id',
    bgm: 'id', lut: 'id', title_preset: 'id', video_prompt_template: 'id',
    script_template_asset: 'assetId', script_catalog: 'catalogId', viral_template_entry: 'entryId',
  };
  const parameter = resource === 'project' && policy.route.startsWith('/api/one-click-film/')
    ? 'projectId' : parameterByResource[resource];
  const id = parameter ? single(data.params[parameter]) : undefined;
  return id ? { resourceType: resource, resourceId: id } : null;
}

const PRIMARY_CHILDREN: Record<string, Set<string>> = {
  batch: new Set(['batch_version', 'batch_plan', 'batch_output_version', 'batch_artifact', 'batch_task']),
  batch_plan: new Set(['batch_output_version', 'batch_artifact']),
  shot_set: new Set(['shot', 'final_group', 'final_external_asset']),
  final_group: new Set(['final_variant', 'final_proposal']),
  final_variant: new Set(['final_proposal']),
  project_script: new Set(['project_script_revision']),
  script_catalog: new Set(['script_catalog_revision', 'script_template_asset']),
  viral_template_library: new Set(['viral_template_revision', 'viral_template_entry']),
};

function assertSameAuthorizedRoot(
  db: ReturnType<typeof getDb>,
  policy: TeamRoutePolicy,
  primary: { resourceType: string; resourceId: string } | null,
  scopes: TeamResourceScope[],
): void {
  if (policy.resource === 'project_create' || policy.resource === 'upload') return;
  const roots = new Set(scopes
    .filter((scope) => ['project', 'canvas'].includes(scope.rootType))
    .map((scope) => `${scope.rootType}:${scope.rootId}`));
  if (roots.size > 1) {
    throw new ResourceAccessError('resource_forbidden', '请求引用了不同归属根的资源。', 403);
  }
  if (!primary) return;
  const primaryScope = scopes.find((scope) => scope.resourceType === primary.resourceType && scope.resourceId === primary.resourceId);
  if (!primaryScope) return;
  const children = PRIMARY_CHILDREN[primary.resourceType];
  if (children) {
    for (const scope of scopes) {
      if (scope === primaryScope || !children.has(scope.resourceType)) continue;
      if (!scopeDescendsFrom(db, scope, primaryScope)) {
        throw new ResourceAccessError('resource_forbidden', '请求引用了不属于当前父资源的记录。', 403);
      }
    }
  }
  if (primary.resourceType === 'shot_set' || primary.resourceType === 'final_group' || primary.resourceType === 'final_variant') {
    const shotSetId = primary.resourceType === 'shot_set' ? primary.resourceId
      : primary.resourceType === 'final_group'
        ? (db.prepare('SELECT shotSetId FROM final_edit_groups WHERE id = ?').get(primary.resourceId) as { shotSetId?: string } | undefined)?.shotSetId
        : (db.prepare('SELECT g.shotSetId FROM final_edit_variants v JOIN final_edit_groups g ON g.id = v.groupId WHERE v.id = ?').get(primary.resourceId) as { shotSetId?: string } | undefined)?.shotSetId;
    for (const scope of scopes.filter((scope) => scope.resourceType === 'video_job')) {
      const row = db.prepare('SELECT shotSetId FROM video_jobs WHERE id = ?').get(scope.resourceId) as { shotSetId?: string | null } | undefined;
      if (!shotSetId || row?.shotSetId !== shotSetId) {
        throw new ResourceAccessError('resource_forbidden', '视频素材不属于当前分镜组。', 403);
      }
    }
    for (const scope of scopes.filter((scope) => scope.resourceType === 'final_external_asset')) {
      const row = db.prepare('SELECT shotSetId FROM final_edit_external_assets WHERE id = ?').get(scope.resourceId) as { shotSetId?: string | null } | undefined;
      if (!shotSetId || row?.shotSetId !== shotSetId) {
        throw new ResourceAccessError('resource_forbidden', '外部素材不属于当前分镜组。', 403);
      }
    }
  }
}

async function authorizeResource(
  request: Request,
  context: RouteHandlerContext | undefined,
  policy: TeamRoutePolicy,
  principal: AuthPrincipal,
): Promise<{ data: RequestData; primary: { resourceType: string; resourceId: string } | null }> {
  const db = getDb();
  const data = await requestData(request, policy.route, context);
  const references = [...data.references];
  const primary = primaryReference(policy, data);
  if (primary) references.push(primary);

  if (policy.resource === 'upload') {
    const projectId = data.body && typeof data.body === 'object'
      ? (data.body as Record<string, unknown>).projectId : null;
    if (typeof projectId === 'string' && projectId) references.push({ resourceType: 'project', resourceId: projectId });
  }
  const unique = [...new Map(references.map((reference) => [`${reference.resourceType}:${reference.resourceId}`, reference])).values()];
  const scopes = unique.map((reference) => requireResourceAccess(
    db, principal, reference.resourceType, reference.resourceId,
    primary && reference.resourceType === primary.resourceType && reference.resourceId === primary.resourceId
      ? policy.action! : 'read',
  ));
  assertSameAuthorizedRoot(db, policy, primary, scopes);
  return { data, primary };
}

function softDeleteReference(
  policy: TeamRoutePolicy,
  authorized: { data: RequestData; primary: { resourceType: string; resourceId: string } | null },
): { resourceType: string; resourceId: string } | null {
  const target = SERVER_SOFT_DELETE_TARGETS[`${policy.route} ${policy.method}`];
  if (!target) return null;
  if (target.param) {
    const resourceId = single(authorized.data.params[target.param]);
    return resourceId ? { resourceType: target.resourceType, resourceId } : null;
  }
  if (authorized.primary?.resourceType === target.resourceType) return authorized.primary;
  const parameter = Object.entries({
    id: 'id', scriptId: 'scriptId', shotSetId: 'shotSetId', assetId: 'assetId',
  }).find(([, value]) => authorized.data.params[value])?.[1];
  const fallback = parameter ? single(authorized.data.params[parameter]) : undefined;
  return fallback ? { resourceType: target.resourceType, resourceId: fallback } : null;
}

function authorizationError(error: unknown, hideForbiddenResource = false): Response {
  if (error instanceof TeamAuthError || error instanceof ResourceAccessError) {
    const status = hideForbiddenResource && error instanceof ResourceAccessError && error.status === 403
      ? 404 : error.status;
    const code = status === 404 && error.status === 403 ? 'not_found' : error.code;
    const message = status === 404 && error.status === 403 ? '资源不存在或不可用。' : error.message;
    return Response.json({ error: code, message }, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  return Response.json({ error: 'authorization_failed', message: '资源授权不可用，已拒绝执行。' }, {
    status: 500,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function forceNoStore(response: Response, preservePrivate: boolean): void {
  response.headers.set('Cache-Control', preservePrivate ? 'private, no-store' : 'no-store');
  response.headers.delete('ETag');
}

function varyIncludesCookie(value: string | null): boolean {
  return (value ?? '').split(',').some((entry) => entry.trim().toLowerCase() === 'cookie');
}

function applyTeamResponseCachePolicy(response: Response, policy: TeamRoutePolicy, request?: Request): void {
  const cachePolicy = policy.cachePolicy ?? 'no-store';
  const cacheableStatus = response.status === 200 || response.status === 206 || response.status === 304;
  const safeRead = request?.method === 'GET' || request?.method === 'HEAD';
  const attachment = /\battachment\b/i.test(response.headers.get('Content-Disposition') ?? '');
  const contentType = (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase();
  const json = contentType === 'application/json' || contentType.endsWith('+json');
  if (cachePolicy === 'no-store' || !safeRead || !cacheableStatus || attachment || json) {
    forceNoStore(response, (response.headers.get('Cache-Control') ?? '').toLowerCase().includes('private'));
    return;
  }

  const cacheControl = (response.headers.get('Cache-Control') ?? '').toLowerCase();
  const etag = response.headers.get('ETag');
  const requiredControl = cachePolicy === 'private-revalidate'
    ? cacheControl.includes('private') && cacheControl.includes('no-cache')
    : cacheControl.includes('private') && cacheControl.includes('max-age=31536000') && cacheControl.includes('immutable');
  if (!etag || !/^"[^"\r\n]+"$/.test(etag) || !requiredControl || cacheControl.includes('no-store')) {
    forceNoStore(response, true);
    return;
  }
  response.headers.set('Cache-Control', cachePolicy === 'private-revalidate'
    ? 'private, no-cache' : 'private, max-age=31536000, immutable');
  if (!varyIncludesCookie(response.headers.get('Vary'))) {
    response.headers.set('Vary', [response.headers.get('Vary'), 'Cookie'].filter(Boolean).join(', '));
  }
}

export function withTeamRoute<T>(route: string, method: string, handler: T): T & ((...args: unknown[]) => Promise<Response>) {
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    const config = readRuntimeConfig();
    if (config.mode === 'local') {
      return (handler as (...handlerArgs: unknown[]) => unknown)(...args);
    }
    const policy = teamRoutePolicy(route, method);
    if (policy.category === 'server_disabled' || policy.category === 'local_only') {
      const transferEndpoint = policy.category === 'server_disabled'
        ? policy.route.includes('reveal') || policy.route.includes('publish-original') ? '/api/team/downloads' : '/api/team/uploads'
        : undefined;
      return Response.json({ error: 'not_found', message: '入口不存在，请使用受控传输。', transferEndpoint }, {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const request = args[0] as Request | undefined;
    if (method === 'GET' && policy.category !== 'public'
      && !await waitForTeamReadTurn({
        signal: request?.signal,
        category: policy.category,
        priority: policy.readPriority ?? 'heavy',
      })) {
      return new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    }
    let context = null as ReturnType<typeof createTeamAccessContext> | null;
    let diagnosticScope: { resourceType: string; resourceId: string } | null = null;
    let diagnosticTaskId: string | null = null;
    try {
      if (request && policy.csrf && !route.startsWith('/api/team/auth/')) assertCompatibleClientWrite(request);
      if (policy.csrf) {
        if (!request) throw new TeamAuthError('csrf_invalid', 'CSRF 校验失败。', 403);
        assertTrustedWriteRequest(request);
      }
      if (policy.category !== 'public') {
        if (!request) throw new TeamAuthError('session_invalid', '请先登录。', 401);
        const principal = requirePrincipal(request, {
          allowMustChangePassword: policy.allowMustChangePassword,
        });
        const windowScope = request.headers.get('x-creative-studio-view-scope');
        if (windowScope && windowScope !== teamViewSessionScope(principal)) {
          return Response.json({ error: 'session_invalid', message: '账号身份已更改，请重新打开工作台。' }, {
            status: 401, headers: { 'Cache-Control': 'no-store', 'x-creative-studio-view-changed': '1' },
          });
        }
        if (policy.category === 'admin' && principal.role !== 'admin') {
          throw new TeamAuthError('admin_required', '需要管理员权限。', 403);
        }
        context = createTeamAccessContext({ db: getDb(), principal });
        if (policy.category === 'resource') {
          const authorized = await authorizeResource(request, args[1] as RouteHandlerContext | undefined, policy, principal);
          diagnosticScope = authorized.primary ?? authorized.data.references[0] ?? null;
          diagnosticTaskId = single(authorized.data.params.taskId)
            ?? (typeof authorized.data.body === 'object' && authorized.data.body !== null
              && typeof (authorized.data.body as Record<string, unknown>).taskId === 'string'
              ? (authorized.data.body as Record<string, string>).taskId : null);
          const softDelete = softDeleteReference(policy, authorized);
          if (softDelete) {
            const db = getDb();
            // 团队软删在路由处理函数之前执行，需要在这里校验参考图所属项目。
            if (softDelete.resourceType === 'scene_reference') {
              assertSceneReferenceProjectWrite(db, context, softDelete.resourceId);
            }
            const deleted = softDeleteResource(db, principal, softDelete);
            return Response.json({ success: true, mode: 'soft', ...deleted }, {
              headers: { 'Cache-Control': 'private, no-store' },
            });
          }
        }
      }
    } catch (error) {
      return authorizationError(error, Boolean(policy.cachePolicy));
    }
    const invoke = () => runWithExecutionRequestVersions({
      clientVersion: request?.headers.get('x-creative-studio-client-version')?.slice(0, 64) || undefined,
    }, () => (handler as (...handlerArgs: unknown[]) => unknown)(...args));
    let response: Response;
    try {
      response = await (context ? runWithAccessContext(context, invoke) : invoke()) as Response;
    } catch (error) {
      if (policy.cachePolicy && (error instanceof ResourceAccessError || error instanceof TeamAuthError)) {
        return authorizationError(error, true);
      }
      if (!context || route.startsWith('/api/team/errors/')) throw error;
      const suppressed = shouldSuppressRouteFailure({ route, method, error });
      const errorId = suppressed ? null : await captureRouteFailure({
        actorUserId: context.actor.userId,
        route,
        method,
        scope: diagnosticScope,
        taskId: diagnosticTaskId,
        error,
      });
      return Response.json({
        error: 'internal_error', message: '服务端处理失败，请稍后重试或凭错误编号联系管理员。',
        ...(errorId ? { errorId } : {}),
      }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    }
    if (response instanceof Response) {
      applyTeamResponseCachePolicy(response, policy, request);
      if (context && response.ok && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const configKind = teamSessionConfigMutation(route);
        if (configKind) response.headers.set(TEAM_SESSION_CONFIG_HEADER, bumpTeamSessionConfigVersion(configKind));
      }
      if (context && response.status >= 500 && !route.startsWith('/api/team/errors/')
        && !shouldSuppressRouteFailure({ route, method, status: response.status })) {
        let code = 'route_response_failed';
        try {
          const body = await response.clone().json() as { error?: unknown };
          if (typeof body.error === 'string' && /^[a-z][a-z0-9_.-]{0,79}$/i.test(body.error)) code = body.error;
        } catch { /* 流式媒体/文件响应不读取，也不改变原响应 */ }
        const errorId = await captureRouteFailure({
          actorUserId: context.actor.userId, route, method, scope: diagnosticScope, taskId: diagnosticTaskId, code,
        });
        if (errorId) response.headers.set('x-creative-studio-error-id', errorId);
      }
    }
    return response;
  };
  return wrapped as T & ((...args: unknown[]) => Promise<Response>);
}
