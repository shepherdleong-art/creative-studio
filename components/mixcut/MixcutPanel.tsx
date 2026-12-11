'use client';

import { useCallback, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { playTtsVoicePreview } from '@/components/media/play-tts-voice-preview';
import { useTeamStepPreview, useTeamViewConfigCache } from '@/components/team/TeamViewContext';
import { afterStepPaint } from '@/components/workbench/after-step-paint';
import { defaultTtsVoice, type TtsVoice } from '@/lib/media-core/tts-voice';
import { ProjectInfoDialog, type ProjectInfoValue } from '@/components/ProjectInfoDialog';
import {
  createScriptEditorState,
  editActiveScript,
  hasNewerScriptRevision,
  isMixcutScriptChoiceVisible,
  markScriptSaved,
  resolveScriptSwitch,
  restoreImportedScript,
  syncScriptToRevision,
  type ScriptEditorState,
  type ScriptSourceRevisionState,
  type ScriptSwitchResolution,
} from '@/lib/final-edit/mixcut-creation-state';
import {
  initializeMaterialSelection,
  materialSelectionForShotSet,
  toggleMaterialSelection,
  type MaterialSelectionByShotSet,
} from '@/lib/final-edit/material-selection';
import { useControlledUploads } from '@/components/team/ControlledUploads';
import type { RemoteUploadTarget } from '@/desktop/bridge-types';
import type {
  FinalEditExternalAssetView,
  FinalEditGroupListItem,
  FinalEditGroupSummary,
  FinalEditGroupView,
  MixcutContextResponse,
  OutputPresetId,
} from '@/lib/final-edit/types';
import { isFinalEditPreparePending } from '@/lib/final-edit/types';
import { CreationStep, type MixcutPrepareJobView, type MixcutTtsProviderView } from './CreationStep';
import { MaterialStep, type MaterialCardView } from './MaterialStep';
import { MixcutSidebar } from './MixcutSidebar';
import MixcutShell, { type MixcutStepDef } from './MixcutShell';
import { PreviewStep } from './PreviewStep';
import { AdoptFilmStep } from './AdoptFilmStep';
import { ExportStep } from './ExportStep';
import styles from './mixcut-shell.module.css';
import { readTeamModels } from '@/lib/team-session-config';

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || body.error || `HTTP ${response.status}`);
  return body as T;
}

const STEPS: MixcutStepDef[] = [
  { label: '导入素材', hint: '选择当前分镜组', icon: 'folder', enabled: true },
  { label: 'AI 智能创作', hint: '脚本·音色·真实进度', icon: 'sparkle', enabled: true },
  { label: '预览调整', hint: '完整时间轴·包装·自动保存', icon: 'play-circle', enabled: true },
  { label: '导出渲染', hint: '渲染成片·自动包装·写回项目', icon: 'download', enabled: true },
];

interface VisionProviderView { id: string; name: string; model: string; configured: boolean; supportsVision?: boolean }
interface MixcutDraftRef { id: string; shotSetId: string; revision: number }
export interface MixcutTarget {
  shotSetId?: string;
  groupId?: string;
  clipId?: string;
}

interface MixcutPanelProps {
  projectId: string;
  projectName: string;
  projectInfo: ProjectInfoValue;
  onProjectInfoChange: (project: ProjectInfoValue) => void;
  active?: boolean;
  target?: MixcutTarget;
  onTargetChange?: (target: MixcutTarget) => void;
}

const MANUAL_SCRIPT_ID = '__manual__';
const VISION_PROVIDER_STORAGE_KEY = 'creative-studio-mixcut-vision-provider';

function sameTarget(left: MixcutTarget, right: MixcutTarget): boolean {
  return left.shotSetId === right.shotSetId && left.groupId === right.groupId && left.clipId === right.clipId;
}

function readAddressTarget(query: URLSearchParams): MixcutTarget {
  return {
    shotSetId: query.get('filmShotSet') ?? undefined,
    groupId: query.get('filmGroup') ?? undefined,
    clipId: query.get('filmClip') ?? undefined,
  };
}

function readSavedVisionProviderId(): string {
  try { return window.localStorage.getItem(VISION_PROVIDER_STORAGE_KEY) || ''; } catch { return ''; }
}

function isLegacyDurationReviewJob<T extends Pick<MixcutPrepareJobView, 'status' | 'phase'>>(
  job: T | null | undefined,
): job is T & { status: 'needs_input'; phase: 'duration_review' } {
  return job?.status === 'needs_input' && job.phase === 'duration_review';
}

function isPreviewGroupReady(group: FinalEditGroupView | null | undefined): group is FinalEditGroupView {
  return Boolean(group && ['ready', 'partial'].includes(group.status) && group.variants.length > 0);
}

function isFullGroup(group: FinalEditGroupListItem | null | undefined): group is FinalEditGroupView {
  return Boolean(group && Array.isArray((group as FinalEditGroupView).variants));
}

function groupVariantCount(group: FinalEditGroupListItem): number {
  return isFullGroup(group) ? group.variants.length : group.variantCount;
}

function prepareCreatedAt(group: FinalEditGroupListItem): string {
  if (!isFullGroup(group)) return group.prepareCreatedAt;
  return group.jobs.find((job) => job.kind === 'prepare')?.createdAt ?? '';
}

function mergeGroupList(
  fullGroups: FinalEditGroupView[],
  summaries: FinalEditGroupSummary[] = [],
): FinalEditGroupListItem[] {
  const fullById = new Map(fullGroups.map((group) => [group.id, group]));
  const merged = summaries.map((summary) => fullById.get(summary.id) ?? summary);
  const listed = new Set(merged.map((group) => group.id));
  for (const group of fullGroups) if (!listed.has(group.id)) merged.push(group);
  return merged;
}

function queuedPrepareJob(job: { id: string; groupId: string }): MixcutPrepareJobView {
  return {
    id: job.id,
    groupId: job.groupId,
    status: 'queued',
    phase: 'queued',
    progress: 0,
    startedAt: null,
    finishedAt: null,
    errorMessage: null,
  };
}

function scriptSourceFromGroup(script: FinalEditGroupView['script'] | undefined): (ScriptSourceRevisionState & { draftId: string }) | null {
  if (!script || !script.sourceDraftId) return null;
  return {
    draftId: script.sourceDraftId,
    sourceRevisionId: script.sourceScriptRevisionId ?? null,
    sourceRevisionNumber: script.sourceScriptRevisionNumber ?? null,
    sourceUpdatedAt: script.sourceScriptUpdatedAt ?? null,
  };
}

export default function MixcutPanel({
  projectId, projectName, projectInfo, onProjectInfoChange, active = true, target, onTargetChange,
}: MixcutPanelProps) {
  const cache = useTeamViewConfigCache();
  const modelVersion = cache?.modelVersion();
  const templateVersion = cache?.templateVersion();
  const requestedShotSetId = target?.shotSetId;
  const contextProjection = requestedShotSetId ? `mixcut-shot-set:${requestedShotSetId}` : 'mixcut-default';
  const [preview, publishPreview] = useTeamStepPreview<MixcutContextResponse>(projectId, contextProjection);
  const [defaultPreview] = useTeamStepPreview<MixcutContextResponse>(projectId, 'mixcut-default');
  const summaryShotSetId = requestedShotSetId
    || preview?.currentShotSetId
    || defaultPreview?.currentShotSetId
    || '';
  const [summaryPreview] = useTeamStepPreview<{ summaries?: FinalEditGroupSummary[] }>(
    projectId,
    summaryShotSetId ? `mixcut-summary:${summaryShotSetId}` : 'mixcut-summary',
  );
  const [initialPreview] = useState(() => {
    if (target?.groupId && !requestedShotSetId) return undefined;
    if (requestedShotSetId) {
      if (preview?.currentShotSetId === requestedShotSetId) return preview;
      if (defaultPreview?.currentShotSetId === requestedShotSetId) return defaultPreview;
      return undefined;
    }
    return preview;
  });
  const [context, setContext] = useState<MixcutContextResponse | null>(initialPreview ?? null);
  const showSidebar = useDeferredValue(true, !initialPreview);
  const [activeStep, setActiveStep] = useState<0 | 1 | 2 | 3>(0);
  const initialStepChoice = useRef<0 | 1 | 2 | 3 | null>(null);
  const initialMaterialChoices = useRef(new Map<string, boolean>());
  const [mountedSteps, setMountedSteps] = useState<Set<0 | 1 | 2 | 3>>(() => new Set());
  const selectStep = useCallback((step: 0 | 1 | 2 | 3) => {
    setMountedSteps((current) => current.has(step) ? current : new Set(current).add(step));
    setActiveStep(step);
  }, []);
  const [previewEnteredGroupId, setPreviewEnteredGroupId] = useState('');
  const [projectInfoOpen, setProjectInfoOpen] = useState(false);
  const [exportVariantId, setExportVariantId] = useState('');
  const [selectionByShotSet, setSelectionByShotSet] = useState<MaterialSelectionByShotSet>(() => initialPreview?.currentShotSetId
    ? { [initialPreview.currentShotSetId]: initialPreview.videoAssets.map((asset) => `module4:${asset.videoJobId}`) }
    : {});
  const [externalByShotSet, setExternalByShotSet] = useState<Record<string, FinalEditExternalAssetView[]>>({});
  const [scriptEditor, setScriptEditor] = useState<ScriptEditorState>(() => createScriptEditorState({ id: MANUAL_SCRIPT_ID, narrationText: '' }));
  const [pendingDraftId, setPendingDraftId] = useState<string | null>(null);
  const [pendingSyncDraftId, setPendingSyncDraftId] = useState<string | null>(null);
  const [groupScriptSource, setGroupScriptSource] = useState<(ScriptSourceRevisionState & { draftId: string }) | null>(null);
  const [pendingTarget, setPendingTarget] = useState<MixcutTarget | null>(null);
  const [failedSwitch, setFailedSwitch] = useState<{ target: MixcutTarget; error: string } | null>(null);
  const [ttsProviders, setTtsProviders] = useState<MixcutTtsProviderView[]>([]);
  const [ttsProviderId, setTtsProviderId] = useState('');
  const [voice, setVoice] = useState('');
  const [speed, setSpeed] = useState(1);
  const [visionProviders, setVisionProviders] = useState<VisionProviderView[]>([]);
  const [visionProviderId, setVisionProviderId] = useState('');
  const [outputPreset, setOutputPreset] = useState<OutputPresetId>('3x4');
  const [activeJob, setActiveJob] = useState<MixcutPrepareJobView | null>(null);
  const [durationReviewGroup, setDurationReviewGroup] = useState<FinalEditGroupView | null>(null);
  const [preparedGroup, setPreparedGroup] = useState<FinalEditGroupView | null>(null);
  const updatePreparedGroup = useCallback((next: FinalEditGroupView) => {
    setPreparedGroup((current) => current?.id === next.id ? next : current);
  }, []);
  if (activeStep === 2 && preparedGroup && previewEnteredGroupId !== preparedGroup.id) {
    setPreviewEnteredGroupId(preparedGroup.id);
  }
  const [recentGroups, setRecentGroups] = useState<FinalEditGroupListItem[]>(() => summaryPreview?.summaries ?? []);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(() => !initialPreview);
  const [uploadingShotSetIds, setUploadingShotSetIds] = useState<string[]>([]);
  const [message, setMessageValue] = useState('');
  const [messageTone, setMessageTone] = useState<'error' | 'info' | 'success'>('error');
  const setMessage = useCallback((value: string, tone: 'error' | 'info' | 'success' = 'error') => {
    setMessageValue(value);
    setMessageTone(tone);
  }, []);
  const [persistVersion, setPersistVersion] = useState(0);

  const activeRef = useRef(active);
  const hasVisibleContextRef = useRef(Boolean(initialPreview));
  const onTargetChangeRef = useRef(onTargetChange);
  const publishPreviewRef = useRef(publishPreview);
  const committedTargetRef = useRef<MixcutTarget | null>(null);
  const addressTargetRef = useRef<MixcutTarget | null>(null);
  const pendingTargetRef = useRef<MixcutTarget | null>(null);
  const correctionRef = useRef<MixcutTarget | null>(null);
  const voicePreviewRef = useRef<AbortController | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const activatedRef = useRef(false);
  const startRequestRef = useRef<{ sequence: number; shotSetId: string; controller: AbortController } | null>(null);
  const startSequenceRef = useRef(0);
  const submittingRef = useRef(false);
  const durationAutoContinueRef = useRef('');
  const draftGroupRef = useRef<MixcutDraftRef | null>(null);
  const persistVersionRef = useRef(0);
  const lastSavedVersionRef = useRef(0);
  const persistenceEpochRef = useRef(0);
  const contextEpochRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveAbortRef = useRef<AbortController | null>(null);
  const scriptEditorByShotSetRef = useRef<Record<string, ScriptEditorState>>({});
  const activeJobStartedAt = activeJob?.startedAt ?? null;
  const activeJobFinishedAt = activeJob?.finishedAt ?? null;
  const activeJobId = activeJob?.id ?? '';
  const activeJobStatus = activeJob?.status ?? '';
  const stepMounted = (step: 0 | 1 | 2 | 3) => step === activeStep || mountedSteps.has(step);

  useLayoutEffect(() => {
    onTargetChangeRef.current = onTargetChange;
    publishPreviewRef.current = publishPreview;
  }, [onTargetChange, publishPreview]);

  useLayoutEffect(() => {
    activeRef.current = active;
    return () => {
      activeRef.current = false;
      activatedRef.current = false;
      requestRef.current?.abort();
    };
  }, [active]);

  const addressIsCurrent = useCallback(() => {
    if (!activeRef.current) return false;
    const current = addressTargetRef.current;
    if (!onTargetChangeRef.current || !current || window.location.pathname !== `/projects/${encodeURIComponent(projectId)}`) return true;
    const query = new URLSearchParams(window.location.search);
    return query.get('tab') === 'final-edit' && sameTarget(current, readAddressTarget(query));
  }, [projectId]);

  const updateTarget = useCallback((next: MixcutTarget) => {
    if (!onTargetChangeRef.current || !addressIsCurrent() || (addressTargetRef.current && sameTarget(addressTargetRef.current, next))) return;
    addressTargetRef.current = next;
    correctionRef.current = next;
    onTargetChangeRef.current(next);
  }, [addressIsCurrent]);

  const loadContext = useCallback(async (
    requested: MixcutTarget,
    refreshOnly = false,
    refreshSessionConfig = false,
  ) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const publish = publishPreviewRef.current;
    if (!refreshOnly && (!hasVisibleContextRef.current || committedTargetRef.current || requested.groupId
      || (requested.shotSetId && requested.shotSetId !== initialPreview?.currentShotSetId))) setLoading(true);
    try {
      const providersPromise = refreshOnly && !refreshSessionConfig ? Promise.resolve([] as MixcutTtsProviderView[])
        : readTeamModels<MixcutTtsProviderView>(cache, 'tts', controller.signal)
          .catch(() => []);
      const visionPromise = refreshOnly && !refreshSessionConfig ? Promise.resolve([] as VisionProviderView[])
        : readTeamModels<VisionProviderView>(cache, 'script', controller.signal)
          .catch(() => []);
      let shotSetId = requested.shotSetId;
      const selectedDetailPromise = !refreshOnly && requested.groupId
        ? fetch(`/api/final-edit-groups/${encodeURIComponent(requested.groupId)}`, { signal: controller.signal })
          .then((response) => readJson<FinalEditGroupView>(response))
        : Promise.resolve(null);
      const contextQuery = shotSetId ? `?shotSetId=${encodeURIComponent(shotSetId)}` : '';
      const contextPromise = (query: string) => fetch(`/api/projects/${projectId}/final-edit/context${query}`, { signal: controller.signal })
        .then((response) => readJson<MixcutContextResponse>(response));
      const loadShotSetData = (setId: string | null) => Promise.all([
        setId
          ? fetch(`/api/projects/${projectId}/final-edit/shot-sets/${encodeURIComponent(setId)}/external-assets`, { signal: controller.signal })
            .then(readJson<{ assets: FinalEditExternalAssetView[] }>)
          : Promise.resolve({ assets: [] }),
        refreshOnly
          ? Promise.resolve({ groups: [] as FinalEditGroupView[], summaries: [] as FinalEditGroupSummary[] })
          : fetch(`/api/projects/${projectId}/final-edit/groups?shotSetId=${encodeURIComponent(setId ?? '')}`, { signal: controller.signal })
            .then(readJson<{ groups: FinalEditGroupView[]; summaries?: FinalEditGroupSummary[] }>)
            .catch((error) => {
              if (requested.groupId) throw error;
              return { groups: [] as FinalEditGroupView[], summaries: [] as FinalEditGroupSummary[] };
            }),
      ]);
      let selectedDetail: FinalEditGroupView | null;
      let next: MixcutContextResponse | null;
      let shotSetData: Awaited<ReturnType<typeof loadShotSetData>> | undefined;
      if (shotSetId) {
        [selectedDetail, next, shotSetData] = await Promise.all([
          selectedDetailPromise, contextPromise(contextQuery), loadShotSetData(shotSetId),
        ]);
      } else {
        selectedDetail = await selectedDetailPromise;
        if (controller.signal.aborted) return;
        shotSetId = selectedDetail?.shotSetId;
        next = await contextPromise(shotSetId ? `?shotSetId=${encodeURIComponent(shotSetId)}` : '');
      }
      if (selectedDetail) {
        if (shotSetId && selectedDetail.shotSetId !== shotSetId) throw new Error('找不到指定的成片组，请重新选择或重试。');
        shotSetId = selectedDetail.shotSetId;
      }
      if (controller.signal.aborted) return;
      if (!shotSetId && next.currentShotSetId) {
        shotSetId = next.currentShotSetId;
      }
      if (controller.signal.aborted) return;
      if (shotSetId && next.currentShotSetId !== shotSetId) throw new Error('指定的分镜组已不可用，请重新选择或重试。');
      const [[external, groupsResult], providersResult, visionProviderList] = await Promise.all([
        shotSetData ?? loadShotSetData(next.currentShotSetId),
        providersPromise,
        visionPromise,
      ]);
      if (controller.signal.aborted || !addressIsCurrent()) return;
      if (refreshOnly) {
        if (next.currentShotSetId !== committedTargetRef.current?.shotSetId) return;
        hasVisibleContextRef.current = true;
        setContext(next);
        const currentShotSetId = next.currentShotSetId;
        if (currentShotSetId) setExternalByShotSet((current) => ({ ...current, [currentShotSetId]: external.assets }));
        if (refreshSessionConfig) {
          setTtsProviders(providersResult);
          const currentProvider = providersResult.find((provider) => provider.id === ttsProviderId)
            ?? providersResult.find((provider) => provider.configured)
            ?? providersResult[0]
            ?? null;
          setTtsProviderId(currentProvider?.id ?? '');
          setVoice(currentProvider?.voices.some((item) => item.id === voice)
            ? voice
            : defaultTtsVoice(currentProvider));
          setVisionProviders(visionProviderList);
          const usableVision = visionProviderList.filter((provider) => provider.configured && provider.supportsVision);
          const savedVisionId = readSavedVisionProviderId();
          setVisionProviderId(
            (usableVision.find((provider) => provider.id === visionProviderId)
              ?? usableVision.find((provider) => provider.id === savedVisionId)
              ?? usableVision[0])?.id ?? '',
          );
        }
        return;
      }
      const fullGroups = selectedDetail && !groupsResult.groups.some((group) => group.id === selectedDetail!.id)
        ? [selectedDetail, ...groupsResult.groups]
        : groupsResult.groups;
      for (let index = 0; index < fullGroups.length; index += 1) {
        if (controller.signal.aborted || !addressIsCurrent()) return;
        const group = fullGroups[index];
        if (group.shotSetId === next.currentShotSetId && group.reassembled && group.reassembled.template !== 'classic') {
          fullGroups[index] = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${group.id}/use-mixcut`, { method: 'POST', signal: controller.signal }));
        }
      }
      if (controller.signal.aborted || !addressIsCurrent()) return;
      const selectedGroup = requested.groupId
        ? fullGroups.find((group) => group.id === requested.groupId && group.shotSetId === next.currentShotSetId)
        : undefined;
      const selectedGroupId = selectedGroup?.id;
      const nextTarget = {
        shotSetId: next.currentShotSetId ?? undefined,
        groupId: selectedGroupId,
        clipId: selectedGroupId ? requested.clipId : undefined,
      };
      const previousTarget = committedTargetRef.current;
      const reconcilingPreview = !previousTarget && !requested.groupId
        && next.currentShotSetId === initialPreview?.currentShotSetId;
      const materialChoices = reconcilingPreview ? initialMaterialChoices.current : null;
      const chosenStep = reconcilingPreview ? initialStepChoice.current : null;
      initialMaterialChoices.current = new Map();
      initialStepChoice.current = null;
      setFailedSwitch(null);
      committedTargetRef.current = nextTarget;
      if ((previousTarget && !sameTarget(previousTarget, nextTarget)) || requested.groupId || requested.shotSetId) {
        updateTarget(nextTarget);
      }
      persistenceEpochRef.current += 1;
      if (!previousTarget || !sameTarget(previousTarget, nextTarget)) {
        contextEpochRef.current += 1;
        startRequestRef.current?.controller.abort();
        startRequestRef.current = null;
        submittingRef.current = false;
        setSubmitting(false);
      }
      saveAbortRef.current?.abort();
      draftGroupRef.current = null;
      persistVersionRef.current = materialChoices?.size ? persistVersionRef.current : 0;
      lastSavedVersionRef.current = 0;
      setPersistVersion(persistVersionRef.current);
      selectStep(chosenStep ?? 0);
      setPendingDraftId(null);
      setPendingSyncDraftId(null);
      setActiveJob(null);
      setDurationReviewGroup(null);
      setPreparedGroup(null);
      hasVisibleContextRef.current = true;
      setContext(next);
      setRecentGroups(mergeGroupList(fullGroups, groupsResult.summaries));
      setTtsProviders(providersResult);
      const configuredTts = providersResult.find((provider) => provider.configured) ?? providersResult[0] ?? null;
      setTtsProviderId(configuredTts?.id ?? '');
      setVoice(defaultTtsVoice(configuredTts));
      setSpeed(1);
      setOutputPreset('3x4');
      setVisionProviders(visionProviderList);
      const usableVision = visionProviderList.filter((provider) => provider.configured && provider.supportsVision);
      const savedVisionId = readSavedVisionProviderId();
      setVisionProviderId((usableVision.find((provider) => provider.id === savedVisionId) ?? usableVision[0])?.id ?? '');
      if (next.currentShotSetId) {
        const currentShotSetId = next.currentShotSetId;
        setExternalByShotSet((current) => ({ ...current, [currentShotSetId]: external.assets }));
        const module4Keys = next.videoAssets.map((asset) => `module4:${asset.videoJobId}`);
        const readyExternalKeys = external.assets.filter((asset) => asset.status === 'ready').map((asset) => `external:${asset.id}`);
        const currentGroups = fullGroups.filter((group) => group.shotSetId === currentShotSetId);
        const latestGroup = selectedGroup ?? currentGroups.find(isFinalEditPreparePending)
          ?? currentGroups.find((group) => group.status === 'editing') ?? currentGroups[0];
        const latestPreparedGroup = selectedGroupId
          ? isPreviewGroupReady(selectedGroup) ? selectedGroup : null
          : currentGroups.find(isPreviewGroupReady) ?? null;
        setPreparedGroup(latestPreparedGroup);
        setDurationReviewGroup(latestGroup?.status === 'needs_input' && latestGroup.phase === 'duration_review' ? latestGroup : null);
        if (latestPreparedGroup?.variants[0]?.outputPreset) setOutputPreset(latestPreparedGroup.variants[0].outputPreset);
        const writableDraft = latestGroup?.status === 'editing' ? latestGroup : undefined;
        draftGroupRef.current = writableDraft
          ? { id: writableDraft.id, shotSetId: writableDraft.shotSetId, revision: writableDraft.revision }
          : null;
        const availableKeys = [...module4Keys, ...readyExternalKeys];
        if (latestGroup || materialChoices?.size) {
          const saved = new Set(latestGroup?.script.selectedMaterialKeys ?? module4Keys);
          materialChoices?.forEach((included, key) => {
            if (included) saved.add(key);
            else saved.delete(key);
          });
          const available = new Set(availableKeys);
          const selected = [...saved].filter((key) => available.has(key));
          setSelectionByShotSet({ [currentShotSetId]: selected });
        } else {
          setSelectionByShotSet((current) => initializeMaterialSelection(current, currentShotSetId, module4Keys, availableKeys));
        }
        const groupScript = latestGroup?.script;
        const visibleDraftIds = new Set(next.shotSets.map((shotSet) => shotSet.id));
        const sourceDraftId = groupScript
          ? groupScript.sourceDraftId ?? MANUAL_SCRIPT_ID
          : next.drafts.find((draft) => isMixcutScriptChoiceVisible(draft, currentShotSetId, visibleDraftIds))?.id ?? MANUAL_SCRIPT_ID;
        const sourceDraft = next.drafts.find((draft) => draft.id === sourceDraftId);
        const importedText = groupScript?.importedNarrationText ?? sourceDraft?.narrationText ?? '';
        const editedText = groupScript ? groupScript.editedNarrationText : importedText;
        const persistedEditor = createScriptEditorState(
          { id: sourceDraftId, narrationText: importedText },
          { editedNarrationText: editedText },
        );
        const cachedEditor = scriptEditorByShotSetRef.current[currentShotSetId];
        const cachedSourceStillExists = cachedEditor?.activeDraftId === MANUAL_SCRIPT_ID || next.drafts.some((draft) => draft.id === cachedEditor?.activeDraftId && isMixcutScriptChoiceVisible(draft, currentShotSetId, visibleDraftIds));
        setScriptEditor(!selectedGroupId && cachedEditor && cachedSourceStillExists ? cachedEditor : persistedEditor);
        setGroupScriptSource(scriptSourceFromGroup(groupScript));
        if (groupScript?.narrationConfig) {
          const persistedProvider = providersResult.find((provider) => provider.id === groupScript.narrationConfig.providerId && provider.configured);
          const selectedProvider = persistedProvider ?? configuredTts;
          setTtsProviderId(selectedProvider?.id ?? '');
          setVoice(selectedProvider?.voices.some((item) => item.id === groupScript.narrationConfig.voice)
            ? groupScript.narrationConfig.voice
            : defaultTtsVoice(selectedProvider));
          setSpeed(groupScript.narrationConfig.speed);
        }
        const latestPrepare = latestGroup?.jobs.find((job) => job.kind === 'prepare');
        if (latestGroup && latestPrepare) {
          setActiveJob({
            id: latestPrepare.id,
            groupId: latestGroup.id,
            status: latestPrepare.status,
            phase: latestPrepare.phase,
            progress: latestPrepare.progress,
            startedAt: latestPrepare.startedAt ?? null,
            finishedAt: latestPrepare.finishedAt ?? null,
            errorMessage: latestPrepare.errorMessage,
          });
        } else setActiveJob(null);
        if (chosenStep === null) {
          if (latestPrepare && isFinalEditPreparePending(latestPrepare)) selectStep(1);
          else if (selectedGroupId || latestPreparedGroup?.reassembled || latestPreparedGroup?.variants[0]?.timeline.importedFilmEditor === 'mixcut') selectStep(latestPreparedGroup ? 2 : 1);
        }
        publish({ ...next, drafts: [] });
      }
      setMessage('');
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError') || !addressIsCurrent()) return;
      const detail = error instanceof Error ? error.message : String(error);
      const committed = committedTargetRef.current;
      if (!refreshOnly && committed) {
        updateTarget(committed);
        if (!sameTarget(committed, requested)) setFailedSwitch({ target: requested, error: detail });
      }
      setMessage(detail);
    } finally {
      if (!refreshOnly && requestRef.current === controller && !controller.signal.aborted) setLoading(false);
    }
  }, [
    addressIsCurrent,
    cache,
    initialPreview,
    projectId,
    selectStep,
    setMessage,
    ttsProviderId,
    updateTarget,
    visionProviderId,
    voice,
  ]);

  const sessionConfigVersion = `${modelVersion ?? 'local'}:${templateVersion ?? 0}`;
  const sessionConfigVersionRef = useRef(sessionConfigVersion);
  useEffect(() => {
    if (!active || sessionConfigVersion === sessionConfigVersionRef.current) return;
    sessionConfigVersionRef.current = sessionConfigVersion;
    void loadContext(committedTargetRef.current ?? addressTargetRef.current ?? {}, true, true);
  }, [active, loadContext, sessionConfigVersion]);

  useEffect(() => {
    if (!active || loading || pendingTarget || !activeJobId || !['queued', 'running'].includes(activeJobStatus)) return;
    const controller = new AbortController();
    const epoch = contextEpochRef.current;
    const isCurrent = () => !controller.signal.aborted && activeRef.current && contextEpochRef.current === epoch;
    let inFlight = false;
    const poll = async () => {
      if (!isCurrent() || inFlight) return;
      inFlight = true;
      try {
        const job = await readJson<MixcutPrepareJobView>(await fetch(`/api/final-edit-jobs/${activeJobId}`, { signal: controller.signal }));
        if (!isCurrent()) return;
        if (isLegacyDurationReviewJob(job)) {
          const reviewGroup = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${job.groupId}`, { signal: controller.signal }));
          if (!isCurrent()) return;
          setActiveJob(job);
          setDurationReviewGroup(reviewGroup);
          setPreparedGroup(null);
          setMessage('检测到旧版时长审核任务，正在按实际时长自动继续', 'info');
        } else if (job.status === 'succeeded') {
          const completedGroup = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${job.groupId}`, { signal: controller.signal }));
          if (!isCurrent()) return;
          setActiveJob(job);
          setPreparedGroup(completedGroup);
          setRecentGroups((current) => [completedGroup, ...current.filter((group) => group.id !== completedGroup.id)]);
          setDurationReviewGroup(null);
          setMessage('智能创作任务已完成，可以进入预览调整', 'success');
        } else {
          setActiveJob(job);
          if (job.status === 'failed') setMessage(job.errorMessage || '智能创作任务失败');
        }
      } catch (error) {
        if (isCurrent()) setMessage(error instanceof Error ? error.message : String(error));
      } finally {
        inFlight = false;
      }
    };
    const immediate = window.setTimeout(() => void poll(), 0);
    const timer = window.setInterval(() => void poll(), 1500);
    return () => {
      controller.abort();
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [active, activeJobId, activeJobStatus, loading, pendingTarget, setMessage]);

  useEffect(() => {
    if (!active || loading || pendingTarget || !activeJobId || !isLegacyDurationReviewJob(activeJob) || activeJob?.durationReview) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        const job = await readJson<MixcutPrepareJobView>(await fetch(`/api/final-edit-jobs/${activeJobId}`, { signal: controller.signal }));
        if (!controller.signal.aborted && activeRef.current) setActiveJob((current) => current?.id === job.id ? { ...job, groupId: current.groupId } : current);
      })().catch((error) => {
        if (!controller.signal.aborted && activeRef.current) setMessage(error instanceof Error ? error.message : String(error));
      });
    }, 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, activeJob, activeJobId, loading, pendingTarget, setMessage]);

  useEffect(() => {
    if (!active) return;
    const update = () => {
      const start = activeJobStartedAt ? new Date(activeJobStartedAt).getTime() : 0;
      setElapsedSec(start > 0 ? Math.max(0, Math.floor(((activeJobFinishedAt ? new Date(activeJobFinishedAt).getTime() : Date.now()) - start) / 1000)) : 0);
    };
    const immediate = window.setTimeout(update, 0);
    const timer = activeJobStartedAt && !activeJobFinishedAt ? window.setInterval(update, 1000) : undefined;
    return () => { window.clearTimeout(immediate); window.clearInterval(timer); };
  }, [active, activeJobStartedAt, activeJobFinishedAt]);

  const refreshExternalAssets = useCallback(async (shotSetId: string) => {
    const refreshed = await readJson<{ assets: FinalEditExternalAssetView[] }>(
      await fetch(`/api/projects/${projectId}/final-edit/shot-sets/${encodeURIComponent(shotSetId)}/external-assets`),
    );
    setExternalByShotSet((current) => ({ ...current, [shotSetId]: refreshed.assets }));
  }, [projectId]);

  const activeShotSetId = context?.currentShotSetId ?? null;
  const activeShotSet = context?.shotSets.find((shotSet) => shotSet.id === activeShotSetId) ?? null;
  const mixcutUploadTarget = useMemo<RemoteUploadTarget | undefined>(() => activeShotSetId ? {
    resourceType: 'shot_set',
    resourceId: activeShotSetId,
    targetKind: 'mixcut_asset',
  } : undefined, [activeShotSetId]);
  const mixcutUploads = useControlledUploads({
    target: mixcutUploadTarget,
    enabled: active,
    onCompleted: () => {
      if (activeShotSetId) void refreshExternalAssets(activeShotSetId);
    },
  });
  const selectedIds = materialSelectionForShotSet(selectionByShotSet, activeShotSetId);
  const externalAssets = activeShotSetId ? externalByShotSet[activeShotSetId] ?? [] : [];
  // 左辅栏「当前步骤概览」与「最近会话」（PRD §6 信息架构）
  const stepOverviews = [
    { label: STEPS[0].label, detail: activeShotSet ? `${activeShotSet.name} · 已选 ${selectedIds.length} 条素材` : '请先选择分镜组' },
    { label: STEPS[1].label, detail: ['queued', 'running'].includes(activeJobStatus) ? `任务${activeJobStatus === 'running' ? '运行中' : '排队中'} ${Math.round((activeJob?.progress ?? 0) * 100)}%` : scriptEditor.editedNarrationText.trim() ? `文案 ${scriptEditor.editedNarrationText.trim().length} 字` : '待选择脚本或填写文案' },
    { label: STEPS[2].label, detail: preparedGroup ? `${preparedGroup.variants.length} 条时间线草稿` : '等待 AI 创作完成' },
    { label: STEPS[3].label, detail: preparedGroup ? '可预检并导出' : '等待 AI 创作完成' },
  ];
  const sessions = useMemo(() => {
    if (!showSidebar) return [];
    const versionGroups = recentGroups
      .filter((group) => group.shotSetId === activeShotSetId && group.status !== 'editing')
      .sort((left, right) => prepareCreatedAt(right).localeCompare(prepareCreatedAt(left)));
    return versionGroups.map((group, index) => ({
      id: group.id,
      title: group.script?.title || '未命名会话',
      versionLabel: `版本 ${versionGroups.length - index}`,
      shotSetName: activeShotSet?.name || group.shotSetId,
      status: group.status,
      variantCount: groupVariantCount(group),
      speed: group.script.narrationConfig.speed,
      createdAt: prepareCreatedAt(group),
    }));
  }, [activeShotSet?.name, activeShotSetId, recentGroups, showSidebar]);
  const materials: MaterialCardView[] = [
    ...(context?.videoAssets ?? []).map((asset) => ({
      key: `module4:${asset.videoJobId}`,
      // MaterialCardView.filename 只做展示：module4 素材优先用友好名称（D5），
      // 播放/预览 URL 继续走 previewUrl（物理 filename），不受影响。
      filename: asset.displayName || asset.filename,
      durationUs: asset.durationUs,
      width: asset.width,
      height: asset.height,
      thumbnailUrl: asset.thumbnailUrl,
      previewUrl: asset.previewUrl,
      summary: asset.summary,
      source: 'module4' as const,
      status: 'ready' as const,
    })),
    ...externalAssets.map((asset) => ({
      key: `external:${asset.id}`,
      filename: asset.originalFilename,
      durationUs: asset.durationUs,
      width: asset.width,
      height: asset.height,
      thumbnailUrl: asset.thumbnailUrl,
      previewUrl: asset.previewUrl,
      summary: '',
      source: 'external' as const,
      status: asset.status,
      errorMessage: asset.errorMessage,
    })),
  ];

  const setPendingSwitch = (next: MixcutTarget | null) => {
    pendingTargetRef.current = next;
    setPendingTarget(next);
  };

  const requestSwitch = (next: MixcutTarget) => {
    requestRef.current?.abort();
    setLoading(false);
    const committed = committedTargetRef.current;
    if (committed) updateTarget(committed);
    if (persistVersionRef.current > lastSavedVersionRef.current) {
      setPendingSwitch(next);
      return;
    }
    setPendingSwitch(null);
    void loadContext(next);
  };

  const selectShotSet = (shotSetId: string) => {
    if (!shotSetId || shotSetId === activeShotSetId || submittingRef.current) return;
    requestSwitch({ shotSetId });
  };

  const selectSession = (groupId: string) => {
    const group = recentGroups.find((item) => item.id === groupId);
    if (!group || submittingRef.current || group.id === preparedGroup?.id) return;
    requestSwitch({ shotSetId: group.shotSetId, groupId: group.id });
  };

  const resolveShotSetSwitch = async (resolution: ScriptSwitchResolution) => {
    const next = pendingTargetRef.current;
    if (!next) return;
    if (resolution === 'cancel') { setPendingSwitch(null); return; }
    if (resolution === 'preserve' && persistVersionRef.current > lastSavedVersionRef.current) {
      try { await persistCurrentState(persistVersionRef.current, true); }
      catch { return; }
    }
    if (!addressIsCurrent() || pendingTargetRef.current !== next) return;
    if (resolution === 'discard') {
      persistenceEpochRef.current += 1;
      saveAbortRef.current?.abort();
    }
    setPendingSwitch(null);
    if (activeShotSetId) {
      if (resolution === 'preserve') scriptEditorByShotSetRef.current[activeShotSetId] = markScriptSaved(scriptEditor);
      else delete scriptEditorByShotSetRef.current[activeShotSetId];
    }
    void loadContext(next);
  };

  const handleNavigation = useEffectEvent((requested: MixcutTarget) => {
    const reactivated = !activatedRef.current;
    activatedRef.current = true;
    addressTargetRef.current = requested;
    if (correctionRef.current && sameTarget(correctionRef.current, requested) && !reactivated) {
      correctionRef.current = null;
      return;
    }
    correctionRef.current = null;
    const committed = committedTargetRef.current;
    const sameShotSet = !requested.shotSetId || requested.shotSetId === committed?.shotSetId;
    const sameGroup = !requested.groupId || requested.groupId === committed?.groupId;
    if (committed && sameShotSet && sameGroup) {
      requestRef.current?.abort();
      const next = requested.groupId ? { ...committed, clipId: requested.clipId } : committed;
      committedTargetRef.current = next;
      if (requested.groupId || committed.groupId) updateTarget(next);
      setPendingSwitch(null);
      setLoading(false);
      if (failedSwitch) void loadContext(next);
      else if (reactivated) void loadContext(next, true);
    } else if (!committed && initialPreview && !requested.groupId
      && (!requested.shotSetId || requested.shotSetId === initialPreview.currentShotSetId)) {
      void loadContext(requested);
    } else {
      requestSwitch(requested);
    }
  });
  const targetShotSetId = target?.shotSetId;
  const targetGroupId = target?.groupId;
  const targetClipId = target?.clipId;
  const urlControlled = target !== undefined;
  useLayoutEffect(() => {
    if (!active || !urlControlled) return;
    const next = { shotSetId: targetShotSetId, groupId: targetGroupId, clipId: targetClipId };
    if (addressTargetRef.current && !sameTarget(addressTargetRef.current, next)) requestRef.current?.abort();
  }, [active, targetClipId, targetGroupId, targetShotSetId, urlControlled]);
  useEffect(() => {
    if (!active) return;
    const query = new URLSearchParams(window.location.search);
    const next = urlControlled
      ? { shotSetId: targetShotSetId, groupId: targetGroupId, clipId: targetClipId }
      : readAddressTarget(query);
    if (!activatedRef.current && initialPreview && !next.groupId && !next.clipId
      && (!next.shotSetId || next.shotSetId === initialPreview.currentShotSetId)) {
      return afterStepPaint(() => handleNavigation(next));
    }
    const timer = window.setTimeout(() => handleNavigation(next), 0);
    return () => window.clearTimeout(timer);
  }, [active, initialPreview, targetClipId, targetGroupId, targetShotSetId, urlControlled]);

  const toggleMaterial = (materialKey: string) => {
    if (!activeShotSetId || loading) return;
    if (!committedTargetRef.current) initialMaterialChoices.current.set(materialKey, !selectedIds.includes(materialKey));
    setSelectionByShotSet((current) => toggleMaterialSelection(current, activeShotSetId, materialKey));
    markPersistenceDirty();
  };

  const chooseStep = (step: 0 | 1 | 2 | 3) => {
    if (!committedTargetRef.current) initialStepChoice.current = step;
    selectStep(step);
  };

  const importFiles = async (files: File[]) => {
    const targetShotSetId = activeShotSetId;
    if (!targetShotSetId || files.length === 0) return;
    const targetShotSetName = activeShotSet?.name || targetShotSetId;
    setUploadingShotSetIds((current) => current.includes(targetShotSetId) ? current : [...current, targetShotSetId]);
    let importMessage = '';
    try {
      const result = { assets: [] as FinalEditExternalAssetView[], errors: [] as Array<{ filename: string; message: string }> };
      for (const file of files) {
        const formData = new FormData();
        formData.append('files', file);
        try {
          const one = await readJson<{ assets: FinalEditExternalAssetView[]; errors: Array<{ filename: string; message: string }> }>(
            await fetch(`/api/projects/${projectId}/final-edit/shot-sets/${encodeURIComponent(targetShotSetId)}/external-assets`, { method: 'POST', body: formData }),
          );
          result.assets.push(...one.assets);
          result.errors.push(...one.errors);
        } catch (error) {
          result.errors.push({ filename: file.name, message: error instanceof Error ? error.message : '导入失败' });
        }
      }
      importMessage = result.errors.length > 0
        ? `已向「${targetShotSetName}」导入 ${result.assets.length} 个视频；${result.errors.map((item) => `${item.filename}：${item.message}`).join('；')}`
        : `已向「${targetShotSetName}」导入 ${result.assets.length} 个视频`;
    } catch (error) {
      importMessage = `「${targetShotSetName}」导入失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (activeRef.current && committedTargetRef.current?.shotSetId === targetShotSetId) {
        try {
          await refreshExternalAssets(targetShotSetId);
        } catch (error) {
          const refreshMessage = error instanceof Error ? error.message : String(error);
          importMessage = `${importMessage}；刷新导入记录失败：${refreshMessage}`;
        }
        if (activeRef.current && committedTargetRef.current?.shotSetId === targetShotSetId) setMessage(importMessage);
      }
      setUploadingShotSetIds((current) => current.filter((shotSetId) => shotSetId !== targetShotSetId));
    }
  };

  const validShotSetIds = useMemo(() => new Set((context?.shotSets ?? []).map((shotSet) => shotSet.id)), [context?.shotSets]);
  const activeDrafts = useMemo(
    () => (context?.drafts ?? []).filter((draft) => isMixcutScriptChoiceVisible(draft, activeShotSetId, validShotSetIds)),
    [context?.drafts, activeShotSetId, validShotSetIds],
  );
  const pendingDraft = activeDrafts.find((draft) => draft.id === pendingDraftId) ?? null;
  const pendingSyncDraft = activeDrafts.find((draft) => draft.id === pendingSyncDraftId) ?? null;
  const activeProvider = ttsProviders.find((provider) => provider.id === ttsProviderId) ?? null;
  // 源脚本新版本提示：已有混剪的快照 revision 落后于当前可选脚本 revision 时，
  // 提供显式「同步最新版本」入口；刷新/切组绝不静默覆盖用户文案。
  const sourceScriptUpdate = groupScriptSource
    && groupScriptSource.draftId === scriptEditor.activeDraftId
    && groupScriptSource.draftId !== MANUAL_SCRIPT_ID
    && activeDrafts.some((draft) => draft.id === groupScriptSource.draftId && hasNewerScriptRevision(groupScriptSource, draft))
    ? activeDrafts.find((draft) => draft.id === groupScriptSource.draftId) ?? null
    : null;

  const markPersistenceDirty = useCallback(() => {
    const version = persistVersionRef.current + 1;
    persistVersionRef.current = version;
    setPersistVersion(version);
  }, []);

  const persistCurrentState = useCallback((version: number, preservePending = false): Promise<void> => {
    const shotSetId = activeShotSetId;
    if (!shotSetId || !ttsProviderId || !voice || version <= lastSavedVersionRef.current) return Promise.resolve();
    const epoch = persistenceEpochRef.current;
    const snapshot = {
      shotSetId,
      scriptDraftId: scriptEditor.activeDraftId === MANUAL_SCRIPT_ID ? '' : scriptEditor.activeDraftId,
      editedNarrationText: scriptEditor.editedNarrationText,
      selectedMaterialKeys: [...selectedIds],
      providerId: ttsProviderId,
      voice,
      speed,
      analysisProviderId: visionProviderId,
    };
    const save = async () => {
      if (version <= lastSavedVersionRef.current || persistenceEpochRef.current !== epoch) return;
      if (!preservePending && (!activeRef.current || pendingTargetRef.current)) return;
      const controller = new AbortController();
      saveAbortRef.current = controller;
      try {
        const currentGroup = draftGroupRef.current?.shotSetId === shotSetId ? draftGroupRef.current : null;
        let view: FinalEditGroupView;
        if (currentGroup) {
          const result = await readJson<{ view: FinalEditGroupView }>(await fetch(`/api/final-edit-groups/${currentGroup.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            keepalive: true,
            body: JSON.stringify({
              type: 'set_mixcut_script_state',
              expectedRevision: currentGroup.revision,
              ...snapshot,
            }),
          }));
          view = result.view;
        } else {
          view = await readJson<FinalEditGroupView>(await fetch(`/api/projects/${projectId}/final-edit/draft`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            keepalive: true,
            body: JSON.stringify(snapshot),
          }));
        }
        if (persistenceEpochRef.current !== epoch) return;
        draftGroupRef.current = { id: view.id, shotSetId: view.shotSetId, revision: view.revision };
        setGroupScriptSource(scriptSourceFromGroup(view.script));
        if (version === persistVersionRef.current) {
          lastSavedVersionRef.current = version;
          setScriptEditor((current) => current.editedNarrationText === snapshot.editedNarrationText
            && current.activeDraftId === (snapshot.scriptDraftId || MANUAL_SCRIPT_ID)
            ? markScriptSaved(current)
            : current);
        }
      } catch (error) {
        const aborted = error instanceof DOMException && error.name === 'AbortError';
        if (!aborted && persistenceEpochRef.current === epoch) setMessage(`自动保存失败：${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally {
        if (saveAbortRef.current === controller) saveAbortRef.current = null;
      }
    };
    const queued = saveQueueRef.current.then(save, save);
    saveQueueRef.current = queued.catch(() => undefined);
    return queued;
  }, [activeShotSetId, projectId, scriptEditor.activeDraftId, scriptEditor.editedNarrationText, selectedIds, speed, ttsProviderId, visionProviderId, voice, setMessage]);

  useEffect(() => {
    if (!active || loading || pendingTarget || failedSwitch || persistVersion <= lastSavedVersionRef.current) return;
    const timer = window.setTimeout(() => void persistCurrentState(persistVersion).catch(() => undefined), 600);
    return () => window.clearTimeout(timer);
  }, [active, loading, pendingTarget, failedSwitch, persistCurrentState, persistVersion]);

  useEffect(() => {
    if (!active || loading || failedSwitch) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (persistVersionRef.current <= lastSavedVersionRef.current) return;
      void persistCurrentState(persistVersionRef.current).catch(() => undefined);
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [active, loading, failedSwitch, persistCurrentState]);

  const refreshWorkspace = async () => {
    try {
      if (persistVersionRef.current > lastSavedVersionRef.current) await persistCurrentState(persistVersionRef.current);
      await loadContext(committedTargetRef.current ?? addressTargetRef.current ?? {});
    } catch { /* persistCurrentState already exposes the actionable error */ }
  };

  const requestDraftChange = (draftId: string) => {
    if (draftId === scriptEditor.activeDraftId) return;
    const target = activeDrafts.find((draft) => draft.id === draftId);
    if (!target) return;
    if (scriptEditor.dirty) setPendingDraftId(draftId);
    else {
      setScriptEditor((current) => resolveScriptSwitch(current, { id: target.id, narrationText: target.narrationText }, 'preserve'));
      markPersistenceDirty();
    }
  };

  const resolveDraftChange = async (resolution: ScriptSwitchResolution) => {
    const target = activeDrafts.find((draft) => draft.id === pendingDraftId);
    if (!target || resolution === 'cancel') { setPendingDraftId(null); return; }
    if (resolution === 'preserve' && scriptEditor.dirty) {
      try { await persistCurrentState(persistVersionRef.current); }
      catch { return; }
    } else if (resolution === 'discard') {
      persistenceEpochRef.current += 1;
      saveAbortRef.current?.abort();
    }
    setPendingDraftId(null);
    setScriptEditor((current) => resolveScriptSwitch(current, { id: target.id, narrationText: target.narrationText }, resolution));
    markPersistenceDirty();
  };

  const requestSourceScriptSync = () => {
    if (!sourceScriptUpdate || submittingRef.current) return;
    if (scriptEditor.modified) {
      setPendingSyncDraftId(sourceScriptUpdate.id);
      return;
    }
    setScriptEditor((current) => syncScriptToRevision(current, { id: sourceScriptUpdate.id, narrationText: sourceScriptUpdate.narrationText }, 'discard'));
    markPersistenceDirty();
  };

  const resolveSourceScriptSync = (resolution: ScriptSwitchResolution) => {
    const target = activeDrafts.find((draft) => draft.id === pendingSyncDraftId);
    if (!target || resolution === 'cancel') { setPendingSyncDraftId(null); return; }
    if (resolution === 'discard') {
      persistenceEpochRef.current += 1;
      saveAbortRef.current?.abort();
    }
    setPendingSyncDraftId(null);
    setScriptEditor((current) => syncScriptToRevision(current, { id: target.id, narrationText: target.narrationText }, resolution));
    markPersistenceDirty();
  };

  const changeTtsProvider = (providerId: string) => {
    const provider = ttsProviders.find((item) => item.id === providerId);
    setTtsProviderId(providerId);
    setVoice((current) => provider?.voices.some((item) => item.id === current) ? current : defaultTtsVoice(provider));
    markPersistenceDirty();
  };

  const changeVisionProvider = (providerId: string) => {
    setVisionProviderId(providerId);
    try { window.localStorage.setItem(VISION_PROVIDER_STORAGE_KEY, providerId); } catch { /* localStorage 不可用时仅本次会话生效 */ }
    markPersistenceDirty();
  };

  const canPreviewVoice = active && activeStep === 1 && !loading && !pendingTarget;
  useLayoutEffect(() => {
    if (!canPreviewVoice) return;
    return () => {
      voicePreviewRef.current?.abort();
      voicePreviewRef.current = null;
      setPreviewingVoice(null);
    };
  }, [canPreviewVoice]);

  const previewVoice = async (item: TtsVoice) => {
    if (!canPreviewVoice || !ttsProviderId) return;
    voicePreviewRef.current?.abort();
    const controller = new AbortController();
    voicePreviewRef.current = controller;
    setPreviewingVoice(item.id);
    setMessage('');
    try {
      await playTtsVoicePreview(ttsProviderId, item, speed, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && voicePreviewRef.current === controller) setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (voicePreviewRef.current === controller) setPreviewingVoice(null);
    }
  };

  const startCreation = async () => {
    const requestShotSetId = activeShotSetId;
    const requestProviderId = ttsProviderId;
    const requestVoice = voice;
    const requestSpeed = speed;
    const requestScriptDraftId = scriptEditor.activeDraftId === MANUAL_SCRIPT_ID ? '' : scriptEditor.activeDraftId;
    const requestNarrationText = scriptEditor.editedNarrationText;
    const requestMaterialKeys = selectedIds;
    const requestOutputPreset = outputPreset;
    if (!requestShotSetId || !requestProviderId || !requestVoice || submittingRef.current) return;
    startRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = startSequenceRef.current + 1;
    startSequenceRef.current = sequence;
    startRequestRef.current = { sequence, shotSetId: requestShotSetId, controller };
    submittingRef.current = true;
    setSubmitting(true);
    setMessage('');
    try {
      if (persistVersionRef.current > lastSavedVersionRef.current) await persistCurrentState(persistVersionRef.current);
      const jobRef = await readJson<{ id: string; groupId: string; status: string }>(await fetch(`/api/projects/${projectId}/final-edit/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          shotSetId: requestShotSetId,
          scriptDraftId: requestScriptDraftId,
          editedNarrationText: requestNarrationText,
          selectedMaterialKeys: requestMaterialKeys,
          count: 1,
          outputPreset: requestOutputPreset,
          providerId: requestProviderId,
          voice: requestVoice,
          speed: requestSpeed,
          analysisProviderId: visionProviderId,
          draftGroupId: draftGroupRef.current?.shotSetId === requestShotSetId ? draftGroupRef.current.id : undefined,
        }),
      }));
      if (startRequestRef.current?.sequence !== sequence) return;
      if (!activeRef.current) {
        setActiveJob(queuedPrepareJob(jobRef));
        setPreparedGroup(null);
        setDurationReviewGroup(null);
        return;
      }
      const job = await readJson<Omit<MixcutPrepareJobView, 'groupId'>>(await fetch(`/api/final-edit-jobs/${jobRef.id}`, { signal: controller.signal }));
      if (startRequestRef.current?.sequence !== sequence || startRequestRef.current.shotSetId !== requestShotSetId) return;
      setActiveJob(activeRef.current ? { ...job, groupId: jobRef.groupId } : queuedPrepareJob(jobRef));
      setPreparedGroup(null);
      if (!activeRef.current) return;
      if (isLegacyDurationReviewJob(job)) {
        const reviewGroup = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${jobRef.groupId}`, { signal: controller.signal }));
        if (startRequestRef.current?.sequence !== sequence) return;
        if (!activeRef.current) { setActiveJob(queuedPrepareJob(jobRef)); return; }
        setDurationReviewGroup(reviewGroup);
        setMessage('正在按实际时长自动继续', 'info');
      } else {
        setDurationReviewGroup(null);
        setMessage('后台任务已创建，可以离开页面后再返回查看', 'info');
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError') && startRequestRef.current?.sequence === sequence) {
        setMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (startRequestRef.current?.sequence === sequence) {
        startRequestRef.current = null;
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const syncResolvedGroupScript = useCallback((group: FinalEditGroupView) => {
    const resolvedEditor = createScriptEditorState(
      { id: group.script.sourceDraftId ?? MANUAL_SCRIPT_ID, narrationText: group.script.importedNarrationText },
      { editedNarrationText: group.script.editedNarrationText },
    );
    scriptEditorByShotSetRef.current[group.shotSetId] = resolvedEditor;
    setScriptEditor(resolvedEditor);
    setGroupScriptSource(scriptSourceFromGroup(group.script));
    setTtsProviderId(group.script.narrationConfig.providerId);
    setVoice(group.script.narrationConfig.voice);
    setSpeed(group.script.narrationConfig.speed);
  }, []);

  const continueLegacyDurationReview = useCallback(async () => {
    if (!activeRef.current || !isLegacyDurationReviewJob(activeJob) || !durationReviewGroup || submittingRef.current) return;
    const epoch = contextEpochRef.current;
    const recoveryKey = `${activeJob.id}:${durationReviewGroup.id}:${durationReviewGroup.revision}`;
    if (durationAutoContinueRef.current === recoveryKey) return;
    durationAutoContinueRef.current = recoveryKey;
    submittingRef.current = true;
    setSubmitting(true);
    setMessage('检测到旧版时长审核任务，正在按实际时长自动继续', 'info');
    try {
      const jobRef = await readJson<{ id: string; groupId: string; status: string }>(await fetch(`/api/final-edit-groups/${encodeURIComponent(durationReviewGroup.id)}/duration-resolution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: durationReviewGroup.revision,
          action: 'accept_actual',
        }),
      }));
      if (contextEpochRef.current !== epoch) return;
      if (!activeRef.current) {
        setActiveJob(queuedPrepareJob(jobRef));
        setDurationReviewGroup(null);
        return;
      }
      const job = await readJson<Omit<MixcutPrepareJobView, 'groupId'>>(await fetch(`/api/final-edit-jobs/${jobRef.id}`));
      if (contextEpochRef.current !== epoch) return;
      if (!activeRef.current) {
        setActiveJob(queuedPrepareJob(jobRef));
        setDurationReviewGroup(null);
        return;
      }
      setActiveJob({ ...job, groupId: jobRef.groupId });
      setDurationReviewGroup(null);
      if (isLegacyDurationReviewJob(job)) {
        const reviewGroup = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${jobRef.groupId}`));
        if (contextEpochRef.current !== epoch) return;
        if (!activeRef.current) { setActiveJob(queuedPrepareJob(jobRef)); return; }
        syncResolvedGroupScript(reviewGroup);
        setDurationReviewGroup(reviewGroup);
        setPreparedGroup(null);
        durationAutoContinueRef.current = '';
        setMessage('旧版时长审核任务尚未恢复，请刷新后重试');
      } else if (job.status === 'succeeded') {
        const completedGroup = await readJson<FinalEditGroupView>(await fetch(`/api/final-edit-groups/${jobRef.groupId}`));
        if (contextEpochRef.current !== epoch) return;
        if (!activeRef.current) { setActiveJob(queuedPrepareJob(jobRef)); return; }
        syncResolvedGroupScript(completedGroup);
        setPreparedGroup(completedGroup);
        setRecentGroups((current) => [completedGroup, ...current.filter((group) => group.id !== completedGroup.id)]);
        setMessage('实际口播时长已记录，智能创作已继续完成', 'success');
      } else {
        setPreparedGroup(null);
        setMessage('实际口播时长已记录，任务正在继续处理', 'info');
      }
    } catch (error) {
      if (contextEpochRef.current === epoch) {
        durationAutoContinueRef.current = '';
        setMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (contextEpochRef.current === epoch) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [activeJob, durationReviewGroup, syncResolvedGroupScript, setMessage]);

  useEffect(() => {
    if (!active || loading || pendingTarget || !isLegacyDurationReviewJob(activeJob) || !durationReviewGroup) return;
    const timeoutId = window.setTimeout(() => {
      void continueLegacyDurationReview();
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [active, activeJob, continueLegacyDurationReview, durationReviewGroup, loading, pendingTarget]);

  const startDisabledReason = !selectedIds.length
    ? '请先选择至少一个可用素材'
    : !scriptEditor.editedNarrationText.trim()
      ? '请先输入口播文案'
      : !activeProvider?.configured
        ? '请先配置口播配音供应商'
        : !visionProviderId
          ? '请先配置支持图像理解的脚本供应商'
          : undefined;
  const previewMounted = Boolean(preparedGroup && previewEnteredGroupId === preparedGroup.id);
  const previewVisible = previewMounted && activeStep === 2 && !failedSwitch;

  return (
    <MixcutShell
      active={active}
      steps={STEPS}
      activeStep={activeStep}
      onStepSelect={(index) => {
        if (index === 2 && preparedGroup) setPreviewEnteredGroupId(preparedGroup.id);
        chooseStep(index as 0 | 1 | 2 | 3);
      }}
      stepDisabled={(index) => (index === 1 && selectedIds.length === 0) || (index >= 2 && !preparedGroup)}
      stepsAriaLabel="智能混剪步骤"
      topbarLeft={(
        <div className={styles.projectContext}>
          <small>{projectInfo.productName || projectName}</small>
          <b>{projectInfo.name || projectName}</b>
        </div>
      )}
      topbarRight={(
        <>
          {(context?.shotSets.length ?? 0) > 1 && (
            <select aria-label="切换图片与视频分组" value={activeShotSetId ?? ''} onChange={event => selectShotSet(event.target.value)} disabled={loading || submitting} className={styles.btn} style={{ maxWidth: 280 }}>
              {context?.shotSets.map(shotSet => <option key={shotSet.id} value={shotSet.id}>{shotSet.name}</option>)}
            </select>
          )}
          <button type="button" className={`${styles.btn} ${styles.small}`} onClick={() => setProjectInfoOpen(true)}>
            <Icon name="settings" size={14} />项目信息
          </button>
          <span className={styles.segLabel}>画幅</span>
          <span className={styles.seg} role="group" aria-label="全局画幅">
            {(['3x4', '9x16'] as const).map((preset) => (
              <button type="button" key={preset} className={outputPreset === preset ? styles.segOn : ''} disabled={submitting || ['queued', 'running'].includes(activeJobStatus)} onClick={() => setOutputPreset(preset)}>{preset.replace('x', ':')}</button>
            ))}
          </span>
        </>
      )}
      sidebar={showSidebar && (
        <MixcutSidebar
          shotSets={context?.shotSets ?? []}
          activeShotSetId={activeShotSetId}
          selectedCount={selectedIds.length}
          availableVideoCount={materials.filter((material) => material.status === 'ready').length}
          stepOverview={stepOverviews[activeStep]}
          sessions={sessions}
          activeSessionId={preparedGroup?.id ?? activeJob?.groupId ?? null}
          onSelectSession={selectSession}
          onSelectShotSet={selectShotSet}
          disabled={loading || submitting}
          sessionsDisabled={submitting}
        />
      )}
      previewActive={!failedSwitch && activeStep === 2 && Boolean(preparedGroup)}
      dataAttributes={{ 'data-mixcut-shot-set-id': activeShotSetId ?? '' }}
      main={(controls) => (
        <>
        {failedSwitch ? (
          <main className={styles.mainCol}>
            <div role="status" className={styles.errorBanner}>{failedSwitch.error}</div>
            <div className={styles.emptyState}>
              <button type="button" disabled={loading} className={styles.btn} onClick={() => void loadContext(failedSwitch.target)}>重新读取分镜组</button>
              <button type="button" disabled={loading} className={styles.btn} onClick={() => { setFailedSwitch(null); setMessage(''); }}>
                继续编辑原分镜组
              </button>
            </div>
          </main>
        ) : (
          <main className={styles.mainCol} style={previewVisible ? { display: 'none' } : undefined}>
            {message && activeStep !== 2 && <div role="status" className={messageTone === 'error' ? styles.errorBanner : styles.infoBanner} data-tone={messageTone}><Icon name={messageTone === 'success' ? 'check' : 'alert'} size={15} />{message}</div>}
            {!context && loading ? (
              <div className={styles.loadingState}><span /><strong>正在读取真实分镜组和视频…</strong></div>
            ) : !context ? (
              <button type="button" className={styles.btn} onClick={() => void refreshWorkspace()}>重新读取分镜组</button>
            ) : (
              <>
                {stepMounted(0) && <div className={activeStep === 0 ? styles.stepWrap : styles.stepHidden}>
                  <MaterialStep
                    active={active && activeStep === 0 && !loading && !pendingTarget}
                    shotSetName={activeShotSet?.name ?? ''}
                    materials={materials}
                    selectedMaterialKeys={selectedIds}
                    onToggle={toggleMaterial}
                    onSelectAll={() => {
                      if (!activeShotSetId) return;
                      const readyKeys = materials.filter((material) => material.status === 'ready').map((material) => material.key);
                      if (!committedTargetRef.current) {
                        for (const key of readyKeys) initialMaterialChoices.current.set(key, true);
                      }
                      setSelectionByShotSet({ [activeShotSetId]: readyKeys });
                      markPersistenceDirty();
                    }}
                    onRefresh={() => void refreshWorkspace()}
                    onImportFiles={activeShotSetId ? importFiles : undefined}
                    videoUpload={mixcutUploads}
                    onContinue={() => chooseStep(1)}
                    importDisabledReason={activeShotSetId ? mixcutUploads.disabledReason : '请先选择一个分镜组'}
                    loading={loading || Boolean(activeShotSetId && uploadingShotSetIds.includes(activeShotSetId))}
                    quietLoading={loading && context === initialPreview}
                  />
                </div>}
                {stepMounted(1) && <div className={activeStep === 1 ? styles.stepWrap : styles.stepHidden}>
                  <CreationStep
                    drafts={activeDrafts}
                    activeDraftId={scriptEditor.activeDraftId}
                    editedNarrationText={scriptEditor.editedNarrationText}
                    importedNarrationText={scriptEditor.importedNarrationText}
                    dirty={scriptEditor.dirty}
                    modified={scriptEditor.modified}
                    pendingDraft={pendingDraft}
                    sourceScriptUpdate={sourceScriptUpdate}
                    pendingSyncDraft={pendingSyncDraft}
                    onRequestSourceSync={requestSourceScriptSync}
                    onResolveSourceSync={resolveSourceScriptSync}
                    onDraftChange={requestDraftChange}
                    onResolveDraftSwitch={(resolution) => void resolveDraftChange(resolution)}
                    onTextChange={(text) => {
                      setScriptEditor((current) => editActiveScript(current, text));
                      markPersistenceDirty();
                    }}
                    onRestoreImported={() => {
                      const draft = activeDrafts.find((item) => item.id === scriptEditor.activeDraftId);
                      if (draft) {
                        setScriptEditor((current) => restoreImportedScript(current, { id: draft.id, narrationText: draft.narrationText }));
                        markPersistenceDirty();
                      }
                    }}
                    providers={ttsProviders}
                    providerId={ttsProviderId}
                    voice={voice}
                    speed={speed}
                    onProviderChange={changeTtsProvider}
                    onVoiceChange={(nextVoice) => { setVoice(nextVoice); markPersistenceDirty(); }}
                    onSpeedChange={(nextSpeed) => { setSpeed(nextSpeed); markPersistenceDirty(); }}
                    onPreviewVoice={(item) => void previewVoice(item)}
                    previewingVoice={previewingVoice}
                    visionProviders={visionProviders}
                    visionProviderId={visionProviderId}
                    onVisionProviderChange={changeVisionProvider}
                    selectedMaterialCount={selectedIds.length}
                    job={activeJob}
                    elapsedSec={elapsedSec}
                    onStart={() => void startCreation()}
                    onBack={() => chooseStep(0)}
                    submitting={submitting || loading || Boolean(pendingTarget)}
                    startDisabledReason={startDisabledReason}
                    previewReady={isPreviewGroupReady(preparedGroup)}
                    onPreview={() => {
                      if (preparedGroup) setPreviewEnteredGroupId(preparedGroup.id);
                      selectStep(2);
                    }}
                  />
                </div>}
                {activeStep === 2 && !previewMounted && preparedGroup && (
                  <div className={styles.stepWrap}>
                    <div className={styles.loadingState}><span /><strong>正在打开预览调整…</strong></div>
                  </div>
                )}
                {activeStep === 2 && !preparedGroup && (
                  <div className={styles.stepWrap}>
                    <div className={styles.emptyState}><strong>预览草稿尚未准备完成</strong><span>完成四阶段智能创作后，第三步会自动开放。</span></div>
                  </div>
                )}
                {stepMounted(3) && <div className={activeStep === 3 ? styles.stepWrap : styles.stepHidden}>
                  {preparedGroup && context
                    ? (
                      <ExportStep
                        key={`${preparedGroup.id}:${exportVariantId}`}
                        project={{ ...context.project, ...projectInfo }}
                        group={preparedGroup}
                        initialVariantId={exportVariantId}
                        active={active && activeStep === 3 && !loading && !pendingTarget}
                        onGroupChange={updatePreparedGroup}
                        onBack={() => {
                          if (preparedGroup) setPreviewEnteredGroupId(preparedGroup.id);
                          selectStep(2);
                        }}
                        onProjectInfoChange={onProjectInfoChange}
                      />
                    )
                    : <div className={styles.emptyState}><strong>还没有可导出的成片草稿</strong><span>完成智能创作并检查预览后再导出。</span></div>}
                </div>}
              </>
            )}
          </main>
        )}
        {!failedSwitch && previewMounted && preparedGroup && (
          <div
            className={previewVisible ? styles.stepContents : styles.previewHidden}
            data-mixcut-preview-keepalive=""
            data-mixcut-preview-active={active && previewVisible && !loading && !pendingTarget ? 'true' : 'false'}
          >
            {preparedGroup.reassembled?.template === 'classic' ? (
              <AdoptFilmStep
                key={preparedGroup.id}
                group={preparedGroup}
                onGroupChange={updatePreparedGroup}
              />
            ) : <PreviewStep
              key={preparedGroup.id}
              group={preparedGroup}
              active={active && previewVisible && !loading && !pendingTarget}
              onGroupChange={updatePreparedGroup}
              onExport={(variantId) => { setExportVariantId(variantId); selectStep(3); }}
              onRepCollapse={controls.onRepCollapse}
              onRgtCollapse={controls.onRgtCollapse}
              onResizeStart={controls.onResizeStart}
            />}
          </div>
        )}
        </>
      )}
    >
      <ProjectInfoDialog
        open={active && projectInfoOpen}
        project={projectInfo}
        intent="edit"
        onClose={() => setProjectInfoOpen(false)}
        onSaved={onProjectInfoChange}
      />
      {active && pendingTarget && (
        <div className={styles.switchDialogBackdrop} role="presentation">
          <div className={styles.switchDialog} role="dialog" aria-modal="true" aria-labelledby="mixcut-shot-set-switch-title">
            <h2 id="mixcut-shot-set-switch-title">当前分镜组有未保存的创作设置</h2>
            <p>切换到「{context?.shotSets.find((shotSet) => shotSet.id === (pendingTarget.shotSetId ?? recentGroups.find((group) => group.id === pendingTarget.groupId)?.shotSetId))?.name || '其他分镜组'}」前，请选择如何处理当前文案、素材和音色设置。</p>
            <div>
              <button type="button" className={styles.primaryButton} onClick={() => void resolveShotSetSwitch('preserve')}>保留修改并切换</button>
              <button type="button" className={styles.secondaryButton} onClick={() => void resolveShotSetSwitch('discard')}>放弃修改并切换</button>
              <button type="button" className={styles.textButton} onClick={() => void resolveShotSetSwitch('cancel')}>取消</button>
            </div>
          </div>
        </div>
      )}
    </MixcutShell>
  );
}
