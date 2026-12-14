import { authorizeManagedFileRead, registerManagedFile, requireAccessContext, runWithTaskAccessContext } from '../media-core/access-context.ts';
import { analyzeFinalEditAsset, type VideoAnalysisResult } from './asset-analysis.ts';
import { mapAnalysisMaterials } from '../media-core/analysis-concurrency.ts';
export { FINAL_EDIT_ANALYZER_VERSION } from './asset-analysis.ts';
import { packagingCode } from '../media-core/production-codes.ts';
import { filmBinding, filmView } from './reassembled/store.ts';
import { changeFilmClipDuration, changeFilmPlaybackRate, projectFilmTimeline } from './reassembled/timeline.ts';
import { enqueueFilmRender } from './reassembled/jobs.ts';
import { resolveRevisionScriptCode, resolveVideoOpeningCode } from '../media-core/production-code-reader.ts';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { planVideoClipSplit } from './clip-split.ts';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { defaultTextStyle, normalizeTextStyle, splitCoverTitle, timelineGaps } from './domain.ts';
import { changeVideoPlaybackRate, editAudioClip } from './clip-edit.ts';
import { calculateOverlapScore } from './overlap.ts';
import { listReadyFinalEditBgmTracks, readAcceptedBgmTracks, scanFinalEditBgm } from './bgm.ts';
import type { ScannedBgmTrack } from '../media-core/bgm-catalog.ts';
import { parseCoverKey, resolveCoverCandidateFile } from './cover-candidates.ts';
import {
  verifyVideoSourceFingerprint,
  VideoSourceChangedError,
  materializePreviewVideoFrame,
  videoFrameBucket,
  materializeVideoFrame,
  videoPreviewFrameBucket,
} from './video-frame.ts';
import { runFinalEditHeavyJob } from './heavy-job-lock.ts';
import { getFinalEditTtsAdapter } from './adapters/tts-registry.ts';
import { fileIdentityMatches, fileIdentityJson, inspectFileContent } from '../media-core/file-identity.ts';
import { assertNoStorageSymlink, resolveStoragePath, toStorageRelativePath } from './storage-path.ts';
import { probeVideoMedia } from '../ffmpeg.ts';
import { buildMixcutContext, mapWithConcurrency } from './mixcut-context.ts';
import { videoJobNotRejectedSql } from '../media-core/video-job-rejection.ts';
import {
  listReadableProjectScripts,
  readableScriptShotSetId,
} from '../media-core/project-script-reader.ts';
import { isScriptVisibleInContext } from '../media-core/script-visibility.ts';
import {
  buildMixcutEditingScriptSnapshot,
  buildMixcutSemanticText,
  buildMixcutTaskScriptSnapshot,
  normalizeMixcutSourceScript,
  normalizeNarrationText,
  type MixcutSourceScript,
  type MixcutTaskScriptSnapshot,
} from './mixcut-script.ts';
import {
  deleteShotSetExternalAsset as deleteImportedShotSetExternalAsset,
  importShotSetExternalAssets as importUploadedShotSetExternalAssets,
  listShotSetExternalAssets as listImportedShotSetExternalAssets,
  MaterialImportError,
  resolveImportedExternalAssetVideoPath,
  resolveShotSetExternalAssetMedia as resolveImportedShotSetExternalAssetMedia,
  type ExternalAssetImportResult,
  type ShotSetExternalAssetImportInput,
} from './material-import.ts';
import { assertNarrationPlaybackRate, assertTtsSpeed } from './tts-speed.ts';
import { buildPackagingVars, DEFAULT_PACKAGING_TEMPLATE, loadProjectPackagingData, mergePackagingLayouts, PACKAGING_TEMPLATE_IDS, parsePackagingConfig, sanitizePackagingVarsOverrides, sanitizePointCues, type PackagingLayouts, type PackagingLayoutsPatch, type PackagingPointLayout, type PackagingTemplateId } from './packaging-vars.ts';
import { assertPackagingLayoutExportReady } from '../media-core/packaging-layout-manifest.ts';
import { isExecutionControlError } from '../media-core/execution/waiting.ts';
import { transportFailureHint } from '../media-core/execution/transport-failure.ts';
import { packagingAutoLayoutInputHash, resolveInitialPackagingStickers, resolvePackagingAutoLayout } from '../media-core/packaging-auto-layout-service.ts';
import { assertPackagingStickerFrames, PackagingStickerError, STICKER_AUTO_MIN_BODY_FRAMES, validatePackagingStickerDefaults, validatePackagingStickers, type PackagingStickerDefaults, type PackagingStickerInstance } from '../media-core/packaging-stickers.ts';
import { buildPointCues, computePointCuesKey, ensurePackagingPointCues, extractSellingPointsWithLLM, loadProjectSellingPoints, mergePointCuesIntoPackagingJson, type PointCue } from './packaging-cues.ts';
import { resolveLayoutRuntimeBundleVersion, type PackagingLayoutResolution } from '../media-core/packaging-auto-layout.ts';
import { preparePreviewCacheKey } from './prepare-preview.ts';
import { normalizeCoverPreset } from './title-presets.ts';
import { CoverFrameError, materializeCoverFrame, probeDurationForSave, resolveCoverFrameSource } from './cover-frame.ts';
import { FinalEditError } from './errors.ts';
import { formatShanghaiTaskDate } from './export-identity.ts';
import { resolveProjectExportDirName } from '../project-export-dir.ts';
import { getOrCreateCurrentExportIdentity } from '../project-export-identity.ts';
import { readProductionIdentityFields, deriveProjectNamingDate } from '../project-production-identity.ts';
import { releaseReservedExportTarget, reserveProjectExportTarget } from './export-naming.ts';
import { matchAudioFirst, type MatchDiagnostics } from './audio-first-matcher.ts';
import { audioFirstPlanToVideoTimeline } from './audio-first-timeline.ts';
import { resolveVideoJobDisplayNames } from '../video-output-filenames.ts';
import {
  type SemanticScene,
  type SemanticSentence,
} from './semantic-matrix.ts';
import { resolveFinalEditSemanticScores, type SemanticScoreAdapter } from './semantic-scoring.ts';
import { extractMatchKeywords } from './match-keywords.ts';
import { buildTtsAwareMatchSentences } from './match-sentence-refinement.ts';
import type { BeatDetectionResult } from './beat-detect.ts';
import { splitNarrationForDisplay } from '../subtitle-display.ts';
import { normalizeLegacyAutomaticSubtitleCues } from './subtitle-cue-normalize.ts';
import { minimumFrameDurationUs, splitTimeAtNearestFrame } from './frame-time.ts';
import { NARRATION_GAIN_DB_DEFAULT, normalizeNarrationGainDb } from '../media-core/audio-gain.ts';
import {
  createUncheckedDurationGateState,
  evaluateFinalDurationGate,
  parseDurationGateState,
  stateFromDurationEvaluation,
  type FinalEditDurationGateStateV1,
} from './duration-gate.ts';
import {
  FINAL_EDIT_FPS,
  FINAL_EDIT_INTRO_DURATION_US,
  FINAL_EDIT_INTRO_FRAMES,
  FINAL_EDIT_MIN_CLIP_FRAMES,
  isFinalEditPreparePending,
  OUTPUT_PRESETS,
  sourceFrameLimit,
  type CapacityEstimate,
  type CoverEditorDraft,
  type FinalEditAssetView,
  type FinalEditExternalAssetView,
  type FinalEditGroupSummary,
  type FinalEditGroupView,
  type FinalEditIssue,
  type FinalEditVariantView,
  type JobRef,
  type MixcutContextResponse,
  type OutputPresetId,
  type RenderJobRef,
  type SubtitleCue,
  type TimelineClip,
  type TextStyle,
  type VideoTimeline,
} from './types.ts';

interface ScriptSegment {
  id?: string;
  shotId: string;
  narration: string;
  subtitle: string;
  sellingPointRefs?: string[];
  visualIntent?: string;
  visualKeywords?: string[];
}

type ScriptSnapshot = MixcutTaskScriptSnapshot;

interface NarrationArtifact {
  relativePath: string;
  durationUs: number;
  segmentTimings: Array<{ segmentId: string; startUs: number; endUs: number }>;
  wordTimings: Array<{ text: string; startUs: number; endUs: number }>;
  alignmentDegradedSegmentIds?: string[];
}

interface StoredNarrationTimingsV1 {
  version: 1;
  words: NarrationArtifact['wordTimings'];
  segments: NarrationArtifact['segmentTimings'];
  alignmentDegradedSegmentIds: string[];
}

function parseStoredNarrationTimings(value: unknown): StoredNarrationTimingsV1 {
  const parsed = parseJson<unknown>(String(value || '[]'), []);
  if (Array.isArray(parsed)) return { version: 1, words: parsed as NarrationArtifact['wordTimings'], segments: [], alignmentDegradedSegmentIds: [] };
  if (!parsed || typeof parsed !== 'object') return { version: 1, words: [], segments: [], alignmentDegradedSegmentIds: [] };
  const stored = parsed as Partial<StoredNarrationTimingsV1>;
  return {
    version: 1,
    words: Array.isArray(stored.words) ? stored.words : [],
    segments: Array.isArray(stored.segments) ? stored.segments : [],
    alignmentDegradedSegmentIds: Array.isArray(stored.alignmentDegradedSegmentIds) ? stored.alignmentDegradedSegmentIds.map(String) : [],
  };
}

function serializeNarrationTimings(narration: NarrationArtifact): string {
  return JSON.stringify({
    version: 1,
    words: narration.wordTimings,
    segments: narration.segmentTimings,
    alignmentDegradedSegmentIds: narration.alignmentDegradedSegmentIds || [],
  } satisfies StoredNarrationTimingsV1);
}

export interface FinalEditWorkspaceDependencies {
  db: Database.Database;
  storageRoot: string;
  runJobsInline?: boolean;
  probeVideo(input: { filePath: string; videoJobId: string }): Promise<{ durationUs: number; width: number; height: number; fps: number }>;
  analyzeVideo(input: {
    filePath: string;
    videoJobId: string;
    shotSetId: string;
    providerId: string;
    signal?: AbortSignal;
    refreshAttemptId?: string;
  }): Promise<VideoAnalysisResult>;
  scoreSemanticMatrix?: SemanticScoreAdapter;
  semanticRetrySleep?(delayMs: number): Promise<void>;
  log?(input: { jobId: string; projectId: string; level: 'warn' | 'error'; message: string; attempt: number }): void;
  detectBeatPoints?(input: { audioPath: string; durationUs: number }): Promise<BeatDetectionResult>;
  resolvePackagingLayout?: typeof resolvePackagingAutoLayout;
  materializeCoverFrame?(input: { sourcePath: string; cacheNamespace: string; cacheKey: string; frameUs: number }): Promise<void>;
  synthesize(input: {
    projectId: string;
    scriptDraftId: string;
    segments: Array<{ segmentId: string; narration: string }>;
    providerId: string;
    voice: string;
    speed: number;
    narrationHash: string;
    onSegmentComplete?: (completed: number, total: number) => void;
    signal?: AbortSignal;
  }): Promise<NarrationArtifact>;
  fitNarrationDuration?(input: {
    providerId: string;
    script: MixcutTaskScriptSnapshot;
    actualNarrationUs: number;
    targetNarrationUs: number;
    executionContext?: {
      taskId: string;
      step: string;
      scope: { resourceType: string; resourceId: string };
    };
  }): Promise<{ editedNarrationText: string }>;
  extractPackagingPoints?: typeof extractSellingPointsWithLLM;
  warmPreview?(input: {
    jobId: string;
    groupId: string;
    variant: FinalEditVariantView;
    sources: Array<{ videoJobId: string; absolutePath: string }>;
    narrationAbsolutePath: string;
    relativePath: string;
    signal?: AbortSignal;
  }): Promise<{ relativePath: string }>;
  prewarmPreviewMedia?(input: {
    jobId: string;
    groupId: string;
    projectId: string;
    assets: Array<{
      videoJobId: string;
      displayName?: string | null;
      filename?: string | null;
      localVideoPath: string;
      durationUs: number;
      fingerprint: string;
    }>;
    variants: FinalEditVariantView[];
    signal?: AbortSignal;
  }): Promise<void>;
  /** Registers a prepare job in the same application-stop controller set as render jobs. */
  createJobController?(): { signal: AbortSignal; release(): void };
  estimateAnalysisCost?(input: { providerId: string; requestCount: number }): number;
  validateAnalysisProvider?(providerId: string): boolean;
  validateTtsProvider?(providerId: string): boolean;
}

export interface PreflightInput {
  projectId: string;
  scriptDraftId?: string;
  shotSetId?: string;
  editedNarrationText?: string;
  selectedMaterialKeys?: string[];
  providerId?: string;
  voice?: string;
  speed?: number;
  analysisProviderId?: string;
  count: number;
  outputPreset: OutputPresetId;
}

export interface StartFinalEditInput extends PreflightInput {
  providerId: string;
  voice: string;
  speed: number;
  analysisProviderId?: string;
  draftGroupId?: string;
}

interface PrepareJobSnapshot {
  version?: number;
  input?: StartFinalEditInput;
  scriptSnapshot?: ScriptSnapshot;
  /** Server-owned acceptance snapshot, never read from HTTP input. */
  bgmPool?: ScannedBgmTrack[];
}

export interface EnsureMixcutDraftInput {
  projectId: string;
  shotSetId: string;
  scriptDraftId?: string;
  editedNarrationText: string;
  selectedMaterialKeys: string[];
  providerId: string;
  voice: string;
  speed: number;
  analysisProviderId?: string;
}

export type FinalEditCommand =
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_film_content'; content: import('./reassembled/content.ts').FilmContent; proposalId?: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'split_clip'; clipId: string; splitFrame: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'delete_clip'; clipId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_clip_playback_rate'; clipId: string; playbackRate: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_film_clip_duration'; clipId: string; durationFrames: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'split_audio_clip'; track: 'narration' | 'bgm'; clipId: string; atUs: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'delete_audio_clip'; track: 'narration' | 'bgm'; clipId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'move_clip'; clipId: string; timelineInFrame: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'trim_clip'; clipId: string; sourceInFrame: number; sourceOutFrame: number; timelineInFrame: number; timelineOutFrame: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'replace_clip'; clipId: string; videoJobId: string; sourceFingerprint: string; sourceInFrame: number; sourceOutFrame: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'insert_clip'; videoJobId: string; sourceFingerprint: string; sourceInFrame: number; sourceOutFrame: number; timelineInFrame: number; timelineOutFrame: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'swap_clips'; leftClipId: string; rightClipId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'reorder_clips'; orderedClipIds: string[] }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'restore_revision'; revision: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_bgm_gain'; gainDb: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_bgm_fades'; fadeInSec: number; fadeOutSec: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_bgm'; trackId: string | null }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_cover'; coverKey: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_cover_framing'; scale: number; offsetX: number; offsetY: number }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'apply_proposal'; proposalId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'unbind_clip'; clipId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'bind_clip'; clipId: string; segmentId: string }
  | { scope: 'variant'; variantId: string; expectedRevision: number; type: 'set_framing'; clipId: string; scale: number; offsetX: number; offsetY: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_subtitle_cue_text'; cueId: string; text: string }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'move_subtitle_cue'; cueId: string; startUs: number; endUs: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'trim_subtitle_cue'; cueId: string; startUs: number; endUs: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'insert_subtitle_cue'; segmentId: string; text: string; startUs: number; endUs: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'restore_subtitle_revision'; revision: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'restore_packaging_revision'; revision: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'restore_automatic_subtitles' }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'normalize_automatic_subtitles' }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'split_subtitle_cue'; cueId: string; splitUs: number; leftText: string; rightText: string }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'delete_subtitle_cue'; cueId: string }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_cover_title_part_text'; part: 'primary' | 'secondary'; text: string }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_text_style'; preset: OutputPresetId; target: 'coverPrimary' | 'coverSecondary' | 'subtitle'; style: TextStyle }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'reset_text_style'; preset: OutputPresetId; target: 'coverPrimary' | 'coverSecondary' | 'subtitle' }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'apply_title_preset'; presetId: string }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'apply_cover_editor'; variantId: string; expectedVariantRevision: number; draft: CoverEditorDraft }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_narration_playback_rate'; playbackRate: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_narration_gain'; gainDb: number }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_packaging_config'; variantId?: string; config: { enabled: boolean; template?: string; varsOverrides?: Record<string, string>; pointFont?: { family: string; file: string } | null; titleFont?: { family: string; file: string } | null; subtitleFont?: { family: string; file: string } | null; pointCues?: Array<{ id?: string; text: string; startSec: number; endSec: number }>; layouts?: PackagingLayoutsPatch | '__clear'; pointCuesEdited?: boolean; forceReextract?: boolean; pointCuesKey?: string; pointCuesMode?: 'timed' | 'even' | 'none'; pointCuesLayoutVersion?: number; layoutRuntimeBundleVersion?: number; layoutResolution?: PackagingLayoutResolution; layoutResolutionOnly?: boolean; expectedPackagingJson?: string; stickers?: PackagingStickerInstance[]; stickerDefaults?: PackagingStickerDefaults } }
  | { scope: 'group'; groupId: string; expectedRevision: number; type: 'set_mixcut_script_state'; scriptDraftId?: string; editedNarrationText: string; selectedMaterialKeys: string[]; providerId?: string; analysisProviderId?: string; voice: string; speed: number };

export interface EnqueueRenderInput {
  groupId: string;
  variantId: string;
  expectedGroupRevision: number;
  expectedVariantRevision: number;
  overlayBundleId: string;
  /** 包装占位标题确认放行（2026-10-12 定稿）：主/副标题抓取失败为空时，用户已在导出确认弹窗选择「继续导出（该元素不显示）」。 */
  allowPackagingPlaceholder?: boolean;
}

export type DurationResolutionInput = {
  groupId: string;
  expectedRevision: number;
} & (
  | { action: 'smart_fit' }
  | { action: 'retry_with_changes'; editedNarrationText: string; speed?: number }
  | { action: 'accept_actual' }
);

export interface MutationResult {
  scope: 'group' | 'variant';
  view: FinalEditGroupView | FinalEditVariantView;
}

export interface FinalEditWorkspace {
  preflight(input: PreflightInput): Promise<CapacityEstimate>;
  start(input: StartFinalEditInput): Promise<JobRef>;
  ensureMixcutDraft(input: EnsureMixcutDraftInput): FinalEditGroupView;
  load(groupId: string): FinalEditGroupView;
  listGroups(projectId: string, options?: {
    shotSetId?: string | null;
    summaryOnly?: boolean;
  }): {
    groups: FinalEditGroupView[];
    summaries?: FinalEditGroupSummary[];
  };
  reanalyzeAsset(groupId: string, videoJobId: string, options?: { signal?: AbortSignal }): Promise<FinalEditGroupView>;
  apply(command: FinalEditCommand): MutationResult;
  enqueueRender(input: EnqueueRenderInput): Promise<RenderJobRef>;
  resolveDuration(input: DurationResolutionInput): Promise<JobRef>;
  // JUDGMENT CALL (new, not covered by JC-1..JC-5): the plan's illustrative
  // signature shows a synchronous MixcutContextResponse return, but JC-2
  // requires per-video probeVideoMedia (ffprobe subprocess) calls to
  // populate videoAssets[] duration/width/height — genuinely async I/O — so
  // this is Promise-returning like the other read/command methods that touch
  // the filesystem or a job pipeline (start/enqueueRender).
  getMixcutContext(
    projectId: string,
    requestedShotSetId?: string | null,
    options?: { readOnly?: boolean },
  ): Promise<MixcutContextResponse>;
  listShotSetExternalAssets(projectId: string, shotSetId: string): FinalEditExternalAssetView[];
  importShotSetExternalAssets(input: ShotSetExternalAssetImportInput): Promise<ExternalAssetImportResult>;
  resolveShotSetExternalAssetMedia(projectId: string, shotSetId: string, assetId: string, kind: 'video' | 'thumbnail'): { relativePath: string; mimeType: string };
  deleteShotSetExternalAsset(input: { projectId: string; shotSetId: string; assetId: string }): { deleted: true };
}

export interface FinalEditWorkspaceRuntime extends FinalEditWorkspace {
  loadForPreview(groupId: string): Promise<FinalEditGroupView>;
  listGroupsForPreview(...args: Parameters<FinalEditWorkspace['listGroups']>): Promise<ReturnType<FinalEditWorkspace['listGroups']>>;
  resumePrepareJob(jobId: string): Promise<void>;
}

export { FinalEditError } from './errors.ts';

export const MIXCUT_PREPARE_PHASE_RANGES = {
  analyzing: [0, 0.3],
  synthesizing: [0.3, 0.55],
  duration_check: [0.55, 0.6],
  matching: [0.6, 0.82],
  previewing: [0.82, 1],
} as const;

interface AssetRow {
  assetKey?: string;
  role?: 'opening' | 'body';
  source?: 'module4' | 'external';
  videoJobId: string;
  shotSetId: string;
  shotId: string | null;
  /** 物理文件名，仅供播放 URL/物理路径；用户可见名称用 displayName。 */
  filename: string | null;
  /** 友好展示名（D5）：module4 视频来自持久化/派生 displayName；外部素材为原文件名。 */
  displayName: string | null;
  localVideoPath: string;
  durationSec: number | null;
  fileFingerprint?: string;
  sourceVersion?: string;
}

interface PreparedAsset extends AssetRow {
  durationUs: number;
  fingerprint: string;
  analysis: VideoAnalysisResult;
  autoUseDisabled: boolean;
  existingUsageCount: number;
  analysisStatus?: FinalEditAssetView['analysisStatus'];
}

function flattenPreparedSemanticScenes(assets: PreparedAsset[]): SemanticScene[] {
  return assets.flatMap((asset) => {
    const sourceScenes = asset.analysis.scenes?.length
      ? asset.analysis.scenes
      : asset.analysis.usableRanges.map((range) => ({
          ...range,
          description: asset.analysis.summary,
          labels: asset.analysis.semanticTags,
          qualityScore: range.qualityScore,
        }));
    return sourceScenes.map((scene, sceneIndex) => ({
      assetKey: asset.assetKey!,
      assetFingerprint: asset.fingerprint,
      sceneIndex,
      startUs: scene.startUs,
      endUs: scene.endUs,
      labels: [...new Set([...(scene.labels || []), ...asset.analysis.semanticTags, ...asset.analysis.sellingPoints])],
      description: scene.description || asset.analysis.summary,
      quality: scene.qualityScore,
    }));
  });
}

function now() { return new Date().toISOString(); }
function makePrepareAbortError(): Error {
  const error = new Error('成片准备任务因服务停机而中止');
  error.name = 'AbortError';
  return error;
}
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makePrepareAbortError();
}
function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

/** §4 封面标题开关：coverTitleJson.enabled 缺失的旧数据按「主/副标题任一文字非空」迁移为启用。 */
function parseCoverTitleState(json: string, titleParts: { primary: string; secondary: string }): FinalEditGroupView['coverTitle'] {
  const fallback = {
    primary: { id: 'primary' as const, text: titleParts.primary, textSource: 'script' as const },
    secondary: { id: 'secondary' as const, text: titleParts.secondary, textSource: 'script' as const },
  };
  const parsed = parseJson<Omit<FinalEditGroupView['coverTitle'], 'enabled'> & { enabled?: unknown }>(json, fallback);
  const enabled = typeof parsed.enabled === 'boolean'
    ? parsed.enabled
    : Boolean(parsed.primary?.text?.trim() || parsed.secondary?.text?.trim());
  return { primary: parsed.primary?.textSource === 'manual' ? parsed.primary : fallback.primary, secondary: parsed.secondary?.textSource === 'manual' ? parsed.secondary : fallback.secondary, enabled };
}

/** §7 清理规则：pointCues 整体替换后，清掉各模板 layouts.cues 中已失联的布局（cover 布局不动）。 */
function prunePackagingCueLayouts(layouts: PackagingLayouts, keptCueIds: Set<string>): PackagingLayouts {
  const result: PackagingLayouts = {};
  for (const [templateId, entry] of Object.entries(layouts)) {
    const next: { cover?: Record<string, PackagingPointLayout>; cues?: Record<string, PackagingPointLayout> } = {};
    if (entry.cover) next.cover = entry.cover;
    if (entry.cues) {
      const cues = Object.fromEntries(Object.entries(entry.cues).filter(([cueId]) => keptCueIds.has(cueId)));
      if (Object.keys(cues).length > 0) next.cues = cues;
    }
    if (next.cover || next.cues) result[templateId] = next;
  }
  return result;
}

function normalizeMatchDiagnostics(value: unknown): MatchDiagnostics {
  const raw = value && typeof value === 'object' ? value as Partial<MatchDiagnostics> : {};
  return {
    semanticFallback: Boolean(raw.semanticFallback),
    backoffSentences: Array.isArray(raw.backoffSentences) ? raw.backoffSentences : [],
    snappedCuts: Array.isArray(raw.snappedCuts) ? raw.snappedCuts : [],
    gaps: Array.isArray(raw.gaps) ? raw.gaps : [],
    issues: Array.isArray(raw.issues) ? raw.issues : [],
    selectionReasons: Array.isArray(raw.selectionReasons) ? raw.selectionReasons : [],
    usedMaterials: Array.isArray(raw.usedMaterials) ? raw.usedMaterials : [],
    totalMaterials: Number.isFinite(raw.totalMaterials) ? Number(raw.totalMaterials) : 0,
    feasible: raw.feasible == null ? true : Boolean(raw.feasible),
    redLine: Number.isFinite(raw.redLine) ? Number(raw.redLine) : 0.35,
    coveragePenalty: Number.isFinite(raw.coveragePenalty) ? Number(raw.coveragePenalty) : 0.15,
    candidateWindow: Number.isFinite(raw.candidateWindow) ? Number(raw.candidateWindow) : 0.1,
  };
}
function sha256(value: string | Buffer) { return crypto.createHash('sha256').update(value).digest('hex'); }
function validateTtsSpeed(speed: number): void {
  try { assertTtsSpeed(speed); }
  catch (error) { throw new FinalEditError('invalid_tts_speed', error instanceof Error ? error.message : '语速无效'); }
}
function validateNarrationPlaybackRate(playbackRate: number): void {
  try { assertNarrationPlaybackRate(playbackRate); }
  catch (error) { throw new FinalEditError('invalid_narration_playback_rate', error instanceof Error ? error.message : '音轨倍速无效'); }
}
function validateNarrationGainDb(gainDb: number): void {
  if (!Number.isFinite(gainDb)) throw new FinalEditError('invalid_narration_gain', '口播音量必须是有限数字');
}

/**
 * 从 render job 的 inputSnapshotJson 只投影两个安全标量（groupRevision /
 * variantRevision），用于前端区分「当前导出」与「上一版可下载」。解析失败、
 * 非 render job 或旧数据缺字段时返回 null；绝不把整个快照或本地路径返给前端。
 */
export function parseRenderRevisionFromSnapshot(value: unknown): { groupRevision: number; variantRevision: number } | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as { groupRevision?: unknown; variantRevision?: unknown };
  const groupRevision = Number(snapshot.groupRevision);
  const variantRevision = Number(snapshot.variantRevision);
  if (!Number.isInteger(groupRevision) || !Number.isInteger(variantRevision) || groupRevision < 0 || variantRevision < 0) return null;
  return { groupRevision, variantRevision };
}

function resolveTaskScript(db: Database.Database, input: Pick<PreflightInput, 'projectId' | 'scriptDraftId' | 'shotSetId' | 'editedNarrationText'>): ScriptSnapshot {
  const scriptDraftId = String(input.scriptDraftId || '').trim();
  if (!scriptDraftId) {
    try {
      return buildMixcutTaskScriptSnapshot({ shotSetId: String(input.shotSetId || ''), editedNarrationText: String(input.editedNarrationText || '') });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code === 'shot_set_required') throw new FinalEditError('shot_set_required', '手工文案必须明确当前分镜组');
      throw new FinalEditError('narration_text_required', '请输入混剪文案');
    }
  }
  const row = listReadableProjectScripts(db, input.projectId).find((item) => item.id === scriptDraftId);
  if (!row) throw new FinalEditError('script_not_found', '脚本不存在或不属于当前项目', 404);
  const source = normalizeMixcutSourceScript(parseJson<unknown>(row.outputJson, null));
  const shotSetId = readableScriptShotSetId(row) || String(source?.shotSetId || '');
  if (!source || ![2, 3, 4].includes(source.version) || !Array.isArray(source.segments) || source.segments.length === 0) {
    throw new FinalEditError('script_invalid', '脚本不是可用的 V2/V3/V4 脚本');
  }
  if (!isScriptVisibleInContext({
    shotSetId,
    requestedShotSetId: input.shotSetId || undefined,
  })) {
    throw new FinalEditError('script_shot_set_mismatch', '脚本不属于当前分镜组');
  }
  try {
    return buildMixcutTaskScriptSnapshot({
      sourceDraftId: scriptDraftId,
      sourceScriptUpdatedAt: row.createdAt || null,
      sourceScriptRevisionId: row.currentRevisionId ?? null,
      sourceScriptRevisionNumber: row.revisionNumber ?? null,
      sourceScript: source,
      shotSetId: String(input.shotSetId || shotSetId || ''),
      editedNarrationText: String(input.editedNarrationText == null ? source.segments.map((segment) => segment.narration || segment.subtitle || '').join('\n') : input.editedNarrationText),
    });
  } catch {
    throw new FinalEditError('narration_text_required', '请输入混剪文案');
  }
}

function resolveEditingScript(db: Database.Database, input: Pick<EnsureMixcutDraftInput, 'projectId' | 'scriptDraftId' | 'shotSetId' | 'editedNarrationText'>): ScriptSnapshot {
  const scriptDraftId = String(input.scriptDraftId || '').trim();
  if (!scriptDraftId) return buildMixcutEditingScriptSnapshot({ shotSetId: input.shotSetId, editedNarrationText: input.editedNarrationText });
  const row = listReadableProjectScripts(db, input.projectId).find((item) => item.id === scriptDraftId);
  if (!row) throw new FinalEditError('script_not_found', '脚本不存在或不属于当前项目', 404);
  const source = normalizeMixcutSourceScript(parseJson<unknown>(row.outputJson, null));
  const shotSetId = readableScriptShotSetId(row) || String(source?.shotSetId || '');
  if (!source || ![2, 3, 4].includes(source.version) || !Array.isArray(source.segments)) {
    throw new FinalEditError('script_invalid', '脚本不是可用的 V2/V3/V4 脚本');
  }
  if (!isScriptVisibleInContext({ shotSetId, requestedShotSetId: input.shotSetId || undefined })) {
    throw new FinalEditError('script_shot_set_mismatch', '脚本不属于当前分镜组');
  }
  return buildMixcutEditingScriptSnapshot({ sourceDraftId: scriptDraftId, sourceScriptUpdatedAt: row.createdAt || null, sourceScriptRevisionId: row.currentRevisionId ?? null, sourceScriptRevisionNumber: row.revisionNumber ?? null, sourceScript: source, shotSetId: input.shotSetId, editedNarrationText: input.editedNarrationText });
}

function assetsForScript(db: Database.Database, storageRoot: string, projectId: string, shotSetId: string): AssetRow[] {
  const openingShot = db.prepare(`SELECT id FROM shots WHERE shotSetId = ? AND indexNum = 1`).get(shotSetId) as { id: string } | undefined;
  const rows = db.prepare(`
    SELECT id AS videoJobId, shotSetId, shotId, filename, displayName, localVideoPath, durationSec
    FROM video_jobs
    WHERE projectId = ? AND shotSetId = ? AND status = 'succeeded' AND localVideoPath IS NOT NULL
      AND ${videoJobNotRejectedSql(db)}
    ORDER BY id
  `).all(projectId, shotSetId) as Array<Pick<AssetRow, 'videoJobId' | 'shotSetId' | 'shotId' | 'filename' | 'displayName' | 'localVideoPath' | 'durationSec'>>;
  // 友好展示名（D5）：旧任务 displayName 为 NULL 时由共享 helper 确定性派生，
  // 与视频生成 API、批量 catalog 同名；filename/localVideoPath 物理身份不变。
  const displayNames = resolveVideoJobDisplayNames(db, rows.map((row) => row.videoJobId));
  return rows.flatMap((row) => {
    try {
      const file = assertNoStorageSymlink(storageRoot, row.localVideoPath, { allowAbsolute: true });
      const grant = authorizeManagedFileRead(file);
      const stat = fs.statSync(file);
      if (!stat.isFile()) return [];
      return [{
        ...row, localVideoPath: file, sourceVersion: sourceVersion(file, stat), fileFingerprint: grant?.sha256,
        displayName: row.displayName || displayNames.get(row.videoJobId) || null,
        assetKey: `module4:${row.videoJobId}`,
        source: 'module4' as const,
        role: row.shotId === openingShot?.id ? 'opening' as const : 'body' as const,
      }];
    } catch { return []; }
  });
}

function selectedAssets(db: Database.Database, storageRoot: string, projectId: string, shotSetId: string, requestedKeys?: string[]): AssetRow[] {
  const module4 = assetsForScript(db, storageRoot, projectId, shotSetId);
  const requested = requestedKeys == null ? module4.map((asset) => asset.assetKey!) : [...new Set(requestedKeys.map(String))];
  if (requested.length === 0) throw new FinalEditError('materials_required', '请至少选择一个可用视频素材');
  const module4ByKey = new Map(module4.map((asset) => [asset.assetKey, asset]));
  return requested.map((assetKey) => {
    const moduleAsset = module4ByKey.get(assetKey);
    if (moduleAsset) return moduleAsset;
    if (assetKey.startsWith('module4:')) throw new FinalEditError('material_not_ready', '所选第 4 步视频不存在、未完成或不属于当前分镜组');
    if (!assetKey.startsWith('external:')) throw new FinalEditError('material_key_invalid', '素材标识格式无效');
    const assetId = assetKey.slice('external:'.length);
    const row = db.prepare(`
      SELECT id, projectId, shotSetId, originalFilename, relativePath, durationUs, status
      FROM final_edit_external_assets WHERE id=?
    `).get(assetId) as { id: string; projectId: string; shotSetId: string; originalFilename: string; relativePath: string; durationUs: number; status: string } | undefined;
    if (!row || row.projectId !== projectId || row.shotSetId !== shotSetId || row.status !== 'ready') {
      throw new FinalEditError('material_not_ready', '所选外部素材不存在、未完成或不属于当前分镜组');
    }
    let absolutePath: string;
    try { absolutePath = resolveImportedExternalAssetVideoPath(storageRoot, { projectId, shotSetId }, row.relativePath); }
    catch { throw new FinalEditError('material_not_ready', '所选外部素材路径无效'); }
    authorizeManagedFileRead(absolutePath);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) throw new FinalEditError('material_not_ready', '所选外部素材文件缺失');
    return {
      assetKey,
      source: 'external',
      // Keep filesystem/cache namespaces portable to Windows. The canonical
      // selected key remains external:<id>; only this internal media id avoids
      // the colon that Windows filenames reject.
      videoJobId: `external-asset-${assetId}`,
      shotSetId,
      shotId: null,
      filename: row.originalFilename,
      displayName: row.originalFilename,
      localVideoPath: absolutePath,
      durationSec: Number(row.durationUs || 0) / 1_000_000,
    };
  });
}

function buildStyles() {
  return Object.fromEntries((Object.keys(OUTPUT_PRESETS) as OutputPresetId[]).map((preset) => {
    const width = OUTPUT_PRESETS[preset].width;
    return [preset, {
      coverPrimary: defaultTextStyle('coverPrimary', width),
      coverSecondary: defaultTextStyle('coverSecondary', width),
      subtitle: defaultTextStyle('subtitle', width),
    }];
  })) as FinalEditGroupView['textStyles'];
}

const DEFAULT_COVER_FRAMING = { scale: 1, offsetX: 0, offsetY: 0 } as const;

function coverFrameUrl(groupId: string, sourceKey: string, timeUs: number, preset: string, fingerprint?: string) {
  const pin = fingerprint === undefined ? '' : `&fingerprint=${encodeURIComponent(fingerprint)}`;
  return `/api/final-edit-groups/${groupId}/cover-frame?sourceKey=${encodeURIComponent(sourceKey)}&timeUs=${timeUs}&preset=${preset}${pin}`;
}

function normalizeCover(value: unknown, groupId?: string, outputPreset?: OutputPresetId): FinalEditVariantView['cover'] {
  const cover = (value && typeof value === 'object' ? value : {}) as Partial<FinalEditVariantView['cover']>;
  const parsed = typeof cover.coverKey === 'string' ? parseCoverKey(cover.coverKey) : null;
  const sourceKey = typeof cover.sourceKey === 'string' ? cover.sourceKey : parsed?.kind === 'video_keyframe' ? parsed.videoJobId : null;
  const frameTimeUs = Number.isFinite(cover.frameTimeUs) ? Math.max(0, Number(cover.frameTimeUs)) : parsed?.kind === 'video_keyframe' ? parsed.frameUs : 0;
  return {
    coverKey: typeof cover.coverKey === 'string' ? cover.coverKey : null,
    kind: cover.kind === 'storyboard_image' || cover.kind === 'video_keyframe' ? cover.kind : null,
    sourceUrl: sourceKey && groupId && outputPreset
      ? `${coverFrameUrl(groupId, sourceKey, frameTimeUs, outputPreset, cover.sourceFingerprint)}&preview=1`
      : parsed?.kind === 'storyboard_image' && groupId && cover.coverKey
        ? `/api/final-edit-groups/${groupId}/cover-candidates/${encodeURIComponent(cover.coverKey)}`
        : typeof cover.sourceUrl === 'string' ? cover.sourceUrl : null,
    sourceKey,
    ...(cover.sourceFingerprint !== undefined && { sourceFingerprint: cover.sourceFingerprint }),
    frameTimeUs,
    framing: {
      scale: Number.isFinite(cover.framing?.scale) ? Number(cover.framing?.scale) : DEFAULT_COVER_FRAMING.scale,
      offsetX: Number.isFinite(cover.framing?.offsetX) ? Number(cover.framing?.offsetX) : DEFAULT_COVER_FRAMING.offsetX,
      offsetY: Number.isFinite(cover.framing?.offsetY) ? Number(cover.framing?.offsetY) : DEFAULT_COVER_FRAMING.offsetY,
    },
  };
}

function normalizeTextStyles(value: unknown): FinalEditGroupView['textStyles'] {
  const raw = value && typeof value === 'object' ? value as Partial<FinalEditGroupView['textStyles']> : {};
  const defaults = buildStyles();
  return Object.fromEntries((Object.keys(OUTPUT_PRESETS) as OutputPresetId[]).map((preset) => [preset, {
    coverPrimary: normalizeTextStyle(raw[preset]?.coverPrimary, defaults[preset].coverPrimary),
    coverSecondary: normalizeTextStyle(raw[preset]?.coverSecondary, defaults[preset].coverSecondary),
    subtitle: normalizeTextStyle(raw[preset]?.subtitle, defaults[preset].subtitle),
  }])) as FinalEditGroupView['textStyles'];
}

function normalizeBgm(value: unknown): FinalEditVariantView['bgm'] {
  const bgm = (value && typeof value === 'object' ? value : {}) as Partial<FinalEditVariantView['bgm']>;
  return {
    trackId: typeof bgm.trackId === 'string' ? bgm.trackId : null,
    gainDb: Number.isFinite(bgm.gainDb) ? Number(bgm.gainDb) : -16,
    loop: bgm.loop == null ? true : Boolean(bgm.loop),
    fadeInSec: Number.isFinite(bgm.fadeInSec) ? Math.max(0, Number(bgm.fadeInSec)) : 0,
    fadeOutSec: Number.isFinite(bgm.fadeOutSec) ? Math.max(0, Number(bgm.fadeOutSec)) : 0.8,
  };
}

// A catalog selection can precede the first full hash of a local video. Only
// the verified content SHA is written to clips, usage records and render jobs.
function sourceVersion(file: string, stat: fs.Stats): string {
  return `pending:${sha256(JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]))}`;
}

interface SourceMemo { durationUs?: number; fingerprint?: string; sourceIdentityJson?: string }
const sourceMemo = new Map<string, SourceMemo>();
function rememberSource(version: string, fields: SourceMemo) {
  if (sourceMemo.size >= 128 && !sourceMemo.has(version)) sourceMemo.delete(sourceMemo.keys().next().value!);
  sourceMemo.set(version, { ...sourceMemo.get(version), ...fields });
}

function manualDurationUs(mediaJson: string | null, status: string | null, fallback: number, imported: boolean): number {
  const media = parseJson<{ videoDurationUs?: number; durationUs?: number }>(mediaJson || '{}', {});
  const measured = Number(media?.videoDurationUs || media?.durationUs);
  const fallbackUs = Math.round(fallback);
  const hasFallback = Number.isSafeInteger(fallbackUs) && fallbackUs > 0;
  if (Number.isSafeInteger(measured) && measured > 0) return imported && hasFallback ? Math.min(fallbackUs, measured) : measured;
  return hasFallback && (imported || status !== 'succeeded') ? fallbackUs : 0;
}

type ManualSource = NonNullable<ReturnType<typeof manualSourceRecord>>;

async function measuredPreviewDuration(source: ManualSource): Promise<number> {
  const cached = sourceMemo.get(source.version)?.durationUs;
  if (cached) return cached;
  const media = await probeVideoMedia(source.file);
  const durationUs = media.videoDurationUs || media.durationUs;
  if (!(media.width > 0 && media.height > 0 && Number.isSafeInteger(durationUs) && durationUs > 0)) return 0;
  if (sourceVersion(source.file, fs.statSync(source.file)) !== source.version) return 0;
  rememberSource(source.version, { durationUs });
  return durationUs;
}

interface ManualSourceRow {
  sourcePath: string;
  fallbackUs: number;
  importedFingerprint: string | null;
  analysisFingerprint: string | null;
  sourceIdentityJson: string | null;
  mediaJson: string | null;
  status: string | null;
  projectId: string;
  shotSetId: string;
}

function manualSourceRecord(db: Database.Database, storageRoot: string, groupId: string, videoJobId: string) {
  const external = videoJobId.startsWith('external-asset-');
  const id = external ? videoJobId.slice('external-asset-'.length) : videoJobId;
  const row = db.prepare(`
    SELECT g.projectId, g.shotSetId,
           a.fileFingerprint AS analysisFingerprint, a.sourceIdentityJson, a.mediaJson, a.status,
           ${external ? 's.relativePath AS sourcePath, s.durationUs AS fallbackUs, s.fileFingerprint AS importedFingerprint'
             : 's.localVideoPath AS sourcePath, s.durationSec * 1000000 AS fallbackUs, NULL AS importedFingerprint'}
    FROM final_edit_groups g
    JOIN ${external ? 'final_edit_external_assets' : 'video_jobs'} s ON s.id=? AND s.projectId=g.projectId AND s.shotSetId=g.shotSetId
    LEFT JOIN final_edit_asset_analysis a ON a.videoJobId=? AND a.shotSetId=g.shotSetId
    WHERE g.id=? AND ${external ? "s.status='ready' AND s.mediaKind='video'" : "s.status='succeeded'"}
  `).get(id, videoJobId, groupId) as ManualSourceRow | undefined;
  if (!row?.sourcePath) return null;
  if (external) requireAccessContext().assertAccess('final_external_asset', id, 'read');
  let file: string;
  try {
    file = external ? resolveImportedExternalAssetVideoPath(storageRoot, row, row.sourcePath)
      : assertNoStorageSymlink(storageRoot, row.sourcePath, { allowAbsolute: true });
  } catch { throw new FinalEditError('unsafe_path', '视频素材路径不安全'); }
  const grant = authorizeManagedFileRead(file);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const version = sourceVersion(file, stat);
  const expected = [grant?.sha256, row.importedFingerprint, row.analysisFingerprint].filter((pin): pin is string => pin != null);
  // Module 4 durationSec is a generation request, including -1 for automatic.
  // Only imported/probed metadata can bound a clip or a render snapshot.
  const duration = manualDurationUs(row.mediaJson, row.status, external ? row.fallbackUs : 0, external);
  return { file, stat, version, expected, sourceIdentityJson: row.sourceIdentityJson,
    durationUs: duration || sourceMemo.get(version)?.durationUs || 0, canProbe: row.status !== 'succeeded',
    externalScope: external ? { projectId: row.projectId, shotSetId: row.shotSetId } : undefined };
}

function editableVideoSource(db: Database.Database, storageRoot: string, groupId: string, videoJobId: string) {
  let source: ManualSource | null;
  try { source = manualSourceRecord(db, storageRoot, groupId, videoJobId); }
  catch (error) {
    if (error instanceof FinalEditError && error.code === 'unsafe_path') return null;
    throw error;
  }
  if (!source) return null;
  const { file, stat, version, expected } = source;
  const identity = parseJson<{ fingerprint: string; identity: unknown } | null>(
    sourceMemo.get(version)?.sourceIdentityJson || source.sourceIdentityJson || 'null', null);
  let digest: string;
  if (identity?.fingerprint && fileIdentityMatches(stat, inspectFileContent(file, stat.size, false).witness, JSON.stringify(identity.identity))) {
    digest = identity.fingerprint;
  } else {
    const { sha256, witness } = inspectFileContent(file, stat.size, true);
    digest = sha256!;
    const sourceIdentityJson = JSON.stringify({ fingerprint: digest, identity: JSON.parse(fileIdentityJson(stat, witness)) });
    rememberSource(version, { fingerprint: digest, sourceIdentityJson });
  }
  const valid = expected.every(pin => pin === digest) && sourceVersion(file, fs.statSync(file)) === version;
  let durationUs = source.durationUs;
  if (valid && !durationUs && source.canProbe) {
    try {
      durationUs = probeDurationForSave(file);
      if (sourceVersion(file, fs.statSync(file)) !== version) return null;
      rememberSource(version, { durationUs });
    } catch { durationUs = 0; }
  }
  return { fileFingerprint: valid ? digest : '', selectionVersion: expected.length ? null : version, durationUs };
}

/** 片段素材的用户可见名（外部素材用原文件名，module4 视频用展示名，均回落 id）。 */
function clipDisplayName(db: Database.Database, groupId: string, videoJobId: string): string {
  if (videoJobId.startsWith('external-asset-')) {
    const externalId = videoJobId.slice('external-asset-'.length);
    const row = db.prepare(`
      SELECT e.originalFilename FROM final_edit_external_assets e
      JOIN final_edit_groups g ON g.id=? AND e.projectId=g.projectId AND e.shotSetId=g.shotSetId
      WHERE e.id=?
    `).get(groupId, externalId) as { originalFilename?: string } | undefined;
    return row?.originalFilename || videoJobId;
  }
  const row = db.prepare(`SELECT COALESCE(NULLIF(v.displayName, ''), v.filename, v.id) AS name FROM video_jobs v JOIN final_edit_groups g ON v.projectId=g.projectId AND v.shotSetId=g.shotSetId WHERE v.id=? AND g.id=?`).get(videoJobId, groupId) as { name?: string } | undefined;
  return row?.name || videoJobId;
}

/** 片段源校验失败的可定位信息：不同失败成因给出不同 code / details.reason / 中文文案。 */
function clipSourceFailure(
  db: Database.Database,
  groupId: string,
  clip: TimelineClip,
  analysis: { fileFingerprint: string; durationUs: number } | null,
  sourceFrames: number,
): { code: string; message: string; details: Record<string, unknown> } {
  const name = analysis ? clipDisplayName(db, groupId, clip.videoJobId) : clip.videoJobId;
  const baseDetails = { clipId: clip.id, videoJobId: clip.videoJobId, sourceOutFrame: clip.sourceOutFrame, sourceFrames };
  if (!analysis) {
    return { code: 'source_unavailable', message: `片段「${name}」的源素材不可用（视频任务未完成或源文件缺失），请替换素材`, details: { ...baseDetails, reason: 'source_unavailable' } };
  }
  const durationUs = analysis.durationUs;
  if (!durationUs || !Number.isFinite(durationUs)) {
    return { code: 'source_duration_missing', message: `片段「${name}」缺少媒体时长信息，请替换素材`, details: { ...baseDetails, reason: 'source_duration_missing' } };
  }
  if (analysis.fileFingerprint !== clip.sourceFingerprint) {
    return { code: 'source_fingerprint_mismatch', message: `片段「${name}」的源素材已变化（指纹与当前文件不一致），请替换素材`, details: { ...baseDetails, reason: 'source_fingerprint_mismatch' } };
  }
  return { code: 'source_out_of_range', message: `片段「${name}」的源区间超出素材真实时长（需要到第 ${clip.sourceOutFrame} 帧，素材只有 ${sourceFrames} 帧）`, details: { ...baseDetails, reason: 'source_out_of_range' } };
}

function issueList(timeline: VideoTimeline, coverKey: string | null, narrationReady: boolean, extraIssues: FinalEditIssue[] = []): FinalEditIssue[] {
  const issues: FinalEditIssue[] = [];
  for (const gap of timelineGaps(timeline.bodyFrames, timeline.clips)) {
    issues.push({ code: 'timeline_gap', severity: timeline.allowGaps ? 'warning' : 'blocking', message: `正文 ${gap.startFrame}–${gap.endFrame} 帧为空位${timeline.allowGaps ? '，导出保留黑场' : '，缺少画面'}` });
  }
  const sorted = [...timeline.clips].sort((a, b) => a.timelineInFrame - b.timelineInFrame);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index].timelineInFrame < sorted[index - 1].timelineOutFrame) {
      issues.push({ code: 'timeline_overlap', severity: 'blocking', message: '视频片段发生重叠', targetId: sorted[index].id });
    }
  }
  if (!coverKey) issues.push({ code: 'cover_missing', severity: 'blocking', message: '缺少可用的独立封面底图' });
  if (!narrationReady) issues.push({ code: 'alignment_failed', severity: 'blocking', message: '字幕尚未获得可靠的强制对齐结果' });
  for (const clip of timeline.clips) {
    if (clip.timelineOutFrame - clip.timelineInFrame < FINAL_EDIT_MIN_CLIP_FRAMES) {
      issues.push({ code: 'clip_too_short', severity: 'warning', message: '片段短于 0.5 秒', targetId: clip.id });
    }
  }
  for (const issue of extraIssues) issues.push(issue);
  return issues;
}

export function planTimeline(assets: PreparedAsset[], bodyFrames: number, variantIndex: number, segments: ScriptSegment[], autoUseLimit = 2): VideoTimeline {
  const minimumClipFrames = 24;
  const maximumClipFrames = 84;
  const clips: TimelineClip[] = [];
  const rangeCursor = new Map<string, number>();
  const timelineUseCount = new Map<string, number>();
  let cursor = 0;
  const candidates = assets
    .filter((asset) => !asset.autoUseDisabled && asset.existingUsageCount < autoUseLimit)
    .flatMap((asset) => {
      const mediaEndFrame = sourceFrameLimit(asset.durationUs);
      const normalized = asset.analysis.usableRanges
        .map((range) => ({
          startFrame: Math.max(0, Math.ceil(range.startUs * FINAL_EDIT_FPS / 1_000_000)),
          endFrame: Math.min(mediaEndFrame, Math.floor(range.endUs * FINAL_EDIT_FPS / 1_000_000)),
          qualityScore: Math.max(0, Math.min(1, Number(range.qualityScore) || 0)),
        }))
        .filter((range) => range.endFrame - range.startFrame >= minimumClipFrames)
        .sort((left, right) => left.startFrame - right.startFrame || left.endFrame - right.endFrame);
      const merged: typeof normalized = [];
      for (const range of normalized) {
        const previous = merged.at(-1);
        if (previous && range.startFrame <= previous.endFrame) {
          previous.endFrame = Math.max(previous.endFrame, range.endFrame);
          previous.qualityScore = Math.max(previous.qualityScore, range.qualityScore);
        } else merged.push({ ...range });
      }
      return merged.map((range, rangeIndex) => ({
        asset,
        rangeIndex,
        ...range,
      }));
    });
  const totalAvailableFrames = candidates.reduce((sum, candidate) => sum + candidate.endFrame - candidate.startFrame, 0);
  const safeOffsetPerRange = Math.floor(Math.max(0, totalAvailableFrames - bodyFrames) / Math.max(1, candidates.length));
  while (cursor < bodyFrames && candidates.length > 0) {
    const segmentIndex = Math.min(segments.length - 1, Math.floor(cursor / Math.max(1, bodyFrames / segments.length)));
    const segment = segments[segmentIndex];
    const ranked = candidates
      .map((candidate, index) => {
        const key = `${candidate.asset.videoJobId}:${candidate.rangeIndex}`;
        const rotatedStart = candidate.startFrame + (safeOffsetPerRange > 0 ? (variantIndex * 12) % (safeOffsetPerRange + 1) : 0);
        const rangeStart = rangeCursor.get(key) ?? rotatedStart;
        const available = candidate.endFrame - rangeStart;
        const directReference = Boolean(segment?.shotId && candidate.asset.shotId === segment.shotId);
        const repeated = timelineUseCount.get(candidate.asset.videoJobId) || 0;
        const rotation = ((index - variantIndex) % candidates.length + candidates.length) % candidates.length;
        const score = (directReference ? 10 : 0) + candidate.qualityScore * 3 - repeated * 12 - candidate.asset.existingUsageCount - rotation / Math.max(1, candidates.length);
        return { ...candidate, key, rangeStart, available, score };
      })
      .filter((candidate) => candidate.available >= minimumClipFrames)
      .sort((left, right) => right.score - left.score);
    const remainingSegment = Math.max(12, Math.ceil((segmentIndex + 1) * bodyFrames / Math.max(1, segments.length)) - cursor);
    const remainingBody = bodyFrames - cursor;
    let selected: (typeof ranked)[number] | null = null;
    let length = 0;
    for (const candidate of ranked) {
      const segmentTarget = remainingSegment >= minimumClipFrames && remainingSegment <= maximumClipFrames ? remainingSegment : maximumClipFrames;
      let candidateLength = Math.min(segmentTarget, candidate.available, remainingBody);
      const tail = remainingBody - candidateLength;
      if (tail > 0 && tail < minimumClipFrames) candidateLength -= minimumClipFrames - tail;
      if (candidateLength < minimumClipFrames) continue;
      selected = candidate;
      length = candidateLength;
      break;
    }
    const candidate = selected;
    if (!candidate) break;
    clips.push({
      id: uuidv4(),
      videoJobId: candidate.asset.videoJobId,
      sourceFingerprint: candidate.asset.fingerprint,
      sourceInFrame: candidate.rangeStart,
      sourceOutFrame: candidate.rangeStart + length,
      timelineInFrame: cursor,
      timelineOutFrame: cursor + length,
      boundSegmentId: segment?.id || null,
      framing: { scale: 1, offsetX: 0, offsetY: 0 },
      manualUseOverride: false,
    });
    rangeCursor.set(candidate.key, candidate.rangeStart + length);
    timelineUseCount.set(candidate.asset.videoJobId, (timelineUseCount.get(candidate.asset.videoJobId) || 0) + 1);
    cursor += length;
  }
  return { fps: FINAL_EDIT_FPS, introFrames: FINAL_EDIT_INTRO_FRAMES, bodyFrames, clips };
}

function contentChars(value: string): string[] {
  return Array.from(value.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '').toLocaleLowerCase());
}

function lcsLength(left: string[], right: string[]): number {
  const previous = new Array(right.length + 1).fill(0) as number[];
  for (const value of left) {
    let diagonal = 0;
    for (let index = 1; index <= right.length; index += 1) {
      const before = previous[index];
      previous[index] = value === right[index - 1] ? diagonal + 1 : Math.max(previous[index], previous[index - 1]);
      diagonal = before;
    }
  }
  return previous[right.length];
}

export function validateNarrationAlignment(narration: NarrationArtifact, sourceText: string): void {
  if (!narration.wordTimings.length) throw new FinalEditError('alignment_failed', '强制对齐没有返回词级时间');
  let previousEndUs = 0;
  for (const word of narration.wordTimings) {
    if (!word.text.trim() || word.startUs < previousEndUs || word.endUs <= word.startUs || word.endUs > narration.durationUs) {
      throw new FinalEditError('alignment_failed', '强制对齐时间倒退、越界或包含空词');
    }
    previousEndUs = word.endUs;
  }
  const expected = contentChars(sourceText);
  const actual = contentChars(narration.wordTimings.map((word) => word.text).join(''));
  if (lcsLength(expected, actual) / Math.max(1, expected.length) < 0.95) {
    throw new FinalEditError('alignment_failed', '强制对齐文本覆盖率低于 95%');
  }
}

export function buildAlignedSubtitleCues(script: ScriptSnapshot, narration: NarrationArtifact): SubtitleCue[] {
  const degraded = new Set(narration.alignmentDegradedSegmentIds || []);
  const cues: SubtitleCue[] = [];
  for (let index = 0; index < script.segments.length; index += 1) {
    const segment = script.segments[index];
    const segmentId = segment.id || `segment-${index + 1}`;
    const timing = narration.segmentTimings.find((item) => item.segmentId === segmentId);
    if (!timing || timing.startUs < 0 || timing.endUs > narration.durationUs || timing.endUs <= timing.startUs) {
      throw new FinalEditError('alignment_failed', `缺少 ${segmentId} 的可靠时间范围`);
    }
    const parts = splitNarrationForDisplay(segment.narration, { maxContentCharacters: 14, balanceLongParts: true });
    if (parts.length === 0) continue;
    const weights = parts.map((part) => Math.max(1, contentChars(part.sourceText).length));
    const totalWeight = weights.reduce((sum, value) => sum + value, 0);
    const alignedWords = narration.wordTimings
      .filter((word) => word.endUs > timing.startUs && word.startUs < timing.endUs)
      .map((word) => ({
        ...word,
        startUs: Math.max(timing.startUs, word.startUs),
        endUs: Math.min(timing.endUs, word.endUs),
        contentLength: contentChars(word.text).length,
      }))
      .filter((word) => word.contentLength > 0 && word.endUs > word.startUs);
    const alignedContentLength = alignedWords.reduce((sum, word) => sum + word.contentLength, 0);
    if (!degraded.has(segmentId) && alignedContentLength === 0) {
      throw new FinalEditError('alignment_failed', `缺少 ${segmentId} 的词级对齐边界`);
    }
    const alignedBoundaryUs = (contentOffset: number): number => {
      const targetOffset = Math.min(alignedContentLength, Math.max(0, contentOffset / totalWeight * alignedContentLength));
      let consumed = 0;
      for (const word of alignedWords) {
        const next = consumed + word.contentLength;
        if (targetOffset <= next) {
          const ratio = Math.min(1, Math.max(0, (targetOffset - consumed) / word.contentLength));
          return Math.round(word.startUs + (word.endUs - word.startUs) * ratio);
        }
        consumed = next;
      }
      return timing.endUs;
    };
    let cursor = timing.startUs;
    let consumedWeight = 0;
    parts.forEach((part, partIndex) => {
      consumedWeight += weights[partIndex];
      const endUs = partIndex === parts.length - 1
        ? timing.endUs
        : degraded.has(segmentId)
          ? Math.round(timing.startUs + (timing.endUs - timing.startUs) * consumedWeight / totalWeight)
          : alignedBoundaryUs(consumedWeight);
      if (endUs <= cursor || endUs > timing.endUs) {
        throw new FinalEditError('alignment_failed', `${segmentId} 的字幕边界无效`);
      }
      cues.push({ id: uuidv4(), segmentId, text: part.displayText, startUs: cursor, endUs, textSource: 'script', timingSource: degraded.has(segmentId) ? 'proportional' : 'aligned' });
      cursor = endUs;
    });
  }
  return cues;
}

function overlapInput(variant: FinalEditVariantView) {
  const files: Record<string, number> = {};
  const sequence: string[] = [];
  for (const clip of variant.timeline.clips) {
    const duration = (clip.timelineOutFrame - clip.timelineInFrame) / FINAL_EDIT_FPS;
    files[clip.sourceFingerprint] = (files[clip.sourceFingerprint] || 0) + duration;
    if (sequence.at(-1) !== clip.sourceFingerprint) sequence.push(clip.sourceFingerprint);
  }
  return { files, sequence, bgmKey: variant.bgm.trackId, coverKey: variant.cover.coverKey };
}

export function createFinalEditWorkspace(deps: FinalEditWorkspaceDependencies): FinalEditWorkspaceRuntime {
  const { db, storageRoot } = deps;
  const materialDeps = {
    db,
    storageRoot,
    probeVideo: deps.probeVideo,
    // 外部素材导入先校验 shot_set 写权限，再抽缩略图，随后在事务内原子登记原文件与派生缩略图。
    materializeThumbnail: (input: { sourcePath: string; cacheNamespace: string; cacheKey: string; frameUs: number }) =>
      materializeVideoFrame({ storageRoot, ...input, skipSourceAuthorization: true }),
  };
  const translateMaterialError = (error: unknown): never => {
    if (error instanceof MaterialImportError) throw new FinalEditError(error.code, error.message, error.status, error.details);
    throw error;
  };

  const preflight = async (input: PreflightInput): Promise<CapacityEstimate> => {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 5) throw new FinalEditError('invalid_count', '生成数量必须是 1～5');
    if (!(input.outputPreset in OUTPUT_PRESETS)) throw new FinalEditError('invalid_output_preset', '不支持的输出比例');
    if (input.selectedMaterialKeys !== undefined && !Array.isArray(input.selectedMaterialKeys)) throw new FinalEditError('material_key_invalid', '素材选择必须是数组');
    const project = db.prepare(`SELECT id FROM projects WHERE id = ?`).get(input.projectId);
    if (!project) throw new FinalEditError('project_not_found', '项目不存在', 404);
    const script = resolveTaskScript(db, input);
    const assets = selectedAssets(db, storageRoot, input.projectId, script.shotSetId, input.selectedMaterialKeys);
    if (assets.length === 0) throw new FinalEditError('no_succeeded_videos', '当前脚本分镜组没有可读取的成功视频');
    const totalSec = assets.reduce((sum, asset) => sum + Math.max(0, Number(asset.durationSec || 0)) * 0.7, 0);
    const estimatedCompleteCount = Math.min(input.count, Math.floor(totalSec / Math.max(1, script.targetDurationSec)));
    // Phase 5 covers are selectable video frames, not storyboard-only candidates.
    // Each readable source can provide multiple distinct frame buckets even before
    // the visual-analysis recommendations have been materialized.
    const coverCandidateCount = assets.length * 3;
    const warnings: string[] = [];
    if (estimatedCompleteCount < input.count) warnings.push(`预计只有 ${estimatedCompleteCount} 条可完整覆盖，其余草稿会保留缺口`);
    if (coverCandidateCount < input.count) warnings.push('独特封面底图不足，重复封面将阻止导出');
    let estimatedCost: number | null = null;
    if (input.providerId) {
      if (!input.voice?.trim()) throw new FinalEditError('tts_selection_required', '必须明确选择音色');
      validateTtsSpeed(Number(input.speed));
      const provider = db.prepare(`SELECT costPerThousandCharacters FROM final_edit_tts_providers WHERE id=? AND enabled=1`).get(input.providerId) as { costPerThousandCharacters: number } | undefined;
      if (!provider) throw new FinalEditError('tts_provider_unavailable', '口播配音供应商不存在或未启用');
      if (deps.validateTtsProvider && !deps.validateTtsProvider(input.providerId)) throw new FinalEditError('tts_provider_unconfigured', '口播配音供应商尚未配置 API Key');
      const ttsCost = getFinalEditTtsAdapter(input.providerId).estimateCost({ text: script.segments.map((segment) => segment.narration).join(''), costPerThousandCharacters: provider.costPerThousandCharacters });
      if (input.analysisProviderId && deps.validateAnalysisProvider && !deps.validateAnalysisProvider(input.analysisProviderId)) {
        throw new FinalEditError('analysis_provider_unavailable', '视觉分析供应商不存在、未配置或不支持图片理解');
      }
      const analysisCost = input.analysisProviderId && deps.estimateAnalysisCost ? deps.estimateAnalysisCost({ providerId: input.analysisProviderId, requestCount: assets.length }) : 0;
      estimatedCost = Number((ttsCost + analysisCost).toFixed(6));
    }
    return { assetCount: assets.length, videoJobIds: assets.map((asset) => asset.videoJobId), coverCandidateCount, requestedCount: input.count, estimatedCompleteCount, estimatedCost, costCurrency: 'CNY', warnings };
  };

  const load = (groupId: string, includeAssets = true): FinalEditGroupView => {
    const group = db.prepare(`SELECT * FROM final_edit_groups WHERE id = ?`).get(groupId) as Record<string, unknown> | undefined;
    if (!group) throw new FinalEditError('group_not_found', '成片组不存在', 404);
    const jobs = (db.prepare(`SELECT id, variantId, kind, status, phase, progress, estimatedCost, costCurrency, errorCode, errorMessage, startedAt, finishedAt, createdAt, inputSnapshotJson FROM final_edit_jobs WHERE groupId = ? ORDER BY createdAt DESC`).all(groupId) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      variantId: row.variantId == null ? null : String(row.variantId),
      kind: String(row.kind),
      status: String(row.status),
      phase: String(row.phase),
      progress: Number(row.progress),
      estimatedCost: row.estimatedCost == null ? null : Number(row.estimatedCost),
      costCurrency: String(row.costCurrency),
      errorCode: row.errorCode == null ? null : String(row.errorCode),
      errorMessage: row.errorMessage == null ? null : String(row.errorMessage),
      startedAt: row.startedAt == null ? null : String(row.startedAt),
      finishedAt: row.finishedAt == null ? null : String(row.finishedAt),
      createdAt: String(row.createdAt),
      renderRevision: row.kind === 'render' ? parseRenderRevisionFromSnapshot(parseJson<unknown>(String(row.inputSnapshotJson || 'null'), null)) : null,
    })) as FinalEditGroupView['jobs'];
    const latestRenderStatusByVariantId = new Map<string, string>();
    for (const job of jobs) {
      if (job.kind === 'render' && job.variantId && !latestRenderStatusByVariantId.has(job.variantId)) {
        latestRenderStatusByVariantId.set(job.variantId, job.status);
      }
    }
    const variantLifecycle = requireAccessContext().kind === 'local' ? '' : `AND EXISTS (
      SELECT 1 FROM team_resource_scopes scope
      WHERE scope.resourceType = 'final_variant' AND scope.resourceId = final_edit_variants.id
        AND scope.deletedAt IS NULL
    )`;
    const variants = (db.prepare(`SELECT * FROM final_edit_variants WHERE groupId = ? ${variantLifecycle} ORDER BY indexNum`).all(groupId) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      indexNum: Number(row.indexNum),
      outputPreset: String(row.outputPreset) as OutputPresetId,
      timeline: parseJson<VideoTimeline>(String(row.timelineJson), { fps: 24, introFrames: 20, bodyFrames: 0, clips: [] }),
      bgm: normalizeBgm(parseJson<unknown>(String(row.bgmJson), {})),
      cover: normalizeCover(parseJson(String(row.coverJson), {}), groupId, String(row.outputPreset) as OutputPresetId),
      issues: parseJson<FinalEditIssue[]>(String(row.issuesJson), []),
      matchDiagnostics: normalizeMatchDiagnostics(parseJson<unknown>(String(row.matchDiagnosticsJson || '{}'), {})),
      maxOverlap: Number(parseJson<{ maxScore?: number }>(String(row.overlapJson), {}).maxScore || 0),
      revision: Number(row.revision),
      lastRenderedRevision: row.lastRenderedRevision == null ? null : Number(row.lastRenderedRevision),
      renderStatus: latestRenderStatusByVariantId.get(String(row.id)) || null,
      previewUrl: row.previewRelativePath
        ? `/api/videos/${String(row.previewRelativePath).split(/[\\/]+/).map(encodeURIComponent).join('/')}`
        : null,
    } satisfies FinalEditVariantView));
    const script = parseJson<ScriptSnapshot>(String(group.scriptSnapshotJson), {} as ScriptSnapshot);
    const scriptCode = script.scriptCode ?? resolveRevisionScriptCode(db, String(group.projectId), script.sourceScriptRevisionId);
    const selectedKeys = parseJson<unknown[]>(String(group.selectedMaterialKeysJson || '[]'), []).map(String);
    const selectedKeySet = new Set(selectedKeys);
    // Creation selection is immutable task input, not the editor library.
    const module4Assets = includeAssets ? assetsForScript(db, storageRoot, String(group.projectId), String(group.shotSetId)) : [];
    const externalRows = includeAssets ? db.prepare(`
      SELECT id, shotSetId, originalFilename, relativePath, durationUs, fileFingerprint FROM final_edit_external_assets
      WHERE projectId=? AND shotSetId=? AND status='ready' AND mediaKind='video'
      ORDER BY createdAt, id
    `).all(group.projectId, group.shotSetId) as Array<{
      id: string; shotSetId: string; originalFilename: string; relativePath: string; durationUs: number; fileFingerprint: string;
    }> : [];
    const externalAssets = externalRows.flatMap((row) => {
      try {
        requireAccessContext().assertAccess('final_external_asset', row.id, 'read');
        const file = resolveImportedExternalAssetVideoPath(storageRoot, { projectId: String(group.projectId), shotSetId: row.shotSetId }, row.relativePath);
        const grant = authorizeManagedFileRead(file);
        const stat = fs.statSync(file);
        if (!stat.isFile() || !row.fileFingerprint || (grant && grant.sha256 !== row.fileFingerprint)) return [];
        return [{
          assetKey: `external:${row.id}`, source: 'external' as const, videoJobId: `external-asset-${row.id}`,
          shotSetId: row.shotSetId, shotId: null, filename: row.originalFilename, displayName: row.originalFilename,
          localVideoPath: file, durationSec: row.durationUs / 1e6, fileFingerprint: row.fileFingerprint, sourceVersion: sourceVersion(file, stat),
        }];
      } catch { return []; }
    });
    const sortedAssets = [...module4Assets, ...externalAssets]
      .sort((a, b) => Number(selectedKeySet.has(b.assetKey!)) - Number(selectedKeySet.has(a.assetKey!)));
    const analysisByJobId = new Map<string, Record<string, unknown>>();
    const assetVideoJobIds = [...new Set(sortedAssets.map((asset) => asset.videoJobId))];
    if (assetVideoJobIds.length > 0) {
      const placeholders = assetVideoJobIds.map(() => '?').join(',');
      const analysisRows = db.prepare(`SELECT * FROM final_edit_asset_analysis WHERE shotSetId=? AND videoJobId IN (${placeholders})`).all(group.shotSetId, ...assetVideoJobIds) as Array<Record<string, unknown>>;
      for (const row of analysisRows) analysisByJobId.set(String(row.videoJobId), row);
    }
    const fingerprintByJobId = new Map<string, string>();
    for (const asset of sortedAssets) {
      const analysis = analysisByJobId.get(asset.videoJobId);
      const stored = String(analysis?.fileFingerprint || '');
      const fingerprint = stored && asset.fileFingerprint && stored !== asset.fileFingerprint ? ''
        : stored || asset.fileFingerprint || sourceMemo.get(asset.sourceVersion!)?.fingerprint || asset.sourceVersion || '';
      fingerprintByJobId.set(asset.videoJobId, fingerprint);
    }
    const usageCountByFingerprint = new Map<string, number>();
    const assetFingerprints = [...new Set([...fingerprintByJobId.values()].filter(Boolean))];
    if (assetFingerprints.length > 0) {
      const placeholders = assetFingerprints.map(() => '?').join(',');
      const usageRows = db.prepare(`SELECT assetKey, COUNT(*) AS count FROM final_edit_usage WHERE projectId=? AND shotSetId=? AND assetKind = 'video' AND assetKey IN (${placeholders}) GROUP BY assetKey`).all(group.projectId, group.shotSetId, ...assetFingerprints) as Array<{ assetKey: string; count: number }>;
      for (const row of usageRows) usageCountByFingerprint.set(String(row.assetKey), Number(row.count || 0));
    }
    const assets = sortedAssets.map((asset) => {
      const analysis = analysisByJobId.get(asset.videoJobId);
      const generated = analysis ? parseJson<VideoAnalysisResult>(String(analysis.generatedJson), {} as VideoAnalysisResult) : null;
      const manual = analysis ? parseJson<Partial<VideoAnalysisResult>>(String(analysis.manualOverrideJson), {}) : {};
      const effective = generated ? { ...generated, ...manual } : null;
      const fingerprint = fingerprintByJobId.get(asset.videoJobId) || '';
      const externalId = asset.source === 'external' ? asset.assetKey!.slice('external:'.length) : null;
      const durationUs = sourceMemo.get(asset.sourceVersion!)?.durationUs ||
        manualDurationUs(String(analysis?.mediaJson || '{}'), String(analysis?.status || ''), Number(asset.durationSec) * 1e6, asset.source === 'external');
      const relative = asset.source === 'external' ? '' : path.relative(storageRoot, asset.localVideoPath).split(path.sep).map(encodeURIComponent).join('/');
      return {
        assetKey: asset.assetKey,
        source: asset.source,
        videoJobId: asset.videoJobId,
        shotSetId: asset.shotSetId,
        shotId: asset.shotId,
        filename: asset.filename || asset.videoJobId,
        displayName: asset.displayName || asset.filename || asset.videoJobId,
        // previewUrl 只服务浏览器播放（下载/渲染走物理路径），统一带
        // ?preview=1 走 H.264 预览衍生物——HEVC/10bit 原件浏览器放不动。
        previewUrl: externalId
          ? `/api/projects/${String(group.projectId)}/final-edit/shot-sets/${String(group.shotSetId)}/external-assets/${externalId}/media?preview=1`
          : `/api/videos/${relative}?preview=1`,
        thumbnailUrl: externalId
          ? `/api/projects/${String(group.projectId)}/final-edit/shot-sets/${String(group.shotSetId)}/external-assets/${externalId}/thumbnail`
          : `/api/final-edit-groups/${groupId}/assets/${asset.videoJobId}/thumbnail`,
        durationUs,
        fingerprint,
        analysisStatus: (analysis?.status || 'pending') as FinalEditAssetView['analysisStatus'],
        summary: effective?.summary || '',
        autoUseDisabled: Boolean(analysis?.autoUseDisabled),
        usageCount: usageCountByFingerprint.get(fingerprint) ?? 0,
      } satisfies FinalEditAssetView;
    });
    const bgmTracks = listReadyFinalEditBgmTracks(db);
    const imageCoverCandidates = db.prepare(`SELECT ia.id FROM shots s JOIN image_assets ia ON ia.id=s.latestGeneratedImageId WHERE s.shotSetId=? AND s.latestGeneratedImageId IS NOT NULL ORDER BY s.indexNum`).all(String(group.shotSetId)) as Array<{ id: string }>;
    const videoCoverCandidates = (db.prepare(`
      SELECT vj.id AS videoJobId, a.generatedJson
      FROM video_jobs vj
      JOIN final_edit_asset_analysis a ON a.videoJobId=vj.id
      WHERE vj.projectId=? AND vj.shotSetId=? AND vj.status='succeeded' AND a.status='succeeded'
        AND ${videoJobNotRejectedSql(db, 'vj')}
      ORDER BY vj.id
    `).all(String(group.projectId), String(group.shotSetId)) as Array<{ videoJobId: string; generatedJson: string }>).flatMap((row) => {
      const generated = parseJson<{ coverFrameTimesUs?: unknown[] }>(row.generatedJson, {});
      return (generated.coverFrameTimesUs || [])
        .map((value) => Math.round(Number(value)))
        .filter((value) => Number.isFinite(value) && value >= 0)
        .slice(0, 3)
        .map((frameUs) => ({ videoJobId: row.videoJobId, frameUs }));
    });
    const parsedNarrationConfig = parseJson<{ providerId?: unknown; voice?: unknown; speed?: unknown; playbackRate?: unknown; gainDb?: unknown }>(String(group.narrationConfigJson), {});
    const parsedPlaybackRate = Number(parsedNarrationConfig.playbackRate ?? 1);
    const playbackRate = Number.isFinite(parsedPlaybackRate) && parsedPlaybackRate >= 0.5 && parsedPlaybackRate <= 2 ? parsedPlaybackRate : 1;
    const narrationConfig = {
      providerId: String(parsedNarrationConfig.providerId || ''),
      voice: String(parsedNarrationConfig.voice || ''),
      speed: Number(parsedNarrationConfig.speed || 1),
      playbackRate,
      gainDb: normalizeNarrationGainDb(parsedNarrationConfig.gainDb),
    };
    const reassembled = filmView(db, groupId);
    const coverTitleView = parseCoverTitleState(String(group.coverTitleJson), script.coverTitleParts || splitCoverTitle(script.title || ''));
    const subtitleCuesView: SubtitleCue[] = reassembled
      ? reassembled.content.subtitles.map((cue, i) => ({
        id: `line-${i}`, segmentId: `line-${i}`, text: cue.text,
        startUs: Math.round((cue.startFrame - 20) / 24 * 1e6),
        endUs: Math.round((cue.endFrame - 20) / 24 * 1e6),
        textSource: 'manual' as const, timingSource: 'manual' as const,
      }))
      : parseJson<SubtitleCue[]>(String(group.subtitleStateJson), []);
    const totalDurationUs = reassembled && variants[0]
      ? Math.round((variants[0].timeline.bodyFrames + FINAL_EDIT_INTRO_FRAMES) / FINAL_EDIT_FPS * 1e6)
      : FINAL_EDIT_INTRO_DURATION_US + Number(group.narrationDurationUs) / playbackRate;
    const packagingView = parsePackagingConfig(group.packagingJson);
    const layoutVars = packagingView.enabled && packagingView.layoutRuntimeBundleVersion === 2
      ? buildPackagingVars({
        coverTitle: { primary: coverTitleView.primary.text, secondary: coverTitleView.secondary.text },
        subtitleCues: subtitleCuesView,
        project: loadProjectPackagingData(db, String(group.projectId)),
        overrides: packagingView.varsOverrides,
      })
      : null;
    return {
      id: String(group.id), projectId: String(group.projectId), scriptDraftId: String(group.scriptDraftId), shotSetId: String(group.shotSetId),
      status: String(group.status), phase: String(group.phase), revision: Number(group.revision),
      reassembled,
      script: {
        sourceDraftId: String(group.scriptDraftId || '') || null,
        title: script.title || '',
        scriptCode,
        importedNarrationText: script.sourceNarrationText || '',
        editedNarrationText: String(group.editedNarrationText || script.editedNarrationText || script.fullScript || ''),
        syncState: group.scriptSyncState === 'modified' ? 'modified' : 'synced',
        sourceScriptUpdatedAt: group.sourceScriptUpdatedAt == null ? null : String(group.sourceScriptUpdatedAt),
        sourceScriptRevisionId: script.sourceScriptRevisionId ?? null,
        sourceScriptRevisionNumber: script.sourceScriptRevisionNumber == null ? null : Number(script.sourceScriptRevisionNumber),
        narrationConfig,
        selectedMaterialKeys: selectedKeys,
      },
      narrationDurationUs: Number(group.narrationDurationUs),
      totalDurationUs,
      durationGate: parseDurationGateState(group.durationGateJson),
      coverTitle: coverTitleView,
      subtitleCues: subtitleCuesView,
      textStyles: normalizeTextStyles(parseJson(String(group.textStylesJson), buildStyles())),
      variants: variants.map((variant) => {
        const firstClip = [...variant.timeline.clips].sort((a, b) => a.timelineInFrame - b.timelineInFrame)[0];
        const outputSize = OUTPUT_PRESETS[variant.outputPreset];
        return { ...variant, productionCodes: {
          scriptCode,
          openingCode: firstClip ? resolveVideoOpeningCode(db, String(group.projectId), firstClip.videoJobId, String(group.shotSetId)) : '',
          packagingCode: packagingCode(packagingView),
        }, ...(layoutVars ? {
          layoutInputHash: packagingAutoLayoutInputHash({
            config: packagingView,
            vars: layoutVars,
            totalSec: totalDurationUs / 1e6,
            coverSec: FINAL_EDIT_INTRO_DURATION_US / 1e6,
            outputWidth: outputSize.width,
            outputHeight: outputSize.height,
          }),
        } : {}) };
      }), assets, packaging: packagingView, bgmTracks,
      coverCandidates: [
        ...imageCoverCandidates.map((candidate) => ({ kind: 'storyboard_image' as const, coverKey: `image:${candidate.id}`, sourceUrl: `/api/final-edit-groups/${String(group.id)}/cover-candidates/${encodeURIComponent(`image:${candidate.id}`)}` })),
        ...videoCoverCandidates.map((candidate) => {
          const coverKey = `video:${candidate.videoJobId}:${candidate.frameUs}`;
          return { kind: 'video_keyframe' as const, coverKey, sourceUrl: `/api/final-edit-groups/${String(group.id)}/cover-candidates/${encodeURIComponent(coverKey)}` };
        }),
      ],
      jobs,
    };
  };

  const listGroups: FinalEditWorkspace['listGroups'] = (projectId, options = {}) => {
    const rows = db.prepare(`
      SELECT id, projectId, shotSetId, status, phase, revision, createdAt, updatedAt,
             scriptSnapshotJson, narrationConfigJson
      FROM final_edit_groups
      WHERE projectId=?
      ORDER BY updatedAt DESC, createdAt DESC
    `).all(projectId) as Array<{
      id: string;
      projectId: string;
      shotSetId: string;
      status: string;
      phase: string;
      revision: number;
      createdAt: string;
      updatedAt: string;
      scriptSnapshotJson: string;
      narrationConfigJson: string;
    }>;
    if (rows.length === 0) return { groups: [], ...(options.summaryOnly || options.shotSetId ? { summaries: [] } : {}) };
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const variantCounts = new Map<string, number>();
    for (const row of db.prepare(`
      SELECT groupId, COUNT(*) AS count FROM final_edit_variants
      WHERE groupId IN (${placeholders}) GROUP BY groupId
    `).all(...ids) as Array<{ groupId: string; count: number }>) {
      variantCounts.set(row.groupId, Number(row.count) || 0);
    }
    const prepareCreatedAt = new Map<string, string>();
    for (const row of db.prepare(`
      SELECT groupId, MAX(createdAt) AS createdAt FROM final_edit_jobs
      WHERE kind='prepare' AND groupId IN (${placeholders}) GROUP BY groupId
    `).all(...ids) as Array<{ groupId: string; createdAt: string }>) {
      if (row.createdAt) prepareCreatedAt.set(row.groupId, row.createdAt);
    }
    const summaries = rows.map((row): FinalEditGroupSummary => {
      const script = parseJson<{ title?: unknown }>(row.scriptSnapshotJson, {});
      const narration = parseJson<{ speed?: unknown }>(row.narrationConfigJson, {});
      const speed = Number(narration.speed);
      return {
        id: row.id,
        projectId: row.projectId,
        shotSetId: row.shotSetId,
        status: row.status,
        phase: row.phase,
        revision: Number(row.revision),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        script: {
          title: typeof script.title === 'string' ? script.title : '',
          narrationConfig: { speed: Number.isFinite(speed) && speed > 0 ? speed : 1 },
        },
        variantCount: variantCounts.get(row.id) ?? 0,
        prepareCreatedAt: prepareCreatedAt.get(row.id) ?? row.updatedAt,
      };
    });
    if (options.summaryOnly) return { groups: [], summaries };

    let fullIds = ids;
    if (options.shotSetId) {
      const target = rows.filter((row) => row.shotSetId === options.shotSetId);
      const editing = target.find((row) => row.status === 'editing');
      const latestPreviewable = target.find((row) =>
        (row.status === 'ready' || row.status === 'partial') && variantCounts.has(row.id));
      const pendingPrepare = target.find(isFinalEditPreparePending);
      fullIds = target.filter((row) => row === pendingPrepare || row === editing || row === latestPreviewable).map((row) => row.id);
      return {
        groups: fullIds.map((id) => load(id)),
        summaries,
      };
    }
    return { groups: fullIds.map((id) => load(id)) };
  };

  // Only HTTP previews need to fill in automatic request durations on a cold
  // read. Summary prefetch and the synchronous projections never launch probes.
  const fillPreviewDurations = async (groups: FinalEditGroupView[]) => {
    const missing = groups.flatMap(group => group.assets
      .filter(asset => asset.fingerprint && !asset.durationUs && asset.analysisStatus !== 'succeeded')
      .map(asset => ({ groupId: group.id, asset })));
    await mapWithConcurrency(missing, 4, async ({ groupId, asset }) => {
      try {
        const source = manualSourceRecord(db, storageRoot, groupId, asset.videoJobId);
        if (source) asset.durationUs = await measuredPreviewDuration(source);
      } catch { /* A missing or unreadable video stays unavailable in this projection. */ }
    });
  };

  const loadForPreview = async (groupId: string) => {
    const group = load(groupId);
    await fillPreviewDurations([group]);
    return group;
  };
  const listGroupsForPreview: FinalEditWorkspaceRuntime['listGroupsForPreview'] = async (...args) => {
    const result = listGroups(...args);
    await fillPreviewDurations(result.groups);
    return result;
  };

  const ensureMixcutDraft = (input: EnsureMixcutDraftInput): FinalEditGroupView => {
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('shot_set', input.shotSetId, 'write');
    const ownership = db.prepare(`SELECT 1 FROM shot_sets WHERE id=? AND projectId=?`).get(input.shotSetId, input.projectId);
    if (!ownership) throw new FinalEditError('shot_set_not_found', '分镜组不存在或不属于当前项目', 404);
    if (!input.providerId.trim() || !input.voice.trim()) throw new FinalEditError('tts_selection_required', '必须明确选择口播配音供应商和音色');
    validateTtsSpeed(input.speed);
    const provider = db.prepare(`SELECT 1 FROM final_edit_tts_providers WHERE id=? AND enabled=1`).get(input.providerId);
    if (!provider) throw new FinalEditError('tts_provider_unavailable', '口播配音供应商不存在或未启用');
    const script = resolveEditingScript(db, input);
    const selectedMaterialKeys = input.selectedMaterialKeys.length
      ? selectedAssets(db, storageRoot, input.projectId, input.shotSetId, input.selectedMaterialKeys).map((asset) => asset.assetKey!)
      : [];
    const groupId = uuidv4();
    const titleParts = script.coverTitleParts || splitCoverTitle(script.title);
    const createdAt = now();
    const narrationHash = sha256(JSON.stringify({ kind: 'editing-draft', groupId }));
    const create = db.transaction(() => {
      db.prepare(`INSERT INTO final_edit_groups (id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash, analysisProviderId, narrationConfigJson, coverTitleJson, textStylesJson, editedNarrationText, scriptSyncState, sourceScriptUpdatedAt, selectedMaterialKeysJson, status, phase, revision, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'editing', 'editing', 0, ?, ?)`).run(groupId, input.projectId, script.sourceDraftId || '', input.shotSetId, JSON.stringify(script), narrationHash, input.analysisProviderId || '', JSON.stringify({ providerId: input.providerId, voice: input.voice, speed: input.speed, gainDb: NARRATION_GAIN_DB_DEFAULT }), JSON.stringify({ enabled: false, primary: { id: 'primary', text: titleParts.primary, textSource: 'script' }, secondary: { id: 'secondary', text: titleParts.secondary, textSource: 'script' } }), JSON.stringify(buildStyles()), script.editedNarrationText, script.scriptSyncState, script.sourceScriptUpdatedAt, JSON.stringify(selectedMaterialKeys), createdAt, createdAt);
      access.registerInheritedScope({
        resourceType: 'final_group', resourceId: groupId,
        parent: { resourceType: 'shot_set', resourceId: input.shotSetId },
      });
      db.prepare(`UPDATE final_edit_groups SET packagingJson=? WHERE id=?`).run(JSON.stringify({ enabled: true, template: DEFAULT_PACKAGING_TEMPLATE, varsOverrides: {}, pointCuesLayoutVersion: 2, layoutRuntimeBundleVersion: 2 }), groupId);
    });
    create.immediate();
    return load(groupId);
  };

  const refreshOverlap = (groupId: string) => {
    const view = load(groupId, false);
    const coverCounts = new Map<string, number>();
    for (const variant of view.variants) if (variant.cover.coverKey) coverCounts.set(variant.cover.coverKey, (coverCounts.get(variant.cover.coverKey) || 0) + 1);
    for (const variant of view.variants) {
      let maxScore = 0;
      for (const other of view.variants) {
        if (variant.id === other.id) continue;
        maxScore = Math.max(maxScore, calculateOverlapScore(overlapInput(variant), overlapInput(other)).score);
      }
      const issues = variant.issues.filter((issue) => issue.code !== 'high_overlap' && issue.code !== 'duplicate_cover');
      if (maxScore >= 0.7) issues.push({ code: 'high_overlap', severity: 'warning', message: `与同组成片的最高重合度为 ${Math.round(maxScore * 100)}%` });
      if (variant.cover.coverKey && (coverCounts.get(variant.cover.coverKey) || 0) > 1) issues.push({ code: 'duplicate_cover', severity: 'blocking', message: '同组成片必须使用不同的封面底图' });
      db.prepare(`UPDATE final_edit_variants SET overlapJson=?, issuesJson=? WHERE id=?`).run(JSON.stringify({ maxScore }), JSON.stringify(issues), variant.id);
    }
  };

  const prepare = async (jobId: string, groupId: string, input: StartFinalEditInput, script: ScriptSnapshot, signal?: AbortSignal, bgmPool?: ScannedBgmTrack[]): Promise<void> => {
    const phaseRank = (phase: string) => ['analyzing', 'synthesizing', 'duration_check', 'matching', 'previewing'].indexOf(phase);
    const updateJob = (phase: string, progress: number) => {
      const current = db.prepare(`SELECT phase, progress FROM final_edit_jobs WHERE id=? AND status='running'`).get(jobId) as { phase: string; progress: number } | undefined;
      if (!current) return;
      if (progress < current.progress || (progress === current.progress && phaseRank(phase) < phaseRank(current.phase))) return;
      db.transaction(() => {
        db.prepare(`UPDATE final_edit_jobs SET phase=?, progress=? WHERE id=? AND status='running'`).run(phase, progress, jobId);
        db.prepare(`UPDATE final_edit_groups SET phase=?, updatedAt=? WHERE id=?`).run(phase, now(), groupId);
      })();
    };
    // 处理明细（detailJson）：给创作页看的逐行日志——逐条素材分析/逐句口播，只保留最近窗口。
    const detailLines: string[] = [];
    const pushDetail = (line: string | null, current?: string) => {
      if (line) detailLines.push(line);
      db.prepare(`UPDATE final_edit_jobs SET detailJson=? WHERE id=? AND status='running'`).run(JSON.stringify({ lines: detailLines.slice(-40), current: current ?? '' }), jobId);
    };
    try {
      assertNotAborted(signal);
      updateJob('analyzing', 0);
      const rows = selectedAssets(db, storageRoot, input.projectId, script.shotSetId, input.selectedMaterialKeys);
      pushDetail(`文案拆分完成：共 ${script.segments.length} 句`, `正在分析素材 1/${rows.length}…`);
      let completed = 0;
      const prepared = await mapAnalysisMaterials(rows, async (row, index, analysisSignal): Promise<PreparedAsset> => {
        assertNotAborted(analysisSignal);
        const assetName = row.displayName || row.filename || row.videoJobId;
        pushDetail(null, `正在分析素材 ${index + 1}/${rows.length}：${assetName}（已完成 ${completed}）`);
        const result = await analyzeFinalEditAsset(deps, {
          filePath: row.localVideoPath, videoJobId: row.videoJobId, shotSetId: row.shotSetId,
          providerId: input.analysisProviderId || '', mode: 'prepare', signal: analysisSignal,
        }).catch((error: unknown) => {
          const failure = error as { code?: string; failureCode?: unknown } | null;
          if (failure?.code !== 'llm_execution_unknown') throw error;
          const reason = transportFailureHint(failure.failureCode) || '模型调用结果尚未确认';
          const action = rows.length > 1 ? '排除这条素材' : '改选其他素材';
          throw new FinalEditError(failure.code,
            `素材「${assetName}」分析未完成，${reason}。为避免重复计费，未自动重试。可在「导入素材」${action}后重新创作，或联系管理员核对。`);
        });
        assertNotAborted(analysisSignal);
        const { fingerprint, media, analysis } = result;
        const analysisNote = result.status === 'local'
          ? `${transportFailureHint(analysis.localSceneReason)}，已按本地切镜继续`
          : result.status === 'succeeded' ? (result.cacheHit ? '缓存命中' : '分析成功') : '分析失败，已降级';
        if (result.status === 'succeeded') {
          for (const frameUs of (analysis.coverFrameTimesUs || []).slice(0, 3)) {
            assertNotAborted(analysisSignal);
            const lastSafeFrameUs = Math.max(0, media.durationUs - Math.max(50_000, Math.ceil(1_000_000 / Math.max(1, media.fps))));
            const safeFrameUs = Math.max(0, Math.min(lastSafeFrameUs, frameUs));
            const frameInput = { sourcePath: row.localVideoPath, cacheNamespace: path.join('covers', groupId), cacheKey: `video:${row.videoJobId}:${safeFrameUs}:${fingerprint}`, frameUs: safeFrameUs };
            try {
              if (deps.materializeCoverFrame) await deps.materializeCoverFrame(frameInput);
              else await materializeVideoFrame({ storageRoot, ...frameInput });
            } catch { /* 封面候选抽帧失败不应淘汰已经成功分析的完整视频。 */ }
          }
        }
        const analysisState = db.prepare(`SELECT manualOverrideJson, autoUseDisabled FROM final_edit_asset_analysis WHERE videoJobId=?`).get(row.videoJobId) as { manualOverrideJson: string; autoUseDisabled: number } | undefined;
        const manual = parseJson<Partial<VideoAnalysisResult>>(analysisState?.manualOverrideJson || '{}', {});
        assertNotAborted(analysisSignal);
        const asset: PreparedAsset = {
          ...row,
          ...media,
          fingerprint,
          analysis: { ...analysis, ...manual },
          autoUseDisabled: Boolean(analysisState?.autoUseDisabled),
          existingUsageCount: 0,
          analysisStatus: result.status,
        };
        completed += 1;
        pushDetail(`素材分析 ${completed}/${rows.length}：${assetName}（${analysisNote}）`);
        updateJob('analyzing', completed / Math.max(1, rows.length) * 0.3);
        return asset;
      }, signal);
      if (prepared.length === 0) throw new FinalEditError('no_succeeded_videos', '没有可读取的视频素材');

      // 分析只在抽帧时占用媒体资源；后续 TTS/预览继续沿用重任务串行保护。
      await runFinalEditHeavyJob(async () => {
      assertNotAborted(signal);
      // 其他组可在本组分析期间完成；进入串行匹配阶段时才读取最新使用次数。
      for (const asset of prepared) {
        const usage = db.prepare(`SELECT COUNT(*) AS count FROM final_edit_usage WHERE projectId=? AND shotSetId=? AND assetKind='video' AND assetKey=?`).get(input.projectId, script.shotSetId, asset.fingerprint) as { count: number };
        asset.existingUsageCount = Number(usage?.count || 0);
      }
      updateJob('synthesizing', 0.3);
      const narrationHash = String((db.prepare(`SELECT narrationHash FROM final_edit_groups WHERE id = ?`).get(groupId) as { narrationHash: string }).narrationHash);
      const normalizedSegments = script.segments.map((segment, index) => ({ segmentId: segment.id || `segment-${index + 1}`, narration: segment.narration }));
      const existingNarration = db.prepare(`SELECT narrationAudioPath, narrationDurationUs, wordTimingsJson, subtitleStateJson FROM final_edit_groups WHERE id=?`).get(groupId) as { narrationAudioPath: string | null; narrationDurationUs: number; wordTimingsJson: string; subtitleStateJson: string };
      const storedTimings = parseStoredNarrationTimings(existingNarration.wordTimingsJson);
      const existingCues = parseJson<SubtitleCue[]>(existingNarration.subtitleStateJson, []);
      const reusingNarration = Boolean(existingNarration.narrationAudioPath && existingNarration.narrationDurationUs > 0 && storedTimings.words.length > 0);
      pushDetail(null, reusingNarration ? '正在校验已有口播音频…' : `正在生成口播 0/${normalizedSegments.length}…`);
      const narration = reusingNarration
        ? {
            relativePath: existingNarration.narrationAudioPath!,
            durationUs: existingNarration.narrationDurationUs,
            wordTimings: storedTimings.words,
            segmentTimings: storedTimings.segments.length ? storedTimings.segments : normalizedSegments.map((segment) => {
              const matching = existingCues.filter((cue) => cue.segmentId === segment.segmentId);
              return { segmentId: segment.segmentId, startUs: Math.min(...matching.map((cue) => cue.startUs)), endUs: Math.max(...matching.map((cue) => cue.endUs)) };
            }),
            alignmentDegradedSegmentIds: storedTimings.alignmentDegradedSegmentIds,
          }
        : await deps.synthesize({
            projectId: input.projectId,
            scriptDraftId: String(input.scriptDraftId || ''), segments: normalizedSegments,
            providerId: input.providerId, voice: input.voice, speed: input.speed, narrationHash,
            signal,
            onSegmentComplete: (completed, total) => {
              updateJob('synthesizing', 0.3 + completed / Math.max(1, total) * 0.25);
              pushDetail(null, `正在生成口播 ${completed}/${total}…`);
            },
          });
      pushDetail(reusingNarration ? '复用已有口播音频' : `口播生成完成：共 ${normalizedSegments.length} 句`);
      assertNotAborted(signal);
      if (!(narration.alignmentDegradedSegmentIds || []).length) {
        validateNarrationAlignment(narration, script.segments.map((segment) => segment.narration).join(''));
      }

      updateJob('synthesizing', 0.55);
      const cues = reusingNarration ? existingCues : buildAlignedSubtitleCues(script, narration);
      updateJob('duration_check', 0.56);
      const durationRow = db.prepare(`SELECT durationGateJson FROM final_edit_groups WHERE id=?`).get(groupId) as { durationGateJson: string };
      const previousDurationGate = parseDurationGateState(durationRow.durationGateJson);
      const durationEvaluation = evaluateFinalDurationGate({
        targetTotalSec: script.targetDurationSec,
        actualNarrationUs: narration.durationUs,
      });
      const evaluatedDurationGate = stateFromDurationEvaluation({
        narrationHash,
        evaluation: durationEvaluation,
        smartFitAttempts: previousDurationGate?.narrationHash === narrationHash ? previousDurationGate.smartFitAttempts : 0,
        checkedAt: now(),
      });
      const durationGateForRun = evaluatedDurationGate;
      updateJob('matching', 0.6);
      const bgmTracks = bgmPool ? readAcceptedBgmTracks(db, bgmPool) : await scanFinalEditBgm(db, storageRoot);
      const settings = db.prepare(`SELECT autoUseLimit FROM final_edit_project_settings WHERE projectId=?`).get(input.projectId) as { autoUseLimit: number } | undefined;
      const autoUseLimit = Math.max(1, Math.min(10, Number(settings?.autoUseLimit || 2)));
      const matchingAssets = prepared.filter((asset) => asset.analysisStatus !== 'failed' && !asset.autoUseDisabled);
      const semanticScenes = flattenPreparedSemanticScenes(matchingAssets);
      // 本地切镜能参与时长匹配，但没有描述时不能请模型猜语义。保留原列位置供匹配器使用。
      const localAssets = new Set(matchingAssets.filter(asset => asset.analysisStatus === 'local').map(asset => asset.assetKey));
      const scorableScenes: SemanticScene[] = [];
      const scoreColumns = semanticScenes.map(scene => {
        if (localAssets.has(scene.assetKey) && !scene.description && !scene.labels.length) return -1;
        return scorableScenes.push(scene) - 1;
      });
      const restoreColumns = (scores: number[]) => scoreColumns.map(column => column < 0 ? 0 : scores[column]);
      const matcherAssets = matchingAssets.map((asset) => ({
        assetKey: asset.assetKey!,
        role: asset.role,
        ...(asset.shotId ? { shotId: asset.shotId } : {}),
        durationUs: asset.durationUs,
        source: asset.source || 'module4' as const,
        scenes: semanticScenes.filter((scene) => scene.assetKey === asset.assetKey).map((scene) => ({
          startUs: scene.startUs,
          endUs: scene.endUs,
          labels: scene.labels,
          quality: scene.quality,
        })),
      }));
      const timedMatchSourceSegments = script.segments.map((segment, index) => {
        const segmentId = segment.id || `segment-${index + 1}`;
        const timing = narration.segmentTimings.find((item) => item.segmentId === segmentId);
        if (!timing) throw new FinalEditError('alignment_failed', `缺少 ${segmentId} 的真实 TTS 时长`);
        return {
          id: segmentId,
          ...(segment.shotId ? { shotId: segment.shotId } : {}),
          text: segment.narration,
          startUs: timing.startUs,
          endUs: timing.endUs,
        };
      });
      const maxSceneDurationUs = Math.max(0, ...semanticScenes.map((scene) => scene.endUs - scene.startUs));
      const ttsAwareMatchSentences = buildTtsAwareMatchSentences({
        segments: timedMatchSourceSegments,
        wordTimings: narration.wordTimings,
        maxSceneDurationUs,
        availableSceneCount: semanticScenes.length,
      });
      const videoCoverChoices = matchingAssets.flatMap((asset) => {
        const frameDurationUs = Math.ceil(1_000_000 / FINAL_EDIT_FPS);
        const lastSafeFrameUs = Math.max(0, asset.durationUs - frameDurationUs);
        const recommended = (asset.analysis.coverFrameTimesUs || [])
          .map((value) => Math.max(0, Math.min(lastSafeFrameUs, Math.round(Number(value)))))
          .filter((value) => Number.isFinite(value));
        const frameTimes = [
          ...recommended,
          Math.round(lastSafeFrameUs * 0.25),
          Math.round(lastSafeFrameUs * 0.5),
          Math.round(lastSafeFrameUs * 0.75),
        ].map((value) => Math.round(Math.floor(value * FINAL_EDIT_FPS / 1_000_000) * 1_000_000 / FINAL_EDIT_FPS));
        return [...new Set(frameTimes)].slice(0, 3).map((frameTimeUs) => ({ asset, frameTimeUs }));
      });
      const sourceSegmentById = new Map(script.segments.map((segment) => [segment.id, segment]));
      const semanticSentences: SemanticSentence[] = ttsAwareMatchSentences.map((sentence) => {
        const sourceSegment = sourceSegmentById.get(sentence.sourceSegmentId);
        const text = buildMixcutSemanticText({
          narration: sentence.text,
          sourceScriptVersion: script.sourceScriptVersion,
          sourceSegment,
        });
        return {
          id: sentence.id,
          text,
          keywords: [...new Set([
            ...extractMatchKeywords(sentence.text),
            ...(sourceSegment?.visualKeywords || []).slice(0, 8),
          ])].slice(0, 12),
        };
      });
      const semanticResult = await resolveFinalEditSemanticScores({
        db,
        sentences: semanticSentences,
        scenes: scorableScenes,
        providerId: input.analysisProviderId || '',
        executionContext: {
          taskId: jobId,
          step: 'semantic:1',
          scope: { resourceType: 'project', resourceId: input.projectId },
        },
        score: deps.scoreSemanticMatrix,
        sleep: deps.semanticRetrySleep,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => deps.log?.({
          jobId,
          projectId: input.projectId,
          level: 'warn',
          attempt,
          message: `语义评分失败，将进行第 ${attempt + 1}/${maxAttempts} 次尝试（${delayMs}ms）：${error instanceof Error ? error.message : String(error)}`,
        }),
        onFailure: (error, attempts) => deps.log?.({
          jobId,
          projectId: input.projectId,
          level: 'error',
          attempt: attempts,
          message: `语义评分不可用，已降级到关键词匹配：${error instanceof Error ? error.message : String(error)}`,
        }),
      });
      const beatResult = deps.detectBeatPoints
        ? await deps.detectBeatPoints({ audioPath: resolveStoragePath(storageRoot, narration.relativePath), durationUs: narration.durationUs })
        : { pointsUs: [], fallback: true };
      const matcherSentences = ttsAwareMatchSentences.map((sentence, index) => ({
        ...sentence,
        keywords: semanticSentences[index].keywords,
      }));
      const sourceSegmentIdByMatchSentenceId = new Map(
        ttsAwareMatchSentences.map((sentence) => [sentence.id, sentence.sourceSegmentId]),
      );
      const matchResult = matchAudioFirst({
        sentences: matcherSentences,
        assets: matcherAssets,
        semanticScores: semanticResult.semanticScores.map(restoreColumns),
        hookScores: restoreColumns(semanticResult.hookScores),
        beatPoints: beatResult.fallback ? [] : beatResult.pointsUs,
        manualLocks: [],
        maxReuse: autoUseLimit,
        semanticFallback: semanticResult.semanticFallback,
      });
      const persistedSentenceId = (sentenceId: string) => sourceSegmentIdByMatchSentenceId.get(sentenceId) ?? sentenceId;
      const matchDiagnostics = {
        ...matchResult.diagnostics,
        backoffSentences: matchResult.diagnostics.backoffSentences.map(persistedSentenceId),
        snappedCuts: matchResult.diagnostics.snappedCuts.map((cut) => ({
          ...cut,
          previousSentenceId: persistedSentenceId(cut.previousSentenceId),
          nextSentenceId: persistedSentenceId(cut.nextSentenceId),
        })),
        gaps: matchResult.diagnostics.gaps.map((gap) => ({ ...gap, sentenceId: persistedSentenceId(gap.sentenceId) })),
        issues: matchResult.diagnostics.issues.map((issue) => ({ ...issue, sentenceId: persistedSentenceId(issue.sentenceId) })),
        selectionReasons: matchResult.diagnostics.selectionReasons.map((reason) => ({ ...reason, sentenceId: persistedSentenceId(reason.sentenceId) })),
      };
      const converted = audioFirstPlanToVideoTimeline({
        plan: matchResult.plan,
        assetsByKey: new Map(matchingAssets.map((asset) => [asset.assetKey!, { videoJobId: asset.videoJobId, fingerprint: asset.fingerprint, durationUs: asset.durationUs }])),
        narrationDurationUs: narration.durationUs,
        boundSegmentIdBySentenceId: sourceSegmentIdByMatchSentenceId,
      });
      const variants: FinalEditVariantView[] = [];
      const nextIndex = Number((db.prepare(`SELECT COALESCE(MAX(indexNum), 0) AS value FROM final_edit_variants WHERE groupId=?`).get(groupId) as { value: number }).value) + 1;
      for (let index = 0; index < input.count; index += 1) {
        const variantIndex = nextIndex + index;
        const timeline = converted.timeline;
        const coverChoice = videoCoverChoices[variantIndex - 1];
        const cover: FinalEditVariantView['cover'] = coverChoice
          ? {
              coverKey: `video:${coverChoice.asset.videoJobId}:${coverChoice.frameTimeUs}`,
              kind: 'video_keyframe',
              sourceKey: coverChoice.asset.assetKey || coverChoice.asset.videoJobId,
              sourceFingerprint: coverChoice.asset.fingerprint,
              frameTimeUs: coverChoice.frameTimeUs,
              sourceUrl: coverFrameUrl(groupId, coverChoice.asset.assetKey || coverChoice.asset.videoJobId, coverChoice.frameTimeUs, input.outputPreset, coverChoice.asset.fingerprint),
              framing: { ...DEFAULT_COVER_FRAMING },
            }
          : { coverKey: null, kind: null, sourceKey: null, frameTimeUs: 0, sourceUrl: null, framing: { ...DEFAULT_COVER_FRAMING } };
        const constraintFallbackSentenceIds = new Set(matchDiagnostics.issues
          .filter((issue) => issue.severity === 'warning')
          .map((issue) => issue.sentenceId));
        const issues = [
          ...issueList(timeline, cover.coverKey, true),
          ...converted.issues,
          ...prepared.filter((asset) => asset.analysisStatus === 'failed').map((asset) => ({ code: 'asset_analysis_failed', severity: 'warning' as const, message: `素材 ${asset.filename || asset.videoJobId} 分析失败，已从自动匹配池排除`, targetId: asset.assetKey })),
          ...prepared.filter((asset) => asset.analysisStatus === 'local').map((asset) => ({
            code: 'asset_local_scenes', severity: 'warning' as const, targetId: asset.assetKey,
            message: `素材「${asset.displayName || asset.filename || asset.videoJobId}」没有 AI 分析正文，已按本地切镜和时长参与匹配，请核对画面。`,
          })),
          ...(narration.alignmentDegradedSegmentIds || []).map((segmentId) => ({ code: 'alignment_degraded', severity: 'warning' as const, message: `句段 ${segmentId} 的字幕对齐已按真实音频时长降级`, targetId: segmentId })),
          ...(semanticResult.semanticFallback ? [{ code: 'semantic_fallback', severity: 'warning' as const, message: '语义评分不可用，本次已使用确定性关键词降级匹配' }] : []),
          ...(beatResult.fallback ? [{ code: 'beat_detection_fallback', severity: 'warning' as const, message: '未检测到可靠口播气口，本次未吸附切点' }] : []),
          ...(durationGateForRun.status === 'accepted_actual' ? [{ code: 'duration_target_overridden', severity: 'warning' as const, message: `实际总时长 ${(durationGateForRun.actualTotalUs / 1_000_000).toFixed(2)} 秒与目标 ${(durationGateForRun.targetTotalUs / 1_000_000).toFixed(2)} 秒不一致，已自动按实际时长继续` }] : []),
          ...matchDiagnostics.backoffSentences
            .filter((segmentId) => !constraintFallbackSentenceIds.has(segmentId))
            .map((segmentId) => ({ code: 'match_backoff', severity: 'warning' as const, message: `句段 ${segmentId} 使用了语义地板外候选`, targetId: segmentId })),
          ...matchDiagnostics.issues
            .filter((issue) => issue.severity === 'warning')
            .map((issue) => ({ code: 'match_material_fallback', severity: 'warning' as const, message: `句段 ${issue.sentenceId}：${issue.message}`, targetId: issue.sentenceId })),
          ...matchDiagnostics.gaps.map((gap) => ({ code: 'material_gap', severity: 'blocking' as const, message: `句段 ${gap.sentenceId} 素材不足，保留时间线缺口`, targetId: gap.sentenceId })),
        ];
        const variantId = `prepare-${sha256(`${jobId}:${variantIndex}`).slice(0, 32)}`;
        variants.push({ id: variantId, indexNum: variantIndex, outputPreset: input.outputPreset, timeline, bgm: { trackId: bgmTracks.length ? bgmTracks[(variantIndex - 1) % bgmTracks.length].id : null, gainDb: -16, loop: true, fadeInSec: 0, fadeOutSec: 0.8 }, cover, issues, matchDiagnostics, maxOverlap: 0, revision: 0, lastRenderedRevision: null, renderStatus: null, previewUrl: null });
        updateJob('matching', 0.6 + ((index + 1) / input.count) * 0.22);
      }
      updateJob('previewing', 0.82);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const previewPaths = new Map<string, string>();
      const narrationAbsolutePath = resolveStoragePath(storageRoot, narration.relativePath);
      const narrationPreviewFingerprint = fs.existsSync(narrationAbsolutePath)
        ? sha256(fs.readFileSync(narrationAbsolutePath))
        : sha256(JSON.stringify({ segments: normalizedSegments, providerId: input.providerId, voice: input.voice, speed: input.speed, durationUs: narration.durationUs }));
      for (let index = 0; index < variants.length; index += 1) {
        assertNotAborted(signal);
        const variant = variants[index];
        if (deps.warmPreview && variant.timeline.clips.length > 0) {
          try {
            const usedVideoJobIds = new Set(variant.timeline.clips.map((clip) => clip.videoJobId));
            const previewCacheKey = preparePreviewCacheKey({
              timeline: variant.timeline,
              sources: prepared
                .filter((asset) => usedVideoJobIds.has(asset.videoJobId))
                .map((asset) => ({ videoJobId: asset.videoJobId, fingerprint: asset.fingerprint })),
              narration: { fingerprint: narrationPreviewFingerprint, durationUs: narration.durationUs },
              outputPreset: variant.outputPreset,
            });
            const relativePath = path.join('final-edits', 'previews', 'prepare', `${previewCacheKey}.mp4`);
            const warmed = await deps.warmPreview({
              jobId, groupId, variant,
              sources: prepared.filter((asset) => usedVideoJobIds.has(asset.videoJobId)).map((asset) => ({ videoJobId: asset.videoJobId, absolutePath: asset.localVideoPath })),
              narrationAbsolutePath,
              relativePath,
              signal,
            });
            previewPaths.set(variant.id, warmed.relativePath);
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error;
            variant.issues.push({ code: 'preview_failed', severity: 'warning', message: '低清预览生成失败，时间线已保留，可稍后重试' });
          }
        }
        updateJob('previewing', 0.82 + ((index + 1) / variants.length) * 0.17);
      }
      // 先登记口播和原始对齐。即便提炼期间停机，恢复也能直接复用，成片组仍待收尾。
      assertNotAborted(signal);
      db.transaction(() => {
        const saved = db.prepare(`
          UPDATE final_edit_groups SET narrationAudioPath=?, narrationDurationUs=?, wordTimingsJson=?, subtitleStateJson=?
          WHERE id=? AND narrationHash=? AND EXISTS (
            SELECT 1 FROM final_edit_jobs WHERE id=? AND groupId=? AND status='running'
          )
        `).run(narration.relativePath, narration.durationUs, serializeNarrationTimings(narration),
          JSON.stringify(cues), groupId, narrationHash, jobId, groupId);
        if (!saved.changes) throw new FinalEditError('revision_conflict', '口播任务已变化，请刷新后重试', 409);
        registerManagedFile({
          absolutePath: narrationAbsolutePath,
          mimeType: 'audio/wav',
          references: [{ resourceType: 'final_group', resourceId: groupId, role: 'output' }],
        });
      }).immediate();
      // 生成收尾即备好对时卖点：与 ensurePackagingPointCues 同规则（口播哈希一致复用 / §7 编辑保护跳过），
      // 但直接用内存中的词级时间戳一次算清并随收尾事务原子落库——用户进入预览时时间轴即有卖点，
      // 不再依赖预览端点事后静默补提取（前端组视图感知不到，曾导致屏幕有卖点、时间轴空）。
      const pointCuesKey = computePointCuesKey(script.editedNarrationText);
      let preparedPoints: Awaited<ReturnType<typeof buildPointCues>> | undefined;
      try {
        const packagingRow = db.prepare(`SELECT packagingJson, narrationConfigJson FROM final_edit_groups WHERE id=?`).get(groupId) as { packagingJson: string | null; narrationConfigJson: string | null } | undefined;
        const packagingConfig = parsePackagingConfig(packagingRow?.packagingJson ?? '');
        if (packagingConfig.enabled) {
          const upToDate = Boolean(packagingConfig.pointCues?.length && packagingConfig.pointCuesKey === pointCuesKey);
          const editProtected = packagingConfig.pointCues !== undefined && packagingConfig.pointCuesEdited === true;
          if (!upToDate && !editProtected) {
            const rawRate = Number(parseJson<{ playbackRate?: unknown }>(String(packagingRow?.narrationConfigJson ?? ''), {}).playbackRate);
            const playbackRate = Number.isFinite(rawRate) ? Math.max(0.5, Math.min(2, rawRate)) : 1;
            const coverSec = FINAL_EDIT_INTRO_DURATION_US / 1e6;
            pushDetail(null, '正在提取卖点…');
            preparedPoints = await buildPointCues({
              narrationText: script.editedNarrationText,
              words: narration.wordTimings,
              subtitleCues: cues,
              sellingPoints: loadProjectSellingPoints(db, input.projectId),
              totalSec: coverSec + narration.durationUs / 1e6 / playbackRate,
              coverSec,
              narrationPlaybackRate: playbackRate,
              extractPoints: (text) => (deps.extractPackagingPoints ?? extractSellingPointsWithLLM)(text, input.analysisProviderId || undefined, signal, {
                taskId: jobId,
                scope: { resourceType: 'project', resourceId: input.projectId },
              }),
            });
            pushDetail(`卖点提取完成：${preparedPoints.pointCues.length} 条`);
          }
        }
      } catch {
        assertNotAborted(signal);
        pushDetail('暂未取得包装卖点，已保留配音和字幕对齐');
      }
      const bodyFrames = converted.timeline.bodyFrames;
      const readPackaging = db.prepare('SELECT packagingJson, revision FROM final_edit_groups WHERE id=?');
      type PackagingState = { packagingJson: string | null; revision: number };
      const withPreparedPoints = (packagingJson: string | null) => {
        const config = parsePackagingConfig(packagingJson);
        const pointsAlreadySaved = config.pointCues !== undefined
          && (config.pointCuesEdited || config.pointCuesKey === pointCuesKey);
        return config.enabled && preparedPoints && !pointsAlreadySaved
          ? mergePointCuesIntoPackagingJson(packagingJson, preparedPoints.pointCues, pointCuesKey, preparedPoints.mode).packagingJson
          : packagingJson;
      };
      const initialPackaging = readPackaging.get(groupId) as PackagingState;
      let resolvedPackagingJson: string | undefined;
      if (nextIndex === 1 && bodyFrames >= STICKER_AUTO_MIN_BODY_FRAMES) {
        try {
          const config = parsePackagingConfig(withPreparedPoints(initialPackaging.packagingJson));
          if (config.enabled && config.stickers === undefined) {
            const current = load(groupId, false);
            const dimensions = OUTPUT_PRESETS[input.outputPreset];
            const coverSec = FINAL_EDIT_INTRO_DURATION_US / 1e6;
            pushDetail(null, '正在布置包装贴纸…');
            const resolved = await resolveInitialPackagingStickers({
              config, bodyFrames, coverSec, signal,
              vars: buildPackagingVars({
                coverTitle: { primary: current.coverTitle.primary.text, secondary: current.coverTitle.secondary.text },
                subtitleCues: cues, project: loadProjectPackagingData(db, input.projectId), overrides: config.varsOverrides,
              }),
              totalSec: (FINAL_EDIT_INTRO_DURATION_US + narration.durationUs / current.script.narrationConfig.playbackRate) / 1e6,
              outputWidth: dimensions.width, outputHeight: dimensions.height,
            }, deps.resolvePackagingLayout);
            if (resolved) resolvedPackagingJson = JSON.stringify(resolved);
          }
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw error;
          for (const variant of variants) {
            variant.issues.push({ code: 'sticker_auto_layout_failed', severity: 'warning', message: '基础贴纸自动布置失败，可在「贴纸」中重试' });
          }
        }
      }
      assertNotAborted(signal);
      const transaction = db.transaction(() => {
        const currentPackaging = readPackaging.get(groupId) as PackagingState;
        const nextPackagingJson = resolvedPackagingJson && currentPackaging.revision === initialPackaging.revision
          && currentPackaging.packagingJson === initialPackaging.packagingJson
          ? resolvedPackagingJson : withPreparedPoints(currentPackaging.packagingJson);
        const finalized = db.prepare(`UPDATE final_edit_groups SET durationGateJson=?, packagingJson=?, status=?, phase='ready', revision=revision+1, updatedAt=? WHERE id=? AND narrationHash=?`)
          .run(JSON.stringify(durationGateForRun), nextPackagingJson, variants.some((variant) => variant.issues.some((issue) => issue.severity === 'blocking')) ? 'partial' : 'ready', now(), groupId, narrationHash);
        if (!finalized.changes) throw new FinalEditError('revision_conflict', '口播已变化，请刷新后重试', 409);
        for (let index = 0; index < variants.length; index += 1) {
          const variant = variants[index];
          db.prepare(`INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, issuesJson, matchDiagnosticsJson, overlapJson, revision, previewRelativePath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, ?, ?, ?)`).run(variant.id, groupId, variant.indexNum, variant.outputPreset, JSON.stringify(variant.timeline), JSON.stringify(variant.bgm), JSON.stringify(variant.cover), JSON.stringify(variant.issues), JSON.stringify(variant.matchDiagnostics || {}), previewPaths.get(variant.id) || null, now(), now());
          requireAccessContext().registerInheritedScope({
            resourceType: 'final_variant', resourceId: variant.id,
            parent: { resourceType: 'final_group', resourceId: groupId },
          });
          const previewRelativePath = previewPaths.get(variant.id);
          if (requireAccessContext().kind === 'team' && previewRelativePath) {
            registerManagedFile({
              absolutePath: path.join(storageRoot, previewRelativePath),
              mimeType: 'video/mp4',
              references: [{ resourceType: 'final_variant', resourceId: variant.id, role: 'derivative' }],
            });
          }
          db.prepare(`INSERT OR IGNORE INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('variant', ?, 0, ?, '{"type":"initial"}', ?)`).run(variant.id, JSON.stringify({ timeline: variant.timeline, bgm: variant.bgm, cover: variant.cover, issues: variant.issues, matchDiagnostics: variant.matchDiagnostics }), now());
          const uniqueFingerprints = new Set(variant.timeline.clips.map((clip) => clip.sourceFingerprint));
          for (const fingerprint of uniqueFingerprints) db.prepare(`INSERT OR IGNORE INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'video', ?, ?)`).run(`${variant.id}:0`, input.projectId, script.shotSetId, groupId, variant.id, fingerprint, now());
          for (const asset of prepared) if (uniqueFingerprints.has(asset.fingerprint)) asset.existingUsageCount += 1;
          if (variant.cover.coverKey) db.prepare(`INSERT OR IGNORE INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'cover', ?, ?)`).run(`${variant.id}:0`, input.projectId, script.shotSetId, groupId, variant.id, variant.cover.coverKey, now());
          if (variant.bgm.trackId) db.prepare(`INSERT OR IGNORE INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'bgm', ?, ?)`).run(`${variant.id}:0`, input.projectId, script.shotSetId, groupId, variant.id, variant.bgm.trackId, now());
        }
        for (let left = 0; left < variants.length; left += 1) {
          let maxScore = 0;
          for (let right = 0; right < variants.length; right += 1) if (left !== right) maxScore = Math.max(maxScore, calculateOverlapScore(overlapInput(variants[left]), overlapInput(variants[right])).score);
          db.prepare(`UPDATE final_edit_variants SET overlapJson=? WHERE id=?`).run(JSON.stringify({ maxScore }), variants[left].id);
        }
        db.prepare(`UPDATE final_edit_jobs SET status='succeeded', phase='succeeded', progress=1, outputJson=?, errorCode=NULL, errorMessage=NULL, finishedAt=? WHERE id=? AND status='running'`).run(JSON.stringify({ groupId, variantIds: variants.map((variant) => variant.id), previewRelativePaths: Object.fromEntries(previewPaths) }), now(), jobId);
      });
      const prewarm = async () => {
        if (deps.prewarmPreviewMedia) {
          await deps.prewarmPreviewMedia({
            jobId,
            groupId,
            projectId: input.projectId,
            assets: prepared,
            variants,
            signal,
          });
          return;
        }
        const tasks: Array<{ label: string; run: () => Promise<unknown> }> = [];
        for (const asset of prepared) {
          tasks.push({
            label: `素材缩略图 ${asset.displayName || asset.filename || asset.videoJobId}`,
            run: () => materializePreviewVideoFrame({
              storageRoot,
              sourcePath: asset.localVideoPath,
              sourceFingerprint: asset.fingerprint,
              frameBucket: videoPreviewFrameBucket(asset.durationUs).bucket,
              maxEdge: 480,
              signal,
            }),
          });
        }
        const coverKeys = new Set<string>();
        for (const variant of variants) {
          let sourceKey = variant.cover.sourceKey;
          let frameTimeUs = variant.cover.frameTimeUs;
          let preset = variant.outputPreset;
          if (variant.cover.sourceUrl) {
            try {
              const url = new URL(variant.cover.sourceUrl, 'http://localhost');
              sourceKey = url.searchParams.get('sourceKey') || sourceKey;
              const parsedTime = Number(url.searchParams.get('timeUs'));
              if (Number.isFinite(parsedTime) && parsedTime >= 0) frameTimeUs = parsedTime;
              const parsedPreset = url.searchParams.get('preset');
              if (parsedPreset && parsedPreset in OUTPUT_PRESETS) preset = parsedPreset as typeof preset;
            } catch {
              // Fall back to the persisted cover fields if the URL is malformed.
            }
          }
          if (!sourceKey) continue;
          const key = `${sourceKey}:${frameTimeUs}:${preset}`;
          if (coverKeys.has(key)) continue;
          coverKeys.add(key);
          tasks.push({
            label: `默认封面 ${sourceKey}`,
            run: () => materializeCoverFrame({
              db,
              storageRoot,
              groupId,
              sourceKey: sourceKey!,
              expectedFingerprint: variant.cover.sourceFingerprint,
              timeUs: frameTimeUs,
              preset,
              preview: true,
              allowPendingGroup: true,
              signal,
            }),
          });
        }
        let cursor = 0;
        const workers = Array.from({ length: Math.min(3, tasks.length) }, async () => {
          while (cursor < tasks.length) {
            const current = tasks[cursor];
            cursor += 1;
            try {
              await current.run();
            } catch (error) {
              if (signal?.aborted || isAbortError(error)) throw error;
              deps.log?.({
                jobId,
                projectId: input.projectId,
                level: 'warn',
                attempt: 0,
                message: `${current.label}预热失败，可稍后按需生成：${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
        });
        await Promise.all(workers);
      };
      try {
        await prewarm();
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        deps.log?.({
          jobId,
          projectId: input.projectId,
          level: 'warn',
          attempt: 0,
          message: `预览素材预热失败，不影响成片准备：${error instanceof Error ? error.message : String(error)}`,
        });
      }
      assertNotAborted(signal);
      pushDetail(null, '');
      transaction();
      }, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        db.transaction(() => {
          db.prepare(`UPDATE final_edit_groups SET status='queued', phase='validating', updatedAt=? WHERE id=?`).run(now(), groupId);
          db.prepare(`UPDATE final_edit_jobs SET status='queued', phase='recovered_after_shutdown', progress=0, errorCode=NULL, errorMessage=NULL, startedAt=NULL, finishedAt=NULL WHERE id=? AND status='running'`).run(jobId);
        })();
        return;
      }
      const code = error instanceof FinalEditError ? error.code : 'prepare_failed';
      const message = error instanceof Error ? error.message : String(error);
      db.prepare(`UPDATE final_edit_groups SET status='failed', updatedAt=? WHERE id=?`).run(now(), groupId);
      db.prepare(`UPDATE final_edit_jobs SET status='failed', errorCode=?, errorMessage=?, finishedAt=? WHERE id=?`).run(code, message, now(), jobId);
      if (deps.runJobsInline) throw error;
    }
  };

  const start = async (input: StartFinalEditInput): Promise<JobRef> => {
    const access = requireAccessContext();
    let script: ScriptSnapshot;
    let executionInput = input;
    if (input.draftGroupId) {
      const draft = db.prepare(`SELECT projectId, shotSetId, scriptSnapshotJson, narrationConfigJson, analysisProviderId, selectedMaterialKeysJson FROM final_edit_groups WHERE id=?`).get(input.draftGroupId) as { projectId: string; shotSetId: string; scriptSnapshotJson: string; narrationConfigJson: string; analysisProviderId: string; selectedMaterialKeysJson: string } | undefined;
      if (!draft || draft.projectId !== input.projectId) throw new FinalEditError('draft_not_found', '混剪草稿不存在或不属于当前项目', 404);
      script = parseJson<ScriptSnapshot>(draft.scriptSnapshotJson, {} as ScriptSnapshot);
      const config = parseJson<{ providerId?: string; voice?: string; speed?: number }>(draft.narrationConfigJson, {});
      executionInput = {
        ...input,
        scriptDraftId: '',
        shotSetId: draft.shotSetId,
        editedNarrationText: script.editedNarrationText,
        selectedMaterialKeys: parseJson<unknown[]>(draft.selectedMaterialKeysJson, []).map(String),
        providerId: String(config.providerId || ''),
        voice: String(config.voice || ''),
        speed: Number(config.speed ?? 1),
        analysisProviderId: draft.analysisProviderId,
      };
    } else {
      script = resolveTaskScript(db, input);
    }
    if (!executionInput.providerId.trim() || !executionInput.voice.trim()) throw new FinalEditError('tts_selection_required', '必须明确选择口播配音供应商和音色');
    validateTtsSpeed(executionInput.speed);
    if (access.kind === 'team') access.assertAccess('shot_set', script.shotSetId, 'write');
    await preflight(executionInput);
    if (!script.segments.length) throw new FinalEditError('narration_text_required', '请输入混剪文案');
    const selectedMaterialKeys = selectedAssets(db, storageRoot, executionInput.projectId, script.shotSetId, executionInput.selectedMaterialKeys).map((asset) => asset.assetKey!);
    const normalizedInput: StartFinalEditInput = {
      ...executionInput,
      scriptDraftId: script.sourceDraftId || '',
      shotSetId: script.shotSetId,
      editedNarrationText: script.editedNarrationText,
      selectedMaterialKeys,
    };
    const provider = db.prepare(`SELECT costPerThousandCharacters FROM final_edit_tts_providers WHERE id=? AND enabled=1`).get(executionInput.providerId) as { costPerThousandCharacters: number } | undefined;
    if (!provider) throw new FinalEditError('tts_provider_unavailable', '口播配音供应商不存在或未启用');
    // A generate action creates a new editable group. Reusing a group by its
    // narration hash appended variants to the old group, so requesting one
    // output after earlier runs appeared as three or four outputs in the UI.
    const groupId = uuidv4();
    // The v1 schema also made narrationHash unique per project/script. Include
    // this generation id so new groups remain compatible with existing DBs.
    const narrationHash = sha256(JSON.stringify({ scriptDraftId: normalizedInput.scriptDraftId, narration: script.segments.map((segment) => segment.narration), providerId: executionInput.providerId, voice: executionInput.voice, speed: executionInput.speed, adapterVersion: 1, generationId: groupId }));
    const titleParts = script.coverTitleParts || splitCoverTitle(script.title);
    const jobId = uuidv4();
    const requestKey = sha256(JSON.stringify({ kind: 'prepare', groupId, count: executionInput.count, outputPreset: executionInput.outputPreset, at: Date.now() }));
    const ttsCost = getFinalEditTtsAdapter(executionInput.providerId).estimateCost({ text: script.segments.map((segment) => segment.narration).join(''), costPerThousandCharacters: provider.costPerThousandCharacters });
    const analysisCount = selectedMaterialKeys.length;
    const analysisCost = executionInput.analysisProviderId && deps.estimateAnalysisCost ? deps.estimateAnalysisCost({ providerId: executionInput.analysisProviderId, requestCount: analysisCount }) : 0;
    const estimatedCost = Number((ttsCost + analysisCost).toFixed(6));
    const jobSnapshot = {
      version: 1 as const, input: normalizedInput, scriptSnapshot: script,
      ...(access.kind === 'team' ? { bgmPool: await scanFinalEditBgm(db, storageRoot) } : {}),
    };
    const createdAt = now();
    db.transaction(() => {
    db.prepare(`INSERT INTO final_edit_groups (id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash, analysisProviderId, narrationConfigJson, coverTitleJson, textStylesJson, editedNarrationText, scriptSyncState, sourceScriptUpdatedAt, selectedMaterialKeysJson, durationGateJson, status, phase, revision, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'validating', 0, ?, ?)`).run(groupId, executionInput.projectId, normalizedInput.scriptDraftId, script.shotSetId, JSON.stringify(script), narrationHash, executionInput.analysisProviderId || '', JSON.stringify({ providerId: executionInput.providerId, voice: executionInput.voice, speed: executionInput.speed, gainDb: NARRATION_GAIN_DB_DEFAULT }), JSON.stringify({ enabled: false, primary: { id: 'primary', text: titleParts.primary, textSource: 'script' }, secondary: { id: 'secondary', text: titleParts.secondary, textSource: 'script' } }), JSON.stringify(buildStyles()), script.editedNarrationText, script.scriptSyncState, script.sourceScriptUpdatedAt, JSON.stringify(selectedMaterialKeys), JSON.stringify(createUncheckedDurationGateState({ narrationHash, targetTotalSec: script.targetDurationSec })), createdAt, createdAt);
    db.prepare(`UPDATE final_edit_groups SET packagingJson=? WHERE id=?`).run(JSON.stringify({ enabled: true, template: DEFAULT_PACKAGING_TEMPLATE, varsOverrides: {}, pointCuesLayoutVersion: 2, layoutRuntimeBundleVersion: 2 }), groupId);
      access.registerInheritedScope({
        resourceType: 'final_group', resourceId: groupId,
        parent: { resourceType: 'shot_set', resourceId: script.shotSetId },
      });
      db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, kind, status, phase, progress, requestKey, inputSnapshotJson, estimatedCost, costCurrency, createdAt) VALUES (?, ?, ?, 'prepare', 'queued', 'analyzing', 0, ?, ?, ?, 'CNY', ?)`).run(jobId, executionInput.projectId, groupId, requestKey, JSON.stringify(jobSnapshot), estimatedCost, createdAt);
      access.registerInheritedScope({
        resourceType: 'final_job', resourceId: jobId,
        parent: { resourceType: 'project', resourceId: executionInput.projectId },
      });
      access.registerTaskPrincipal({
        module: 'final_edit', taskId: jobId,
        scope: { resourceType: 'project', resourceId: executionInput.projectId },
        creationSnapshot: jobSnapshot,
      });
    }).immediate();
    if (deps.runJobsInline) await resumePrepareJob(jobId);
    else void resumePrepareJob(jobId);
    const status = (db.prepare(`SELECT status FROM final_edit_jobs WHERE id=?`).get(jobId) as { status: string }).status;
    return { id: jobId, groupId, kind: 'prepare', status };
  };

  const resolveDuration = async (input: DurationResolutionInput): Promise<JobRef> => {
    const row = db.prepare(`SELECT * FROM final_edit_groups WHERE id=?`).get(input.groupId) as Record<string, unknown> | undefined;
    if (!row) throw new FinalEditError('group_not_found', '成片组不存在', 404);
    if (Number(row.revision) !== input.expectedRevision) throw new FinalEditError('revision_conflict', '成片组已被其他操作更新', 409);
    if (row.status !== 'needs_input' || row.phase !== 'duration_review') throw new FinalEditError('duration_review_required', '当前成片组不在真实时长确认状态', 409);
    const latestJob = db.prepare(`SELECT id, status, phase, inputSnapshotJson FROM final_edit_jobs WHERE groupId=? AND kind='prepare' ORDER BY createdAt DESC, id DESC LIMIT 1`).get(input.groupId) as { id: string; status: string; phase: string; inputSnapshotJson: string } | undefined;
    if (!latestJob || latestJob.status !== 'needs_input' || latestJob.phase !== 'duration_review') throw new FinalEditError('duration_state_stale', '最新准备任务不再等待时长确认', 409);
    if (db.prepare(`SELECT 1 FROM final_edit_jobs WHERE groupId=? AND kind='prepare' AND status IN ('queued','running') LIMIT 1`).get(input.groupId)) {
      throw new FinalEditError('prepare_already_running', '当前成片组已有准备任务运行中', 409);
    }
    const gate = parseDurationGateState(row.durationGateJson);
    const narrationHash = String(row.narrationHash || '');
    if (!gate || gate.status !== 'needs_input' || gate.narrationHash !== narrationHash) throw new FinalEditError('duration_state_stale', '真实时长状态与当前口播不一致', 409);
    const storedSnapshot = parseJson<PrepareJobSnapshot | null>(latestJob.inputSnapshotJson, null);
    if (!storedSnapshot?.input || !storedSnapshot.scriptSnapshot) throw new FinalEditError('prepare_snapshot_invalid', '准备任务快照损坏', 409);

    let script = parseJson<ScriptSnapshot>(String(row.scriptSnapshotJson), storedSnapshot.scriptSnapshot);
    let nextNarrationConfig = parseJson<{ providerId: string; voice: string; speed: number; playbackRate?: number; gainDb?: number }>(String(row.narrationConfigJson), {
      providerId: storedSnapshot.input.providerId,
      voice: storedSnapshot.input.voice,
      speed: storedSnapshot.input.speed,
    });
    nextNarrationConfig = {
      ...nextNarrationConfig,
      playbackRate: nextNarrationConfig.playbackRate ?? 1,
      gainDb: normalizeNarrationGainDb(nextNarrationConfig.gainDb),
    };
    let nextHash = narrationHash;
    let nextGate: FinalEditDurationGateStateV1;
    let clearTts = false;

    if (input.action === 'accept_actual') {
      nextGate = { ...gate, status: 'accepted_actual', acceptedAt: now() };
    } else {
      let editedNarrationText = input.action === 'retry_with_changes'
        ? normalizeNarrationText(input.editedNarrationText)
        : '';
      if (input.action === 'smart_fit') {
        if (gate.smartFitAttempts >= 1) throw new FinalEditError('duration_fit_already_used', '智能贴合时长已经使用过一次', 409);
        const providerId = String(row.analysisProviderId || '').trim();
        if (!providerId || !deps.fitNarrationDuration) throw new FinalEditError('duration_fit_unavailable', '当前分析模型不可用于智能贴合，请手工修改文案或语速', 409);
        const fitted = await deps.fitNarrationDuration({
          providerId,
          script,
          actualNarrationUs: gate.actualNarrationUs,
          targetNarrationUs: gate.targetNarrationUs,
          executionContext: {
            taskId: latestJob.id,
            step: 'smart-fit:1',
            scope: { resourceType: 'project', resourceId: String(row.projectId) },
          },
        });
        editedNarrationText = normalizeNarrationText(fitted.editedNarrationText);
      }
      if (!editedNarrationText) throw new FinalEditError('narration_text_required', '请输入修改后的口播文案');
      if (input.action === 'retry_with_changes' && input.speed !== undefined) {
        validateTtsSpeed(input.speed);
        nextNarrationConfig = { ...nextNarrationConfig, speed: input.speed };
      }
      const sourceScript: MixcutSourceScript | null = script.source === 'module3'
        ? {
            version: script.sourceScriptVersion || 2,
            title: script.title,
            scriptCode: script.scriptCode,
            coverTitleParts: script.coverTitleParts,
            targetDurationSec: script.targetDurationSec,
            shotSetId: String(row.shotSetId),
            segments: script.sourceSegments || [],
            fullScript: script.sourceNarrationText || '',
          }
        : null;
      script = buildMixcutTaskScriptSnapshot({
        sourceDraftId: script.sourceDraftId,
        sourceScriptUpdatedAt: script.sourceScriptUpdatedAt,
        sourceScript,
        shotSetId: String(row.shotSetId),
        editedNarrationText,
      });
      nextHash = sha256(JSON.stringify({
        groupId: input.groupId,
        narration: script.segments.map((segment) => segment.narration),
        providerId: nextNarrationConfig.providerId,
        voice: nextNarrationConfig.voice,
        speed: nextNarrationConfig.speed,
        adapterVersion: 1,
      }));
      nextGate = createUncheckedDurationGateState({
        narrationHash: nextHash,
        targetTotalSec: script.targetDurationSec,
        smartFitAttempts: input.action === 'smart_fit' ? 1 : gate.smartFitAttempts,
      });
      clearTts = true;
    }

    const nextInput: StartFinalEditInput = {
      ...storedSnapshot.input,
      scriptDraftId: script.sourceDraftId || '',
      shotSetId: String(row.shotSetId),
      editedNarrationText: script.editedNarrationText,
      providerId: nextNarrationConfig.providerId,
      voice: nextNarrationConfig.voice,
      speed: nextNarrationConfig.speed,
    };
    let ttsCost = 0;
    if (clearTts) {
      const ttsProvider = db.prepare(`SELECT costPerThousandCharacters FROM final_edit_tts_providers WHERE id=? AND enabled=1`).get(nextNarrationConfig.providerId) as { costPerThousandCharacters: number } | undefined;
      if (!ttsProvider) throw new FinalEditError('tts_provider_unavailable', '口播配音供应商不存在或未启用');
      ttsCost = getFinalEditTtsAdapter(nextNarrationConfig.providerId).estimateCost({
        text: script.segments.map((segment) => segment.narration).join(''),
        costPerThousandCharacters: ttsProvider.costPerThousandCharacters,
      });
    }
    const analysisProviderId = String(row.analysisProviderId || '').trim();
    const analysisRequestCount = analysisProviderId ? (input.action === 'smart_fit' ? 2 : 1) : 0;
    const analysisCost = analysisProviderId && deps.estimateAnalysisCost
      ? deps.estimateAnalysisCost({ providerId: analysisProviderId, requestCount: analysisRequestCount })
      : 0;
    const estimatedCost = Number((ttsCost + analysisCost).toFixed(6));
    const jobId = uuidv4();
    const requestKey = sha256(JSON.stringify({ kind: 'prepare-duration-resolution', groupId: input.groupId, jobId }));
    const bgmPool = storedSnapshot.bgmPool ?? (requireAccessContext().kind === 'team' ? await scanFinalEditBgm(db, storageRoot) : undefined);
    db.transaction(() => {
      const current = db.prepare(`SELECT revision, status, phase, narrationHash FROM final_edit_groups WHERE id=?`).get(input.groupId) as { revision: number; status: string; phase: string; narrationHash: string } | undefined;
      if (!current || current.revision !== input.expectedRevision || current.status !== 'needs_input' || current.phase !== 'duration_review' || current.narrationHash !== narrationHash) {
        throw new FinalEditError('duration_state_stale', '等待处理期间成片组状态已经变化', 409);
      }
      if ((db.prepare(`SELECT COUNT(*) AS count FROM final_edit_variants WHERE groupId=?`).get(input.groupId) as { count: number }).count > 0) {
        throw new FinalEditError('duration_state_stale', '时长确认前不应存在成片 variant', 409);
      }
      if (clearTts) {
        db.prepare(`UPDATE final_edit_groups SET scriptSnapshotJson=?, editedNarrationText=?, scriptSyncState=?, narrationHash=?, narrationConfigJson=?, narrationAudioPath=NULL, narrationDurationUs=0, wordTimingsJson='[]', subtitleStateJson='[]', durationGateJson=?, status='queued', phase='validating', revision=revision+1, updatedAt=? WHERE id=?`).run(
          JSON.stringify(script), script.editedNarrationText, script.scriptSyncState, nextHash, JSON.stringify(nextNarrationConfig), JSON.stringify(nextGate), now(), input.groupId,
        );
      } else {
        db.prepare(`UPDATE final_edit_groups SET durationGateJson=?, status='queued', phase='validating', revision=revision+1, updatedAt=? WHERE id=?`).run(JSON.stringify(nextGate), now(), input.groupId);
      }
      db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, kind, status, phase, progress, requestKey, inputSnapshotJson, estimatedCost, costCurrency, createdAt) VALUES (?, ?, ?, 'prepare', 'queued', 'analyzing', 0, ?, ?, ?, 'CNY', ?)`).run(
        jobId,
        String(row.projectId),
        input.groupId,
        requestKey,
        JSON.stringify({ version: 1, input: nextInput, scriptSnapshot: script, bgmPool }),
        estimatedCost,
        now(),
      );
      const access = requireAccessContext();
      access.registerInheritedScope({
        resourceType: 'final_job', resourceId: jobId,
        parent: { resourceType: 'project', resourceId: String(row.projectId) },
      });
      access.registerTaskPrincipal({
        module: 'final_edit', taskId: jobId,
        scope: { resourceType: 'project', resourceId: String(row.projectId) },
        creationSnapshot: { version: 1, input: nextInput, scriptSnapshot: script },
      });
    }).immediate();
    if (deps.runJobsInline) await resumePrepareJob(jobId);
    else void resumePrepareJob(jobId);
    const status = (db.prepare(`SELECT status FROM final_edit_jobs WHERE id=?`).get(jobId) as { status: string }).status;
    return { id: jobId, groupId: input.groupId, kind: 'prepare', status };
  };

  const resumePrepareJob = async (jobId: string) => runWithTaskAccessContext(db, 'final_edit', jobId, () => resumeAuthorizedPrepareJob(jobId));

  const resumeAuthorizedPrepareJob = async (jobId: string) => {
    const row = db.prepare(`SELECT groupId, inputSnapshotJson FROM final_edit_jobs WHERE id=? AND kind='prepare' AND status='queued'`).get(jobId) as { groupId: string; inputSnapshotJson: string } | undefined;
    if (!row) return;
    const snapshot = parseJson<PrepareJobSnapshot | null>(row.inputSnapshotJson, null);
    let input = snapshot?.input;
    let script = snapshot?.scriptSnapshot;
    // Compatibility for prepare jobs written before Phase 2: their group copy
    // is already immutable and is safe to use. Recovery must never re-read
    // mutable script_drafts.
    if (!input || !script) {
      input = parseJson<StartFinalEditInput | null>(row.inputSnapshotJson, null) || undefined;
      const groupSnapshot = db.prepare(`SELECT scriptSnapshotJson FROM final_edit_groups WHERE id=?`).get(row.groupId) as { scriptSnapshotJson: string } | undefined;
      script = groupSnapshot ? parseJson<ScriptSnapshot | null>(groupSnapshot.scriptSnapshotJson, null) || undefined : undefined;
    }
    if (!input || !script || !Array.isArray(script.segments)) {
      db.prepare(`UPDATE final_edit_jobs SET status='failed', errorCode='prepare_snapshot_invalid', errorMessage='准备任务快照损坏', finishedAt=? WHERE id=? AND status='queued'`).run(now(), jobId);
      return;
    }
    const claimed = db.prepare(`UPDATE final_edit_jobs SET status='running', phase='analyzing', progress=0, attempt=attempt+1, detailJson=NULL, startedAt=?, finishedAt=NULL WHERE id=? AND kind='prepare' AND status='queued'`).run(now(), jobId);
    if (!claimed.changes) return;
    db.prepare(`UPDATE final_edit_groups SET status='running', phase='analyzing', updatedAt=? WHERE id=?`).run(now(), row.groupId);
    const registration = deps.createJobController?.() || (() => {
      const controller = new AbortController();
      return { signal: controller.signal, release: () => undefined };
    })();
    try {
      await prepare(jobId, row.groupId, input!, script!, registration.signal, snapshot?.bgmPool);
    } finally {
      registration.release();
    }
  };

  function confirmedCoverSource(groupId: string, sourceKey: string, expectedFingerprint?: string) {
    try {
      return resolveCoverFrameSource({ db, storageRoot, groupId, sourceKey, expectedFingerprint });
    } catch (error) {
      if (error instanceof CoverFrameError) throw new FinalEditError(error.code, error.message, error.status);
      throw error;
    }
  }

  const apply = (command: FinalEditCommand): MutationResult => {
    if (command.scope === 'variant') {
      const row = db.prepare(`SELECT * FROM final_edit_variants WHERE id=?`).get(command.variantId) as Record<string, unknown> | undefined;
      if (!row) throw new FinalEditError('variant_not_found', '成片草稿不存在', 404);
      if (Number(row.revision) !== command.expectedRevision) throw new FinalEditError('revision_conflict', '草稿已被其他操作更新', 409, { expectedRevision: command.expectedRevision, currentRevision: Number(row.revision) });
      const importedFilm = filmBinding(db, String(row.groupId));
      if (importedFilm && !['trim_clip', 'replace_clip', 'swap_clips', 'reorder_clips', 'restore_revision', 'set_film_content', 'set_clip_playback_rate', 'set_film_clip_duration'].includes(command.type)) {
        throw new FinalEditError('film_edit_unsupported', '实拍成片目前支持换已有候选、调整截取位置与顺序，其他编辑尚未接入固定包装', 409);
      }
      let timeline = parseJson<VideoTimeline>(String(row.timelineJson), { fps: 24, introFrames: 20, bodyFrames: 0, clips: [] });
      if (command.type === 'set_film_content') {
        if (!importedFilm) throw new FinalEditError('film_not_found', '此命令仅用于已接管实拍成片', 400);
        if (!command.content || typeof command.content !== 'object') throw new FinalEditError('film_content_invalid', '缺少成片内容', 400);
        if (command.proposalId) {
          const proposal = db.prepare("SELECT baseRevision,status FROM final_edit_proposals WHERE id=? AND variantId=? AND kind='film-content'").get(command.proposalId, command.variantId) as { baseRevision: number; status: string } | undefined;
          if (!proposal || proposal.status !== 'ready') throw new FinalEditError('proposal_not_ready', '包装提案不存在或已采用', 409);
          if (proposal.baseRevision !== Number(row.revision)) throw new FinalEditError('proposal_stale', '提案基于旧编辑版本，不能覆盖当前人工修改', 409);
        }
        timeline.filmContent = structuredClone(command.content);
      }
      let bgm = normalizeBgm(parseJson<unknown>(String(row.bgmJson), {}));
      let cover = normalizeCover(parseJson(String(row.coverJson), {}));
      // M4：记录命令执行前的 clip 集合，用于识别 insert_clip 新建的 clip。
      const clipIdsBeforeCommand = new Set(timeline.clips.map((clip) => clip.id));
      if (command.type === 'apply_proposal') {
        const proposal = db.prepare(`SELECT baseRevision, proposalJson, status FROM final_edit_proposals WHERE id=? AND variantId=?`).get(command.proposalId, command.variantId) as { baseRevision: number; proposalJson: string; status: string } | undefined;
        if (!proposal || proposal.status !== 'ready') throw new FinalEditError('proposal_not_ready', 'AI 候选不存在或不可应用', 404);
        if (proposal.baseRevision !== Number(row.revision)) {
          db.prepare(`UPDATE final_edit_proposals SET status='stale' WHERE id=?`).run(command.proposalId);
          throw new FinalEditError('proposal_stale', '草稿已变化，AI 候选不能覆盖当前编辑', 409);
        }
        const proposed = parseJson<{ timeline?: VideoTimeline }>(proposal.proposalJson, {});
        if (!proposed.timeline) throw new FinalEditError('proposal_invalid', 'AI 候选数据损坏');
        for (let index = 0; index < proposed.timeline.clips.length; index += 1) {
          const clip = proposed.timeline.clips[index];
          const overlapsSource = proposed.timeline.clips.slice(index + 1).some((other) => other.sourceFingerprint === clip.sourceFingerprint && clip.sourceInFrame < other.sourceOutFrame && clip.sourceOutFrame > other.sourceInFrame);
          if (overlapsSource) throw new FinalEditError('source_range_overlap', 'AI 候选重复使用了同一素材的重叠源区间');
        }
        timeline = proposed.timeline;
      }
      if (command.type === 'restore_revision') {
        const historical = db.prepare(`SELECT stateJson FROM final_edit_revisions WHERE scopeKind='variant' AND scopeId=? AND revision=?`).get(command.variantId, command.revision) as { stateJson: string } | undefined;
        if (!historical) throw new FinalEditError('revision_not_found', '要恢复的历史版本不存在', 404);
        const state = parseJson<{ timeline: VideoTimeline; bgm: typeof bgm; cover: typeof cover } | null>(historical.stateJson, null);
        if (!state) throw new FinalEditError('revision_invalid', '历史版本数据损坏');
        timeline = state.timeline; bgm = state.bgm; cover = state.cover;
        // Adoption is permanent; undo must not re-enable the retired editor.
        if (parseJson<VideoTimeline>(String(row.timelineJson), {} as VideoTimeline).importedFilmEditor === 'mixcut') {
          timeline.importedFilmEditor = 'mixcut';
          delete timeline.filmContent;
        }
      }
      if (command.type === 'delete_clip') {
        timeline.clips = timeline.clips.filter((clip) => clip.id !== command.clipId);
        timeline.allowGaps = true;
      }
      if (command.type === 'split_clip') {
        const index = timeline.clips.findIndex((clip) => clip.id === command.clipId);
        if (index < 0) throw new FinalEditError('clip_not_found', '视频片段不存在', 404);
        const clip = timeline.clips[index];
        const plan = planVideoClipSplit(clip, command.splitFrame);
        if (!plan) throw new FinalEditError('invalid_clip_split', '请选择片段内部的分割点，两侧视频均需至少保留 0.5 秒');
        timeline.clips.splice(index, 1,
          { ...clip, sourceOutFrame: plan.sourceSplitFrame, timelineOutFrame: plan.splitFrame },
          { ...clip, id: uuidv4(), sourceInFrame: plan.sourceSplitFrame, timelineInFrame: plan.splitFrame },
        );
      }
      if (command.type === 'set_clip_playback_rate') {
        if (importedFilm) changeFilmPlaybackRate(timeline, command.clipId, command.playbackRate);
        else changeVideoPlaybackRate(timeline, command.clipId, command.playbackRate);
      }
      if (command.type === 'set_film_clip_duration') {
        if (!importedFilm) throw new FinalEditError('film_edit_unsupported', '该时长操作仅适用于已接管实拍成片', 409);
        changeFilmClipDuration(timeline, command.clipId, command.durationFrames);
      }
      if (command.type === 'split_audio_clip' || command.type === 'delete_audio_clip') {
        const group = db.prepare('SELECT narrationDurationUs, narrationConfigJson FROM final_edit_groups WHERE id=?').get(String(row.groupId)) as { narrationDurationUs: number; narrationConfigJson: string };
        const rate = parseJson<{ playbackRate?: number }>(group.narrationConfigJson, {}).playbackRate ?? 1;
        const durationUs = group.narrationDurationUs / (command.track === 'narration' ? 1 : rate);
        if (command.track === 'bgm' && !bgm.trackId) throw new FinalEditError('bgm_not_found', '请先添加背景音乐');
        editAudioClip(timeline, command.track, durationUs, command.clipId, command.type === 'split_audio_clip' ? command.atUs : undefined);
      }
      if (command.type === 'swap_clips') {
        const ordered = [...timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame);
        const leftIndex = ordered.findIndex((clip) => clip.id === command.leftClipId);
        const rightIndex = ordered.findIndex((clip) => clip.id === command.rightClipId);
        if (leftIndex < 0 || rightIndex < 0) throw new FinalEditError('clip_not_found', '要交换的视频片段不存在', 404);
        if (Math.abs(leftIndex - rightIndex) !== 1) throw new FinalEditError('clips_not_adjacent', '只能交换相邻的视频片段');
        const first = ordered[Math.min(leftIndex, rightIndex)];
        const second = ordered[Math.max(leftIndex, rightIndex)];
        const gap = second.timelineInFrame - first.timelineOutFrame;
        const firstDuration = first.timelineOutFrame - first.timelineInFrame;
        const secondDuration = second.timelineOutFrame - second.timelineInFrame;
        const start = first.timelineInFrame;
        second.timelineInFrame = start;
        second.timelineOutFrame = start + secondDuration;
        first.timelineInFrame = second.timelineOutFrame + gap;
        first.timelineOutFrame = first.timelineInFrame + firstDuration;
      }
      if (command.type === 'reorder_clips') {
        const ordered = [...timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame || left.id.localeCompare(right.id));
        const requestedIds = command.orderedClipIds.map(String);
        const currentIds = new Set(ordered.map((clip) => clip.id));
        if (requestedIds.length !== ordered.length || new Set(requestedIds).size !== ordered.length || requestedIds.some((id) => !currentIds.has(id))) {
          throw new FinalEditError('invalid_clip_order', '片段排序必须包含当前时间轴全部且唯一的片段');
        }
        const gaps = ordered.map((clip, index) => index === 0 ? clip.timelineInFrame : clip.timelineInFrame - ordered[index - 1].timelineOutFrame);
        const byId = new Map(ordered.map((clip) => [clip.id, clip]));
        let cursor = 0;
        for (let index = 0; index < requestedIds.length; index += 1) {
          const clip = byId.get(requestedIds[index])!;
          const duration = clip.timelineOutFrame - clip.timelineInFrame;
          cursor += gaps[index];
          clip.timelineInFrame = cursor;
          clip.timelineOutFrame = cursor + duration;
          cursor = clip.timelineOutFrame;
        }
      }
      const groupId = String(row.groupId);
      const verifiedSources = new Map<string, ReturnType<typeof editableVideoSource>>();
      function verifiedSource(videoJobId: string) {
        if (!verifiedSources.has(videoJobId)) {
          verifiedSources.set(videoJobId, editableVideoSource(db, storageRoot, groupId, videoJobId));
        }
        return verifiedSources.get(videoJobId) ?? null;
      }
      function selectedFingerprint(videoJobId: string, expected: string) {
        const source = verifiedSource(videoJobId);
        if (typeof expected !== 'string' || !source?.fileFingerprint || (expected !== source.fileFingerprint && expected !== source.selectionVersion)) {
          throw new FinalEditError('shot_set_mismatch', '素材不属于当前成片或文件已变化');
        }
        return source.fileFingerprint;
      }
      if (command.type === 'insert_clip') {
        const fingerprint = selectedFingerprint(command.videoJobId, command.sourceFingerprint);
        timeline.clips.push({
          id: uuidv4(), videoJobId: command.videoJobId, sourceFingerprint: fingerprint,
          sourceInFrame: Math.round(command.sourceInFrame), sourceOutFrame: Math.round(command.sourceOutFrame),
          timelineInFrame: Math.round(command.timelineInFrame), timelineOutFrame: Math.round(command.timelineOutFrame),
          boundSegmentId: null, framing: { scale: 1, offsetX: 0, offsetY: 0 }, manualUseOverride: true,
        });
      }
      if (command.type === 'move_clip' || command.type === 'trim_clip' || command.type === 'replace_clip') {
        const clip = timeline.clips.find((item) => item.id === command.clipId);
        if (!clip) throw new FinalEditError('clip_not_found', '视频片段不存在', 404);
        if (command.type === 'move_clip') {
          const duration = clip.timelineOutFrame - clip.timelineInFrame;
          clip.timelineInFrame = Math.round(command.timelineInFrame);
          clip.timelineOutFrame = clip.timelineInFrame + duration;
        }
        if (command.type === 'trim_clip') {
          clip.sourceInFrame = Math.round(command.sourceInFrame); clip.sourceOutFrame = Math.round(command.sourceOutFrame);
          clip.timelineInFrame = Math.round(command.timelineInFrame); clip.timelineOutFrame = Math.round(command.timelineOutFrame);
          timeline.allowGaps = true;
        }
        if (command.type === 'replace_clip') {
          clip.videoJobId = command.videoJobId;
          clip.sourceFingerprint = selectedFingerprint(command.videoJobId, command.sourceFingerprint);
          clip.sourceInFrame = Math.round(command.sourceInFrame); clip.sourceOutFrame = Math.round(command.sourceOutFrame);
        }
      }
      if (command.type === 'set_bgm_gain') bgm.gainDb = Math.max(-40, Math.min(0, command.gainDb));
      if (command.type === 'set_bgm_fades') {
        const bodySec = timeline.bodyFrames / FINAL_EDIT_FPS;
        bgm.fadeInSec = Math.max(0, Math.min(bodySec, Number(command.fadeInSec) || 0));
        bgm.fadeOutSec = Math.max(0, Math.min(bodySec, Number(command.fadeOutSec) || 0));
      }
      if (command.type === 'set_bgm') {
        if (command.trackId && !db.prepare(`SELECT 1 FROM final_edit_bgm_tracks WHERE id=? AND status='ready'`).get(command.trackId)) throw new FinalEditError('bgm_not_found', 'BGM 不存在或不可用', 404);
        bgm.trackId = command.trackId;
      }
      if (command.type === 'set_cover') {
        const parsedKey = parseCoverKey(command.coverKey);
        if (!parsedKey) throw new FinalEditError('cover_not_found', '封面候选格式无效', 404);
        let kind: FinalEditVariantView['cover']['kind'];
        let sourceFingerprint: string | undefined;
        if (parsedKey.kind === 'storyboard_image') {
          const exists = db.prepare(`SELECT 1 FROM shots s JOIN final_edit_groups g ON g.id=? WHERE s.latestGeneratedImageId=? AND s.shotSetId=g.shotSetId`).get(String(row.groupId), parsedKey.imageId);
          if (!exists) throw new FinalEditError('cover_not_found', '封面不属于当前分镜组', 404);
          kind = 'storyboard_image';
        } else {
          const candidate = db.prepare(`
            SELECT a.generatedJson, a.fileFingerprint
            FROM video_jobs vj
            JOIN final_edit_asset_analysis a ON a.videoJobId=vj.id
            JOIN final_edit_groups g ON g.id=?
            WHERE vj.id=? AND vj.projectId=g.projectId AND vj.shotSetId=g.shotSetId AND a.status='succeeded'
          `).get(String(row.groupId), parsedKey.videoJobId) as { generatedJson: string; fileFingerprint: string } | undefined;
          const frames = candidate && parseJson<{ coverFrameTimesUs?: unknown[] }>(candidate.generatedJson, {}).coverFrameTimesUs;
          if (!candidate || !frames?.some((value) => Number(value) === parsedKey.frameUs)) throw new FinalEditError('cover_not_found', '视频关键帧封面不属于当前分镜组', 404);
          sourceFingerprint = confirmedCoverSource(String(row.groupId), `module4:${parsedKey.videoJobId}`, candidate.fileFingerprint).fingerprint;
          kind = 'video_keyframe';
        }
        const sourceKey = parsedKey.kind === 'video_keyframe' ? `module4:${parsedKey.videoJobId}` : null;
        const frameTimeUs = parsedKey.kind === 'video_keyframe' ? parsedKey.frameUs : 0;
        cover = {
          coverKey: command.coverKey,
          kind,
          sourceKey,
          sourceFingerprint,
          frameTimeUs,
          sourceUrl: parsedKey.kind === 'video_keyframe'
            ? coverFrameUrl(String(row.groupId), sourceKey!, frameTimeUs, String(row.outputPreset), sourceFingerprint)
            : `/api/final-edit-groups/${String(row.groupId)}/cover-candidates/${encodeURIComponent(command.coverKey)}`,
          framing: cover.framing,
        };
      }
      if (command.type === 'set_cover_framing') {
        cover.framing = {
          scale: Math.max(1, Math.min(3, command.scale)),
          offsetX: Math.max(-1, Math.min(1, command.offsetX)),
          offsetY: Math.max(-1, Math.min(1, command.offsetY)),
        };
      }
      if (command.type === 'unbind_clip' || command.type === 'bind_clip' || command.type === 'set_framing') {
        const clip = timeline.clips.find((item) => item.id === command.clipId);
        if (!clip) throw new FinalEditError('clip_not_found', '视频片段不存在', 404);
        if (command.type === 'unbind_clip') clip.boundSegmentId = null;
        if (command.type === 'bind_clip') clip.boundSegmentId = command.segmentId;
        if (command.type === 'set_framing' && ![command.scale, command.offsetX, command.offsetY].every(Number.isFinite)) throw new FinalEditError('invalid_framing', '画面参数无效');
        if (command.type === 'set_framing') clip.framing = { scale: Math.max(0.25, Math.min(3, command.scale)), offsetX: Math.max(-1, Math.min(1, command.offsetX)), offsetY: Math.max(-1, Math.min(1, command.offsetY)) };
      }
      // M4：定义「本次命令触碰的 clip 集合」。被触碰的 clip 必须合法（抛错）；
      // 未触碰的 clip 若因存量坏数据校验失败，降级为 blocking issue，不再锁死整条时间线。
      const touchedClipIds = new Set<string>();
      if (command.type === 'split_clip') {
        touchedClipIds.add(command.clipId);
        for (const clip of timeline.clips) if (!clipIdsBeforeCommand.has(clip.id)) touchedClipIds.add(clip.id);
      }
      if (command.type === 'delete_clip') {
        // 已移除的 clip 不在时间线里，不触碰任何现存 clip。
      } else if (command.type === 'move_clip' || command.type === 'trim_clip' || command.type === 'replace_clip' || command.type === 'bind_clip' || command.type === 'unbind_clip' || command.type === 'set_framing' || command.type === 'set_clip_playback_rate') {
        touchedClipIds.add(command.clipId);
      } else if (command.type === 'insert_clip') {
        for (const clip of timeline.clips) if (!clipIdsBeforeCommand.has(clip.id)) touchedClipIds.add(clip.id);
      } else if (command.type === 'swap_clips') {
        touchedClipIds.add(command.leftClipId);
        touchedClipIds.add(command.rightClipId);
      } else if (command.type === 'reorder_clips' || command.type === 'apply_proposal' || command.type === 'restore_revision' || command.type === 'set_film_clip_duration') {
        for (const clip of timeline.clips) touchedClipIds.add(clip.id);
      }
      const blockedIssues: FinalEditIssue[] = [];
      for (const clip of timeline.clips) {
        const touched = touchedClipIds.has(clip.id);
        if (![clip.timelineInFrame, clip.timelineOutFrame, clip.sourceInFrame, clip.sourceOutFrame].every(Number.isSafeInteger) || clip.timelineInFrame < 0 || clip.timelineOutFrame > timeline.bodyFrames || clip.timelineOutFrame - clip.timelineInFrame < FINAL_EDIT_MIN_CLIP_FRAMES || clip.sourceInFrame < 0 || clip.sourceOutFrame <= clip.sourceInFrame) {
          const details = { clipId: clip.id, videoJobId: clip.videoJobId, reason: 'structural_invalid', sourceInFrame: clip.sourceInFrame, sourceOutFrame: clip.sourceOutFrame, timelineInFrame: clip.timelineInFrame, timelineOutFrame: clip.timelineOutFrame, bodyFrames: timeline.bodyFrames };
          if (touched) throw new FinalEditError('source_out_of_range', '片段时间范围无效或短于 0.5 秒', 400, details);
          blockedIssues.push({ code: 'structural_invalid', severity: 'blocking', message: `片段「${clipDisplayName(db, String(row.groupId), clip.videoJobId)}」的片段时间范围无效或短于 0.5 秒`, targetId: clip.id });
          continue;
        }
        const analysis = verifiedSource(clip.videoJobId);
        const sourceFrames = sourceFrameLimit(analysis?.durationUs || 0);
        if (!analysis?.fileFingerprint || analysis.fileFingerprint !== clip.sourceFingerprint || clip.sourceOutFrame > sourceFrames) {
          const failure = clipSourceFailure(db, String(row.groupId), clip, analysis, sourceFrames);
          if (touched) throw new FinalEditError(failure.code, failure.message, 400, failure.details);
          // issue 通道保留 M3 的细分 code（source_unavailable / source_duration_missing /
          // source_fingerprint_mismatch / source_out_of_range），UI 与导出闸门可按成因展示。
          blockedIssues.push({ code: failure.code, severity: 'blocking', message: failure.message, targetId: clip.id });
        }
      }
      // 重叠是结构问题：被触碰的 clip 主动制造重叠必须拒绝；存量重叠降级为 issue。
      const orderedClips = [...timeline.clips].sort((left, right) => left.timelineInFrame - right.timelineInFrame);
      for (let index = 1; index < orderedClips.length; index += 1) {
        if (orderedClips[index].timelineInFrame < orderedClips[index - 1].timelineOutFrame) {
          if (touchedClipIds.has(orderedClips[index - 1].id) || touchedClipIds.has(orderedClips[index].id)) throw new FinalEditError('timeline_overlap', '视频片段不能重叠');
          blockedIssues.push({ code: 'timeline_overlap', severity: 'blocking', message: '视频片段发生重叠', targetId: orderedClips[index].id });
        }
      }
      if (importedFilm) projectFilmTimeline(JSON.parse(importedFilm.specJson), timeline, JSON.parse(importedFilm.candidatesJson));
      const issues = issueList(timeline, cover.coverKey, true, blockedIssues);
      const revision = Number(row.revision) + 1;
      db.transaction(() => {
        db.prepare(`INSERT INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('variant', ?, ?, ?, ?, ?)`).run(command.variantId, revision, JSON.stringify({ timeline, bgm, cover, issues }), JSON.stringify(command), now());
        db.prepare(`UPDATE final_edit_variants SET timelineJson=?, bgmJson=?, coverJson=?, issuesJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(timeline), JSON.stringify(bgm), JSON.stringify(cover), JSON.stringify(issues), revision, now(), command.variantId);
        const ownership = db.prepare(`SELECT g.projectId, g.shotSetId, g.id AS groupId FROM final_edit_groups g WHERE g.id=?`).get(groupId) as { projectId: string; shotSetId: string; groupId: string };
        db.prepare(`DELETE FROM final_edit_usage WHERE scopeKind='draft' AND variantId=?`).run(command.variantId);
        for (const fingerprint of new Set(timeline.clips.map((clip) => clip.sourceFingerprint))) db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'video', ?, ?)`).run(`${command.variantId}:${revision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, fingerprint, now());
        if (cover.coverKey) db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'cover', ?, ?)`).run(`${command.variantId}:${revision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, cover.coverKey, now());
        if (bgm.trackId) db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'bgm', ?, ?)`).run(`${command.variantId}:${revision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, bgm.trackId, now());
        if (command.type === 'apply_proposal') db.prepare(`UPDATE final_edit_proposals SET status='applied', appliedAt=? WHERE id=?`).run(now(), command.proposalId);
        if (command.type === 'set_film_content' && command.proposalId) db.prepare(`UPDATE final_edit_proposals SET status='applied', appliedAt=? WHERE id=?`).run(now(), command.proposalId);
      })();
      refreshOverlap(groupId);
      const view = load(groupId, false).variants.find((variant) => variant.id === command.variantId)!;
      return { scope: 'variant', view };
    }

    const row = db.prepare(`SELECT * FROM final_edit_groups WHERE id=?`).get(command.groupId) as Record<string, unknown> | undefined;
    if (!row) throw new FinalEditError('group_not_found', '成片组不存在', 404);
    if (Number(row.revision) !== command.expectedRevision) throw new FinalEditError('revision_conflict', '成片组已被其他操作更新', 409, { expectedRevision: command.expectedRevision, currentRevision: Number(row.revision) });
    if (command.type === 'set_packaging_config' && command.config.expectedPackagingJson !== undefined) {
      const currentPackaging = parsePackagingConfig(row.packagingJson);
      const expectedPackaging = parsePackagingConfig(command.config.expectedPackagingJson);
      // 计算期间只允许派生 Resolution 变化；其余包装字段或用户修订变化仍然冲突。
      if (!isDeepStrictEqual(
        { ...currentPackaging, layoutResolution: undefined },
        { ...expectedPackaging, layoutResolution: undefined },
      )) throw new FinalEditError('revision_conflict', '包装配置已在布局计算期间更新，请重试', 409);
    }
    if (filmBinding(db, command.groupId)) throw new FinalEditError('film_edit_unsupported', '本阶段保留已导入的配音、字幕、封面和包装；请在实拍成片预览中调整镜头', 409);
    if (command.type === 'apply_cover_editor') {
      const variantRow = db.prepare(`SELECT * FROM final_edit_variants WHERE id=? AND groupId=?`).get(command.variantId, command.groupId) as Record<string, unknown> | undefined;
      if (!variantRow) throw new FinalEditError('variant_not_found', '成片草稿不存在', 404);
      if (Number(variantRow.revision) !== command.expectedVariantRevision) throw new FinalEditError('revision_conflict', '封面草稿已被其他操作更新', 409, { expectedRevision: command.expectedVariantRevision, currentRevision: Number(variantRow.revision) });
      const rawSourceKey = String(command.draft.sourceKey || '');
      const resolvedSource = confirmedCoverSource(command.groupId, rawSourceKey, command.draft.sourceFingerprint);
      const canonicalSourceKey = resolvedSource.canonicalSourceKey;
      const videoJobId = canonicalSourceKey.startsWith('external:')
        ? `external-asset-${canonicalSourceKey.slice('external:'.length)}`
        : canonicalSourceKey.slice('module4:'.length);
      const { frameTimeUs } = videoFrameBucket(
        Math.round(Number(command.draft.frameTimeUs) || 0), resolvedSource.durationUs,
      );
      const outputPreset = String(variantRow.outputPreset) as OutputPresetId;
      if (!(outputPreset in OUTPUT_PRESETS)) throw new FinalEditError('invalid_output_preset', '不支持的输出比例');
      const coverTitle = parseJson<FinalEditGroupView['coverTitle']>(String(row.coverTitleJson), { enabled: false, primary: { id: 'primary', text: '', textSource: 'script' }, secondary: { id: 'secondary', text: '', textSource: 'script' } });
      const textStyles = normalizeTextStyles(parseJson<unknown>(String(row.textStylesJson), buildStyles()));
      // §4：封面标题开关随草稿透传（关闭时渲染端跳过 title.png 合成）
      coverTitle.enabled = command.draft.coverTitleEnabled === true;
      coverTitle.primary = { ...coverTitle.primary, text: command.draft.primary.text.replace(/[\r\n]+/g, ''), textSource: 'manual' };
      coverTitle.secondary = { ...coverTitle.secondary, text: command.draft.secondary.text.replace(/[\r\n]+/g, ''), textSource: 'manual' };
      textStyles[outputPreset].coverPrimary = normalizeTextStyle(command.draft.primary.style, textStyles[outputPreset].coverPrimary);
      textStyles[outputPreset].coverSecondary = normalizeTextStyle(command.draft.secondary.style, textStyles[outputPreset].coverSecondary);
      const timeline = parseJson<VideoTimeline>(String(variantRow.timelineJson), { fps: 24, introFrames: 20, bodyFrames: 0, clips: [] });
      const bgm = normalizeBgm(parseJson<unknown>(String(variantRow.bgmJson), {}));
      const framing = {
        scale: Math.max(1, Math.min(3, Number(command.draft.framing.scale) || 1)),
        offsetX: Math.max(-1, Math.min(1, Number(command.draft.framing.offsetX) || 0)),
        offsetY: Math.max(-1, Math.min(1, Number(command.draft.framing.offsetY) || 0)),
      };
      const coverKey = `video:${videoJobId}:${frameTimeUs}`;
      const cover: FinalEditVariantView['cover'] = {
        coverKey,
        kind: 'video_keyframe',
        sourceKey: canonicalSourceKey,
        sourceFingerprint: resolvedSource.fingerprint,
        frameTimeUs,
        sourceUrl: coverFrameUrl(command.groupId, canonicalSourceKey, frameTimeUs, outputPreset, resolvedSource.fingerprint),
        framing,
      };
      const issues = parseJson<FinalEditIssue[]>(String(variantRow.issuesJson), []).filter((issue) => issue.code !== 'cover_missing');
      const groupRevision = Number(row.revision) + 1;
      const variantRevision = Number(variantRow.revision) + 1;
      db.transaction(() => {
        db.prepare(`INSERT INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('group', ?, ?, ?, ?, ?)`).run(command.groupId, groupRevision, JSON.stringify({ coverTitle, textStyles }), JSON.stringify(command), now());
        db.prepare(`INSERT INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('variant', ?, ?, ?, ?, ?)`).run(command.variantId, variantRevision, JSON.stringify({ timeline, bgm, cover, issues }), JSON.stringify(command), now());
        db.prepare(`UPDATE final_edit_groups SET coverTitleJson=?, textStylesJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(coverTitle), JSON.stringify(textStyles), groupRevision, now(), command.groupId);
        db.prepare(`UPDATE final_edit_variants SET coverJson=?, issuesJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(cover), JSON.stringify(issues), variantRevision, now(), command.variantId);
        const ownership = { projectId: String(row.projectId), shotSetId: String(row.shotSetId), groupId: command.groupId };
        db.prepare(`DELETE FROM final_edit_usage WHERE scopeKind='draft' AND variantId=?`).run(command.variantId);
        for (const fingerprint of new Set(timeline.clips.map((clip) => clip.sourceFingerprint))) db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'video', ?, ?)`).run(`${command.variantId}:${variantRevision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, fingerprint, now());
        db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'cover', ?, ?)`).run(`${command.variantId}:${variantRevision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, coverKey, now());
        if (bgm.trackId) db.prepare(`INSERT INTO final_edit_usage (scopeKind, scopeId, projectId, shotSetId, groupId, variantId, assetKind, assetKey, createdAt) VALUES ('draft', ?, ?, ?, ?, ?, 'bgm', ?, ?)`).run(`${command.variantId}:${variantRevision}`, ownership.projectId, ownership.shotSetId, ownership.groupId, command.variantId, bgm.trackId, now());
      })();
      refreshOverlap(command.groupId);
      return { scope: 'group', view: load(command.groupId) };
    }
    if (command.type === 'set_mixcut_script_state' && row.status !== 'editing') throw new FinalEditError('draft_not_editable', '只能修改编辑中的混剪草稿', 409);
    const cues = parseJson<SubtitleCue[]>(String(row.subtitleStateJson), []);
    const coverTitle = parseJson<{ primary: { id: 'primary'; text: string; textSource: 'script' | 'manual' }; secondary: { id: 'secondary'; text: string; textSource: 'script' | 'manual' } }>(String(row.coverTitleJson), { primary: { id: 'primary', text: '', textSource: 'script' }, secondary: { id: 'secondary', text: '', textSource: 'script' } });
    const textStyles = normalizeTextStyles(parseJson<unknown>(String(row.textStylesJson), buildStyles()));
    let mixcutScriptSnapshot = parseJson<ScriptSnapshot>(String(row.scriptSnapshotJson), {} as ScriptSnapshot);
    let narrationConfig = parseJson<{ providerId: string; voice: string; speed: number; playbackRate?: number; gainDb?: number }>(String(row.narrationConfigJson), { providerId: '', voice: '', speed: 1, playbackRate: 1, gainDb: NARRATION_GAIN_DB_DEFAULT });
    let selectedMaterialKeys = parseJson<unknown[]>(String(row.selectedMaterialKeysJson || '[]'), []).map(String);
    let analysisProviderId = String(row.analysisProviderId || '');
    let packagingConfig = parsePackagingConfig(row.packagingJson);
    const previousPackagingConfig = packagingConfig;
    const validateCueRange = (cueId: string | null, startUs: number, endUs: number) => {
      const minimumUs = minimumFrameDurationUs(FINAL_EDIT_FPS);
      if (startUs < 0 || endUs > Number(row.narrationDurationUs) || endUs - startUs < minimumUs) throw new FinalEditError('subtitle_out_of_range', '字幕时间超出正文或短于一帧');
      if (cues.some((item) => item.id !== cueId && startUs < item.endUs && endUs > item.startUs)) throw new FinalEditError('subtitle_overlap', '字幕时间不能重叠');
    };
    if (command.type === 'restore_subtitle_revision') {
      const historical = db.prepare(`SELECT stateJson FROM final_edit_revisions WHERE scopeKind='group' AND scopeId=? AND revision=?`).get(command.groupId, command.revision) as { stateJson: string } | undefined;
      const state = historical ? parseJson<{ cues?: SubtitleCue[] }>(historical.stateJson, {}) : {};
      if (!Array.isArray(state.cues)) throw new FinalEditError('revision_not_found', '要恢复的字幕版本不存在', 404);
      cues.splice(0, cues.length, ...state.cues);
      for (const cue of cues) validateCueRange(cue.id, cue.startUs, cue.endUs);
    }
    if (command.type === 'restore_packaging_revision') {
      const historical = db.prepare(`SELECT stateJson FROM final_edit_revisions WHERE scopeKind='group' AND scopeId=? AND revision=?`).get(command.groupId, command.revision) as { stateJson: string } | undefined;
      const state = historical ? parseJson<{ packaging?: unknown }>(historical.stateJson, {}) : {};
      if (!state.packaging || typeof state.packaging !== 'object' || Array.isArray(state.packaging)) throw new FinalEditError('revision_not_found', '要恢复的包装版本不存在', 404);
      packagingConfig = parsePackagingConfig(state.packaging);
    }
    if (command.type === 'set_subtitle_cue_text') {
      const cue = cues.find((item) => item.id === command.cueId);
      if (!cue) throw new FinalEditError('subtitle_not_found', '字幕不存在', 404);
      cue.text = command.text.replace(/[\r\n]+/g, ''); cue.textSource = 'manual';
    }
    if (command.type === 'move_subtitle_cue' || command.type === 'trim_subtitle_cue') {
      const cue = cues.find((item) => item.id === command.cueId);
      if (!cue) throw new FinalEditError('subtitle_not_found', '字幕不存在', 404);
      validateCueRange(cue.id, command.startUs, command.endUs);
      cue.startUs = command.startUs; cue.endUs = command.endUs; cue.timingSource = 'manual';
      cues.sort((a, b) => a.startUs - b.startUs);
    }
    if (command.type === 'insert_subtitle_cue') {
      const text = command.text.replace(/[\r\n]+/g, '').trim();
      if (!text) throw new FinalEditError('subtitle_text_empty', '字幕文字不能为空');
      validateCueRange(null, command.startUs, command.endUs);
      cues.push({ id: uuidv4(), segmentId: command.segmentId, text, startUs: command.startUs, endUs: command.endUs, textSource: 'manual', timingSource: 'manual' });
      cues.sort((a, b) => a.startUs - b.startUs);
    }
    if (command.type === 'restore_automatic_subtitles') {
      const stored = parseStoredNarrationTimings(row.wordTimingsJson);
      if (!stored.words.length || !stored.segments.length || Number(row.narrationDurationUs) <= 0) {
        throw new FinalEditError('alignment_required', '没有可用于恢复自动字幕的有效对齐结果，请重新生成配音');
      }
      const rebuilt = buildAlignedSubtitleCues(mixcutScriptSnapshot, {
        relativePath: String(row.narrationAudioPath || ''),
        durationUs: Number(row.narrationDurationUs),
        wordTimings: stored.words,
        segmentTimings: stored.segments,
        alignmentDegradedSegmentIds: stored.alignmentDegradedSegmentIds,
      });
      cues.splice(0, cues.length, ...rebuilt);
    }
    if (command.type === 'normalize_automatic_subtitles') {
      cues.splice(0, cues.length, ...normalizeLegacyAutomaticSubtitleCues(cues, uuidv4));
    }
    if (command.type === 'split_subtitle_cue') {
      const cueIndex = cues.findIndex((item) => item.id === command.cueId);
      const cue = cues[cueIndex];
      if (!cue) throw new FinalEditError('subtitle_not_found', '字幕不存在', 404);
      const splitUs = splitTimeAtNearestFrame(cue.startUs, cue.endUs, command.splitUs, FINAL_EDIT_FPS);
      if (splitUs == null) throw new FinalEditError('subtitle_out_of_range', '拆分点两侧都必须至少保留一帧');
      const clean = (value: string) => value.replace(/[\r\n]+/g, '').trim();
      if (!clean(command.leftText) || !clean(command.rightText)) throw new FinalEditError('subtitle_text_empty', '拆分后的字幕不能为空');
      cues.splice(cueIndex, 1,
        { ...cue, id: uuidv4(), text: clean(command.leftText), endUs: splitUs, textSource: 'manual', timingSource: 'manual' },
        { ...cue, id: uuidv4(), text: clean(command.rightText), startUs: splitUs, textSource: 'manual', timingSource: 'manual' });
    }
    if (command.type === 'delete_subtitle_cue') {
      const cueIndex = cues.findIndex((item) => item.id === command.cueId);
      if (cueIndex < 0) throw new FinalEditError('subtitle_not_found', '字幕不存在', 404);
      cues.splice(cueIndex, 1);
    }
    if (command.type === 'set_cover_title_part_text') {
      const text = command.text.replace(/[\r\n]+/g, '');
      if (command.part === 'primary') coverTitle.primary = { ...coverTitle.primary, text, textSource: 'manual' };
      else coverTitle.secondary = { ...coverTitle.secondary, text, textSource: 'manual' };
    }
    if (command.type === 'set_text_style') {
      if (!(command.preset in OUTPUT_PRESETS)) throw new FinalEditError('invalid_output_preset', '不支持的输出比例');
      textStyles[command.preset][command.target] = normalizeTextStyle(command.style, textStyles[command.preset][command.target]);
    }
    if (command.type === 'reset_text_style') {
      if (!(command.preset in OUTPUT_PRESETS)) throw new FinalEditError('invalid_output_preset', '不支持的输出比例');
      textStyles[command.preset][command.target] = defaultTextStyle(command.target, OUTPUT_PRESETS[command.preset].width);
    }
    if (command.type === 'apply_title_preset') {
      const access = requireAccessContext();
      if (access.kind === 'team') access.assertAccess('title_preset', command.presetId, 'read');
      const preset = db.prepare(`SELECT stylesByPresetJson FROM final_edit_title_presets WHERE id=?`).get(command.presetId) as { stylesByPresetJson: string } | undefined;
      if (!preset) throw new FinalEditError('preset_not_found', '标题预设不存在', 404);
      const stored = normalizeCoverPreset(parseJson<unknown>(preset.stylesByPresetJson, {}));
      for (const outputPreset of Object.keys(OUTPUT_PRESETS) as OutputPresetId[]) {
        textStyles[outputPreset].coverPrimary = structuredClone(stored.stylesByPreset[outputPreset].primary);
        textStyles[outputPreset].coverSecondary = structuredClone(stored.stylesByPreset[outputPreset].secondary);
      }
    }
    if (command.type === 'set_mixcut_script_state') {
      const editedNarrationText = String(command.editedNarrationText || '');
      if (!command.voice.trim()) throw new FinalEditError('tts_selection_required', '必须明确选择音色');
      validateTtsSpeed(command.speed);
      selectedMaterialKeys = command.selectedMaterialKeys.length
        ? selectedAssets(db, storageRoot, String(row.projectId), String(row.shotSetId), command.selectedMaterialKeys).map((asset) => asset.assetKey!)
        : [];
      const sourceScript: MixcutSourceScript | null = mixcutScriptSnapshot.source === 'module3'
        ? {
            version: mixcutScriptSnapshot.sourceScriptVersion || 2,
            title: mixcutScriptSnapshot.title,
            scriptCode: mixcutScriptSnapshot.scriptCode,
            coverTitleParts: mixcutScriptSnapshot.coverTitleParts,
            targetDurationSec: mixcutScriptSnapshot.targetDurationSec,
            shotSetId: String(row.shotSetId),
            segments: mixcutScriptSnapshot.sourceSegments || [],
            fullScript: mixcutScriptSnapshot.sourceNarrationText || '',
          }
        : null;
      mixcutScriptSnapshot = command.scriptDraftId !== undefined
        ? resolveEditingScript(db, { projectId: String(row.projectId), shotSetId: String(row.shotSetId), scriptDraftId: command.scriptDraftId, editedNarrationText })
        : buildMixcutEditingScriptSnapshot({ sourceDraftId: mixcutScriptSnapshot.sourceDraftId, sourceScriptUpdatedAt: mixcutScriptSnapshot.sourceScriptUpdatedAt, sourceScript, shotSetId: String(row.shotSetId), editedNarrationText });
      const providerId = String(command.providerId ?? narrationConfig.providerId).trim();
      if (!providerId || !db.prepare(`SELECT 1 FROM final_edit_tts_providers WHERE id=? AND enabled=1`).get(providerId)) throw new FinalEditError('tts_provider_unavailable', '口播配音供应商不存在或未启用');
      narrationConfig = { providerId, voice: command.voice.trim(), speed: command.speed, playbackRate: narrationConfig.playbackRate ?? 1, gainDb: normalizeNarrationGainDb(narrationConfig.gainDb) };
      analysisProviderId = String(command.analysisProviderId ?? analysisProviderId);
    }
    if (command.type === 'set_narration_playback_rate') {
      validateNarrationPlaybackRate(command.playbackRate);
      narrationConfig = { ...narrationConfig, playbackRate: command.playbackRate };
    }
    if (command.type === 'set_narration_gain') {
      validateNarrationGainDb(command.gainDb);
      narrationConfig = { ...narrationConfig, gainDb: normalizeNarrationGainDb(command.gainDb) };
    }
    if (command.type === 'set_packaging_config') {
      const template = typeof command.config.template === 'string' && (PACKAGING_TEMPLATE_IDS as readonly string[]).includes(command.config.template)
        ? command.config.template as PackagingTemplateId
        : DEFAULT_PACKAGING_TEMPLATE;
      // §10 ②：三槽字体选择记录（命令显式传入时覆盖，null 清除；未传保留既有）
      const fontSlot = (key: 'pointFont' | 'titleFont' | 'subtitleFont') => {
        const incoming = command.config[key];
        if (incoming !== undefined) {
          return incoming && typeof incoming.family === 'string' && typeof incoming.file === 'string'
            ? { [key]: { family: incoming.family.slice(0, 120), file: incoming.file.slice(0, 200) } }
            : {};
        }
        return packagingConfig[key] ? { [key]: packagingConfig[key] } : {};
      };
      // §7 扩展入参：pointCues 整体替换 / layouts 按模板键合并 / pointCuesEdited 显式复位 / forceReextract 强制重提取；未传字段保留现状
      let pointCues = packagingConfig.pointCues;
      let pointCuesKey = packagingConfig.pointCuesKey;
      let pointCuesMode = packagingConfig.pointCuesMode;
      let pointCuesEdited = packagingConfig.pointCuesEdited === true;
      let layouts = packagingConfig.layouts ?? {};
      let stickers = packagingConfig.stickers;
      let stickerDefaults = packagingConfig.stickerDefaults;
      if (command.config.stickers !== undefined || command.config.stickerDefaults !== undefined) {
        try {
          if (command.config.stickers !== undefined) {
            const variants = load(command.groupId, false).variants;
            const variant = variants.find((item) => item.id === command.variantId) ?? (command.variantId ? undefined : variants[0]);
            if (!variant) throw new FinalEditError('variant_not_found', '贴纸所属成片草稿不存在', 404);
            stickers = validatePackagingStickers(command.config.stickers, variant.timeline.bodyFrames);
          }
          if (command.config.stickerDefaults !== undefined) stickerDefaults = validatePackagingStickerDefaults(command.config.stickerDefaults);
        } catch (error) {
          if (error instanceof PackagingStickerError) throw new FinalEditError(error.code, error.message, 400);
          throw error;
        }
      }
      if (command.config.pointCues !== undefined) {
        // 整体替换：服务端为缺 id 的项回填 id；任何 pointCues 变更自动置编辑保护
        pointCues = sanitizePointCues(command.config.pointCues) ?? [];
        pointCuesEdited = true;
        // §7 清理规则：删除卖点 → 同步删其 layouts.*.cues[id]（cover 布局不动）
        layouts = prunePackagingCueLayouts(layouts, new Set(pointCues.map((cue) => cue.id)));
      }
      if (typeof command.config.pointCuesEdited === 'boolean') pointCuesEdited = command.config.pointCuesEdited;
      if (command.config.layouts !== undefined) layouts = mergePackagingLayouts(layouts, command.config.layouts);
      if (command.config.forceReextract === true) {
        // 重新提取：清 pointCuesKey（下方异步 ensure 自动重提取）、复位编辑保护、清当前模板 layouts.cues 保留 cover
        pointCuesKey = undefined;
        pointCuesEdited = false;
        const currentTemplateLayouts = layouts[template];
        if (currentTemplateLayouts?.cues) {
          layouts = { ...layouts };
          if (currentTemplateLayouts.cover) layouts[template] = { cover: currentTemplateLayouts.cover };
          else delete layouts[template];
        }
      }
      if (command.config.pointCuesKey !== undefined) pointCuesKey = command.config.pointCuesKey;
      if (command.config.pointCuesMode !== undefined) pointCuesMode = command.config.pointCuesMode;
      const pointCuesLayoutVersion = command.config.pointCuesLayoutVersion
        ?? (command.config.forceReextract === true ? 2 : packagingConfig.pointCuesLayoutVersion);
      const layoutRuntimeBundleVersion = command.config.layoutRuntimeBundleVersion
        ?? resolveLayoutRuntimeBundleVersion({ previous: packagingConfig.layoutRuntimeBundleVersion, pointCuesLayoutVersion, stickers });
      const layoutResolution = command.config.layoutResolution ?? packagingConfig.layoutResolution;
      packagingConfig = {
        enabled: command.config.enabled === true,
        template,
        varsOverrides: sanitizePackagingVarsOverrides(command.config.varsOverrides),
        // v3/§7：保留已提取的对时卖点（异步 ensure 会按口播哈希失效后重新提取；编辑保护期内不重提取）
        ...(pointCues ? { pointCues } : {}),
        ...(pointCuesKey ? { pointCuesKey } : {}),
        pointCuesMode: pointCuesMode ?? 'timed',
        ...(pointCuesEdited ? { pointCuesEdited: true } : {}),
        ...(pointCuesLayoutVersion !== undefined ? { pointCuesLayoutVersion } : {}),
        ...(layoutRuntimeBundleVersion !== undefined ? { layoutRuntimeBundleVersion } : {}),
        ...(layoutResolution ? { layoutResolution } : {}),
        ...(Object.keys(layouts).length > 0 ? { layouts } : {}),
        ...(stickers ? { stickers } : {}),
        ...(stickerDefaults ? { stickerDefaults } : {}),
        ...fontSlot('titleFont'),
        ...fontSlot('subtitleFont'),
        ...fontSlot('pointFont'),
      };
    }
    const layoutResolutionOnly = command.type === 'set_packaging_config' && command.config.layoutResolutionOnly === true;
    if (layoutResolutionOnly && (!packagingConfig.layoutResolution || !isDeepStrictEqual(
      { ...parsePackagingConfig(previousPackagingConfig), layoutResolution: undefined },
      { ...parsePackagingConfig(packagingConfig), layoutResolution: undefined },
    ))) throw new FinalEditError('layout_command_invalid', '派生布局更新不得修改包装内容', 400);
    const revision = Number(row.revision) + (layoutResolutionOnly ? 0 : 1);
    db.transaction(() => {
      if (!layoutResolutionOnly) db.prepare(`INSERT INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('group', ?, ?, ?, '{"type":"before_edit"}', ?) ON CONFLICT(scopeKind, scopeId, revision) DO UPDATE SET stateJson=json_set(final_edit_revisions.stateJson, '$.cues', COALESCE(json_extract(final_edit_revisions.stateJson, '$.cues'), json_extract(excluded.stateJson, '$.cues')), '$.packaging', COALESCE(json_extract(final_edit_revisions.stateJson, '$.packaging'), json_extract(excluded.stateJson, '$.packaging')))`).run(command.groupId, Number(row.revision), JSON.stringify({ cues: parseJson(String(row.subtitleStateJson), []), packaging: previousPackagingConfig }), now());
      if (!layoutResolutionOnly) db.prepare(`INSERT INTO final_edit_revisions (scopeKind, scopeId, revision, stateJson, commandJson, createdAt) VALUES ('group', ?, ?, ?, ?, ?)`).run(command.groupId, revision, JSON.stringify({ cues, coverTitle, textStyles, scriptSnapshot: mixcutScriptSnapshot, narrationConfig, selectedMaterialKeys, packaging: packagingConfig }), JSON.stringify(command), now());
      if (command.type === 'set_mixcut_script_state') {
        db.prepare(`UPDATE final_edit_groups SET scriptDraftId=?, analysisProviderId=?, subtitleStateJson=?, coverTitleJson=?, textStylesJson=?, scriptSnapshotJson=?, editedNarrationText=?, scriptSyncState=?, sourceScriptUpdatedAt=?, narrationConfigJson=?, selectedMaterialKeysJson=?, revision=?, updatedAt=? WHERE id=?`).run(mixcutScriptSnapshot.sourceDraftId || '', analysisProviderId, JSON.stringify(cues), JSON.stringify(coverTitle), JSON.stringify(textStyles), JSON.stringify(mixcutScriptSnapshot), mixcutScriptSnapshot.editedNarrationText, mixcutScriptSnapshot.scriptSyncState, mixcutScriptSnapshot.sourceScriptUpdatedAt, JSON.stringify(narrationConfig), JSON.stringify(selectedMaterialKeys), revision, now(), command.groupId);
      } else if (command.type === 'set_narration_playback_rate' || command.type === 'set_narration_gain') {
        db.prepare(`UPDATE final_edit_groups SET narrationConfigJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(narrationConfig), revision, now(), command.groupId);
      } else if (command.type === 'set_packaging_config' || command.type === 'restore_packaging_revision') {
        db.prepare(`UPDATE final_edit_groups SET packagingJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(packagingConfig), revision, now(), command.groupId);
      } else {
        db.prepare(`UPDATE final_edit_groups SET subtitleStateJson=?, coverTitleJson=?, textStylesJson=?, revision=?, updatedAt=? WHERE id=?`).run(JSON.stringify(cues), JSON.stringify(coverTitle), JSON.stringify(textStyles), revision, now(), command.groupId);
      }
    })();
    // v3：配置变更后异步刷新对时卖点（幂等，口播哈希不变则零写入；失败不影响本次保存）
    if (command.type === 'set_packaging_config' && !layoutResolutionOnly && packagingConfig.enabled) {
      void ensurePackagingPointCues(db, command.groupId).catch((error) => {
        console.error('[packaging-cues] 对时卖点提取失败', error);
      });
    }
    return { scope: 'group', view: load(command.groupId) };
  };

  const enqueueRender = async (input: EnqueueRenderInput): Promise<RenderJobRef> => {
    const access = requireAccessContext();
    if (access.kind === 'team') access.assertAccess('final_variant', input.variantId, 'write');
    const group = load(input.groupId, false);
    const variant = group.variants.find((item) => item.id === input.variantId);
    if (!variant) throw new FinalEditError('variant_not_found', '成片草稿不存在', 404);
    if (group.revision !== input.expectedGroupRevision || variant.revision !== input.expectedVariantRevision) throw new FinalEditError('revision_conflict', '导出前版本已变化', 409);
    if (group.reassembled) return enqueueFilmRender(db, input, 'deliver');
    if (group.packaging.enabled && group.packaging.stickers?.length) {
      try { assertPackagingStickerFrames(group.packaging.stickers, variant.timeline.bodyFrames); }
      catch (error) {
        if (error instanceof PackagingStickerError) throw new FinalEditError(error.code, error.message, 409);
        throw error;
      }
    }
    const blocking = variant.issues.find((issue) => issue.severity === 'blocking');
    if (blocking) throw new FinalEditError(blocking.code, blocking.message);
    if (variant.cover.coverKey && db.prepare(`SELECT 1 FROM final_edit_variants WHERE groupId=? AND id<>? AND json_extract(coverJson, '$.coverKey')=? LIMIT 1`).get(group.id, variant.id, variant.cover.coverKey)) {
      throw new FinalEditError('duplicate_cover', '同组成片必须使用不同的封面底图');
    }
    const bundle = db.prepare(`SELECT relativeDir, manifestJson FROM final_edit_overlay_bundles WHERE id=? AND groupId=? AND groupRevision=? AND status='ready'`).get(input.overlayBundleId, group.id, group.revision) as { relativeDir: string; manifestJson: string } | undefined;
    if (!bundle) throw new FinalEditError('overlay_bundle_stale', '文字图层缺失或已经过期');
    const groupRow = db.prepare(`SELECT narrationAudioPath FROM final_edit_groups WHERE id=?`).get(group.id) as { narrationAudioPath: string | null };
    if (!groupRow.narrationAudioPath) throw new FinalEditError('audio_file_missing', '口播音频文件缺失');
    const toRelative = (absoluteOrRelative: string) => {
      try { return toStorageRelativePath(storageRoot, absoluteOrRelative); }
      catch { throw new FinalEditError('unsafe_path', '素材路径不在 storage 目录内'); }
    };
    const clipsBySource = new Map<string, TimelineClip[]>();
    for (const clip of variant.timeline.clips) {
      const clips = clipsBySource.get(clip.videoJobId) ?? [];
      clips.push(clip);
      clipsBySource.set(clip.videoJobId, clips);
    }
    const sources = [];
    for (const [videoJobId, clips] of clipsBySource) {
      const source = manualSourceRecord(db, storageRoot, group.id, videoJobId);
      if (!source) throw new FinalEditError('video_file_missing', `视频素材 ${videoJobId} 缺失`);
      const fingerprint = clips[0].sourceFingerprint;
      if (source.expected.some(pin => pin !== fingerprint) || clips.some(clip => clip.sourceFingerprint !== fingerprint)) {
        throw new FinalEditError('source_fingerprint_mismatch', '视频来源文件已经变化', 409);
      }
      try {
        const verified = await verifyVideoSourceFingerprint({
          absolutePath: source.file, expectedFingerprint: fingerprint,
          persistedIdentityJson: sourceMemo.get(source.version)?.sourceIdentityJson || source.sourceIdentityJson,
        });
        if (verified.refreshed) rememberSource(source.version, { fingerprint, sourceIdentityJson: verified.identityJson });
      } catch (error) {
        if (error instanceof VideoSourceChangedError) throw new FinalEditError('source_fingerprint_mismatch', error.message, 409);
        throw error;
      }
      const durationUs = source.durationUs || (source.canProbe ? await measuredPreviewDuration(source) : 0);
      if (!durationUs || clips.some(clip => clip.sourceOutFrame > sourceFrameLimit(durationUs))) {
        throw new FinalEditError('source_out_of_range', '片段超出视频素材时长', 409);
      }
      sources.push({ videoJobId, relativePath: toRelative(source.file), fingerprint, externalScope: source.externalScope });
    }
    const bgmTrack = variant.bgm.trackId
      ? db.prepare(`SELECT id, relativePath, fileFingerprint FROM final_edit_bgm_tracks WHERE id=? AND status='ready'`).get(variant.bgm.trackId) as { id: string; relativePath: string; fileFingerprint: string } | undefined
      : undefined;
    if (variant.bgm.trackId && !bgmTrack) throw new FinalEditError('bgm_missing', '所选 BGM 已失效或文件不可用');
    if (!variant.cover.coverKey) throw new FinalEditError('cover_missing', '封面底图缺失');
    let coverRelativePath = '';
    try {
      const coverFile = variant.cover.sourceKey
        ? await materializeCoverFrame({
            db,
            storageRoot,
            groupId: group.id,
            sourceKey: variant.cover.sourceKey,
            expectedFingerprint: variant.cover.sourceFingerprint,
            timeUs: variant.cover.frameTimeUs,
            preset: variant.outputPreset,
          })
        : await resolveCoverCandidateFile({ db, storageRoot, group: { id: group.id, projectId: group.projectId, shotSetId: group.shotSetId }, coverKey: variant.cover.coverKey });
      coverRelativePath = coverFile.relativePath;
    } catch (error) {
      if (error instanceof CoverFrameError && error.code === 'source_fingerprint_changed') {
        throw new FinalEditError(error.code, error.message, error.status);
      }
      throw new FinalEditError('cover_missing', error instanceof Error ? error.message : '封面底图缺失');
    }
    const project = db.prepare(`SELECT name, productCode, createdAt, storeCode, productSubmodel, productionType, editorName, namingDate FROM projects WHERE id=?`).get(group.projectId) as { name: string; productCode: string | null; createdAt: string; storeCode: string | null; productSubmodel: string | null; productionType: string | null; editorName: string | null; namingDate: string | null } | undefined;
    if (!project) throw new FinalEditError('project_not_found', '项目不存在', 404);
    // 生产身份完整时冻结/复用不可变导出身份；旧项目缺字段时回退旧目录解析。
    const identityFields = readProductionIdentityFields(project);
    const namingDate = deriveProjectNamingDate({ namingDate: project.namingDate ?? '', createdAt: project.createdAt });
    const frozen = identityFields.storeCode && identityFields.productCode && identityFields.productionType && identityFields.editorName
      ? getOrCreateCurrentExportIdentity(db, group.projectId, { ...identityFields, namingDate })
      : null;
    const exportIdentity = {
      productionCodes: variant.productionCodes,
      projectId: group.projectId,
      taskName: project.name,
      productCode: project.productCode || '',
      taskDate: formatShanghaiTaskDate(project.createdAt),
      exportDirName: frozen ? frozen.exportDirName : resolveProjectExportDirName(db, group.projectId),
      ...(frozen ? { baseName: frozen.baseName } : {}),
    };
    const id = uuidv4();
    // 占位标题导出拦截（2026-10-12 用户定稿）：主/副标题抓取失败（空文案）时模板端显示占位文字「标题需修改」，
    // 占位不写入数据层——导出前在此拦截弹窗，用户选「继续导出（该元素不显示）」后带 allowPackagingPlaceholder 放行。
    // 校验与包装任务共用 buildPackagingVars 单实现，禁止双写推导逻辑。
    if (group.packaging.enabled && !input.allowPackagingPlaceholder) {
      const placeholderVars = buildPackagingVars({ coverTitle: { primary: group.coverTitle.primary.text, secondary: group.coverTitle.secondary.text }, subtitleCues: group.subtitleCues, exportIdentity, project: loadProjectPackagingData(db, group.projectId), overrides: group.packaging.varsOverrides });
      const emptyElements = ([placeholderVars.title ? null : '主标题', placeholderVars.subtitle ? null : '副标题'].filter(Boolean) as string[]);
      if (emptyElements.length > 0) {
        throw new FinalEditError('packaging_placeholder', `包装${emptyElements.join('、')}抓取失败，仍是占位文字「标题需修改」`, 409, { emptyElements });
      }
    }
    // 包装 v2/v3 导出联动：入队时把混剪组包装配置冻结进渲染快照
    // （worker 据此只发布封面并排入包装任务；v3 对时卖点点随快照冻结，渲染/包装零推理）
    let packagingTimeline: { pointCues: PointCue[]; pointCuesMode: 'timed' | 'even' | 'none' } | null = null;
    if (group.packaging.enabled) {
      try {
        const ensured = await ensurePackagingPointCues(db, group.id);
        packagingTimeline = { pointCues: ensured.pointCues, pointCuesMode: ensured.mode };
      } catch (error) {
        // 与编辑预览使用相同的已保存卖点，布局与产物校验仍在入队前执行。
        if (group.packaging.layoutRuntimeBundleVersion === 2 && !isExecutionControlError(error)) throw error;
        packagingTimeline = { pointCues: group.packaging.pointCues ?? [], pointCuesMode: group.packaging.pointCuesMode ?? 'none' };
      }
    }
    if (group.packaging.enabled && group.packaging.layoutRuntimeBundleVersion === 2) {
      const latest = load(group.id, false);
      if (latest.revision !== group.revision) throw new FinalEditError('revision_conflict', '导出准备期间版本已变化，请重试', 409);
      const layoutInput = {
        config: latest.packaging,
        vars: buildPackagingVars({ coverTitle: { primary: group.coverTitle.primary.text, secondary: group.coverTitle.secondary.text },
          subtitleCues: group.subtitleCues, project: loadProjectPackagingData(db, group.projectId), overrides: latest.packaging.varsOverrides }),
        totalSec: group.totalDurationUs / 1e6, coverSec: FINAL_EDIT_INTRO_DURATION_US / 1e6,
        outputWidth: OUTPUT_PRESETS[variant.outputPreset].width, outputHeight: OUTPUT_PRESETS[variant.outputPreset].height,
      };
      let resolution = latest.packaging.layoutResolution;
      if (resolution?.status !== 'resolved' || resolution.inputHash !== packagingAutoLayoutInputHash(layoutInput)) {
        const result = await resolvePackagingAutoLayout(layoutInput);
        if (result.status !== 'resolved') throw new FinalEditError('packaging_layout_stale', '当前成片自动布局未完成，请调整后再导出', 409);
        resolution = result;
      }
      // 每个任务冻结自身画幅的结果；另一画幅的预览缓存不会覆盖排队快照。
      group.packaging = { ...latest.packaging, layoutResolution: resolution };
      packagingTimeline = { pointCues: latest.packaging.pointCues ?? [], pointCuesMode: latest.packaging.pointCuesMode ?? 'none' };
    }
    await assertPackagingLayoutExportReady(group.packaging, OUTPUT_PRESETS[variant.outputPreset].width, OUTPUT_PRESETS[variant.outputPreset].height);
    const blockedRelativePaths = new Set((db.prepare(`SELECT relativePath FROM project_artifacts WHERE projectId=?`).all(group.projectId) as Array<{ relativePath: string }>).map((row) => row.relativePath));
    const exportTarget = reserveProjectExportTarget(storageRoot, exportIdentity, { blockedRelativePaths });
    const packaging = group.packaging.enabled
      ? {
        enabled: true as const,
        template: group.packaging.template,
        varsOverrides: buildPackagingVars({ coverTitle: { primary: group.coverTitle.primary.text, secondary: group.coverTitle.secondary.text }, subtitleCues: group.subtitleCues, exportIdentity, project: loadProjectPackagingData(db, group.projectId), overrides: group.packaging.varsOverrides }),
        ...(packagingTimeline ? { pointCues: packagingTimeline.pointCues } : {}),
        ...(packagingTimeline ? { pointCuesMode: packagingTimeline.pointCuesMode } : {}),
        // §7：手动布局与编辑保护标志冻结进渲染快照（导出期间继续调整不影响本次任务）
        ...(group.packaging.layouts && Object.keys(group.packaging.layouts).length > 0 ? { layouts: group.packaging.layouts } : {}),
        ...(group.packaging.pointCuesEdited ? { pointCuesEdited: true } : {}),
        ...(group.packaging.pointCuesLayoutVersion !== undefined ? { pointCuesLayoutVersion: group.packaging.pointCuesLayoutVersion } : {}),
        ...(group.packaging.layoutRuntimeBundleVersion !== undefined ? { layoutRuntimeBundleVersion: group.packaging.layoutRuntimeBundleVersion } : {}),
        ...(group.packaging.layoutResolution ? { layoutResolution: group.packaging.layoutResolution } : {}),
        ...(group.packaging.stickers && group.packaging.stickers.length > 0 ? { stickers: group.packaging.stickers } : {}),
        ...(group.packaging.stickerDefaults ? { stickerDefaults: group.packaging.stickerDefaults } : {}),
        // §10 ②：三槽字体冻结进渲染快照（包装任务按快照注入 @font-face，导出期间换字体不影响本次导出）
        ...(group.packaging.titleFont ? { titleFont: group.packaging.titleFont } : {}),
        ...(group.packaging.subtitleFont ? { subtitleFont: group.packaging.subtitleFont } : {}),
        ...(group.packaging.pointFont ? { pointFont: group.packaging.pointFont } : {}),
      }
      : undefined;
    const snapshot = {
      groupRevision: group.revision, variantRevision: variant.revision,
      group: { coverTitle: group.coverTitle, subtitleCues: group.subtitleCues, narrationDurationUs: group.narrationDurationUs, narrationPlaybackRate: group.script.narrationConfig.playbackRate, narrationGainDb: group.script.narrationConfig.gainDb, coverTitleEnabled: group.coverTitle.enabled },
      // §10.5：快照必须记录渲染所用字体（标准字体名称/PostScript 名），保证可审计、可复现
      textStyles: group.textStyles[variant.outputPreset],
      variant, sources, coverRelativePath, narrationRelativePath: toRelative(groupRow.narrationAudioPath),
      bgm: bgmTrack ? { ...bgmTrack, gainDb: variant.bgm.gainDb, loop: variant.bgm.loop, fadeInSec: variant.bgm.fadeInSec, fadeOutSec: variant.bgm.fadeOutSec } : null,
      overlayBundle: { id: input.overlayBundleId, relativeDir: bundle.relativeDir, manifest: parseJson(bundle.manifestJson, {}) },
      exportIdentity,
      exportTarget,
      ...(packaging ? { packaging } : {}),
    };
    try {
      // 包装卖点提取包含异步工作，入队前重验，避免混入另一个修订的配置。
      const current = load(group.id, false);
      const currentVariant = current.variants.find(item => item.id === variant.id);
      if (current.revision !== group.revision || currentVariant?.revision !== variant.revision) throw new FinalEditError('revision_conflict', '导出准备期间版本已变化，请重试', 409);
      const enqueue = db.transaction(() => {
        db.prepare(`INSERT INTO final_edit_jobs (id, projectId, groupId, variantId, kind, status, phase, progress, requestKey, inputSnapshotJson, estimatedCost, costCurrency, createdAt) VALUES (?, ?, ?, ?, 'render', 'queued', 'preflight', 0, ?, ?, 0, 'CNY', ?)`).run(id, group.projectId, group.id, variant.id, sha256(JSON.stringify({ id, snapshot })), JSON.stringify(snapshot), now());
        access.registerInheritedScope({
          resourceType: 'final_job', resourceId: id,
          parent: { resourceType: 'project', resourceId: group.projectId },
        });
        access.registerTaskPrincipal({
          module: 'final_edit', taskId: id,
          scope: { resourceType: 'project', resourceId: group.projectId },
          creationSnapshot: snapshot,
        });
      });
      enqueue.immediate();
    } catch (error) {
      releaseReservedExportTarget(storageRoot, exportTarget);
      throw error;
    }
    return {
      id,
      groupId: group.id,
      variantId: variant.id,
      kind: 'render',
      status: 'queued',
      target: {
        taskName: exportIdentity.taskName,
        productCode: exportIdentity.productCode,
        taskDate: exportIdentity.taskDate,
        videoFilename: exportTarget.videoFilename,
        coverFilename: exportTarget.coverFilename,
        displayDirectory: exportTarget.displayDirectory,
      },
    };
  };

  const reanalyzeAsset = async (groupId: string, videoJobId: string, options?: { signal?: AbortSignal }) => {
    options?.signal?.throwIfAborted();
    const group = load(groupId);
    const asset = group.assets.find(item => item.videoJobId === videoJobId);
    if (!asset) throw new FinalEditError('material_not_ready', '素材不属于当前成片', 404);
    const row = selectedAssets(db, storageRoot, group.projectId, group.shotSetId, [asset.assetKey || `module4:${videoJobId}`])[0];
    const providerId = String((db.prepare('SELECT analysisProviderId FROM final_edit_groups WHERE id=?').get(groupId) as { analysisProviderId: string }).analysisProviderId || '');
    if (deps.validateAnalysisProvider && !deps.validateAnalysisProvider(providerId)) {
      throw new FinalEditError('vision_provider_unavailable', '原素材分析模型不可用，请在智能创作中检查配置', 409);
    }
    const refreshId = uuidv4();
    await analyzeFinalEditAsset(deps, {
      filePath: row.localVideoPath, videoJobId: row.videoJobId, shotSetId: row.shotSetId,
      providerId, mode: 'refresh', signal: options?.signal,
      refreshAttemptId: `refresh-${refreshId}`,
    });
    return load(groupId);
  };

  const getMixcutContext = async (
    projectId: string,
    requestedShotSetId?: string | null,
    options?: { readOnly?: boolean },
  ): Promise<MixcutContextResponse> => {
    // Query/aggregation logic lives in ./mixcut-context.ts so it can be
    // exercised directly by scripts/final-edit-mixcut-flow.test.ts against an
    // isolated in-memory db, without going through this closure's full
    // FinalEditWorkspaceDependencies (probeVideo/analyzeVideo/synthesize
    // stubs it doesn't need). This method's only job is the project-not-found
    // -> FinalEditError translation, since FinalEditError is owned by this
    // file (see mixcut-context.ts's file header for why that split avoids a
    // circular import).
    const context = await buildMixcutContext(
      db,
      storageRoot,
      projectId,
      requestedShotSetId ?? null,
      { readOnly: options?.readOnly === true },
    );
    if (!context) throw new FinalEditError('project_not_found', '项目不存在', 404);
    return context;
  };

  const listShotSetExternalAssets = (projectId: string, shotSetId: string) => {
    try { return listImportedShotSetExternalAssets(materialDeps, projectId, shotSetId); }
    catch (error) { return translateMaterialError(error); }
  };
  const importShotSetExternalAssets = async (input: ShotSetExternalAssetImportInput) => {
    try { return await importUploadedShotSetExternalAssets(materialDeps, input); }
    catch (error) { return translateMaterialError(error); }
  };
  const resolveShotSetExternalAssetMedia = (projectId: string, shotSetId: string, assetId: string, kind: 'video' | 'thumbnail') => {
    try { return resolveImportedShotSetExternalAssetMedia(materialDeps, projectId, shotSetId, assetId, kind); }
    catch (error) { return translateMaterialError(error); }
  };
  const deleteShotSetExternalAsset = (input: { projectId: string; shotSetId: string; assetId: string }) => {
    try { return deleteImportedShotSetExternalAsset(materialDeps, input); }
    catch (error) { return translateMaterialError(error); }
  };

  return {
    preflight, start, ensureMixcutDraft, load, loadForPreview, listGroups, listGroupsForPreview, apply, reanalyzeAsset, enqueueRender, resolveDuration, resumePrepareJob, getMixcutContext,
    listShotSetExternalAssets, importShotSetExternalAssets, resolveShotSetExternalAssetMedia, deleteShotSetExternalAsset,
  };
}
