import { createHash } from 'node:crypto';
import path from 'node:path';
import { splitNarrationForDisplay } from '../subtitle-display.ts';
import { buildTtsAwareMatchSentences } from '../media-core/match-sentence-refinement.ts';
import { splitBatchScriptSentences } from './script-sentences.ts';
import { BATCH_NARRATION_SCHEMA_VERSION } from './narration.ts';

/**
 * Phase E 联合分配器。
 *
 * 这个模块故意不依赖 SQLite、文件、代理或网络。调用方必须先把批次版本
 * 的冻结输入整理成 FrozenBatchInput；分配器只在内存中计算可追溯的时间线。
 * 输入和输出类型对旧的脚本计划保持了少量兼容别名，便于持久化 seam 在
 * 不同历史快照上渐进迁移。
 */

export const BATCH_ALLOCATION_RULE_VERSION = 'batch-allocation-v5';
export const BATCH_ALLOCATION_SCHEMA_VERSION = 'batch-arrangement-v1';

/**
 * 单条重分配(换一批画面)的避让惩罚。必须压过语义分(×100)+钩子(×8)+质量(×2)
 * 的最大正向差,素材池有替代时历史版本用过的素材必然让位;池子耗尽时所有
 * 候选被同等惩罚、相对排序不变,自然回退复用,不会卡死。
 */
const REALLOCATION_AVOID_PENALTY = 150;

type JsonRecord = Record<string, unknown>;

export interface AllocationSceneInput {
  startUs: number;
  endUs: number;
  description?: string;
  labels?: string[];
  qualityScore?: number;
  quality?: number;
  semanticScore?: number;
  hookScore?: number;
}

export interface AllocationRangeInput {
  startUs: number;
  endUs: number;
  qualityScore?: number;
  quality?: number;
}

export interface AllocationAssetInput {
  assetId?: string;
  id?: string;
  analysisId?: string;
  contentFingerprint?: string;
  /** 同源互斥键:module4 素材的分镜位身份;空值时回落素材自身一组(行为同旧规则)。 */
  shotId?: string | null;
  /** 权威来源归组键：同一原始分镜图跨分镜组仍属同源；缺失时兼容 shotId。 */
  sourceGroupKey?: string | null;
  durationUs?: number;
  analysisJson?: unknown;
  analysis?: unknown;
  scenes?: AllocationSceneInput[];
  usableRanges?: AllocationRangeInput[] | Array<[number, number]>;
  coverFrameTimesUs?: number[];
  colorSnapshot?: unknown;
  role?: 'opening' | 'body';
  mediaJson?: unknown;
  excluded?: boolean;
}

export interface AllocationSegmentInput {
  id?: string;
  segmentId?: string;
  sentenceId?: string;
  sourceSegmentId?: string;
  text?: string;
  narration?: string;
  subtitle?: string;
  startUs?: number;
  endUs?: number;
  durationUs?: number;
  keywords?: string[];
  visualKeywords?: string[];
  semanticScores?: Record<string, number> | number[];
  scores?: Record<string, number> | number[];
  hookScores?: Record<string, number>;
  shotId?: string;
}

export interface AllocationLockInput {
  planId?: string;
  outputPlanId?: string;
  segmentId?: string;
  sentenceId?: string;
  assetId?: string;
  assetKey?: string;
  contentFingerprint?: string;
  sourceStartUs?: number;
  sourceEndUs?: number;
  startUs?: number;
  endUs?: number;
}

export interface AllocationNarrationInput {
  durationUs: number;
  audioFingerprint: string;
  /**
   * 已核验口播音频的 storage 相对路径。口播先于分配的反转后,权威表快照
   * 会带路径随冻结输入挂进 plan;分配时把它烤进 arrangement.narration,
   * 预览/编辑视图直接读到,渲染与导出闸门不再依赖就地升级。
   */
  audioRelativePath?: string;
  segments: Array<{
    id: string;
    sourceSegmentId: string;
    text: string;
    startUs: number;
    endUs: number;
    timingSource?: 'estimated' | 'aligned';
  }>;
  wordTimings?: Array<{ text: string; startUs: number; endUs: number }>;
}

export interface AllocationPlanInput {
  planId?: string;
  id?: string;
  scriptSnapshotId?: string;
  title?: string;
  bodyText?: string;
  segments?: AllocationSegmentInput[];
  scriptSegments?: AllocationSegmentInput[];
  script?: JsonRecord;
  scriptSnapshot?: JsonRecord;
  planJson?: unknown;
  lockedSegments?: AllocationLockInput[];
  locks?: AllocationLockInput[];
  coverAssetIds?: string[];
  musicTrackIds?: string[];
  /** 口播先于分配后由 buildFrozenInput 挂上的已核验口播(句段时间与身份的权威来源) */
  narration?: AllocationNarrationInput;
}

export interface AllocationPresetInput {
  id?: string;
  width?: number;
  height?: number;
  aspectRatio?: string;
}

export interface FrozenBatchInput {
  projectId?: string;
  batchId?: string;
  batchVersionId?: string;
  ruleVersion?: string;
  allocationRuleVersion?: string;
  seed?: string | number;
  fps?: number;
  preset?: string | AllocationPresetInput;
  outputPreset?: string | AllocationPresetInput;
  targetDurationUs?: number;
  targetDurationSec?: number;
  defaultsJson?: unknown;
  defaults?: unknown;
  settings?: JsonRecord;
  plans?: AllocationPlanInput[];
  outputPlans?: AllocationPlanInput[];
  scripts?: AllocationPlanInput[];
  assets?: AllocationAssetInput[];
  assetPool?: AllocationAssetInput[];
  exclusions?: Array<{ assetId: string; reason?: string }>;
  excludedAssetIds?: string[];
  lockedSegments?: AllocationLockInput[];
  locks?: AllocationLockInput[];
  musicTrackIds?: string[];
  bgmTrackIds?: string[];
}

export interface AllocationClip {
  clipId: string;
  segmentId: string;
  sourceSegmentId: string;
  assetId: string;
  contentFingerprint: string;
  sourceStartUs: number;
  sourceEndUs: number;
  timelineStartUs: number;
  timelineEndUs: number;
  locked: boolean;
  reason: string;
  semanticScore: number;
  sceneIndex?: number;
}

export interface AllocationArrangement {
  schemaVersion: string;
  preset: string | AllocationPresetInput;
  fps: number;
  targetDurationUs: number;
  clips: AllocationClip[];
  cover: { assetId: string | null; timeUs: number | null };
  /** 只保存冻结色彩身份,不保存 LUT/代理路径。 */
  colorSnapshots: Record<string, unknown>;
  /** 仅占位:分配阶段不合成音频,混音在渲染时发生。 */
  audio: { ready: boolean; productionReady: boolean; status: 'pending' | 'ready'; reason: string };
  /**
   * 口播先于分配:权威表已有已核验口播时,分配直接烤入 productionReady=true 的
   * 本地口播快照(含 audioRelativePath);无已核验口播(失败/未生成/无路径)保留占位。
   * 反转前的老版本由口播执行器事后就地升级(见 narration-executor)。
   */
  narration: {
    ready: boolean;
    productionReady: boolean;
    status: 'pending' | 'ready';
    durationUs: number | null;
    reason: string;
    schemaVersion?: string;
    mode?: 'silent_placeholder' | 'local_ready';
    audioRelativePath?: string;
    audioFingerprint?: string;
    segments?: Array<{
      id: string;
      sourceSegmentId: string;
      text: string;
      startUs: number;
      endUs: number;
      timingSource?: 'estimated' | 'aligned';
    }>;
  };
  subtitle: {
    ready: boolean;
    productionReady: false;
    status: 'estimated' | 'pending';
    cues: Array<{
      id: string;
      sourceSegmentId: string;
      text: string;
      startUs: number;
      endUs: number;
      timingSource: 'estimated';
    }>;
  };
  /** 先保留轨道事实,不存路径或代理身份。 */
  music: { trackId: string | null };
  warnings: string[];
  blockers: string[];
}

export interface AllocationOutput {
  planId: string;
  scriptSnapshotId: string | null;
  /** 本次配画面时是否已有语义评分。历史报告缺此字段。 */
  semanticMatrixUsed?: boolean;
  title: string;
  status: 'available' | 'blocked';
  arrangement: AllocationArrangement;
  warnings: string[];
  blockers: string[];
}

export interface AllocationDifferencePair {
  leftPlanId: string;
  rightPlanId: string;
  identicalTimeline: boolean;
  sameOpening: boolean;
  sourceOverlapRatio: number;
  materialOverlapRatio: number;
  sameCover: boolean;
  sameMusic: boolean;
}

export interface AllocationSummary {
  planCount: number;
  availableCount: number;
  blockedCount: number;
  assetUsage: Record<string, number>;
  differences: AllocationDifferencePair[];
  forcedReuseCount: number;
  semanticDegradationCount: number;
}

export interface AllocationExclusion {
  assetId: string;
  reason: string;
}

export interface AllocationResult {
  schemaVersion: string;
  ruleVersion: string;
  seed: string;
  inputFingerprint: string;
  status: 'completed' | 'partial' | 'blocked';
  outputs: AllocationOutput[];
  /** 兼容消费者用语;与 outputs 同一引用语义。 */
  plans: AllocationOutput[];
  summary: AllocationSummary;
  exclusions: AllocationExclusion[];
  warnings: string[];
  blockers: string[];
}

interface NormalizedScene {
  startUs: number;
  endUs: number;
  qualityScore: number;
  labels: string[];
  index: number;
}

interface NormalizedAsset {
  assetId: string;
  analysisId: string;
  fingerprint: string;
  /** 原始分镜图来源键，缺失时回落 shot / asset；同一条成片内同组不同素材受软互斥惩罚。 */
  groupKey: string;
  durationUs: number;
  scenes: NormalizedScene[];
  coverFrameTimesUs: number[];
  analysisFallback: boolean;
  colorSnapshot: unknown;
  role: 'opening' | 'body';
}

interface NormalizedSegment {
  id: string;
  sourceSegmentId: string;
  text: string;
  startUs: number;
  endUs: number;
  keywords: string[];
  semanticScores: Record<string, number> | number[];
  hookScores: Record<string, number>;
  shotId?: string;
}

interface NormalizedPlan {
  planId: string;
  scriptSnapshotId: string | null;
  title: string;
  targetDurationUs: number;
  segments: NormalizedSegment[];
  narration?: AllocationNarrationInput;
  locks: AllocationLockInput[];
  coverAssetIds: string[];
  musicTrackIds: string[];
}

interface NormalizedInput {
  projectId: string;
  batchId: string;
  batchVersionId: string;
  ruleVersion: string;
  seed: string;
  fps: number;
  preset: string | AllocationPresetInput;
  targetDurationUs: number;
  plans: NormalizedPlan[];
  assets: NormalizedAsset[];
  exclusions: AllocationExclusion[];
  excludedAssetIds: string[];
  /** 仅单条重分配非空:目标计划历史版本用过的素材与封面,候选打分避让,保证换一批真的换。 */
  avoidAssetIds: Set<string>;
  locks: AllocationLockInput[];
  musicTrackIds: string[];
}

interface UsedInterval {
  assetId: string;
  startUs: number;
  endUs: number;
  planId: string;
  segmentId: string;
  /** 历史窗口参与换画面避让，但不代表本次成片已经选用了该素材。 */
  historical?: boolean;
}

interface ExistingOutput {
  planId?: string;
  semanticMatrixUsed?: boolean;
  scriptSnapshotId?: string | null;
  title?: string;
  status?: 'available' | 'blocked';
  warnings?: string[];
  blockers?: string[];
  arrangement?: Partial<AllocationArrangement> & { clips?: AllocationClip[]; cover?: AllocationArrangement['cover']; music?: AllocationArrangement['music'] };
  clips?: AllocationClip[];
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function finite(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: unknown, fallback = 0): number {
  return Math.max(0, Math.min(1, finite(value, fallback)));
}

function nonEmptyString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

function stableHash(value: string): number {
  const hex = createHash('sha256').update(value).digest('hex').slice(0, 12);
  return Number.parseInt(hex, 16);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function colorIdentity(value: unknown): JsonRecord {
  const record = asRecord(value);
  return {
    lutId: typeof record.lutId === 'string' ? record.lutId : null,
    lutFingerprint: typeof record.lutFingerprint === 'string' ? record.lutFingerprint : '',
    colorPipelineVersion: typeof record.colorPipelineVersion === 'string' ? record.colorPipelineVersion : 'color-v1',
    interpolation: typeof record.interpolation === 'string' ? record.interpolation : 'trilinear',
    outputContract: typeof record.outputContract === 'string' ? record.outputContract : 'sdr-v1',
  };
}

function presetIdentity(value: unknown): string | AllocationPresetInput {
  if (typeof value === 'string') return value;
  const record = asRecord(value);
  return {
    id: typeof record.id === 'string' ? record.id : undefined,
    width: Number.isFinite(Number(record.width)) ? Number(record.width) : undefined,
    height: Number.isFinite(Number(record.height)) ? Number(record.height) : undefined,
    aspectRatio: typeof record.aspectRatio === 'string' ? record.aspectRatio : undefined,
  };
}

function normalizeRange(raw: unknown): AllocationRangeInput | null {
  if (Array.isArray(raw)) {
    const startUs = finite(raw[0]);
    const endUs = finite(raw[1]);
    return endUs > startUs ? { startUs, endUs } : null;
  }
  const record = asRecord(raw);
  const startUs = finite(record.startUs ?? record.start ?? record.from);
  const endUs = finite(record.endUs ?? record.end ?? record.to);
  return endUs > startUs ? {
    startUs,
    endUs,
    qualityScore: finite(record.qualityScore ?? record.quality, 0.5),
  } : null;
}

function normalizeScenes(raw: unknown, durationUs: number): NormalizedScene[] {
  const scenes: NormalizedScene[] = [];
  for (const [index, candidate] of arrayFrom(raw).entries()) {
    const range = normalizeRange(candidate);
    if (!range) continue;
    const record = asRecord(candidate);
    scenes.push({
      startUs: Math.max(0, range.startUs),
      endUs: Math.min(durationUs > 0 ? durationUs : range.endUs, range.endUs),
      qualityScore: clamp(record.qualityScore ?? record.quality ?? range.qualityScore, 0.5),
      labels: arrayFrom(record.labels).map(String).filter(Boolean),
      index,
    });
  }
  return scenes.filter((scene) => scene.endUs > scene.startUs);
}

function normalizeAsset(rawAsset: AllocationAssetInput): NormalizedAsset {
  const raw = asRecord(parseJson(rawAsset.analysisJson ?? rawAsset.analysis));
  const rawDurationUs = finite(raw.durationUs ?? raw.duration ?? rawAsset.durationUs);
  const rawScenes = rawAsset.scenes ?? arrayFrom(raw.scenes) as AllocationSceneInput[];
  const rawRanges = rawAsset.usableRanges ?? arrayFrom(raw.usableRanges) as Array<[number, number]>;
  let durationUs = Math.max(0, rawDurationUs);
  const scenes = normalizeScenes(rawScenes, durationUs || Number.MAX_SAFE_INTEGER);
  const ranges = normalizeScenes(rawRanges, durationUs || Number.MAX_SAFE_INTEGER);
  const normalizedScenes = scenes.length ? scenes : ranges;
  const analysisFallback = normalizedScenes.length === 0 && durationUs > 0;
  if (!durationUs) {
    durationUs = normalizedScenes.reduce((max, scene) => Math.max(max, scene.endUs), 0);
  }
  if (!normalizedScenes.length && durationUs > 0) {
    normalizedScenes.push({ startUs: 0, endUs: durationUs, qualityScore: 0.5, labels: [], index: 0 });
  }
  const assetId = nonEmptyString(rawAsset.assetId ?? rawAsset.id);
  const shotId = nonEmptyString(rawAsset.shotId);
  return {
    assetId,
    analysisId: nonEmptyString(rawAsset.analysisId, ''),
    fingerprint: nonEmptyString(rawAsset.contentFingerprint, ''),
    groupKey: nonEmptyString(rawAsset.sourceGroupKey) || (shotId ? `shot:${shotId}` : `asset:${assetId}`),
    durationUs,
    scenes: normalizedScenes
      .map((scene, index) => ({ ...scene, endUs: Math.min(scene.endUs, durationUs), index }))
      .filter((scene) => scene.endUs > scene.startUs),
    coverFrameTimesUs: arrayFrom(rawAsset.coverFrameTimesUs ?? raw.coverFrameTimesUs)
      .map((value) => Math.max(0, Math.min(durationUs, Math.round(finite(value)))))
      .filter((value, index, values) => values.indexOf(value) === index),
    analysisFallback,
    colorSnapshot: colorIdentity(rawAsset.colorSnapshot ?? raw.colorSnapshot),
    role: (() => {
      const media = asRecord(parseJson(rawAsset.mediaJson));
      return rawAsset.role === 'opening' || media?.role === 'opening' ? 'opening' : 'body';
    })(),
  };
}

/** 分配器的脚本断句唯一实现；语义匹配句段构造也用它，保证两侧句段完全一致。 */
export function splitAllocationScriptBody(body: string): string[] {
  // 去标点形态:给分配与语义匹配;句界与口播侧出自同一次切分,
  // 句数不可能再分叉(连续终止标点归前一句)。
  return splitBatchScriptSentences(body).map(({ text }) => text);
}

function splitBody(body: string): string[] {
  return splitAllocationScriptBody(body);
}

function segmentCandidates(plan: AllocationPlanInput): unknown[] {
  const fromPlanJson = asRecord(parseJson(plan.planJson));
  const script = asRecord(plan.script ?? plan.scriptSnapshot);
  const body = parseJson(plan.bodyText);
  const bodyRecord = asRecord(body);
  const candidates = [
    plan.segments,
    plan.scriptSegments,
    arrayFrom(fromPlanJson.segments) as AllocationSegmentInput[],
    arrayFrom(script.segments) as AllocationSegmentInput[],
    arrayFrom(bodyRecord.segments) as AllocationSegmentInput[],
  ].find((candidate) => Array.isArray(candidate) && candidate.length);
  if (candidates) return candidates;
  const text = typeof body === 'string' ? body : nonEmptyString(plan.bodyText);
  return splitBody(text).map((value) => ({ text: value }));
}

function normalizeSegment(raw: unknown, index: number, targetDurationUs: number, count: number, planId: string): NormalizedSegment {
  const record = asRecord(raw);
  const id = nonEmptyString(record.id ?? record.segmentId ?? record.sentenceId ?? record.sourceSegmentId, `${planId}:segment:${index + 1}`);
  const sourceSegmentId = nonEmptyString(record.sourceSegmentId, id);
  const startUs = Math.max(0, finite(record.startUs, index * targetDurationUs / Math.max(1, count)));
  const suppliedEndUs = finite(record.endUs, 0);
  const suppliedDurationUs = finite(record.durationUs, 0);
  const defaultDurationUs = targetDurationUs > 0 ? targetDurationUs / Math.max(1, count) : 2_000_000;
  const durationUs = suppliedDurationUs > 0
    ? suppliedDurationUs
    : suppliedEndUs > startUs ? suppliedEndUs - startUs : defaultDurationUs;
  const endUs = Math.max(startUs + 1, suppliedEndUs > startUs ? suppliedEndUs : startUs + durationUs);
  const rawScores = record.semanticScores ?? record.scores ?? {};
  const scoreRecord = asRecord(rawScores);
  return {
    id,
    sourceSegmentId,
    text: nonEmptyString(record.text ?? record.narration ?? record.subtitle, ''),
    startUs,
    endUs,
    keywords: arrayFrom(record.keywords ?? record.visualKeywords).map(String).filter(Boolean),
    semanticScores: Array.isArray(rawScores) ? rawScores.map((value) => finite(value)) : Object.fromEntries(Object.entries(scoreRecord).map(([key, value]) => [key, clamp(value)])),
    hookScores: Object.fromEntries(Object.entries(asRecord(record.hookScores)).map(([key, value]) => [key, clamp(value)])),
    shotId: typeof record.shotId === 'string' ? record.shotId : undefined,
  };
}

/** 从计划自身的脚本快照读目标时长；整批默认值只作兜底，历史快照没有该字段时回落默认。 */
function scriptTargetDurationUs(rawPlan: AllocationPlanInput, fallbackUs: number): number {
  const script = asRecord(rawPlan.script ?? rawPlan.scriptSnapshot);
  const targetDurationSec = finite(script.targetDurationSec, 0);
  return targetDurationSec > 0 ? Math.max(1, Math.round(targetDurationSec * 1_000_000)) : fallbackUs;
}

/**
 * 规范化已核验口播。句段数量必须与分配句段一致(断句出自同一次切分,
 * 结构上一致);数量对不上或字段非法时整体放弃,退回估算路径,绝不半套。
 * 时长必须是正数,否则无法作为时间线基准。
 * audioRelativePath 只接受 storage 相对路径(与 renderer 的 arrangement
 * seam 校验同一契约);缺路径的旧输入仍可吃真实对齐时间,只是不烤快照。
 */
function normalizePlanNarration(raw: unknown, segments: NormalizedSegment[]): AllocationNarrationInput | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as JsonRecord;
  const durationUs = Math.round(finite(record.durationUs, 0));
  if (durationUs <= 0) return undefined;
  const audioFingerprint = typeof record.audioFingerprint === 'string' && record.audioFingerprint.trim() ? record.audioFingerprint.trim() : '';
  if (!audioFingerprint) return undefined;
  const rawAudioPath = typeof record.audioRelativePath === 'string' ? record.audioRelativePath.trim() : '';
  const audioRelativePath = rawAudioPath
    && !path.isAbsolute(rawAudioPath)
    && !path.win32.isAbsolute(rawAudioPath)
    && !rawAudioPath.split(/[\\/]+/).includes('..')
    ? rawAudioPath.replace(/\\/g, '/')
    : '';
  if (!Array.isArray(record.segments) || record.segments.length !== segments.length) return undefined;
  const narrationSegments = record.segments.map((entry): AllocationNarrationInput['segments'][number] | null => {
    const item = asRecord(entry);
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    const sourceSegmentId = typeof item.sourceSegmentId === 'string' && item.sourceSegmentId.trim() ? item.sourceSegmentId.trim() : id;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    const startUs = Math.round(finite(item.startUs, 0));
    const endUs = Math.round(finite(item.endUs, 0));
    if (!id || !sourceSegmentId || !text || !Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || endUs <= startUs || endUs > durationUs) return null;
    return { id, sourceSegmentId, text, startUs, endUs, timingSource: item.timingSource === 'estimated' ? 'estimated' : 'aligned' };
  });
  if (narrationSegments.some((segment) => segment === null)) return undefined;
  const wordTimings = Array.isArray(record.wordTimings)
    ? record.wordTimings.flatMap((entry): Array<{ text: string; startUs: number; endUs: number }> => {
      const item = asRecord(entry);
      const startUs = Math.round(finite(item.startUs, 0));
      const endUs = Math.round(finite(item.endUs, 0));
      return typeof item.text === 'string' && item.text.trim() && Number.isSafeInteger(startUs) && Number.isSafeInteger(endUs) && endUs > startUs
        ? [{ text: item.text.trim(), startUs, endUs }]
        : [];
    })
    : undefined;
  return {
    durationUs,
    audioFingerprint,
    ...(audioRelativePath ? { audioRelativePath } : {}),
    segments: narrationSegments as AllocationNarrationInput['segments'],
    ...(wordTimings && wordTimings.length ? { wordTimings } : {}),
  };
}

function normalizePlan(rawPlan: AllocationPlanInput, index: number, targetDurationUs: number): NormalizedPlan {
  const planJson = asRecord(parseJson(rawPlan.planJson));
  const planId = nonEmptyString(rawPlan.planId ?? rawPlan.id, `plan-${index + 1}`);
  const scriptSnapshotId = nonEmptyString(rawPlan.scriptSnapshotId, '') || null;
  const planTargetDurationUs = scriptTargetDurationUs(rawPlan, targetDurationUs);
  const segments = segmentCandidates(rawPlan).map((segment, segmentIndex, all) => normalizeSegment(segment, segmentIndex, planTargetDurationUs, all.length, planId));
  // renderer 只接受连续时间线。保留显式合法时间，否则按句段时长稳定地
  // 从 0 累加，避免数据库里的旧脚本空白/重叠把不合法 arrangement 传下去。
  const explicitTimelineIsContinuous = segments.length > 0
    && segments[0]?.startUs === 0
    && segments.every((segment, segmentIndex) => segmentIndex === 0 || segment.startUs === segments[segmentIndex - 1]!.endUs);
  const normalizedSegments = explicitTimelineIsContinuous
    ? segments
    : segments.reduce<NormalizedSegment[]>((result, segment) => {
      const startUs = result.at(-1)?.endUs ?? 0;
      result.push({ ...segment, startUs, endUs: startUs + Math.max(1, segment.endUs - segment.startUs) });
      return result;
    }, []);
  // 有口播时句段时间取真实对齐时间(按序号映射,句数出自同一次切分不会分叉),
  // 目标时长取口播时长——声画同源,不再各走各的;无口播保留估算路径(老版本兼容)。
  const narration = normalizePlanNarration(rawPlan.narration, normalizedSegments);
  const locks = [...arrayFrom(rawPlan.lockedSegments), ...arrayFrom(rawPlan.locks), ...arrayFrom(planJson.lockedSegments), ...arrayFrom(planJson.locks)] as AllocationLockInput[];
  return {
    planId,
    scriptSnapshotId,
    title: nonEmptyString(rawPlan.title, ''),
    targetDurationUs: narration ? narration.durationUs : planTargetDurationUs,
    segments: narration
      ? normalizedSegments.map((segment, segmentIndex) => {
        const timing = narration.segments[segmentIndex];
        return timing ? { ...segment, startUs: timing.startUs, endUs: timing.endUs } : segment;
      })
      : normalizedSegments,
    ...(narration ? { narration } : {}),
    locks,
    coverAssetIds: arrayFrom(rawPlan.coverAssetIds ?? planJson.coverAssetIds).map(String).filter(Boolean),
    musicTrackIds: arrayFrom(rawPlan.musicTrackIds ?? planJson.musicTrackIds).map(String).filter(Boolean),
  };
}

function normalizeInput(input: FrozenBatchInput): NormalizedInput {
  const defaults = { ...asRecord(parseJson(input.defaultsJson ?? input.defaults)), ...asRecord(input.settings) };
  const rawPlans = input.plans ?? input.outputPlans ?? input.scripts ?? [];
  const rawAssets = input.assets ?? input.assetPool ?? [];
  const configuredTarget = finite(input.targetDurationUs ?? defaults.targetDurationUs ?? defaults.durationUs);
  const targetDurationSec = finite(input.targetDurationSec ?? defaults.targetDurationSec);
  const targetDurationUs = configuredTarget > 0 ? configuredTarget : targetDurationSec > 0 ? Math.round(targetDurationSec * 1_000_000) : 0;
  const plans = rawPlans.map((plan, index) => normalizePlan(plan, index, targetDurationUs));
  const derivedDuration = Math.max(0, ...plans.flatMap((plan) => plan.segments.map((segment) => segment.endUs)));
  const normalizedAssets = rawAssets.map(normalizeAsset).sort((a, b) => a.assetId.localeCompare(b.assetId));
  const exclusionReasons = new Map<string, string>();
  for (const value of arrayFrom(input.exclusions)) {
    const exclusion = asRecord(value);
    const assetId = nonEmptyString(exclusion.assetId);
    if (assetId) exclusionReasons.set(assetId, nonEmptyString(exclusion.reason));
  }
  for (const assetId of arrayFrom(input.excludedAssetIds).map(String)) {
    if (assetId && !exclusionReasons.has(assetId)) exclusionReasons.set(assetId, '');
  }
  for (const asset of rawAssets.filter((entry) => entry.excluded)) {
    const assetId = nonEmptyString(asset.assetId ?? asset.id);
    if (assetId && !exclusionReasons.has(assetId)) exclusionReasons.set(assetId, '');
  }
  const exclusions = [...exclusionReasons]
    .map(([assetId, reason]) => ({ assetId, reason }))
    .sort((left, right) => left.assetId.localeCompare(right.assetId));
  const excludedAssetIds = exclusions.map(({ assetId }) => assetId);
  return {
    projectId: nonEmptyString(input.projectId),
    batchId: nonEmptyString(input.batchId),
    batchVersionId: nonEmptyString(input.batchVersionId),
    ruleVersion: nonEmptyString(input.ruleVersion ?? input.allocationRuleVersion, BATCH_ALLOCATION_RULE_VERSION),
    seed: String(input.seed ?? '0'),
    fps: Math.max(1, finite(input.fps ?? defaults.fps, 24)),
    preset: presetIdentity(input.preset ?? input.outputPreset ?? nonEmptyString(defaults.preset ?? defaults.outputPreset, '9:16')),
    targetDurationUs: Math.max(derivedDuration, targetDurationUs),
    plans,
    assets: normalizedAssets,
    exclusions,
    excludedAssetIds,
    avoidAssetIds: new Set(),
    locks: [...arrayFrom(input.lockedSegments), ...arrayFrom(input.locks)] as AllocationLockInput[],
    musicTrackIds: arrayFrom(input.musicTrackIds ?? input.bgmTrackIds).map(String).filter(Boolean).sort(),
  };
}

function semanticScore(segment: NormalizedSegment, asset: NormalizedAsset, scene: NormalizedScene): number {
  const scores = segment.semanticScores;
  let score = 0;
  if (Array.isArray(scores)) score = finite(scores[scene.index], 0);
  else score = finite(scores[asset.assetId] ?? scores[`${asset.assetId}:${scene.index}`], 0);
  if (!score && segment.keywords.length && scene.labels.length) {
    const labels = scene.labels.map((value) => value.toLocaleLowerCase());
    const matched = segment.keywords.filter((keyword) => labels.some((label) => label.includes(keyword.toLocaleLowerCase()) || keyword.toLocaleLowerCase().includes(label)));
    score = matched.length / Math.max(1, segment.keywords.length);
  }
  return clamp(score || scene.qualityScore * 0.5);
}

function hookScore(segment: NormalizedSegment, asset: NormalizedAsset, scene: NormalizedScene): number {
  return clamp(segment.hookScores[asset.assetId] ?? segment.hookScores[`${asset.assetId}:${scene.index}`] ?? 0);
}

function overlapLength(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function intervalOverlaps(interval: { assetId: string; startUs: number; endUs: number }, used: UsedInterval[]): UsedInterval[] {
  return used.filter((entry) => entry.assetId === interval.assetId && overlapLength(interval.startUs, interval.endUs, entry.startUs, entry.endUs) > 0);
}

/**
 * 本成片已用的同源组与素材集合(同源软互斥的判定来源)。
 * 只统计本次成片：跨片与历史版本只参与复用打分，不能让历史素材获得
 * 「本片同一素材」豁免，也不能把历史窗口误当成本片已占用窗口。
 */
function usedShotGroupsInPlan(
  usedIntervals: UsedInterval[],
  planId: string,
  assetById: Map<string, NormalizedAsset>,
): { usedGroupKeys: Set<string>; usedAssetIds: Set<string> } {
  const usedGroupKeys = new Set<string>();
  const usedAssetIds = new Set<string>();
  for (const entry of usedIntervals) {
    if (entry.planId !== planId || entry.historical) continue;
    usedAssetIds.add(entry.assetId);
    const groupKey = assetById.get(entry.assetId)?.groupKey;
    if (groupKey) usedGroupKeys.add(groupKey);
  }
  return { usedGroupKeys, usedAssetIds };
}

/** 自动排片每张原图只选一个视频版本，同一视频的剪开片段不算新版本。 */
function conflictsWithUsedSource(
  asset: NormalizedAsset,
  usedGroupKeys: Set<string>,
  usedAssetIds: Set<string>,
): boolean {
  return usedGroupKeys.has(asset.groupKey) && !usedAssetIds.has(asset.assetId);
}

/** 场景范围内未被已用区间占用的空闲子区间(按起点升序)。 */
function freeSubIntervals(scene: NormalizedScene, used: UsedInterval[]): Array<[number, number]> {
  const free: Array<[number, number]> = [];
  let cursor = scene.startUs;
  for (const entry of used
    .filter((entry) => overlapLength(scene.startUs, scene.endUs, entry.startUs, entry.endUs) > 0)
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs)) {
    const start = Math.max(scene.startUs, entry.startUs);
    const end = Math.min(scene.endUs, entry.endUs);
    if (start > cursor) free.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (scene.endUs > cursor) free.push([cursor, scene.endUs]);
  // 旧版本的已用区间可能含小数微秒，取窗口内的整数范围，避免拼接继承小数边界。
  return free.map(([start, end]): [number, number] => [Math.ceil(start), Math.floor(end)])
    .filter(([start, end]) => end > start);
}

function lockForSegment(plan: NormalizedPlan, segment: NormalizedSegment, globalLocks: AllocationLockInput[]): AllocationLockInput | undefined {
  return [...plan.locks, ...globalLocks].find((lock) => {
    const lockPlanId = lock.planId ?? lock.outputPlanId;
    return (!lockPlanId || lockPlanId === plan.planId)
      && [segment.id, segment.sourceSegmentId].includes(lock.segmentId ?? lock.sentenceId ?? '');
  });
}

function normalizeExistingOutputs(value: unknown): ExistingOutput[] {
  if (!value || typeof value !== 'object') return [];
  const record = value as JsonRecord;
  const outputs = Array.isArray(record.outputs) ? record.outputs : Array.isArray(record.plans) ? record.plans : Array.isArray(value) ? value : [];
  return outputs.map((output) => {
    const item = asRecord(output);
    return {
      planId: nonEmptyString(item.planId ?? item.id),
      scriptSnapshotId: typeof item.scriptSnapshotId === 'string' ? item.scriptSnapshotId : null,
      ...(typeof item.semanticMatrixUsed === 'boolean' ? { semanticMatrixUsed: item.semanticMatrixUsed } : {}),
      title: typeof item.title === 'string' ? item.title : '',
      status: item.status === 'blocked' ? 'blocked' : 'available',
      warnings: arrayFrom(item.warnings).map(String),
      blockers: arrayFrom(item.blockers).map(String),
      arrangement: asRecord(item.arrangement) as ExistingOutput['arrangement'],
      clips: arrayFrom(item.clips) as AllocationClip[],
    };
  });
}

function createArrangement(
  normalized: NormalizedInput,
  plan: NormalizedPlan,
  clips: AllocationClip[],
  cover: { assetId: string | null; timeUs: number | null },
  musicTrackId: string | null,
  warnings: string[],
  blockers: string[],
): AllocationArrangement {
  const preset = normalized.preset;
  const uniqueWarnings = [...new Set(warnings)].sort();
  const uniqueBlockers = [...new Set(blockers)].sort();
  const segmentById = new Map(plan.segments.flatMap((segment) => [
    [segment.id, segment] as const,
    [segment.sourceSegmentId, segment] as const,
  ]));
  const clipsBySegment = new Map<string, AllocationClip[]>();
  for (const clip of clips) {
    const group = clipsBySegment.get(clip.sourceSegmentId) ?? [];
    group.push(clip);
    clipsBySegment.set(clip.sourceSegmentId, group);
  }
  // 字幕按句段切一次:同一 sourceSegmentId 的多个 clip(句段内拼接)合并
  // timeline 窗口,整句只切一次 cue,不会按 chunk 重复显示整句。
  const subtitleCues = [...clipsBySegment.entries()].flatMap(([sourceSegmentId, segmentClips]) => {
    const segment = segmentById.get(sourceSegmentId) ?? segmentById.get(segmentClips[0]!.segmentId);
    if (!segment?.text.trim()) return [];
    const parts = splitNarrationForDisplay(segment.text, { maxContentCharacters: 16 });
    if (parts.length === 0) return [];
    const weights = parts.map((part) => Math.max(1, Array.from(part.displayText.replace(/\s+/gu, '')).length));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const windowStartUs = Math.min(...segmentClips.map((clip) => clip.timelineStartUs));
    const windowEndUs = Math.max(...segmentClips.map((clip) => clip.timelineEndUs));
    const durationUs = windowEndUs - windowStartUs;
    let cursorUs = windowStartUs;
    return parts.map((part, index) => {
      const endUs = index === parts.length - 1
        ? windowEndUs
        : Math.max(cursorUs + 1, Math.round(cursorUs + durationUs * weights[index]! / totalWeight));
      const cue = {
        id: `subtitle:${segmentClips[0]!.clipId}:${index + 1}`,
        sourceSegmentId,
        text: part.displayText,
        startUs: cursorUs,
        endUs,
        timingSource: 'estimated' as const,
      };
      cursorUs = endUs;
      return cue;
    });
  });
  return {
    schemaVersion: BATCH_ALLOCATION_SCHEMA_VERSION,
    preset,
    fps: normalized.fps,
    targetDurationUs: plan.targetDurationUs,
    clips,
    cover,
    colorSnapshots: Object.fromEntries(normalized.assets
      .filter((asset) => clips.some((clip) => clip.assetId === asset.assetId))
      .map((asset) => [asset.assetId, asset.colorSnapshot])),
    audio: { ready: false, productionReady: false, status: 'pending', reason: '联合分配只登记画面，尚未合成口播音频' },
    // 口播先于分配:权威表已核验的口播(含 storage 相对路径)直接烤进
    // arrangement,预览/编辑视图与渲染 seam 读到同一份快照,不再依赖
    // 执行器事后就地升级。无已核验口播(失败/未生成/无路径)保留占位。
    narration: plan.narration?.audioRelativePath
      ? {
        ready: true,
        productionReady: true,
        status: 'ready',
        durationUs: plan.narration.durationUs,
        reason: '',
        schemaVersion: BATCH_NARRATION_SCHEMA_VERSION,
        mode: 'local_ready' as const,
        audioRelativePath: plan.narration.audioRelativePath,
        audioFingerprint: plan.narration.audioFingerprint,
        segments: plan.narration.segments,
        ...(plan.narration.wordTimings?.length ? { wordTimings: plan.narration.wordTimings } : {}),
      }
      : { ready: false, productionReady: false, status: 'pending', durationUs: null, reason: '联合分配只登记画面，尚未合成或核验口播时长' },
    subtitle: {
      ready: subtitleCues.length > 0,
      productionReady: false,
      status: subtitleCues.length > 0 ? 'estimated' : 'pending',
      cues: subtitleCues,
    },
    music: { trackId: musicTrackId },
    warnings: uniqueWarnings,
    blockers: uniqueBlockers,
  };
}

interface StitchCandidate {
  asset: NormalizedAsset;
  scene: NormalizedScene;
  startUs: number;
  lengthUs: number;
  score: number;
  tie: number;
}

/**
 * 句段内拼接兜底:单区间装不下句段时,用语义最佳的场景 chunk 连续填满句段
 * 时间线(与单条混剪的多镜头拼接一致)。打分沿用单区间公式;空闲区间耗尽
 * 后外部素材允许重叠兜底。已知原图的素材保持同源互斥且不循环已用窗口；
 * 自动排不满则报告素材不足，手动编辑仍可继续。
 */
function stitchSegment(
  normalized: NormalizedInput,
  plan: NormalizedPlan,
  segment: NormalizedSegment,
  segmentIndex: number,
  availableAssets: NormalizedAsset[],
  usedIntervals: UsedInterval[],
  usedOpeningAssets: Set<string>,
  clips: AllocationClip[],
  warnings: string[],
  blockers: string[],
  reservedIntervals: UsedInterval[],
): void {
  const durationUs = Math.max(1, segment.endUs - segment.startUs);
  const stitchAssetById = new Map(normalized.assets.map((asset) => [asset.assetId, asset]));
  let filledUs = 0;
  let part = 0;
  let overlapFallbackUsed = false;
  while (filledUs < durationUs) {
    const remainingUs = durationUs - filledUs;
    // 每轮重建:上一 chunk 已登记占用,同源组集合随之收紧。
    const { usedGroupKeys, usedAssetIds } = usedShotGroupsInPlan(usedIntervals, plan.planId, stitchAssetById);
    const candidates: StitchCandidate[] = [];
    let fallbackCandidates: StitchCandidate[] = [];
    // 先避开全批区间，再允许跨片复用；仅未知原图的外部素材可重叠兜底。
    for (const scope of ['batch', 'plan', 'none'] as const) {
      const scopedCandidates: StitchCandidate[] = [];
      for (const asset of availableAssets) {
        if (conflictsWithUsedSource(asset, usedGroupKeys, usedAssetIds)) continue;
        for (const scene of asset.scenes) {
          const used = [
            ...usedIntervals.filter((entry) => entry.assetId === asset.assetId
              && (scope === 'batch' || ((scope === 'plan' || !asset.groupKey.startsWith('asset:')) && entry.planId === plan.planId && !entry.historical))),
            ...reservedIntervals.filter(entry => entry.assetId === asset.assetId),
          ];
          for (const [subStartUs, subEndUs] of freeSubIntervals(scene, used)) {
            const lengthUs = Math.min(remainingUs, subEndUs - subStartUs);
            if (lengthUs <= 0) continue;
            const overlap = intervalOverlaps({ assetId: asset.assetId, startUs: subStartUs, endUs: subStartUs + lengthUs }, usedIntervals)
              .reduce((sum, entry) => sum + overlapLength(subStartUs, subStartUs + lengthUs, entry.startUs, entry.endUs), 0);
            const semantic = semanticScore(segment, asset, scene);
            const hook = segmentIndex === 0 && part === 0 ? hookScore(segment, asset, scene) : 0;
            const sameOpening = segmentIndex === 0 && part === 0 && usedOpeningAssets.has(asset.assetId);
            const openingBonus = segmentIndex === 0 && part === 0 && asset.role === 'opening' ? 50 : 0;
            const openingPenalty = segmentIndex > 0 && asset.role === 'opening' ? 20 : 0;
            const reuseCount = usedIntervals.filter((entry) => entry.assetId === asset.assetId).length;
            scopedCandidates.push({
              asset,
              scene,
              startUs: subStartUs,
              lengthUs,
              score: semantic * 100 + hook * 8 + scene.qualityScore * 2 + openingBonus - openingPenalty - reuseCount * 3 - overlap / Math.max(1, remainingUs) * 30 - (sameOpening ? 20 : 0) - (normalized.avoidAssetIds.has(asset.assetId) ? REALLOCATION_AVOID_PENALTY : 0),
              tie: stableHash(`${normalized.seed}:${plan.planId}:${segment.id}:${asset.assetId}:${scene.index}:part:${part}`),
            });
          }
        }
      }
      if (scopedCandidates.length) {
        if (segmentIndex === 0 && part === 0) {
          const openings = scopedCandidates.filter(entry => entry.asset.role === 'opening');
          if (openings.length) { candidates.push(...openings); break; }
          if (!fallbackCandidates.length) fallbackCandidates = scopedCandidates;
          continue; // 开场允许跨成片复用，继续找下一复用层级。
        }
        candidates.push(...scopedCandidates);
        break;
      }
    }
    if (!candidates.length) candidates.push(...fallbackCandidates);
    if (!candidates.length) break;
    candidates.sort((a, b) => b.score - a.score || b.lengthUs - a.lengthUs || a.tie - b.tie || a.asset.assetId.localeCompare(b.asset.assetId) || a.startUs - b.startUs);
    const chunk = candidates[0]!;
    if (intervalOverlaps({ assetId: chunk.asset.assetId, startUs: chunk.startUs, endUs: chunk.startUs + chunk.lengthUs }, usedIntervals).length) {
      overlapFallbackUsed = true;
    }
    part += 1;
    const clip: AllocationClip = {
      clipId: `${plan.planId}:clip:${segment.id}:part:${part}`,
      segmentId: segment.id,
      sourceSegmentId: segment.sourceSegmentId,
      assetId: chunk.asset.assetId,
      contentFingerprint: chunk.asset.fingerprint,
      sourceStartUs: chunk.startUs,
      sourceEndUs: chunk.startUs + chunk.lengthUs,
      timelineStartUs: segment.startUs + filledUs,
      timelineEndUs: segment.startUs + filledUs + chunk.lengthUs,
      locked: false,
      reason: 'semantic_stitch_fallback',
      semanticScore: semanticScore(segment, chunk.asset, chunk.scene),
      sceneIndex: chunk.scene.index,
    };
    clips.push(clip);
    usedIntervals.push({ assetId: chunk.asset.assetId, startUs: clip.sourceStartUs, endUs: clip.sourceEndUs, planId: plan.planId, segmentId: segment.id });
    if (segmentIndex === 0) usedOpeningAssets.add(chunk.asset.assetId);
    filledUs += chunk.lengthUs;
  }
  if (overlapFallbackUsed) warnings.push(`source-overlap:${segment.id}`);
  if (filledUs < durationUs) blockers.push('不同原图的可用画面不足，自动排片未完成；请补充素材、缩短脚本或手动调整');
  if (filledUs >= durationUs) warnings.push(`stitched-segment:${segment.id}`);
}

/** 一次匹配的目标单元:整句(未拆分/无词级时间戳/锁定)或 TTS 感知子单元。 */
interface PlanMatchUnit {
  unitId: string;
  sourceSegmentId: string;
  text: string;
  startUs: number;
  endUs: number;
  /** 母句在 plan.segments 里的序号:开场/钩子/首镜语义都按母句算 */
  segmentIndex: number;
  /** 母句(语义分与锁定的权威来源) */
  segment: NormalizedSegment;
}

/**
 * 复用单条混剪的 buildTtsAwareMatchSentences(不复制实现),把长句在真实
 * 词边界上切成最多 8 个视觉单元。子单元继承母句的语义分;无词级时间戳的
 * 老快照自然返回原句,退回 1 句 1 镜头;锁定句整句保留不做拆分。
 */
function buildPlanMatchUnits(plan: NormalizedPlan, normalized: NormalizedInput): PlanMatchUnit[] {
  const wordTimings = plan.narration?.wordTimings;
  const lockedSegmentIds = new Set(
    [...plan.locks, ...normalized.locks]
      .map((lock) => lock.segmentId ?? lock.sentenceId ?? '')
      .filter(Boolean),
  );
  const pushWhole = (units: PlanMatchUnit[], segment: NormalizedSegment, segmentIndex: number) => {
    units.push({
      unitId: segment.id,
      sourceSegmentId: segment.sourceSegmentId,
      text: segment.text,
      startUs: segment.startUs,
      endUs: segment.endUs,
      segmentIndex,
      segment,
    });
  };
  if (!wordTimings || wordTimings.length === 0) {
    return plan.segments.map((segment, segmentIndex) => {
      const units: PlanMatchUnit[] = [];
      pushWhole(units, segment, segmentIndex);
      return units[0]!;
    });
  }
  const sceneCount = normalized.assets.reduce((sum, asset) => sum + asset.scenes.length, 0);
  const maxSceneDurationUs = normalized.assets.reduce(
    (max, asset) => Math.max(max, ...asset.scenes.map((scene) => scene.endUs - scene.startUs)),
    0,
  );
  // 必须逐句调用：全局一次性重排会在词边界上另起新边界，与未拆分句的原始
  // 口播窗口不重合，混用两套边界必然产生缺口/重叠（renderer 会拒绝）。
  // 逐句调用时单元窗口铺满该句自身区间，句间连续性由句段边界天然保证。
  const refinedBySegment = new Map(
    plan.segments.map((segment) => [
      segment.id,
      buildTtsAwareMatchSentences({
        segments: [{
          id: segment.id,
          text: segment.text,
          startUs: segment.startUs,
          endUs: segment.endUs,
        }],
        wordTimings,
        maxSceneDurationUs,
        availableSceneCount: sceneCount,
      }),
    ] as const),
  );
  const units: PlanMatchUnit[] = [];
  for (const [segmentIndex, segment] of plan.segments.entries()) {
    if (lockedSegmentIds.has(segment.id) || lockedSegmentIds.has(segment.sourceSegmentId)) {
      pushWhole(units, segment, segmentIndex);
      continue;
    }
    const matching = (refinedBySegment.get(segment.id) ?? [])
      .filter((unit) => unit.sourceSegmentId === segment.id)
      .sort((left, right) => left.startUs - right.startUs);
    if (matching.length <= 1) {
      pushWhole(units, segment, segmentIndex);
      continue;
    }
    matching.forEach((unit, unitIndex) => {
      units.push({
        unitId: `${segment.id}:unit:${unitIndex + 1}`,
        sourceSegmentId: segment.sourceSegmentId,
        text: unit.text,
        startUs: unit.startUs,
        endUs: unit.endUs,
        segmentIndex,
        segment,
      });
    });
  }
  return units;
}

function assignOne(
  normalized: NormalizedInput,
  frozenPlan: NormalizedPlan,
  planIndex: number,
  usedIntervals: UsedInterval[],
  usedOpeningAssets: Set<string>,
  fixedOutputs: ExistingOutput[],
): AllocationOutput {
  // 预计时长均分时按累计边界取整，不能逐句取整后累加。保留原始输入指纹，
  // 防止旧批次恢复时生成新版本，覆盖用户已调整的安排。
  const plan: NormalizedPlan = frozenPlan.narration ? frozenPlan : {
    ...frozenPlan,
    targetDurationUs: Math.round(frozenPlan.targetDurationUs),
    segments: frozenPlan.segments.map(segment => ({
      ...segment, startUs: Math.round(segment.startUs), endUs: Math.round(segment.endUs),
    })),
  };
  const availableAssets = normalized.assets.filter((asset) => !normalized.excludedAssetIds.includes(asset.assetId));
  const assetById = new Map(normalized.assets.map((asset) => [asset.assetId, asset]));
  const warnings: string[] = [];
  const blockers: string[] = [];
  let clips: AllocationClip[] = [];
  const planLocks = plan.locks;

  if (plan.segments.length === 0) blockers.push('script-segments-missing');

  for (const asset of availableAssets) {
    if (asset.analysisFallback) warnings.push(`analysis-fallback:${asset.assetId}`);
  }

  const knownSegmentIds = new Set(plan.segments.map((segment) => segment.id));
  for (const lock of [...planLocks, ...normalized.locks]) {
    const lockPlanId = lock.planId ?? lock.outputPlanId;
    if ((lockPlanId == null || lockPlanId === plan.planId)
      && !knownSegmentIds.has(lock.segmentId ?? lock.sentenceId ?? '')) {
      blockers.push(`locked-conflict:${lock.segmentId ?? lock.sentenceId ?? 'unknown'}`);
    }
  }

  const fixedForPlan = fixedOutputs.find((output) => output.planId === plan.planId);
  const fixedClips = fixedForPlan?.arrangement?.clips ?? fixedForPlan?.clips ?? [];
  if (fixedClips.length) {
    for (const clip of fixedClips) {
      if (!clip.assetId) continue;
      usedIntervals.push({ assetId: clip.assetId, startUs: clip.sourceStartUs, endUs: clip.sourceEndUs, planId: plan.planId, segmentId: clip.segmentId });
      if (clip.timelineStartUs === 0) usedOpeningAssets.add(clip.assetId);
    }
  }

  const units = buildPlanMatchUnits(plan, normalized);
  // 提前保留人工锁定的版本和源区间；自动部分不能抢用或补入其同源兄弟。
  const reservedAssets = units.flatMap(unit => {
    const lock = lockForSegment(plan, unit.segment, normalized.locks);
    const asset = assetById.get(lock?.assetId ?? lock?.assetKey ?? '');
    return asset ? [asset] : [];
  });
  const allocatableAssets = availableAssets.filter(asset => !reservedAssets.some(reserved => (
    reserved.groupKey === asset.groupKey && reserved.assetId !== asset.assetId
  )));
  const reservedIntervals: UsedInterval[] = units.flatMap(unit => {
    const lock = lockForSegment(plan, unit.segment, normalized.locks);
    return lock ? [{ assetId: lock.assetId ?? lock.assetKey ?? '',
      startUs: finite(lock.sourceStartUs ?? lock.startUs, -1),
      endUs: finite(lock.sourceEndUs ?? lock.endUs, -1),
      planId: plan.planId, segmentId: unit.segment.id }] : [];
  });
  // 有单元匹配失败的母句回退整句拼接:先清掉该句已产出的单元镜头,
  // 再按既有 stitchSegment 整句兜底(与 T8 前行为一致,不修改拼接逻辑)。
  const stitchFallbackSegmentIndexes = new Set<number>();
  const stitchedOpeningSegments = new Set<number>();
  for (const unit of units) {
    const segmentIndex = unit.segmentIndex;
    if (stitchedOpeningSegments.has(segmentIndex)) continue;
    const segment = unit.segment;
    const durationUs = Math.max(1, unit.endUs - unit.startUs);
    const lock = lockForSegment(plan, segment, normalized.locks);
    if (lock) {
      const lockAssetId = lock.assetId ?? lock.assetKey ?? '';
      const asset = assetById.get(lockAssetId);
      const sourceStartUs = finite(lock.sourceStartUs ?? lock.startUs, -1);
      const sourceEndUs = finite(lock.sourceEndUs ?? lock.endUs, -1);
      const validAsset = asset && !normalized.excludedAssetIds.includes(lockAssetId);
      const validRange = validAsset && sourceStartUs >= 0 && sourceEndUs > sourceStartUs
        && sourceEndUs - sourceStartUs === durationUs
        && sourceEndUs <= asset.durationUs
        && asset.scenes.some((scene) => sourceStartUs >= scene.startUs && sourceEndUs <= scene.endUs);
      if (!validAsset || !validRange) {
        blockers.push(`locked-conflict:${segment.id}`);
        continue;
      }
      if (lock.contentFingerprint && asset.fingerprint && lock.contentFingerprint !== asset.fingerprint) {
        blockers.push(`locked-content-changed:${segment.id}`);
        continue;
      }
      const existingLockOverlap = intervalOverlaps({ assetId: asset.assetId, startUs: sourceStartUs, endUs: sourceEndUs }, usedIntervals)
        .some((entry) => entry.planId !== plan.planId || entry.segmentId !== segment.id);
      if (existingLockOverlap) {
        blockers.push(`locked-overlap:${segment.id}`);
        continue;
      }
      const clip: AllocationClip = {
        clipId: `${plan.planId}:clip:${segment.id}`,
        segmentId: segment.id,
        sourceSegmentId: segment.sourceSegmentId,
        assetId: asset.assetId,
        contentFingerprint: asset.fingerprint,
        sourceStartUs,
        sourceEndUs,
        timelineStartUs: segment.startUs,
        timelineEndUs: segment.endUs,
        locked: true,
        reason: 'manual_lock',
        semanticScore: semanticScore(segment, asset, asset.scenes[0] ?? { startUs: sourceStartUs, endUs: sourceEndUs, qualityScore: 0.5, labels: [], index: 0 }),
      };
      clips.push(clip);
      usedIntervals.push({ assetId: asset.assetId, startUs: sourceStartUs, endUs: sourceEndUs, planId: plan.planId, segmentId: segment.id });
      if (segmentIndex === 0) usedOpeningAssets.add(asset.assetId);
      continue;
    }

    const candidates: Array<{ asset: NormalizedAsset; scene: NormalizedScene; startUs: number; endUs: number; score: number; overlap: number; sameOpening: boolean; tie: number }> = [];
    // 每个单元重建:上一单元选中已登记占用,同源组集合随之收紧。
    const { usedGroupKeys, usedAssetIds } = usedShotGroupsInPlan(usedIntervals, plan.planId, assetById);
    for (const asset of allocatableAssets) {
      if (conflictsWithUsedSource(asset, usedGroupKeys, usedAssetIds)) continue;
      for (const scene of asset.scenes) {
        const minStart = Math.ceil(scene.startUs);
        const maxStart = Math.floor(scene.endUs) - durationUs;
        if (maxStart < minStart || asset.durationUs < durationUs) continue;
        const base = minStart + Math.floor((maxStart - minStart) / 2);
        const offset = stableHash(`${normalized.seed}:${plan.planId}:${unit.unitId}:${asset.assetId}:${scene.index}`) % (maxStart - minStart + 1);
        for (const startUs of new Set([minStart, base, maxStart, minStart + offset])) {
          const endUs = startUs + durationUs;
          if (intervalOverlaps({ assetId: asset.assetId, startUs, endUs }, reservedIntervals).length) continue;
          const overlaps = intervalOverlaps({ assetId: asset.assetId, startUs, endUs }, usedIntervals);
          if (!asset.groupKey.startsWith('asset:') && overlaps.some(entry => entry.planId === plan.planId && !entry.historical)) continue;
          const overlap = overlaps.reduce((sum, entry) => sum + overlapLength(startUs, endUs, entry.startUs, entry.endUs), 0);
          const semantic = semanticScore(segment, asset, scene);
          const hook = segmentIndex === 0 ? hookScore(segment, asset, scene) : 0;
          const sameOpening = segmentIndex === 0 && usedOpeningAssets.has(asset.assetId);
          const openingBonus = segmentIndex === 0 && asset.role === 'opening' ? 50 : 0;
          const openingPenalty = segmentIndex > 0 && asset.role === 'opening' ? 20 : 0;
          const reuseCount = usedIntervals.filter((entry) => entry.assetId === asset.assetId).length;
          candidates.push({
            asset,
            scene,
            startUs,
            endUs,
            score: semantic * 100 + hook * 8 + scene.qualityScore * 2 + openingBonus - openingPenalty - reuseCount * 3 - overlap / Math.max(1, durationUs) * 30 - (sameOpening ? 20 : 0) - (normalized.avoidAssetIds.has(asset.assetId) ? REALLOCATION_AVOID_PENALTY : 0),
            overlap,
            sameOpening,
            tie: stableHash(`${normalized.seed}:${plan.planId}:${unit.unitId}:${asset.assetId}:${scene.index}:${startUs}`),
          });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.overlap - b.overlap || a.tie - b.tie || a.asset.assetId.localeCompare(b.asset.assetId) || a.startUs - b.startUs);
    const preferred = candidates.filter((entry) => !intervalOverlaps({ assetId: entry.asset.assetId, startUs: entry.startUs, endUs: entry.endUs }, usedIntervals)
        .some((used) => used.planId === plan.planId && !used.historical));
    // 专用开场先选角色，再在角色内按语义/复用分散；正文高分或零重叠不能抢首镜。
    const openingCandidates = segmentIndex === 0 && unit.startUs === segment.startUs
      ? candidates.filter(entry => entry.asset.role === 'opening') : [];
    if (segmentIndex === 0 && unit.startUs === segment.startUs && !openingCandidates.length
      && allocatableAssets.some(asset => asset.role === 'opening' && !conflictsWithUsedSource(asset, usedGroupKeys, usedAssetIds)
        && asset.scenes.some(scene => freeSubIntervals(scene, reservedIntervals.filter(entry => entry.assetId === asset.assetId)).some(([start, end]) => end - start >= 500_000)))) {
      stitchSegment(normalized, plan, segment, segmentIndex, allocatableAssets, usedIntervals, usedOpeningAssets, clips, warnings, blockers, reservedIntervals);
      stitchedOpeningSegments.add(segmentIndex);
      continue;
    }
    const ranked = openingCandidates.length ? openingCandidates : preferred.length ? preferred : candidates;
    const candidate = ranked.find((entry) => entry.overlap === 0) ?? ranked[0];
    if (!candidate) {
      // 单区间装不下单元:素材池全空/无场景才保留 blocker,否则整句回退拼接兜底。
      const poolEmpty = availableAssets.length === 0 || availableAssets.every((asset) => asset.scenes.length === 0);
      if (poolEmpty) {
        blockers.push(`no-legal-media:${unit.unitId}`);
        continue;
      }
      stitchFallbackSegmentIndexes.add(segmentIndex);
      continue;
    }
    const semantic = semanticScore(segment, candidate.asset, candidate.scene);
    const avoided = normalized.avoidAssetIds.has(candidate.asset.assetId);
    const reason = candidate.overlap > 0
      ? 'reuse-overlap-fallback'
      : avoided
        ? 'previous-version-reuse-fallback'
        : semantic < 0.35
          ? 'semantic-backoff'
          : candidate.sameOpening
            ? 'opening-reuse-fallback'
            : 'semantic_primary';
    if (candidate.overlap > 0) warnings.push(`source-overlap:${unit.unitId}`);
    if (avoided) warnings.push(`previous-version-reused:${unit.unitId}`);
    if (semantic < 0.35) warnings.push(`semantic-degraded:${unit.unitId}`);
    if (candidate.sameOpening) warnings.push(`opening-reused:${unit.unitId}`);
    const clip: AllocationClip = {
      clipId: `${plan.planId}:clip:${unit.unitId}`,
      segmentId: unit.unitId,
      sourceSegmentId: unit.sourceSegmentId,
      assetId: candidate.asset.assetId,
      contentFingerprint: candidate.asset.fingerprint,
      sourceStartUs: candidate.startUs,
      sourceEndUs: candidate.endUs,
      timelineStartUs: unit.startUs,
      timelineEndUs: unit.endUs,
      locked: false,
      reason,
      semanticScore: semantic,
      sceneIndex: candidate.scene.index,
    };
    clips.push(clip);
    usedIntervals.push({ assetId: candidate.asset.assetId, startUs: candidate.startUs, endUs: candidate.endUs, planId: plan.planId, segmentId: unit.unitId });
    if (segmentIndex === 0) usedOpeningAssets.add(candidate.asset.assetId);
  }

  for (const segmentIndex of stitchFallbackSegmentIndexes) {
    const segment = plan.segments[segmentIndex];
    const removedIds = new Set(clips.filter(clip => clip.sourceSegmentId === segment.sourceSegmentId).map(clip => clip.segmentId));
    clips = clips.filter((clip) => clip.sourceSegmentId !== segment.sourceSegmentId);
    // 撤下的子句不能继续占用本片可用的源区间。
    for (let index = usedIntervals.length - 1; index >= 0; index--) {
      const used = usedIntervals[index];
      if (used.planId === plan.planId && !used.historical && removedIds.has(used.segmentId)) usedIntervals.splice(index, 1);
    }
    stitchSegment(normalized, plan, segment, segmentIndex, allocatableAssets, usedIntervals, usedOpeningAssets, clips, warnings, blockers, reservedIntervals);
  }

  const coverCandidates = plan.coverAssetIds.length ? plan.coverAssetIds : availableAssets.map((asset) => asset.assetId);
  const coverPoolAll = coverCandidates
    .map((assetId) => assetById.get(assetId))
    .filter((asset): asset is NormalizedAsset => Boolean(asset))
    .sort((a, b) => {
      const aUsed = usedOpeningAssets.has(a.assetId) ? 1 : 0;
      const bUsed = usedOpeningAssets.has(b.assetId) ? 1 : 0;
      return aUsed - bUsed || a.assetId.localeCompare(b.assetId);
    });
  // 换一批画面时封面同样避开当前版本素材;池子耗尽才回退全池。
  const preferredCoverPool = normalized.avoidAssetIds.size
    ? coverPoolAll.filter((asset) => !normalized.avoidAssetIds.has(asset.assetId))
    : coverPoolAll;
  const coverPool = preferredCoverPool.length ? preferredCoverPool : coverPoolAll;
  const coverAsset = coverPool.length ? coverPool[planIndex % coverPool.length] : undefined;
  const coverTimeUs = coverAsset
    ? (coverAsset.coverFrameTimesUs[planIndex % Math.max(1, coverAsset.coverFrameTimesUs.length)] ?? Math.min(coverAsset.durationUs, Math.max(0, Math.round(coverAsset.durationUs * 0.15))))
    : null;
  if (!coverAsset) warnings.push('cover-unavailable');
  const musicPool = plan.musicTrackIds.length ? plan.musicTrackIds : normalized.musicTrackIds;
  const musicTrackId = musicPool.length ? musicPool[planIndex % musicPool.length] ?? null : null;
  const arrangement = createArrangement(normalized, plan, clips, { assetId: coverAsset?.assetId ?? null, timeUs: coverTimeUs }, musicTrackId, warnings, blockers);
  return {
    planId: plan.planId,
    scriptSnapshotId: plan.scriptSnapshotId,
    semanticMatrixUsed: plan.segments.some(segment => Object.keys(segment.semanticScores).length > 0),
    title: plan.title,
    status: arrangement.blockers.length ? 'blocked' : 'available',
    arrangement,
    warnings: arrangement.warnings,
    blockers: arrangement.blockers,
  };
}

function differenceSummary(outputs: AllocationOutput[]): AllocationDifferencePair[] {
  const differences: AllocationDifferencePair[] = [];
  for (let leftIndex = 0; leftIndex < outputs.length; leftIndex += 1) {
    const left = outputs[leftIndex];
    for (let rightIndex = leftIndex + 1; rightIndex < outputs.length; rightIndex += 1) {
      const right = outputs[rightIndex];
      const leftClips = left.arrangement.clips;
      const rightClips = right.arrangement.clips;
      const comparable = Math.min(leftClips.length, rightClips.length);
      const sameTimelineCount = leftClips.filter((clip, index) => {
        const other = rightClips[index];
        return Boolean(other && clip.assetId === other.assetId && clip.sourceStartUs === other.sourceStartUs && clip.sourceEndUs === other.sourceEndUs);
      }).length;
      const overlapTotal = leftClips.reduce((sum, clip, index) => {
        const other = rightClips[index];
        return sum + (other && clip.assetId === other.assetId ? overlapLength(clip.sourceStartUs, clip.sourceEndUs, other.sourceStartUs, other.sourceEndUs) : 0);
      }, 0);
      const leftDuration = leftClips.reduce((sum, clip) => sum + clip.sourceEndUs - clip.sourceStartUs, 0);
      const rightDuration = rightClips.reduce((sum, clip) => sum + clip.sourceEndUs - clip.sourceStartUs, 0);
      const materialSetLeft = new Set(leftClips.map((clip) => clip.assetId));
      const materialSetRight = new Set(rightClips.map((clip) => clip.assetId));
      const union = new Set([...materialSetLeft, ...materialSetRight]);
      const intersection = [...materialSetLeft].filter((assetId) => materialSetRight.has(assetId)).length;
      differences.push({
        leftPlanId: left.planId,
        rightPlanId: right.planId,
        identicalTimeline: comparable > 0 && sameTimelineCount === comparable && leftClips.length === rightClips.length,
        sameOpening: leftClips[0]?.assetId === rightClips[0]?.assetId && leftClips[0]?.sourceStartUs === rightClips[0]?.sourceStartUs,
        sourceOverlapRatio: Math.min(1, overlapTotal / Math.max(1, Math.max(leftDuration, rightDuration))),
        materialOverlapRatio: union.size ? intersection / union.size : 0,
        sameCover: left.arrangement.cover.assetId === right.arrangement.cover.assetId && left.arrangement.cover.timeUs === right.arrangement.cover.timeUs,
        sameMusic: left.arrangement.music.trackId === right.arrangement.music.trackId,
      });
    }
  }
  return differences;
}

function buildResult(normalized: NormalizedInput, outputs: AllocationOutput[]): AllocationResult {
  const differences = differenceSummary(outputs);
  const assetUsage: Record<string, number> = {};
  let forcedReuseCount = 0;
  let semanticDegradationCount = 0;
  for (const output of outputs) {
    for (const clip of output.arrangement.clips) {
      assetUsage[clip.assetId] = (assetUsage[clip.assetId] ?? 0) + 1;
      if (clip.reason.includes('reuse') || clip.reason.includes('overlap')) forcedReuseCount += 1;
      if (clip.reason.includes('degraded') || clip.reason.includes('backoff')) semanticDegradationCount += 1;
    }
  }
  const warnings = [...new Set(outputs.flatMap((output) => output.warnings))].sort();
  const blockers = [...new Set(outputs.flatMap((output) => output.blockers))].sort();
  const availableCount = outputs.filter((output) => output.status === 'available').length;
  return {
    schemaVersion: BATCH_ALLOCATION_SCHEMA_VERSION,
    ruleVersion: normalized.ruleVersion,
    seed: normalized.seed,
    inputFingerprint: digest({
      projectId: normalized.projectId,
      batchId: normalized.batchId,
      batchVersionId: normalized.batchVersionId,
      ruleVersion: normalized.ruleVersion,
      seed: normalized.seed,
      fps: normalized.fps,
      preset: normalized.preset,
      targetDurationUs: normalized.targetDurationUs,
      plans: normalized.plans,
      assets: normalized.assets,
      exclusions: normalized.exclusions,
      locks: normalized.locks,
      musicTrackIds: normalized.musicTrackIds,
    }),
    status: blockers.length === 0 ? 'completed' : availableCount > 0 ? 'partial' : 'blocked',
    outputs,
    plans: outputs,
    summary: {
      planCount: outputs.length,
      availableCount,
      blockedCount: outputs.length - availableCount,
      assetUsage: Object.fromEntries(Object.entries(assetUsage).sort(([left], [right]) => left.localeCompare(right))),
      differences,
      forcedReuseCount,
      semanticDegradationCount,
    },
    exclusions: normalized.exclusions,
    warnings,
    blockers,
  };
}

function scoreWholeBatch(outputs: AllocationOutput[]): number {
  const available = outputs.filter(({ status }) => status === 'available').length;
  const blockerCount = outputs.reduce((sum, output) => sum + output.blockers.length, 0);
  const warningCount = outputs.reduce((sum, output) => sum + output.warnings.length, 0);
  const semantic = outputs.reduce((sum, output) => (
    sum + output.arrangement.clips.reduce((clipSum, clip) => clipSum + clip.semanticScore, 0)
  ), 0);
  const overlapUs = outputs.reduce((sum, output) => sum + output.arrangement.clips
    .filter(({ reason }) => reason.includes('overlap'))
    .reduce((clipSum, clip) => clipSum + clip.sourceEndUs - clip.sourceStartUs, 0), 0);
  // 可用条数和合法性是硬目标；其后才比较整批语义质量与降级/复用。
  return available * 1_000_000_000
    - blockerCount * 100_000_000
    + Math.round(semantic * 1_000_000)
    - warningCount * 10_000
    - Math.round(overlapUs / 1_000);
}

function candidatePlanOrders(plans: NormalizedPlan[]): NormalizedPlan[][] {
  if (plans.length <= 1) return [plans];
  const candidates: NormalizedPlan[][] = [];
  const seen = new Set<string>();
  const add = (candidate: NormalizedPlan[]) => {
    const identity = candidate.map(({ planId }) => planId).join('\u0000');
    if (!seen.has(identity)) {
      seen.add(identity);
      candidates.push(candidate);
    }
  };
  add(plans);
  add([...plans].reverse());
  // 小批次穷举计划顺序，避免先处理的计划抢走后续计划唯一的高质量素材。
  // 大批次采用所有轮转及其逆序，保持有界成本，同时仍在整批得分后择优。
  if (plans.length <= 6) {
    const permute = (prefix: NormalizedPlan[], remaining: NormalizedPlan[]) => {
      if (remaining.length === 0) {
        add(prefix);
        return;
      }
      for (let index = 0; index < remaining.length; index += 1) {
        permute([...prefix, remaining[index]!], [...remaining.slice(0, index), ...remaining.slice(index + 1)]);
      }
    };
    permute([], plans);
  } else {
    for (let index = 1; index < plans.length; index += 1) {
      const rotated = [...plans.slice(index), ...plans.slice(0, index)];
      add(rotated);
      add([...rotated].reverse());
    }
  }
  return candidates;
}

/** 全批一次展开并求优,所有计划共享素材/区间/开头使用账本。 */
export function allocateBatch(input: FrozenBatchInput): AllocationResult {
  const normalized = normalizeInput(input);
  const fixedOutputs = normalizeExistingOutputs((input as JsonRecord).currentAllocation ?? (input as JsonRecord).existingAllocation);
  const originalIndex = new Map(normalized.plans.map((plan, index) => [plan.planId, index]));
  let best: { score: number; identity: string; outputs: AllocationOutput[] } | null = null;
  for (const planOrder of candidatePlanOrders(normalized.plans)) {
    const usedIntervals: UsedInterval[] = [];
    const usedOpeningAssets = new Set<string>();
    const assigned = planOrder.map((plan) => assignOne(
      normalized,
      plan,
      originalIndex.get(plan.planId) ?? 0,
      usedIntervals,
      usedOpeningAssets,
      fixedOutputs,
    ));
    const byPlan = new Map(assigned.map((output) => [output.planId, output]));
    const outputs = normalized.plans.map((plan) => byPlan.get(plan.planId)!);
    const score = scoreWholeBatch(outputs);
    const identity = planOrder.map(({ planId }) => planId).join('\u0000');
    if (!best || score > best.score || (score === best.score && identity < best.identity)) {
      best = { score, identity, outputs };
    }
  }
  return buildResult(normalized, best?.outputs ?? []);
}

/**
 * 单条重分配:currentAllocation 中的非目标计划作为固定占用,只重算目标计划。
 * 返回仍包含完整批次结果,便于页面显示差异;持久化 seam 只应写入 targetOutputPlanId。
 * historyArrangements 应传目标计划历史所有版本的 arrangement(含当前版本):
 * 避让集覆盖这些版本用过的素材与封面,连续「换一批画面」不会在两批画面间来回切换。
 */
export function reallocateOutput(
  input: FrozenBatchInput,
  currentAllocation: AllocationResult | unknown,
  targetOutputPlanId: string,
  reason?: string,
  historyArrangements?: unknown[],
): AllocationResult {
  // The reason is audit context owned by the persistence layer; allocation
  // remains a pure function of the frozen input and seed.
  void reason;
  const currentOutputs = normalizeExistingOutputs(currentAllocation);
  const targetCurrentOutput = currentOutputs.find((output) => output.planId === targetOutputPlanId);
  const currentClips = (targetCurrentOutput?.arrangement?.clips ?? targetCurrentOutput?.clips ?? [])
    .filter((clip) => clip && typeof clip.assetId === 'string' && Boolean(clip.assetId));
  const retainedLocks = currentClips
    .filter((clip) => clip.locked)
    .map((clip) => ({
      planId: targetOutputPlanId,
      segmentId: clip.segmentId,
      assetId: clip.assetId,
      contentFingerprint: clip.contentFingerprint,
      sourceStartUs: clip.sourceStartUs,
      sourceEndUs: clip.sourceEndUs,
    }));
  // 「换一批画面」语义:本计划历史所有版本(含当前版本)用过的非锁定素材与封面
  // 都进避让集,已用区间登记占用;连续点击持续换新,直到素材池耗尽才自然回退
  // 复用并显式提醒,既不会卡死,也不会在两批画面之间来回切换。锁定句段由
  // retainedLocks 原样保留,锁定素材不参与避让。
  const lockedAssetIds = new Set(retainedLocks.map((lock) => lock.assetId));
  const avoidClips = currentClips.filter((clip) => !clip.locked && !lockedAssetIds.has(clip.assetId));
  const historyClips: AllocationClip[] = [];
  const historyCoverAssetIds: string[] = [];
  for (const rawArrangement of historyArrangements ?? []) {
    const arrangement = asRecord(rawArrangement);
    for (const clip of arrayFrom(arrangement.clips) as AllocationClip[]) {
      if (clip && typeof clip.assetId === 'string' && Boolean(clip.assetId)) historyClips.push(clip);
    }
    const coverAssetId = nonEmptyString(asRecord(arrangement.cover).assetId);
    if (coverAssetId) historyCoverAssetIds.push(coverAssetId);
  }
  const normalized = normalizeInput({
    ...input,
    lockedSegments: [...(input.lockedSegments ?? input.locks ?? []), ...retainedLocks],
  });
  normalized.avoidAssetIds = new Set(
    [...avoidClips.map((clip) => clip.assetId), ...historyClips.map((clip) => clip.assetId), ...historyCoverAssetIds]
      .filter((assetId) => !lockedAssetIds.has(assetId)),
  );
  const fixedOutputs = currentOutputs.filter((output) => output.planId !== targetOutputPlanId);
  const targetPlans = normalized.plans.filter((plan) => plan.planId === targetOutputPlanId);
  if (!targetPlans.length) {
    const result = buildResult(normalized, []);
    return {
      ...result,
      status: 'blocked',
      blockers: [`plan-not-found:${targetOutputPlanId}`],
    };
  }
  const usedIntervals: UsedInterval[] = [];
  const usedOpeningAssets = new Set<string>();
  // 其他计划固定,沿用既有占用。
  for (const output of fixedOutputs) {
    for (const clip of output.arrangement?.clips ?? output.clips ?? []) {
      usedIntervals.push({ assetId: clip.assetId, startUs: clip.sourceStartUs, endUs: clip.sourceEndUs, planId: output.planId ?? '', segmentId: clip.segmentId });
      if (clip.timelineStartUs === 0) usedOpeningAssets.add(clip.assetId);
    }
  }
  // 目标计划历史版本的非锁定区间也登记占用:即使素材池耗尽被迫复用同一素材,
  // 相同窗口也会受 overlap 惩罚挤开,不会产出肉眼相同的一条。
  const seenAvoidIntervals = new Set<string>();
  for (const clip of [...avoidClips, ...historyClips]) {
    if (!Number.isFinite(clip.sourceStartUs) || !Number.isFinite(clip.sourceEndUs)) continue;
    const intervalKey = `${clip.assetId}:${clip.sourceStartUs}:${clip.sourceEndUs}`;
    if (seenAvoidIntervals.has(intervalKey)) continue;
    seenAvoidIntervals.add(intervalKey);
    usedIntervals.push({ assetId: clip.assetId, startUs: clip.sourceStartUs, endUs: clip.sourceEndUs, planId: targetOutputPlanId, segmentId: clip.segmentId, historical: true });
    if (clip.timelineStartUs === 0) usedOpeningAssets.add(clip.assetId);
  }
  const target = assignOne(normalized, targetPlans[0], normalized.plans.findIndex((plan) => plan.planId === targetOutputPlanId), usedIntervals, usedOpeningAssets, []);
  const outputs = normalized.plans
    .map((plan) => plan.planId === targetOutputPlanId
      ? target
      : fixedOutputs.find((output) => output.planId === plan.planId) as AllocationOutput | undefined)
    .filter((output): output is AllocationOutput => Boolean(output));
  return buildResult(normalized, outputs);
}

export function allocationInputFingerprint(input: FrozenBatchInput): string {
  return allocateBatch(input).inputFingerprint;
}
